import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { exists, isDirectory, isFile, isInsideDirectory } from './fs-utils.js';

const nodeServerSpec = (name, label, deps) => ({
  name,
  label,
  configs: [],
  deps,
  runtimeDepsOnly: true,
  envKeys: ['PORT'],
  defaultPort: 3000,
  builds: [{ mode: 'service', fromStartScript: true }],
});

// Each framework's `builds` array is evaluated in exact declaration order during auto-detection.
export const FRAMEWORK_SPECS = [
  {
    name: 'nuxt',
    label: 'Nuxt',
    configs: ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs', 'nuxt.config.cjs'],
    deps: ['nuxt'],
    envKeys: ['NUXT_PORT', 'PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', entry: '.output/server/index.mjs' },
      { mode: 'static', dir: '.output/public' },
      { mode: 'static', dir: 'dist', auto: false },
    ],
  },
  {
    name: 'next',
    label: 'Next.js',
    configs: ['next.config.ts', 'next.config.js', 'next.config.mjs', 'next.config.cjs'],
    deps: ['next'],
    envKeys: ['PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', entry: '.next/standalone/server.js' },
      { mode: 'static', dir: 'out' },
      { mode: 'service', marker: '.next/BUILD_ID', entry: 'node_modules/next/dist/bin/next', args: ['start', '-H', '127.0.0.1', '-p', '{port}'] },
    ],
  },
  {
    name: 'astro',
    label: 'Astro',
    configs: ['astro.config.ts', 'astro.config.js', 'astro.config.mjs', 'astro.config.cjs'],
    deps: ['astro'],
    envKeys: ['PORT'],
    defaultPort: 4321,
    builds: [
      { mode: 'service', entry: 'dist/server/entry.mjs' },
      { mode: 'static', dir: 'dist' },
    ],
  },
  {
    name: 'sveltekit',
    label: 'SvelteKit',
    configs: ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs'],
    deps: ['@sveltejs/kit'],
    requiredDeps: ['@sveltejs/kit'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    builds: [
      { mode: 'service', entry: 'build/index.js' },
      { mode: 'static', dir: 'build' },
    ],
  },
  {
    name: 'vite',
    label: 'Vite',
    configs: ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.cjs'],
    deps: ['vite'],
    envKeys: ['PORT'],
    defaultPort: 5173,
    builds: [{ mode: 'static', dir: 'dist', spa: true }],
  },
  nodeServerSpec('hono', 'Hono', ['hono', '@hono/node-server']),
  nodeServerSpec('express', 'Express', ['express']),
  nodeServerSpec('fastify', 'Fastify', ['fastify']),
  nodeServerSpec('koa', 'Koa', ['koa']),
];

const FRAMEWORK_LABELS = new Map(FRAMEWORK_SPECS.map((spec) => [spec.name, spec.label]));
const SPA_STATIC_DRIVERS = new Set(
  FRAMEWORK_SPECS
    .filter((spec) => spec.builds.some((b) => b.mode === 'static' && b.spa))
    .map((spec) => `${spec.name}-static`),
);
const FALLBACK_SERVICE_BUILDS = [
  ...FRAMEWORK_SPECS.flatMap((spec) => spec.builds.filter((b) => b.mode === 'service' && !b.marker && !b.fromStartScript)),
  { mode: 'service', fromStartScript: true },
];

