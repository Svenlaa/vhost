#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" == "Darwin" ]]; then
  exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/setup-macos.sh" "$@"
fi

NON_INTERACTIVE=0
CLI_SCAN_DIRS=""
CLI_TLD=""

print_help() {
  cat <<'EOF'
Usage: setup.sh [options]

Set up local wildcard domains, Caddy, trusted local HTTPS, the vhost CLI,
and the web dashboard.

Options:
  -y, --non-interactive   Accept auto-detected workspace dirs and TLD without prompting
      --scan-dirs <dirs>  Comma- or colon-separated workspace directories (e.g. "~/dev,~/Code")
      --tld <tld>         Local TLD to configure (default: test)
  -h, --help              Show this help message and exit

Examples:
  pkexec ./scripts/setup.sh
  sudo ./scripts/setup.sh
  sudo ./scripts/setup.sh --non-interactive
  sudo ./scripts/setup.sh -y --scan-dirs "~/Code,~/work" --tld internal
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--non-interactive|--yes)
      NON_INTERACTIVE=1
      shift
      ;;
    --scan-dirs)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --scan-dirs" >&2
        exit 64
      fi
      CLI_SCAN_DIRS="$2"
      shift 2
      ;;
    --scan-dirs=*)
      CLI_SCAN_DIRS="${1#--scan-dirs=}"
      shift
      ;;
    --tld)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --tld" >&2
        exit 64
      fi
      CLI_TLD="$2"
      shift 2
      ;;
    --tld=*)
      CLI_TLD="${1#--tld=}"
      shift
      ;;
    -h|--help)
      print_help
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      print_help >&2
      exit 64
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run this script with pkexec or sudo: pkexec $0" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ -n "${SUDO_USER:-}" ]]; then
  TARGET_USER="${SUDO_USER}"
elif [[ -n "${PKEXEC_UID:-}" ]]; then
  TARGET_USER="$(getent passwd "${PKEXEC_UID}" | cut -d: -f1)"
else
  REPO_OWNER="$(stat -c '%U' "${REPO_DIR}" 2>/dev/null || true)"
  if [[ -n "${REPO_OWNER}" && "${REPO_OWNER}" != "root" && "${REPO_OWNER}" != "UNKNOWN" ]]; then
    TARGET_USER="${REPO_OWNER}"
  else
    TARGET_USER="$(logname 2>/dev/null || true)"
  fi
fi

if [[ -z "${TARGET_USER}" || "${TARGET_USER}" == "root" ]]; then
  echo "Could not determine target non-root user. Run via pkexec or sudo from your user account." >&2
  exit 1
fi

TARGET_UID="$(id -u "${TARGET_USER}")"
TARGET_GID="$(id -g "${TARGET_USER}")"
TARGET_HOME="$(getent passwd "${TARGET_USER}" | cut -d: -f6)"

if [[ -z "${TARGET_HOME}" || ! -d "${TARGET_HOME}" ]]; then
  echo "Could not determine home directory for user ${TARGET_USER}" >&2
  exit 1
fi

run_as_user() {
  runuser -u "${TARGET_USER}" -- env \
    HOME="${TARGET_HOME}" \
    XDG_RUNTIME_DIR="/run/user/${TARGET_UID}" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${TARGET_UID}/bus" \
    "$@"
}

normalize_tld() {
  local raw="$1"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  raw="${raw#.}"
  raw="${raw%.}"
  raw="${raw,,}"
  echo "${raw}"
}

validate_tld() {
  local val="$1"
  [[ -n "${val}" && "${val}" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*$ ]]
}

# Detect existing workspace dirs (or reuse existing config.json values).
VHOST_CONFIG_DIR="${TARGET_HOME}/.config/vhost"
VHOST_CONFIG_FILE="${VHOST_CONFIG_DIR}/config.json"
DETECTED_DIRS_CSV=""
DETECTED_TLD="test"

