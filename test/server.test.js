import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchAction } from '../src/launchers.js';
import { startDashboardServer } from '../src/server.js';
import { Vhost } from '../src/vhost.js';

test('dashboard server serves HTML with CSP, enforces CSRF/Host/Origin, and supports CRUD', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-server-'));
  const scanDir = join(root, 'workspace');
  const altScanDir = join(root, 'alt-workspace');
  const appDir = join(scanDir, 'demo-app');
  const vhostsFile = join(root, 'vhosts.caddy');
  const configFile = join(root, 'config.json');
  await mkdir(join(appDir, 'public'), { recursive: true });
  await mkdir(altScanDir, { recursive: true });
  await writeFile(join(appDir, 'index.html'), '<h1>Demo</h1>');
  await writeFile(join(appDir, 'public', 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

  const launched = [];
  const vhost = new Vhost({
    cwd: appDir,
    tld: 'test',
    vhostsFile,
    reloadCommand: 'caddy reload',
    restartCommand: 'systemctl --user restart vhost-caddy.service',
    runner: async () => {},
  });
  vhost.doctor = async () => [{ name: 'caddy', ok: true, detail: 'v2.11.9' }];

  const server = await startDashboardServer({
    vhost,
    port: 0,
    host: '127.0.0.1',
    scanDirs: [scanDir],
    configFile,
    allowedRoot: root,
    availableLaunchers: async () => ({ ide: true, agy: true, terminal: true, files: true }),
    launcher: async (action, path, opts) => {
      launched.push({ action, path, allowedRoot: opts?.allowedRoot });
      return { launched: true, action, path };
    },
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = server.csrfToken;

  try {
    // 1. Serves HTML with CSP & embedded token (and supports HEAD)
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const html = await homeRes.text();
    assert.match(html, new RegExp(token));
    for (const staticPath of ['/', '/app.css', '/app.js', '/favicon.svg', '/icons.svg']) {
      const headRes = await fetch(`${baseUrl}${staticPath}`, { method: 'HEAD' });
      assert.equal(headRes.status, 200, `HEAD ${staticPath} should return 200`);
    }

    const iconsRes = await fetch(`${baseUrl}/icons.svg`);
    assert.equal(iconsRes.status, 200);
    assert.match(iconsRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);
    assert.doesNotMatch(iconsRes.headers.get('content-security-policy') ?? '', /\bsandbox\b/);

    // 2. Rejects missing CSRF token on POST
    const noTokenRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ siteName: 'demo', projectDir: appDir }),
    });
    assert.equal(noTokenRes.status, 403);

    // 3. Rejects disallowed Origin
    const badOriginRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ siteName: 'demo', projectDir: appDir }),
    });
    assert.equal(badOriginRes.status, 403);

    // 4. Rejects cross-site Sec-Fetch-Site
    const crossSiteRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ siteName: 'demo', projectDir: appDir }),
    });
    assert.equal(crossSiteRes.status, 403);

    // 5. Rejects non-JSON Content-Type
    const badTypeRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'X-Vhost-Token': token,
      },
      body: 'hi',
    });
    assert.equal(badTypeRes.status, 415);

    // 6. Link, inspect state, toggle SSL, open launcher, and unlink
    const linkRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ siteName: 'demo-app', projectDir: appDir, ssl: true }),
    });
    assert.equal(linkRes.status, 201);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.sites.length, 1);
    assert.equal(state.sites[0].serverName, 'demo-app.test');
    assert.equal(state.projects[0].linked, true);
    assert.match(state.sites[0].faviconUrl ?? '', /^\/api\/favicon\?path=/);

    const favRes = await fetch(`${baseUrl}${state.sites[0].faviconUrl}`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);
    assert.match(favRes.headers.get('content-security-policy') ?? '', /sandbox/);

    const favHeadRes = await fetch(`${baseUrl}${state.sites[0].faviconUrl}`, { method: 'HEAD' });
    assert.equal(favHeadRes.status, 200);

    const selfFavRes = await fetch(`${baseUrl}/favicon.svg`);
    assert.equal(selfFavRes.status, 200);
    assert.match(selfFavRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);

    const outsideFavRes = await fetch(`${baseUrl}/api/favicon?path=${encodeURIComponent('/etc')}`);
    assert.equal(outsideFavRes.status, 403);

    const sslRes = await fetch(`${baseUrl}/api/sites/demo-app.test/ssl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ ssl: false }),
    });
    assert.equal(sslRes.status, 200);
    const sslData = await sslRes.json();
    assert.equal(sslData.site.ssl, false);

    // Edit & rename in place via PUT (must not leave duplicate)
    const renameRes = await fetch(`${baseUrl}/api/sites/demo-app.test`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ siteName: 'demo-renamed', projectDir: appDir, ssl: true }),
    });
    assert.equal(renameRes.status, 200);
    const renameData = await renameRes.json();
    assert.equal(renameData.site.serverName, 'demo-renamed.test');

    const afterRenameState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.deepEqual(afterRenameState.sites.map((s) => s.serverName), ['demo-renamed.test']);

    const openRes = await fetch(`${baseUrl}/api/open`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ action: 'ide', path: appDir }),
    });
    assert.equal(openRes.status, 200);
    assert.deepEqual(launched, [{ action: 'ide', path: appDir, allowedRoot: root }]);

    const badEncodeRes = await fetch(`${baseUrl}/api/sites/%ZZ`, {
      method: 'DELETE',
      headers: { 'X-Vhost-Token': token },
    });
    assert.equal(badEncodeRes.status, 400);

    const delRes = await fetch(`${baseUrl}/api/sites/demo-renamed.test`, {
      method: 'DELETE',
      headers: {
        'X-Vhost-Token': token,
      },
    });
    assert.equal(delRes.status, 200);

    // Settings API GET/PUT round-trip
    const getCfgRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(getCfgRes.status, 200);
    const putCfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ scanDirs: [altScanDir], launchers: { ide: 'code' } }),
    });
    assert.equal(putCfgRes.status, 200);
    const putCfgData = await putCfgRes.json();
    assert.deepEqual(putCfgData.scanDirs, [altScanDir]);
    assert.equal(putCfgData.launchers.ide, 'code');

    // Managed service control endpoint rejects invalid action and returns 404/400 properly
    const badActionRes = await fetch(`${baseUrl}/api/sites/demo.test/service`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ action: 'explode' }),
    });
    assert.equal(badActionRes.status, 400);

    const nuxtDir = join(scanDir, 'service-app');
    await mkdir(join(nuxtDir, '.output', 'server'), { recursive: true });
    await writeFile(join(nuxtDir, 'nuxt.config.ts'), 'export default {};');
    await writeFile(join(nuxtDir, '.output', 'server', 'index.mjs'), 'export {};');
    vhost.serviceManager = {
      allocatePort: async () => 4123,
      installAndStart: async () => {},
      start: async () => {},
      stop: async () => {},
      restart: async () => {},
      status: async () => 'active',
      remove: async () => {},
    };

    const serviceLinkRes = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ siteName: 'service-app', projectDir: nuxtDir, serviceMode: true }),
    });
    assert.equal(serviceLinkRes.status, 201);

    const serviceRestartRes = await fetch(`${baseUrl}/api/sites/service-app.test/service`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Vhost-Token': token,
      },
      body: JSON.stringify({ action: 'restart' }),
    });
    assert.equal(serviceRestartRes.status, 200);
    const serviceRestartData = await serviceRestartRes.json();
    assert.equal(serviceRestartData.serviceStatus, 'active');
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
    await rm(root, { recursive: true, force: true });
  }
});

test('launchAction validates action allowlist and blocks paths outside allowedRoot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vhost-launch-'));
  const inside = join(root, 'inside');
  await mkdir(inside);

  try {
    await assert.rejects(
      launchAction('rm', inside, { allowedRoot: root }),
      /Unsupported launch action/,
    );

    await assert.rejects(
      launchAction('ide', '/etc', { allowedRoot: root }),
      /outside home directory/,
    );

    const spawned = [];
    const result = await launchAction('terminal', inside, {
      allowedRoot: root,
      commands: { terminal: '/usr/bin/ghostty', ide: null, agy: '/home/devuser/Applications/antigravity_app.appimage', files: null },
      spawner: (bin, args, opts) => {
        spawned.push({ bin, args, opts });
        return { unref() {} };
      },
    });

    assert.equal(result.launched, true);
    assert.equal(spawned[0].bin, '/usr/bin/ghostty');
    assert.equal(spawned[0].opts.shell, false);
    assert.deepEqual(spawned[0].args, [`--working-directory=${inside}`]);

    const agyResult = await launchAction('agy', inside, {
      allowedRoot: root,
      commands: { terminal: '/usr/bin/ghostty', ide: null, agy: '/home/devuser/Applications/antigravity_app.appimage', files: null },
      spawner: (bin, args, opts) => {
        spawned.push({ bin, args, opts });
        return { unref() {} };
      },
    });

    assert.equal(agyResult.launched, true);
    assert.equal(spawned[1].bin, '/home/devuser/Applications/antigravity_app.appimage');
    assert.equal(spawned[1].opts.shell, false);
    assert.equal(spawned[1].opts.env.DESKTOPINTEGRATION, '1');
    assert.deepEqual(spawned[1].args, ['--no-sandbox', inside]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
