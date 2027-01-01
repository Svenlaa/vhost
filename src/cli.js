import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProxyTarget } from './drivers.js';
import { startDashboardServer } from './server.js';
import { Vhost } from './vhost.js';

const COMMANDS = new Set([
  'link',
  'proxy',
  'unlink',
  'secure',
  'unsecure',
  'restart',
  'list',
  'info',
  'prune',
  'doctor',
  'dashboard',
  'ui',
  'setup',
  'help',
]);

export async function main(argv, options = {}) {
  const vhost = options.vhost ?? new Vhost(options);
  const { args, globalOptions } = parseGlobalOptions(argv);
  const command = args[0] ?? 'help';

  if (!COMMANDS.has(command)) {
    throw usageError(`Unknown command: ${command}`);
  }

  switch (command) {
    case 'link':
      return link(vhost, args.slice(1));
    case 'proxy':
      return proxy(vhost, args.slice(1));
    case 'unlink':
      return unlink(vhost, args.slice(1));
    case 'secure':
      return secure(vhost, args.slice(1));
    case 'unsecure':
      return unsecure(vhost, args.slice(1));
    case 'restart':
      return restart(vhost, args.slice(1));
    case 'list':
      return list(vhost, args.slice(1), globalOptions, false);
    case 'info':
      return list(vhost, args.slice(1), globalOptions, true);
    case 'prune':
      return prune(vhost, args.slice(1), globalOptions);
    case 'doctor':
      return doctor(vhost, args.slice(1), globalOptions);
    case 'dashboard':
    case 'ui':
      return dashboard(vhost, args.slice(1));
    case 'setup':
      return setup(args.slice(1));
    case 'help':
      return help();
  }
}

async function link(vhost, args) {
  const { flags, values, positional } = parseArgs(args, {
    booleanFlags: ['insecure', 'static', 'preserve-host'],
    valueFlags: ['port', 'proxy', 'root'],
  });

  if (positional.length > 2) {
    throw usageError('Usage: vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--root <dir>] [--insecure] [--preserve-host]');
  }

  let siteName;
  let projectDir = vhost.cwd;
  let target;

  if (positional.length === 1) {
    if (isProxyTarget(positional[0])) {
      siteName = basename(vhost.cwd);
      target = positional[0];
    } else {
      siteName = positional[0];
    }
  } else if (positional.length === 2) {
    siteName = positional[0];
    if (isProxyTarget(positional[1])) {
      target = positional[1];
    } else {
      projectDir = resolve(vhost.cwd, positional[1]);
    }
  } else {
    siteName = basename(vhost.cwd);
  }

  const site = await vhost.link({
    siteName,
    projectDir,
    target,
    port: values.port,
    proxy: values.proxy,
    staticMode: Boolean(flags.static),
    root: values.root,
    ssl: !flags.insecure,
    preserveHost: Boolean(flags['preserve-host']),
  });

  printLinked(site);
}

async function proxy(vhost, args) {
  const { flags, positional } = parseArgs(args, {
    booleanFlags: ['insecure', 'preserve-host'],
    valueFlags: [],
  });

  if (positional.length < 1 || positional.length > 2) {
    throw usageError('Usage: vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]');
  }

  const [siteName, proxyTarget] = positional.length === 1
    ? [basename(vhost.cwd), positional[0]]
    : [positional[0], positional[1]];

  const site = await vhost.link({
    siteName,
    projectDir: vhost.cwd,
    proxy: proxyTarget,
    ssl: !flags.insecure,
    preserveHost: Boolean(flags['preserve-host']),
  });

  printLinked(site);
}

async function unlink(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost unlink [site-name]');
  }

  const site = await vhost.unlink({ siteName: positional[0] });
  console.log(`Unlinked ${site.serverName}`);
}

async function secure(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost secure [site-name]');
  }

  const site = await vhost.secure({ siteName: positional[0] });
  console.log(`Secured https://${site.serverName}`);
}

async function unsecure(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost unsecure [site-name]');
  }

  const site = await vhost.unsecure({ siteName: positional[0] });
  console.log(`Switched http://${site.serverName} to HTTP only`);
}

async function restart(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 0) {
    throw usageError('Usage: vhost restart');
  }

  await vhost.restart();
  console.log('Caddy restarted');
}

async function list(vhost, args, globalOptions, currentDirectory = false) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > (currentDirectory ? 0 : 1)) {
    throw usageError(`Usage: vhost ${currentDirectory ? 'info' : 'list [directory]'}`);
  }

  const directory = currentDirectory
    ? vhost.cwd
    : positional[0] && resolve(vhost.cwd, positional[0]);
  const sites = await vhost.listSites(directory);

  if (globalOptions.json) {
    console.log(JSON.stringify(sites.map((site) => ({
      serverName: site.serverName,
      url: site.url,
      driver: site.driver,
      mode: site.mode,
      target: site.target,
      ...(site.projectRoot ? { projectRoot: site.projectRoot } : {}),
      ...(site.documentRoot ? { documentRoot: site.documentRoot } : {}),
      ...(site.upstream ? { upstream: site.upstream } : {}),
      ssl: site.ssl,
    })), null, 2));
    return;
  }

  if (sites.length === 0) {
    console.log(directory ? 'No vhost sites linked in this directory.' : 'No vhost sites linked.');
    return;
  }

  printTable([
    ['URL', 'Driver', 'Target'],
    ...sites.map((site) => [site.url, site.driver, site.target ?? '-']),
  ]);
}