NODE_BIN="$(run_as_user bash -lc 'command -v node' || true)"
if [[ -z "${NODE_BIN}" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

if [[ -f "${VHOST_CONFIG_FILE}" && -n "${NODE_BIN}" ]]; then
  EXISTING_SCAN="$("${NODE_BIN}" -e '
    const fs = require("fs");
    try {
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (Array.isArray(cfg.scanDirs) && cfg.scanDirs.length) console.log(cfg.scanDirs.join(","));
    } catch {}
  ' "${VHOST_CONFIG_FILE}" 2>/dev/null || true)"
  EXISTING_TLD="$("${NODE_BIN}" -e '
    const fs = require("fs");
    try {
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (typeof cfg.tld === "string" && cfg.tld.trim()) console.log(cfg.tld.trim());
    } catch {}
  ' "${VHOST_CONFIG_FILE}" 2>/dev/null || true)"
  if [[ -n "${EXISTING_SCAN}" ]]; then
    DETECTED_DIRS_CSV="${EXISTING_SCAN}"
  fi
  if [[ -n "${EXISTING_TLD}" ]]; then
    DETECTED_TLD="$(normalize_tld "${EXISTING_TLD}")"
  fi
fi

if [[ -z "${DETECTED_DIRS_CSV}" ]]; then
  FOUND_DIRS=()
  for candidate in dev Projects Code code workspace src repos; do
    if [[ -d "${TARGET_HOME}/${candidate}" ]]; then
      FOUND_DIRS+=("~/${candidate}")
    fi
  done
  if [[ ${#FOUND_DIRS[@]} -eq 0 ]]; then
    FOUND_DIRS=("~/dev" "~/Projects")
  fi
  DETECTED_DIRS_CSV="$(IFS=,; echo "${FOUND_DIRS[*]}")"
fi

SELECTED_DIRS_RAW="${CLI_SCAN_DIRS:-${DETECTED_DIRS_CSV}}"
SELECTED_TLD_RAW="${CLI_TLD:-${DETECTED_TLD}}"

if [[ "${NON_INTERACTIVE}" -eq 0 && -t 0 ]]; then
  echo ""
  echo "==> Workspace directories"
  if [[ -z "${CLI_SCAN_DIRS}" ]]; then
    echo "    Detected: ${DETECTED_DIRS_CSV}"
    read -r -p "    Press Enter to accept, or enter comma-separated paths: " REPLY_DIRS
    if [[ -n "${REPLY_DIRS}" ]]; then
      SELECTED_DIRS_RAW="${REPLY_DIRS}"
    fi
  else
    echo "    Using --scan-dirs: ${CLI_SCAN_DIRS}"
  fi

  echo ""
  echo "==> Local domain TLD"
  if [[ -z "${CLI_TLD}" ]]; then
    while true; do
      echo "    Recommended: .${DETECTED_TLD} (RFC 6761 reserved for local dev)"
      read -r -p "    Press Enter to use \".${DETECTED_TLD}\", or enter a custom TLD: " REPLY_TLD
      CANDIDATE_TLD="$(normalize_tld "${REPLY_TLD:-${DETECTED_TLD}}")"
      if ! validate_tld "${CANDIDATE_TLD}"; then
        echo "    Invalid TLD \"${CANDIDATE_TLD}\". Use letters, numbers, and hyphens (e.g. test, internal)."
        continue
      fi
      if [[ "${CANDIDATE_TLD}" == "local" || "${CANDIDATE_TLD}" == "dev" || "${CANDIDATE_TLD}" == "app" ]]; then
        read -r -p "    WARNING: .${CANDIDATE_TLD} conflicts with mDNS/HSTS in browsers. Use it anyway? [y/N]: " CONFIRM_TLD
        if [[ ! "${CONFIRM_TLD}" =~ ^[Yy]$ ]]; then
          continue
        fi
      fi
      SELECTED_TLD_RAW="${CANDIDATE_TLD}"
      break
    done
  else
    echo "    Using --tld: .${CLI_TLD}"
  fi
  echo ""
fi

# Normalize comma/colon-separated list into clean JSON array.
VHOST_TLD="$(normalize_tld "${SELECTED_TLD_RAW}")"
if ! validate_tld "${VHOST_TLD}"; then
  echo "ERROR: Invalid TLD \"${SELECTED_TLD_RAW}\". Use letters, numbers, and hyphens (e.g. test, internal)." >&2
  exit 64
fi

# Detect distro and version from /etc/os-release
DISTRO_ID=""
DISTRO_ID_LIKE=""
DISTRO_VERSION_ID=""
DISTRO_PRETTY="Linux"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  DISTRO_ID="${ID:-}"
  DISTRO_ID_LIKE="${ID_LIKE:-}"
  DISTRO_VERSION_ID="${VERSION_ID:-}"
  DISTRO_PRETTY="${PRETTY_NAME:-${DISTRO_ID}}"
fi

DISTRO_FAMILY=""
case " ${DISTRO_ID} ${DISTRO_ID_LIKE} " in
  *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*|*" nobara "*|*" ultramarine "*)
    DISTRO_FAMILY="fedora"
    ;;
  *" ubuntu "*|*" debian "*|*" pop "*|*" linuxmint "*|*" elementary "*)
    DISTRO_FAMILY="debian"
    ;;
  *" arch "*|*" manjaro "*|*" endeavouros "*|*" cachyos "*|*" garuda "*)
    DISTRO_FAMILY="arch"
    ;;
  *" opensuse"*|*" suse "*)
    DISTRO_FAMILY="suse"
    ;;
esac

echo "==> Detected ${DISTRO_PRETTY} (id=${DISTRO_ID:-unknown}, version=${DISTRO_VERSION_ID:-rolling})"
echo "==> Configuring *.${VHOST_TLD} with workspace dirs: ${SELECTED_DIRS_RAW}"

CA_ANCHOR_PATH=""
CA_UPDATE_CMD=()
INSTALLED_DNSMASQ=0

install_packages() {
  case "${DISTRO_FAMILY}" in
    fedora)
      CA_ANCHOR_PATH="/etc/pki/ca-trust/source/anchors/vhost-caddy-local-ca.crt"
      CA_UPDATE_CMD=(update-ca-trust extract)
      local -a pkgs=()
      command -v caddy >/dev/null 2>&1 || pkgs+=(caddy)
      command -v certutil >/dev/null 2>&1 || pkgs+=(nss-tools)
      command -v dnsmasq >/dev/null 2>&1 || pkgs+=(dnsmasq)
      command -v curl >/dev/null 2>&1 || pkgs+=(curl)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        if [[ "${DISTRO_ID}" == "fedora" && "${DISTRO_VERSION_ID}" =~ ^[0-9]+$ && "${DISTRO_VERSION_ID}" -lt 38 ]]; then
          echo "WARNING: Fedora ${DISTRO_VERSION_ID} is older than 38; verifying Caddy is in default repos..." >&2
        fi
        if ! command -v caddy >/dev/null 2>&1 && ! dnf -q list --available caddy >/dev/null 2>&1; then
          echo "ERROR: 'caddy' is not available in your default dnf repositories (${DISTRO_PRETTY})." >&2
          echo "       Install Caddy manually (no third-party repo is added automatically), then re-run $0." >&2
          exit 1
        fi
        dnf install -y "${pkgs[@]}"
      else
        echo "    Required packages are already installed."
      fi
      ;;

    debian)
      CA_ANCHOR_PATH="/usr/local/share/ca-certificates/vhost-caddy-local-ca.crt"
      CA_UPDATE_CMD=(update-ca-certificates)
      local -a pkgs=()
      command -v caddy >/dev/null 2>&1 || pkgs+=(caddy)
      command -v certutil >/dev/null 2>&1 || pkgs+=(libnss3-tools)
      if ! command -v dnsmasq >/dev/null 2>&1; then
        pkgs+=(dnsmasq)
        INSTALLED_DNSMASQ=1
      fi
      command -v curl >/dev/null 2>&1 || pkgs+=(curl)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        apt-get update
        if ! command -v caddy >/dev/null 2>&1 && ! apt-cache show caddy >/dev/null 2>&1; then
          echo "ERROR: 'caddy' is not available in your default apt repositories (${DISTRO_PRETTY})." >&2
          echo "       Install Caddy manually (e.g. from the official Caddy repo), then re-run $0." >&2
          exit 1
        fi
        DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}"
      else
        echo "    Required packages are already installed."
      fi
      ;;

    arch)
      CA_ANCHOR_PATH="/etc/ca-trust/source/anchors/vhost-caddy-local-ca.crt"
      CA_UPDATE_CMD=(update-ca-trust extract)
      local -a pkgs=()
      command -v caddy >/dev/null 2>&1 || pkgs+=(caddy)
      command -v certutil >/dev/null 2>&1 || pkgs+=(nss)
      command -v dnsmasq >/dev/null 2>&1 || pkgs+=(dnsmasq)
      command -v curl >/dev/null 2>&1 || pkgs+=(curl)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        pacman -Sy --needed --noconfirm "${pkgs[@]}"
      else
        echo "    Required packages are already installed."
      fi
      ;;

    suse)
      CA_ANCHOR_PATH="/etc/pki/trust/anchors/vhost-caddy-local-ca.crt"
      CA_UPDATE_CMD=(update-ca-certificates)
      local -a pkgs=()
      command -v caddy >/dev/null 2>&1 || pkgs+=(caddy)
      command -v certutil >/dev/null 2>&1 || pkgs+=(mozilla-nss-tools)
      command -v dnsmasq >/dev/null 2>&1 || pkgs+=(dnsmasq)
      command -v curl >/dev/null 2>&1 || pkgs+=(curl)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        zypper --non-interactive install "${pkgs[@]}"
      else
        echo "    Required packages are already installed."
      fi
      ;;

    *)
      echo "ERROR: Unsupported distribution: ${DISTRO_PRETTY} (id=${DISTRO_ID:-unknown}, version=${DISTRO_VERSION_ID:-unknown})." >&2
      echo "       See the manual Linux setup blueprint in ${REPO_DIR}/README.md." >&2
      exit 1
      ;;
  esac
}

