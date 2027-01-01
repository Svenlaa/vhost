import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  cleanVhosts,
  normalizeSiteName,
  parseManagedSites,
  portFromUrl,
  removeManagedBlock,
  renderVhostBlock,
  upsertManagedBlock,
} from './caddyfile.js';
import { DEFAULT_TLD, loadConfig, normalizeTld } from './config.js';
import { runDoctorChecks } from './doctor.js';
import { resolveTarget } from './drivers.js';
import { exists, isDirectory, isInsideDirectory } from './fs-utils.js';
import {
  LAUNCHD_LABELS,
  getDefaultCaCertFile,
  getDefaultRestartCommand,
  getLaunchdDomain,
  isMacOS,
} from './platform.js';
import { ManagedServiceManager, serviceUnitName } from './service.js';

const execFileAsync = promisify(execFile);

const DEFAULT_CONFIG_DIR = join(homedir(), '.config', 'vhost');
const DEFAULT_VHOSTS_FILE = join(DEFAULT_CONFIG_DIR, 'vhosts.caddy');
const DEFAULT_CADDYFILE = join(DEFAULT_CONFIG_DIR, 'Caddyfile');
const DEFAULT_NSSDB_DIR = join(homedir(), '.pki', 'nssdb');
const DEFAULT_ADMIN_URL = 'http://localhost:2019/config/';

export class Vhost {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.uid = options.uid;
    this.cwd = options.cwd ?? process.cwd();
    this.configFile = options.configFile;
    this.tld = normalizeTld(options.tld ?? process.env.VHOST_TLD ?? loadConfig(options.configFile).tld ?? DEFAULT_TLD);
    this.vhostsFile = options.vhostsFile ?? process.env.VHOST_VHOSTS_FILE ?? DEFAULT_VHOSTS_FILE;
    this.caddyfile = options.caddyfile ?? process.env.VHOST_CADDYFILE ?? DEFAULT_CADDYFILE;
    this.reloadCommand = options.reloadCommand ?? process.env.VHOST_RELOAD_CMD;
    this.restartCommand = options.restartCommand
      ?? process.env.VHOST_RESTART_CMD
      ?? getDefaultRestartCommand({ platform: this.platform, uid: this.uid });
    this.runner = options.runner ?? ((cmd, args = []) => execFileAsync(cmd, args, { stdio: 'inherit' }));
    this.quietRunner = options.quietRunner ?? ((cmd, args = []) => execFileAsync(cmd, args, { encoding: 'utf8' }));
    this.caCertFile = options.caCertFile ?? getDefaultCaCertFile({ platform: this.platform });
    this.systemCaAnchor = options.systemCaAnchor;
    this.nssdbDir = options.nssdbDir ?? DEFAULT_NSSDB_DIR;
    this.resolverDir = options.resolverDir;
    this.adminUrl = options.adminUrl ?? DEFAULT_ADMIN_URL;
    this.serviceManager = options.serviceManager ?? options.ssrManager ?? new ManagedServiceManager({
      platform: this.platform,
      uid: this.uid,
      runner: this.runner,
      quietRunner: this.quietRunner,
      systemdUserDir: options.systemdUserDir,
      launchAgentsDir: options.launchAgentsDir,
      logsDir: options.logsDir,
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
    serviceMode = false,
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
      serviceMode: Boolean(serviceMode || ssrMode),
      root,
    });

    if (resolved.mode === 'static') {
      await assertDirectory(resolved.documentRoot);
    }

    if (resolved.mode === 'service') {
      const reusedPort = existingSite?.mode === 'service' ? portFromUrl(existingSite.upstream) : null;
      const usedPorts = new Set(
        existingSites
          .filter((candidate) => candidate.mode === 'service' && candidate.serverName !== existingSite?.serverName)
          .map((candidate) => portFromUrl(candidate.upstream))
          .filter((value) => Number.isInteger(value)),
      );
      const servicePort = reusedPort && !usedPorts.has(reusedPort)
        ? reusedPort
        : await this.serviceManager.allocatePort(usedPorts);
      return {
        siteName: cleanName,
        serverName,
        projectRoot: resolvedProjectDir,
        driver: resolved.driver,
        mode: 'service',
        serviceEntry: resolved.serviceEntry,
        ...(resolved.serviceNodeArgs?.length ? { serviceNodeArgs: resolved.serviceNodeArgs } : {}),
        ...(resolved.serviceArgs?.length ? { serviceArgs: resolved.serviceArgs } : {}),
        serviceUnit: serviceUnitName(serverName, this.platform),
        upstream: `http://127.0.0.1:${servicePort}`,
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

    const site = await this.buildSite({ ...options, existingSite, existingSites });
    const next = upsertManagedBlock(previous, site.serverName, renderVhostBlock(site));
    await this.applySiteChange({ previous, next, existingSite, nextSite: site, reload });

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
      next = upsertManagedBlock(
        cleanVhosts(removeManagedBlock(previous, existing.serverName)),
        updated.serverName,
        renderVhostBlock(updated),
      );
    } else {
      next = upsertManagedBlock(previous, updated.serverName, renderVhostBlock(updated));
    }

    await this.applySiteChange({ previous, next, existingSite: existing, nextSite: updated, reload });
    return updated;
  }

