import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isProxyTarget, isSpaStaticDriver, normalizeProxyTarget, resolveTarget } from '../src/drivers.js';

test('isProxyTarget and normalizeProxyTarget handle ports and URLs', () => {
  assert.equal(isProxyTarget('3000'), true);
  assert.equal(isProxyTarget(':4321'), true);
  assert.equal(isProxyTarget('localhost:3000'), true);
  assert.equal(isProxyTarget('http://localhost:3000'), true);
  assert.equal(isProxyTarget('https://127.0.0.1:8443'), true);
  assert.equal(isSpaStaticDriver('vite-static'), true);
  assert.equal(isSpaStaticDriver('astro-static'), false);
  assert.equal(isProxyTarget('clipback'), false);
  assert.equal(isProxyTarget('./site'), false);

  assert.equal(normalizeProxyTarget('3000'), 'http://localhost:3000');
  assert.equal(normalizeProxyTarget(':5173'), 'http://localhost:5173');
  assert.equal(normalizeProxyTarget('localhost:4000'), 'http://localhost:4000');
  assert.equal(normalizeProxyTarget('https://127.0.0.1:8443/app'), 'https://127.0.0.1:8443');

  assert.throws(() => normalizeProxyTarget('99999'), /Invalid port number/);
  assert.throws(() => normalizeProxyTarget('ftp://localhost:21'), /Invalid proxy target/);
});