echo "==> Installing required packages from default distro repositories..."
install_packages

# Avoid port 53 conflicts on Debian/Ubuntu if we just installed dnsmasq.
if [[ "${INSTALLED_DNSMASQ}" -eq 1 ]] && systemctl list-unit-files dnsmasq.service >/dev/null 2>&1; then
  systemctl disable --now dnsmasq.service >/dev/null 2>&1 || true
fi

# Ensure the system caddy.service does not conflict with the user service.
if systemctl list-unit-files caddy.service >/dev/null 2>&1; then
  systemctl disable --now caddy.service >/dev/null 2>&1 || true
fi

DNSMASQ_BIN="$(command -v dnsmasq)"
DNSMASQ_USER="nobody"
if id -u dnsmasq >/dev/null 2>&1; then
  DNSMASQ_USER="dnsmasq"
fi

echo "==> Allowing unprivileged processes to bind ports 80 and 443..."
cat >/etc/sysctl.d/99-vhost-ports.conf <<'EOF'
# Allow user-space Caddy (vhost-caddy.service) to bind ports 80 and 443.
net.ipv4.ip_unprivileged_port_start=80
EOF
sysctl -w net.ipv4.ip_unprivileged_port_start=80 >/dev/null

LOOPBACK_DNS_IP="127.0.0.2"
# Global-scope RFC 2544 address (not link-local) so systemd-resolved activates DNS scope on testdns0.
GLOBAL_DNS_IP="198.18.53.1"