const DISALLOWED_NODE_FLAGS = new Set([
  '-e', '--eval', '-p', '--print', '-c', '--check',
  '-i', '--interactive', '-v', '--version', '-h', '--help',
  '--run', '--test',
]);
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '-C', '--conditions',
  '--env-file', '--env-file-if-exists',
]);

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
  if (driver === 'service') {
    return 'Managed Service';
  }
  if (driver === 'static' || driver === 'static-public' || driver === 'static-dist') {
    return 'Static Site';
  }
  const serviceMatch = driver.match(/^(.+)-service$/);
  if (serviceMatch) {
    const label = FRAMEWORK_LABELS.get(serviceMatch[1]);
    return label ? `${label} Service` : driver;
  }
  const staticMatch = driver.match(/^(.+)-static$/);
  if (staticMatch) {
    return FRAMEWORK_LABELS.get(staticMatch[1]) ?? driver;
  }
  return FRAMEWORK_LABELS.get(driver) ?? driver;
}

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
    rawUrl = `http://localhost:${parsePort(trimmed.replace(/^:/, ''))}`;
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
  const {
    proxy,
    port,
    target,
    staticMode = false,
    serviceMode = false,
    root,
  } = options;

  const explicitProxy = proxy ?? (port !== undefined ? String(port) : undefined) ?? (isProxyTarget(target) ? target : undefined);
  if (explicitProxy !== undefined) {
    if (staticMode || root || serviceMode) {
      throw badRequest('Cannot combine proxy options (--proxy/--port) with static (--static/--root) or managed service (--service) options.');
    }
    return { driver: 'proxy', mode: 'proxy', upstream: normalizeProxyTarget(explicitProxy) };
  }

  if (serviceMode && (staticMode || root)) {
    throw badRequest('Cannot combine --service with static options (--static/--root).');
  }

  if (root) {
    return { driver: 'static', mode: 'static', documentRoot: resolve(projectDir, root) };
  }

  const pkg = await readPackageJson(projectDir);
  const framework = await detectFramework(projectDir, pkg);

  if (serviceMode) {
    return resolveExplicitService(projectDir, framework, pkg);
  }
  if (staticMode) {
    return resolveExplicitStatic(projectDir, framework);
  }

  if (framework) {
    for (const build of framework.builds) {
      if (build.auto === false) {
        continue;
      }
      const match = await matchBuild(projectDir, framework.name, build, pkg);
      if (match) {
        return match;
      }
    }
    const detectedPort = await detectProjectPort(projectDir, pkg, framework.envKeys, framework.defaultPort);
    return { driver: framework.name, mode: 'proxy', upstream: `http://localhost:${detectedPort}` };
  }

  if (!await exists(join(projectDir, 'index.html'))) {
    for (const subdir of ['public', 'dist']) {
      if (await exists(join(projectDir, subdir, 'index.html'))) {
        return { driver: `static-${subdir}`, mode: 'static', documentRoot: join(projectDir, subdir) };
      }
    }
  }
  return { driver: 'static', mode: 'static', documentRoot: projectDir };
}

async function resolveExplicitService(projectDir, framework, pkg) {
  const serviceBuilds = framework
    ? framework.builds.filter((b) => b.mode === 'service')
    : FALLBACK_SERVICE_BUILDS;

  if (framework && serviceBuilds.length === 0) {
    const staticDir = framework.builds.find((b) => b.mode === 'static')?.dir ?? 'dist';
    throw badRequest(`${framework.name} produces a static build (${staticDir}). Use --static or auto-detect instead of --service.`);
  }

  for (const build of serviceBuilds) {
    const match = await matchBuild(projectDir, framework?.name, build, pkg);
    if (match) {
      return match;
    }
  }

  const expected = serviceBuilds
    .map((b) => (b.fromStartScript ? 'package.json "start": "node <entry>"' : (b.marker ?? b.entry)))
    .join(' or ');
  throw badRequest(`Managed service entrypoint not found (${expected}). Build the project first (e.g. "pnpm build").`);
}

async function resolveExplicitStatic(projectDir, framework) {
  if (framework) {
    for (const build of framework.builds.filter((b) => b.mode === 'static')) {
      const candidatePath = join(projectDir, build.dir);
      if (await isDirectory(candidatePath)) {
        return { driver: `${framework.name}-static`, mode: 'static', documentRoot: candidatePath };
      }
    }
  }
  return { driver: 'static', mode: 'static', documentRoot: projectDir };
}

async function matchBuild(projectDir, frameworkName, build, pkg) {
  if (build.mode === 'service') {
    if (build.fromStartScript) {
      const parsed = parseNodeStartScript(pkg?.scripts?.start);
      if (!parsed) {
        return null;
      }
      const entryPath = await resolveStartEntry(projectDir, parsed.entry, pkg);
      if (!entryPath) {
        return null;
      }
      return {
        driver: frameworkName ? `${frameworkName}-service` : 'service',
        mode: 'service',
        serviceEntry: entryPath,
        ...(parsed.nodeArgs.length ? { serviceNodeArgs: parsed.nodeArgs } : {}),
        ...(parsed.args.length ? { serviceArgs: parsed.args } : {}),
      };
    }

    if (build.marker && !await exists(join(projectDir, build.marker))) {
      return null;
    }
    const entryPath = join(projectDir, build.entry);
    if (!await exists(entryPath)) {
      return null;
    }
    return {
      driver: frameworkName ? `${frameworkName}-service` : 'service',
      mode: 'service',
      serviceEntry: entryPath,
      ...(build.args?.length ? { serviceArgs: build.args } : {}),
    };
  }

  const dirPath = join(projectDir, build.dir);
  if (await exists(join(dirPath, 'index.html'))) {
    return { driver: `${frameworkName}-static`, mode: 'static', documentRoot: dirPath };
  }
  return null;
}

