import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Vhost, normalizeSiteName, renderVhostBlock } from '../src/vhost.js';

test('normalizeSiteName strips .test and supports subdomains', () => {
  assert.equal(normalizeSiteName('Clipback_Site.test'), 'clipback-site');
  assert.equal(normalizeSiteName('api.My App.test'), 'api.my-app');
  assert.equal(normalizeSiteName('  ---demo---  '), 'demo');
  assert.throws(() => normalizeSiteName('---'), /at least one letter or number/);
});

test('renderVhostBlock renders dual-stack localhost proxy with Host rewrite by default', () => {
  const block = renderVhostBlock({
    serverName: 'clipback-site.test',
    projectRoot: '/home/sven/dev/clipback-site',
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
    serverName: 'svenlaa.test',
    projectRoot: '/home/sven/dev/svenlaa.eu',
    driver: 'astro-static',
    mode: 'static',
    documentRoot: '/home/sven/dev/svenlaa.eu/dist',
    ssl: true,
  });

  assert.match(block, /root \* "\/home\/sven\/dev\/svenlaa\.eu\/dist"/);
  assert.match(block, /try_files \{path\}\.html \{path\} \{path\}\/index\.html/);
  assert.match(block, /handle_errors \{/);
  assert.match(block, /rewrite \* \/404\.html/);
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
      vhostsFile,
      reloadCommand: 'caddy reload',
      restartCommand: 'systemctl --user restart vhost-caddy.service',
      runner: async (command, args) => commands.push([command, args]),
    }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
