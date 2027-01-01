import { readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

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

function stripXmlComments(xml) {
  return String(xml).replace(/<!--[\s\S]*?-->/g, '');
}

function getXmlAttr(fragment, name) {
  const match = fragment.match(new RegExp(`\\b${RegExp.escape(name)}\\s*=\\s*"([^"]*)"`));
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

function buildGroupTransform(attrs) {
  const tx = Number(getXmlAttr(attrs, 'android:translateX') ?? 0);
  const ty = Number(getXmlAttr(attrs, 'android:translateY') ?? 0);
  const px = Number(getXmlAttr(attrs, 'android:pivotX') ?? 0);
  const py = Number(getXmlAttr(attrs, 'android:pivotY') ?? 0);
  const rot = Number(getXmlAttr(attrs, 'android:rotation') ?? 0);
  const sx = Number(getXmlAttr(attrs, 'android:scaleX') ?? 1);
  const sy = Number(getXmlAttr(attrs, 'android:scaleY') ?? 1);

  const ops = [];
  if (tx !== 0 || ty !== 0) {
    ops.push(`translate(${tx} ${ty})`);
  }
  const hasPivot = px !== 0 || py !== 0;
  const hasPivotOp = rot !== 0 || sx !== 1 || sy !== 1;
  if (hasPivot && hasPivotOp) {
    ops.push(`translate(${px} ${py})`);
  }
  if (rot !== 0) {
    ops.push(`rotate(${rot})`);
  }
  if (sx !== 1 || sy !== 1) {
    ops.push(`scale(${sx} ${sy})`);
  }
  if (hasPivot && hasPivotOp) {
    ops.push(`translate(${-px} ${-py})`);
  }
  return ops.join(' ');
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
    const colorsXml = stripXmlComments(await readFile(join(resDir, 'values', 'colors.xml'), 'utf8'));
    const regex = new RegExp(`<color\\s+name="${RegExp.escape(colorName)}"[^>]*>([^<]+)</color>`);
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
  for (const dir of ['drawable', 'drawable-v24', 'drawable-anydpi-v26']) {
    try {
      const content = await readFile(join(resDir, dir, `${name}.xml`), 'utf8');
      if (/<vector\b/.test(stripXmlComments(content))) {
        return convertAndroidVectorXml(content, idPrefix);
      }
    } catch {
      continue;
    }
  }

  return null;
}

function convertPathTag(attrs, inner, defs, idPrefix, nextGradId) {
  const d = getXmlAttr(attrs, 'android:pathData');
  if (!d) {
    return null;
  }

  const svgAttrs = [`d="${escapeXmlAttr(d)}"`];
  let fillSet = false;

  const gradMatch = inner.match(/<aapt:attr\s+name="android:fillColor"[^>]*>([\s\S]*?)<\/aapt:attr>/);
  if (gradMatch) {
    const gradTagMatch = gradMatch[1].match(/<gradient\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/gradient>)/);
    if (gradTagMatch) {
      const gAttrs = gradTagMatch[1] ?? '';
      const gInner = gradTagMatch[2] ?? '';
      const gType = getXmlAttr(gAttrs, 'android:type') ?? 'linear';
      const gradId = `${idPrefix}-g${nextGradId()}`;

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
          defs.push(`<radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${escapeXmlAttr(cx)}" cy="${escapeXmlAttr(cy)}" r="${escapeXmlAttr(r)}">${stops.join('')}</radialGradient>`);
        } else {
          const x1 = getXmlAttr(gAttrs, 'android:startX') ?? '0';
          const y1 = getXmlAttr(gAttrs, 'android:startY') ?? '0';
          const x2 = getXmlAttr(gAttrs, 'android:endX') ?? '108';
          const y2 = getXmlAttr(gAttrs, 'android:endY') ?? '108';
          defs.push(`<linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${escapeXmlAttr(x1)}" y1="${escapeXmlAttr(y1)}" x2="${escapeXmlAttr(x2)}" y2="${escapeXmlAttr(y2)}">${stops.join('')}</linearGradient>`);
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

  if (getXmlAttr(attrs, 'android:fillType') === 'evenOdd') {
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

  return `<path ${svgAttrs.join(' ')}/>`;
}

export function convertAndroidVectorXml(rawXml, idPrefix) {
  const xml = stripXmlComments(rawXml);
  const defs = [];
  const stack = [[]];
  let gradCounter = 0;
  let pathCount = 0;
  const nextGradId = () => gradCounter++;

  const tokenRegex = /<group\b([^>]*?)>|<\/group>|<path\b([\s\S]*?)(?:\/>|>([\s\S]*?)<\/path>)/g;
  for (const match of xml.matchAll(tokenRegex)) {
    if (match[0] === '</group>') {
      if (stack.length > 1) {
        const group = stack.pop();
        const children = group.elements.join('');
        if (children) {
          const transformAttr = group.transform ? ` transform="${escapeXmlAttr(group.transform)}"` : '';
          const parent = stack.at(-1);
          (Array.isArray(parent) ? parent : parent.elements).push(`<g${transformAttr}>${children}</g>`);
        }
      }
      continue;
    }

    if (match[1] !== undefined) {
      stack.push({
        transform: buildGroupTransform(match[1]),
        elements: [],
      });
      continue;
    }

    const svgPath = convertPathTag(match[2] ?? '', match[3] ?? '', defs, idPrefix, nextGradId);
    if (svgPath) {
      const current = stack.at(-1);
      (Array.isArray(current) ? current : current.elements).push(svgPath);
      pathCount += 1;
    }
  }

  while (stack.length > 1) {
    const group = stack.pop();
    const children = group.elements.join('');
    if (children) {
      const transformAttr = group.transform ? ` transform="${escapeXmlAttr(group.transform)}"` : '';
      const parent = stack.at(-1);
      (Array.isArray(parent) ? parent : parent.elements).push(`<g${transformAttr}>${children}</g>`);
    }
  }

  if (pathCount === 0) {
    return null;
  }

  return { defs, body: stack[0].join('') };
}

export async function renderAndroidAdaptiveIcon(resDir, rawAdaptiveXml) {
  const adaptiveXml = stripXmlComments(rawAdaptiveXml);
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

export async function findAndroidLauncherIcon(resolvedDir, resolveSafeImage) {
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
