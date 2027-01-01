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
  if (isMacOS(platform)) {
    return `${LAUNCHD_LABELS.servicePrefix}${slug}`;
  }
  return `vhost-service-${slug}.service`;
}

export async function findStableNodePath(env = process.env) {
  // Prefer the PATH symlink without realpath() so version-pinned pnpm store upgrades don't break units.
  const candidates = [];
  if (typeof env.PATH === 'string' && env.PATH) {
    for (const dir of env.PATH.split(delimiter)) {
      if (dir) {
        candidates.push(join(dir, 'node'));
      }
    }
  }
  candidates.push(
    join(homedir(), '.local', 'share', 'pnpm', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  );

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
  {
    startPort = DEFAULT_SERVICE_PORT_START,
    endPort = DEFAULT_SERVICE_PORT_END,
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

function escapeSystemdSpecifiers(value, label = 'systemd value') {
  assertNoControlChars(value, label);
  return String(value).replace(/%/g, '%%');
}

function escapeSystemdEnvValue(value) {
  assertNoControlChars(value, 'systemd environment value');
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
}

function quoteSystemdArg(value) {
  assertNoControlChars(value, 'systemd argument');
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$')}"`;
}

export function renderServiceUnit({
  serverName,
  projectRoot,
  serviceEntry,
  serviceNodeArgs = [],
  serviceArgs = [],
  port,
  ssl = true,
  nodeBin,
}) {
  assertNoControlChars(serverName, 'serverName');
  assertNoControlChars(projectRoot, 'projectRoot');
  assertNoControlChars(serviceEntry, 'serviceEntry');
  assertNoControlChars(nodeBin, 'nodeBin');

  const nodeDir = dirname(nodeBin);
  const pathEnv = `${escapeSystemdEnvValue(nodeDir)}:%h/.local/bin:/usr/local/bin:/usr/bin`;
  const origin = `${ssl ? 'https' : 'http'}://${serverName}`;
  const formattedNodeArgs = serviceNodeArgs
    .map((arg) => quoteSystemdArg(String(arg)))
    .join(' ');
  const formattedArgs = serviceArgs
    .map((arg) => quoteSystemdArg(String(arg).replace(/\{port\}/g, String(port))))
    .join(' ');
  const execParts = [
    quoteSystemdArg(nodeBin),
    '--env-file-if-exists=.env',
    '--env-file-if-exists=.env.local',
    ...(formattedNodeArgs ? [formattedNodeArgs] : []),
    quoteSystemdArg(serviceEntry),
    ...(formattedArgs ? [formattedArgs] : []),
  ];

  return [
    '[Unit]',
    `Description=vhost managed service for ${escapeSystemdSpecifiers(serverName, 'serverName')}`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdSpecifiers(projectRoot, 'projectRoot')}`,
    'Environment=NODE_ENV=production',
    'Environment=HOST=127.0.0.1',
    'Environment=HOSTNAME=127.0.0.1',
    `Environment=PORT=${port}`,
    'Environment=NITRO_HOST=127.0.0.1',
    `Environment=NITRO_PORT=${port}`,
    `Environment=ORIGIN=${origin}`,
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

export function renderLaunchdServicePlist({
  label,
  serverName,
  projectRoot,
  serviceEntry,
  serviceNodeArgs = [],
  serviceArgs = [],
  port,
  ssl = true,
  nodeBin,
  logFile,
}) {
  assertNoControlChars(label, 'label');
  assertNoControlChars(serverName, 'serverName');
  assertNoControlChars(projectRoot, 'projectRoot');
  assertNoControlChars(serviceEntry, 'serviceEntry');
  assertNoControlChars(nodeBin, 'nodeBin');
  assertNoControlChars(logFile, 'logFile');

  const nodeDir = dirname(nodeBin);
  const pathEnv = `${nodeDir}:${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const origin = `${ssl ? 'https' : 'http'}://${serverName}`;
  const programArgs = [
    nodeBin,
    '--env-file-if-exists=.env',
    '--env-file-if-exists=.env.local',
    ...serviceNodeArgs.map((arg) => String(arg)),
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
    ['ORIGIN', origin],
    ['PATH', pathEnv],
  ];

  const argsXml = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');
  const envXml = envEntries
    .map(([key, val]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(val)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(projectRoot)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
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
    if (isMacOS(this.platform)) {
      return join(this.launchAgentsDir, `${unitName}.plist`);
    }
    return join(this.systemdUserDir, unitName);
  }

  logPath(unitName) {
    return join(this.logsDir, `${unitName}.log`);
  }

  async allocatePort(usedPorts = new Set()) {
    return this.portAllocator(usedPorts);
  }

  async installAndStart({
    serverName,
    projectRoot,
    serviceEntry,
    serviceNodeArgs = [],
    serviceArgs = [],
    port,
    ssl = true,
    unitName = serviceUnitName(serverName, this.platform),
  }) {
    const nodeBin = this.nodeBin ?? await findStableNodePath();

    if (isMacOS(this.platform)) {
      const logFile = this.logPath(unitName);
      const plistPath = this.unitPath(unitName);
      const content = renderLaunchdServicePlist({
        label: unitName,
        serverName,
        projectRoot,
        serviceEntry,
        serviceNodeArgs,
        serviceArgs,
        port,
        ssl,
        nodeBin,
        logFile,
      });
      await mkdir(this.launchAgentsDir, { recursive: true });
      await mkdir(this.logsDir, { recursive: true });
      await writeFile(plistPath, content, 'utf8');

      try {
        await this.quietRunner('launchctl', ['bootout', `${this.launchdDomain}/${unitName}`]);
      } catch {
        // Service may not be loaded yet.
      }
      await this.runner('launchctl', ['bootstrap', this.launchdDomain, plistPath]);
      await this.runner('launchctl', ['kickstart', '-k', `${this.launchdDomain}/${unitName}`]);

      return { unitName, unitPath: plistPath, port };
    }

    const content = renderServiceUnit({
      serverName,
      projectRoot,
      serviceEntry,
      serviceNodeArgs,
      serviceArgs,
      port,
      ssl,
      nodeBin,
    });
    await mkdir(this.systemdUserDir, { recursive: true });
    await writeFile(this.unitPath(unitName), content, 'utf8');

    await this.runner('systemctl', ['--user', 'daemon-reload']);
    await this.runner('systemctl', ['--user', 'enable', '--now', unitName]);
    await this.runner('systemctl', ['--user', 'restart', unitName]);

    return { unitName, unitPath: this.unitPath(unitName), port };
  }

  async start(unitName) {
    if (isMacOS(this.platform)) {
      try {
        await this.runner('launchctl', ['kickstart', `${this.launchdDomain}/${unitName}`]);
      } catch {
        await this.runner('launchctl', ['bootstrap', this.launchdDomain, this.unitPath(unitName)]);
        await this.runner('launchctl', ['kickstart', `${this.launchdDomain}/${unitName}`]);
      }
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
      try {
        await this.runner('launchctl', ['kickstart', '-k', `${this.launchdDomain}/${unitName}`]);
      } catch {
        await this.runner('launchctl', ['bootstrap', this.launchdDomain, this.unitPath(unitName)]);
        await this.runner('launchctl', ['kickstart', '-k', `${this.launchdDomain}/${unitName}`]);
      }
      return;
    }
    await this.runner('systemctl', ['--user', 'restart', unitName]);
  }

  async status(unitName) {
    if (isMacOS(this.platform)) {
      try {
        const { stdout } = await this.quietRunner('launchctl', ['print', `${this.launchdDomain}/${unitName}`]);
        if (/\bstate\s*=\s*running\b/i.test(stdout)) {
          return 'active';
        }
        return 'inactive';
      } catch {
        return 'inactive';
      }
    }
    try {
      const { stdout } = await this.quietRunner('systemctl', ['--user', 'is-active', unitName]);
      return stdout.trim() || 'unknown';
    } catch (error) {
      const out = String(error?.stdout ?? '').trim();
      return out || 'inactive';
    }
  }

  async remove(unitName) {
    if (isMacOS(this.platform)) {
      try {
        await this.quietRunner('launchctl', ['bootout', `${this.launchdDomain}/${unitName}`]);
      } catch {
        // Service may already be stopped or not loaded.
      }
      await rm(this.unitPath(unitName), { force: true });
      return;
    }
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
    if (isMacOS(this.platform)) {
      const args = ['-n', String(lines)];
      if (follow) {
        args.push('-f');
      }
      args.push(this.logPath(unitName));
      await this.runner('tail', args);
      return;
    }
    const args = ['--user', '-u', unitName, '-n', String(lines)];
    args.push(follow ? '-f' : '--no-pager');
    await this.runner('journalctl', args);
  }
}

export { findStableNodePath as findNodeBinary };
