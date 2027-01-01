import { spawn } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { getSetupScriptPath } from './config.js';
import { isProxyTarget } from './drivers.js';
import { getBrowserOpenCommand, getSetupCommand, isMacOS } from './platform.js';
import { startDashboardServer } from './server.js';
import { Vhost } from './vhost.js';

export async function main(argv, options = {}) {
  const vhost = options.vhost ?? new Vhost(options);
  const { args, json } = extractJsonFlag(argv);
  const [command = 'help', ...rest] = args;

  switch (command) {
    case 'link':
      return link(vhost, rest);
    case 'proxy':
      return proxy(vhost, rest);
    case 'unlink':
      return singleSite(rest, 'unlink', async (siteName) => {
        const site = await vhost.unlink({ siteName });
        console.log(`Unlinked ${site.serverName}`);
      });
    case 'secure':
      return singleSite(rest, 'secure', async (siteName) => {
        const site = await vhost.secure({ siteName });
        console.log(`Secured https://${site.serverName}`);
      });
    case 'unsecure':
      return singleSite(rest, 'unsecure', async (siteName) => {
        const site = await vhost.unsecure({ siteName });
        console.log(`Switched http://${site.serverName} to HTTP only`);
      });
    case 'start':
    case 'stop':
      return singleSite(rest, command, async (siteName) => {
        const { site, serviceStatus } = await vhost.controlService(siteName, command);
        const verb = command === 'start' ? 'Started' : 'Stopped';
        console.log(`${verb} ${site.serverName} (${site.serviceUnit}: ${serviceStatus})`);
      });
    case 'restart':
      return singleSite(rest, 'restart', async (siteName) => {
        if (siteName !== undefined) {
          const { site, serviceStatus } = await vhost.controlService(siteName, 'restart');
          console.log(`Restarted ${site.serverName} (${site.serviceUnit}: ${serviceStatus})`);
          return;
        }
        await vhost.restart();
        console.log('Caddy restarted');
      });
    case 'logs':
      return logs(vhost, rest);
    case 'list':
      return list(vhost, rest, json, false);
    case 'info':
      return list(vhost, rest, json, true);
    case 'prune':
      return prune(vhost, rest, json);
    case 'doctor':
      return doctor(vhost, rest, json);
    case 'dashboard':
    case 'ui':
      return dashboard(vhost, rest);
    case 'setup':
      return setup(rest);
    case 'help':
      return help();
    default:
      throw usageError(`Unknown command: ${command}`);
  }
}

async function singleSite(args, name, fn) {
  const { positionals } = parseCliArgs(args);
  if (positionals.length > 1) {
    throw usageError(`Usage: vhost ${name} [site-name]`);
  }
  await fn(positionals[0]);
}

async function link(vhost, args) {
  const { values, positionals } = parseCliArgs(args, {
    booleans: ['insecure', 'static', 'service', 'preserve-host'],
    strings: ['port', 'proxy', 'root'],
  });
  if (positionals.length > 2) {
    throw usageError('Usage: vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--service] [--root <dir>] [--insecure] [--preserve-host]');
  }

  let siteName = basename(vhost.cwd);
  let projectDir = vhost.cwd;
  let target;

  if (positionals.length === 1) {
    if (isProxyTarget(positionals[0])) {
      target = positionals[0];
    } else {
      siteName = positionals[0];
    }
  } else if (positionals.length === 2) {
    siteName = positionals[0];
    if (isProxyTarget(positionals[1])) {
      target = positionals[1];
    } else {
      projectDir = resolve(vhost.cwd, positionals[1]);
    }
  }

  const site = await vhost.link({
    siteName,
    projectDir,
    target,
    port: values.port,
    proxy: values.proxy,
    staticMode: Boolean(values.static),
    serviceMode: Boolean(values.service),
    root: values.root,
    ssl: !values.insecure,
    preserveHost: Boolean(values['preserve-host']),
  });
  printLinked(site);
}

async function proxy(vhost, args) {
  const { values, positionals } = parseCliArgs(args, { booleans: ['insecure', 'preserve-host'] });
  if (positionals.length < 1 || positionals.length > 2) {
    throw usageError('Usage: vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]');
  }

  const [siteName, proxyTarget] = positionals.length === 1
    ? [basename(vhost.cwd), positionals[0]]
    : [positionals[0], positionals[1]];

  const site = await vhost.link({
    siteName,
    projectDir: vhost.cwd,
    proxy: proxyTarget,
    ssl: !values.insecure,
    preserveHost: Boolean(values['preserve-host']),
  });
  printLinked(site);
}

