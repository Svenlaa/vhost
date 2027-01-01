import { readFile, readdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_TLD, loadConfig } from './config.js';
import { resolveTarget } from './drivers.js';
import { buildFaviconUrl, findProjectFavicon } from './favicons.js';

const execFileAsync = promisify(execFile);
const SELF_ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))));

const PRETTY_DRIVERS = {
  nuxt: 'Nuxt',
  'nuxt-static': 'Nuxt',
  'nuxt-ssr': 'Nuxt SSR',
  next: 'Next.js',
  'next-static': 'Next.js',
  'next-ssr': 'Next.js SSR',
  astro: 'Astro',
  'astro-static': 'Astro',
  'astro-ssr': 'Astro SSR',
  sveltekit: 'SvelteKit',
  'sveltekit-static': 'SvelteKit',
  'sveltekit-ssr': 'SvelteKit SSR',
  vite: 'Vite',
  'vite-static': 'Vite',
  proxy: 'Proxy',
  'static-public': 'Static Site',
  'static-dist': 'Static Site',
  static: 'Static Site',
};

const WEB_FRAMEWORK_DRIVERS = new Set(['nuxt', 'next', 'astro', 'sveltekit', 'vite']);

export function prettyDriver(driver) {
  return PRETTY_DRIVERS[driver] ?? driver ?? 'Project';
}

export function getDefaultScanDirs(configFile) {
  return loadConfig(configFile).resolvedScanDirs;
}

export function parseGitRemoteToWebUrl(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  // SCP-style SSH: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^[^@\s]+@([^:\s]+):([^:\s].*)$/);
  if (scpMatch) {
    const [, host, rawPath] = scpMatch;
    const cleanPath = rawPath.replace(/\.git$/i, '').replace(/^\/+/, '');
    if (!cleanPath) {
      return null;
    }
    return `https://${host}/${cleanPath}`;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === 'ssh:' || parsed.protocol === 'git:' || parsed.protocol === 'git+ssh:') {
    const cleanPath = parsed.pathname.replace(/\.git$/i, '').replace(/^\/+/, '');
    if (!cleanPath || !parsed.hostname) {
      return null;
    }
    return `https://${parsed.hostname}/${cleanPath}`;
  }

  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    const cleanPath = parsed.pathname.replace(/\.git$/i, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  }

  return null;
}

export async function getGitInfo(dirPath) {
  if (!dirPath) {
    return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null };
  }

  try {
    const { stdout: inside } = await execFileAsync(
      'git',
      ['-C', dirPath, 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8', timeout: 1500 },
    );
    if (inside.trim() !== 'true') {
      return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null };
    }
  } catch {
    return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null };
  }

  let branch = null;
  let remoteUrl = null;

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dirPath, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { encoding: 'utf8', timeout: 1500 },
    );
    branch = stdout.trim() || null;
  } catch {
    branch = null;
  }

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dirPath, 'remote', 'get-url', 'origin'],
      { encoding: 'utf8', timeout: 1500 },
    );
    remoteUrl = stdout.trim() || null;
  } catch {
    remoteUrl = null;
  }

  return {
    isGit: true,
    branch,
    remoteUrl,
    repoWebUrl: parseGitRemoteToWebUrl(remoteUrl),
  };
}

export async function probeUpstream(upstream, timeoutMs = 250) {
  if (!upstream) {
    return { reachable: false, port: null };
  }

  let parsed;
  try {
    parsed = new URL(upstream);
  } catch {
    return { reachable: false, port: null };
  }

  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { reachable: false, port: null };
  }

  const hosts = parsed.hostname === 'localhost'
    ? ['127.0.0.1', '::1']
    : [parsed.hostname.replace(/^\[|\]$/g, '')];

  const reachable = await Promise.any(hosts.map((host) => tcpConnect(host, port, timeoutMs)))
    .then(() => true)
    .catch(() => false);

  return { reachable, port };
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise(true);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(null));
    socket.once('timeout', () => finish(new Error('timeout')));
    socket.once('error', (err) => finish(err));
  });
}

