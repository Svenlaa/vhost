import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  LAUNCHD_LABELS,
  getDefaultLaunchAgentsDir,
  getDefaultLogsDir,
  getLaunchdDomain,
  isMacOS,
} from './platform.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_SERVICE_PORT_START = 4100;
export const DEFAULT_SERVICE_PORT_END = 4999;
export const DEFAULT_SYSTEMD_USER_DIR = join(homedir(), '.config', 'systemd', 'user');

export function serviceUnitName(serverName, platform = process.platform) {
  const slug = String(serverName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '') || 'app';
  return isMacOS(platform)
    ? `${LAUNCHD_LABELS.servicePrefix}${slug}`
    : `vhost-service-${slug}.service`;
}

export async function findStableNodePath(env = process.env) {
  // Prefer the PATH symlink without realpath() so version-pinned pnpm store upgrades don't break units.
  const candidates = [
    ...(typeof env.PATH === 'string' ? env.PATH.split(delimiter).filter(Boolean).map((dir) => join(dir, 'node')) : []),
    join(homedir(), '.local', 'share', 'pnpm', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ];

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

export async function allocateServicePort(
  usedPorts = new Set(),
  { startPort = DEFAULT_SERVICE_PORT_START, endPort = DEFAULT_SERVICE_PORT_END, host = '127.0.0.1' } = {},
) {
  for (let port = startPort; port <= endPort; port += 1) {
    if (!usedPorts.has(port) && await isPortFree(port, host)) {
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

function buildServiceSpec({ serverName, projectRoot, serviceEntry, serviceNodeArgs = [], serviceArgs = [], port, ssl = true, nodeBin }) {
  for (const [val, label] of [[serverName, 'serverName'], [projectRoot, 'projectRoot'], [serviceEntry, 'serviceEntry'], [nodeBin, 'nodeBin']]) {
    assertNoControlChars(val, label);
  }
  const programArgs = [
    nodeBin,
    '--env-file-if-exists=.env',
    '--env-file-if-exists=.env.local',
    ...serviceNodeArgs.map(String),
    serviceEntry,
    ...serviceArgs.map((arg) => String(arg).replace(/\{port\}/g, String(port))),
  ];
  const envEntries = [
    ['NODE_ENV', 'production'],
    ['HOST', '127.0.0.1'],
    ['HOSTNAME', '127.0.0.1'],
    ['PORT', String(port)],
    ['NITRO_HOST', '127.0.0.1'],
    ['NITRO_PORT', String(port)],
    ['ORIGIN', `${ssl ? 'https' : 'http'}://${serverName}`],
  ];
  return { nodeDir: dirname(nodeBin), programArgs, envEntries };
}

function escapeSystemdSpecifiers(value, label = 'systemd value') {
  assertNoControlChars(value, label);
  return String(value).replace(/%/g, '%%');
}

function quoteSystemdArg(value) {
  assertNoControlChars(value, 'systemd argument');
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$')}"`;
}

export function renderServiceUnit(spec) {
  const { nodeDir, programArgs, envEntries } = buildServiceSpec(spec);
  const pathEnv = `${escapeSystemdSpecifiers(nodeDir).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}:%h/.local/bin:/usr/local/bin:/usr/bin`;
  const [nodeExec, env1, env2, ...restArgs] = programArgs;
  const execParts = [quoteSystemdArg(nodeExec), env1, env2, ...restArgs.map(quoteSystemdArg)];

  return [
    '[Unit]',
    `Description=vhost managed service for ${escapeSystemdSpecifiers(spec.serverName, 'serverName')}`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdSpecifiers(spec.projectRoot, 'projectRoot')}`,
    ...envEntries.map(([key, val]) => `Environment=${key}=${val}`),
    `Environment="PATH=${pathEnv}"`,
    `ExecStart=${execParts.join(' ')}`,
    'Restart=on-failure',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function escapeXml(value) {
  assertNoControlChars(value, 'plist value');
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function renderLaunchdServicePlist(spec) {
  assertNoControlChars(spec.label, 'label');
  assertNoControlChars(spec.logFile, 'logFile');
  const { nodeDir, programArgs, envEntries } = buildServiceSpec(spec);
  const pathEnv = `${nodeDir}:${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const allEnv = [...envEntries, ['PATH', pathEnv]];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(spec.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(spec.projectRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...allEnv.map(([key, val]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(val)}</string>`),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(spec.logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(spec.logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export class ManagedServiceManager {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.systemdUserDir = options.systemdUserDir ?? DEFAULT_SYSTEMD_USER_DIR;
    this.launchAgentsDir = options.launchAgentsDir ?? getDefaultLaunchAgentsDir();
    this.logsDir = options.logsDir ?? getDefaultLogsDir();
    this.launchdDomain = options.launchdDomain ?? getLaunchdDomain(options.uid);
    this.runner = options.runner ?? ((cmd, args) => execFileAsync(cmd, args, { stdio: 'inherit' }));
    this.quietRunner = options.quietRunner ?? ((cmd, args) => execFileAsync(cmd, args, { encoding: 'utf8' }));
    this.nodeBin = options.nodeBin ?? null;
    this.portAllocator = options.portAllocator ?? ((usedPorts) => allocateServicePort(usedPorts));
  }

  unitPath(unitName) {
    return isMacOS(this.platform)
      ? join(this.launchAgentsDir, `${unitName}.plist`)
      : join(this.systemdUserDir, unitName);
  }

  logPath(unitName) {
    return join(this.logsDir, `${unitName}.log`);
  }

  async allocatePort(usedPorts = new Set()) {
    return this.portAllocator(usedPorts);
  }

  async installAndStart(spec) {
    const unitName = spec.unitName ?? serviceUnitName(spec.serverName, this.platform);
    const nodeBin = this.nodeBin ?? await findStableNodePath();
    const unitPath = this.unitPath(unitName);

    if (isMacOS(this.platform)) {
      const content = renderLaunchdServicePlist({
        ...spec,
        label: unitName,
        nodeBin,
        logFile: this.logPath(unitName),
      });
      await mkdir(this.launchAgentsDir, { recursive: true });
      await mkdir(this.logsDir, { recursive: true });
      await writeFile(unitPath, content, 'utf8');

      await this.bootoutQuiet(unitName);
      await this.runner('launchctl', ['bootstrap', this.launchdDomain, unitPath]);
      await this.runner('launchctl', ['kickstart', '-k', `${this.launchdDomain}/${unitName}`]);
      return { unitName, unitPath, port: spec.port };
    }

    await mkdir(this.systemdUserDir, { recursive: true });
    await writeFile(unitPath, renderServiceUnit({ ...spec, nodeBin }), 'utf8');
    await this.runner('systemctl', ['--user', 'daemon-reload']);
    await this.runner('systemctl', ['--user', 'enable', '--now', unitName]);
    await this.runner('systemctl', ['--user', 'restart', unitName]);
    return { unitName, unitPath, port: spec.port };
  }

  async start(unitName) {
    if (isMacOS(this.platform)) {
      await this.kickstartLaunchd(unitName, false);
      return;
    }
    await this.runner('systemctl', ['--user', 'start', unitName]);
  }

  async stop(unitName) {
    if (isMacOS(this.platform)) {
      try {
        await this.runner('launchctl', ['bootout', `${this.launchdDomain}/${unitName}`]);
      } catch {
        // Service may already be stopped.
      }
      return;
    }
    await this.runner('systemctl', ['--user', 'stop', unitName]);
  }

  async restart(unitName) {
    if (isMacOS(this.platform)) {
      await this.kickstartLaunchd(unitName, true);
      return;
    }
    await this.runner('systemctl', ['--user', 'restart', unitName]);
  }

  async status(unitName) {
    if (isMacOS(this.platform)) {
      try {
        const { stdout } = await this.quietRunner('launchctl', ['print', `${this.launchdDomain}/${unitName}`]);
        return /\bstate\s*=\s*running\b/i.test(stdout) ? 'active' : 'inactive';
      } catch {
        return 'inactive';
      }
    }
    try {
      const { stdout } = await this.quietRunner('systemctl', ['--user', 'is-active', unitName]);
      return stdout.trim() || 'unknown';
    } catch (error) {
      return String(error?.stdout ?? '').trim() || 'inactive';
    }
  }

  async remove(unitName) {
    if (isMacOS(this.platform)) {
      await this.bootoutQuiet(unitName);
      await rm(this.unitPath(unitName), { force: true });
      return;
    }
    await this.quietRunner('systemctl', ['--user', 'disable', '--now', unitName]).catch(() => {});
    await rm(this.unitPath(unitName), { force: true });
    await this.quietRunner('systemctl', ['--user', 'daemon-reload']).catch(() => {});
  }

  async logs(unitName, { lines = 50, follow = false } = {}) {
    if (isMacOS(this.platform)) {
      await this.runner('tail', ['-n', String(lines), ...(follow ? ['-f'] : []), this.logPath(unitName)]);
      return;
    }
    await this.runner('journalctl', ['--user', '-u', unitName, '-n', String(lines), follow ? '-f' : '--no-pager']);
  }

  async kickstartLaunchd(unitName, killExisting) {
    const args = ['kickstart', ...(killExisting ? ['-k'] : []), `${this.launchdDomain}/${unitName}`];
    try {
      await this.runner('launchctl', args);
    } catch {
      await this.runner('launchctl', ['bootstrap', this.launchdDomain, this.unitPath(unitName)]);
      await this.runner('launchctl', args);
    }
  }

  async bootoutQuiet(unitName) {
    await this.quietRunner('launchctl', ['bootout', `${this.launchdDomain}/${unitName}`]).catch(() => {});
  }
}
