import { spawn } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as nodeParseArgs } from 'node:util';
import { getSetupScriptPath } from './config.js';
import { isProxyTarget } from './drivers.js';
import { getBrowserOpenCommand, getSetupCommand, isMacOS } from './platform.js';
import { startDashboardServer } from './server.js';
import { Vhost } from './vhost.js';

const COMMANDS = new Set([
  'link',
  'proxy',
  'unlink',
  'secure',
  'unsecure',
  'start',
  'stop',
  'restart',
  'logs',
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
    case 'start':
      return start(vhost, args.slice(1));
    case 'stop':
      return stop(vhost, args.slice(1));
    case 'restart':
      return restart(vhost, args.slice(1));
    case 'logs':
      return logs(vhost, args.slice(1));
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
    booleanFlags: ['insecure', 'static', 'service', 'ssr', 'preserve-host'],
    valueFlags: ['port', 'proxy', 'root'],
  });

  if (positional.length > 2) {
    throw usageError('Usage: vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--service] [--root <dir>] [--insecure] [--preserve-host]');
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
    serviceMode: Boolean(flags.service || flags.ssr),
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

async function start(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost start [site-name]');
  }

  const { site, serviceStatus } = await vhost.controlService(positional[0], 'start');
  console.log(`Started ${site.serverName} (${site.serviceUnit}: ${serviceStatus})`);
}

async function stop(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost stop [site-name]');
  }

  const { site, serviceStatus } = await vhost.controlService(positional[0], 'stop');
  console.log(`Stopped ${site.serverName} (${site.serviceUnit}: ${serviceStatus})`);
}

async function restart(vhost, args) {
  const { positional } = parseArgs(args, { booleanFlags: [], valueFlags: [] });
  if (positional.length > 1) {
    throw usageError('Usage: vhost restart [site-name]');
  }

  if (positional.length === 1) {
    const { site, serviceStatus } = await vhost.controlService(positional[0], 'restart');
    console.log(`Restarted ${site.serverName} (${site.serviceUnit}: ${serviceStatus})`);
    return;
  }

  await vhost.restart();
  console.log('Caddy restarted');
}

async function logs(vhost, args) {
  const { flags, values, positional } = parseArgs(args, {
    booleanFlags: ['follow'],
    valueFlags: ['lines'],
  });
  if (positional.length > 1) {
    throw usageError('Usage: vhost logs [site-name] [--lines <n>] [--follow]');
  }

  const lines = values.lines !== undefined ? Number(values.lines) : 50;
  if (!Number.isInteger(lines) || lines < 1 || lines > 10000) {
    throw usageError(`Invalid --lines value: ${values.lines}`);
  }

  await vhost.siteLogs(positional[0], { lines, follow: Boolean(flags.follow) });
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
    const setupCmd = getSetupCommand({ platform: vhost.platform, scriptPath: getSetupScriptPath() });
    console.log(`\nRun to finish system setup:\n  ${setupCmd}`);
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
    const targetUrl = caddyAndDnsOk ? `https://vhost.${vhost.tld ?? 'test'}` : `http://127.0.0.1:${port}`;
    const child = spawn(getBrowserOpenCommand(vhost.platform), [targetUrl], { detached: true, stdio: 'ignore' });
    child.unref();
    console.log(`Opening ${targetUrl}`);
    return;
  }

  const server = await startDashboardServer({ vhost, port, host: '127.0.0.1' });
  console.log(`vhost dashboard listening on http://127.0.0.1:${port} (https://vhost.${vhost.tld ?? 'test'} via Caddy)`);

  await new Promise((resolvePromise) => {
    const shutdown = () => server.close(() => resolvePromise());
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

async function setup(args) {
  const scriptPath = getSetupScriptPath();
  if (args.includes('--help') || args.includes('-h') || isMacOS()) {
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(scriptPath, args, { stdio: 'inherit' });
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
    return;
  }

  const elevator = process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'pkexec' : 'sudo';
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(elevator, [scriptPath, ...args], { stdio: 'inherit' });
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
  vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--service] [--root <dir>] [--insecure] [--preserve-host]
  vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]
  vhost unlink [site-name]
  vhost secure [site-name]
  vhost unsecure [site-name]
  vhost start [site-name]
  vhost stop [site-name]
  vhost restart [site-name]
  vhost logs [site-name] [--lines <n>] [--follow]
  vhost list [directory] [--json]
  vhost info [--json]
  vhost prune [--json]
  vhost doctor [--json]
  vhost dashboard [--port <port>] [--open]
  vhost setup [--non-interactive] [--scan-dirs <dirs>] [--tld <tld>]

Defaults:
  site-name defaults to the current directory name.
  target defaults to the current directory (or a port/URL to proxy).
  list without a directory shows all linked sites.
  info is equivalent to "vhost list .".
  linked sites use local HTTPS via Caddy unless --insecure is specified.`);
}

function printLinked(site) {
  const scheme = site.ssl ? 'https' : 'http';
  if (site.mode === 'service') {
    console.log(`Linked ${scheme}://${site.serverName} -> ${site.upstream} (${site.driver}, service ${site.serviceUnit})`);
    return;
  }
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
  const options = {};
  for (const name of booleanFlags) {
    options[name] = { type: 'boolean' };
  }
  for (const name of valueFlags) {
    options[name] = { type: 'string' };
  }

  try {
    const parsed = nodeParseArgs({
      args,
      options,
      allowPositionals: true,
      strict: true,
    });
    return {
      flags: parsed.values,
      values: parsed.values,
      positional: parsed.positionals,
    };
  } catch (error) {
    if (error.code?.startsWith('ERR_PARSE_ARGS_')) {
      throw usageError(error.message);
    }
    throw error;
  }
}

function usageError(message) {
  const error = new Error(message);
  error.exitCode = 64;
  return error;
}

export function projectRoot() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}
