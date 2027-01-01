import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from './config.js';
import { resolveTarget } from './drivers.js';

const execFileAsync = promisify(execFile);
const SELF_ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))));

const PRETTY_DRIVERS = {
  nuxt: 'Nuxt',
  'nuxt-static': 'Nuxt',
  next: 'Next.js',
  'next-static': 'Next.js',
  astro: 'Astro',
  'astro-static': 'Astro',
  sveltekit: 'SvelteKit',
  'sveltekit-static': 'SvelteKit',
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

  // URL-style: ssh://git@host/owner/repo.git or https://host/owner/repo.git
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

export async function classifyProject(projectPath, detected, selfRoot = SELF_ROOT) {
  if (resolve(projectPath) === resolve(selfRoot)) {
    return {
      kind: 'dashboard',
      kindLabel: 'Dashboard',
      webLinkable: false,
      builtinUrl: 'https://vhost.test',
    };
  }

  if (WEB_FRAMEWORK_DRIVERS.has(detected.driver.replace(/-static$/, ''))) {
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

const FAVICON_MIME_TYPES = {
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

const MANIFEST_FILES = [
  'manifest.json',
  'public/manifest.json',
  'public/site.webmanifest',
  'site.webmanifest',
];

const HTML_ENTRY_FILES = [
  'index.html',
  'public/index.html',
  'web/index.html',
  'src/index.html',
  'app/index.html',
  'dist/index.html',
];

const SCAN_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.nuxt',
  '.output',
  '.next',
  '.astro',
  'build',
  'target',
  'vendor',
  '.gradle',
  '.idea',
  '.venv',
  '__pycache__',
]);

const MAX_ICON_SCAN_DEPTH = 3;

export async function findProjectFavicon(dirPath) {
  if (!dirPath) {
    return null;
  }

  let resolvedDir;
  try {
    resolvedDir = await realpath(resolve(dirPath));
  } catch {
    return null;
  }

  // 1. Check WebExtension / Web App manifests
  const fromManifest = await findFaviconFromManifests(resolvedDir);
  if (fromManifest) {
    return fromManifest;
  }

  // 2. Check HTML <link rel="icon"> declarations
  const fromHtml = await findFaviconFromHtml(resolvedDir);
  if (fromHtml) {
    return fromHtml;
  }

  // 3. Bounded scored directory scan for obvious icon files
  const fromScan = await findFaviconByScan(resolvedDir);
  if (fromScan) {
    return fromScan;
  }

  // 4. Android adaptive vector XML or mipmap raster launcher icons
  return findAndroidLauncherIcon(resolvedDir);
}

async function resolveSafeImage(resolvedDir, candidatePath) {
  try {
    const info = await stat(candidatePath);
    if (!info.isFile()) {
      return null;
    }
    const realCandidate = await realpath(candidatePath);
    const rel = relative(resolvedDir, realCandidate);
    if (rel === '' || rel.startsWith('..') || rel.split(sep)[0] === '..') {
      return null;
    }
    const ext = extname(realCandidate).toLowerCase();
    const contentType = FAVICON_MIME_TYPES[ext];
    if (!contentType) {
      return null;
    }
    return { path: realCandidate, contentType };
  } catch {
    return null;
  }
}

async function resolveDeclaredIcon(resolvedDir, baseDir, rawHref) {
  if (!rawHref || typeof rawHref !== 'string') {
    return null;
  }
  const cleaned = rawHref.trim().split(/[?#]/)[0];
  if (!cleaned || /^(?:https?:)?\/\//i.test(cleaned) || /^data:/i.test(cleaned)) {
    return null;
  }

  if (cleaned.startsWith('/')) {
    const rel = cleaned.replace(/^\/+/, '');
    const roots = [
      join(resolvedDir, 'public'),
      join(resolvedDir, 'static'),
      join(resolvedDir, 'web'),
      resolvedDir,
    ];
    for (const root of roots) {
      const hit = await resolveSafeImage(resolvedDir, join(root, rel));
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  return resolveSafeImage(resolvedDir, join(baseDir, cleaned));
}

function parseLargestSize(value) {
  if (!value || typeof value !== 'string') {
    return 0;
  }
  if (/any/i.test(value)) {
    return 10000;
  }
  let max = 0;
  for (const match of value.matchAll(/(\d+)\s*[x×]\s*(\d+)/gi)) {
    max = Math.max(max, Number(match[1]), Number(match[2]));
  }
  if (max === 0 && /^\d+$/.test(value.trim())) {
    max = Number(value.trim());
  }
  return max;
}

async function findFaviconFromManifests(resolvedDir) {
  for (const relManifest of MANIFEST_FILES) {
    const manifestPath = join(resolvedDir, relManifest);
    let parsed;
    try {
      parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.icons) {
      continue;
    }

    const baseDir = dirname(manifestPath);
    const candidates = [];

    if (Array.isArray(parsed.icons)) {
      for (const entry of parsed.icons) {
        if (!entry || typeof entry.src !== 'string') {
          continue;
        }
        const isSvg = /\.svg(?:[?#]|$)/i.test(entry.src) || /svg/i.test(entry.type ?? '');
        const size = parseLargestSize(entry.sizes);
        candidates.push({ src: entry.src, score: (isSvg ? 20000 : 0) + size });
      }
    } else if (typeof parsed.icons === 'object') {
      for (const [sizeKey, src] of Object.entries(parsed.icons)) {
        if (typeof src !== 'string') {
          continue;
        }
        const numericSize = Number.parseInt(sizeKey, 10) || 0;
        const preferred = numericSize >= 32 ? 1000 + numericSize : numericSize;
        const isSvg = /\.svg(?:[?#]|$)/i.test(src);
        candidates.push({ src, score: (isSvg ? 20000 : 0) + preferred });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const candidate of candidates) {
      const hit = await resolveDeclaredIcon(resolvedDir, baseDir, candidate.src);
      if (hit) {
        return hit;
      }
    }
  }

  return null;
}

function getHtmlAttr(tag, attrName) {
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const match = tag.match(regex);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

async function findFaviconFromHtml(resolvedDir) {
  for (const relHtml of HTML_ENTRY_FILES) {
    const htmlPath = join(resolvedDir, relHtml);
    let content;
    try {
      content = await readFile(htmlPath, 'utf8');
    } catch {
      continue;
    }

    const baseDir = dirname(htmlPath);
    const candidates = [];

    for (const match of content.matchAll(/<link\b[^>]*>/gi)) {
      const tag = match[0];
      const rel = getHtmlAttr(tag, 'rel').toLowerCase();
      if (!rel || !/\bicon\b/.test(rel) || rel.includes('mask-icon')) {
        continue;
      }
      const href = getHtmlAttr(tag, 'href');
      if (!href) {
        continue;
      }
      const isApple = rel.includes('apple-touch-icon');
      const isSvg = /\.svg(?:[?#]|$)/i.test(href) || /svg/i.test(getHtmlAttr(tag, 'type'));
      const sizes = parseLargestSize(getHtmlAttr(tag, 'sizes'));
      const score = (isApple ? 0 : 1000) + (isSvg ? 500 : 0) + Math.min(sizes, 256);
      candidates.push({ href, score });
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const candidate of candidates) {
      const hit = await resolveDeclaredIcon(resolvedDir, baseDir, candidate.href);
      if (hit) {
        return hit;
      }
    }
  }

  return null;
}

function scoreScannedIcon(relPath) {
  const ext = extname(relPath).toLowerCase();
  if (!FAVICON_MIME_TYPES[ext]) {
    return -1;
  }

  const parts = relPath.split(/[\\/]/);
  const fileName = parts.at(-1).toLowerCase();
  const baseName = fileName.slice(0, fileName.length - ext.length);
  const parentDir = (parts.at(-2) ?? '').toLowerCase();
  const depth = parts.length - 1;

  let nameScore = 0;
  if (baseName === 'favicon') {
    nameScore = 100;
  } else if (baseName.startsWith('favicon')) {
    nameScore = 75;
    if (/(?:-local|-dev|-square-white)$/.test(baseName)) {
      nameScore -= 10;
    }
  } else if (baseName.startsWith('ic_launcher')) {
    nameScore = 65;
  } else if (baseName === 'icon' || baseName === 'app-icon' || baseName.startsWith('icon-')) {
    nameScore = 55;
  } else if ((parentDir === 'icon' || parentDir === 'icons') && /^\d+$/.test(baseName)) {
    nameScore = 55;
  } else {
    return -1;
  }

  const dirBoosts = {
    public: 22,
    web: 20,
    static: 20,
    '': 18,
    icons: 16,
    icon: 16,
    app: 12,
    src: 10,
    assets: 8,
    dist: 4,
  };
  const topDir = depth === 0 ? '' : parts[0].toLowerCase();
  const dirScore = (dirBoosts[topDir] ?? 0) - depth * 2;

  let formatScore = 0;
  if (ext === '.svg') {
    formatScore = 30;
  } else if (ext === '.png' || ext === '.webp') {
    formatScore = 15;
    const sizeMatch = baseName.match(/(\d{2,3})/);
    if (sizeMatch) {
      const size = Number(sizeMatch[1]);
      formatScore += Math.min(Math.floor(size / 16), 12);
    }
  } else if (ext === '.ico') {
    formatScore = 10;
  }

  return nameScore + dirScore + formatScore;
}

async function findFaviconByScan(resolvedDir) {
  const candidates = [];

  async function walk(currentDir, depth) {
    if (depth > MAX_ICON_SCAN_DEPTH) {
      return;
    }
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SCAN_SKIP_DIRS.has(entry.name.toLowerCase())) {
          continue;
        }
        if (depth < MAX_ICON_SCAN_DEPTH) {
          await walk(fullPath, depth + 1);
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }
      const relPath = relative(resolvedDir, fullPath);
      const score = scoreScannedIcon(relPath);
      if (score >= 0) {
        candidates.push({ fullPath, score, relPath });
      }
    }
  }

  await walk(resolvedDir, 0);
  candidates.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));

  for (const candidate of candidates) {
    const hit = await resolveSafeImage(resolvedDir, candidate.fullPath);
    if (hit) {
      return hit;
    }
  }

  return null;
}

const ANDROID_RES_DIRS = ['app/src/main/res', 'src/main/res'];
const ANDROID_ADAPTIVE_FILES = [
  'mipmap-anydpi-v26/ic_launcher.xml',
  'mipmap-anydpi-v26/ic_launcher_round.xml',
  'mipmap-anydpi/ic_launcher.xml',
];
const ANDROID_MIPMAP_DENSITIES = [
  'mipmap-xxxhdpi',
  'mipmap-xxhdpi',
  'mipmap-xhdpi',
  'mipmap-hdpi',
  'mipmap-mdpi',
];
const ANDROID_MIPMAP_NAMES = [
  'ic_launcher_round.webp',
  'ic_launcher_round.png',
  'ic_launcher.webp',
  'ic_launcher.png',
];

async function findAndroidLauncherIcon(resolvedDir) {
  for (const relRes of ANDROID_RES_DIRS) {
    const resDir = join(resolvedDir, relRes);
    let resolvedRes;
    try {
      resolvedRes = await realpath(resDir);
      const rel = relative(resolvedDir, resolvedRes);
      if (rel.startsWith('..') || rel.split(sep)[0] === '..') {
        continue;
      }
      if (!(await stat(resolvedRes)).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    // Prefer Adaptive Icon XML (rendered cleanly to sandboxed SVG)
    for (const relXml of ANDROID_ADAPTIVE_FILES) {
      const xmlPath = join(resolvedRes, relXml);
      let xml;
      try {
        xml = await readFile(xmlPath, 'utf8');
      } catch {
        continue;
      }
      const svgBody = await renderAndroidAdaptiveIcon(resolvedRes, xml);
      if (svgBody) {
        return {
          path: xmlPath,
          contentType: 'image/svg+xml; charset=utf-8',
          svgBody,
        };
      }
    }

    // Fallback to raster mipmap launcher icons
    for (const density of ANDROID_MIPMAP_DENSITIES) {
      for (const name of ANDROID_MIPMAP_NAMES) {
        const hit = await resolveSafeImage(resolvedDir, join(resolvedRes, density, name));
        if (hit) {
          return hit;
        }
      }
    }
  }

  return null;
}

function getXmlAttr(fragment, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = fragment.match(new RegExp(`\\b${escaped}\\s*=\\s*"([^"]*)"`));
  return match ? match[1] : null;
}

function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseAndroidColor(rawColor) {
  if (!rawColor) {
    return null;
  }
  const trimmed = rawColor.trim();
  if (trimmed === '@android:color/transparent') {
    return { color: 'none', alpha: 0 };
  }
  if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
    const alpha = Number.parseInt(trimmed.slice(1, 3), 16) / 255;
    if (alpha === 0) {
      return { color: 'none', alpha: 0 };
    }
    return {
      color: `#${trimmed.slice(3)}`,
      alpha: alpha < 1 ? Number(alpha.toFixed(3)) : 1,
    };
  }
  if (/^#[0-9a-f]{6}$/i.test(trimmed) || /^#[0-9a-f]{3}$/i.test(trimmed)) {
    return { color: trimmed, alpha: 1 };
  }
  return null;
}

async function resolveAndroidColorRef(resDir, ref) {
  const direct = parseAndroidColor(ref);
  if (direct) {
    return direct;
  }
  const match = ref?.match(/^@color\/([A-Za-z0-9_.-]+)$/);
  if (!match) {
    return null;
  }
  const colorName = match[1];
  try {
    const colorsXml = await readFile(join(resDir, 'values', 'colors.xml'), 'utf8');
    const regex = new RegExp(`<color\\s+name="${colorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>([^<]+)</color>`);
    const found = colorsXml.match(regex);
    return found ? parseAndroidColor(found[1]) : null;
  } catch {
    return null;
  }
}

async function resolveAndroidLayer(resDir, drawableRef, idPrefix) {
  if (!drawableRef) {
    return null;
  }

  const color = await resolveAndroidColorRef(resDir, drawableRef);
  if (color) {
    if (color.color === 'none') {
      return { defs: [], body: '' };
    }
    const opacityAttr = color.alpha < 1 ? ` fill-opacity="${color.alpha}"` : '';
    return {
      defs: [],
      body: `<rect x="0" y="0" width="108" height="108" fill="${escapeXmlAttr(color.color)}"${opacityAttr}/>`,
    };
  }

  const match = drawableRef.match(/^@drawable\/([A-Za-z0-9_.-]+)$/);
  if (!match) {
    return null;
  }

  const name = match[1];
  const drawableDirs = ['drawable', 'drawable-v24', 'drawable-anydpi-v26'];
  for (const dir of drawableDirs) {
    try {
      const content = await readFile(join(resDir, dir, `${name}.xml`), 'utf8');
      if (/<vector\b/.test(content)) {
        return convertAndroidVectorXml(content, idPrefix);
      }
    } catch {
      continue;
    }
  }

  return null;
}

function convertAndroidVectorXml(xml, idPrefix) {
  const defs = [];
  const elements = [];
  let gradCounter = 0;

  // Match both paired <path ...>...</path> and self-closing <path .../>
  const pathRegex = /<path\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/path>)/g;
  for (const match of xml.matchAll(pathRegex)) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const d = getXmlAttr(attrs, 'android:pathData');
    if (!d) {
      continue;
    }

    const svgAttrs = [`d="${escapeXmlAttr(d)}"`];
    let fillSet = false;

    const gradMatch = inner.match(/<aapt:attr\s+name="android:fillColor"[^>]*>([\s\S]*?)<\/aapt:attr>/);
    if (gradMatch) {
      const gradXml = gradMatch[1];
      const gradTagMatch = gradXml.match(/<gradient\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/gradient>)/);
      if (gradTagMatch) {
        const gAttrs = gradTagMatch[1] ?? '';
        const gInner = gradTagMatch[2] ?? '';
        const gType = getXmlAttr(gAttrs, 'android:type') ?? 'linear';
        const gradId = `${idPrefix}-g${gradCounter++}`;

        const stops = [];
        for (const itemMatch of gInner.matchAll(/<item\b([^>]*?)\/?>/g)) {
          const itemAttrs = itemMatch[1];
          const offset = getXmlAttr(itemAttrs, 'android:offset') ?? '0';
          const parsedStop = parseAndroidColor(getXmlAttr(itemAttrs, 'android:color'));
          if (parsedStop) {
            const stopOpacity = parsedStop.alpha < 1 ? ` stop-opacity="${parsedStop.alpha}"` : '';
            stops.push(`<stop offset="${escapeXmlAttr(offset)}" stop-color="${escapeXmlAttr(parsedStop.color === 'none' ? '#000000' : parsedStop.color)}"${stopOpacity}/>`);
          }
        }

        if (stops.length === 0) {
          const startC = parseAndroidColor(getXmlAttr(gAttrs, 'android:startColor'));
          const centerC = parseAndroidColor(getXmlAttr(gAttrs, 'android:centerColor'));
          const endC = parseAndroidColor(getXmlAttr(gAttrs, 'android:endColor'));
          if (startC) {
            stops.push(`<stop offset="0" stop-color="${escapeXmlAttr(startC.color)}"/>`);
          }
          if (centerC) {
            stops.push(`<stop offset="0.5" stop-color="${escapeXmlAttr(centerC.color)}"/>`);
          }
          if (endC) {
            stops.push(`<stop offset="1" stop-color="${escapeXmlAttr(endC.color)}"/>`);
          }
        }

        if (stops.length > 0) {
          if (gType === 'radial') {
            const cx = getXmlAttr(gAttrs, 'android:centerX') ?? '54';
            const cy = getXmlAttr(gAttrs, 'android:centerY') ?? '54';
            const r = getXmlAttr(gAttrs, 'android:gradientRadius') ?? '54';
            defs.push(
              `<radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${escapeXmlAttr(cx)}" cy="${escapeXmlAttr(cy)}" r="${escapeXmlAttr(r)}">${stops.join('')}</radialGradient>`,
            );
          } else {
            const x1 = getXmlAttr(gAttrs, 'android:startX') ?? '0';
            const y1 = getXmlAttr(gAttrs, 'android:startY') ?? '0';
            const x2 = getXmlAttr(gAttrs, 'android:endX') ?? '108';
            const y2 = getXmlAttr(gAttrs, 'android:endY') ?? '108';
            defs.push(
              `<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${escapeXmlAttr(x1)}" y1="${escapeXmlAttr(y1)}" x2="${escapeXmlAttr(x2)}" y2="${escapeXmlAttr(y2)}">${stops.join('')}</linearGradient>`,
            );
          }
          svgAttrs.push(`fill="url(#${gradId})"`);
          fillSet = true;
        }
      }
    }

    if (!fillSet) {
      const fillColor = parseAndroidColor(getXmlAttr(attrs, 'android:fillColor'));
      if (fillColor) {
        svgAttrs.push(`fill="${escapeXmlAttr(fillColor.color)}"`);
        if (fillColor.alpha < 1 && fillColor.color !== 'none') {
          svgAttrs.push(`fill-opacity="${fillColor.alpha}"`);
        }
      } else {
        svgAttrs.push('fill="none"');
      }
    }

    const fillAlpha = getXmlAttr(attrs, 'android:fillAlpha');
    if (fillAlpha) {
      svgAttrs.push(`fill-opacity="${escapeXmlAttr(fillAlpha)}"`);
    }

    const fillType = getXmlAttr(attrs, 'android:fillType');
    if (fillType === 'evenOdd') {
      svgAttrs.push('fill-rule="evenodd"');
    }

    const strokeColor = parseAndroidColor(getXmlAttr(attrs, 'android:strokeColor'));
    if (strokeColor && strokeColor.color !== 'none') {
      svgAttrs.push(`stroke="${escapeXmlAttr(strokeColor.color)}"`);
      if (strokeColor.alpha < 1) {
        svgAttrs.push(`stroke-opacity="${strokeColor.alpha}"`);
      }
    }

    const strokeAlpha = getXmlAttr(attrs, 'android:strokeAlpha');
    if (strokeAlpha) {
      svgAttrs.push(`stroke-opacity="${escapeXmlAttr(strokeAlpha)}"`);
    }

    const strokeWidth = getXmlAttr(attrs, 'android:strokeWidth');
    if (strokeWidth) {
      svgAttrs.push(`stroke-width="${escapeXmlAttr(strokeWidth)}"`);
    }

    const lineCap = getXmlAttr(attrs, 'android:strokeLineCap');
    if (lineCap) {
      svgAttrs.push(`stroke-linecap="${escapeXmlAttr(lineCap)}"`);
    }

    const lineJoin = getXmlAttr(attrs, 'android:strokeLineJoin');
    if (lineJoin) {
      svgAttrs.push(`stroke-linejoin="${escapeXmlAttr(lineJoin)}"`);
    }

    elements.push(`<path ${svgAttrs.join(' ')}/>`);
  }

  if (elements.length === 0) {
    return null;
  }

  return { defs, body: elements.join('') };
}

async function renderAndroidAdaptiveIcon(resDir, adaptiveXml) {
  const bgTag = adaptiveXml.match(/<background\b[^>]*>/);
  const fgTag = adaptiveXml.match(/<foreground\b[^>]*>/);
  const bgRef = bgTag ? getXmlAttr(bgTag[0], 'android:drawable') : null;
  const fgRef = fgTag ? getXmlAttr(fgTag[0], 'android:drawable') : null;

  if (!bgRef && !fgRef) {
    return null;
  }

  const [bgLayer, fgLayer] = await Promise.all([
    resolveAndroidLayer(resDir, bgRef, 'bg'),
    resolveAndroidLayer(resDir, fgRef, 'fg'),
  ]);

  if (!fgLayer && !bgLayer) {
    return null;
  }

  const defs = [
    '<clipPath id="adaptive-mask"><rect x="18" y="18" width="72" height="72" rx="16"/></clipPath>',
    ...(bgLayer?.defs ?? []),
    ...(fgLayer?.defs ?? []),
  ];

  const layers = `${bgLayer?.body ?? ''}${fgLayer?.body ?? ''}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 18 72 72"><defs>${defs.join('')}</defs><g clip-path="url(#adaptive-mask)">${layers}</g></svg>`;
}

export function buildFaviconUrl(dirPath, favicon) {
  if (!dirPath || !favicon) {
    return null;
  }
  return `/api/favicon?path=${encodeURIComponent(dirPath)}`;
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
        classifyProject(projectPath, detected, selfRoot),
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
        ...(live ? { live } : {}),
        git,
        linkedServerNames: matchingSites.map((site) => site.serverName),
        linked: matchingSites.length > 0,
      });
    }
  }

  return projects.sort((a, b) => a.name.localeCompare(b.name));
}
