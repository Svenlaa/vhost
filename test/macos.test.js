import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runDoctorChecks } from '../src/doctor.js';
import { launchAction } from '../src/launchers.js';
import {
  LAUNCHD_LABELS,
  getBrowserOpenCommand,
  getDefaultCaCertFile,
  getDefaultRestartCommand,
  getSetupCommand,
} from '../src/platform.js';
import {
  ManagedServiceManager,
  renderLaunchdServicePlist,
  serviceUnitName,
} from '../src/service.js';
import { Vhost } from '../src/vhost.js';

test('platform helpers return macOS paths and commands for darwin', () => {
  assert.equal(
    getDefaultCaCertFile({ platform: 'darwin', homeDir: '/Users/dev' }),
    '/Users/dev/Library/Application Support/Caddy/pki/authorities/local/root.crt',
  );
  assert.equal(getBrowserOpenCommand('darwin'), 'open');
  assert.equal(getSetupCommand({ platform: 'darwin', scriptPath: '/repo/scripts/setup.sh' }), '/repo/scripts/setup.sh');
  assert.equal(
    getDefaultRestartCommand({ platform: 'darwin', uid: 501 }),
    `launchctl kickstart -k gui/501/${LAUNCHD_LABELS.caddy}`,
  );
  assert.equal(serviceUnitName('clipback-site.test', 'darwin'), 'dev.vhost.service.clipback-site.test');
});

test('renderLaunchdServicePlist produces valid XML plist with env vars and XML escaping', () => {
  const plist = renderLaunchdServicePlist({
    label: 'dev.vhost.service.demo.test',
    serverName: 'demo.test',
    projectRoot: '/Users/dev/Code/a&b',
    serviceEntry: '/Users/dev/Code/a&b/.output/server/index.mjs',
    serviceNodeArgs: ['--enable-source-maps'],
    serviceArgs: ['start', '-p', '{port}'],
    port: 4103,
    ssl: true,
    nodeBin: '/opt/homebrew/bin/node',
    logFile: '/Users/dev/Library/Logs/vhost/dev.vhost.service.demo.test.log',
  });

  assert.match(plist, /<key>Label<\/key>\n  <string>dev\.vhost\.service\.demo\.test<\/string>/);
  assert.match(plist, /<string>\/Users\/dev\/Code\/a&amp;b<\/string>/);
  assert.match(plist, /<string>--env-file-if-exists=\.env<\/string>/);
  assert.match(plist, /<string>--enable-source-maps<\/string>\n    <string>\/Users\/dev\/Code\/a&amp;b\/\.output\/server\/index\.mjs<\/string>/);
  assert.match(plist, /<string>4103<\/string>/);
  assert.match(plist, /<key>ORIGIN<\/key>\n    <string>https:\/\/demo\.test<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\n    <false\/>/);
});

