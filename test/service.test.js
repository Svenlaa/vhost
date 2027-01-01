import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ManagedServiceManager,
  allocateServicePort,
  renderServiceUnit,
  serviceUnitName,
} from '../src/service.js';

test('serviceUnitName sanitizes server names into valid systemd unit names without dot/hyphen collisions', () => {
  assert.equal(serviceUnitName('clipback-site.test'), 'vhost-service-clipback-site.test.service');
  assert.equal(serviceUnitName('My App_1.internal'), 'vhost-service-my-app-1.internal.service');
  assert.notEqual(serviceUnitName('foo-bar.test'), serviceUnitName('foo.bar.test'));
  assert.equal(serviceUnitName('...'), 'vhost-service-app.service');
});

test('renderServiceUnit produces production systemd unit with env-file support', () => {
  const unit = renderServiceUnit({
    serverName: 'clipback.test',
    projectRoot: '/home/devuser/dev/clipback',
    serviceEntry: '/home/devuser/dev/clipback/.output/server/index.mjs',
    port: 4102,
    nodeBin: '/usr/bin/node',
  });

  assert.match(unit, /Description=vhost managed service for clipback\.test\n/);
  assert.match(unit, /WorkingDirectory=\/home\/devuser\/dev\/clipback\n/);
  assert.match(unit, /Environment=NODE_ENV=production/);
  assert.match(unit, /Environment=HOST=127\.0\.0\.1/);
  assert.match(unit, /Environment=HOSTNAME=127\.0\.0\.1/);
  assert.match(unit, /Environment=PORT=4102/);
  assert.match(unit, /Environment=NITRO_HOST=127\.0\.0\.1/);
  assert.match(unit, /Environment=NITRO_PORT=4102/);
  assert.match(unit, /Environment=ORIGIN=https:\/\/clipback\.test/);
  assert.match(unit, /Environment="PATH=\/usr\/bin:%h\/\.local\/bin:\/usr\/local\/bin:\/usr\/bin"/);
  assert.match(unit, /ExecStart="\/usr\/bin\/node" --env-file-if-exists=\.env --env-file-if-exists=\.env\.local "\/home\/devuser\/dev\/clipback\/\.output\/server\/index\.mjs"/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /WantedBy=default\.target/);

  const dollarUnit = renderServiceUnit({
    serverName: 'dollar.test',
    projectRoot: '/tmp/$HOME/100%/app',
    serviceEntry: '/tmp/$HOME/100%/app/server.js',
    port: 4106,
    nodeBin: '/usr/bin/node',
  });
  assert.match(dollarUnit, /WorkingDirectory=\/tmp\/\$HOME\/100%%\/app\n/);
  assert.match(dollarUnit, /ExecStart="\/usr\/bin\/node" --env-file-if-exists=\.env --env-file-if-exists=\.env\.local "\/tmp\/\$\$HOME\/100%%\/app\/server\.js"/);
  assert.throws(
    () => renderServiceUnit({
      serverName: 'bad.test',
      projectRoot: '/tmp/app\nExecStart=/bin/sh',
      serviceEntry: '/tmp/app/server.js',
      port: 4107,
      nodeBin: '/usr/bin/node',
    }),
    /newlines/,
  );

  const nextUnit = renderServiceUnit({
    serverName: 'web.test',
    projectRoot: '/home/devuser/dev/web',
    serviceEntry: '/home/devuser/dev/web/node_modules/next/dist/bin/next',
    serviceArgs: ['start', '-H', '127.0.0.1', '-p', '{port}'],
    port: 4105,
    ssl: false,
    nodeBin: '/usr/bin/node',
  });
  assert.match(nextUnit, /Environment=ORIGIN=http:\/\/web\.test/);
  assert.match(nextUnit, /"\/home\/devuser\/dev\/web\/node_modules\/next\/dist\/bin\/next" "start" "-H" "127\.0\.0\.1" "-p" "4105"/);

  const honoUnit = renderServiceUnit({
    serverName: 'tealam.test',
    projectRoot: '/home/devuser/dev/tealam',
    serviceEntry: '/home/devuser/dev/tealam/src/server.ts',
    serviceNodeArgs: ['--enable-source-maps'],
    serviceArgs: ['--verbose'],
    port: 4108,
    nodeBin: '/usr/bin/node',
  });
  assert.match(
    honoUnit,
    /ExecStart="\/usr\/bin\/node" --env-file-if-exists=\.env --env-file-if-exists=\.env\.local "--enable-source-maps" "\/home\/devuser\/dev\/tealam\/src\/server\.ts" "--verbose"/,
  );
});

test('allocateServicePort skips used and already-bound ports', async () => {
  const blocker = net.createServer();
  await new Promise((resolvePromise) => blocker.listen(0, '127.0.0.1', resolvePromise));
  const blockedPort = blocker.address().port;

  try {
    const port = await allocateServicePort(new Set([blockedPort - 1]), {
      startPort: blockedPort - 1,
      endPort: blockedPort + 5,
    });
    assert.equal(port, blockedPort + 1);
  } finally {
    await new Promise((resolvePromise) => blocker.close(resolvePromise));
  }
});

test('ManagedServiceManager manages unit file lifecycle via injected runner', async () => {
  const systemdUserDir = await mkdtemp(join(tmpdir(), 'vhost-service-units-'));
  const calls = [];
  let activeState = 'active';

  const manager = new ManagedServiceManager({
    systemdUserDir,
    nodeBin: '/usr/bin/node',
    runner: async (cmd, args) => calls.push(['run', cmd, args]),
    quietRunner: async (cmd, args) => {
      calls.push(['quiet', cmd, args]);
      if (args.includes('is-active')) {
        if (activeState !== 'active') {
          const err = new Error('inactive');
          err.stdout = `${activeState}\n`;
          throw err;
        }
        return { stdout: 'active\n' };
      }
      return { stdout: '' };
    },
  });

  try {
    const installed = await manager.installAndStart({
      serverName: 'demo.test',
      projectRoot: '/tmp/demo',
      serviceEntry: '/tmp/demo/.output/server/index.mjs',
      port: 4100,
    });
    assert.equal(installed.unitName, 'vhost-service-demo.test.service');
    assert.equal(existsSync(installed.unitPath), true);
    assert.match(await readFile(installed.unitPath, 'utf8'), /PORT=4100/);

    assert.equal(await manager.status(installed.unitName), 'active');
    activeState = 'inactive';
    assert.equal(await manager.status(installed.unitName), 'inactive');

    await manager.stop(installed.unitName);
    await manager.start(installed.unitName);
    await manager.restart(installed.unitName);

    await manager.remove(installed.unitName);
    assert.equal(existsSync(installed.unitPath), false);
    assert.ok(calls.some(([, cmd, args]) => cmd === 'systemctl' && args.includes('enable')));
    assert.ok(calls.some(([, cmd, args]) => cmd === 'systemctl' && args.includes('disable')));
  } finally {
    await rm(systemdUserDir, { recursive: true, force: true });
  }
});