async function logs(vhost, args) {
  const { values, positionals } = parseCliArgs(args, { booleans: ['follow'], strings: ['lines'] });
  if (positionals.length > 1) {
    throw usageError('Usage: vhost logs [site-name] [--lines <n>] [--follow]');
  }

  const lines = values.lines !== undefined ? Number(values.lines) : 50;
  if (!Number.isInteger(lines) || lines < 1 || lines > 10000) {
    throw usageError(`Invalid --lines value: ${values.lines}`);
  }
  await vhost.siteLogs(positionals[0], { lines, follow: Boolean(values.follow) });
}

async function list(vhost, args, json, currentDirectory) {
  const { positionals } = parseCliArgs(args);
  if (positionals.length > (currentDirectory ? 0 : 1)) {
    throw usageError(`Usage: vhost ${currentDirectory ? 'info' : 'list [directory]'}`);
  }

  const directory = currentDirectory ? vhost.cwd : positionals[0] && resolve(vhost.cwd, positionals[0]);
  const sites = await vhost.listSites(directory);

  if (json) {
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

async function prune(vhost, args, json) {
  const { positionals } = parseCliArgs(args);
  if (positionals.length > 0) {
    throw usageError('Usage: vhost prune');
  }

  const sites = await vhost.pruneStaleSites();
  if (json) {
    console.log(JSON.stringify(sites, null, 2));
    return;
  }
  if (sites.length === 0) {
    console.log('No stale vhost sites found.');
    return;
  }

  printTable([
    ['Removed Site', 'Driver', 'Path'],
    ...sites.map((site) => [site.serverName, site.driver ?? '-', site.documentRoot ?? site.projectRoot ?? '-']),
  ]);
}

async function doctor(vhost, args, json) {
  const { positionals } = parseCliArgs(args);
  if (positionals.length > 0) {
    throw usageError('Usage: vhost doctor');
  }

  const checks = await vhost.doctor();
  const allOk = checks.every((check) => check.ok);

  if (json) {
    console.log(JSON.stringify({ ok: allOk, checks }, null, 2));
    if (!allOk) {
      process.exitCode = 1;
    }
    return;
  }

  for (const check of checks) {
    console.log(`${check.ok ? '✓' : '✗'} ${check.name.padEnd(20)} ${check.detail}`);
  }
  if (!allOk) {
    console.log(`\nRun to finish system setup:\n  ${getSetupCommand({ platform: vhost.platform, scriptPath: getSetupScriptPath() })}`);
    process.exitCode = 1;
  }
}

async function dashboard(vhost, args) {
  const { values, positionals } = parseCliArgs(args, { booleans: ['open'], strings: ['port'] });
  if (positionals.length > 0) {
    throw usageError('Usage: vhost dashboard [--port <port>] [--open]');
  }

  const port = values.port !== undefined ? Number(values.port) : 2026;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw usageError(`Invalid port: ${values.port}`);
  }

  if (values.open) {
    const checks = await vhost.doctor();
    const caddyAndDnsOk = checks
      .filter((check) => check.name === 'dns-resolution' || check.name === 'caddy-service')
      .every((check) => check.ok);
    const targetUrl = caddyAndDnsOk ? `https://vhost.${vhost.tld ?? 'test'}` : `http://127.0.0.1:${port}`;
    spawn(getBrowserOpenCommand(vhost.platform), [targetUrl], { detached: true, stdio: 'ignore' }).unref();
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
  const direct = args.includes('--help') || args.includes('-h') || isMacOS();
  const bin = direct ? scriptPath : (process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? 'pkexec' : 'sudo');
  const spawnArgs = direct ? args : [scriptPath, ...args];

  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, spawnArgs, { stdio: 'inherit' });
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
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => String(row[col]).length)));
  for (const row of rows) {
    console.log(row.map((value, idx) => String(value).padEnd(widths[idx])).join('  '));
  }
}

function extractJsonFlag(argv) {
  let json = false;
  const args = argv.filter((arg) => {
    if (arg === '--json') {
      json = true;
      return false;
    }
    return true;
  });
  return { args, json };
}

function parseCliArgs(args, { booleans = [], strings = [] } = {}) {
  const options = {
    ...Object.fromEntries(booleans.map((name) => [name, { type: 'boolean' }])),
    ...Object.fromEntries(strings.map((name) => [name, { type: 'string' }])),
  };
  try {
    return nodeParseArgs({ args, options, allowPositionals: true, strict: true });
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
