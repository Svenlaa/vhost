import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import dns from 'node:dns/promises';
import { DEFAULT_TLD, getSetupScriptPath, loadConfig, normalizeTld } from './config.js';
import { isSpaStaticDriver, resolveTarget } from './drivers.js';
import { SsrServiceManager, ssrUnitName } from './ssr.js';

const execFileAsync = promisify(execFile);

const DEFAULT_CONFIG_DIR = join(homedir(), '.config', 'vhost');
const DEFAULT_VHOSTS_FILE = join(DEFAULT_CONFIG_DIR, 'vhosts.caddy');
const DEFAULT_CADDYFILE = join(DEFAULT_CONFIG_DIR, 'Caddyfile');
const DEFAULT_RESTART_CMD = 'systemctl --user restart vhost-caddy.service';
const DEFAULT_CA_CERT_FILE = join(homedir(), '.local', 'share', 'caddy', 'pki', 'authorities', 'local', 'root.crt');
const SYSTEM_CA_ANCHORS = [
  '/etc/pki/ca-trust/source/anchors/vhost-caddy-local-ca.crt', // Fedora / RHEL
  '/usr/local/share/ca-certificates/vhost-caddy-local-ca.crt', // Debian / Ubuntu
  '/etc/ca-trust/source/anchors/vhost-caddy-local-ca.crt', // Arch
  '/etc/pki/trust/anchors/vhost-caddy-local-ca.crt', // openSUSE
];
const DEFAULT_NSSDB_DIR = join(homedir(), '.pki', 'nssdb');
const DEFAULT_ADMIN_URL = 'http://localhost:2019/config/';
const DEFAULT_SETUP_SCRIPT = getSetupScriptPath();
const ACTIVE_MARKER = 'vhost';

export class Vhost {
  constructor(options = {}) {
    // WHY: inject vhostsFile, caddyfile, runner, quietRunner, ssrManager, systemdUserDir, and configFile
    // in tests so suites never touch ~/.config/vhost/ or real systemctl --user units.
    this.cwd = options.cwd ?? process.cwd();
    this.configFile = options.configFile;
    this.tld = normalizeTld(options.tld ?? process.env.VHOST_TLD ?? loadConfig(options.configFile).tld ?? DEFAULT_TLD);
    this.vhostsFile = options.vhostsFile ?? process.env.VHOST_VHOSTS_FILE ?? DEFAULT_VHOSTS_FILE;
    this.caddyfile = options.caddyfile ?? process.env.VHOST_CADDYFILE ?? DEFAULT_CADDYFILE;
    this.reloadCommand = options.reloadCommand ?? process.env.VHOST_RELOAD_CMD;
    this.restartCommand = options.restartCommand ?? process.env.VHOST_RESTART_CMD ?? DEFAULT_RESTART_CMD;
    this.runner = options.runner ?? runCommand;
    this.quietRunner = options.quietRunner ?? runCommandQuiet;
    this.caCertFile = options.caCertFile ?? DEFAULT_CA_CERT_FILE;
    this.systemCaAnchor = options.systemCaAnchor;
    this.nssdbDir = options.nssdbDir ?? DEFAULT_NSSDB_DIR;
    this.adminUrl = options.adminUrl ?? DEFAULT_ADMIN_URL;
    this.ssrManager = options.ssrManager ?? new SsrServiceManager({
      runner: this.runner,
      quietRunner: this.quietRunner,
      systemdUserDir: options.systemdUserDir,
      nodeBin: options.nodeBin,
      portAllocator: options.portAllocator,
    });
  }

