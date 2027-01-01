import { spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { expandHome, loadConfig } from './config.js';
import { isInsideDirectory } from './fs-utils.js';
import { isMacOS } from './platform.js';

const ALLOWED_ACTIONS = new Set(['ide', 'agy', 'terminal', 'files']);

const LINUX_BINARY_CANDIDATES = {
  ide: [
    join(homedir(), '.local', 'bin', 'agy-ide'),
    'agy-ide',
    'code',
    'cursor',
    'zed',
    'codium',
    'subl',
  ],
  agy: [
    join(homedir(), 'Applications', 'antigravity_app.appimage'),
    'antigravity-app',
  ],
  terminal: [
    '/usr/bin/ghostty',
    'ghostty',
    'ptyxis',
    'kitty',
    'alacritty',
    'gnome-terminal',
    'konsole',
    'xfce4-terminal',
  ],
  files: [
    '/usr/bin/xdg-open',
    'xdg-open',
    'nautilus',
    'dolphin',
    'thunar',
    'nemo',
  ],
};

const MACOS_BINARY_CANDIDATES = {
  ide: [
    join(homedir(), '.local', 'bin', 'agy-ide'),
    'agy-ide',
    'code',
    'cursor',
    'zed',
    'codium',
    'subl',
    '/Applications/Visual Studio Code.app',
    '/Applications/Cursor.app',
    '/Applications/Zed.app',
    '/Applications/Sublime Text.app',
  ],
  agy: [
    '/Applications/Antigravity.app',
    join(homedir(), 'Applications', 'Antigravity.app'),
    'antigravity-app',
  ],
  terminal: [
    '/Applications/Ghostty.app',
    'ghostty',
    '/Applications/iTerm.app',
    '/Applications/Warp.app',
    '/Applications/WezTerm.app',
    'kitty',
    'alacritty',
    '/System/Applications/Utilities/Terminal.app',
  ],
  files: [
    '/usr/bin/open',
    'open',
  ],
};

const BINARY_CANDIDATES = isMacOS() ? MACOS_BINARY_CANDIDATES : LINUX_BINARY_CANDIDATES;

function getCandidatesForPlatform(platform = process.platform) {
  return isMacOS(platform) ? MACOS_BINARY_CANDIDATES : LINUX_BINARY_CANDIDATES;
}

function isMacAppBundle(binPath) {
  return Boolean(binPath && binPath.toLowerCase().endsWith('.app'));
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
  for (const rawCandidate of candidates) {
    if (!rawCandidate) {
      continue;
    }
    const candidate = rawCandidate.startsWith('~') ? expandHome(rawCandidate) : rawCandidate;

    if (isMacOS(platform) && isMacAppBundle(candidate)) {
      try {
        const info = await stat(candidate);
        if (info.isDirectory()) {
          return candidate;
        }
      } catch {
        continue;
      }
      continue;
    }

    if (candidate.includes('/')) {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }

    const pathEnv = process.env.PATH ?? '';
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) {
        continue;
      }
      const fullPath = join(dir, candidate);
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
  const defaults = getCandidatesForPlatform(platform);
  const configLaunchers = options.configLaunchers ?? loadConfig(options.configFile).launchers;

  const listFor = (key) => {
    const override = configLaunchers?.[key];
    return override ? [override] : defaults[key];
  };

  const [ide, agy, terminal, files] = await Promise.all([
    findExecutable(listFor('ide'), platform),
    findExecutable(listFor('agy'), platform),
    findExecutable(listFor('terminal'), platform),
    findExecutable(listFor('files'), platform),
  ]);

  return { ide, agy, terminal, files };
}

export async function detectAvailableLaunchers(options = {}) {
  const resolved = await resolveLauncherCommands(options);
  return {
    ide: Boolean(resolved.ide),
    agy: Boolean(resolved.agy),
    terminal: Boolean(resolved.terminal),
    files: Boolean(resolved.files),
  };
}

export async function describeLaunchers(options = {}) {
  const platform = options.platform ?? process.platform;
  const defaults = getCandidatesForPlatform(platform);
  const [ide, agy, terminal, files] = await Promise.all([
    findExecutable(defaults.ide, platform),
    findExecutable(defaults.agy, platform),
    findExecutable(defaults.terminal, platform),
    findExecutable(defaults.files, platform),
  ]);

  return {
    detected: {
      ide: ide ? basename(ide) : null,
      agy: agy ? basename(agy) : null,
      terminal: terminal ? basename(terminal) : null,
      files: files ? basename(files) : null,
    },
  };
}

export async function validateLaunchDirectory(targetPath, allowedRoot = homedir()) {
  if (!targetPath || typeof targetPath !== 'string') {
    const error = new Error('Target directory path is required');
    error.statusCode = 400;
    throw error;
  }

  let resolvedTarget;
  let resolvedRoot;
  try {
    resolvedTarget = await realpath(resolve(targetPath));
    resolvedRoot = await realpath(resolve(allowedRoot));
  } catch {
    const error = new Error(`Directory does not exist: ${targetPath}`);
    error.statusCode = 404;
    throw error;
  }

  if (!isInsideDirectory(resolvedTarget, resolvedRoot)) {
    const error = new Error('Refusing to open directory outside home directory');
    error.statusCode = 403;
    throw error;
  }

  const info = await stat(resolvedTarget);
  if (!info.isDirectory()) {
    const error = new Error(`Path is not a directory: ${targetPath}`);
    error.statusCode = 400;
    throw error;
  }

  return resolvedTarget;
}

export async function launchAction(action, targetPath, options = {}) {
  if (!ALLOWED_ACTIONS.has(action)) {
    const error = new Error(`Unsupported launch action: ${action}`);
    error.statusCode = 400;
    throw error;
  }

  const platform = options.platform ?? process.platform;
  const dirPath = await validateLaunchDirectory(targetPath, options.allowedRoot ?? homedir());
  const commands = options.commands ?? await resolveLauncherCommands(options);

  let bin;
  let args;
  let env = process.env;

  switch (action) {
    case 'ide':
      bin = commands.ide;
      args = [dirPath];
      break;
    case 'agy': {
      bin = commands.agy;
      ({ args, env } = buildAntigravityAppLaunch(bin, dirPath));
      break;
    }
    case 'terminal':
      bin = commands.terminal;
      args = bin ? terminalArgsFor(bin, dirPath) : [];
      break;
    case 'files':
      bin = commands.files;
      args = [dirPath];
      break;
  }

  if (!bin) {
    const error = new Error(`No launcher available for action "${action}"`);
    error.statusCode = 503;
    throw error;
  }

  let spawnBin = bin;
  let spawnArgs = args;
  if (isMacOS(platform) && isMacAppBundle(bin)) {
    spawnBin = '/usr/bin/open';
    spawnArgs = ['-a', bin, dirPath];
  }

  const spawner = options.spawner ?? spawn;
  const child = spawner(spawnBin, spawnArgs, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    env,
  });

  if (child && typeof child.once === 'function') {
    child.once('error', () => {});
  }
  if (child && typeof child.unref === 'function') {
    child.unref();
  }

  return { launched: true, action, path: dirPath, command: bin };
}

function buildAntigravityAppLaunch(bin, dirPath) {
  const isAppImage = Boolean(bin && bin.toLowerCase().endsWith('.appimage'));
  return {
    args: isAppImage ? ['--no-sandbox', dirPath] : [dirPath],
    env: { ...process.env, DESKTOPINTEGRATION: '1' },
  };
}

export { ALLOWED_ACTIONS, BINARY_CANDIDATES, terminalArgsFor };