echo "==> Configuring dnsmasq wildcard DNS for *.${VHOST_TLD} on ${LOOPBACK_DNS_IP} and ${GLOBAL_DNS_IP}..."
cat >/etc/systemd/system/dnsmasq-test-tld.service <<EOF
[Unit]
Description=Wildcard DNS resolver for *.${VHOST_TLD} domains
After=network.target
Before=nss-lookup.target

[Service]
Type=simple
ExecStart=${DNSMASQ_BIN} --keep-in-foreground --conf-file=/dev/null --port=53 --listen-address=${LOOPBACK_DNS_IP} --listen-address=${GLOBAL_DNS_IP} --bind-dynamic --no-resolv --no-hosts --domain-needed --bogus-priv --address=/.${VHOST_TLD}/127.0.0.1 --address=/.${VHOST_TLD}/::1 --user=${DNSMASQ_USER}
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now dnsmasq-test-tld.service
systemctl restart dnsmasq-test-tld.service

echo "==> Routing ~${VHOST_TLD} DNS queries to ${GLOBAL_DNS_IP}..."
if command -v nmcli >/dev/null 2>&1 && systemctl is-active --quiet NetworkManager; then
  if nmcli connection show test-tld-dns >/dev/null 2>&1; then
    nmcli connection modify test-tld-dns \
      ipv4.method manual \
      ipv4.addresses ${GLOBAL_DNS_IP}/32 \
      ipv4.dns ${GLOBAL_DNS_IP} \
      ipv4.dns-search "~${VHOST_TLD}" \
      ipv4.never-default yes \
      ipv6.method disabled \
      connection.autoconnect yes
  else
    nmcli connection add \
      type dummy \
      con-name test-tld-dns \
      ifname testdns0 \
      ipv4.method manual \
      ipv4.addresses ${GLOBAL_DNS_IP}/32 \
      ipv4.dns ${GLOBAL_DNS_IP} \
      ipv4.dns-search "~${VHOST_TLD}" \
      ipv4.never-default yes \
      ipv6.method disabled \
      connection.autoconnect yes
  fi
  nmcli connection down test-tld-dns >/dev/null 2>&1 || true
  nmcli connection up test-tld-dns >/dev/null
