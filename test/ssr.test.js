import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SsrServiceManager,
  allocateSsrPort,
  renderSsrServiceUnit,
  ssrUnitName,
} from '../src/ssr.js';

test('ssrUnitName sanitizes server names into valid systemd unit names without dot/hyphen collisions', () => {
  assert.equal(ssrUnitName('clipback-site.test'), 'vhost-ssr-clipback-site.test.service');
  assert.equal(ssrUnitName('My App_1.internal'), 'vhost-ssr-my-app-1.internal.service');
  assert.notEqual(ssrUnitName('foo-bar.test'), ssrUnitName('foo.bar.test'));
  assert.equal(ssrUnitName('...'), 'vhost-ssr-app.service');
});

test('renderSsrServiceUnit produces production systemd unit with env-file support', () => {
  const unit = renderSsrServiceUnit({
    serverName: 'clipback.test',
    projectRoot: '/home/devuser/dev/clipback',
    ssrEntry: '/home/devuser/dev/clipback/.output/server/index.mjs',
    port: 4102,
    nodeBin: '/usr/bin/node',
  });

  assert.match(unit, /WorkingDirectory="\/home\/devuser\/dev\/clipback"/);
  assert.match(unit, /Environment=NODE_ENV=production/);
  assert.match(unit, /Environment=HOST=127\.0\.0\.1/);
  assert.match(unit, /Environment=HOSTNAME=127\.0\.0\.1/);
  assert.match(unit, /Environment=PORT=4102/);
  assert.match(unit, /Environment=NITRO_HOST=127\.0\.0\.1/);
  assert.match(unit, /Environment=NITRO_PORT=4102/);
  assert.match(unit, /Environment=ORIGIN=https:\/\/clipback\.test/);
  assert.match(unit, /Environment="PATH=.*"/);
  assert.match(unit, /ExecStart="\/usr\/bin\/node" --env-file-if-exists=\.env --env-file-if-exists=\.env\.local "\/home\/devuser\/dev\/clipback\/\.output\/server\/index\.mjs"/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /WantedBy=default\.target/);

  const dollarUnit = renderSsrServiceUnit({
    serverName: 'dollar.test',
    projectRoot: '/tmp/$HOME/app',
    ssrEntry: '/tmp/$HOME/app/server.js',
    port: 4106,
    nodeBin: '/usr/bin/node',
  });
  assert.match(dollarUnit, /WorkingDirectory="\/tmp\/\$\$HOME\/app"/);
  assert.throws(
    () => renderSsrServiceUnit({
      serverName: 'bad.test',
      projectRoot: '/tmp/app\nExecStart=/bin/sh',
      ssrEntry: '/tmp/app/server.js',
      port: 4107,
      nodeBin: '/usr/bin/node',
    }),
    /newlines/,
  );

  const nextUnit = renderSsrServiceUnit({
    serverName: 'web.test',
    projectRoot: '/home/devuser/dev/web',
    ssrEntry: '/home/devuser/dev/web/node_modules/next/dist/bin/next',
    ssrArgs: ['start', '-H', '127.0.0.1', '-p', '{port}'],
    port: 4105,
    ssl: false,
    nodeBin: '/usr/bin/node',
  });
  assert.match(nextUnit, /Environment=ORIGIN=http:\/\/web\.test/);
  assert.match(nextUnit, /"\/home\/devuser\/dev\/web\/node_modules\/next\/dist\/bin\/next" "start" "-H" "127\.0\.0\.1" "-p" "4105"/);
});

test('allocateSsrPort skips used and already-bound ports', async () => {
  const blocker = net.createServer();
  await new Promise((resolvePromise) => blocker.listen(0, '127.0.0.1', resolvePromise));
  const blockedPort = blocker.address().port;

  try {
    const port = await allocateSsrPort(new Set([blockedPort - 1]), {
      startPort: blockedPort - 1,
      endPort: blockedPort + 5,
    });
    assert.equal(port, blockedPort + 1);
  } finally {
    await new Promise((resolvePromise) => blocker.close(resolvePromise));
  }
});

test('SsrServiceManager manages unit file lifecycle via injected runner', async () => {
  const systemdUserDir = await mkdtemp(join(tmpdir(), 'vhost-ssr-units-'));
  const calls = [];
  let activeState = 'active';

  const manager = new SsrServiceManager({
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
      ssrEntry: '/tmp/demo/.output/server/index.mjs',
      port: 4100,
    });
    assert.equal(installed.unitName, 'vhost-ssr-demo.test.service');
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
