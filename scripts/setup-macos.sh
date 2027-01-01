#!/usr/bin/env bash
set -euo pipefail

NON_INTERACTIVE=0
CLI_SCAN_DIRS=""
CLI_TLD=""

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

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is for macOS only. On Linux, run: pkexec ./scripts/setup.sh" >&2
  exit 1
fi

if [[ "${EUID}" -eq 0 ]]; then
  echo "Please run this script as your normal user (not with sudo): $0" >&2
  echo "Homebrew refuses to run as root; sudo will be prompted only for system steps." >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_HOME="${HOME}"
TARGET_UID="$(id -u)"

normalize_tld() {
  local raw="$1"
  raw="$(printf '%s' "${raw}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^\.*//' -e 's/\.*$//' | tr '[:upper:]' '[:lower:]')"
  printf '%s' "${raw}"
}

validate_tld() {
  local val="$1"
  [[ -n "${val}" && "${val}" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*$ ]]
}

if ! command -v brew >/dev/null 2>&1; then
  echo "ERROR: Homebrew is required on macOS. Install it from https://brew.sh and re-run $0." >&2
  exit 1
fi

BREW_PREFIX="$(brew --prefix)"
export PATH="${BREW_PREFIX}/bin:${BREW_PREFIX}/sbin:${PATH}"

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "ERROR: Node.js (>= 26) is required. Install it (e.g. brew install node) and re-run $0." >&2
  exit 1
fi

VHOST_CONFIG_DIR="${TARGET_HOME}/.config/vhost"
VHOST_CONFIG_FILE="${VHOST_CONFIG_DIR}/config.json"
DETECTED_DIRS_CSV=""
DETECTED_TLD="test"

if [[ -f "${VHOST_CONFIG_FILE}" ]]; then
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

VHOST_TLD="$(normalize_tld "${SELECTED_TLD_RAW}")"
if ! validate_tld "${VHOST_TLD}"; then
  echo "ERROR: Invalid TLD \"${SELECTED_TLD_RAW}\". Use letters, numbers, and hyphens (e.g. test, internal)." >&2
  exit 64
fi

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

# Stop Homebrew's default caddy service if running so it does not conflict with dev.vhost.caddy.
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
NODE_DIR="$(dirname "${NODE_BIN}")"
AGENT_PATH="${NODE_DIR}:${TARGET_HOME}/.local/bin:${BREW_PREFIX}/bin:/usr/local/bin:/usr/bin:/bin"

echo "==> Linking vhost CLI into ~/.local/bin..."
chmod +x "${REPO_DIR}/bin/vhost"
mkdir -p "${TARGET_HOME}/.local/bin"
ln -sfn "${REPO_DIR}/bin/vhost" "${TARGET_HOME}/.local/bin/vhost"

DASHBOARD_PLIST="${LAUNCH_AGENTS_DIR}/dev.vhost.dashboard.plist"
cat >"${DASHBOARD_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.vhost.dashboard</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/bin/vhost</string>
    <string>dashboard</string>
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
  <string>${LOGS_DIR}/dev.vhost.dashboard.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/dev.vhost.dashboard.log</string>
</dict>
</plist>
EOF

CADDY_PLIST="${LAUNCH_AGENTS_DIR}/dev.vhost.caddy.plist"
cat >"${CADDY_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.vhost.caddy</string>
  <key>ProgramArguments</key>
  <array>
    <string>${CADDY_BIN}</string>
    <string>run</string>
    <string>--environ</string>
    <string>--config</string>
    <string>${VHOST_CONFIG_DIR}/Caddyfile</string>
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
  <string>${LOGS_DIR}/dev.vhost.caddy.log</string>
  <key>StandardErrorPath</key>
  <string>${LOGS_DIR}/dev.vhost.caddy.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/${TARGET_UID}/dev.vhost.dashboard" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${TARGET_UID}" "${DASHBOARD_PLIST}"
launchctl kickstart -k "gui/${TARGET_UID}/dev.vhost.dashboard"

launchctl bootout "gui/${TARGET_UID}/dev.vhost.caddy" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${TARGET_UID}" "${CADDY_PLIST}"
launchctl kickstart -k "gui/${TARGET_UID}/dev.vhost.caddy"

echo "==> Waiting for Caddy admin API and local CA..."
CA_CERT="${TARGET_HOME}/Library/Application Support/Caddy/pki/authorities/local/root.crt"
for _ in $(seq 1 30); do
  if curl -sf http://localhost:2019/config/ >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

# Trigger PKI CA generation if not already created.
curl -sf http://localhost:2019/pki/ca/local >/dev/null 2>&1 || true
sleep 0.5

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
if [[ -x "${TARGET_HOME}/.local/bin/vhost" ]]; then
  "${TARGET_HOME}/.local/bin/vhost" doctor || true
fi