elif systemctl is-active --quiet systemd-networkd; then
  mkdir -p /etc/systemd/network
  cat >/etc/systemd/network/99-vhost-testdns.netdev <<'EOF'
[NetDev]
Name=testdns0
Kind=dummy
EOF
  cat >/etc/systemd/network/99-vhost-testdns.network <<EOF
[Match]
Name=testdns0

[Network]
Address=${GLOBAL_DNS_IP}/32
DNS=${GLOBAL_DNS_IP}
Domains=~${VHOST_TLD}
DefaultRouteOnDevice=no
IPv6AcceptRA=no
EOF
  networkctl reload
  networkctl reconfigure testdns0 >/dev/null 2>&1 || true
else
  echo "WARNING: Neither NetworkManager nor systemd-networkd is active." >&2
  echo "         Configure your resolver to route ~${VHOST_TLD} queries to ${GLOBAL_DNS_IP}." >&2
fi
resolvectl flush-caches >/dev/null 2>&1 || true

echo "==> Setting up user config, Caddyfile, and systemd user services..."
SYSTEMD_USER_DIR="${TARGET_HOME}/.config/systemd/user"
mkdir -p "${VHOST_CONFIG_DIR}" "${SYSTEMD_USER_DIR}"

if [[ -n "${NODE_BIN}" ]]; then
  "${NODE_BIN}" -e '
    const fs = require("fs");
    const [configPath, rawDirs, tld] = process.argv.slice(1);
    let existing = {};
    try { existing = JSON.parse(fs.readFileSync(configPath, "utf8")) || {}; } catch {}
    const scanDirs = [...new Set(rawDirs.split(/[,:]/).map((s) => s.trim()).filter(Boolean))];
    const launchers = existing.launchers && typeof existing.launchers === "object"
      ? existing.launchers
      : { ide: "", agy: "", terminal: "", files: "" };
    const next = { tld, scanDirs: scanDirs.length ? scanDirs : ["~/dev", "~/Projects"], launchers };
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  ' "${VHOST_CONFIG_FILE}" "${SELECTED_DIRS_RAW}" "${VHOST_TLD}"
fi

DASHBOARD_HOST="vhost.${VHOST_TLD}"
if [[ ! -f "${VHOST_CONFIG_DIR}/Caddyfile" ]] || ! grep -qF "${DASHBOARD_HOST}" "${VHOST_CONFIG_DIR}/Caddyfile"; then
  cat >"${VHOST_CONFIG_DIR}/Caddyfile" <<EOF
{
    admin localhost:2019
    local_certs
}

https://${DASHBOARD_HOST} {
    tls internal
    reverse_proxy 127.0.0.1:2026
}

http://${DASHBOARD_HOST} {
    redir https://{host}{uri} permanent
}

import "${VHOST_CONFIG_DIR}/vhosts.caddy"
EOF
fi

if [[ ! -f "${VHOST_CONFIG_DIR}/vhosts.caddy" ]]; then
  cat >"${VHOST_CONFIG_DIR}/vhosts.caddy" <<'EOF'
# Managed by vhost CLI. Do not edit inside # vhost:start / # vhost:end blocks.
EOF
fi

CADDY_BIN="$(command -v caddy)"
if [[ -z "${NODE_BIN}" ]]; then
  NODE_BIN="${TARGET_HOME}/.local/share/pnpm/bin/node"
fi

echo "==> Linking vhost CLI into ~/.local/bin..."
chmod +x "${REPO_DIR}/bin/vhost"
run_as_user mkdir -p "${TARGET_HOME}/.local/bin"
run_as_user ln -sfn "${REPO_DIR}/bin/vhost" "${TARGET_HOME}/.local/bin/vhost"

cat >"${SYSTEMD_USER_DIR}/vhost-dashboard.service" <<EOF
[Unit]
Description=${DASHBOARD_HOST} web dashboard
After=network.target