test('detects Nuxt project and reads port from script or .env', async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, 'nuxt.config.ts'), 'export default defineNuxtConfig({});\n');
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      dependencies: { nuxt: '^4.0.0' },
      scripts: { dev: 'nuxt dev' },
    }));

    const defaultResult = await resolveTarget(dir);
    assert.deepEqual(defaultResult, {
      driver: 'nuxt',
      mode: 'proxy',
      upstream: 'http://localhost:3000',
    });

    await writeFile(join(dir, '.env'), 'NUXT_PORT=3100\n');
    const envResult = await resolveTarget(dir);
    assert.equal(envResult.upstream, 'http://localhost:3100');

    await writeFile(join(dir, 'package.json'), JSON.stringify({
      dependencies: { nuxt: '^4.0.0' },
      scripts: { dev: 'nuxt dev --port 3200' },
    }));
    const scriptResult = await resolveTarget(dir);
    assert.equal(scriptResult.upstream, 'http://localhost:3200');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detects Astro, Next, SvelteKit, and Vite defaults', async () => {
  const cases = [
    {
      name: 'astro',
      files: { 'astro.config.mjs': 'export default {};' },
      pkg: { dependencies: { astro: '^5.0.0' } },
      expectedPort: 4321,
    },
    {
      name: 'next',
      files: { 'next.config.ts': 'export default {};' },
      pkg: { dependencies: { next: '^15.0.0' } },
      expectedPort: 3000,
    },
    {
      name: 'sveltekit',
      files: { 'svelte.config.js': 'export default {};' },
      pkg: { devDependencies: { '@sveltejs/kit': '^2.0.0', vite: '^6.0.0' } },
      expectedPort: 5173,
    },
    {
      name: 'vite',
      files: { 'vite.config.ts': 'export default {};' },
      pkg: { devDependencies: { vite: '^6.0.0' } },
      expectedPort: 5173,
    },
  ];

  for (const item of cases) {
    const dir = await makeTempDir();
    try {
      for (const [filename, content] of Object.entries(item.files)) {
        await writeFile(join(dir, filename), content);
      }
      await writeFile(join(dir, 'package.json'), JSON.stringify(item.pkg));

      const result = await resolveTarget(dir);
      assert.equal(result.driver, item.name);
      assert.equal(result.mode, 'proxy');
      assert.equal(result.upstream, `http://localhost:${item.expectedPort}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('prefers static dist build for Astro unless managed service entry or explicit proxy is present', async () => {
  const staticDir = await makeTempDir();
  const serviceDir = await makeTempDir();
  try {
    await writeFile(join(staticDir, 'astro.config.mjs'), 'export default {};');
    await mkdir(join(staticDir, 'dist'));
    await writeFile(join(staticDir, 'dist', 'index.html'), '<h1>prod</h1>');

    assert.deepEqual(await resolveTarget(staticDir), {
      driver: 'astro-static',
      mode: 'static',
      documentRoot: join(staticDir, 'dist'),
    });

    assert.deepEqual(await resolveTarget(staticDir, { port: 4321 }), {
      driver: 'proxy',
      mode: 'proxy',
      upstream: 'http://localhost:4321',
    });

    await writeFile(join(serviceDir, 'astro.config.mjs'), 'export default {};');
    await mkdir(join(serviceDir, 'dist', 'server'), { recursive: true });
    await writeFile(join(serviceDir, 'dist', 'index.html'), '<h1>hi</h1>');
    await writeFile(join(serviceDir, 'dist', 'server', 'entry.mjs'), 'export {};');

    assert.deepEqual(await resolveTarget(serviceDir), {
      driver: 'astro-service',
      mode: 'service',
      serviceEntry: join(serviceDir, 'dist', 'server', 'entry.mjs'),
    });

    assert.deepEqual(await resolveTarget(serviceDir, { port: 4321 }), {
      driver: 'proxy',
      mode: 'proxy',
      upstream: 'http://localhost:4321',
    });
  } finally {
    await rm(staticDir, { recursive: true, force: true });
    await rm(serviceDir, { recursive: true, force: true });
  }
});

test('supports --static on framework projects using build output dirs', async () => {
  const dir = await makeTempDir();
  try {
    await writeFile(join(dir, 'astro.config.mjs'), 'export default {};');
    await mkdir(join(dir, 'dist'));

    const result = await resolveTarget(dir, { staticMode: true });
    assert.deepEqual(result, {
      driver: 'astro-static',
      mode: 'static',
      documentRoot: join(dir, 'dist'),
    });

    const customRoot = await resolveTarget(dir, { root: 'custom' });
    assert.deepEqual(customRoot, {
      driver: 'static',
      mode: 'static',
      documentRoot: join(dir, 'custom'),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detects static-public, static-dist, and fallback static directories', async () => {
  const publicDir = await makeTempDir();
  const distDir = await makeTempDir();
  const plainDir = await makeTempDir();
  try {
    await mkdir(join(publicDir, 'public'));
    await writeFile(join(publicDir, 'public', 'index.html'), '<h1>hi</h1>');
    assert.deepEqual(await resolveTarget(publicDir), {
      driver: 'static-public',
      mode: 'static',
      documentRoot: join(publicDir, 'public'),
    });

    await mkdir(join(distDir, 'dist'));
    await writeFile(join(distDir, 'dist', 'index.html'), '<h1>hi</h1>');
    assert.deepEqual(await resolveTarget(distDir), {
      driver: 'static-dist',
      mode: 'static',
      documentRoot: join(distDir, 'dist'),
    });

    assert.deepEqual(await resolveTarget(plainDir), {
      driver: 'static',
      mode: 'static',
      documentRoot: plainDir,
    });
  } finally {
    await rm(publicDir, { recursive: true, force: true });
    await rm(distDir, { recursive: true, force: true });
    await rm(plainDir, { recursive: true, force: true });
  }
});

test('rejects combining explicit proxy and static options', async () => {
  const dir = await makeTempDir();
  try {
    await assert.rejects(
      resolveTarget(dir, { port: 3000, staticMode: true }),
      /Cannot combine proxy options/,
    );
    await assert.rejects(
      resolveTarget(dir, { port: 3000, serviceMode: true }),
      /Cannot combine proxy options/,
    );
    await assert.rejects(
      resolveTarget(dir, { staticMode: true, serviceMode: true }),
      /Cannot combine --service/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('auto-detects built Nuxt managed service and static generate outputs, and validates explicit --service', async () => {
  const serviceDir = await makeTempDir();
  const staticDir = await makeTempDir();
  const unbuiltDir = await makeTempDir();
  try {
    await writeFile(join(serviceDir, 'nuxt.config.ts'), 'export default {};');
    await mkdir(join(serviceDir, '.output', 'server'), { recursive: true });
    await writeFile(join(serviceDir, '.output', 'server', 'index.mjs'), 'export {};');

    assert.deepEqual(await resolveTarget(serviceDir), {
      driver: 'nuxt-service',
      mode: 'service',
      serviceEntry: join(serviceDir, '.output', 'server', 'index.mjs'),
    });

    assert.deepEqual(await resolveTarget(serviceDir, { serviceMode: true }), {
      driver: 'nuxt-service',
      mode: 'service',
      serviceEntry: join(serviceDir, '.output', 'server', 'index.mjs'),
    });

    await writeFile(join(staticDir, 'nuxt.config.ts'), 'export default {};');
    await mkdir(join(staticDir, '.output', 'public'), { recursive: true });
    await writeFile(join(staticDir, '.output', 'public', 'index.html'), '<h1>generated</h1>');

    assert.deepEqual(await resolveTarget(staticDir), {
      driver: 'nuxt-static',
      mode: 'static',
      documentRoot: join(staticDir, '.output', 'public'),
    });

    await writeFile(join(unbuiltDir, 'nuxt.config.ts'), 'export default {};');
    await assert.rejects(
      resolveTarget(unbuiltDir, { serviceMode: true }),
      /Managed service entrypoint not found/,
    );
  } finally {
    await rm(serviceDir, { recursive: true, force: true });
    await rm(staticDir, { recursive: true, force: true });
    await rm(unbuiltDir, { recursive: true, force: true });
  }
});

test('auto-detects built Next.js, SvelteKit, and Vite outputs', async () => {
  const nextStandalone = await makeTempDir();
  const nextExport = await makeTempDir();
  const nextStart = await makeTempDir();
  const svelteService = await makeTempDir();
  const svelteStatic = await makeTempDir();
  const viteStatic = await makeTempDir();

  try {
    // Next.js standalone
    await writeFile(join(nextStandalone, 'next.config.ts'), 'export default {};');
    await mkdir(join(nextStandalone, '.next', 'standalone'), { recursive: true });
    await writeFile(join(nextStandalone, '.next', 'standalone', 'server.js'), '');
    assert.deepEqual(await resolveTarget(nextStandalone), {
      driver: 'next-service',
      mode: 'service',
      serviceEntry: join(nextStandalone, '.next', 'standalone', 'server.js'),
    });

    // Next.js static export wins over .next/BUILD_ID
    await writeFile(join(nextExport, 'next.config.ts'), 'export default {};');
    await mkdir(join(nextExport, '.next'), { recursive: true });
    await writeFile(join(nextExport, '.next', 'BUILD_ID'), 'abc123');
    await mkdir(join(nextExport, 'out'), { recursive: true });
    await writeFile(join(nextExport, 'out', 'index.html'), '<h1>exported</h1>');
    assert.deepEqual(await resolveTarget(nextExport), {
      driver: 'next-static',
      mode: 'static',
      documentRoot: join(nextExport, 'out'),
    });

    // Next.js standard build uses `next start`
    await writeFile(join(nextStart, 'next.config.ts'), 'export default {};');
    await mkdir(join(nextStart, '.next'), { recursive: true });
    await writeFile(join(nextStart, '.next', 'BUILD_ID'), 'abc123');
    await mkdir(join(nextStart, 'node_modules', 'next', 'dist', 'bin'), { recursive: true });
    await writeFile(join(nextStart, 'node_modules', 'next', 'dist', 'bin', 'next'), '');
    assert.deepEqual(await resolveTarget(nextStart), {
      driver: 'next-service',
      mode: 'service',
      serviceEntry: join(nextStart, 'node_modules', 'next', 'dist', 'bin', 'next'),
      serviceArgs: ['start', '-H', '127.0.0.1', '-p', '{port}'],
    });

    // SvelteKit adapter-node vs static
    await writeFile(join(svelteService, 'svelte.config.js'), 'export default {};');
    await writeFile(join(svelteService, 'package.json'), JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0' } }));
    await mkdir(join(svelteService, 'build'), { recursive: true });
    await writeFile(join(svelteService, 'build', 'index.js'), '');
    assert.deepEqual(await resolveTarget(svelteService), {
      driver: 'sveltekit-service',
      mode: 'service',
      serviceEntry: join(svelteService, 'build', 'index.js'),
    });

    await writeFile(join(svelteStatic, 'svelte.config.js'), 'export default {};');
    await writeFile(join(svelteStatic, 'package.json'), JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0' } }));
    await mkdir(join(svelteStatic, 'build'), { recursive: true });
    await writeFile(join(svelteStatic, 'build', 'index.html'), '<h1>svelte static</h1>');
    assert.deepEqual(await resolveTarget(svelteStatic), {
      driver: 'sveltekit-static',
      mode: 'static',
      documentRoot: join(svelteStatic, 'build'),
    });

    // Vite static & rejects --service clearly
    await writeFile(join(viteStatic, 'vite.config.ts'), 'export default {};');
    await mkdir(join(viteStatic, 'dist'), { recursive: true });
    await writeFile(join(viteStatic, 'dist', 'index.html'), '<h1>vite</h1>');
    assert.deepEqual(await resolveTarget(viteStatic), {
      driver: 'vite-static',
      mode: 'static',
      documentRoot: join(viteStatic, 'dist'),
    });
    await assert.rejects(
      resolveTarget(viteStatic, { serviceMode: true }),
      /vite produces a static build/,
    );
  } finally {
    await Promise.all([
      rm(nextStandalone, { recursive: true, force: true }),
      rm(nextExport, { recursive: true, force: true }),
      rm(nextStart, { recursive: true, force: true }),
      rm(svelteService, { recursive: true, force: true }),
      rm(svelteStatic, { recursive: true, force: true }),
      rm(viteStatic, { recursive: true, force: true }),
    ]);
  }
});

test('auto-detects Hono, Express, Fastify, and Koa Node servers and falls back to proxy when unbuilt', async () => {
  const honoDir = await makeTempDir();
  const expressDir = await makeTempDir();
  const fastifyDir = await makeTempDir();
  const koaDir = await makeTempDir();
  const devDepOnlyDir = await makeTempDir();
  const plainNodeDir = await makeTempDir();

  try {
    // Hono with zero-build native Node TS start script (like tealam)
    await mkdir(join(honoDir, 'src'), { recursive: true });
    await writeFile(join(honoDir, 'src', 'server.ts'), 'export {};\n');
    await writeFile(join(honoDir, 'package.json'), JSON.stringify({
      type: 'module',
      scripts: { start: 'node src/server.ts', dev: 'node --watch src/server.ts' },
      dependencies: { hono: '^5.0.0', '@hono/node-server': '^2.0.0' },
    }));
    assert.deepEqual(await resolveTarget(honoDir), {
      driver: 'hono-service',
      mode: 'service',
      serviceEntry: join(honoDir, 'src', 'server.ts'),
    });

    // Express with NODE_ENV=production, node flags, redundant env-file, and script args
    await mkdir(join(expressDir, 'dist'), { recursive: true });
    await writeFile(join(expressDir, 'dist', 'server.js'), 'export {};\n');
    await writeFile(join(expressDir, 'package.json'), JSON.stringify({
      scripts: {
        start: 'NODE_ENV=production node --enable-source-maps --env-file-if-exists=.env dist/server.js --trust-proxy',
      },
      dependencies: { express: '^5.0.0' },
    }));
    assert.deepEqual(await resolveTarget(expressDir), {
      driver: 'express-service',
      mode: 'service',
      serviceEntry: join(expressDir, 'dist', 'server.js'),
      serviceNodeArgs: ['--enable-source-maps'],
      serviceArgs: ['--trust-proxy'],
    });

    // Fastify with unbuilt start entry falls back to proxy and reads PORT from dev script
    await writeFile(join(fastifyDir, 'package.json'), JSON.stringify({
      scripts: { start: 'node dist/server.js', dev: 'PORT=4040 node --watch src/server.ts' },
      dependencies: { fastify: '^5.0.0' },
    }));
    assert.deepEqual(await resolveTarget(fastifyDir), {
      driver: 'fastify',
      mode: 'proxy',
      upstream: 'http://localhost:4040',
    });
    await assert.rejects(
      resolveTarget(fastifyDir, { serviceMode: true }),
      /package\.json "start": "node <entry>"/,
    );

    // Koa using `node .` resolves package.json main
    await mkdir(join(koaDir, 'src'), { recursive: true });
    await writeFile(join(koaDir, 'src', 'app.js'), 'export {};\n');
    await writeFile(join(koaDir, 'package.json'), JSON.stringify({
      main: 'src/app.js',
      scripts: { start: 'node .' },
      dependencies: { koa: '^3.0.0' },
    }));
    assert.deepEqual(await resolveTarget(koaDir), {
      driver: 'koa-service',
      mode: 'service',
      serviceEntry: join(koaDir, 'src', 'app.js'),
    });

    // devDependencies-only hono/express (e.g. test mock server) is NOT treated as a web server framework
    await writeFile(join(devDepOnlyDir, 'package.json'), JSON.stringify({
      devDependencies: { hono: '^5.0.0', express: '^5.0.0' },
      scripts: { start: 'node cli.js' },
    }));
    await writeFile(join(devDepOnlyDir, 'cli.js'), '');
    assert.deepEqual(await resolveTarget(devDepOnlyDir), {
      driver: 'static',
      mode: 'static',
      documentRoot: devDepOnlyDir,
    });

    // Plain zero-dependency Node server works with explicit --service via scripts.start
    await mkdir(join(plainNodeDir, 'src'), { recursive: true });
    await writeFile(join(plainNodeDir, 'src', 'server.ts'), 'export {};\n');
    await writeFile(join(plainNodeDir, 'package.json'), JSON.stringify({
      scripts: { start: 'node src/server.ts' },
    }));
    assert.deepEqual(await resolveTarget(plainNodeDir, { serviceMode: true }), {
      driver: 'service',
      mode: 'service',
      serviceEntry: join(plainNodeDir, 'src', 'server.ts'),
    });
  } finally {
    await Promise.all([
      rm(honoDir, { recursive: true, force: true }),
      rm(expressDir, { recursive: true, force: true }),
      rm(fastifyDir, { recursive: true, force: true }),
      rm(koaDir, { recursive: true, force: true }),
      rm(devDepOnlyDir, { recursive: true, force: true }),
      rm(plainNodeDir, { recursive: true, force: true }),
    ]);
  }
});

test('rejects unsafe or non-file Node start scripts and path traversal', async () => {
  const dir = await makeTempDir();
  const outsideFile = join(dir, '..', `outside-${Date.now()}.js`);
  try {
    await writeFile(outsideFile, '');
    await writeFile(join(dir, 'server.js'), '');

    const unsafeScripts = [
      'node server.js && echo done',
      'node server.js --port $PORT',
      'node -e "console.log(1)"',
      'node --test server.js',
      `node "../${outsideFile.split('/').at(-1)}"`,
      'tsx server.ts',
    ];

    for (const start of unsafeScripts) {
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        dependencies: { hono: '^5.0.0' },
        scripts: { start },
      }));
      const result = await resolveTarget(dir);
      assert.equal(result.mode, 'proxy', `expected proxy fallback for start script: ${start}`);
      assert.equal(result.driver, 'hono');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), 'vhost-drivers-'));
}
