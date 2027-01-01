import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { FRAMEWORK_SPECS, WEB_FRAMEWORK_NAMES, prettyDriver } from '../src/drivers.js';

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
