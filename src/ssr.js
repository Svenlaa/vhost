import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_SSR_PORT_START = 4100;
export const DEFAULT_SSR_PORT_END = 4999;
export const DEFAULT_SYSTEMD_USER_DIR = join(homedir(), '.config', 'systemd', 'user');

export function ssrUnitName(serverName) {
  const slug = String(serverName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '') || 'app';
  return `vhost-ssr-${slug}.service`;
}

export async function findNodeBinary(env = process.env) {
  // WHY: prefer the stable PATH symlink without realpath() — process.execPath can point into a
  // version-pinned pnpm store directory that breaks systemd units after a Node upgrade.
  const candidates = [];
  if (typeof env.PATH === 'string' && env.PATH) {
    for (const dir of env.PATH.split(delimiter)) {
      if (dir) {
        candidates.push(join(dir, 'node'));
      }
    }
  }
  candidates.push(join(homedir(), '.local', 'share', 'pnpm', 'bin', 'node'));

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }

  return process.execPath;
}

export async function allocateSsrPort(
  usedPorts = new Set(),
  {
    startPort = DEFAULT_SSR_PORT_START,
    endPort = DEFAULT_SSR_PORT_END,
    host = '127.0.0.1',
  } = {},
) {
  for (let port = startPort; port <= endPort; port += 1) {
    if (usedPorts.has(port)) {
      continue;
    }
    if (await isPortFree(port, host)) {
      return port;
    }
  }
  throw new Error(`No free port available in range ${startPort}-${endPort}`);
}

function isPortFree(port, host) {
  return new Promise((resolvePromise) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolvePromise(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolvePromise(true));
    });
  });
}

function assertNoControlChars(value, label) {
  if (/[\r\n\0]/.test(String(value ?? ''))) {
    const error = new Error(`Invalid ${label}: must not contain newlines or null bytes`);
    error.statusCode = 400;
    throw error;
  }
}

function quoteSystemdArg(value) {
  assertNoControlChars(value, 'systemd argument');
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$')}"`;
}

export function renderSsrServiceUnit({ serverName, projectRoot, ssrEntry, ssrArgs = [], port, ssl = true, nodeBin }) {
  assertNoControlChars(serverName, 'serverName');
  assertNoControlChars(projectRoot, 'projectRoot');
  assertNoControlChars(ssrEntry, 'ssrEntry');
  assertNoControlChars(nodeBin, 'nodeBin');

  const nodeDir = dirname(nodeBin);
  const pathEnv = `${nodeDir}:%h/.local/bin:/usr/local/bin:/usr/bin`;
  const origin = `${ssl ? 'https' : 'http'}://${serverName}`;
  const formattedArgs = ssrArgs
    .map((arg) => quoteSystemdArg(String(arg).replace(/\{port\}/g, String(port))))
    .join(' ');
  const execParts = [
    quoteSystemdArg(nodeBin),
    '--env-file-if-exists=.env',
    '--env-file-if-exists=.env.local',
    quoteSystemdArg(ssrEntry),
    ...(formattedArgs ? [formattedArgs] : []),
  ];

  return [
    '[Unit]',
    `Description=vhost SSR server for ${serverName}`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${quoteSystemdArg(projectRoot)}`,
    // WHY: systemd Environment= takes precedence over Node --env-file-if-exists, so the allocated loopback
    // PORT/NITRO_PORT/HOSTNAME and SvelteKit ORIGIN cannot be overridden by a project's .env file.
    'Environment=NODE_ENV=production',
    'Environment=HOST=127.0.0.1',
    'Environment=HOSTNAME=127.0.0.1',
    `Environment=PORT=${port}`,
    'Environment=NITRO_HOST=127.0.0.1',
    `Environment=NITRO_PORT=${port}`,
    `Environment=ORIGIN=${origin}`,
    `Environment=${quoteSystemdArg(`PATH=${pathEnv}`)}`,
    `ExecStart=${execParts.join(' ')}`,
    'Restart=on-failure',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export class SsrServiceManager {
  constructor(options = {}) {
    this.systemdUserDir = options.systemdUserDir ?? DEFAULT_SYSTEMD_USER_DIR;
    this.runner = options.runner ?? ((cmd, args) => execFileAsync(cmd, args, { stdio: 'inherit' }));
    this.quietRunner = options.quietRunner ?? ((cmd, args) => execFileAsync(cmd, args, { encoding: 'utf8' }));
    this.nodeBin = options.nodeBin ?? null;
    this.portAllocator = options.portAllocator ?? ((usedPorts) => allocateSsrPort(usedPorts));
  }

  unitPath(unitName) {
    return join(this.systemdUserDir, unitName);
  }

  async allocatePort(usedPorts = new Set()) {
    return this.portAllocator(usedPorts);
  }

  async installAndStart({ serverName, projectRoot, ssrEntry, ssrArgs = [], port, ssl = true, unitName = ssrUnitName(serverName) }) {
    const nodeBin = this.nodeBin ?? await findNodeBinary();
    const content = renderSsrServiceUnit({ serverName, projectRoot, ssrEntry, ssrArgs, port, ssl, nodeBin });
    await mkdir(this.systemdUserDir, { recursive: true });
    await writeFile(this.unitPath(unitName), content, 'utf8');

    await this.runner('systemctl', ['--user', 'daemon-reload']);
    await this.runner('systemctl', ['--user', 'enable', '--now', unitName]);
    await this.runner('systemctl', ['--user', 'restart', unitName]);

    return { unitName, unitPath: this.unitPath(unitName), port };
  }

  async start(unitName) {
    await this.runner('systemctl', ['--user', 'start', unitName]);
  }

  async stop(unitName) {
    await this.runner('systemctl', ['--user', 'stop', unitName]);
  }

  async restart(unitName) {
    await this.runner('systemctl', ['--user', 'restart', unitName]);
  }

  async status(unitName) {
    try {
      const { stdout } = await this.quietRunner('systemctl', ['--user', 'is-active', unitName]);
      return stdout.trim() || 'unknown';
    } catch (error) {
      const out = String(error?.stdout ?? '').trim();
      return out || 'inactive';
    }
  }

  async remove(unitName) {
    try {
      await this.quietRunner('systemctl', ['--user', 'disable', '--now', unitName]);
    } catch {
      // Service may already be stopped or not installed.
    }
    await rm(this.unitPath(unitName), { force: true });
    try {
      await this.quietRunner('systemctl', ['--user', 'daemon-reload']);
    } catch {
      // Best-effort reload after unit removal.
    }
  }

  async logs(unitName, { lines = 50, follow = false } = {}) {
    const args = ['--user', '-u', unitName, '-n', String(lines)];
    args.push(follow ? '-f' : '--no-pager');
    await this.runner('journalctl', args);
  }
}
