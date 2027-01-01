import { readFile, readdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_TLD, getRepoRoot, loadConfig } from './config.js';
import { WEB_FRAMEWORK_NAMES, prettyDriver, resolveTarget } from './drivers.js';
import { buildFaviconUrl, findProjectFavicon } from './favicons.js';
import { exists } from './fs-utils.js';

const execFileAsync = promisify(execFile);
const SELF_ROOT = resolve(getRepoRoot());

export { prettyDriver, buildFaviconUrl, findProjectFavicon };

export function getDefaultScanDirs(configFile) {
  return loadConfig(configFile).resolvedScanDirs;
}

export const GIT_PROVIDER_SPECS = Object.freeze([
  { id: 'github', label: 'GitHub', domains: ['github.com'], labelPrefix: 'github' },
  { id: 'gitlab', label: 'GitLab', domains: ['gitlab.com'], labelPrefix: 'gitlab' },
  { id: 'bitbucket', label: 'Bitbucket', domains: ['bitbucket.org'], labelPrefix: 'bitbucket' },
  { id: 'codeberg', label: 'Codeberg', domains: ['codeberg.org'] },
  { id: 'forgejo', label: 'Forgejo', domains: ['forgejo.org'], labelPrefix: 'forgejo' },
  { id: 'gitea', label: 'Gitea', domains: ['gitea.com', 'gitea.io'], labelPrefix: 'gitea' },
  { id: 'sourcehut', label: 'SourceHut', domains: ['sr.ht', 'sourcehut.org'] },
  { id: 'tangled', label: 'Tangled', domains: ['tangled.sh', 'tangled.org'] },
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

  // SCP-style SSH: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^[^@\s/:]+@([^:\s/]+):([^:\s].*)$/);
  if (scpMatch) {
    const cleanPath = scpMatch[2].replace(/\.git$/i, '').replace(/^\/+/, '');
    return cleanPath ? normalizeRemoteWebUrl(scpMatch[1], cleanPath) : null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === 'ssh:' || parsed.protocol === 'git:' || parsed.protocol === 'git+ssh:') {
    const cleanPath = parsed.pathname.replace(/\.git$/i, '').replace(/^\/+/, '');
    return cleanPath && parsed.hostname ? normalizeRemoteWebUrl(parsed.hostname, cleanPath) : null;
  }

  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\.git$/i, '')}`;
  }

  return null;
}

export function detectGitProvider(remoteOrWebUrl) {
  if (!remoteOrWebUrl || typeof remoteOrWebUrl !== 'string') {
    return null;
  }
  const trimmed = remoteOrWebUrl.trim();
  const webUrl = /^https?:\/\//i.test(trimmed) ? trimmed : parseGitRemoteToWebUrl(trimmed);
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

  for (const spec of GIT_PROVIDER_SPECS) {
    if (
      spec.domains.some((d) => host === d || host.endsWith(`.${d}`)) ||
      (spec.labelPrefix && firstLabel === spec.labelPrefix)
    ) {
      return spec.id;
    }
  }
  return null;
}

async function gitOut(dirPath, args) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dirPath, ...args], {
      encoding: 'utf8',
      timeout: 1500,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function getGitInfo(dirPath) {
  const empty = { isGit: false, branch: null, remoteUrl: null, repoWebUrl: null, provider: null };
  if (!dirPath || await gitOut(dirPath, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    return empty;
  }

  const [branch, remoteUrl] = await Promise.all([
    gitOut(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitOut(dirPath, ['remote', 'get-url', 'origin']),
  ]);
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
      err ? rejectPromise(err) : resolvePromise(true);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(null));
    socket.once('timeout', () => finish(new Error('timeout')));
    socket.once('error', finish);
  });
}

export async function classifyProject(projectPath, detected, selfRoot = SELF_ROOT, tld = DEFAULT_TLD) {
  if (resolve(projectPath) === resolve(selfRoot)) {
    return { kind: 'dashboard', kindLabel: 'Dashboard', webLinkable: false, builtinUrl: `https://vhost.${tld}` };
  }

  if (WEB_FRAMEWORK_NAMES.has(detected.driver.replace(/-(?:static|service)$/, ''))) {
    return { kind: 'web', kindLabel: prettyDriver(detected.driver), webLinkable: true };
  }

  let rootEntries = [];
  try {
    rootEntries = await readdir(projectPath);
  } catch {
    rootEntries = [];
  }
  const names = new Set(rootEntries);

  if (rootEntries.some((name) => name.endsWith('.user.js'))) {
    return { kind: 'userscript', kindLabel: 'Userscript', webLinkable: false };
  }

  const hasWxt = ['wxt.config.ts', 'wxt.config.js', 'wxt.config.mjs'].some((f) => names.has(f));
  if (hasWxt || (names.has('manifest.json') && await hasJsonField(join(projectPath, 'manifest.json'), 'manifest_version'))) {
    return { kind: 'extension', kindLabel: 'Extension', webLinkable: false };
  }

  if (['build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'AndroidManifest.xml'].some((f) => names.has(f))) {
    return { kind: 'android', kindLabel: 'Android', webLinkable: false };
  }

  if (
    names.has('index.html') ||
    await exists(join(projectPath, 'public', 'index.html')) ||
    await exists(join(projectPath, 'dist', 'index.html'))
  ) {
    return { kind: 'web', kindLabel: 'Static Site', webLinkable: true };
  }

  if (names.has('package.json') && await hasJsonField(join(projectPath, 'package.json'), 'bin')) {
    return { kind: 'cli', kindLabel: 'CLI Tool', webLinkable: false };
  }

  return { kind: 'repo', kindLabel: 'Project', webLinkable: false };
}

async function hasJsonField(filePath, field) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed[field]);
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
  const candidates = [];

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
      candidates.push({ name: entry.name, projectPath, scanRoot: resolvedBase });
    }
  }

  const projects = (await Promise.all(candidates.map(async ({ name, projectPath, scanRoot }) => {
    try {
      if (!(await stat(projectPath)).isDirectory()) {
        return null;
      }
    } catch {
      return null;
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

    return {
      name,
      path: projectPath,
      scanRoot,
      driver: detected.driver,
      mode: detected.mode,
      ...classification,
      faviconUrl: classification.kind === 'dashboard' ? '/favicon.svg' : buildFaviconUrl(projectPath, favicon),
      ...(detected.upstream ? { upstream: detected.upstream } : {}),
      ...(detected.documentRoot ? { documentRoot: detected.documentRoot } : {}),
      ...(detected.serviceEntry ? { serviceEntry: detected.serviceEntry } : {}),
      ...(detected.serviceNodeArgs?.length ? { serviceNodeArgs: detected.serviceNodeArgs } : {}),
      ...(detected.serviceArgs?.length ? { serviceArgs: detected.serviceArgs } : {}),
      ...(live ? { live } : {}),
      git,
      linkedServerNames: matchingSites.map((site) => site.serverName),
      linked: matchingSites.length > 0,
    };
  }))).filter(Boolean);

  return projects.sort((a, b) => a.name.localeCompare(b.name));
}
