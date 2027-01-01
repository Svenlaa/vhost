import dns from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { getSetupScriptPath } from './config.js';
import { exists } from './fs-utils.js';
import {
  LAUNCHD_LABELS,
  getLaunchdDomain,
  getSetupCommand,
  isMacOS,
} from './platform.js';

const SYSTEM_CA_ANCHORS = [
  '/etc/pki/ca-trust/source/anchors/vhost-caddy-local-ca.crt', // Fedora / RHEL
  '/usr/local/share/ca-certificates/vhost-caddy-local-ca.crt', // Debian / Ubuntu
  '/etc/ca-trust/source/anchors/vhost-caddy-local-ca.crt', // Arch
  '/etc/pki/trust/anchors/vhost-caddy-local-ca.crt', // openSUSE
];

export async function runDoctorChecks({
  platform = process.platform,
  launchdDomain = getLaunchdDomain(),
  resolverDir = '/etc/resolver',
  tld,
  quietRunner,
  caCertFile,
  systemCaAnchor,
  nssdbDir,
  adminUrl,
}) {
  const fixHint = getSetupCommand({ platform, scriptPath: getSetupScriptPath() });

  if (isMacOS(platform)) {
    return runMacDoctorChecks({
      launchdDomain,
      resolverDir,
      tld,
      quietRunner,
      caCertFile,
      adminUrl,
      fixHint,
    });
  }

  return [
    await runCheck('caddy', async () => {
      const { stdout } = await quietRunner('caddy', ['version']);
      return stdout.trim().split('\n')[0] || 'installed';
    }, fixHint),

    await runCheck('unprivileged-ports', async () => {
      const raw = (await readFile('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8')).trim();
      const start = Number(raw);
      if (!Number.isFinite(start) || start > 80) {
        throw new Error(`ip_unprivileged_port_start is ${raw} (need <= 80)`);
      }
      return `ip_unprivileged_port_start=${start}`;
    }, fixHint),

    await runCheck('dnsmasq-service', async () => {
      await assertActiveService(quietRunner, ['is-active', 'dnsmasq-test-tld.service']);
      return 'active';
    }, fixHint),

    await runCheck('dns-resolution', async () => {
      const testHost = `vhost-check.${tld}`;
      const results = await dns.lookup(testHost, { all: true });
      const addrs = results.map((entry) => entry.address);
      if (!addrs.some((addr) => addr === '127.0.0.1' || addr === '::1')) {
        throw new Error(`resolved to ${addrs.join(', ') || 'nothing'} (expected 127.0.0.1 / ::1)`);
      }
      return `${testHost} -> ${addrs.join(', ')}`;
    }, fixHint),

    await runCheck('caddy-service', async () => {
      await assertActiveService(quietRunner, ['--user', 'is-active', 'vhost-caddy.service']);
      return 'active';
    }, fixHint),

    await runCheck('caddy-admin', async () => {
      const status = await probeCaddyAdmin(adminUrl, 2000);
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status} from ${adminUrl}`);
      }
      return `reachable (${adminUrl})`;
    }, fixHint),

    await runCheck('caddy-ca-file', async () => {
      if (!await exists(caCertFile)) {
        throw new Error(`missing ${caCertFile}`);
      }
      return caCertFile;
    }, fixHint),

    await runCheck('system-ca-trust', async () => {
      const candidates = systemCaAnchor ? [systemCaAnchor] : SYSTEM_CA_ANCHORS;
      for (const anchor of candidates) {
        if (await exists(anchor)) {
          return anchor;
        }
      }
      throw new Error(`missing vhost-caddy-local-ca.crt in system trust anchors (${candidates.join(', ')})`);
    }, fixHint),

    await runCheck('nss-ca-trust', async () => {
      const { stdout } = await quietRunner('certutil', ['-L', '-d', `sql:${nssdbDir}`]);
      if (!/Vhost Caddy Local Authority|Caddy Local Authority/i.test(stdout)) {
        throw new Error(`Caddy local CA not found in ${nssdbDir}`);
      }
      return `trusted in ${nssdbDir}`;
    }, fixHint),

    await runCheck('dashboard-service', async () => {
      await assertActiveService(quietRunner, ['--user', 'is-active', 'vhost-dashboard.service']);
      return 'active (http://127.0.0.1:2026)';
    }, 'systemctl --user enable --now vhost-dashboard.service'),
  ];
}

async function runMacDoctorChecks({
  launchdDomain,
  resolverDir,
  tld,
  quietRunner,
  caCertFile,
  adminUrl,
  fixHint,
}) {
  return [
    await runCheck('caddy', async () => {
      const { stdout } = await quietRunner('caddy', ['version']);
      return stdout.trim().split('\n')[0] || 'installed';
    }, fixHint),

    await runCheck('dns-resolver', async () => {
      const resolverFile = join(resolverDir, tld);
      const content = await readFile(resolverFile, 'utf8');
      if (!/^\s*nameserver\s+\S+/m.test(content)) {
        throw new Error(`${resolverFile} is missing a nameserver entry`);
      }
      return resolverFile;
    }, fixHint),

    await runCheck('dns-resolution', async () => {
      const testHost = `vhost-check.${tld}`;
      const results = await dns.lookup(testHost, { all: true });
      const addrs = results.map((entry) => entry.address);
      if (!addrs.some((addr) => addr === '127.0.0.1' || addr === '::1')) {
        throw new Error(`resolved to ${addrs.join(', ') || 'nothing'} (expected 127.0.0.1 / ::1)`);
      }
      return `${testHost} -> ${addrs.join(', ')}`;
    }, fixHint),

    await runCheck('caddy-service', async () => {
      await assertActiveLaunchdService(quietRunner, launchdDomain, LAUNCHD_LABELS.caddy);
      return `active (${LAUNCHD_LABELS.caddy})`;
    }, fixHint),

    await runCheck('caddy-admin', async () => {
      const status = await probeCaddyAdmin(adminUrl, 2000);
      if (status < 200 || status >= 300) {
        throw new Error(`HTTP ${status} from ${adminUrl}`);
      }
      return `reachable (${adminUrl})`;
    }, fixHint),

    await runCheck('caddy-ca-file', async () => {
      if (!await exists(caCertFile)) {
        throw new Error(`missing ${caCertFile}`);
      }
      return caCertFile;
    }, fixHint),

    await runCheck('system-ca-trust', async () => {
      const { stdout } = await quietRunner('security', [
        'find-certificate',
        '-c',
        'Caddy Local Authority',
        '-a',
        '-Z',
        '/Library/Keychains/System.keychain',
      ]);
      if (!/Caddy Local Authority/i.test(stdout)) {
        throw new Error('Caddy Local Authority not found in /Library/Keychains/System.keychain');
      }
      return 'trusted in /Library/Keychains/System.keychain';
    }, fixHint),

    await runCheck('dashboard-service', async () => {
      await assertActiveLaunchdService(quietRunner, launchdDomain, LAUNCHD_LABELS.dashboard);
      return `active (http://127.0.0.1:2026)`;
    }, `launchctl kickstart -k ${launchdDomain}/${LAUNCHD_LABELS.dashboard}`),
  ];
}

async function assertActiveLaunchdService(quietRunner, launchdDomain, label) {
  const { stdout } = await quietRunner('launchctl', ['print', `${launchdDomain}/${label}`]);
  if (!/\bstate\s*=\s*running\b/i.test(stdout)) {
    throw new Error(`launchd service ${label} is not running`);
  }
}

async function assertActiveService(quietRunner, args) {
  const { stdout } = await quietRunner('systemctl', args);
  const status = stdout.trim();
  if (status !== 'active') {
    throw new Error(`status: ${status || 'inactive'}`);
  }
}

export function probeCaddyAdmin(urlString, timeoutMs = 2000) {
  // Use node:http so no Sec-Fetch-Mode: cors header triggers Caddy's 403 rejection.
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(urlString);
    const req = http.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        headers: { Origin: `${parsed.protocol}//${parsed.host}` },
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
    return { name, ok: true, detail: await fn() };
  } catch (error) {
    return { name, ok: false, detail: error.message, fix };
  }
}
