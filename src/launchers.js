import { spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { LAUNCHER_KEYS, expandHome, loadConfig } from './config.js';
import { isInsideDirectory } from './fs-utils.js';
import { isMacOS } from './platform.js';

const ALLOWED_ACTIONS = new Set(LAUNCHER_KEYS);

const LINUX_CANDIDATES = {
  ide: [join(homedir(), '.local', 'bin', 'agy-ide'), 'agy-ide', 'code', 'cursor', 'zed', 'codium', 'subl'],
  agy: [join(homedir(), 'Applications', 'antigravity_app.appimage'), 'antigravity-app'],
  terminal: ['/usr/bin/ghostty', 'ghostty', 'ptyxis', 'kitty', 'alacritty', 'gnome-terminal', 'konsole', 'xfce4-terminal'],
  files: ['/usr/bin/xdg-open', 'xdg-open', 'nautilus', 'dolphin', 'thunar', 'nemo'],
};

const MACOS_CANDIDATES = {
  ide: [
    join(homedir(), '.local', 'bin', 'agy-ide'), 'agy-ide', 'code', 'cursor', 'zed', 'codium', 'subl',
    '/Applications/Visual Studio Code.app', '/Applications/Cursor.app', '/Applications/Zed.app', '/Applications/Sublime Text.app',
  ],
  agy: ['/Applications/Antigravity.app', join(homedir(), 'Applications', 'Antigravity.app'), 'antigravity-app'],
  terminal: [
    '/Applications/Ghostty.app', 'ghostty', '/Applications/iTerm.app', '/Applications/Warp.app',
    '/Applications/WezTerm.app', 'kitty', 'alacritty', '/System/Applications/Utilities/Terminal.app',
  ],
  files: ['/usr/bin/open', 'open'],
};

function isMacAppBundle(binPath) {
  return Boolean(binPath?.toLowerCase().endsWith('.app'));
}

function terminalArgsFor(binPath, dirPath) {
  const name = basename(binPath).toLowerCase();
  if (name === 'ptyxis') {
    return ['--new-window', `--working-directory=${dirPath}`];
  }
  if (name === 'kitty') {
    return ['--directory', dirPath];
  }
  if (name === 'konsole') {
    return ['--workdir', dirPath];
  }
  return [`--working-directory=${dirPath}`];
}

async function findExecutable(candidates, platform = process.platform) {
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);

  for (const rawCandidate of candidates) {
    if (!rawCandidate) {
      continue;
    }
    const candidate = rawCandidate.startsWith('~') ? expandHome(rawCandidate) : rawCandidate;

    if (isMacOS(platform) && isMacAppBundle(candidate)) {
      try {
        if ((await stat(candidate)).isDirectory()) {
          return candidate;
        }
      } catch {
        continue;
      }
      continue;
    }

    const targets = candidate.includes('/') ? [candidate] : pathDirs.map((dir) => join(dir, candidate));
    for (const fullPath of targets) {
      try {
        await access(fullPath, constants.X_OK);
        return fullPath;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function resolveLauncherCommands(options = {}) {
  const platform = options.platform ?? process.platform;
  const defaults = isMacOS(platform) ? MACOS_CANDIDATES : LINUX_CANDIDATES;
  const overrides = options.useDefaultsOnly
    ? {}
    : (options.configLaunchers ?? loadConfig(options.configFile).launchers);

  const entries = await Promise.all(
    LAUNCHER_KEYS.map(async (key) => [
      key,
      await findExecutable(overrides?.[key] ? [overrides[key]] : defaults[key], platform),
    ]),
  );
  return Object.fromEntries(entries);
}

export async function detectAvailableLaunchers(options = {}) {
  const resolved = await resolveLauncherCommands(options);
  return Object.fromEntries(LAUNCHER_KEYS.map((key) => [key, Boolean(resolved[key])]));
}

export async function describeLaunchers(options = {}) {
  const resolved = await resolveLauncherCommands({ ...options, useDefaultsOnly: true });
  return {
    detected: Object.fromEntries(LAUNCHER_KEYS.map((key) => [key, resolved[key] ? basename(resolved[key]) : null])),
  };
}

export async function validateLaunchDirectory(targetPath, allowedRoot = homedir()) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw httpError(400, 'Target directory path is required');
  }

  let resolvedTarget;
  let resolvedRoot;
  try {
    resolvedTarget = await realpath(resolve(targetPath));
    resolvedRoot = await realpath(resolve(allowedRoot));
  } catch {
    throw httpError(404, `Directory does not exist: ${targetPath}`);
  }

  if (!isInsideDirectory(resolvedTarget, resolvedRoot)) {
    throw httpError(403, 'Refusing to open directory outside home directory');
  }
  if (!(await stat(resolvedTarget)).isDirectory()) {
    throw httpError(400, `Path is not a directory: ${targetPath}`);
  }

  return resolvedTarget;
}

export async function launchAction(action, targetPath, options = {}) {
  if (!ALLOWED_ACTIONS.has(action)) {
    throw httpError(400, `Unsupported launch action: ${action}`);
  }

  const platform = options.platform ?? process.platform;
  const dirPath = await validateLaunchDirectory(targetPath, options.allowedRoot ?? homedir());
  const commands = options.commands ?? await resolveLauncherCommands(options);
  const bin = commands[action];

  if (!bin) {
    throw httpError(503, `No launcher available for action "${action}"`);
  }

  let args = [dirPath];
  let env = process.env;
  if (action === 'terminal') {
    args = terminalArgsFor(bin, dirPath);
  } else if (action === 'agy') {
    args = bin.toLowerCase().endsWith('.appimage') ? ['--no-sandbox', dirPath] : [dirPath];
    env = { ...process.env, DESKTOPINTEGRATION: '1' };
  }

  const useMacOpen = isMacOS(platform) && isMacAppBundle(bin);
  const spawner = options.spawner ?? spawn;
  const child = spawner(useMacOpen ? '/usr/bin/open' : bin, useMacOpen ? ['-a', bin, dirPath] : args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    env,
  });

  child?.once?.('error', () => {});
  child?.unref?.();

  return { launched: true, action, path: dirPath, command: bin };
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export { ALLOWED_ACTIONS, terminalArgsFor };