  async applySiteChange({ previous, next, existingSite, nextSite, reload }) {
    await this.writeAndApply(previous, next, { reload });
    if (!reload) {
      return;
    }

    const oldUnit = existingSite?.mode === 'service' ? existingSite.serviceUnit : null;
    const newUnit = nextSite?.mode === 'service' ? nextSite.serviceUnit : null;

    try {
      if (oldUnit && oldUnit !== newUnit) {
        await this.serviceManager.remove(oldUnit);
      }
      if (newUnit) {
        await this.syncService(nextSite);
      }
    } catch (error) {
      await this.rollbackVhosts(previous);
      throw error;
    }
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

    if (reload && site.mode === 'service' && site.serviceUnit) {
      await this.serviceManager.remove(site.serviceUnit);
    }

    return site;
  }

  async controlService(siteName, action) {
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      const error = new Error(`Unsupported service action: ${action}`);
      error.statusCode = 400;
      throw error;
    }

    const site = await this.requireServiceSite(siteName);
    await this.serviceManager[action](site.serviceUnit);
    const serviceStatus = await this.serviceManager.status(site.serviceUnit);
    return {
      site: withDerivedFields(site),
      serviceStatus,
    };
  }

  async getSiteServiceStatus(site) {
    if (site?.mode !== 'service' || !site.serviceUnit) {
      return null;
    }
    return this.serviceManager.status(site.serviceUnit);
  }

  async siteLogs(siteName, { lines = 50, follow = false } = {}) {
    const site = await this.requireServiceSite(siteName);
    await this.serviceManager.logs(site.serviceUnit, { lines, follow });
  }

  async requireServiceSite(siteName) {
    const sites = parseManagedSites(await this.readVhosts());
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

    if (site.mode !== 'service' || !site.serviceUnit) {
      const error = new Error(`${site.serverName} is not a managed service site`);
      error.statusCode = 400;
      throw error;
    }

    return site;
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

    if (reload && updated.mode === 'service' && updated.serviceUnit) {
      await this.syncService(updated);
    }

    return updated;
  }

  async syncService(site) {
    return this.serviceManager.installAndStart({
      serverName: site.serverName,
      projectRoot: site.projectRoot,
      serviceEntry: site.serviceEntry,
      serviceNodeArgs: site.serviceNodeArgs,
      serviceArgs: site.serviceArgs,
      port: portFromUrl(site.upstream),
      ssl: site.ssl,
      unitName: site.serviceUnit,
    });
  }

  async rollbackVhosts(previous) {
    try {
      await this.writeVhosts(previous);
      await this.reload();
    } catch {
      // Best-effort rollback after managed service start failure.
    }
  }

  async listSites(directory) {
    const sites = parseManagedSites(await this.readVhosts()).filter((site) => {
      if (!directory) {
        return true;
      }
      return (
        (site.projectRoot && isInsideDirectory(site.projectRoot, directory)) ||
        (site.documentRoot && isInsideDirectory(site.documentRoot, directory))
      );
    });
    return sites.map(withDerivedFields);
  }

  async pruneStaleSites({ reload = true } = {}) {
    const previous = await this.readVhosts();
    const sites = parseManagedSites(previous);
    const staleSites = [];
    let next = previous;

    for (const site of sites) {
      const presencePath = sitePresencePath(site);
      if (presencePath && !await exists(presencePath)) {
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
        if (site.mode === 'service' && site.serviceUnit) {
          await this.serviceManager.remove(site.serviceUnit);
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
      await this.writeVhosts(hadFile ? previous : '');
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
        // Admin API may be unreachable if the service is stopped.
      }
    }

    if (isMacOS(this.platform)) {
      await this.runner('launchctl', ['kickstart', '-k', `${getLaunchdDomain(this.uid)}/${LAUNCHD_LABELS.caddy}`]);
      return;
    }

    await this.runner('systemctl', ['--user', 'reload-or-restart', 'vhost-caddy.service']);
  }

  async restart() {
    await this.runner(...splitCommand(this.restartCommand));
  }

  async doctor() {
    return runDoctorChecks({
      platform: this.platform,
      launchdDomain: getLaunchdDomain(this.uid),
      resolverDir: this.resolverDir,
      tld: this.tld,
      quietRunner: this.quietRunner,
      caCertFile: this.caCertFile,
      systemCaAnchor: this.systemCaAnchor,
      nssdbDir: this.nssdbDir,
      adminUrl: this.adminUrl,
    });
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

function sitePresencePath(site) {
  return site.mode === 'static' ? site.documentRoot : site.projectRoot;
}

function withDerivedFields(site) {
  return {
    ...site,
    url: `${site.ssl ? 'https' : 'http'}://${site.serverName}`,
    target: site.mode === 'static' ? site.documentRoot : site.upstream,
  };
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

function splitCommand(command) {
  const parts = command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const [bin, ...args] = parts.map((part) => part.replace(/^"|"$/g, ''));
  return [bin, args];
}

async function assertDirectory(path) {
  if (!await exists(path)) {
    throw new Error(`Directory does not exist: ${path}`);
  }
  if (!await isDirectory(path)) {
    throw new Error(`Path is not a directory: ${path}`);
  }
}

export { normalizeSiteName, parseManagedSites, renderVhostBlock };
export const internals = {
  normalizeSiteName,
  upsertManagedBlock,
  removeManagedBlock,
  renderVhostBlock,
  parseManagedSites,
  isPathAtOrBelow: isInsideDirectory,
};
