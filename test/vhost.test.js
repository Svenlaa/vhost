import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vhost, normalizeSiteName, parseManagedSites, renderVhostBlock } from '../src/vhost.js';

test('normalizeSiteName strips .test and supports subdomains', () => {
  assert.equal(normalizeSiteName('Clipback_Site.test'), 'clipback-site');
  assert.equal(normalizeSiteName('api.My App.test'), 'api.my-app');
  assert.equal(normalizeSiteName('  ---demo---  '), 'demo');
  assert.throws(() => normalizeSiteName('---'), /at least one letter or number/);
});

test('renderVhostBlock renders dual-stack localhost proxy with Host rewrite by default', () => {
  const block = renderVhostBlock({
    serverName: 'clipback-site.test',
    projectRoot: '/home/devuser/dev/clipback-site',
    driver: 'nuxt',
    mode: 'proxy',
    upstream: 'http://localhost:3000',
    ssl: true,
    preserveHost: false,
  });

  assert.match(block, /# vhost:meta /);
  assert.match(block, /https:\/\/clipback-site\.test \{/);
  assert.match(block, /tls internal/);
  assert.match(block, /reverse_proxy 127\.0\.0\.1:3000 \[::1\]:3000 \{/);
  assert.match(block, /lb_policy first/);
  assert.match(block, /header_up Host localhost:3000/);
  assert.match(block, /http:\/\/clipback-site\.test \{\n    redir https:\/\/\{host\}\{uri\} permanent/);
});

test('renderVhostBlock respects preserveHost and insecure mode', () => {
  const block = renderVhostBlock({
    serverName: 'api.test',
    driver: 'proxy',
    mode: 'proxy',
    upstream: 'http://localhost:4000',
    ssl: false,
    preserveHost: true,
  });

  assert.doesNotMatch(block, /https:\/\//);
  assert.doesNotMatch(block, /header_up Host/);
  assert.match(block, /http:\/\/api\.test \{/);

  const remoteBlock = renderVhostBlock({
    serverName: 'remote.test',
    driver: 'proxy',
    mode: 'proxy',
    upstream: 'http://127.0.0.1:8080',
    ssl: false,
    preserveHost: false,
  });

  assert.match(remoteBlock, /reverse_proxy http:\/\/127\.0\.0\.1:8080 \{/);
  assert.match(remoteBlock, /header_up Host \{upstream_hostport\}/);
});

test('renderVhostBlock emits clean URL try_files and 404.html handling for static sites', () => {
  const block = renderVhostBlock({
    serverName: 'example.test',
    projectRoot: '/home/devuser/dev/example.org',
    driver: 'astro-static',
    mode: 'static',
    documentRoot: '/home/devuser/dev/example.org/dist',
    ssl: true,
  });

  assert.match(block, /root \* "\/home\/devuser\/dev\/example\.org\/dist"/);
  assert.match(block, /try_files \{path\}\.html \{path\} \{path\}\/index\.html/);
  assert.match(block, /handle_errors \{/);
  assert.match(block, /rewrite \* \/404\.html/);

  const viteBlock = renderVhostBlock({
    serverName: 'spa.test',
    projectRoot: '/tmp/spa',
    driver: 'vite-static',
    mode: 'static',
    documentRoot: '/tmp/spa/dist',
    ssl: true,
  });
  assert.match(viteBlock, /try_files \{path\}\.html \{path\} \{path\}\/index\.html \/index\.html/);

  const nextServiceBlock = renderVhostBlock({
    serverName: 'next.test',
    projectRoot: '/tmp/next',
    driver: 'next-service',
    mode: 'service',
    serviceEntry: '/tmp/next/node_modules/next/dist/bin/next',
    serviceNodeArgs: ['--enable-source-maps'],
    serviceArgs: ['start', '-H', '127.0.0.1', '-p', '{port}'],
    serviceUnit: 'vhost-service-next.test.service',
    upstream: 'http://127.0.0.1:4101',
    ssl: true,
    preserveHost: true,
  });
  const [parsedNext] = parseManagedSites(`# vhost:start next.test\n${nextServiceBlock}\n# vhost:end next.test\n`);
  assert.deepEqual(parsedNext.serviceNodeArgs, ['--enable-source-maps']);
  assert.deepEqual(parsedNext.serviceArgs, ['start', '-H', '127.0.0.1', '-p', '{port}']);

  // Backwards compatibility with legacy vhosts.caddy SSR metadata
  const legacyBlock = `# vhost:start clipback.test
# vhost:meta {"serverName":"clipback.test","projectRoot":"/tmp/clipback","driver":"nuxt-ssr","mode":"ssr","upstream":"http://127.0.0.1:4100","ssrEntry":"/tmp/clipback/.output/server/index.mjs","ssrUnit":"vhost-ssr-clipback.test.service","ssl":true,"preserveHost":true}
https://clipback.test {
    tls internal
    reverse_proxy http://127.0.0.1:4100
}
# vhost:end clipback.test
`;
  const [parsedLegacy] = parseManagedSites(legacyBlock);
  assert.equal(parsedLegacy.mode, 'service');
  assert.equal(parsedLegacy.driver, 'nuxt-service');
  assert.equal(parsedLegacy.serviceEntry, '/tmp/clipback/.output/server/index.mjs');
  assert.equal(parsedLegacy.serviceUnit, 'vhost-ssr-clipback.test.service');
});

test('link, secure, unsecure, and unlink manage Caddyfile blocks cleanly', async () => {
  const fixture = await createFixture();
  try {
    await writeFile(fixture.vhostsFile, '# Keep me\n');

    await fixture.vhost.link({ siteName: 'demo', projectDir: fixture.projectDir });
    let content = await readFile(fixture.vhostsFile, 'utf8');
    assert.match(content, /# Keep me/);
    assert.match(content, /# vhost:start demo\.test/);
    assert.match(content, /https:\/\/demo\.test \{/);

    await fixture.vhost.unsecure({ siteName: 'demo' });
    content = await readFile(fixture.vhostsFile, 'utf8');
    assert.doesNotMatch(content, /https:\/\/demo\.test/);
    assert.match(content, /http:\/\/demo\.test \{/);

    await fixture.vhost.secure({ siteName: 'demo' });
    content = await readFile(fixture.vhostsFile, 'utf8');
    assert.match(content, /https:\/\/demo\.test \{/);

    const unlinked = await fixture.vhost.unlink({ siteName: 'demo.test' });
    assert.equal(unlinked.serverName, 'demo.test');
    assert.equal(await readFile(fixture.vhostsFile, 'utf8'), '# Keep me\n');
  } finally {
    await fixture.cleanup();
  }
});

test('update edits in place, renames without duplicates, and rejects collisions', async () => {
  const fixture = await createFixture();
  try {
    await fixture.vhost.link({ siteName: 'first', projectDir: fixture.projectDir, port: 3000 });
    const secondDir = join(fixture.root, 'second');
    await mkdir(secondDir);
    await fixture.vhost.link({ siteName: 'second', projectDir: secondDir, port: 4000 });

    // Edit in place (change port & SSL)
    const edited = await fixture.vhost.update('first.test', {
      siteName: 'first',
      projectDir: fixture.projectDir,
      port: 3005,
      ssl: false,
    });
    assert.equal(edited.serverName, 'first.test');
    assert.equal(edited.upstream, 'http://localhost:3005');
    assert.equal(edited.ssl, false);

    // Rename without leaving old block behind
    const renamed = await fixture.vhost.update('first.test', {
      siteName: 'renamed',
      projectDir: fixture.projectDir,
      port: 3005,
      ssl: true,
    });
    assert.equal(renamed.serverName, 'renamed.test');

    const sites = await fixture.vhost.listSites();
    assert.deepEqual(sites.map((s) => s.serverName), ['renamed.test', 'second.test']);

    // Reject collision with another existing site
    await assert.rejects(
      fixture.vhost.update('renamed.test', { siteName: 'second', projectDir: fixture.projectDir, port: 3005 }),
      /already linked/,
    );
  } finally {
    await fixture.cleanup();
  }
});

test('unlink without a name matches current project directory', async () => {
  const fixture = await createFixture();
  try {
    await fixture.vhost.link({ siteName: 'custom-name', projectDir: fixture.projectDir });
    const unlinked = await fixture.vhost.unlink();
    assert.equal(unlinked.serverName, 'custom-name.test');
    assert.equal(await readFile(fixture.vhostsFile, 'utf8'), '');
  } finally {
    await fixture.cleanup();
  }
});

test('listSites uses path boundaries instead of naive string prefixes', async () => {
  const fixture = await createFixture();
  try {
    const sibling = `${fixture.projectDir}-other`;
    await mkdir(sibling);

    await fixture.vhost.link({ siteName: 'demo', projectDir: fixture.projectDir });
    await fixture.vhost.link({ siteName: 'other', projectDir: sibling });

    const inDemo = await fixture.vhost.listSites(fixture.projectDir);
    assert.deepEqual(inDemo.map((s) => s.serverName), ['demo.test']);

    const inRoot = await fixture.vhost.listSites(fixture.root);
    assert.deepEqual(inRoot.map((s) => s.serverName), ['demo.test', 'other.test']);
  } finally {
    await fixture.cleanup();
  }
});

test('pruneStaleSites removes sites whose directory no longer exists', async () => {
  const fixture = await createFixture();
  try {
    const gone = join(fixture.root, 'gone-app');
    await mkdir(gone);
    await fixture.vhost.link({ siteName: 'keep', projectDir: fixture.projectDir });
    await fixture.vhost.link({ siteName: 'gone', projectDir: gone });

    await rm(gone, { recursive: true, force: true });
    const pruned = await fixture.vhost.pruneStaleSites();

    assert.deepEqual(pruned.map((s) => s.serverName), ['gone.test']);
    const remaining = await fixture.vhost.listSites();
    assert.deepEqual(remaining.map((s) => s.serverName), ['keep.test']);
  } finally {
    await fixture.cleanup();
  }
});

test('supports custom TLD for link, update, and unlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-tld-'));
  const projectDir = join(root, 'app');
  const vhostsFile = join(root, 'vhosts.caddy');
  await mkdir(projectDir);

  const vhost = new Vhost({
    cwd: projectDir,
    tld: 'internal',
    vhostsFile,
    reloadCommand: 'caddy reload',
    runner: async () => {},
  });

  try {
    const linked = await vhost.link({ siteName: 'demo.internal', projectDir, port: 3000 });
    assert.equal(linked.serverName, 'demo.internal');

    const renamed = await vhost.update('demo', { siteName: 'renamed', projectDir, port: 3001 });
    assert.equal(renamed.serverName, 'renamed.internal');

    const removed = await vhost.unlink({ siteName: 'renamed.internal' });
    assert.equal(removed.serverName, 'renamed.internal');
    assert.equal(await readFile(vhostsFile, 'utf8'), '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeAndApply rolls back vhosts.caddy if reload/validation fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-rollback-'));
  const projectDir = join(root, 'app');
  const vhostsFile = join(root, 'vhosts.caddy');
  await mkdir(projectDir);
  await writeFile(vhostsFile, '# Original config\n');

  const vhost = new Vhost({
    cwd: projectDir,
    tld: 'test',
    vhostsFile,
    reloadCommand: 'caddy reload',
    runner: async () => {
      throw new Error('validation failed');
    },
  });

  try {
    await assert.rejects(
      vhost.link({ siteName: 'bad', projectDir }),
      /validation failed/,
    );
    assert.equal(await readFile(vhostsFile, 'utf8'), '# Original config\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('managed service lifecycle allocates/reuses ports, preserves Host header, controls service, and cleans up on rename/unlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-service-life-'));
  const projectDir = join(root, 'nuxt-app');
  const vhostsFile = join(root, 'vhosts.caddy');
  await mkdir(join(projectDir, '.output', 'server'), { recursive: true });
  await writeFile(join(projectDir, 'nuxt.config.ts'), 'export default {};');
  await writeFile(join(projectDir, '.output', 'server', 'index.mjs'), 'export {};');

  const serviceEvents = [];
  let nextPort = 4100;
  let svcStatus = 'active';
  const serviceManager = {
    allocatePort: async (used) => {
      while (used.has(nextPort)) {
        nextPort += 1;
      }
      return nextPort;
    },
    installAndStart: async (opts) => { serviceEvents.push(['install', opts]); },
    start: async (unit) => { svcStatus = 'active'; serviceEvents.push(['start', unit]); },
    stop: async (unit) => { svcStatus = 'inactive'; serviceEvents.push(['stop', unit]); },
    restart: async (unit) => { svcStatus = 'active'; serviceEvents.push(['restart', unit]); },
    status: async () => svcStatus,
    remove: async (unit) => { serviceEvents.push(['remove', unit]); },
    logs: async (unit, opts) => { serviceEvents.push(['logs', unit, opts]); },
  };

  const vhost = new Vhost({
    cwd: projectDir,
    tld: 'test',
    vhostsFile,
    reloadCommand: 'caddy reload',
    serviceManager,
    runner: async () => {},
  });

  try {
    const linked = await vhost.link({ siteName: 'my-nuxt', projectDir });
    assert.equal(linked.driver, 'nuxt-service');
    assert.equal(linked.mode, 'service');
    assert.equal(linked.upstream, 'http://127.0.0.1:4100');
    assert.equal(linked.preserveHost, true);
    assert.equal(linked.serviceUnit, 'vhost-service-my-nuxt.test.service');

    const caddyText = await readFile(vhostsFile, 'utf8');
    assert.doesNotMatch(caddyText, /header_up Host/);
    assert.match(caddyText, /reverse_proxy http:\/\/127\.0\.0\.1:4100/);

    // Control service
    const stopped = await vhost.controlService('my-nuxt', 'stop');
    assert.equal(stopped.serviceStatus, 'inactive');
    const started = await vhost.controlService('my-nuxt', 'start');
    assert.equal(started.serviceStatus, 'active');

    // Rename reuses port and removes old unit BEFORE starting the new unit
    serviceEvents.length = 0;
    const renamed = await vhost.update('my-nuxt.test', { siteName: 'nuxt-v2', projectDir, serviceMode: true });
    assert.equal(renamed.upstream, 'http://127.0.0.1:4100');
    assert.equal(renamed.serviceUnit, 'vhost-service-nuxt-v2.test.service');
    const removeIdx = serviceEvents.findIndex(([ev, unit]) => ev === 'remove' && unit === 'vhost-service-my-nuxt.test.service');
    const installIdx = serviceEvents.findIndex(([ev, opts]) => ev === 'install' && opts.unitName === 'vhost-service-nuxt-v2.test.service');
    assert.ok(removeIdx >= 0 && installIdx > removeIdx, 'old service unit must be removed before starting renamed unit on reused port');

    // Removing .output does NOT prune managed service site while projectRoot still exists
    await rm(join(projectDir, '.output'), { recursive: true, force: true });
    assert.deepEqual(await vhost.pruneStaleSites(), []);

    // Unlink removes managed service unit
    await vhost.unlink({ siteName: 'nuxt-v2.test' });
    assert.ok(serviceEvents.some(([ev, unit]) => ev === 'remove' && unit === 'vhost-service-nuxt-v2.test.service'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('upsertManagedBlock preserves literal $ sequences and service failure rolls back vhosts.caddy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-dollar-'));
  const dollarDir = join(root, 'app-$&-$$');
  const vhostsFile = join(root, 'vhosts.caddy');
  await mkdir(join(dollarDir, '.output', 'server'), { recursive: true });
  await writeFile(join(dollarDir, 'nuxt.config.ts'), 'export default {};');
  await writeFile(join(dollarDir, '.output', 'server', 'index.mjs'), 'export {};');

  const vhost = new Vhost({
    cwd: dollarDir,
    tld: 'test',
    vhostsFile,
    reloadCommand: 'caddy reload',
    runner: async () => {},
    serviceManager: {
      allocatePort: async () => 4109,
      installAndStart: async () => { throw new Error('systemd boom'); },
      remove: async () => {},
    },
  });

  try {
    // Dollar sequences in static site paths survive re-link/update intact
    await vhost.link({ siteName: 'dollar', projectDir: dollarDir, staticMode: true });
    await vhost.update('dollar.test', { siteName: 'dollar', projectDir: dollarDir, staticMode: true, ssl: false });
    const afterUpdate = await readFile(vhostsFile, 'utf8');
    assert.ok(afterUpdate.includes(dollarDir), 'path containing $& and $$ must not be expanded by String.replace');

    // Service installAndStart failure rolls back vhosts.caddy
    await assert.rejects(
      vhost.link({ siteName: 'broken-service', projectDir: dollarDir, serviceMode: true }),
      /systemd boom/,
    );
    assert.doesNotMatch(await readFile(vhostsFile, 'utf8'), /broken-service\.test/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'vhost-test-'));
  const projectDir = join(root, 'project');
  const vhostsFile = join(root, 'vhosts.caddy');
  const commands = [];
  await mkdir(projectDir);

  return {
    root,
    projectDir,
    vhostsFile,
    commands,
    vhost: new Vhost({
      cwd: projectDir,
      tld: 'test',
      vhostsFile,
      reloadCommand: 'caddy reload',
      restartCommand: 'systemctl --user restart vhost-caddy.service',
      runner: async (command, args) => commands.push([command, args]),
    }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
