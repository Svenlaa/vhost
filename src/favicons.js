import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { findAndroidLauncherIcon } from './android-icon.js';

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

  const fromManifest = await findFaviconFromManifests(resolvedDir);
  if (fromManifest) {
    return fromManifest;
  }

  const fromHtml = await findFaviconFromHtml(resolvedDir);
  if (fromHtml) {
    return fromHtml;
  }

  const fromScan = await findFaviconByScan(resolvedDir);
  if (fromScan) {
    return fromScan;
  }

  return findAndroidLauncherIcon(resolvedDir, resolveSafeImage);
}

export function buildFaviconUrl(dirPath, favicon) {
  if (!dirPath || !favicon) {
    return null;
  }
  return `/api/favicon?path=${encodeURIComponent(dirPath)}`;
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
  const regex = new RegExp(`\\b${RegExp.escape(attrName)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i');
  const match = tag.match(regex);
  return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
}

async function findFaviconFromHtml(resolvedDir) {
  for (const relHtml of HTML_ENTRY_FILES) {
    const htmlPath = join(resolvedDir, relHtml);
    let content;
    try {
      content = (await readFile(htmlPath, 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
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
