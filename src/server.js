import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG_FILE, getSetupScriptPath, loadConfig, saveConfig } from './config.js';
import { prettyDriver } from './drivers.js';
import { describeLaunchers, detectAvailableLaunchers, launchAction, validateLaunchDirectory } from './launchers.js';
import { getSetupCommand } from './platform.js';
import { buildFaviconUrl, findProjectFavicon, getGitInfo, probeUpstream, scanProjects } from './projects.js';
import { Vhost } from './vhost.js';

const DEFAULT_PORT = 2026;
const DEFAULT_HOST = '127.0.0.1';
const SETUP_COMMAND = getSetupCommand({ scriptPath: getSetupScriptPath() });
const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'web');

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const MAX_BODY_BYTES = 1024 * 64;

export function createDashboardServer(options = {}) {
  const vhost = options.vhost ?? new Vhost();
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  const fixedScanDirs = options.scanDirs;
  const configFile = options.configFile ?? process.env.VHOST_CONFIG_FILE ?? DEFAULT_CONFIG_FILE;
  const allowedRoot = options.allowedRoot ?? homedir();
  const launcher = options.launcher ?? launchAction;
  const getAvailableLaunchers = options.availableLaunchers ?? detectAvailableLaunchers;
  const csrfToken = options.csrfToken ?? crypto.randomBytes(32).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res, {
        server,
        vhost,
        fixedScanDirs,
        configFile,
        allowedRoot,
        launcher,
        getAvailableLaunchers,
        csrfToken,
      });
    } catch (error) {
      const status = error.statusCode ?? 500;
      sendJson(res, status, { error: error.message || 'Internal server error' });
    }
  });

  server.csrfToken = csrfToken;
  server.dashboardPort = port;
  server.dashboardHost = host;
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
  const pathname = url.pathname;

  // Static assets — handle HEAD alongside GET for probes and curl -I checks.
  const isGetOrHead = method === 'GET' || method === 'HEAD';
  if (isGetOrHead && pathname === '/') {
    const html = await readFile(join(WEB_DIR, 'index.html'), 'utf8');
    const rendered = html.replace('{{VHOST_TOKEN}}', ctx.csrfToken);
    sendText(res, 200, method === 'HEAD' ? '' : rendered, 'text/html; charset=utf-8', {
      'Cache-Control': 'no-store',
    });
    return;
  }

  if (isGetOrHead && pathname === '/app.css') {
    const css = await readFile(join(WEB_DIR, 'app.css'), 'utf8');
    sendText(res, 200, method === 'HEAD' ? '' : css, 'text/css; charset=utf-8', {
      'Cache-Control': 'no-cache',
    });
    return;
  }

  if (isGetOrHead && pathname === '/app.js') {
    const js = await readFile(join(WEB_DIR, 'app.js'), 'utf8');
    sendText(res, 200, method === 'HEAD' ? '' : js, 'text/javascript; charset=utf-8', {
      'Cache-Control': 'no-cache',
    });
    return;
  }

  if (isGetOrHead && pathname === '/favicon.svg') {
    const svg = await readFile(join(WEB_DIR, 'favicon.svg'));
    sendSandboxedAsset(res, method, svg, 'image/svg+xml; charset=utf-8');
    return;
  }

  if (isGetOrHead && pathname === '/icons.svg') {
    const svg = await readFile(join(WEB_DIR, 'icons.svg'), 'utf8');
    sendText(res, 200, method === 'HEAD' ? '' : svg, 'image/svg+xml; charset=utf-8', {
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      'Cache-Control': 'no-cache',
    });
    return;
  }

  if (isGetOrHead && pathname === '/api/favicon') {
    const targetPath = url.searchParams.get('path');
    const resolvedDir = await validateLaunchDirectory(targetPath, ctx.allowedRoot);
    const favicon = await findProjectFavicon(resolvedDir);
    if (!favicon) {
      sendJson(res, 404, { error: 'Favicon not found' });
      return;
    }
    const bytes = favicon.svgBody
      ? Buffer.from(favicon.svgBody, 'utf8')
      : await readFile(favicon.path);
    sendSandboxedAsset(res, method, bytes, favicon.contentType);
    return;
  }

  // API read routes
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
    const tld = activeTld;
    const [rawSites, launchers, checks] = await Promise.all([
      ctx.vhost.listSites(),
      ctx.getAvailableLaunchers({ configFile: ctx.configFile }),
      ctx.vhost.doctor(),
    ]);

    const [sites, projects] = await Promise.all([
      Promise.all(rawSites.map(async (site) => {
        const iconDir = site.projectRoot ?? site.documentRoot;
        const isUpstream = site.mode === 'proxy' || site.mode === 'service';
        const [git, live, serviceStatus, favicon] = await Promise.all([
          getGitInfo(iconDir),
          isUpstream ? probeUpstream(site.upstream) : Promise.resolve(null),
          site.mode === 'service' ? ctx.vhost.getSiteServiceStatus(site) : Promise.resolve(null),
          findProjectFavicon(iconDir),
        ]);
        return {
          ...site,
          driverLabel: prettyDriver(site.driver),
          git,
          live,
          ...(serviceStatus ? { serviceStatus } : {}),
          faviconUrl: buildFaviconUrl(iconDir, favicon),
        };
      })),
      scanProjects({ scanDirs, linkedSites: rawSites, tld }),
    ]);

    const passing = checks.filter((c) => c.ok).length;
    sendJson(res, 200, {
      tld,
      sites,
      projects,
      launchers,
      scanDirs,
      doctorSummary: {
        ok: passing === checks.length,
        passing,
        total: checks.length,
      },
      setupCommand: SETUP_COMMAND,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/doctor') {
    const checks = await ctx.vhost.doctor();
    sendJson(res, 200, {
      ok: checks.every((check) => check.ok),
      checks,
      setupCommand: SETUP_COMMAND,
    });
    return;
  }

  // Mutating API routes require CSRF, Origin, Sec-Fetch-Site, and JSON checks
  if (pathname.startsWith('/api/') && (method === 'POST' || method === 'PUT' || method === 'DELETE' || method === 'PATCH')) {
    assertMutatingRequestAllowed(req, ctx.server, ctx.csrfToken, activeTld);

    if (method === 'POST' && pathname === '/api/sites') {
      const body = await readJsonBody(req);
      try {
        const site = await ctx.vhost.link({
          siteName: typeof body.siteName === 'string' && body.siteName.trim() ? body.siteName.trim() : undefined,
          projectDir: typeof body.projectDir === 'string' && body.projectDir.trim() ? body.projectDir.trim() : undefined,
          target: typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined,
          port: body.port !== undefined && body.port !== null && body.port !== '' ? String(body.port) : undefined,
          proxy: typeof body.proxy === 'string' && body.proxy.trim() ? body.proxy.trim() : undefined,
          staticMode: Boolean(body.staticMode),
          serviceMode: Boolean(body.serviceMode || body.ssrMode),
          root: typeof body.root === 'string' && body.root.trim() ? body.root.trim() : undefined,
          ssl: body.ssl === undefined ? true : Boolean(body.ssl),
          preserveHost: Boolean(body.preserveHost),
        });
        sendJson(res, 201, { site });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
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
      try {
        const site = body.ssl
          ? await ctx.vhost.secure({ siteName: serverName })
          : await ctx.vhost.unsecure({ siteName: serverName });
        sendJson(res, 200, { site });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    const serviceMatch = pathname.match(/^\/api\/sites\/([^/]+)\/service$/);
    if (method === 'POST' && serviceMatch) {
      const serverName = decodePathParam(serviceMatch[1]);
      const body = await readJsonBody(req);
      if (body.action !== 'start' && body.action !== 'stop' && body.action !== 'restart') {
        sendJson(res, 400, { error: 'Expected "action" to be "start", "stop", or "restart"' });
        return;
      }
      try {
        const result = await ctx.vhost.controlService(serverName, body.action);
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    const siteMatch = pathname.match(/^\/api\/sites\/([^/]+)$/);
    if (method === 'PUT' && siteMatch) {
      const existingName = decodePathParam(siteMatch[1]);
      const body = await readJsonBody(req);
      try {
        const site = await ctx.vhost.update(existingName, {
          siteName: typeof body.siteName === 'string' && body.siteName.trim() ? body.siteName.trim() : undefined,
          projectDir: typeof body.projectDir === 'string' && body.projectDir.trim() ? body.projectDir.trim() : undefined,
          target: typeof body.target === 'string' && body.target.trim() ? body.target.trim() : undefined,
          port: body.port !== undefined && body.port !== null && body.port !== '' ? String(body.port) : undefined,
          proxy: typeof body.proxy === 'string' && body.proxy.trim() ? body.proxy.trim() : undefined,
          staticMode: Boolean(body.staticMode),
          serviceMode: Boolean(body.serviceMode || body.ssrMode),
          root: typeof body.root === 'string' && body.root.trim() ? body.root.trim() : undefined,
          ssl: body.ssl === undefined ? true : Boolean(body.ssl),
          preserveHost: Boolean(body.preserveHost),
        });
        sendJson(res, 200, { site });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    if (method === 'DELETE' && siteMatch) {
      const serverName = decodePathParam(siteMatch[1]);
      try {
        const site = await ctx.vhost.unlink({ siteName: serverName });
        sendJson(res, 200, { site });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/prune') {
      try {
        const removed = await ctx.vhost.pruneStaleSites();
        sendJson(res, 200, { removed });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/restart') {
      try {
        await ctx.vhost.restart();
        sendJson(res, 200, { restarted: true });
      } catch (error) {
        sendJson(res, classifyVhostError(error), { error: formatVhostError(error) });
      }
      return;
    }

    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const saved = await saveConfig(body, ctx.configFile);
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
      const result = await ctx.launcher(body.action, body.path, {
        configFile: ctx.configFile,
        allowedRoot: ctx.allowedRoot,
      });
      sendJson(res, 200, result);
      return;
    }
  }

  sendJson(res, 404, { error: 'Not found' });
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
  if (addr && typeof addr === 'object') {
    return addr.port;
  }
  return server.dashboardPort ?? DEFAULT_PORT;
}

function isAllowedHost(hostHeader, server, tld = 'test') {
  if (!hostHeader) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  const port = getBoundPort(server);
  const dashboardHost = `vhost.${tld}`;
  return (
    normalized === 'vhost.test' ||
    normalized === 'vhost.test:80' ||
    normalized === 'vhost.test:443' ||
    normalized === dashboardHost ||
    normalized === `${dashboardHost}:80` ||
    normalized === `${dashboardHost}:443` ||
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}`
  );
}

function isAllowedOrigin(originHeader, server, tld = 'test') {
  if (!originHeader) {
    return true;
  }
  const normalized = originHeader.trim().toLowerCase();
  const port = getBoundPort(server);
  const dashboardHost = `vhost.${tld}`;
  return (
    normalized === 'https://vhost.test' ||
    normalized === 'http://vhost.test' ||
    normalized === `https://${dashboardHost}` ||
    normalized === `http://${dashboardHost}` ||
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  );
}

function assertMutatingRequestAllowed(req, server, csrfToken, tld = 'test') {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    const error = new Error('Cross-site request blocked');
    error.statusCode = 403;
    throw error;
  }

  if (!isAllowedOrigin(req.headers.origin, server, tld)) {
    const error = new Error('Disallowed Origin header');
    error.statusCode = 403;
    throw error;
  }

  const token = req.headers['x-vhost-token'];
  if (typeof token !== 'string' || !tokensEqual(token, csrfToken)) {
    const error = new Error('Invalid or missing X-Vhost-Token');
    error.statusCode = 403;
    throw error;
  }

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const method = (req.method ?? '').toUpperCase();
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || Boolean(req.headers['transfer-encoding']);
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || hasBody) && !contentType.startsWith('application/json')) {
    const error = new Error('Expected Content-Type: application/json');
    error.statusCode = 415;
    throw error;
  }
}

function tokensEqual(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const error = new Error('Request body too large');
      error.statusCode = 413;
      throw error;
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
    const error = new Error('Invalid JSON body');
    error.statusCode = 400;
    throw error;
  }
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
  const body = JSON.stringify(data);
  sendText(res, status, body, 'application/json; charset=utf-8', {
    'Cache-Control': 'no-store',
  });
}

function sendText(res, status, body, contentType, extraHeaders = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    ...extraHeaders,
  });
  res.end(body);
}