async function prune(vhost, args, globalOptions) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 0) {
    throw usageError('Usage: vhost prune');
  }

  const sites = await vhost.pruneStaleSites();
  if (globalOptions.json) {
    console.log(JSON.stringify(sites, null, 2));
    return;
  }

  if (sites.length === 0) {
    console.log('No stale vhost sites found.');
    return;
  }

  printTable([
    ['Removed Site', 'Driver', 'Path'],
    ...sites.map((site) => [
      site.serverName,
      site.driver ?? '-',
      site.documentRoot ?? site.projectRoot ?? '-',
    ]),
  ]);
}

async function doctor(vhost, args, globalOptions) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 0) {
    throw usageError('Usage: vhost doctor');
  }

  const checks = await vhost.doctor();
  const allOk = checks.every((check) => check.ok);

  if (globalOptions.json) {
    console.log(JSON.stringify({ ok: allOk, checks }, null, 2));
    if (!allOk) {
      process.exitCode = 1;
    }
    return;
  }

  for (const check of checks) {
    const icon = check.ok ? '✓' : '✗';
    console.log(`${icon} ${check.name.padEnd(20)} ${check.detail}`);
  }

  if (!allOk) {
    const scriptPath = join(projectRoot(), 'scripts', 'setup-fedora.sh');
    console.log(`\nRun to finish system setup:\n  pkexec ${scriptPath}`);
    process.exitCode = 1;
  }
}

async function dashboard(vhost, args) {
  const { flags, values, positional } = parseArgs(args, {
    booleanFlags: ['open'],
    valueFlags: ['port'],
  });
  if (positional.length > 0) {
    throw usageError('Usage: vhost dashboard [--port <port>] [--open]');
  }

  const port = values.port !== undefined ? Number(values.port) : 2026;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw usageError(`Invalid port: ${values.port}`);
  }

  if (flags.open) {
    const checks = await vhost.doctor();
    const caddyAndDnsOk = checks
      .filter((check) => check.name === 'dns-resolution' || check.name === 'caddy-service')
      .every((check) => check.ok);
    const targetUrl = caddyAndDnsOk ? 'https://vhost.test' : `http://127.0.0.1:${port}`;
    const child = spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' });
    child.unref();
    console.log(`Opening ${targetUrl}`);
    return;
  }

  const server = await startDashboardServer({ vhost, port, host: '127.0.0.1' });
  console.log(`vhost dashboard listening on http://127.0.0.1:${port} (https://vhost.test via Caddy)`);

  await new Promise((resolvePromise) => {
    const shutdown = () => server.close(() => resolvePromise());
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

async function setup(args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 0) {
    throw usageError('Usage: vhost setup');
  }

  const scriptPath = join(projectRoot(), 'scripts', 'setup-fedora.sh');
  const elevator = process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'pkexec' : 'sudo';
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(elevator, [scriptPath], { stdio: 'inherit' });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        const error = new Error(`Setup failed with exit code ${code}`);
        error.exitCode = code ?? 1;
        rejectPromise(error);
      }
    });
  });
}

function help() {
  console.log(`vhost

Usage:
  vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--root <dir>] [--insecure] [--preserve-host]
  vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]
  vhost unlink [site-name]
  vhost secure [site-name]
  vhost unsecure [site-name]
  vhost restart
  vhost list [directory] [--json]
  vhost info [--json]
  vhost prune [--json]
  vhost doctor [--json]
  vhost dashboard [--port <port>] [--open]
  vhost setup

Defaults:
  site-name defaults to the current directory name.
  target defaults to the current directory (or a port/URL to proxy).
  list without a directory shows all linked sites.
  info is equivalent to "vhost list .".
  linked sites use local HTTPS via Caddy unless --insecure is specified.`);
}

function printLinked(site) {
  const scheme = site.ssl ? 'https' : 'http';
  const target = site.mode === 'proxy' ? site.upstream : site.documentRoot;
  console.log(`Linked ${scheme}://${site.serverName} -> ${target} (${site.driver})`);
}

function printTable(rows) {
  const widths = rows[0].map((_, column) => Math.max(
    ...rows.map((row) => String(row[column]).length),
  ));

  for (const row of rows) {
    console.log(row.map((value, index) => String(value).padEnd(widths[index])).join('  '));
  }
}

function parseGlobalOptions(argv) {
  const args = [];
  const globalOptions = {};

  for (const arg of argv) {
    if (arg === '--json') {
      globalOptions.json = true;
      continue;
    }
    args.push(arg);
  }

  return { args, globalOptions };
}

function parseArgs(args, { booleanFlags = [], valueFlags = [] }) {
  const allowedBoolean = new Set(booleanFlags);
  const allowedValue = new Set(valueFlags);
  const flags = {};
  const values = {};
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIndex = arg.indexOf('=');
      if (eqIndex !== -1) {
        const name = arg.slice(2, eqIndex);
        const value = arg.slice(eqIndex + 1);
        if (!allowedValue.has(name)) {
          throw usageError(`Unknown flag: --${name}`);
        }
        values[name] = value;
        continue;
      }

      const name = arg.slice(2);
      if (allowedBoolean.has(name)) {
        flags[name] = true;
        continue;
      }
      if (allowedValue.has(name)) {
        if (i + 1 >= args.length) {
          throw usageError(`Missing value for --${name}`);
        }
        values[name] = args[i + 1];
        i += 1;
        continue;
      }
      throw usageError(`Unknown flag: --${name}`);
    }
    positional.push(arg);
  }

  return { flags, values, positional };
}

function usageError(message) {
  const error = new Error(message);
  error.exitCode = 64;
  return error;
}

function basename(path) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? 'site';
}

export function projectRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}
