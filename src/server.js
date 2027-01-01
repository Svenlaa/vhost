import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG_FILE, getRepoRoot, getSetupScriptPath, loadConfig, saveConfig } from './config.js';
import { prettyDriver } from './drivers.js';
import { describeLaunchers, detectAvailableLaunchers, launchAction, validateLaunchDirectory } from './launchers.js';
import { getSetupCommand } from './platform.js';
import { buildFaviconUrl, findProjectFavicon, getGitInfo, probeUpstream, scanProjects } from './projects.js';
import { Vhost } from './vhost.js';

const DEFAULT_PORT = 2026;
const DEFAULT_HOST = '127.0.0.1';
const SETUP_COMMAND = getSetupCommand({ scriptPath: getSetupScriptPath() });
const WEB_DIR = join(getRepoRoot(), 'web');
const MAX_BODY_BYTES = 1024 * 64;

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const STATIC_ASSETS = {
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8', cache: 'no-cache' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' },
  '/icons.svg': {
    file: 'icons.svg',
    type: 'image/svg+xml; charset=utf-8',
    cache: 'no-cache',
    csp: "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  },
};

export function createDashboardServer(options = {}) {
  const ctx = {
    vhost: options.vhost ?? new Vhost(),
    fixedScanDirs: options.scanDirs,
    configFile: options.configFile ?? process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE,
    allowedRoot: options.allowedRoot ?? homedir(),
    launcher: options.launcher ?? launchAction,
    getAvailableLaunchers: options.availableLaunchers ?? detectAvailableLaunchers,
    csrfToken: options.csrfToken ?? crypto.randomBytes(32).toString('hex'),
  };

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res, { ...ctx, server });
    } catch (error) {
      sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
    }
  });

  server.csrfToken = ctx.csrfToken;
  server.dashboardPort = options.port ?? DEFAULT_PORT;
  server.dashboardHost = options.host ?? DEFAULT_HOST;
  return server;
}

export async function startDashboardServer(options = {}) {
  const server = createDashboardServer(options);
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, host, () => {
      server.removeListener('error', rejectPromise);
      resolvePromise();
    });
  });
  return server;
}

