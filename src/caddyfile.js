import { DEFAULT_TLD, normalizeTld } from './config.js';
import { isSpaStaticDriver } from './drivers.js';

const ACTIVE_MARKER = 'vhost';

export function normalizeSiteName(siteName, tld = DEFAULT_TLD) {
  const cleanTld = normalizeTld(tld);
  const tldRegex = new RegExp(`\\.${RegExp.escape(cleanTld)}$`, 'i');
  const withoutTld = String(siteName).trim().replace(tldRegex, '');
  const labels = withoutTld
    .split('.')
    .map((label) => label
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, ''))
    .filter(Boolean);

  if (labels.length === 0) {
    throw new Error('Site name must include at least one letter or number');
  }

  return labels.join('.');
}

export function portFromUrl(urlString) {
  if (!urlString) {
    return null;
  }
  try {
    const parsed = new URL(urlString);
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function renderVhostBlock(site) {
  const isUpstreamMode = site.mode === 'proxy' || site.mode === 'service';
  const meta = {
    serverName: site.serverName,
    ...(site.projectRoot ? { projectRoot: site.projectRoot } : {}),
    driver: site.driver,
    mode: site.mode,
    ...(site.mode === 'static' ? { documentRoot: site.documentRoot } : { upstream: site.upstream }),
    ...(site.mode === 'service'
      ? {
        serviceEntry: site.serviceEntry,
        ...(site.serviceNodeArgs?.length ? { serviceNodeArgs: site.serviceNodeArgs } : {}),
        ...(site.serviceArgs?.length ? { serviceArgs: site.serviceArgs } : {}),
        serviceUnit: site.serviceUnit,
      }
      : {}),
    ssl: Boolean(site.ssl),
    ...(isUpstreamMode ? { preserveHost: Boolean(site.preserveHost) } : {}),
  };

  const directives = isUpstreamMode ? renderProxyDirectives(site) : renderStaticDirectives(site);
  const indented = directives.split('\n').map((line) => `    ${line}`).join('\n');
  const lines = [`# vhost:meta ${JSON.stringify(meta)}`];

  if (site.ssl) {
    lines.push(
      `https://${site.serverName} {`,
      '    tls internal',
      indented,
      '}',
      '',
      `http://${site.serverName} {`,
      '    redir https://{host}{uri} permanent',
      '}',
    );
  } else {
    lines.push(`http://${site.serverName} {`, indented, '}');
  }

  return lines.join('\n');
}

function renderStaticDirectives(site) {
  const tryFiles = isSpaStaticDriver(site.driver)
    ? 'try_files {path}.html {path} {path}/index.html /index.html'
    : 'try_files {path}.html {path} {path}/index.html';
  return [
    `root * "${escapeCaddyString(site.documentRoot)}"`,
    'encode zstd gzip',
    tryFiles,
    'file_server',
    'handle_errors {',
    '    @404 expression `{err.status_code} == 404`',
    '    handle @404 {',
    '        @has404 file /404.html',
    '        handle @has404 {',
    '            rewrite * /404.html',
    '            file_server',
    '        }',
    '    }',
    '}',
  ].join('\n');
}

function renderProxyDirectives(site) {
  const parsed = new URL(site.upstream);
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const subdirectives = [];

  if (parsed.hostname === 'localhost') {
    subdirectives.push(
      'lb_policy first',
      'lb_try_duration 1s',
      'lb_try_interval 50ms',
      'lb_retries 1',
      'fail_duration 5s',
    );
    if (!site.preserveHost) {
      subdirectives.push(`header_up Host localhost:${port}`);
    }
    if (parsed.protocol === 'https:') {
      subdirectives.push('transport http {\n        tls\n        tls_insecure_skip_verify\n    }');
    }
    return `reverse_proxy 127.0.0.1:${port} [::1]:${port} {\n${subdirectives.map((line) => `    ${line}`).join('\n')}\n}`;
  }

  if (!site.preserveHost) {
    subdirectives.push('header_up Host {upstream_hostport}');
  }
  return subdirectives.length === 0
    ? `reverse_proxy ${site.upstream}`
    : `reverse_proxy ${site.upstream} {\n${subdirectives.map((line) => `    ${line}`).join('\n')}\n}`;
}

function escapeCaddyString(value) {
  if (/[\r\n\0]/.test(String(value ?? ''))) {
    const error = new Error('Invalid Caddy path: must not contain newlines or null bytes');
    error.statusCode = 400;
    throw error;
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function upsertManagedBlock(content, id, block) {
  const managed = `# ${ACTIVE_MARKER}:start ${id}\n${block}\n# ${ACTIVE_MARKER}:end ${id}`;
  const pattern = managedBlockPattern(id);
  if (pattern.test(content)) {
    return content.replace(pattern, () => managed);
  }
  const prefix = content.trimEnd();
  return `${prefix}${prefix ? '\n\n' : ''}${managed}\n`;
}

export function removeManagedBlock(content, id) {
  return content.replace(managedBlockPattern(id), '');
}

function managedBlockPattern(id) {
  const escapedId = RegExp.escape(id);
  return new RegExp(`# ${ACTIVE_MARKER}:start ${escapedId}\\n[\\s\\S]*?\\n# ${ACTIVE_MARKER}:end ${escapedId}`);
}

export function parseManagedSites(content) {
  const pattern = new RegExp(`# ${ACTIVE_MARKER}:start ([^\\n]+)\\n([\\s\\S]*?)\\n# ${ACTIVE_MARKER}:end \\1`, 'g');
  const sites = [];

  for (const [, serverName, body] of content.matchAll(pattern)) {
    const metaMatch = body.match(/^# vhost:meta (.+)$/m);
    if (!metaMatch) {
      continue;
    }
    try {
      const meta = JSON.parse(metaMatch[1]);
      // Normalize legacy ssr metadata written before the service rename.
      const rawMode = meta.mode ?? (meta.upstream ? 'proxy' : 'static');
      const mode = rawMode === 'ssr' ? 'service' : rawMode;
      const rawDriver = meta.driver ?? 'unknown';
      const driver = rawDriver === 'ssr' ? 'service' : rawDriver.replace(/-ssr$/, '-service');
      const serviceEntry = meta.serviceEntry ?? meta.ssrEntry;
      const serviceNodeArgs = meta.serviceNodeArgs ?? meta.ssrNodeArgs;
      const serviceArgs = meta.serviceArgs ?? meta.ssrArgs;
      const serviceUnit = meta.serviceUnit ?? meta.ssrUnit;

      sites.push({
        serverName: meta.serverName ?? serverName,
        projectRoot: meta.projectRoot,
        driver,
        mode,
        ...(meta.documentRoot ? { documentRoot: meta.documentRoot } : {}),
        ...(meta.upstream ? { upstream: meta.upstream } : {}),
        ...(serviceEntry ? { serviceEntry } : {}),
        ...(Array.isArray(serviceNodeArgs) && serviceNodeArgs.length ? { serviceNodeArgs } : {}),
        ...(Array.isArray(serviceArgs) && serviceArgs.length ? { serviceArgs } : {}),
        ...(serviceUnit ? { serviceUnit } : {}),
        ssl: Boolean(meta.ssl),
        ...(mode === 'proxy' || mode === 'service' ? { preserveHost: Boolean(meta.preserveHost) } : {}),
      });
    } catch {
      continue;
    }
  }

  return sites.sort((a, b) => a.serverName.localeCompare(b.serverName));
}

export function cleanVhosts(content) {
  const cleaned = content
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();

  return cleaned ? `${cleaned}\n` : '';
}
