import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  detectGitProvider,
  findProjectFavicon,
  getGitInfo,
  parseGitRemoteToWebUrl,
  probeUpstream,
  scanProjects,
} from '../src/projects.js';

test('parseGitRemoteToWebUrl handles SSH, ssh://, and HTTPS remotes', () => {
  assert.equal(
    parseGitRemoteToWebUrl('git@github.com:example/clipback-site.git'),
    'https://github.com/example/clipback-site',
  );
  assert.equal(
    parseGitRemoteToWebUrl('ssh://git@ssh.github.com:443/example/repo.git'),
    'https://github.com/example/repo',
  );
  assert.equal(
    parseGitRemoteToWebUrl('ssh://git@gitlab.com/team/repo.git'),
    'https://gitlab.com/team/repo',
  );
  assert.equal(
    parseGitRemoteToWebUrl('ssh://git@gitlab.company.internal:2222/team/repo.git'),
    'https://gitlab.company.internal/team/repo',
  );
  assert.equal(
    parseGitRemoteToWebUrl('https://github.com/example/example.org.git'),
    'https://github.com/example/example.org',
  );
  assert.equal(parseGitRemoteToWebUrl('/local/path/repo'), null);
  assert.equal(parseGitRemoteToWebUrl(''), null);
});

test('detectGitProvider identifies known providers and returns null for unknown hosts', () => {
  assert.equal(detectGitProvider('git@github.com:Svenlaa/vhost.git'), 'github');
  assert.equal(detectGitProvider('https://github.company.internal/team/app'), 'github');
  assert.equal(detectGitProvider('ssh://git@gitlab.com/team/repo.git'), 'gitlab');
  assert.equal(detectGitProvider('https://gitlab.gnome.org/GNOME/gtk'), 'gitlab');
  assert.equal(detectGitProvider('git@bitbucket.org:team/repo.git'), 'bitbucket');
  assert.equal(detectGitProvider('https://codeberg.org/user/project'), 'codeberg');
  assert.equal(detectGitProvider('https://code.forgejo.org/forgejo/forgejo'), 'forgejo');
  assert.equal(detectGitProvider('https://gitea.home.arpa:3000/user/notes'), 'gitea');
  assert.equal(detectGitProvider('git@git.sr.ht:~user/repo'), 'sourcehut');
  assert.equal(detectGitProvider('https://tangled.org/@user/repo'), 'tangled');
  assert.equal(detectGitProvider('git@tangled.sh:did:plc:abc/repo'), 'tangled');

  // Unrecognized / custom hosts fall back to null (generic Git icon)
  assert.equal(detectGitProvider('https://git.example.com/team/repo'), null);
  assert.equal(detectGitProvider('https://notgithub.com/user/repo'), null);
  assert.equal(detectGitProvider('https://dev.azure.com/org/project/_git/repo'), null);
  assert.equal(detectGitProvider('/local/path/repo'), null);
  assert.equal(detectGitProvider(null), null);
});