  async buildSite({
    siteName,
    projectDir = this.cwd,
    target,
    port,
    proxy,
    staticMode = false,
    ssrMode = false,
    root,
    ssl = true,
    preserveHost = false,
    existingSite = null,
    existingSites = [],
  } = {}) {
    const cleanName = normalizeSiteName(siteName ?? basename(this.cwd), this.tld);
    const serverName = `${cleanName}.${this.tld}`;
    const resolvedProjectDir = resolve(this.cwd, projectDir);
    const hasExplicitProxy = proxy !== undefined || port !== undefined || target !== undefined;

    if (!hasExplicitProxy) {
      await assertDirectory(resolvedProjectDir);
    }

    const resolved = await resolveTarget(resolvedProjectDir, {
      proxy,
      port,
      target,
      staticMode,
      ssrMode,
      root,
    });

    if (resolved.mode === 'static') {
      await assertDirectory(resolved.documentRoot);
    }

    if (resolved.mode === 'ssr') {
      const reusedPort = existingSite?.mode === 'ssr' ? portFromUrl(existingSite.upstream) : null;
      const usedPorts = new Set(
        existingSites
          .filter((candidate) => candidate.mode === 'ssr' && candidate.serverName !== existingSite?.serverName)
          .map((candidate) => portFromUrl(candidate.upstream))
          .filter((value) => Number.isInteger(value)),
      );
      const ssrPort = reusedPort && !usedPorts.has(reusedPort)
        ? reusedPort
        : await this.ssrManager.allocatePort(usedPorts);
      return {
        siteName: cleanName,
        serverName,
        projectRoot: resolvedProjectDir,
        driver: resolved.driver,
        mode: 'ssr',
        ssrEntry: resolved.ssrEntry,
        ...(resolved.ssrArgs?.length ? { ssrArgs: resolved.ssrArgs } : {}),
        ssrUnit: ssrUnitName(serverName),
        upstream: `http://127.0.0.1:${ssrPort}`,
        ssl: Boolean(ssl),
        preserveHost: true,
      };
    }

    return {
      siteName: cleanName,
      serverName,
      projectRoot: resolved.driver === 'proxy' && !await isDirectory(resolvedProjectDir)
        ? undefined
        : resolvedProjectDir,
      driver: resolved.driver,
      mode: resolved.mode,
      ...(resolved.mode === 'static' ? { documentRoot: resolved.documentRoot } : { upstream: resolved.upstream }),
      ssl: Boolean(ssl),
      ...(resolved.mode === 'proxy' ? { preserveHost: Boolean(preserveHost) } : {}),
    };
  }

  async link(options = {}) {
    const { reload = true } = options;
    const previous = await this.readVhosts();
    const existingSites = parseManagedSites(previous);
    const targetName = `${normalizeSiteName(options.siteName ?? basename(this.cwd), this.tld)}.${this.tld}`;
    const existingSite = existingSites.find((candidate) => candidate.serverName === targetName) ?? null;

    const site = await this.buildSite({
      ...options,
      existingSite,
      existingSites,
    });

    const next = upsertManagedBlock(previous, site.serverName, renderVhostBlock(site));
    await this.writeAndApply(previous, next, { reload });

    if (reload) {
      try {
        if (existingSite?.mode === 'ssr' && existingSite.ssrUnit && (site.mode !== 'ssr' || site.ssrUnit !== existingSite.ssrUnit)) {
          await this.ssrManager.remove(existingSite.ssrUnit);
        }
        if (site.mode === 'ssr') {
          await this.syncSsrService(site);
        }
      } catch (error) {
        await this.rollbackVhosts(previous);
        throw error;
      }
    }

    return site;
  }

  async update(existingSiteName, options = {}) {
    const { reload = true } = options;
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const existing = findSite(sites, {
      siteName: existingSiteName,
      projectDir: resolve(this.cwd, options.projectDir ?? this.cwd),
      cwd: this.cwd,
      tld: this.tld,
    });

    if (!existing) {
      const error = new Error(`No linked vhost found for ${normalizeSiteName(existingSiteName, this.tld)}.${this.tld}`);
      error.statusCode = 404;
      throw error;
    }

    const updated = await this.buildSite({
      ...options,
      siteName: options.siteName ?? existing.serverName,
      projectDir: options.projectDir ?? existing.projectRoot ?? existing.documentRoot ?? this.cwd,
      existingSite: existing,
      existingSites: sites,
    });

    let next;
    if (updated.serverName !== existing.serverName) {
      if (sites.some((candidate) => candidate.serverName === updated.serverName)) {
        const error = new Error(`Site ${updated.serverName} is already linked`);
        error.statusCode = 409;
        throw error;
      }
      const withoutOld = cleanVhosts(removeManagedBlock(previous, existing.serverName));
      next = upsertManagedBlock(withoutOld, updated.serverName, renderVhostBlock(updated));
    } else {
      next = upsertManagedBlock(previous, updated.serverName, renderVhostBlock(updated));
    }

    await this.writeAndApply(previous, next, { reload });

    if (reload) {
      try {
        // Remove old unit BEFORE starting the renamed unit so the reused port is released first.
        if (existing.mode === 'ssr' && existing.ssrUnit && (updated.mode !== 'ssr' || existing.ssrUnit !== updated.ssrUnit)) {
          await this.ssrManager.remove(existing.ssrUnit);
        }
        if (updated.mode === 'ssr') {
          await this.syncSsrService(updated);
        }
      } catch (error) {
        await this.rollbackVhosts(previous);
        throw error;
      }
    }

    return updated;
  }