test('ManagedServiceManager manages launchd plist lifecycle on darwin', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'vhost-macos-service-'));
  const launchAgentsDir = join(tempDir, 'LaunchAgents');
  const logsDir = join(tempDir, 'Logs');
  const calls = [];
  let running = true;

  const manager = new ManagedServiceManager({
    platform: 'darwin',
    uid: 501,
    launchAgentsDir,
    logsDir,
    nodeBin: '/opt/homebrew/bin/node',
    runner: async (cmd, args) => {
      calls.push(['run', cmd, args]);
    },
    quietRunner: async (cmd, args) => {
      calls.push(['quiet', cmd, args]);
      if (cmd === 'launchctl' && args[0] === 'print') {
        if (!running) {
          throw new Error('Could not find service');
        }
        return { stdout: 'gui/501/dev.vhost.service.demo.test = {\n  state = running\n}\n' };
      }
      return { stdout: '' };
    },
  });

  try {
    const installed = await manager.installAndStart({
      serverName: 'demo.test',
      projectRoot: '/Users/dev/demo',
      serviceEntry: '/Users/dev/demo/.output/server/index.mjs',
      port: 4102,
    });
    assert.equal(installed.unitName, 'dev.vhost.service.demo.test');
    assert.equal(installed.unitPath, join(launchAgentsDir, 'dev.vhost.service.demo.test.plist'));
    assert.equal(existsSync(installed.unitPath), true);
    assert.match(await readFile(installed.unitPath, 'utf8'), /<string>4102<\/string>/);

    assert.equal(await manager.status(installed.unitName), 'active');
    running = false;
    assert.equal(await manager.status(installed.unitName), 'inactive');

    await manager.stop(installed.unitName);
    await manager.start(installed.unitName);
    await manager.restart(installed.unitName);
    await manager.logs(installed.unitName, { lines: 25, follow: true });

    await manager.remove(installed.unitName);
    assert.equal(existsSync(installed.unitPath), false);
    assert.ok(calls.some(([, cmd, args]) => cmd === 'launchctl' && args[0] === 'bootstrap'));
    assert.ok(calls.some(([, cmd, args]) => cmd === 'launchctl' && args[0] === 'kickstart'));
    assert.ok(calls.some(([, cmd, args]) => cmd === 'launchctl' && args[0] === 'bootout'));
    assert.ok(calls.some(([, cmd, args]) => cmd === 'tail' && args.includes('-f')));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('runDoctorChecks runs macOS resolver, launchctl, and Keychain checks on darwin', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'vhost-macos-doctor-'));
  const resolverDir = join(tempDir, 'resolver');
  const caCertFile = join(tempDir, 'root.crt');
  await mkdir(resolverDir, { recursive: true });
  await writeFile(join(resolverDir, 'test'), 'nameserver 127.0.0.1\n', 'utf8');
  await writeFile(caCertFile, '-----BEGIN CERTIFICATE-----\n', 'utf8');

  const adminServer = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('{}');
  });
  await new Promise((resolvePromise) => adminServer.listen(0, '127.0.0.1', resolvePromise));
  const { port } = adminServer.address();

  try {
    const checks = await runDoctorChecks({
      platform: 'darwin',
      launchdDomain: 'gui/501',
      resolverDir,
      tld: 'test',
      caCertFile,
      adminUrl: `http://127.0.0.1:${port}/config/`,
      quietRunner: async (cmd, args) => {
        if (cmd === 'caddy') {
          return { stdout: 'v2.9.0\n' };
        }
        if (cmd === 'launchctl' && args[0] === 'print') {
          return { stdout: 'state = running\n' };
        }
        if (cmd === 'security' && args[0] === 'find-certificate') {
          return { stdout: 'SHA-256 hash: ABC\n"labl"<blob>="Caddy Local Authority - 2027 ECC Root"\n' };
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    assert.equal(byName.caddy.ok, true);
    assert.equal(byName['dns-resolver'].ok, true);
    assert.equal(byName['caddy-service'].ok, true);
    assert.equal(byName['caddy-admin'].ok, true);
    assert.equal(byName['caddy-ca-file'].ok, true);
    assert.equal(byName['system-ca-trust'].ok, true);
    assert.equal(byName['dashboard-service'].ok, true);
    assert.equal(byName['unprivileged-ports'], undefined);
    assert.equal(byName['nss-ca-trust'], undefined);
  } finally {
    await new Promise((resolvePromise) => adminServer.close(resolvePromise));
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('launchAction opens macOS .app bundles via /usr/bin/open -a', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'vhost-macos-launch-'));
  const projectDir = join(tempDir, 'my-app');
  await mkdir(projectDir, { recursive: true });
  const spawned = [];

  try {
    await launchAction('terminal', projectDir, {
      platform: 'darwin',
      allowedRoot: tempDir,
      commands: {
        ide: null,
        agy: null,
        terminal: '/Applications/Ghostty.app',
        files: '/usr/bin/open',
      },
      spawner: (bin, args) => {
        spawned.push({ bin, args });
        return { once() {}, unref() {} };
      },
    });

    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].bin, '/usr/bin/open');
    assert.deepEqual(spawned[0].args, ['-a', '/Applications/Ghostty.app', projectDir]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Vhost reload falls back to launchctl kickstart on darwin', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'vhost-macos-reload-'));
  const calls = [];

  try {
    const vhost = new Vhost({
      platform: 'darwin',
      uid: 501,
      vhostsFile: join(tempDir, 'vhosts.caddy'),
      caddyfile: join(tempDir, 'nonexistent-Caddyfile'),
      runner: async (cmd, args) => calls.push([cmd, args]),
    });

    await vhost.reload();
    assert.deepEqual(calls, [['launchctl', ['kickstart', '-k', `gui/501/${LAUNCHD_LABELS.caddy}`]]]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
