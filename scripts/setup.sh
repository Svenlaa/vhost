#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "$(uname -s)" == "Darwin" ]]; then
  exec "${SCRIPT_DIR}/setup-macos.sh" "$@"
fi

# shellcheck source=setup-common.sh
source "${SCRIPT_DIR}/setup-common.sh"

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
  sudo ./scripts/setup.sh --non-interactive
  sudo ./scripts/setup.sh -y --scan-dirs "~/Code,~/work" --tld internal
EOF
}

parse_setup_args "$@"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run this script with pkexec or sudo: pkexec $0" >&2
  exit 1
fi

REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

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

NODE_BIN="$(run_as_user bash -lc 'command -v node' || command -v node || true)"
prompt_setup_options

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
  *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*|*" nobara "*|*" ultramarine "*) DISTRO_FAMILY="fedora" ;;
  *" ubuntu "*|*" debian "*|*" pop "*|*" linuxmint "*|*" elementary "*) DISTRO_FAMILY="debian" ;;
  *" arch "*|*" manjaro "*|*" endeavouros "*|*" cachyos "*|*" garuda "*) DISTRO_FAMILY="arch" ;;
  *" opensuse"*|*" suse "*) DISTRO_FAMILY="suse" ;;
esac

echo "==> Detected ${DISTRO_PRETTY} (id=${DISTRO_ID:-unknown}, version=${DISTRO_VERSION_ID:-rolling})"
echo "==> Configuring *.${VHOST_TLD} with workspace dirs: ${SELECTED_DIRS_RAW}"

CA_ANCHOR_PATH=""
CA_UPDATE_CMD=()
INSTALLED_DNSMASQ=0

install_packages() {
  local -a pkgs=()
  local nss_pkg=""
  case "${DISTRO_FAMILY}" in
    fedora) CA_ANCHOR_PATH="/etc/pki/ca-trust/source/anchors/vhost-caddy-local-ca.crt"; CA_UPDATE_CMD=(update-ca-trust extract); nss_pkg="nss-tools" ;;
    debian) CA_ANCHOR_PATH="/usr/local/share/ca-certificates/vhost-caddy-local-ca.crt"; CA_UPDATE_CMD=(update-ca-certificates); nss_pkg="libnss3-tools" ;;
    arch)   CA_ANCHOR_PATH="/etc/ca-trust/source/anchors/vhost-caddy-local-ca.crt"; CA_UPDATE_CMD=(update-ca-trust extract); nss_pkg="nss" ;;
    suse)   CA_ANCHOR_PATH="/etc/pki/trust/anchors/vhost-caddy-local-ca.crt"; CA_UPDATE_CMD=(update-ca-certificates); nss_pkg="mozilla-nss-tools" ;;
    *)
      echo "ERROR: Unsupported distribution: ${DISTRO_PRETTY} (id=${DISTRO_ID:-unknown}, version=${DISTRO_VERSION_ID:-unknown})." >&2
      echo "       See the manual Linux setup blueprint in ${REPO_DIR}/README.md." >&2
      exit 1
      ;;
  esac

  command -v caddy >/dev/null 2>&1 || pkgs+=(caddy)
  command -v certutil >/dev/null 2>&1 || pkgs+=("${nss_pkg}")
  if ! command -v dnsmasq >/dev/null 2>&1; then
    pkgs+=(dnsmasq)
    [[ "${DISTRO_FAMILY}" == "debian" ]] && INSTALLED_DNSMASQ=1
  fi
  command -v curl >/dev/null 2>&1 || pkgs+=(curl)

  if [[ ${#pkgs[@]} -eq 0 ]]; then
    echo "    Required packages are already installed."
    return
  fi

  case "${DISTRO_FAMILY}" in
    fedora)
      if ! command -v caddy >/dev/null 2>&1 && ! dnf -q list --available caddy >/dev/null 2>&1; then
        echo "ERROR: 'caddy' is not available in your default dnf repositories (${DISTRO_PRETTY})." >&2
        echo "       Install Caddy manually (no third-party repo is added automatically), then re-run $0." >&2
        exit 1
      fi
      dnf install -y "${pkgs[@]}"
      ;;
    debian)
      apt-get update
      if ! command -v caddy >/dev/null 2>&1 && ! apt-cache show caddy >/dev/null 2>&1; then
        echo "ERROR: 'caddy' is not available in your default apt repositories (${DISTRO_PRETTY})." >&2
        echo "       Install Caddy manually (e.g. from the official Caddy repo), then re-run $0." >&2
        exit 1
      fi
      DEBIAN_FRONTEND=noninteractive apt-get install -y "${pkgs[@]}"
      ;;
    arch)
      pacman -Sy --needed --noconfirm "${pkgs[@]}"
      ;;
    suse)
      zypper --non-interactive install "${pkgs[@]}"
      ;;
  esac
}

