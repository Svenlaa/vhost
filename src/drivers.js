import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const FRAMEWORK_SPECS = [
  {
    name: 'nuxt',
    configs: ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs', 'nuxt.config.cjs'],
    deps: ['nuxt'],
    envKeys: ['NUXT_PORT', 'PORT'],
    defaultPort: 3000,
    staticCandidates: ['.output/public', 'dist'],
    preferStaticBuild: true,
    preferSsrBuild: true,
    ssrEntry: '.output/server/index.mjs',
  },
  {
    name: 'next',
    configs: ['next.config.ts', 'next.config.js', 'next.config.mjs', 'next.config.cjs'],
    deps: ['next'],
    envKeys: ['PORT'],
    defaultPort: 3000,
    staticCandidates: ['out'],
  },
  {
    name: 'astro',
    configs: ['astro.config.ts', 'astro.config.js', 'astro.config.mjs', 'astro.config.cjs'],
    deps: ['astro'],
    envKeys: ['PORT'],
    defaultPort: 4321,
    staticCandidates: ['dist'],
    preferStaticBuild: true,
    ssrEntry: 'dist/server/entry.mjs',
  },
  {
    name: 'sveltekit',
    configs: ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs'],
    deps: ['@sveltejs/kit'],
    requiredDeps: ['@sveltejs/kit'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    staticCandidates: ['build'],
    ssrEntry: 'build/index.js',
  },
  {
    name: 'vite',
    configs: ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'],
    deps: ['vite'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    staticCandidates: ['dist'],
  },
];

export function isProxyTarget(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return /^:?\d+$/.test(trimmed) || /^https?:\/\//i.test(trimmed);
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
    const candidates = framework?.ssrEntry
      ? [framework.ssrEntry]
      : ['.output/server/index.mjs', 'dist/server/entry.mjs', 'build/index.js'];
    for (const candidate of candidates) {
      const fullPath = join(projectDir, candidate);
      if (await exists(fullPath)) {
        return {
          driver: framework ? `${framework.name}-ssr` : 'ssr',
          mode: 'ssr',
          ssrEntry: fullPath,
        };
      }
    }
    const expected = candidates[0];
    const error = new Error(`Built SSR server not found (${expected}). Build the project first (e.g. "pnpm build" or "nuxt build").`);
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
    if (framework.preferSsrBuild && framework.ssrEntry) {
      const ssrPath = join(projectDir, framework.ssrEntry);
      if (await exists(ssrPath)) {
        return {
          driver: `${framework.name}-ssr`,
          mode: 'ssr',
          ssrEntry: ssrPath,
        };
      }
    }

    if (framework.preferStaticBuild) {
      const hasSsrEntry = framework.ssrEntry && await exists(join(projectDir, framework.ssrEntry));
      if (!hasSsrEntry) {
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

export const internals = {
  parsePortFromScript,
  FRAMEWORK_SPECS,
};
