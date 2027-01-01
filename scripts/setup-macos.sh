#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=setup-common.sh
source "${SCRIPT_DIR}/setup-common.sh"

print_help() {
  cat <<'EOF'
Usage: setup-macos.sh [options]

Set up local wildcard domains, Caddy, trusted local HTTPS, the vhost CLI,
and the web dashboard on macOS.

Run as your normal user (not with sudo); sudo is prompted only for
/etc/resolver, dnsmasq on port 53, and System Keychain CA trust.

Options:
  -y, --non-interactive   Accept auto-detected workspace dirs and TLD without prompting
      --scan-dirs <dirs>  Comma- or colon-separated workspace directories (e.g. "~/dev,~/Code")
      --tld <tld>         Local TLD to configure (default: test)
  -h, --help              Show this help message and exit

Examples:
  ./scripts/setup.sh
  ./scripts/setup.sh --non-interactive
  ./scripts/setup.sh -y --scan-dirs "~/Code,~/work" --tld internal
EOF
}

parse_setup_args "$@"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is for macOS only. On Linux, run: pkexec ./scripts/setup.sh" >&2
  exit 1
fi

if [[ "${EUID}" -eq 0 ]]; then
  echo "Please run this script as your normal user (not with sudo): $0" >&2
  echo "Homebrew refuses to run as root; sudo will be prompted only for system steps." >&2
  exit 1
fi

if ! command -v brew >/dev/null 2>&1; then
  echo "ERROR: Homebrew is required on macOS. Install it from https://brew.sh and re-run $0." >&2
  exit 1
fi

REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TARGET_HOME="${HOME}"
TARGET_UID="$(id -u)"
BREW_PREFIX="$(brew --prefix)"
export PATH="${BREW_PREFIX}/bin:${BREW_PREFIX}/sbin:${PATH}"

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "ERROR: Node.js (>= 26) is required. Install it (e.g. brew install node) and re-run $0." >&2
  exit 1
fi

prompt_setup_options

MACOS_VER="$(sw_vers -productVersion 2>/dev/null || echo unknown)"
echo "==> Detected macOS ${MACOS_VER} (Homebrew prefix: ${BREW_PREFIX})"
echo "==> Configuring *.${VHOST_TLD} with workspace dirs: ${SELECTED_DIRS_RAW}"

echo "==> Installing required packages via Homebrew..."
BREW_PKGS=()
command -v caddy >/dev/null 2>&1 || BREW_PKGS+=(caddy)
command -v dnsmasq >/dev/null 2>&1 || BREW_PKGS+=(dnsmasq)
if [[ ${#BREW_PKGS[@]} -gt 0 ]]; then
  brew install "${BREW_PKGS[@]}"
else
  echo "    caddy and dnsmasq are already installed."
fi

brew services stop caddy >/dev/null 2>&1 || true

echo "==> Configuring dnsmasq wildcard DNS for *.${VHOST_TLD}..."
DNSMASQ_CONF="${BREW_PREFIX}/etc/dnsmasq.conf"
DNSMASQ_D="${BREW_PREFIX}/etc/dnsmasq.d"
mkdir -p "${DNSMASQ_D}"

CONF_DIR_LINE="conf-dir=${DNSMASQ_D}/,*.conf"
if [[ ! -f "${DNSMASQ_CONF}" ]]; then
  printf '%s\n' "${CONF_DIR_LINE}" >"${DNSMASQ_CONF}"
elif ! grep -qF "${CONF_DIR_LINE}" "${DNSMASQ_CONF}"; then
  printf '\n%s\n' "${CONF_DIR_LINE}" >>"${DNSMASQ_CONF}"
fi

cat >"${DNSMASQ_D}/vhost.conf" <<EOF
# Managed by vhost setup-macos.sh
listen-address=127.0.0.1
address=/.${VHOST_TLD}/127.0.0.1
address=/.${VHOST_TLD}/::1
EOF

echo "==> Starting dnsmasq service and configuring /etc/resolver/${VHOST_TLD} (sudo required)..."
sudo brew services restart dnsmasq
sudo mkdir -p /etc/resolver
printf 'nameserver 127.0.0.1\n' | sudo tee "/etc/resolver/${VHOST_TLD}" >/dev/null
sudo dscacheutil -flushcache >/dev/null 2>&1 || true
sudo killall -HUP mDNSResponder >/dev/null 2>&1 || true

echo "==> Setting up user config, Caddyfile, and LaunchAgents..."
LAUNCH_AGENTS_DIR="${TARGET_HOME}/Library/LaunchAgents"
LOGS_DIR="${TARGET_HOME}/Library/Logs/vhost"
mkdir -p "${VHOST_CONFIG_DIR}" "${LAUNCH_AGENTS_DIR}" "${LOGS_DIR}"
write_vhost_configs

CADDY_BIN="$(command -v caddy)"
AGENT_PATH="$(dirname "${NODE_BIN}"):${TARGET_HOME}/.local/bin:${BREW_PREFIX}/bin:/usr/local/bin:/usr/bin:/bin"

echo "==> Linking vhost CLI into ~/.local/bin..."
chmod +x "${REPO_DIR}/bin/vhost"
mkdir -p "${TARGET_HOME}/.local/bin"
ln -sfn "${REPO_DIR}/bin/vhost" "${TARGET_HOME}/.local/bin/vhost"

write_launch_agent() {
  local label="$1"
  shift
  local plist="${LAUNCH_AGENTS_DIR}/${label}.plist"
  local args_xml=""
  local arg
  for arg in "$@"; do
    args_xml+="    <string>${arg}</string>"$'\n'
  done

  cat >"${plist}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args_xml%$'\n'}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${AGENT_PATH}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${LOGS_DIR}/${label}.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/${label}.log</string>
</dict>
</plist>
EOF

  launchctl bootout "gui/${TARGET_UID}/${label}" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${TARGET_UID}" "${plist}"
  launchctl kickstart -k "gui/${TARGET_UID}/${label}"
}

write_launch_agent "dev.vhost.dashboard" "${NODE_BIN}" "${REPO_DIR}/bin/vhost" "dashboard"
write_launch_agent "dev.vhost.caddy" "${CADDY_BIN}" "run" "--environ" "--config" "${VHOST_CONFIG_DIR}/Caddyfile"

wait_for_caddy_admin

CA_CERT="${TARGET_HOME}/Library/Application Support/Caddy/pki/authorities/local/root.crt"
if [[ -f "${CA_CERT}" ]]; then
  echo "==> Installing Caddy local CA into macOS System Keychain (sudo required)..."
  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${CA_CERT}"
else
  echo "WARNING: Could not locate Caddy root CA at ${CA_CERT}." >&2
  echo "         You can trust it later with: caddy trust" >&2
fi

case ":${PATH}:" in
  *":${TARGET_HOME}/.local/bin:"*) ;;
  *)
    echo ""
    echo "NOTE: Add ~/.local/bin to your PATH to run 'vhost' directly:"
    echo "      echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc"
    ;;
esac

echo ""
echo "==> Setup complete! Open https://${DASHBOARD_HOST} — running vhost doctor..."
[[ -x "${TARGET_HOME}/.local/bin/vhost" ]] && "${TARGET_HOME}/.local/bin/vhost" doctor || true
