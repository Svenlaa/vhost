import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { isInsideDirectory } from './fs-utils.js';

const FAVICON_MIME_TYPES = {
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

const MANIFEST_FILES = ['manifest.json', 'public/manifest.json', 'public/site.webmanifest', 'site.webmanifest'];
const HTML_ENTRY_FILES = ['index.html', 'public/index.html', 'web/index.html', 'src/index.html', 'app/index.html', 'dist/index.html'];
const FAVICON_DIRS = ['public', 'web', 'static', '', 'app', 'src', 'dist'];
const FAVICON_NAMES = ['favicon.svg', 'favicon.png', 'favicon.webp', 'favicon.ico'];
const ICON_NAMES = ['icon.svg', 'icon.png', 'icon.webp', 'app-icon.svg', 'app-icon.png'];
const ICON_SUBDIRS = ['public/icons', 'public/icon', 'icons', 'icon'];
const ANDROID_RES_DIRS = ['app/src/main/res', 'src/main/res'];
const ANDROID_DENSITIES = ['mipmap-xxxhdpi', 'mipmap-xxhdpi', 'mipmap-xhdpi', 'mipmap-hdpi', 'mipmap-mdpi'];
const ANDROID_ICONS = ['ic_launcher_round.webp', 'ic_launcher_round.png', 'ic_launcher.webp', 'ic_launcher.png'];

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

  return (
    await findFaviconFromManifests(resolvedDir) ??
    await findFaviconFromHtml(resolvedDir) ??
    await findFaviconFromKnownPaths(resolvedDir)
  );
}

export function buildFaviconUrl(dirPath, favicon) {
  return dirPath && favicon ? `/api/favicon?path=${encodeURIComponent(dirPath)}` : null;
}

async function resolveSafeImage(resolvedDir, candidatePath) {
  try {
    if (!(await stat(candidatePath)).isFile()) {
      return null;
    }
    const realCandidate = await realpath(candidatePath);
    if (!isInsideDirectory(realCandidate, resolvedDir, { allowSame: false })) {
      return null;
    }
    const contentType = FAVICON_MIME_TYPES[extname(realCandidate).toLowerCase()];
    return contentType ? { path: realCandidate, contentType } : null;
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
    for (const root of [join(resolvedDir, 'public'), join(resolvedDir, 'static'), join(resolvedDir, 'web'), resolvedDir]) {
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
  return max || (/^\d+$/.test(value.trim()) ? Number(value.trim()) : 0);
}

async function pickFirstResolved(resolvedDir, baseDir, candidates) {
  candidates.sort((a, b) => b.score - a.score);
  for (const { src } of candidates) {
    const hit = await resolveDeclaredIcon(resolvedDir, baseDir, src);
    if (hit) {
      return hit;
    }
  }
  return null;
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
    if (!parsed?.icons || typeof parsed.icons !== 'object') {
      continue;
    }

    const entries = Array.isArray(parsed.icons)
      ? parsed.icons.map((e) => ({ src: e?.src, sizes: e?.sizes, type: e?.type }))
      : Object.entries(parsed.icons).map(([sizes, src]) => ({ src, sizes, type: '' }));

    const candidates = entries
      .filter((e) => typeof e.src === 'string')
      .map((e) => {
        const isSvg = /\.svg(?:[?#]|$)/i.test(e.src) || /svg/i.test(e.type ?? '');
        return { src: e.src, score: (isSvg ? 20000 : 0) + parseLargestSize(String(e.sizes ?? '')) };
      });

    const hit = await pickFirstResolved(resolvedDir, dirname(manifestPath), candidates);
    if (hit) {
      return hit;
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

    const candidates = [];
    for (const [tag] of content.matchAll(/<link\b[^>]*>/gi)) {
      const rel = getHtmlAttr(tag, 'rel').toLowerCase();
      const href = getHtmlAttr(tag, 'href');
      if (!href || !/\bicon\b/.test(rel) || rel.includes('mask-icon')) {
        continue;
      }
      const isSvg = /\.svg(?:[?#]|$)/i.test(href) || /svg/i.test(getHtmlAttr(tag, 'type'));
      const score = (rel.includes('apple-touch-icon') ? 0 : 1000)
        + (isSvg ? 500 : 0)
        + Math.min(parseLargestSize(getHtmlAttr(tag, 'sizes')), 256);
      candidates.push({ src: href, score });
    }

    const hit = await pickFirstResolved(resolvedDir, dirname(htmlPath), candidates);
    if (hit) {
      return hit;
    }
  }
  return null;
}

async function findFaviconFromKnownPaths(resolvedDir) {
  for (const names of [FAVICON_NAMES, ICON_NAMES]) {
    for (const dir of FAVICON_DIRS) {
      for (const name of names) {
        const hit = await resolveSafeImage(resolvedDir, join(resolvedDir, dir, name));
        if (hit) {
          return hit;
        }
      }
    }
  }

  for (const relDir of ICON_SUBDIRS) {
    const fullDir = join(resolvedDir, relDir);
    let entries;
    try {
      entries = await readdir(fullDir);
    } catch {
      continue;
    }
    const ranked = entries
      .filter((name) => FAVICON_MIME_TYPES[extname(name).toLowerCase()])
      .map((name) => {
        const ext = extname(name).toLowerCase();
        const base = name.slice(0, -ext.length);
        const size = Number(base.match(/(\d+)/)?.[1] ?? 0);
        return { name, score: (ext === '.svg' ? 10000 : 0) + size };
      })
      .sort((a, b) => b.score - a.score);

    for (const { name } of ranked) {
      const hit = await resolveSafeImage(resolvedDir, join(fullDir, name));
      if (hit) {
        return hit;
      }
    }
  }

  for (const relRes of ANDROID_RES_DIRS) {
    for (const density of ANDROID_DENSITIES) {
      for (const name of ANDROID_ICONS) {
        const hit = await resolveSafeImage(resolvedDir, join(resolvedDir, relRes, density, name));
        if (hit) {
          return hit;
        }
      }
    }
  }

  return null;
}
