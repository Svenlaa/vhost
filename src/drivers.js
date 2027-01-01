import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const FRAMEWORK_SPECS = [
  {
    name: 'nuxt',
    label: 'Nuxt',
    configs: ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs', 'nuxt.config.cjs'],
    deps: ['nuxt'],
    envKeys: ['NUXT_PORT', 'PORT'],
    defaultPort: 3000,
    staticCandidates: ['.output/public', 'dist'],
    preferStaticBuild: true,
    preferSsrBuild: true,
    ssrCandidates: [{ entry: '.output/server/index.mjs' }],
  },
  {
    name: 'next',
    label: 'Next.js',
    configs: ['next.config.ts', 'next.config.js', 'next.config.mjs', 'next.config.cjs'],
    deps: ['next'],
    envKeys: ['PORT'],
    defaultPort: 3000,
    staticCandidates: ['out'],
    preferStaticBuild: true,
    preferSsrBuild: true,
    ssrCandidates: [
      { entry: '.next/standalone/server.js' },
      { marker: '.next/BUILD_ID', entry: 'node_modules/next/dist/bin/next', args: ['start', '-H', '127.0.0.1', '-p', '{port}'] },
    ],
  },
  {
    name: 'astro',
    label: 'Astro',
    configs: ['astro.config.ts', 'astro.config.js', 'astro.config.mjs', 'astro.config.cjs'],
    deps: ['astro'],
    envKeys: ['PORT'],
    defaultPort: 4321,
    staticCandidates: ['dist'],
    preferStaticBuild: true,
    preferSsrBuild: true,
    ssrCandidates: [{ entry: 'dist/server/entry.mjs' }],
  },
  {
    name: 'sveltekit',
    label: 'SvelteKit',
    configs: ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs'],
    deps: ['@sveltejs/kit'],
    requiredDeps: ['@sveltejs/kit'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    staticCandidates: ['build'],
    preferStaticBuild: true,
    preferSsrBuild: true,
    ssrCandidates: [{ entry: 'build/index.js' }],
  },
  {
    name: 'vite',
    label: 'Vite',
    configs: ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'],
    deps: ['vite'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    staticCandidates: ['dist'],
    preferStaticBuild: true,
    spaStatic: true,
  },
];

const FRAMEWORK_LABELS = new Map(FRAMEWORK_SPECS.map((spec) => [spec.name, spec.label]));
const SPA_STATIC_DRIVERS = new Set(
  FRAMEWORK_SPECS.filter((spec) => spec.spaStatic).map((spec) => `${spec.name}-static`),
);
export const WEB_FRAMEWORK_NAMES = new Set(FRAMEWORK_SPECS.map((spec) => spec.name));

export function isSpaStaticDriver(driver) {
  return SPA_STATIC_DRIVERS.has(driver);
}

export function prettyDriver(driver) {
  if (!driver) {
    return 'Project';
  }
  if (driver === 'proxy') {
    return 'Proxy';
  }
  if (driver === 'ssr') {
    return 'SSR Server';
  }
  if (driver === 'static' || driver === 'static-public' || driver === 'static-dist') {
    return 'Static Site';
  }
  const ssrMatch = driver.match(/^(.+)-ssr$/);
  if (ssrMatch) {
    const label = FRAMEWORK_LABELS.get(ssrMatch[1]);
    return label ? `${label} SSR` : driver;
  }
  const staticMatch = driver.match(/^(.+)-static$/);
  if (staticMatch) {
    const label = FRAMEWORK_LABELS.get(staticMatch[1]);
    return label ?? driver;
  }
  return FRAMEWORK_LABELS.get(driver) ?? driver;
}

const FALLBACK_SSR_CANDIDATES = FRAMEWORK_SPECS
  .flatMap((spec) => (spec.ssrCandidates ?? []).filter((candidate) => !candidate.marker));

export function isProxyTarget(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return /^:?\d+$/.test(trimmed) || /^https?:\/\//i.test(trimmed) || /^[a-z0-9.-]+:\d+$/i.test(trimmed);
}

export function normalizeProxyTarget(value) {
  const trimmed = String(value).trim();
  if (!trimmed) {
    throw new Error('Proxy target cannot be empty');
  }

  let rawUrl;
  if (/^:?\d+$/.test(trimmed)) {
    const port = parsePort(trimmed.replace(/^:/, ''));
    rawUrl = `http://localhost:${port}`;
  } else if (/^https?:\/\//i.test(trimmed)) {
    rawUrl = trimmed;
  } else if (/^[a-z0-9.-]+:\d+$/i.test(trimmed)) {
    rawUrl = `http://${trimmed}`;
  } else {
    throw new Error(`Invalid proxy target: ${value}. Use a port (e.g. 3000) or URL (e.g. http://localhost:3000).`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid proxy URL: ${value}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
  }

  return parsed.origin;
}

export async function resolveTarget(projectDir, options = {}) {
  const { proxy, port, target, staticMode = false, ssrMode = false, root } = options;

  const explicitProxy = proxy ?? (port !== undefined ? String(port) : undefined) ?? (isProxyTarget(target) ? target : undefined);
  if (explicitProxy !== undefined) {
    if (staticMode || root || ssrMode) {
      const error = new Error('Cannot combine proxy options (--proxy/--port) with static (--static/--root) or SSR (--ssr) options.');
      error.statusCode = 400;
      throw error;
    }
    return {
      driver: 'proxy',
      mode: 'proxy',
      upstream: normalizeProxyTarget(explicitProxy),
    };
  }

  if (ssrMode && (staticMode || root)) {
    const error = new Error('Cannot combine --ssr with static options (--static/--root).');
    error.statusCode = 400;
    throw error;
  }

  if (root) {
    return {
      driver: 'static',
      mode: 'static',
      documentRoot: resolve(projectDir, root),
    };
  }

  const pkg = await readPackageJson(projectDir);
  const framework = await detectFramework(projectDir, pkg);

  if (ssrMode) {
    if (framework && !framework.ssrCandidates?.length) {
      const error = new Error(
        `${framework.name} produces a static build (${framework.staticCandidates[0] ?? 'dist'}). Use --static or auto-detect instead of --ssr.`,
      );
      error.statusCode = 400;
      throw error;
    }

    const candidates = framework?.ssrCandidates ?? FALLBACK_SSR_CANDIDATES;
    const match = await findSsrCandidate(projectDir, candidates);
    if (match) {
      return {
        driver: framework ? `${framework.name}-ssr` : 'ssr',
        mode: 'ssr',
        ...match,
      };
    }

    const expected = candidates.map((candidate) => candidate.marker ?? candidate.entry).join(' or ');
    const error = new Error(`Built SSR server not found (${expected}). Build the project first (e.g. "pnpm build").`);
    error.statusCode = 400;
    throw error;
  }

  if (staticMode) {
    if (framework) {
      for (const candidate of framework.staticCandidates) {
        const candidatePath = join(projectDir, candidate);
        if (await isDirectory(candidatePath)) {
          return {
            driver: `${framework.name}-static`,
            mode: 'static',
            documentRoot: candidatePath,
          };
        }
      }
    }
    return {
      driver: 'static',
      mode: 'static',
      documentRoot: projectDir,
    };
  }

  if (framework) {
    const ssrCandidates = framework.ssrCandidates ?? [];
    const primarySsr = ssrCandidates.filter((candidate) => !candidate.marker);
    const markerSsr = ssrCandidates.filter((candidate) => candidate.marker);

    // 1. Primary SSR server entries (e.g. .output/server/index.mjs, .next/standalone/server.js, dist/server/entry.mjs, build/index.js)
    if (framework.preferSsrBuild && primarySsr.length > 0) {
      const match = await findSsrCandidate(projectDir, primarySsr);
      if (match) {
        return {
          driver: `${framework.name}-ssr`,
          mode: 'ssr',
          ...match,
        };
      }
    }

    // 2. Built static output (checked before marker-based SSR so Next.js `output: 'export'` picks `out/` over `.next/BUILD_ID`)
    if (framework.preferStaticBuild) {
      for (const candidate of framework.staticCandidates) {
        const candidatePath = join(projectDir, candidate);
        if (await exists(join(candidatePath, 'index.html'))) {
          return {
            driver: `${framework.name}-static`,
            mode: 'static',
            documentRoot: candidatePath,
          };
        }
      }
    }

    // 3. Marker-based SSR server entries (e.g. Next.js `.next/BUILD_ID` + `next start`)
    if (framework.preferSsrBuild && markerSsr.length > 0) {
      const match = await findSsrCandidate(projectDir, markerSsr);
      if (match) {
        return {
          driver: `${framework.name}-ssr`,
          mode: 'ssr',
          ...match,
        };
      }
    }

    const detectedPort = await detectProjectPort(projectDir, pkg, framework.envKeys, framework.defaultPort);
    return {
      driver: framework.name,
      mode: 'proxy',
      upstream: `http://localhost:${detectedPort}`,
    };
  }

  const hasRootIndex = await exists(join(projectDir, 'index.html'));
  if (!hasRootIndex && await exists(join(projectDir, 'public', 'index.html'))) {
    return {
      driver: 'static-public',
      mode: 'static',
      documentRoot: join(projectDir, 'public'),
    };
  }

  if (!hasRootIndex && await exists(join(projectDir, 'dist', 'index.html'))) {
    return {
      driver: 'static-dist',
      mode: 'static',
      documentRoot: join(projectDir, 'dist'),
    };
  }

  return {
    driver: 'static',
    mode: 'static',
    documentRoot: projectDir,
  };
}

async function findSsrCandidate(projectDir, candidates) {
  for (const candidate of candidates) {
    if (candidate.marker && !await exists(join(projectDir, candidate.marker))) {
      continue;
    }
    const entryPath = join(projectDir, candidate.entry);
    if (await exists(entryPath)) {
      return {
        ssrEntry: entryPath,
        ...(candidate.args?.length ? { ssrArgs: candidate.args } : {}),
      };
    }
  }
  return null;
}

async function detectFramework(projectDir, pkg) {
  const allDeps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };

  for (const spec of FRAMEWORK_SPECS) {
    if (spec.requiredDeps && !spec.requiredDeps.every((dep) => dep in allDeps)) {
      continue;
    }

    const hasConfig = await anyExists(spec.configs.map((file) => join(projectDir, file)));
    const hasDep = spec.deps.some((dep) => dep in allDeps);

    if (hasConfig || hasDep) {
      return spec;
    }
  }

  return null;
}

async function detectProjectPort(projectDir, pkg, envKeys, defaultPort) {
  const devScript = pkg?.scripts?.dev;
  if (typeof devScript === 'string') {
    const scriptPort = parsePortFromScript(devScript);
    if (scriptPort !== undefined) {
      return scriptPort;
    }
  }

  for (const envFile of ['.env.local', '.env']) {
    const envVars = await readEnvFile(join(projectDir, envFile));
    for (const key of envKeys) {
      if (envVars[key] && /^\d+$/.test(envVars[key])) {
        return parsePort(envVars[key]);
      }
    }
  }

  return defaultPort;
}

function parsePortFromScript(script) {
  const match = script.match(/(?:--port(?:=|\s+)|-p(?:=|\s+))(\d{1,5})\b/);
  if (!match) {
    return undefined;
  }
  const value = Number(match[1]);
  if (Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value;
  }
  return undefined;
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: ${value}`);
  }
  return port;
}

async function readPackageJson(projectDir) {
  try {
    const raw = await readFile(join(projectDir, 'package.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readEnvFile(filePath) {
  try {
    return parseEnv(await readFile(filePath, 'utf8'));
  } catch {
    return {};
  }
}

async function anyExists(paths) {
  for (const path of paths) {
    if (await exists(path)) {
      return true;
    }
  }
  return false;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function isDirectory(path) {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export { FRAMEWORK_SPECS };
export const internals = {
  parsePortFromScript,
  FRAMEWORK_SPECS,
};
