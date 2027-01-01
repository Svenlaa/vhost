import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { exists, isDirectory, isFile, isInsideDirectory } from './fs-utils.js';

// Each framework's `builds` array is evaluated in exact declaration order during auto-detection.
const FRAMEWORK_SPECS = [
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
    builds: [
      { mode: 'static', dir: 'dist', spa: true },
    ],
  },
  {
    name: 'hono',
    label: 'Hono',
    configs: [],
    deps: ['hono', '@hono/node-server'],
    runtimeDepsOnly: true,
    envKeys: ['PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', fromStartScript: true },
    ],
  },
  {
    name: 'express',
    label: 'Express',
    configs: [],
    deps: ['express'],
    runtimeDepsOnly: true,
    envKeys: ['PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', fromStartScript: true },
    ],
  },
  {
    name: 'fastify',
    label: 'Fastify',
    configs: [],
    deps: ['fastify'],
    runtimeDepsOnly: true,
    envKeys: ['PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', fromStartScript: true },
    ],
  },
  {
    name: 'koa',
    label: 'Koa',
    configs: [],
    deps: ['koa'],
    runtimeDepsOnly: true,
    envKeys: ['PORT'],
    defaultPort: 3000,
    builds: [
      { mode: 'service', fromStartScript: true },
    ],
  },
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
  if (driver === 'service' || driver === 'ssr') {
    return 'Managed Service';
  }
  if (driver === 'static' || driver === 'static-public' || driver === 'static-dist') {
    return 'Static Site';
  }
  const serviceMatch = driver.match(/^(.+)-(?:service|ssr)$/);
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
    serviceMode: explicitServiceMode,
    ssrMode = false,
    root,
  } = options;
  const serviceMode = Boolean(explicitServiceMode ?? ssrMode);

  const explicitProxy = proxy ?? (port !== undefined ? String(port) : undefined) ?? (isProxyTarget(target) ? target : undefined);
  if (explicitProxy !== undefined) {
    if (staticMode || root || serviceMode) {
      const error = new Error('Cannot combine proxy options (--proxy/--port) with static (--static/--root) or managed service (--service) options.');
      error.statusCode = 400;
      throw error;
    }
    return { driver: 'proxy', mode: 'proxy', upstream: normalizeProxyTarget(explicitProxy) };
  }

  if (serviceMode && (staticMode || root)) {
    const error = new Error('Cannot combine --service with static options (--static/--root).');
    error.statusCode = 400;
    throw error;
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

  const hasRootIndex = await exists(join(projectDir, 'index.html'));
  if (!hasRootIndex && await exists(join(projectDir, 'public', 'index.html'))) {
    return { driver: 'static-public', mode: 'static', documentRoot: join(projectDir, 'public') };
  }
  if (!hasRootIndex && await exists(join(projectDir, 'dist', 'index.html'))) {
    return { driver: 'static-dist', mode: 'static', documentRoot: join(projectDir, 'dist') };
  }
  return { driver: 'static', mode: 'static', documentRoot: projectDir };
}

async function resolveExplicitService(projectDir, framework, pkg) {
  const serviceBuilds = framework
    ? framework.builds.filter((b) => b.mode === 'service')
    : FALLBACK_SERVICE_BUILDS;

  if (framework && serviceBuilds.length === 0) {
    const staticDir = framework.builds.find((b) => b.mode === 'static')?.dir ?? 'dist';
    const error = new Error(
      `${framework.name} produces a static build (${staticDir}). Use --static or auto-detect instead of --service.`,
    );
    error.statusCode = 400;
    throw error;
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
  const error = new Error(`Managed service entrypoint not found (${expected}). Build the project first (e.g. "pnpm build").`);
  error.statusCode = 400;
  throw error;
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
    const hasConfig = spec.configs.length > 0 && await anyExists(spec.configs.map((file) => join(projectDir, file)));
    const hasDep = spec.deps.some((dep) => dep in depPool);
    if (hasConfig || hasDep) {
      return spec;
    }
  }
  return null;
}

async function detectProjectPort(projectDir, pkg, envKeys, defaultPort) {
  for (const script of [pkg?.scripts?.dev, pkg?.scripts?.start]) {
    if (typeof script === 'string') {
      const scriptPort = parsePortFromScript(script);
      if (scriptPort !== undefined) {
        return scriptPort;
      }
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

const DISALLOWED_NODE_FLAGS = new Set([
  '-e', '--eval',
  '-p', '--print',
  '-c', '--check',
  '-i', '--interactive',
  '-v', '--version',
  '-h', '--help',
  '--run',
  '--test',
]);

const NODE_FLAGS_WITH_VALUE = new Set([
  '-r', '--require',
  '--import',
  '--loader', '--experimental-loader',
  '-C', '--conditions',
  '--env-file', '--env-file-if-exists',
  '--watch-path',
  '--max-old-space-size',
  '--input-type',
  '--redirect-warnings',
  '--title',
  '--cpu-prof-dir', '--heap-prof-dir', '--diagnostic-dir',
]);

function parseNodeStartScript(script) {
  if (typeof script !== 'string') {
    return null;
  }
  const trimmed = script.trim();
  if (!trimmed || /[;&|<>`\r\n\0]|\$(?:\{|\(|[A-Za-z_])/.test(trimmed)) {
    return null;
  }

  const tokens = tokenizeCommand(trimmed);
  if (!tokens || tokens.length === 0) {
    return null;
  }

  let idx = 0;
  while (idx < tokens.length && tokens[idx] === 'NODE_ENV=production') {
    idx += 1;
  }

  if (tokens[idx] !== 'node') {
    return null;
  }
  idx += 1;

  const nodeArgs = [];
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (token === '--') {
      idx += 1;
      break;
    }
    if (!token.startsWith('-')) {
      break;
    }

    const eqIndex = token.indexOf('=');
    const flagName = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    if (DISALLOWED_NODE_FLAGS.has(flagName)) {
      return null;
    }

    if (eqIndex < 0 && NODE_FLAGS_WITH_VALUE.has(flagName)) {
      if (idx + 1 >= tokens.length) {
        return null;
      }
      const flagValue = tokens[idx + 1];
      if (!isRedundantEnvFlag(flagName, flagValue)) {
        nodeArgs.push(token, flagValue);
      }
      idx += 2;
    } else {
      const flagValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : null;
      if (!isRedundantEnvFlag(flagName, flagValue)) {
        nodeArgs.push(token);
      }
      idx += 1;
    }
  }

  const entry = tokens[idx];
  if (!entry) {
    return null;
  }

  return {
    entry,
    nodeArgs,
    args: tokens.slice(idx + 1),
  };
}

function isRedundantEnvFlag(flagName, value) {
  return (
    (flagName === '--env-file-if-exists' || flagName === '--env-file') &&
    (value === '.env' || value === '.env.local')
  );
}

function tokenizeCommand(command) {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      if (ch === '\'') {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        current += command[i + 1];
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\'') {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    return null;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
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

function parsePortFromScript(script) {
  const match = script.match(/(?:--port(?:=|\s+)|-p(?:=|\s+)|\bPORT=)(\d{1,5})\b/);
  if (!match) {
    return undefined;
  }
  const value = Number(match[1]);
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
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
    return JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8'));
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

export { FRAMEWORK_SPECS };
export const internals = {
  parsePortFromScript,
  parseNodeStartScript,
  FRAMEWORK_SPECS,
};
