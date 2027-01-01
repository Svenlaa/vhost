# Shared helpers sourced by scripts/setup.sh and scripts/setup-macos.sh

NON_INTERACTIVE=0
CLI_SCAN_DIRS=""
CLI_TLD=""

parse_setup_args() {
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
}

normalize_tld() {
  printf '%s' "$1" \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^\.*//' -e 's/\.*$//' \
    | tr '[:upper:]' '[:lower:]'
}

validate_tld() {
  [[ -n "$1" && "$1" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*$ ]]
}

prompt_setup_options() {
  VHOST_CONFIG_DIR="${TARGET_HOME}/.config/vhost"
  VHOST_CONFIG_FILE="${VHOST_CONFIG_DIR}/config.json"
  local detected_dirs=""
  local detected_tld="test"

  if [[ -f "${VHOST_CONFIG_FILE}" && -n "${NODE_BIN:-}" ]]; then
    local existing_line
    existing_line="$("${NODE_BIN}" -e '
      const fs = require("fs");
      try {
        const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const dirs = Array.isArray(cfg.scanDirs) ? cfg.scanDirs.join(",") : "";
        const tld = typeof cfg.tld === "string" ? cfg.tld.trim() : "";
        console.log(`${dirs}\t${tld}`);
      } catch {}
    ' "${VHOST_CONFIG_FILE}" 2>/dev/null || true)"
    local existing_dirs="${existing_line%%$'\t'*}"
    local existing_tld="${existing_line#*$'\t'}"
    [[ -n "${existing_dirs}" ]] && detected_dirs="${existing_dirs}"
    [[ -n "${existing_tld}" && "${existing_line}" == *$'\t'* ]] && detected_tld="$(normalize_tld "${existing_tld}")"
  fi

  if [[ -z "${detected_dirs}" ]]; then
    local found_dirs=()
    local candidate
    for candidate in dev Projects Code code workspace src repos; do
      [[ -d "${TARGET_HOME}/${candidate}" ]] && found_dirs+=("~/${candidate}")
    done
    [[ ${#found_dirs[@]} -eq 0 ]] && found_dirs=("~/dev" "~/Projects")
    detected_dirs="$(IFS=,; echo "${found_dirs[*]}")"
  fi

  SELECTED_DIRS_RAW="${CLI_SCAN_DIRS:-${detected_dirs}}"
  local selected_tld_raw="${CLI_TLD:-${detected_tld}}"

  if [[ "${NON_INTERACTIVE}" -eq 0 && -t 0 ]]; then
    echo ""
    echo "==> Workspace directories"
    if [[ -z "${CLI_SCAN_DIRS}" ]]; then
      echo "    Detected: ${detected_dirs}"
      local reply_dirs=""
      read -r -p "    Press Enter to accept, or enter comma-separated paths: " reply_dirs
      [[ -n "${reply_dirs}" ]] && SELECTED_DIRS_RAW="${reply_dirs}"
    else
      echo "    Using --scan-dirs: ${CLI_SCAN_DIRS}"
    fi

    echo ""
    echo "==> Local domain TLD"
    if [[ -z "${CLI_TLD}" ]]; then
      while true; do
        echo "    Recommended: .${detected_tld} (RFC 6761 reserved for local dev)"
        local reply_tld=""
        read -r -p "    Press Enter to use \".${detected_tld}\", or enter a custom TLD: " reply_tld
        local candidate_tld
        candidate_tld="$(normalize_tld "${reply_tld:-${detected_tld}}")"
        if ! validate_tld "${candidate_tld}"; then
          echo "    Invalid TLD \"${candidate_tld}\". Use letters, numbers, and hyphens (e.g. test, internal)."
          continue
        fi
        if [[ "${candidate_tld}" == "local" || "${candidate_tld}" == "dev" || "${candidate_tld}" == "app" ]]; then
          local confirm_tld=""
          read -r -p "    WARNING: .${candidate_tld} conflicts with mDNS/HSTS in browsers. Use it anyway? [y/N]: " confirm_tld
          [[ ! "${confirm_tld}" =~ ^[Yy]$ ]] && continue
        fi
        selected_tld_raw="${candidate_tld}"
        break
      done
    else
      echo "    Using --tld: .${CLI_TLD}"
    fi
    echo ""
  fi

  VHOST_TLD="$(normalize_tld "${selected_tld_raw}")"
  if ! validate_tld "${VHOST_TLD}"; then
    echo "ERROR: Invalid TLD \"${selected_tld_raw}\". Use letters, numbers, and hyphens (e.g. test, internal)." >&2
    exit 64
  fi
  DASHBOARD_HOST="vhost.${VHOST_TLD}"
}

write_vhost_configs() {
  if [[ -n "${NODE_BIN:-}" ]]; then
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
}

wait_for_caddy_admin() {
  echo "==> Waiting for Caddy admin API and local CA..."
  local _
  for _ in $(seq 1 30); do
    curl -sf http://localhost:2019/config/ >/dev/null 2>&1 && break
    sleep 0.5
  done
  curl -sf http://localhost:2019/pki/ca/local >/dev/null 2>&1 || true
  sleep 0.5
}
