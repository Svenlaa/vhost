import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FRAMEWORK_SPECS, WEB_FRAMEWORK_NAMES, prettyDriver } from '../src/drivers.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('package.json maintains zero runtime dependencies and Node >= 24 ESM', async () => {
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies, undefined);
  assert.match(pkg.engines?.node ?? '', />=\s*24/);
});

test('src modules import only node: built-ins or relative paths', async () => {
  const files = (await readdir(join(REPO_ROOT, 'src'))).filter((name) => name.endsWith('.js'));
  for (const file of files) {
    const content = await readFile(join(REPO_ROOT, 'src', file), 'utf8');
    for (const match of content.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
        `src/${file} has disallowed non-stdlib import: ${specifier}`,
      );
    }
  }
});

test('no hardcoded personal paths or emails exist in src, scripts, web, or test', async () => {
  const forbidden = [/\/home\/sven\b/i, /\bsvenlaa\b/i, /\bmail@/i];
  for (const dir of ['src', 'scripts', 'web', 'test']) {
    const entries = await readdir(join(REPO_ROOT, dir));
    for (const entry of entries) {
      if (entry === 'invariants.test.js') {
        continue;
      }
      const content = await readFile(join(REPO_ROOT, dir, entry), 'utf8');
      for (const pattern of forbidden) {
        assert.doesNotMatch(content, pattern, `${dir}/${entry} leaked personal value matching ${pattern}`);
      }
    }
  }
});

test('scripts/setup.sh passes bash -n, uses global-scope DNS IP, and avoids third-party repos', async () => {
  const scriptPath = join(REPO_ROOT, 'scripts', 'setup.sh');
  execFileSync('bash', ['-n', scriptPath]);
  const content = await readFile(scriptPath, 'utf8');
  const codeOnly = content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  assert.match(codeOnly, /198\.18\.53\.1/);
  assert.doesNotMatch(codeOnly, /169\.254\./);
  assert.doesNotMatch(codeOnly, /\bcopr\s+enable\b/i);
  assert.doesNotMatch(codeOnly, /\badd-apt-repository\b/i);
});

test('every FRAMEWORK_SPEC has consistent prettyDriver labels and dashboard icon mappings', async () => {
  const appJs = await readFile(join(REPO_ROOT, 'web', 'app.js'), 'utf8');
  const appCss = await readFile(join(REPO_ROOT, 'web', 'app.css'), 'utf8');

  for (const spec of FRAMEWORK_SPECS) {
    assert.equal(prettyDriver(spec.name), spec.label);
    assert.equal(prettyDriver(`${spec.name}-static`), spec.label);
    if (spec.builds.some((b) => b.mode === 'ssr')) {
      assert.equal(prettyDriver(`${spec.name}-ssr`), `${spec.label} SSR`);
    }
  }

  for (const name of WEB_FRAMEWORK_NAMES) {
    assert.match(appJs, new RegExp(`case '${name}':`), `web/app.js itemVisual() missing case '${name}'`);
    assert.match(appCss, new RegExp(`\\.tone-${name}\\b`), `web/app.css missing .tone-${name} tint rule`);
  }
});

test('dashboard buildSiteRow keeps local site links same-tab (no target=_blank)', async () => {
  const appJs = await readFile(join(REPO_ROOT, 'web', 'app.js'), 'utf8');
  const start = appJs.indexOf('function buildSiteRow(');
  const end = appJs.indexOf('function buildWebAppRow(');
  assert.ok(start >= 0 && end > start, 'Could not locate buildSiteRow in web/app.js');
  const buildSiteRowSource = appJs.slice(start, end);
  assert.doesNotMatch(buildSiteRowSource, /target\s*=\s*['"]_blank['"]/);
});