echo "==> Installing required packages from default distro repositories..."
install_packages

# Avoid port 53 / 80 / 443 conflicts with default system services.
if [[ "${INSTALLED_DNSMASQ}" -eq 1 ]] && systemctl list-unit-files dnsmasq.service >/dev/null 2>&1; then
  systemctl disable --now dnsmasq.service >/dev/null 2>&1 || true
fi
if systemctl list-unit-files caddy.service >/dev/null 2>&1; then
  systemctl disable --now caddy.service >/dev/null 2>&1 || true
fi

DNSMASQ_BIN="$(command -v dnsmasq)"
DNSMASQ_USER="nobody"
id -u dnsmasq >/dev/null 2>&1 && DNSMASQ_USER="dnsmasq"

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
  NM_ARGS=(
    ipv4.method manual
    ipv4.addresses "${GLOBAL_DNS_IP}/32"
    ipv4.dns "${GLOBAL_DNS_IP}"
    ipv4.dns-search "~${VHOST_TLD}"
    ipv4.never-default yes
    ipv6.method disabled
    connection.autoconnect yes
  )
  if nmcli connection show test-tld-dns >/dev/null 2>&1; then
    nmcli connection modify test-tld-dns "${NM_ARGS[@]}"
  else
    nmcli connection add type dummy con-name test-tld-dns ifname testdns0 "${NM_ARGS[@]}"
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
write_vhost_configs

CADDY_BIN="$(command -v caddy)"
[[ -z "${NODE_BIN}" ]] && NODE_BIN="${TARGET_HOME}/.local/share/pnpm/bin/node"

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
run_as_user systemctl --user enable --now vhost-dashboard.service vhost-caddy.service
run_as_user systemctl --user restart vhost-dashboard.service vhost-caddy.service

wait_for_caddy_admin

CA_CERT="${TARGET_HOME}/.local/share/caddy/pki/authorities/local/root.crt"
if [[ ! -f "${CA_CERT}" && -x "${NODE_BIN}" ]]; then
  mkdir -p "$(dirname "${CA_CERT}")"
  "${NODE_BIN}" -e '
    const fs = require("fs");
    fetch("http://localhost:2019/pki/ca/local")
      .then((r) => r.json())
      .then((d) => { if (!d.root_certificate) process.exit(1); fs.writeFileSync(process.argv[1], d.root_certificate); })
      .catch(() => process.exit(1));
  ' "${CA_CERT}" || true
  chown -R "${TARGET_USER}:${TARGET_GID}" "${TARGET_HOME}/.local/share/caddy" || true
fi

if [[ -f "${CA_CERT}" ]]; then
  echo "==> Installing Caddy local CA into system and browser trust stores..."
  install -m 0644 "${CA_CERT}" "${CA_ANCHOR_PATH}"
  "${CA_UPDATE_CMD[@]}"

  NSSDB="${TARGET_HOME}/.pki/nssdb"
  mkdir -p "${NSSDB}"
  chown "${TARGET_USER}:${TARGET_GID}" "${NSSDB}"
  [[ ! -f "${NSSDB}/cert9.db" ]] && run_as_user certutil -d "sql:${NSSDB}" -N --empty-password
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
[[ -x "${TARGET_HOME}/.local/bin/vhost" ]] && run_as_user "${TARGET_HOME}/.local/bin/vhost" doctor || true