async function detectFramework(projectDir, pkg) {
  const runtimeDeps = pkg?.dependencies ?? {};
  const allDeps = { ...runtimeDeps, ...(pkg?.devDependencies ?? {}) };
  for (const spec of FRAMEWORK_SPECS) {
    const depPool = spec.runtimeDepsOnly ? runtimeDeps : allDeps;
    if (spec.requiredDeps && !spec.requiredDeps.every((dep) => dep in depPool)) {
      continue;
    }
    const hasDep = spec.deps.some((dep) => dep in depPool);
    if (hasDep || await anyExists(spec.configs.map((file) => join(projectDir, file)))) {
      return spec;
    }
  }
  return null;
}

async function detectProjectPort(projectDir, pkg, envKeys, defaultPort) {
  for (const script of [pkg?.scripts?.dev, pkg?.scripts?.start]) {
    if (typeof script === 'string') {
      const match = script.match(/(?:--port(?:=|\s+)|-p(?:=|\s+)|\bPORT=)(\d{1,5})\b/);
      const value = match ? Number(match[1]) : 0;
      if (value >= 1 && value <= 65535) {
        return value;
      }
    }
  }

  for (const envFile of ['.env.local', '.env']) {
    let envVars;
    try {
      envVars = parseEnv(await readFile(join(projectDir, envFile), 'utf8'));
    } catch {
      continue;
    }
    for (const key of envKeys) {
      if (envVars[key] && /^\d+$/.test(envVars[key])) {
        return parsePort(envVars[key]);
      }
    }
  }

  return defaultPort;
}

function parseNodeStartScript(script) {
  if (typeof script !== 'string') {
    return null;
  }
  const trimmed = script.trim();
  if (!trimmed || /[;&|<>`'"\r\n\0]|\$/.test(trimmed)) {
    return null;
  }

  const tokens = trimmed.split(/\s+/);
  let idx = 0;
  while (tokens[idx] === 'NODE_ENV=production') {
    idx += 1;
  }
  if (tokens[idx] !== 'node') {
    return null;
  }
  idx += 1;

  const nodeArgs = [];
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    const token = tokens[idx];
    if (token === '--') {
      idx += 1;
      break;
    }
    const eqIndex = token.indexOf('=');
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    if (DISALLOWED_NODE_FLAGS.has(flagName)) {
      return null;
    }

    const takesNext = eqIndex < 0 && NODE_VALUE_FLAGS.has(flagName);
    if (takesNext && idx + 1 >= tokens.length) {
      return null;
    }
    const flagValue = takesNext ? tokens[idx + 1] : (eqIndex >= 0 ? token.slice(eqIndex + 1) : null);
    const isRedundantEnv =
      (flagName === '--env-file' || flagName === '--env-file-if-exists') &&
      (flagValue === '.env' || flagValue === '.env.local');

    if (!isRedundantEnv) {
      nodeArgs.push(...(takesNext ? [token, flagValue] : [token]));
    }
    idx += takesNext ? 2 : 1;
  }

  const entry = tokens[idx];
  return entry ? { entry, nodeArgs, args: tokens.slice(idx + 1) } : null;
}

async function resolveStartEntry(projectDir, rawEntry, pkg) {
  const candidate = resolve(projectDir, rawEntry);
  if (!isInsideDirectory(candidate, projectDir)) {
    return null;
  }
  if (await isFile(candidate)) {
    return candidate;
  }

  if (rawEntry === '.' && typeof pkg?.main === 'string' && pkg.main.trim()) {
    const mainPath = resolve(projectDir, pkg.main.trim());
    if (isInsideDirectory(mainPath, projectDir) && await isFile(mainPath)) {
      return mainPath;
    }
  }

  if (await isDirectory(candidate)) {
    for (const indexName of ['index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.mts']) {
      const indexPath = join(candidate, indexName);
      if (await isFile(indexPath)) {
        return indexPath;
      }
    }
  }

  return null;
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number: ${value}`);
  }
  return port;
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

async function readPackageJson(projectDir) {
  try {
    return JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'));
  } catch {
    return null;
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
