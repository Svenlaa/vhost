import { homedir } from 'node:os';
import { join } from 'node:path';

export const LAUNCHD_LABELS = {
  caddy: 'dev.vhost.caddy',
  dashboard: 'dev.vhost.dashboard',
  servicePrefix: 'dev.vhost.service.',
};

export function isMacOS(platform = process.platform) {
  return platform === 'darwin';
}

export function isLinux(platform = process.platform) {
  return platform === 'linux';
}

export function getLaunchdDomain(uid = typeof process.getuid === 'function' ? process.getuid() : 501) {
  return `gui/${uid}`;
}

export function getDefaultCaCertFile({ platform = process.platform, homeDir = homedir() } = {}) {
  if (isMacOS(platform)) {
    return join(homeDir, 'Library', 'Application Support', 'Caddy', 'pki', 'authorities', 'local', 'root.crt');
  }
  return join(homeDir, '.local', 'share', 'caddy', 'pki', 'authorities', 'local', 'root.crt');
}

export function getDefaultLaunchAgentsDir(homeDir = homedir()) {
  return join(homeDir, 'Library', 'LaunchAgents');
}

export function getDefaultLogsDir(homeDir = homedir()) {
  return join(homeDir, 'Library', 'Logs', 'vhost');
}

export function getSetupCommand({ platform = process.platform, scriptPath } = {}) {
  if (isMacOS(platform)) {
    return scriptPath;
  }
  return `pkexec ${scriptPath}`;
}

export function getBrowserOpenCommand(platform = process.platform) {
  return isMacOS(platform) ? 'open' : 'xdg-open';
}

export function getDefaultRestartCommand({ platform = process.platform, uid } = {}) {
  if (isMacOS(platform)) {
    return `launchctl kickstart -k ${getLaunchdDomain(uid)}/${LAUNCHD_LABELS.caddy}`;
  }
  return 'systemctl --user restart vhost-caddy.service';
}
