import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_CONFIG_FILE = join(homedir(), '.config', 'vhost', 'config.json');
export const DEFAULT_SCAN_DIRS = ['~/dev', '~/Projects'];
export const DEFAULT_TLD = 'test';
export const COMMON_WORKSPACE_DIRS = ['~/dev', '~/Projects', '~/Code', '~/code', '~/workspace', '~/src', '~/repos'];
const LAUNCHER_KEYS = ['ide', 'agy', 'terminal', 'files'];

export function normalizeTld(value) {
  const cleaned = String(value ?? '').trim().replace(/^\.+|\.+$/g, '').toLowerCase();
  if (!cleaned) {
    const error = new Error('TLD cannot be empty');
    error.statusCode = 400;
    throw error;
  }
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(cleaned)) {
    const error = new Error(`Invalid TLD: "${value}". Use letters, numbers, and hyphens (e.g. test, internal).`);
    error.statusCode = 400;
    throw error;
  }
  return cleaned;
}

export function detectDefaultScanDirs(homeDir = homedir()) {
  const found = [];
  for (const entry of COMMON_WORKSPACE_DIRS) {
    const fullPath = entry.startsWith('~/') ? join(homeDir, entry.slice(2)) : entry;
    try {
      if (statSync(fullPath).isDirectory()) {
        found.push(entry);
      }
    } catch {
      continue;
    }
  }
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
    : detectDefaultScanDirs();

  if (scanDirs.length === 0) {
    scanDirs = detectDefaultScanDirs();
  }

  const envScanDirs = process.env.VHOST_SCAN_DIRS;
  if (envScanDirs && envScanDirs.trim()) {
    scanDirs = envScanDirs
      .split(':')
      .map((dir) => dir.trim())
      .filter(Boolean);
  }

  const rawLaunchers =
    stored.launchers && typeof stored.launchers === 'object' && !Array.isArray(stored.launchers)
      ? stored.launchers
      : {};

  const launchers = {};
  for (const key of LAUNCHER_KEYS) {
    const val = typeof rawLaunchers[key] === 'string' ? rawLaunchers[key].trim() : '';
    launchers[key] = val;
  }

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
    const error = new Error(`Launcher override for "${key}" must be a string`);
    error.statusCode = 400;
    throw error;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (/[\s;&|`$<>\\'"\n\r]/.test(trimmed)) {
    const error = new Error(`Invalid launcher executable for "${key}": must be a single command name or path without spaces or shell characters`);
    error.statusCode = 400;
    throw error;
  }
  return trimmed;
}

export async function saveConfig(
  input,
  configFile = process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE,
) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const error = new Error('Config payload must be a JSON object');
    error.statusCode = 400;
    throw error;
  }

  const current = loadConfig(configFile);
  let scanDirs = current.scanDirs;
  let tld = current.tld;

  if (input.tld !== undefined) {
    tld = normalizeTld(input.tld);
  }

  if (input.scanDirs !== undefined) {
    if (!Array.isArray(input.scanDirs)) {
      const error = new Error('"scanDirs" must be an array of directory paths');
      error.statusCode = 400;
      throw error;
    }
    const cleaned = [...new Set(
      input.scanDirs
        .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
        .filter(Boolean),
    )];
    if (cleaned.length === 0) {
      const error = new Error('Provide at least one workspace directory');
      error.statusCode = 400;
      throw error;
    }
    scanDirs = cleaned;
  }

  const launchers = { ...current.launchers };
  if (input.launchers !== undefined) {
    if (!input.launchers || typeof input.launchers !== 'object' || Array.isArray(input.launchers)) {
      const error = new Error('"launchers" must be an object');
      error.statusCode = 400;
      throw error;
    }
    for (const key of LAUNCHER_KEYS) {
      if (key in input.launchers) {
        launchers[key] = validateLauncherCommand(input.launchers[key], key);
      }
    }
  }

  const toWrite = { tld, scanDirs, launchers };
  await mkdir(dirname(configFile), { recursive: true });
  await writeFile(configFile, `${JSON.stringify(toWrite, null, 2)}\n`, 'utf8');

  return {
    configFile,
    tld,
    scanDirs,
    resolvedScanDirs: [...new Set(scanDirs.map(expandHome).filter(Boolean))],
    launchers,
  };
}

export async function readConfigRaw(configFile = process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE) {
  try {
    return JSON.parse(await readFile(configFile, 'utf8'));
  } catch {
    return null;
  }
}
