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

test('prefers static dist build for Astro unless SSR entry or explicit proxy is present', async () => {
  const staticDir = await makeTempDir();
  const ssrDir = await makeTempDir();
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

    await writeFile(join(ssrDir, 'astro.config.mjs'), 'export default {};');
    await mkdir(join(ssrDir, 'dist', 'server'), { recursive: true });
    await writeFile(join(ssrDir, 'dist', 'index.html'), '<h1>hi</h1>');
    await writeFile(join(ssrDir, 'dist', 'server', 'entry.mjs'), 'export {};');

    assert.deepEqual(await resolveTarget(ssrDir), {
      driver: 'astro-ssr',
      mode: 'ssr',
      ssrEntry: join(ssrDir, 'dist', 'server', 'entry.mjs'),
    });

    assert.deepEqual(await resolveTarget(ssrDir, { port: 4321 }), {
      driver: 'proxy',
      mode: 'proxy',
      upstream: 'http://localhost:4321',
    });
  } finally {
    await rm(staticDir, { recursive: true, force: true });
    await rm(ssrDir, { recursive: true, force: true });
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
      resolveTarget(dir, { port: 3000, ssrMode: true }),
      /Cannot combine proxy options/,
    );
    await assert.rejects(
      resolveTarget(dir, { staticMode: true, ssrMode: true }),
      /Cannot combine --ssr/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('auto-detects built Nuxt SSR and static generate outputs, and validates explicit --ssr', async () => {
  const ssrDir = await makeTempDir();
  const staticDir = await makeTempDir();
  const unbuiltDir = await makeTempDir();
  try {
    await writeFile(join(ssrDir, 'nuxt.config.ts'), 'export default {};');
    await mkdir(join(ssrDir, '.output', 'server'), { recursive: true });
    await writeFile(join(ssrDir, '.output', 'server', 'index.mjs'), 'export {};');

    assert.deepEqual(await resolveTarget(ssrDir), {
      driver: 'nuxt-ssr',
      mode: 'ssr',
      ssrEntry: join(ssrDir, '.output', 'server', 'index.mjs'),
    });

    assert.deepEqual(await resolveTarget(ssrDir, { ssrMode: true }), {
      driver: 'nuxt-ssr',
      mode: 'ssr',
      ssrEntry: join(ssrDir, '.output', 'server', 'index.mjs'),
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
      resolveTarget(unbuiltDir, { ssrMode: true }),
      /Built SSR server not found/,
    );
  } finally {
    await rm(ssrDir, { recursive: true, force: true });
    await rm(staticDir, { recursive: true, force: true });
    await rm(unbuiltDir, { recursive: true, force: true });
  }
});

test('auto-detects built Next.js, SvelteKit, and Vite outputs', async () => {
  const nextStandalone = await makeTempDir();
  const nextExport = await makeTempDir();
  const nextStart = await makeTempDir();
  const svelteSsr = await makeTempDir();
  const svelteStatic = await makeTempDir();
  const viteStatic = await makeTempDir();

  try {
    // Next.js standalone
    await writeFile(join(nextStandalone, 'next.config.ts'), 'export default {};');
    await mkdir(join(nextStandalone, '.next', 'standalone'), { recursive: true });
    await writeFile(join(nextStandalone, '.next', 'standalone', 'server.js'), '');
    assert.deepEqual(await resolveTarget(nextStandalone), {
      driver: 'next-ssr',
      mode: 'ssr',
      ssrEntry: join(nextStandalone, '.next', 'standalone', 'server.js'),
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
      driver: 'next-ssr',
      mode: 'ssr',
      ssrEntry: join(nextStart, 'node_modules', 'next', 'dist', 'bin', 'next'),
      ssrArgs: ['start', '-H', '127.0.0.1', '-p', '{port}'],
    });

    // SvelteKit adapter-node vs static
    await writeFile(join(svelteSsr, 'svelte.config.js'), 'export default {};');
    await writeFile(join(svelteSsr, 'package.json'), JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0' } }));
    await mkdir(join(svelteSsr, 'build'), { recursive: true });
    await writeFile(join(svelteSsr, 'build', 'index.js'), '');
    assert.deepEqual(await resolveTarget(svelteSsr), {
      driver: 'sveltekit-ssr',
      mode: 'ssr',
      ssrEntry: join(svelteSsr, 'build', 'index.js'),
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

    // Vite static & rejects --ssr clearly
    await writeFile(join(viteStatic, 'vite.config.ts'), 'export default {};');
    await mkdir(join(viteStatic, 'dist'), { recursive: true });
    await writeFile(join(viteStatic, 'dist', 'index.html'), '<h1>vite</h1>');
    assert.deepEqual(await resolveTarget(viteStatic), {
      driver: 'vite-static',
      mode: 'static',
      documentRoot: join(viteStatic, 'dist'),
    });
    await assert.rejects(
      resolveTarget(viteStatic, { ssrMode: true }),
      /vite produces a static build/,
    );
  } finally {
    await Promise.all([
      rm(nextStandalone, { recursive: true, force: true }),
      rm(nextExport, { recursive: true, force: true }),
      rm(nextStart, { recursive: true, force: true }),
      rm(svelteSsr, { recursive: true, force: true }),
      rm(svelteStatic, { recursive: true, force: true }),
      rm(viteStatic, { recursive: true, force: true }),
    ]);
  }
});

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), 'vhost-drivers-'));
}
