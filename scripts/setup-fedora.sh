#!/usr/bin/env bash
set -euo pipefail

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

echo "==> Installing Caddy and nss-tools (if missing)..."
PACKAGES=()
command -v caddy >/dev/null 2>&1 || PACKAGES+=(caddy)
command -v certutil >/dev/null 2>&1 || PACKAGES+=(nss-tools)
command -v dnsmasq >/dev/null 2>&1 || PACKAGES+=(dnsmasq)
if [[ ${#PACKAGES[@]} -gt 0 ]]; then
  dnf install -y "${PACKAGES[@]}"
else
  echo "    caddy, nss-tools, and dnsmasq are already installed."
fi

# Ensure the system caddy.service does not conflict with the user service.
if systemctl list-unit-files caddy.service >/dev/null 2>&1; then
  systemctl disable --now caddy.service >/dev/null 2>&1 || true
fi

echo "==> Allowing unprivileged processes to bind ports 80 and 443..."
cat >/etc/sysctl.d/99-vhost-ports.conf <<'EOF'
# Allow user-space Caddy (vhost-caddy.service) to bind ports 80 and 443.
net.ipv4.ip_unprivileged_port_start=80
EOF
sysctl -w net.ipv4.ip_unprivileged_port_start=80 >/dev/null

echo "==> Configuring dnsmasq wildcard DNS for *.test on 127.0.0.2 and 198.18.53.1..."
cat >/etc/systemd/system/dnsmasq-test-tld.service <<'EOF'
[Unit]
Description=Wildcard DNS resolver for *.test domains
After=network.target
Before=nss-lookup.target

[Service]
Type=simple
ExecStart=/usr/bin/dnsmasq --keep-in-foreground --conf-file=/dev/null --port=53 --listen-address=127.0.0.2 --listen-address=198.18.53.1 --bind-dynamic --no-resolv --no-hosts --domain-needed --bogus-priv --address=/.test/127.0.0.1 --address=/.test/::1 --user=dnsmasq
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now dnsmasq-test-tld.service
systemctl restart dnsmasq-test-tld.service

echo "==> Routing ~test DNS queries via NetworkManager to 198.18.53.1..."
if nmcli connection show test-tld-dns >/dev/null 2>&1; then
  nmcli connection modify test-tld-dns \
    ipv4.method manual \
    ipv4.addresses 198.18.53.1/32 \
    ipv4.dns 198.18.53.1 \
    ipv4.dns-search "~test" \
    ipv4.never-default yes \
    ipv6.method disabled \
    connection.autoconnect yes
else
  nmcli connection add \
    type dummy \
    con-name test-tld-dns \
    ifname testdns0 \
    ipv4.method manual \
    ipv4.addresses 198.18.53.1/32 \
    ipv4.dns 198.18.53.1 \
    ipv4.dns-search "~test" \
    ipv4.never-default yes \
    ipv6.method disabled \
    connection.autoconnect yes
fi
nmcli connection down test-tld-dns >/dev/null 2>&1 || true
nmcli connection up test-tld-dns >/dev/null
resolvectl flush-caches >/dev/null 2>&1 || true

echo "==> Setting up user Caddy configuration and systemd user service..."
VHOST_CONFIG_DIR="${TARGET_HOME}/.config/vhost"
SYSTEMD_USER_DIR="${TARGET_HOME}/.config/systemd/user"
mkdir -p "${VHOST_CONFIG_DIR}" "${SYSTEMD_USER_DIR}"

if [[ ! -f "${VHOST_CONFIG_DIR}/Caddyfile" ]]; then
  cat >"${VHOST_CONFIG_DIR}/Caddyfile" <<EOF
{
    admin localhost:2019
    local_certs
}

https://vhost.test {
    tls internal
    reverse_proxy 127.0.0.1:2026
}

http://vhost.test {
    redir https://{host}{uri} permanent
}

import ${VHOST_CONFIG_DIR}/vhosts.caddy
EOF
elif ! grep -q "vhost.test" "${VHOST_CONFIG_DIR}/Caddyfile"; then
  cat >"${VHOST_CONFIG_DIR}/Caddyfile.tmp" <<EOF
{
    admin localhost:2019
    local_certs
}

https://vhost.test {
    tls internal
    reverse_proxy 127.0.0.1:2026
}

http://vhost.test {
    redir https://{host}{uri} permanent
}

import ${VHOST_CONFIG_DIR}/vhosts.caddy
EOF
  mv "${VHOST_CONFIG_DIR}/Caddyfile.tmp" "${VHOST_CONFIG_DIR}/Caddyfile"
fi

if [[ ! -f "${VHOST_CONFIG_DIR}/vhosts.caddy" ]]; then
  cat >"${VHOST_CONFIG_DIR}/vhosts.caddy" <<'EOF'
# Managed by vhost CLI. Do not edit inside # vhost:start / # vhost:end blocks.
EOF
fi

NODE_BIN="$(run_as_user bash -lc 'command -v node' || true)"
if [[ -z "${NODE_BIN}" ]]; then
  NODE_BIN="${TARGET_HOME}/.local/share/pnpm/bin/node"
fi

echo "==> Linking vhost CLI into ~/.local/bin..."
chmod +x "${REPO_DIR}/bin/vhost"
run_as_user mkdir -p "${TARGET_HOME}/.local/bin"
run_as_user ln -sfn "${REPO_DIR}/bin/vhost" "${TARGET_HOME}/.local/bin/vhost"

cat >"${SYSTEMD_USER_DIR}/vhost-dashboard.service" <<EOF
[Unit]
Description=vhost.test web dashboard
After=network.target

[Service]
Type=simple
Environment=PATH=%h/.local/share/pnpm/bin:%h/.local/bin:/usr/local/bin:/usr/bin
ExecStart=${NODE_BIN} ${REPO_DIR}/bin/vhost dashboard
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

cat >"${SYSTEMD_USER_DIR}/vhost-caddy.service" <<'EOF'
[Unit]
Description=Caddy web server for local .test vhosts
After=network-online.target

[Service]
Type=notify
ExecStart=/usr/bin/caddy run --environ --config %h/.config/vhost/Caddyfile
ExecReload=/usr/bin/caddy reload --config %h/.config/vhost/Caddyfile --force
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
  install -m 0644 "${CA_CERT}" /etc/pki/ca-trust/source/anchors/vhost-caddy-local-ca.crt
  update-ca-trust extract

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
echo "==> Setup complete! Running vhost doctor..."
if [[ -x "${TARGET_HOME}/.local/bin/vhost" ]]; then
  run_as_user "${TARGET_HOME}/.local/bin/vhost" doctor || true
fi
