import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FRAMEWORK_SPECS, WEB_FRAMEWORK_NAMES, prettyDriver } from '../src/drivers.js';
import { GIT_PROVIDER_SPECS } from '../src/projects.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('scripts/setup.sh passes bash -n, uses global-scope DNS IP, and never silently adds third-party repos', async () => {
  const scriptPath = join(REPO_ROOT, 'scripts', 'setup.sh');
  const macScriptPath = join(REPO_ROOT, 'scripts', 'setup-macos.sh');
  execFileSync('bash', ['-n', scriptPath]);
  execFileSync('bash', ['-n', macScriptPath]);
  const content = await readFile(scriptPath, 'utf8');
  const codeOnly = content
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  assert.match(codeOnly, /198\.18\.53\.1/);
  assert.doesNotMatch(codeOnly, /169\.254\./);
  assert.doesNotMatch(codeOnly, /\bcopr\s+enable\b/i);
  assert.doesNotMatch(codeOnly, /\badd-apt-repository\b/i);
  assert.doesNotMatch(codeOnly, /\bzypper\s+(?:addrepo|ar)\b/i);
  assert.doesNotMatch(codeOnly, /\/etc\/yum\.repos\.d\//);
  assert.doesNotMatch(codeOnly, /\/etc\/apt\/sources\.list\.d\//);
});

test('every FRAMEWORK_SPEC has consistent prettyDriver labels and dashboard icon mappings', async () => {
  const appJs = await readFile(join(REPO_ROOT, 'web', 'app.js'), 'utf8');
  const appCss = await readFile(join(REPO_ROOT, 'web', 'app.css'), 'utf8');

  for (const spec of FRAMEWORK_SPECS) {
    assert.equal(prettyDriver(spec.name), spec.label);
    assert.equal(prettyDriver(`${spec.name}-static`), spec.label);
    if (spec.builds.some((b) => b.mode === 'service')) {
      assert.equal(prettyDriver(`${spec.name}-service`), `${spec.label} Service`);
      assert.equal(prettyDriver(`${spec.name}-ssr`), `${spec.label} Service`);
    }
  }

  for (const name of WEB_FRAMEWORK_NAMES) {
    assert.match(appJs, new RegExp(`case '${name}':`), `web/app.js itemVisual() missing case '${name}'`);
    assert.match(appCss, new RegExp(`\\.tone-${name}\\b`), `web/app.css missing .tone-${name} tint rule`);
  }
});

test('every dashboard SVG icon and Git provider has a matching sprite symbol', async () => {
  const iconsSvg = await readFile(join(REPO_ROOT, 'web', 'icons.svg'), 'utf8');
  const indexHtml = await readFile(join(REPO_ROOT, 'web', 'index.html'), 'utf8');
  const appJs = await readFile(join(REPO_ROOT, 'web', 'app.js'), 'utf8');

  assert.match(iconsSvg, /^<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg">/, 'web/icons.svg must declare SVG namespace');

  const definedSymbols = new Set(
    [...iconsSvg.matchAll(/<symbol\s+id="(i-[a-z0-9-]+)"/g)].map((m) => m[1]),
  );
  assert.ok(definedSymbols.size > 0, 'expected SVG sprite symbols in web/icons.svg');

  const htmlRefs = [...indexHtml.matchAll(/<use\s+href="(?:\/icons\.svg)?#(i-[a-z0-9-]+)"/g)].map((m) => m[1]);
  const jsRefs = [...appJs.matchAll(/'(i-[a-z0-9-]+)'/g)].map((m) => m[1]);

  for (const id of new Set([...htmlRefs, ...jsRefs])) {
    assert.ok(definedSymbols.has(id), `Referenced icon symbol #${id} is missing from web/icons.svg`);
  }

  assert.ok(definedSymbols.has('i-git-generic'), 'Missing fallback generic Git symbol #i-git-generic');
  for (const { id: provider } of GIT_PROVIDER_SPECS) {
    const symbolId = `i-git-${provider}`;
    assert.ok(definedSymbols.has(symbolId), `web/icons.svg missing Git provider symbol #${symbolId}`);
    const keyPattern = provider.includes('-') ? `'${provider}'` : provider;
    assert.match(
      appJs,
      new RegExp(`${keyPattern}:\\s*\\{\\s*icon:\\s*'${symbolId}'`),
      `web/app.js GIT_PROVIDER_VISUALS missing ${provider} -> ${symbolId}`,
    );
  }
});