  async unlink({ siteName, projectDir = this.cwd, reload = true } = {}) {
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const site = findSite(sites, {
      siteName,
      projectDir: resolve(this.cwd, projectDir),
      cwd: this.cwd,
      tld: this.tld,
    });

    if (!site) {
      const target = siteName ? `${normalizeSiteName(siteName, this.tld)}.${this.tld}` : resolve(this.cwd, projectDir);
      throw new Error(`No linked vhost found for ${target}`);
    }

    const next = cleanVhosts(removeManagedBlock(previous, site.serverName));
    await this.writeAndApply(previous, next, { reload });

    if (reload && site.mode === 'ssr' && site.ssrUnit) {
      await this.ssrManager.remove(site.ssrUnit);
    }

    return site;
  }

  async controlSsrService(siteName, action) {
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      const error = new Error(`Unsupported service action: ${action}`);
      error.statusCode = 400;
      throw error;
    }

    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const site = findSite(sites, {
      siteName,
      projectDir: this.cwd,
      cwd: this.cwd,
      tld: this.tld,
    });

    if (!site) {
      const target = siteName ? `${normalizeSiteName(siteName, this.tld)}.${this.tld}` : this.cwd;
      const error = new Error(`No linked vhost found for ${target}`);
      error.statusCode = 404;
      throw error;
    }

    if (site.mode !== 'ssr' || !site.ssrUnit) {
      const error = new Error(`${site.serverName} is not a managed SSR site`);
      error.statusCode = 400;
      throw error;
    }