async function handleRequest(req, res, ctx) {
  const activeTld = loadConfig(ctx.configFile).tld;
  if (!isAllowedHost(req.headers.host, ctx.server, activeTld)) {
    sendJson(res, 403, { error: 'Forbidden Host header' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = (req.method ?? 'GET').toUpperCase();
  const { pathname } = url;

  if (method === 'GET' || method === 'HEAD') {
    if (pathname === '/') {
      const html = (await readFile(join(WEB_DIR, 'index.html'), 'utf8')).replace('{{VHOST_TOKEN}}', ctx.csrfToken);
      sendText(res, 200, method === 'HEAD' ? '' : html, 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
      return;
    }

    if (pathname === '/favicon.svg') {
      sendSandboxedAsset(res, method, await readFile(join(WEB_DIR, 'favicon.svg')), 'image/svg+xml; charset=utf-8');
      return;
    }

    const asset = STATIC_ASSETS[pathname];
    if (asset) {
      const body = method === 'HEAD' ? '' : await readFile(join(WEB_DIR, asset.file), 'utf8');
      sendText(res, 200, body, asset.type, {
        'Cache-Control': asset.cache,
        ...(asset.csp ? { 'Content-Security-Policy': asset.csp } : {}),
      });
      return;
    }

    if (pathname === '/api/favicon') {
      const resolvedDir = await validateLaunchDirectory(url.searchParams.get('path'), ctx.allowedRoot);
      const favicon = await findProjectFavicon(resolvedDir);
      if (!favicon) {
        sendJson(res, 404, { error: 'Favicon not found' });
        return;
      }
      sendSandboxedAsset(res, method, await readFile(favicon.path), favicon.contentType);
      return;
    }
  }

  if (method === 'GET' && pathname === '/api/config') {
    const config = loadConfig(ctx.configFile);
    const { detected } = await describeLaunchers();
    sendJson(res, 200, {
      configFile: config.configFile,
      tld: config.tld,
      scanDirs: config.scanDirs,
      launchers: config.launchers,
      detectedLaunchers: detected,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/state') {
    const config = loadConfig(ctx.configFile);
    const scanDirs = ctx.fixedScanDirs ?? config.resolvedScanDirs;
    const [rawSites, launchers, checks] = await Promise.all([
      ctx.vhost.listSites(),
      ctx.getAvailableLaunchers({ configFile: ctx.configFile }),
      ctx.vhost.doctor(),
    ]);

    const projects = await scanProjects({ scanDirs, linkedSites: rawSites, tld: activeTld });
    const projectsByPath = new Map(projects.map((p) => [p.path, p]));

    const sites = await Promise.all(rawSites.map(async (site) => {
      const iconDir = site.projectRoot ?? site.documentRoot;
      const scanned = iconDir ? projectsByPath.get(resolve(iconDir)) : null;
      const isUpstream = site.mode === 'proxy' || site.mode === 'service';
      const [git, live, serviceStatus, faviconUrl] = await Promise.all([
        scanned ? scanned.git : getGitInfo(iconDir),
        isUpstream ? probeUpstream(site.upstream) : null,
        site.mode === 'service' ? ctx.vhost.getSiteServiceStatus(site) : null,
        scanned ? scanned.faviconUrl : findProjectFavicon(iconDir).then((fav) => buildFaviconUrl(iconDir, fav)),
      ]);
      return {
        ...site,
        driverLabel: prettyDriver(site.driver),
        git,
        live,
        ...(serviceStatus ? { serviceStatus } : {}),
        faviconUrl,
      };
    }));

    const passing = checks.filter((c) => c.ok).length;
    sendJson(res, 200, {
      tld: activeTld,
      sites,
      projects,
      launchers,
      scanDirs,
      doctorSummary: { ok: passing === checks.length, passing, total: checks.length },
      setupCommand: SETUP_COMMAND,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/doctor') {
    const checks = await ctx.vhost.doctor();
    sendJson(res, 200, { ok: checks.every((check) => check.ok), checks, setupCommand: SETUP_COMMAND });
    return;
  }

  if (pathname.startsWith('/api/') && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    assertMutatingRequestAllowed(req, ctx.server, ctx.csrfToken, activeTld);

    if (method === 'POST' && pathname === '/api/sites') {
      const site = await ctx.vhost.link(parseSitePayload(await readJsonBody(req)));
      sendJson(res, 201, { site });
      return;
    }

    const sslMatch = pathname.match(/^\/api\/sites\/([^/]+)\/ssl$/);
    if (method === 'POST' && sslMatch) {
      const serverName = decodePathParam(sslMatch[1]);
      const body = await readJsonBody(req);
      if (typeof body.ssl !== 'boolean') {
        sendJson(res, 400, { error: 'Expected boolean "ssl" field' });
        return;
      }
      const site = body.ssl
        ? await ctx.vhost.secure({ siteName: serverName })
        : await ctx.vhost.unsecure({ siteName: serverName });
      sendJson(res, 200, { site });
      return;
    }

    const serviceMatch = pathname.match(/^\/api\/sites\/([^/]+)\/service$/);
    if (method === 'POST' && serviceMatch) {
      const serverName = decodePathParam(serviceMatch[1]);
      const body = await readJsonBody(req);
      if (!['start', 'stop', 'restart'].includes(body.action)) {
        sendJson(res, 400, { error: 'Expected "action" to be "start", "stop", or "restart"' });
        return;
      }
      sendJson(res, 200, await ctx.vhost.controlService(serverName, body.action));
      return;
    }

    const siteMatch = pathname.match(/^\/api\/sites\/([^/]+)$/);
    if (method === 'PUT' && siteMatch) {
      const site = await ctx.vhost.update(decodePathParam(siteMatch[1]), parseSitePayload(await readJsonBody(req)));
      sendJson(res, 200, { site });
      return;
    }

    if (method === 'DELETE' && siteMatch) {
      sendJson(res, 200, { site: await ctx.vhost.unlink({ siteName: decodePathParam(siteMatch[1]) }) });
      return;
    }

    if (method === 'POST' && pathname === '/api/prune') {
      sendJson(res, 200, { removed: await ctx.vhost.pruneStaleSites() });
      return;
    }

    if (method === 'POST' && pathname === '/api/restart') {
      await ctx.vhost.restart();
      sendJson(res, 200, { restarted: true });
      return;
    }

    if (method === 'PUT' && pathname === '/api/config') {
      const saved = await saveConfig(await readJsonBody(req), ctx.configFile);
      const { detected } = await describeLaunchers();
      sendJson(res, 200, {
        configFile: saved.configFile,
        tld: saved.tld,
        scanDirs: saved.scanDirs,
        launchers: saved.launchers,
        detectedLaunchers: detected,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/open') {
      const body = await readJsonBody(req);
      sendJson(res, 200, await ctx.launcher(body.action, body.path, {
        configFile: ctx.configFile,
        allowedRoot: ctx.allowedRoot,
      }));
      return;
    }
  }

  sendJson(res, 404, { error: 'Not found' });
}

function parseSitePayload(body) {
  const nonEmpty = (val) => (typeof val === 'string' && val.trim() ? val.trim() : undefined);
  return {
    siteName: nonEmpty(body.siteName),
    projectDir: nonEmpty(body.projectDir),
    target: nonEmpty(body.target),
    port: body.port !== undefined && body.port !== null && body.port !== '' ? String(body.port) : undefined,
    proxy: nonEmpty(body.proxy),
    staticMode: Boolean(body.staticMode),
    serviceMode: Boolean(body.serviceMode),
    root: nonEmpty(body.root),
    ssl: body.ssl === undefined ? true : Boolean(body.ssl),
    preserveHost: Boolean(body.preserveHost),
  };
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const error = new Error('Invalid URL-encoded site parameter');
    error.statusCode = 400;
    throw error;
  }
}

function getBoundPort(server) {
  const addr = server.address();
  return addr && typeof addr === 'object' ? addr.port : (server.dashboardPort ?? DEFAULT_PORT);
}

function allowedDashboardHosts(server, tld = 'test') {
  const port = getBoundPort(server);
  const hosts = new Set(['vhost.test', `vhost.${tld}`]);
  return { hosts, port };
}

function isAllowedHost(hostHeader, server, tld = 'test') {
  if (!hostHeader) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  const { hosts, port } = allowedDashboardHosts(server, tld);
  if (normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`) {
    return true;
  }
  for (const h of hosts) {
    if (normalized === h || normalized === `${h}:80` || normalized === `${h}:443`) {
      return true;
    }
  }
  return false;
}

function isAllowedOrigin(originHeader, server, tld = 'test') {
  if (!originHeader) {
    return true;
  }
  const normalized = originHeader.trim().toLowerCase();
  const { hosts, port } = allowedDashboardHosts(server, tld);
  if (normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`) {
    return true;
  }
  for (const h of hosts) {
    if (normalized === `https://${h}` || normalized === `http://${h}`) {
      return true;
    }
  }
  return false;
}

function assertMutatingRequestAllowed(req, server, csrfToken, tld = 'test') {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw httpError(403, 'Cross-site request blocked');
  }
  if (!isAllowedOrigin(req.headers.origin, server, tld)) {
    throw httpError(403, 'Disallowed Origin header');
  }

  const token = req.headers['x-vhost-token'];
  if (typeof token !== 'string' || !tokensEqual(token, csrfToken)) {
    throw httpError(403, 'Invalid or missing X-Vhost-Token');
  }

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const method = (req.method ?? '').toUpperCase();
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || Boolean(req.headers['transfer-encoding']);
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || hasBody) && !contentType.startsWith('application/json')) {
    throw httpError(415, 'Expected Content-Type: application/json');
  }
}

function tokensEqual(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw httpError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object');
    }
    return parsed;
  } catch {
    throw httpError(400, 'Invalid JSON body');
  }
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function classifyVhostError(error) {
  if (Number.isInteger(error?.statusCode)) {
    return error.statusCode;
  }
  const msg = String(error?.message ?? '');
  if (/No linked vhost found/i.test(msg)) {
    return 404;
  }
  if (/ENOENT|caddy|systemctl|launchctl|not found|failed/i.test(msg)) {
    return 409;
  }
  if (/Invalid|Cannot combine|must include|does not exist|not a directory/i.test(msg)) {
    return 400;
  }
  return 500;
}

function formatVhostError(error) {
  const msg = String(error?.message ?? 'Operation failed');
  if (/spawn caddy ENOENT|vhost-caddy\.service|dev\.vhost\.caddy/i.test(msg)) {
    return `${msg}. Run setup first: ${SETUP_COMMAND}`;
  }
  return msg;
}

function sendSandboxedAsset(res, method, bytes, contentType, cacheControl = 'max-age=300') {
  res.writeHead(200, {
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  res.end(method === 'HEAD' ? undefined : bytes);
}

function sendJson(res, status, data) {
  sendText(res, status, JSON.stringify(data), 'application/json; charset=utf-8', {
    'Cache-Control': 'no-store',
  });
}

function sendText(res, status, body, contentType, extraHeaders = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': contentType, ...extraHeaders });
  res.end(body);
}