export async function classifyProject(projectPath, detected, selfRoot = SELF_ROOT, tld = DEFAULT_TLD) {
  if (resolve(projectPath) === resolve(selfRoot)) {
    return {
      kind: 'dashboard',
      kindLabel: 'Dashboard',
      webLinkable: false,
      builtinUrl: `https://vhost.${tld}`,
    };
  }

  if (WEB_FRAMEWORK_DRIVERS.has(detected.driver.replace(/-(?:static|ssr)$/, ''))) {
    return {
      kind: 'web',
      kindLabel: prettyDriver(detected.driver),
      webLinkable: true,
    };
  }

  let rootEntries = [];
  try {
    rootEntries = await readdir(projectPath);
  } catch {
    rootEntries = [];
  }
  const names = new Set(rootEntries);

  if (rootEntries.some((name) => name.endsWith('.user.js'))) {
    return {
      kind: 'userscript',
      kindLabel: 'Userscript',
      webLinkable: false,
    };
  }

  const hasWxtConfig = ['wxt.config.ts', 'wxt.config.js', 'wxt.config.mjs'].some((f) => names.has(f));
  if (hasWxtConfig || (names.has('manifest.json') && await isExtensionManifest(join(projectPath, 'manifest.json')))) {
    return {
      kind: 'extension',
      kindLabel: 'Extension',
      webLinkable: false,
    };
  }

  if (
    names.has('build.gradle.kts') ||
    names.has('build.gradle') ||
    names.has('settings.gradle.kts') ||
    names.has('AndroidManifest.xml')
  ) {
    return {
      kind: 'android',
      kindLabel: 'Android',
      webLinkable: false,
    };
  }

  const hasStaticIndex =
    names.has('index.html') ||
    await exists(join(projectPath, 'public', 'index.html')) ||
    await exists(join(projectPath, 'dist', 'index.html'));

  if (hasStaticIndex) {
    return {
      kind: 'web',
      kindLabel: 'Static Site',
      webLinkable: true,
    };
  }

  if (names.has('package.json') && await hasPackageBin(join(projectPath, 'package.json'))) {
    return {
      kind: 'cli',
      kindLabel: 'CLI Tool',
      webLinkable: false,
    };
  }

  return {
    kind: 'repo',
    kindLabel: 'Project',
    webLinkable: false,
  };
}

async function isExtensionManifest(manifestPath) {
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
    return parsed && typeof parsed === 'object' && 'manifest_version' in parsed;
  } catch {
    return false;
  }
}

async function hasPackageBin(pkgPath) {
  try {
    const parsed = JSON.parse(await readFile(pkgPath, 'utf8'));
    return Boolean(parsed?.bin);
  } catch {
    return false;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function scanProjects({
  scanDirs = getDefaultScanDirs(),
  linkedSites = [],
  selfRoot = SELF_ROOT,
  tld = DEFAULT_TLD,
} = {}) {
  const seen = new Set();
  const projects = [];

  for (const scanDir of scanDirs) {
    const resolvedBase = resolve(scanDir);
    let entries;
    try {
      entries = await readdir(resolvedBase, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) {
        continue;
      }
      const projectPath = join(resolvedBase, entry.name);
      if (seen.has(projectPath)) {
        continue;
      }
      seen.add(projectPath);

      try {
        const info = await stat(projectPath);
        if (!info.isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }

      const detected = await resolveTarget(projectPath).catch(() => ({
        driver: 'static',
        mode: 'static',
        documentRoot: projectPath,
      }));

      const [git, classification, live, favicon] = await Promise.all([
        getGitInfo(projectPath),
        classifyProject(projectPath, detected, selfRoot, tld),
        detected.mode === 'proxy' ? probeUpstream(detected.upstream) : Promise.resolve(null),
        findProjectFavicon(projectPath),
      ]);

      const matchingSites = linkedSites.filter(
        (site) =>
          (site.projectRoot && resolve(site.projectRoot) === projectPath) ||
          (site.documentRoot && resolve(site.documentRoot) === projectPath),
      );

      const faviconUrl = classification.kind === 'dashboard'
        ? '/favicon.svg'
        : buildFaviconUrl(projectPath, favicon);

      projects.push({
        name: entry.name,
        path: projectPath,
        scanRoot: resolvedBase,
        driver: detected.driver,
        mode: detected.mode,
        ...classification,
        faviconUrl,
        ...(detected.upstream ? { upstream: detected.upstream } : {}),
        ...(detected.documentRoot ? { documentRoot: detected.documentRoot } : {}),
        ...(detected.ssrEntry ? { ssrEntry: detected.ssrEntry } : {}),
        ...(detected.ssrArgs?.length ? { ssrArgs: detected.ssrArgs } : {}),
        ...(live ? { live } : {}),
        git,
        linkedServerNames: matchingSites.map((site) => site.serverName),
        linked: matchingSites.length > 0,
      });
    }
  }

  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

export { buildFaviconUrl, findProjectFavicon };
