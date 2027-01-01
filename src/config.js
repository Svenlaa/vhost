import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const REPO_ROOT = dirname(import.meta.dirname);

export const DEFAULT_CONFIG_FILE = join(homedir(), '.config', 'vhost', 'config.json');
export const DEFAULT_SCAN_DIRS = ['~/dev', '~/Projects'];
export const DEFAULT_TLD = 'test';
export const COMMON_WORKSPACE_DIRS = ['~/dev', '~/Projects', '~/Code', '~/code', '~/workspace', '~/src', '~/repos'];
export const LAUNCHER_KEYS = ['ide', 'agy', 'terminal', 'files'];

function badConfig(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

export function normalizeTld(value) {
  const cleaned = String(value ?? '').trim().replace(/^\.+|\.+$/g, '').toLowerCase();
  if (!cleaned) {
    throw badConfig('TLD cannot be empty');
  }
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(cleaned)) {
    throw badConfig(`Invalid TLD: "${value}". Use letters, numbers, and hyphens (e.g. test, internal).`);
  }
  return cleaned;
}

export function detectDefaultScanDirs(homeDir = homedir()) {
  const found = COMMON_WORKSPACE_DIRS.filter((entry) => {
    const fullPath = entry.startsWith('~/') ? join(homeDir, entry.slice(2)) : entry;
    try {
      return statSync(fullPath).isDirectory();
    } catch {
      return false;
    }
  });
  return found.length > 0 ? found : [...DEFAULT_SCAN_DIRS];
}

export function getRepoRoot() {
  return REPO_ROOT;
}

export function getSetupScriptPath() {
  return join(REPO_ROOT, 'scripts', 'setup.sh');
}

export function expandHome(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed === '~') {
    return homedir();
  }
  if (trimmed.startsWith('~/')) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  return resolve(trimmed);
}

export function loadConfig(configFile = process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE) {
  let stored = {};
  if (configFile && existsSync(configFile)) {
    try {
      const parsed = JSON.parse(readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stored = parsed;
      }
    } catch {
      stored = {};
    }
  }

  let scanDirs = Array.isArray(stored.scanDirs)
    ? stored.scanDirs.map((dir) => String(dir ?? '').trim()).filter(Boolean)
    : [];
  if (scanDirs.length === 0) {
    scanDirs = detectDefaultScanDirs();
  }

  const envScanDirs = process.env.VHOST_SCAN_DIRS?.trim();
  if (envScanDirs) {
    scanDirs = envScanDirs.split(':').map((dir) => dir.trim()).filter(Boolean);
  }

  const rawLaunchers =
    stored.launchers && typeof stored.launchers === 'object' && !Array.isArray(stored.launchers)
      ? stored.launchers
      : {};
  const launchers = Object.fromEntries(
    LAUNCHER_KEYS.map((key) => [key, typeof rawLaunchers[key] === 'string' ? rawLaunchers[key].trim() : '']),
  );

  let tld = DEFAULT_TLD;
  const rawTld = process.env.VHOST_TLD ?? stored.tld;
  if (typeof rawTld === 'string' && rawTld.trim()) {
    try {
      tld = normalizeTld(rawTld);
    } catch {
      tld = DEFAULT_TLD;
    }
  }

  return {
    configFile,
    tld,
    scanDirs,
    resolvedScanDirs: [...new Set(scanDirs.map(expandHome).filter(Boolean))],
    launchers,
  };
}

function validateLauncherCommand(value, key) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    throw badConfig(`Launcher override for "${key}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed && /[\s;&|`$<>\\'"\n\r]/.test(trimmed)) {
    throw badConfig(`Invalid launcher executable for "${key}": must be a single command name or path without spaces or shell characters`);
  }
  return trimmed;
}

export async function saveConfig(
  input,
  configFile = process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE,
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badConfig('Config payload must be a JSON object');
  }

  const current = loadConfig(configFile);
  const tld = input.tld !== undefined ? normalizeTld(input.tld) : current.tld;
  let scanDirs = current.scanDirs;

  if (input.scanDirs !== undefined) {
    if (!Array.isArray(input.scanDirs)) {
      throw badConfig('"scanDirs" must be an array of directory paths');
    }
    const cleaned = [...new Set(
      input.scanDirs.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean),
    )];
    if (cleaned.length === 0) {
      throw badConfig('Provide at least one workspace directory');
    }
    scanDirs = cleaned;
  }

  const launchers = { ...current.launchers };
  if (input.launchers !== undefined) {
    if (!input.launchers || typeof input.launchers !== 'object' || Array.isArray(input.launchers)) {
      throw badConfig('"launchers" must be an object');
    }
    for (const key of LAUNCHER_KEYS) {
      if (key in input.launchers) {
        launchers[key] = validateLauncherCommand(input.launchers[key], key);
      }
    }
  }

  await mkdir(dirname(configFile), { recursive: true });
  await writeFile(configFile, `${JSON.stringify({ tld, scanDirs, launchers }, null, 2)}\n`, 'utf8');

  return {
    configFile,
    tld,
    scanDirs,
    resolvedScanDirs: [...new Set(scanDirs.map(expandHome).filter(Boolean))],
    launchers,
  };
}