[Service]
Type=simple
Environment=PATH=%h/.local/share/pnpm/bin:%h/.local/bin:/usr/local/bin:/usr/bin
ExecStart="${NODE_BIN}" "${REPO_DIR}/bin/vhost" dashboard
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

cat >"${SYSTEMD_USER_DIR}/vhost-caddy.service" <<EOF
[Unit]
Description=Caddy web server for local .${VHOST_TLD} vhosts
After=network-online.target

[Service]
Type=notify
ExecStart="${CADDY_BIN}" run --environ --config "%h/.config/vhost/Caddyfile"
ExecReload="${CADDY_BIN}" reload --config "%h/.config/vhost/Caddyfile" --force
TimeoutStopSec=5s
Restart=on-failure
PrivateTmp=true

[Install]
WantedBy=default.target
EOF

chown -R "${TARGET_USER}:${TARGET_GID}" "${VHOST_CONFIG_DIR}" "${SYSTEMD_USER_DIR}"

run_as_user systemctl --user daemon-reload
run_as_user systemctl --user enable --now vhost-dashboard.service
run_as_user systemctl --user restart vhost-dashboard.service
run_as_user systemctl --user enable --now vhost-caddy.service
run_as_user systemctl --user restart vhost-caddy.service

echo "==> Waiting for Caddy admin API and local CA..."
CA_CERT="${TARGET_HOME}/.local/share/caddy/pki/authorities/local/root.crt"
for _ in $(seq 1 30); do
  if curl -sf http://localhost:2019/config/ >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

# Trigger PKI CA generation if not already created.
curl -sf http://localhost:2019/pki/ca/local >/dev/null 2>&1 || true
sleep 0.5

if [[ ! -f "${CA_CERT}" ]]; then
  mkdir -p "$(dirname "${CA_CERT}")"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, urllib.request, sys
data = json.load(urllib.request.urlopen("http://localhost:2019/pki/ca/local", timeout=5))
pem = data.get("root_certificate", "")
if not pem:
    sys.exit(1)
with open(sys.argv[1], "w") as f:
    f.write(pem)
' "${CA_CERT}" || true
  fi
  chown -R "${TARGET_USER}:${TARGET_GID}" "${TARGET_HOME}/.local/share/caddy" || true
fi

if [[ -f "${CA_CERT}" ]]; then
  echo "==> Installing Caddy local CA into system and browser trust stores..."
  install -m 0644 "${CA_CERT}" "${CA_ANCHOR_PATH}"
  "${CA_UPDATE_CMD[@]}"

  NSSDB="${TARGET_HOME}/.pki/nssdb"
  mkdir -p "${NSSDB}"
  chown "${TARGET_USER}:${TARGET_GID}" "${NSSDB}"
  if [[ ! -f "${NSSDB}/cert9.db" ]]; then
    run_as_user certutil -d "sql:${NSSDB}" -N --empty-password
  fi
  run_as_user certutil -d "sql:${NSSDB}" -D -n "Vhost Caddy Local Authority" >/dev/null 2>&1 || true
  run_as_user certutil -d "sql:${NSSDB}" -A -t "C,," -n "Vhost Caddy Local Authority" -i "${CA_CERT}"

  if [[ -d "${TARGET_HOME}/.mozilla/firefox" ]]; then
    while IFS= read -r cert_db; do
      profile_dir="$(dirname "${cert_db}")"
      run_as_user certutil -d "sql:${profile_dir}" -D -n "Vhost Caddy Local Authority" >/dev/null 2>&1 || true
      run_as_user certutil -d "sql:${profile_dir}" -A -t "C,," -n "Vhost Caddy Local Authority" -i "${CA_CERT}" || true
    done < <(find "${TARGET_HOME}/.mozilla/firefox" -maxdepth 2 -name cert9.db 2>/dev/null)
  fi
else
  echo "WARNING: Could not locate Caddy root CA at ${CA_CERT}." >&2
  echo "         You can trust it later with: caddy trust" >&2
fi

echo ""
echo "==> Setup complete! Open https://${DASHBOARD_HOST} — running vhost doctor..."
if [[ -x "${TARGET_HOME}/.local/bin/vhost" ]]; then
  run_as_user "${TARGET_HOME}/.local/bin/vhost" doctor || true
fi
