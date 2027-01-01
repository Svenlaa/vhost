import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SCAN_DIRS,
  DEFAULT_TLD,
  detectDefaultScanDirs,
  expandHome,
  getRepoRoot,
  getSetupScriptPath,
  loadConfig,
  normalizeTld,
  saveConfig,
} from '../src/config.js';

test('getRepoRoot and getSetupScriptPath resolve dynamically', () => {
  assert.ok(getRepoRoot().length > 0);
  assert.equal(getSetupScriptPath(), join(getRepoRoot(), 'scripts', 'setup.sh'));
});

test('expandHome resolves ~ and ~/ paths', () => {
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/code/app'), join(homedir(), 'code', 'app'));
  assert.equal(expandHome(''), '');
});

test('detectDefaultScanDirs picks existing common folders and falls back cleanly', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'vhost-home-'));
  try {
    assert.deepEqual(detectDefaultScanDirs(fakeHome), DEFAULT_SCAN_DIRS);

    await mkdir(join(fakeHome, 'Code'));
    await mkdir(join(fakeHome, 'workspace'));
    assert.deepEqual(detectDefaultScanDirs(fakeHome), ['~/Code', '~/workspace']);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('normalizeTld validates and normalizes custom TLDs', () => {
  assert.equal(normalizeTld('.TEST.'), 'test');
  assert.equal(normalizeTld('Internal'), 'internal');
  assert.equal(normalizeTld('home.arpa'), 'home.arpa');
  assert.throws(() => normalizeTld(''), /cannot be empty/);
  assert.throws(() => normalizeTld('bad tld!'), /Invalid TLD/);
});

test('loadConfig returns defaults when file does not exist and saveConfig round-trips', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vhost-config-'));
  const configFile = join(dir, 'config.json');
  const prevEnv = process.env.VHOST_SCAN_DIRS;
  const prevTld = process.env.VHOST_TLD;
  delete process.env.VHOST_SCAN_DIRS;
  delete process.env.VHOST_TLD;

  try {
    const initial = loadConfig(configFile);
    assert.deepEqual(initial.scanDirs, detectDefaultScanDirs());
    assert.equal(initial.tld, DEFAULT_TLD);
    assert.equal(initial.launchers.ide, '');

    const saved = await saveConfig(
      {
        tld: '.Internal',
        scanDirs: ['~/Code', '~/workspace', '~/Code'],
        launchers: { ide: 'cursor', terminal: 'kitty', agy: '' },
      },
      configFile,
    );

    assert.equal(saved.tld, 'internal');
    assert.deepEqual(saved.scanDirs, ['~/Code', '~/workspace']);
    assert.deepEqual(saved.resolvedScanDirs, [
      join(homedir(), 'Code'),
      join(homedir(), 'workspace'),
    ]);
    assert.equal(saved.launchers.ide, 'cursor');
    assert.equal(saved.launchers.terminal, 'kitty');
    assert.equal(saved.launchers.agy, '');

    const reloaded = loadConfig(configFile);
    assert.equal(reloaded.tld, 'internal');
    assert.deepEqual(reloaded.scanDirs, ['~/Code', '~/workspace']);
    assert.equal(reloaded.launchers.ide, 'cursor');

    await assert.rejects(
      saveConfig({ scanDirs: [] }, configFile),
      /at least one workspace directory/,
    );
    await assert.rejects(
      saveConfig({ tld: 'bad tld' }, configFile),
      /Invalid TLD/,
    );
    await assert.rejects(
      saveConfig({ launchers: { ide: 'code; rm -rf /' } }, configFile),
      /Invalid launcher executable/,
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env.VHOST_SCAN_DIRS;
    } else {
      process.env.VHOST_SCAN_DIRS = prevEnv;
    }
    if (prevTld === undefined) {
      delete process.env.VHOST_TLD;
    } else {
      process.env.VHOST_TLD = prevTld;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
