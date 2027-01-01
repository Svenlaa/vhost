import { readFile, readdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_TLD, loadConfig } from './config.js';
import { WEB_FRAMEWORK_NAMES, prettyDriver, resolveTarget } from './drivers.js';
import { buildFaviconUrl, findProjectFavicon } from './favicons.js';
import { exists } from './fs-utils.js';

const execFileAsync = promisify(execFile);
const SELF_ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))));

export { prettyDriver };

export function getDefaultScanDirs(configFile) {
  return loadConfig(configFile).resolvedScanDirs;
}

export const GIT_PROVIDER_SPECS = Object.freeze([
  { id: 'github', label: 'GitHub' },
  { id: 'gitlab', label: 'GitLab' },
  { id: 'bitbucket', label: 'Bitbucket' },
  { id: 'codeberg', label: 'Codeberg' },
  { id: 'forgejo', label: 'Forgejo' },
  { id: 'gitea', label: 'Gitea' },
  { id: 'sourcehut', label: 'SourceHut' },
  { id: 'tangled', label: 'Tangled' },
]);

export const GIT_PROVIDERS = Object.freeze(GIT_PROVIDER_SPECS.map((spec) => spec.id));

function normalizeRemoteWebUrl(host, cleanPath, protocol = 'https:') {
  if (host.toLowerCase() === 'ssh.github.com') {
    return `https://github.com/${cleanPath}`;
  }
  return `${protocol}//${host}/${cleanPath}`;
}

export function parseGitRemoteToWebUrl(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  // SCP-style SSH: git@github.com:owner/repo.git (must not have a URL scheme like ssh://)
  const scpMatch = trimmed.match(/^[^@\s/:]+@([^:\s/]+):([^:\s].*)$/);
  if (scpMatch) {
    const [, host, rawPath] = scpMatch;
    const cleanPath = rawPath.replace(/\.git$/i, '').replace(/^\/+/, '');
    if (!cleanPath) {
      return null;
    }
    return normalizeRemoteWebUrl(host, cleanPath);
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
    return normalizeRemoteWebUrl(parsed.hostname, cleanPath);
  }

  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    const cleanPath = parsed.pathname.replace(/\.git$/i, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  }

  return null;
}

export function detectGitProvider(remoteOrWebUrl) {
  if (!remoteOrWebUrl || typeof remoteOrWebUrl !== 'string') {
    return null;
  }

  const webUrl = /^https?:\/\//i.test(remoteOrWebUrl.trim())
    ? remoteOrWebUrl.trim()
    : parseGitRemoteToWebUrl(remoteOrWebUrl);
  if (!webUrl) {
    return null;
  }

  let host;
  try {
    host = new URL(webUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }

  if (!host) {
    return null;
  }

  const labels = host.split('.');
  const firstLabel = labels.length >= 2 ? labels[0] : '';

  if (host === 'github.com' || host.endsWith('.github.com') || firstLabel === 'github') {
    return 'github';
  }
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com') || firstLabel === 'gitlab') {
    return 'gitlab';
  }
  if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org') || firstLabel === 'bitbucket') {
    return 'bitbucket';
  }
  if (host === 'codeberg.org' || host.endsWith('.codeberg.org')) {
    return 'codeberg';
  }
  if (host === 'forgejo.org' || host.endsWith('.forgejo.org') || firstLabel === 'forgejo') {
    return 'forgejo';
  }
  if (
    host === 'gitea.com' ||
    host.endsWith('.gitea.com') ||
    host === 'gitea.io' ||
    host.endsWith('.gitea.io') ||
    firstLabel === 'gitea'
  ) {
    return 'gitea';
  }
  if (
    host === 'sr.ht' ||
    host.endsWith('.sr.ht') ||
    host === 'sourcehut.org' ||
    host.endsWith('.sourcehut.org')
  ) {
    return 'sourcehut';
  }
  if (
    host === 'tangled.sh' ||
    host.endsWith('.tangled.sh') ||
    host === 'tangled.org' ||
    host.endsWith('.tangled.org')
  ) {
    return 'tangled';
  }

  return null;
}

export async function getGitInfo(dirPath) {
  if (!dirPath) {
    return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null, provider: null };
  }

  try {
    const { stdout: inside } = await execFileAsync(
      'git',
      ['-C', dirPath, 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8', timeout: 1500 },
    );
    if (inside.trim() !== 'true') {
      return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null, provider: null };
    }
  } catch {
    return { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null, provider: null };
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

  const repoWebUrl = parseGitRemoteToWebUrl(remoteUrl);
  return {
    isGit: true,
    branch,
    remoteUrl,
    repoWebUrl,
    provider: detectGitProvider(repoWebUrl ?? remoteUrl),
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

  if (WEB_FRAMEWORK_NAMES.has(detected.driver.replace(/-(?:static|service|ssr)$/, ''))) {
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
        ...(detected.serviceEntry ? { serviceEntry: detected.serviceEntry } : {}),
        ...(detected.serviceNodeArgs?.length ? { serviceNodeArgs: detected.serviceNodeArgs } : {}),
        ...(detected.serviceArgs?.length ? { serviceArgs: detected.serviceArgs } : {}),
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