test('getGitInfo reports provider for known remotes and null for custom hosts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-git-info-'));
  try {
    const codebergRepo = join(root, 'codeberg-app');
    const customRepo = join(root, 'custom-app');
    await Promise.all([mkdir(codebergRepo), mkdir(customRepo)]);

    execFileSync('git', ['init', '-b', 'main', codebergRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', codebergRepo, 'remote', 'add', 'origin', 'git@codeberg.org:team/app.git']);
    const cbInfo = await getGitInfo(codebergRepo);
    assert.equal(cbInfo.isGit, true);
    assert.equal(cbInfo.repoWebUrl, 'https://codeberg.org/team/app');
    assert.equal(cbInfo.provider, 'codeberg');

    execFileSync('git', ['init', '-b', 'main', customRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', customRepo, 'remote', 'add', 'origin', 'https://git.example.com/team/app.git']);
    const customInfo = await getGitInfo(customRepo);
    assert.equal(customInfo.isGit, true);
    assert.equal(customInfo.repoWebUrl, 'https://git.example.com/team/app');
    assert.equal(customInfo.provider, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('scanProjects detects drivers, skips hidden dirs, and matches linked sites', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-scan-'));
  try {
    const nuxtDir = join(root, 'my-nuxt');
    const staticDir = join(root, 'my-static');
    const hiddenDir = join(root, '.hidden');

    await mkdir(nuxtDir);
    await mkdir(staticDir);
    await mkdir(hiddenDir);
    await writeFile(join(nuxtDir, 'nuxt.config.ts'), 'export default {};\n');
    await writeFile(join(staticDir, 'index.html'), '<h1>hello</h1>');

    const projects = await scanProjects({
      scanDirs: [root],
      linkedSites: [{ serverName: 'my-nuxt.test', projectRoot: nuxtDir }],
    });

    assert.equal(projects.length, 2);
    assert.equal(projects[0].name, 'my-nuxt');
    assert.equal(projects[0].driver, 'nuxt');
    assert.equal(projects[0].linked, true);
    assert.deepEqual(projects[0].linkedServerNames, ['my-nuxt.test']);

    assert.equal(projects[1].name, 'my-static');
    assert.equal(projects[1].driver, 'static');
    assert.equal(projects[1].linked, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('scanProjects classifies web, android, extension, userscript, and dashboard projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-classify-'));
  try {
    const androidDir = join(root, 'my-android');
    const extDir = join(root, 'my-ext');
    const scriptDir = join(root, 'my-script');
    const dashDir = join(root, 'my-dash');

    await Promise.all([
      mkdir(androidDir),
      mkdir(extDir),
      mkdir(scriptDir),
      mkdir(dashDir),
    ]);
    await Promise.all([
      writeFile(join(androidDir, 'build.gradle.kts'), ''),
      writeFile(join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ext' })),
      writeFile(join(scriptDir, 'cool.user.js'), '// ==UserScript==\n'),
    ]);

    const projects = await scanProjects({ scanDirs: [root], selfRoot: dashDir });
    const byName = Object.fromEntries(projects.map((p) => [p.name, p]));

    assert.equal(byName['my-android'].kind, 'android');
    assert.equal(byName['my-android'].webLinkable, false);
    assert.equal(byName['my-ext'].kind, 'extension');
    assert.equal(byName['my-ext'].webLinkable, false);
    assert.equal(byName['my-script'].kind, 'userscript');
    assert.equal(byName['my-script'].webLinkable, false);
    assert.equal(byName['my-dash'].kind, 'dashboard');
    assert.equal(byName['my-dash'].webLinkable, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('scanProjects classifies Hono/Node server projects as web-linkable and ignores devDependency-only repos', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-node-scan-'));
  try {
    const honoDir = join(root, 'tealam');
    const mockLibDir = join(root, 'mock-lib');

    await Promise.all([
      mkdir(join(honoDir, 'src'), { recursive: true }),
      mkdir(join(honoDir, 'public'), { recursive: true }),
      mkdir(mockLibDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(honoDir, 'src', 'server.ts'), 'export {};\n'),
      writeFile(join(honoDir, 'public', 'favicon.svg'), '<svg/>'),
      writeFile(join(honoDir, 'package.json'), JSON.stringify({
        type: 'module',
        scripts: { start: 'node src/server.ts', dev: 'node --watch src/server.ts' },
        dependencies: { hono: '^5.0.0', '@hono/node-server': '^2.2.0' },
      })),
      writeFile(join(mockLibDir, 'package.json'), JSON.stringify({
        devDependencies: { hono: '^5.0.0' },
      })),
    ]);

    const projects = await scanProjects({ scanDirs: [root] });
    const byName = Object.fromEntries(projects.map((p) => [p.name, p]));

    assert.equal(byName.tealam.kind, 'web');
    assert.equal(byName.tealam.kindLabel, 'Hono Service');
    assert.equal(byName.tealam.webLinkable, true);
    assert.equal(byName.tealam.driver, 'hono-service');
    assert.equal(byName.tealam.mode, 'service');
    assert.equal(byName.tealam.serviceEntry, join(honoDir, 'src', 'server.ts'));

    assert.equal(byName['mock-lib'].kind, 'repo');
    assert.equal(byName['mock-lib'].webLinkable, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('findProjectFavicon discovers icons from manifests, HTML links, and directory scan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-fav-'));
  try {
    const extManifestDir = join(root, 'ext-manifest');
    const pwaManifestDir = join(root, 'pwa-manifest');
    const htmlLinkDir = join(root, 'html-link');
    const scanFavDir = join(root, 'scan-fav');
    const scanSizesDir = join(root, 'scan-sizes');
    const unrelatedDir = join(root, 'unrelated');

    await Promise.all([
      mkdir(join(extManifestDir, 'icons'), { recursive: true }),
      mkdir(join(pwaManifestDir, 'public', 'brand'), { recursive: true }),
      mkdir(join(htmlLinkDir, 'assets'), { recursive: true }),
      mkdir(join(scanFavDir, 'public'), { recursive: true }),
      mkdir(join(scanSizesDir, 'public', 'icon'), { recursive: true }),
      mkdir(join(unrelatedDir, 'assets'), { recursive: true }),
    ]);

    await Promise.all([
      // Extension manifest icons object
      writeFile(
        join(extManifestDir, 'manifest.json'),
        JSON.stringify({ manifest_version: 3, icons: { 16: 'icons/small.png', 128: 'icons/big.png' } }),
      ),
      writeFile(join(extManifestDir, 'icons', 'small.png'), 'png'),
      writeFile(join(extManifestDir, 'icons', 'big.png'), 'png'),

      // PWA manifest icons array
      writeFile(
        join(pwaManifestDir, 'public', 'site.webmanifest'),
        JSON.stringify({ icons: [{ src: '/brand/logo.svg', sizes: 'any' }] }),
      ),
      writeFile(join(pwaManifestDir, 'public', 'brand', 'logo.svg'), '<svg/>'),

      // HTML <link rel="icon"> pointing to non-standard name
      writeFile(
        join(htmlLinkDir, 'index.html'),
        '<html><head><link rel="icon" type="image/svg+xml" href="/assets/brand-mark.svg?v=2"></head></html>',
      ),
      writeFile(join(htmlLinkDir, 'assets', 'brand-mark.svg'), '<svg/>'),

      // Scored scan prefers exact favicon.svg over favicon-local.svg
      writeFile(join(scanFavDir, 'public', 'favicon-local.svg'), '<svg/>'),
      writeFile(join(scanFavDir, 'public', 'favicon.svg'), '<svg/>'),

      // Scored scan prefers largest icon size in icon dir
      writeFile(join(scanSizesDir, 'public', 'icon', '16.png'), 'png'),
      writeFile(join(scanSizesDir, 'public', 'icon', '128.png'), 'png'),

      // Unrelated images are ignored
      writeFile(join(unrelatedDir, 'assets', 'screenshot.png'), 'png'),
      writeFile(join(unrelatedDir, 'og.jpg'), 'jpg'),
    ]);

    const extResult = await findProjectFavicon(extManifestDir);
    assert.equal(extResult?.path, join(extManifestDir, 'icons', 'big.png'));
    assert.equal(extResult?.contentType, 'image/png');

    const pwaResult = await findProjectFavicon(pwaManifestDir);
    assert.equal(pwaResult?.path, join(pwaManifestDir, 'public', 'brand', 'logo.svg'));
    assert.match(pwaResult?.contentType ?? '', /^image\/svg\+xml/);

    const htmlResult = await findProjectFavicon(htmlLinkDir);
    assert.equal(htmlResult?.path, join(htmlLinkDir, 'assets', 'brand-mark.svg'));

    const scanFavResult = await findProjectFavicon(scanFavDir);
    assert.equal(scanFavResult?.path, join(scanFavDir, 'public', 'favicon.svg'));

    const scanSizeResult = await findProjectFavicon(scanSizesDir);
    assert.equal(scanSizeResult?.path, join(scanSizesDir, 'public', 'icon', '128.png'));

    assert.equal(await findProjectFavicon(unrelatedDir), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('findProjectFavicon discovers Android raster mipmap launcher icons and falls back cleanly when XML-only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-android-icon-'));
  try {
    const rasterApp = join(root, 'raster-app');
    const xmlOnlyApp = join(root, 'xml-only-app');
    await Promise.all([
      mkdir(join(rasterApp, 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi'), { recursive: true }),
      mkdir(join(xmlOnlyApp, 'app', 'src', 'main', 'res', 'mipmap-anydpi-v26'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(rasterApp, 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi', 'ic_launcher_round.webp'), 'webp'),
      writeFile(join(xmlOnlyApp, 'app', 'src', 'main', 'res', 'mipmap-anydpi-v26', 'ic_launcher.xml'), '<adaptive-icon/>'),
    ]);

    const raster = await findProjectFavicon(rasterApp);
    assert.equal(raster?.path, join(rasterApp, 'app', 'src', 'main', 'res', 'mipmap-xxxhdpi', 'ic_launcher_round.webp'));
    assert.equal(raster?.contentType, 'image/webp');
    assert.equal(await findProjectFavicon(xmlOnlyApp), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('probeUpstream handles invalid or offline upstreams gracefully', async () => {
  const invalid = await probeUpstream('not-a-url');
  assert.deepEqual(invalid, { reachable: false, port: null });

  const offline = await probeUpstream('http://127.0.0.1:1', 100);
  assert.equal(offline.reachable, false);
  assert.equal(offline.port, 1);
});