    await this.ssrManager[action](site.ssrUnit);
    const serviceStatus = await this.ssrManager.status(site.ssrUnit);
    return {
      site: {
        ...site,
        url: `${site.ssl ? 'https' : 'http'}://${site.serverName}`,
        target: site.upstream,
      },
      serviceStatus,
    };
  }

  async getSiteServiceStatus(site) {
    if (site?.mode !== 'ssr' || !site.ssrUnit) {
      return null;
    }
    return this.ssrManager.status(site.ssrUnit);
  }

  async siteLogs(siteName, { lines = 50, follow = false } = {}) {
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const site = findSite(sites, {
      siteName,
      projectDir: this.cwd,
      cwd: this.cwd,
      tld: this.tld,
    });

    if (!site) {
      const target = siteName ? `${normalizeSiteName(siteName, this.tld)}.${this.tld}` : this.cwd;
      const error = new Error(`No linked vhost found for ${target}`);
      error.statusCode = 404;
      throw error;
    }

    if (site.mode !== 'ssr' || !site.ssrUnit) {
      const error = new Error(`${site.serverName} is not a managed SSR site`);
      error.statusCode = 400;
      throw error;
    }

    await this.ssrManager.logs(site.ssrUnit, { lines, follow });
  }

  async secure({ siteName, projectDir = this.cwd, reload = true } = {}) {
    return this.setSsl({ siteName, projectDir, ssl: true, reload });
  }

  async unsecure({ siteName, projectDir = this.cwd, reload = true } = {}) {
    return this.setSsl({ siteName, projectDir, ssl: false, reload });
  }

  async setSsl({ siteName, projectDir = this.cwd, ssl, reload = true }) {
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const resolvedProjectDir = resolve(this.cwd, projectDir);
    const existing = findSite(sites, { siteName, projectDir: resolvedProjectDir, cwd: this.cwd, tld: this.tld });

    if (!existing) {
      const target = siteName ? `${normalizeSiteName(siteName, this.tld)}.${this.tld}` : resolvedProjectDir;
      throw new Error(`No linked vhost found for ${target}`);
    }

    const updated = { ...existing, ssl: Boolean(ssl) };
    const next = upsertManagedBlock(previous, updated.serverName, renderVhostBlock(updated));
    await this.writeAndApply(previous, next, { reload });

    if (reload && updated.mode === 'ssr' && updated.ssrUnit) {
      await this.syncSsrService(updated);
    }

    return updated;
  }

  async syncSsrService(site) {
    return this.ssrManager.installAndStart({
      serverName: site.serverName,
      projectRoot: site.projectRoot,
      ssrEntry: site.ssrEntry,
      ssrArgs: site.ssrArgs,
      port: portFromUrl(site.upstream),
      ssl: site.ssl,
      unitName: site.ssrUnit,
    });
  }

  async rollbackVhosts(previous) {
    try {
      await this.writeVhosts(previous);
      await this.reload();
    } catch {
      // Best-effort rollback when SSR start fails.
    }
  }

  async listSites(directory) {
    const content = await this.readVhosts();
    const sites = parseManagedSites(content).filter((site) => {
      if (!directory) {
        return true;
      }
      return (
        (site.projectRoot && isPathAtOrBelow(site.projectRoot, directory)) ||
        (site.documentRoot && isPathAtOrBelow(site.documentRoot, directory))
      );
    });

    return sites.map((site) => ({
      ...site,
      url: `${site.ssl ? 'https' : 'http'}://${site.serverName}`,
      target: site.mode === 'static' ? site.documentRoot : site.upstream,
    }));
  }

  async pruneStaleSites({ reload = true } = {}) {
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const staleSites = [];
    let next = previous;

    for (const site of sites) {
      const pathsToCheck = [];
      if (site.mode === 'static' && site.documentRoot) {
        pathsToCheck.push(site.documentRoot);
      } else if (site.projectRoot) {
        pathsToCheck.push(site.projectRoot);
      }

      if (pathsToCheck.length === 0) {
        continue;
      }

      let missing = false;
      // WHY: for SSR sites, check projectRoot (not ssrEntry) so wiping .output during a rebuild never prunes the site.
      for (const path of pathsToCheck) {
        if (!await exists(path)) {
          missing = true;
          break;
        }
      }

      if (missing) {
        staleSites.push(site);
        next = removeManagedBlock(next, site.serverName);
      }
    }

    if (staleSites.length === 0) {
      return [];
    }

    await this.writeAndApply(previous, cleanVhosts(next), { reload });

    if (reload) {
      for (const site of staleSites) {
        if (site.mode === 'ssr' && site.ssrUnit) {
          await this.ssrManager.remove(site.ssrUnit);
        }
      }
    }

    return staleSites;
  }

  async writeAndApply(previous, next, { reload = true } = {}) {
    const hadFile = await exists(this.vhostsFile);
    await this.writeVhosts(next);

    if (!reload) {
      return;
    }

    try {
      await this.reload();
    } catch (error) {
      // Roll back to previous config if validation or reload fails.
      if (hadFile) {
        await this.writeVhosts(previous);
      } else {
        await this.writeVhosts('');
      }
      throw error;
    }
  }

  async reload() {
    if (this.reloadCommand) {
      await this.runner(...splitCommand(this.reloadCommand));
      return;
    }

    if (await exists(this.caddyfile)) {
      await this.runner('caddy', ['validate', '--config', this.caddyfile]);
      try {
        await this.runner('caddy', ['reload', '--config', this.caddyfile, '--force']);
        return;
      } catch {
        // Admin API may not be reachable if the service is stopped.
      }
    }

    await this.runner('systemctl', ['--user', 'reload-or-restart', 'vhost-caddy.service']);
  }

  async restart() {
    await this.runner(...splitCommand(this.restartCommand));
  }

  async doctor() {
    const checks = [];
    const fixHint = `pkexec ${DEFAULT_SETUP_SCRIPT}`;

    // 1. Caddy binary
    checks.push(await runCheck('caddy', async () => {
      const { stdout } = await this.quietRunner('caddy', ['version']);
      return stdout.trim().split('\n')[0] || 'installed';
    }, fixHint));

    // 2. Unprivileged ports sysctl
    checks.push(await runCheck('unprivileged-ports', async () => {
      const raw = (await readFile('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8')).trim();
      const start = Number(raw);
      if (!Number.isFinite(start) || start > 80) {
        throw new Error(`ip_unprivileged_port_start is ${raw} (need <= 80)`);
      }
      return `ip_unprivileged_port_start=${start}`;
    }, fixHint));

    // 3. dnsmasq-test-tld service
    checks.push(await runCheck('dnsmasq-service', async () => {
      const { stdout } = await this.quietRunner('systemctl', ['is-active', 'dnsmasq-test-tld.service']);
      const status = stdout.trim();
      if (status !== 'active') {
        throw new Error(`status: ${status || 'inactive'}`);
      }
      return 'active';
    }, fixHint));

    // 4. *.tld DNS resolution
    checks.push(await runCheck('dns-resolution', async () => {
      const testHost = `vhost-check.${this.tld}`;
      const results = await dns.lookup(testHost, { all: true });
      const addrs = results.map((entry) => entry.address);
      const valid = addrs.some((addr) => addr === '127.0.0.1' || addr === '::1');
      if (!valid) {
        throw new Error(`resolved to ${addrs.join(', ') || 'nothing'} (expected 127.0.0.1 / ::1)`);
      }
      return `${testHost} -> ${addrs.join(', ')}`;
    }, fixHint));

    // 5. vhost-caddy user service
    checks.push(await runCheck('caddy-service', async () => {
      const { stdout } = await this.quietRunner('systemctl', ['--user', 'is-active', 'vhost-caddy.service']);
      const status = stdout.trim();
      if (status !== 'active') {
        throw new Error(`status: ${status || 'inactive'}`);
      }
      return 'active';
    }, fixHint));

    // 6. Caddy admin API (use node:http so no Sec-Fetch-Mode: cors header is sent)
    checks.push(await runCheck('caddy-admin', async () => {
      const status = await httpGetStatus(this.adminUrl, 2000);
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status} from ${this.adminUrl}`);
      }
      return `reachable (${this.adminUrl})`;
    }, fixHint));

    // 7. Caddy local CA certificate file
    checks.push(await runCheck('caddy-ca-file', async () => {
      if (!await exists(this.caCertFile)) {
        throw new Error(`missing ${this.caCertFile}`);
      }
      return this.caCertFile;
    }, fixHint));

    // 8. System CA trust anchor (supports Fedora, Debian/Ubuntu, Arch, openSUSE)
    checks.push(await runCheck('system-ca-trust', async () => {
      const candidates = this.systemCaAnchor ? [this.systemCaAnchor] : SYSTEM_CA_ANCHORS;
      for (const anchor of candidates) {
        if (await exists(anchor)) {
          return anchor;
        }
      }
      throw new Error(`missing vhost-caddy-local-ca.crt in system trust anchors (${candidates.join(', ')})`);
    }, fixHint));

    // 9. Browser NSS DB trust
    checks.push(await runCheck('nss-ca-trust', async () => {
      const { stdout } = await this.quietRunner('certutil', ['-L', '-d', `sql:${this.nssdbDir}`]);
      if (!/Vhost Caddy Local Authority|Caddy Local Authority/i.test(stdout)) {
        throw new Error(`Caddy local CA not found in ${this.nssdbDir}`);
      }
      return `trusted in ${this.nssdbDir}`;
    }, fixHint));

    // 10. vhost-dashboard user service
    checks.push(await runCheck('dashboard-service', async () => {
      const { stdout } = await this.quietRunner('systemctl', ['--user', 'is-active', 'vhost-dashboard.service']);
      const status = stdout.trim();
      if (status !== 'active') {
        throw new Error(`status: ${status || 'inactive'}`);
      }
      return 'active (http://127.0.0.1:2026)';
    }, 'systemctl --user enable --now vhost-dashboard.service'));

    return checks;
  }

  async readVhosts() {
    try {
      return await readFile(this.vhostsFile, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return '';
      }
      throw error;
    }
  }

  async writeVhosts(content) {
    await mkdir(dirname(this.vhostsFile), { recursive: true });
    await writeFile(this.vhostsFile, content, 'utf8');
  }
}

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

export function renderVhostBlock(site) {
  const isUpstreamMode = site.mode === 'proxy' || site.mode === 'ssr';
  const meta = {
    serverName: site.serverName,
    ...(site.projectRoot ? { projectRoot: site.projectRoot } : {}),
    driver: site.driver,
    mode: site.mode,
    ...(site.mode === 'static'
      ? { documentRoot: site.documentRoot }
      : { upstream: site.upstream }),
    ...(site.mode === 'ssr'
      ? {
        ssrEntry: site.ssrEntry,
        ...(site.ssrArgs?.length ? { ssrArgs: site.ssrArgs } : {}),
        ssrUnit: site.ssrUnit,
      }
      : {}),
    ssl: Boolean(site.ssl),
    ...(isUpstreamMode ? { preserveHost: Boolean(site.preserveHost) } : {}),
  };

  const directives = isUpstreamMode
    ? renderProxyDirectives(site)
    : renderStaticDirectives(site);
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
    lines.push(
      `http://${site.serverName} {`,
      indented,
      '}',
    );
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
  const isLocalhost = parsed.hostname === 'localhost';
  const subdirectives = [];

  if (isLocalhost) {
    // WHY: dev servers may bind either 127.0.0.1 or [::1], and Vite/Nuxt reject unknown Host headers with 403
    // unless rewritten to localhost:<port>. SSR sites set preserveHost: true so useRequestURL()/ORIGIN use *.tld.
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
    const body = subdirectives.map((line) => `    ${line}`).join('\n');
    return `reverse_proxy 127.0.0.1:${port} [::1]:${port} {\n${body}\n}`;
  }

  if (!site.preserveHost) {
    subdirectives.push('header_up Host {upstream_hostport}');
  }

  if (subdirectives.length === 0) {
    return `reverse_proxy ${site.upstream}`;
  }

  const body = subdirectives.map((line) => `    ${line}`).join('\n');
  return `reverse_proxy ${site.upstream} {\n${body}\n}`;
}

function escapeCaddyString(value) {
  if (/[\r\n\0]/.test(String(value ?? ''))) {
    const error = new Error('Invalid Caddy path: must not contain newlines or null bytes');
    error.statusCode = 400;
    throw error;
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function upsertManagedBlock(content, id, block) {
  const start = `# ${ACTIVE_MARKER}:start ${id}`;
  const end = `# ${ACTIVE_MARKER}:end ${id}`;
  const managed = `${start}\n${block}\n${end}`;
  const pattern = managedBlockPattern(id);

  if (pattern.test(content)) {
    // Use function replacement so `$` sequences (e.g. `$&`, `$$`) in paths are never expanded.
    return content.replace(pattern, () => managed);
  }

  const prefix = content.trimEnd();
  return `${prefix}${prefix ? '\n\n' : ''}${managed}\n`;
}

function removeManagedBlock(content, id) {
  return content.replace(managedBlockPattern(id), '');
}

function managedBlockPattern(id) {
  const escapedId = RegExp.escape(id);
  return new RegExp(`# ${ACTIVE_MARKER}:start ${escapedId}\\n[\\s\\S]*?\\n# ${ACTIVE_MARKER}:end ${escapedId}`);
}

export function parseManagedSites(content) {
  const pattern = new RegExp(`# ${ACTIVE_MARKER}:start ([^\\n]+)\\n([\\s\\S]*?)\\n# ${ACTIVE_MARKER}:end \\1`, 'g');
  const sites = [];

  for (const match of content.matchAll(pattern)) {
    const [, serverName, body] = match;
    const metaMatch = body.match(/^# vhost:meta (.+)$/m);
    if (metaMatch) {
      try {
        const meta = JSON.parse(metaMatch[1]);
        const mode = meta.mode ?? (meta.upstream ? 'proxy' : 'static');
        sites.push({
          serverName: meta.serverName ?? serverName,
          projectRoot: meta.projectRoot,
          driver: meta.driver ?? 'unknown',
          mode,
          ...(meta.documentRoot ? { documentRoot: meta.documentRoot } : {}),
          ...(meta.upstream ? { upstream: meta.upstream } : {}),
          ...(meta.ssrEntry ? { ssrEntry: meta.ssrEntry } : {}),
          ...(Array.isArray(meta.ssrArgs) && meta.ssrArgs.length ? { ssrArgs: meta.ssrArgs } : {}),
          ...(meta.ssrUnit ? { ssrUnit: meta.ssrUnit } : {}),
          ssl: Boolean(meta.ssl),
          ...(mode === 'proxy' || mode === 'ssr' ? { preserveHost: Boolean(meta.preserveHost) } : {}),
        });
        continue;
      } catch {
        // Fall through to best-effort parsing below.
      }
    }

    const ssl = /^https:\/\//m.test(body);
    const rootMatch = body.match(/root\s+\*\s+"([^"]+)"/);
    const proxyMatch = body.match(/reverse_proxy\s+(\S+)/);
    const rawUpstream = proxyMatch ? proxyMatch[1] : null;
    const upstream = rawUpstream && !/^https?:\/\//i.test(rawUpstream)
      ? `http://${rawUpstream}`
      : rawUpstream;
    sites.push({
      serverName,
      driver: 'unknown',
      mode: upstream ? 'proxy' : 'static',
      ...(rootMatch ? { documentRoot: rootMatch[1] } : {}),
      ...(upstream ? { upstream } : {}),
      ssl,
    });
  }

  return sites.sort((a, b) => a.serverName.localeCompare(b.serverName));
}

function findSite(sites, { siteName, projectDir, cwd, tld = DEFAULT_TLD }) {
  if (siteName) {
    const serverName = `${normalizeSiteName(siteName, tld)}.${tld}`;
    return sites.find((candidate) => candidate.serverName === serverName);
  }

  const normalizedCwdName = `${normalizeSiteName(basename(cwd), tld)}.${tld}`;
  return (
    sites.find((candidate) => candidate.projectRoot && resolve(candidate.projectRoot) === projectDir) ??
    sites.find((candidate) => candidate.documentRoot && resolve(candidate.documentRoot) === projectDir) ??
    sites.find((candidate) => candidate.serverName === normalizedCwdName)
  );
}

function cleanVhosts(content) {
  const cleaned = content
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();

  return cleaned ? `${cleaned}\n` : '';
}

function splitCommand(command) {
  const parts = command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const [bin, ...args] = parts.map((part) => part.replace(/^"|"$/g, ''));
  return [bin, args];
}

function basename(path) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? 'site';
}

function isPathAtOrBelow(path, directory) {
  const rel = relative(resolve(directory), resolve(path));
  return rel === '' || (rel.split(sep)[0] !== '..' && !rel.startsWith('..'));
}

async function assertDirectory(path) {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Directory does not exist: ${path}`);
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new Error(`Path is not a directory: ${path}`);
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

function httpGetStatus(urlString, timeoutMs = 2000) {
  // WHY: use node:http instead of fetch() — Node's fetch sends Sec-Fetch-Mode: cors,
  // which Caddy's admin API (localhost:2019) rejects with HTTP 403 when Origin is empty.
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(urlString);
    const req = http.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          Origin: `${parsed.protocol}//${parsed.host}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolvePromise(res.statusCode ?? 0);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timeout connecting to ${urlString}`)));
    req.on('error', rejectPromise);
  });
}

async function runCheck(name, fn, fix) {
  try {
    const detail = await fn();
    return { name, ok: true, detail };
  } catch (error) {
    return { name, ok: false, detail: error.message, fix };
  }
}

async function runCommand(command, args = []) {
  await execFileAsync(command, args, { stdio: 'inherit' });
}

async function runCommandQuiet(command, args = []) {
  return execFileAsync(command, args, { encoding: 'utf8' });
}

function portFromUrl(urlString) {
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

export const internals = {
  normalizeSiteName,
  upsertManagedBlock,
  removeManagedBlock,
  renderVhostBlock,
  parseManagedSites,
  isPathAtOrBelow,
};
