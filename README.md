# vhost

Local `.test` wildcard domains, Caddy virtual hosts, trusted local HTTPS, and a clean web dashboard (`https://vhost.test`) for Linux.

Zero runtime dependencies (Node.js ≥ 18). Zero PHP assumptions. Works out of the box with static builds, Astro (prod-first `dist/` with clean URLs), Nuxt, Next.js, SvelteKit, Vite, and arbitrary localhost ports/URLs.

---

## Quick Start

```sh
git clone https://github.com/Svenlaa/vhost.git
cd vhost
pkexec ./scripts/setup.sh   # or: sudo ./scripts/setup.sh
```

`scripts/setup.sh` reads `/etc/os-release` to detect your distro and version automatically (**Fedora / RHEL**, **Ubuntu / Debian**, **Arch**, and **openSUSE**), using **only official default distro repositories** (no third-party repos are ever added automatically). It is idempotent and:
1. Installs `caddy`, `dnsmasq`, `nss-tools` (`libnss3-tools` / `nss` / `mozilla-nss-tools`), and `curl` if missing, and disables any conflicting system `caddy.service` (or default `dnsmasq.service` on Debian/Ubuntu if newly installed).
2. Persists `net.ipv4.ip_unprivileged_port_start=80` in `/etc/sysctl.d/99-vhost-ports.conf`.
3. Creates and enables `dnsmasq-test-tld.service` listening on `127.0.0.2:53` and `198.18.53.1:53` resolving `*.test` → `127.0.0.1` and `::1`.
4. Routes only `~test` queries to `198.18.53.1` via NetworkManager (`test-tld-dns` / `testdns0`, `autoconnect=yes`) or `systemd-networkd` (`99-vhost-testdns.{netdev,network}`).
5. Symlinks `bin/vhost` → `~/.local/bin/vhost`.
6. Creates `~/.config/vhost/Caddyfile` (routing `https://vhost.test` → `127.0.0.1:2026` and importing `~/.config/vhost/vhosts.caddy`) and enables user services `vhost-dashboard.service` and `vhost-caddy.service`.
7. Trusts Caddy's local root CA in your distro's system trust store, Chromium/Chrome NSS DB (`~/.pki/nssdb`), and any Firefox profiles.

> **Note:** On older Ubuntu/Debian/RHEL releases where `caddy` is not shipped in the default repos, `setup.sh` stops cleanly and asks you to install Caddy manually rather than adding a third-party repository behind your back.

After setup finishes, run:

```sh
vhost doctor
```

All checks should pass, and the dashboard will be live at **https://vhost.test**.

> **Tip:** Make sure `~/.local/bin` is on your `PATH`.

---

## Manual Setup Blueprint (Other Distros)

If your distro isn't handled by `scripts/setup.sh` (or an AI agent is configuring it manually), replicate these 5 building blocks:

1. **Install packages**: `caddy`, `dnsmasq`, and `nss-tools` (`libnss3-tools` on Debian/Ubuntu, `nss` on Arch). Disable the system `caddy.service` so the user-space Caddy can bind ports `80`/`443` and serve files inside `$HOME` without permission issues.
2. **Allow unprivileged ports 80/443**:
   ```sh
   echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/99-vhost-ports.conf
   sudo sysctl -w net.ipv4.ip_unprivileged_port_start=80
   ```
3. **Configure wildcard `*.test` DNS**:
   - Run `/usr/bin/dnsmasq --keep-in-foreground --conf-file=/dev/null --port=53 --listen-address=127.0.0.2 --listen-address=198.18.53.1 --bind-dynamic --no-resolv --no-hosts --domain-needed --bogus-priv --address=/.test/127.0.0.1 --address=/.test/::1 --user=dnsmasq` as a systemd service.
   - Route only `~test` to `198.18.53.1` (a global-scope IP, **not** link-local `169.254.x.x`, so `systemd-resolved` keeps `Current Scopes: DNS` active). On NetworkManager, create a dummy connection (`testdns0`, `198.18.53.1/32`, `ipv4.dns 198.18.53.1`, `ipv4.dns-search "~test"`, `ipv4.never-default yes`).
4. **Wire CLI + user systemd units**:
   - Symlink `<repo>/bin/vhost` → `~/.local/bin/vhost`.
   - Write `~/.config/vhost/Caddyfile` with `admin localhost:2019`, `local_certs`, `https://vhost.test { tls internal; reverse_proxy 127.0.0.1:2026 }`, `http://vhost.test { redir https://{host}{uri} permanent }`, and `import ~/.config/vhost/vhosts.caddy`.
   - Create and enable `~/.config/systemd/user/vhost-dashboard.service` (`<node> <repo>/bin/vhost dashboard`) and `~/.config/systemd/user/vhost-caddy.service` (`caddy run --environ --config %h/.config/vhost/Caddyfile`).
5. **Trust Caddy's local root CA**:
   - Generate/locate `~/.local/share/caddy/pki/authorities/local/root.crt` (trigger with `curl -sf http://localhost:2019/pki/ca/local`).
   - Install it with `0644` permissions into the system trust anchor (`/usr/local/share/ca-certificates/vhost-caddy-local-ca.crt` + `update-ca-certificates` on Debian/Ubuntu; `/etc/ca-trust/source/anchors/` + `update-ca-trust extract` on Arch/Fedora).
   - Import into `~/.pki/nssdb` (and any Firefox `cert9.db` profiles) using `certutil`.

Verify everything with `vhost doctor` (all 10 checks should be green).

---

## Configuration

User preferences live in `~/.config/vhost/config.json` and can be edited either directly or from **Settings…** (inside the `⋯` menu on `https://vhost.test`). Changes take effect immediately without restarting.

```json
{
  "scanDirs": ["~/dev", "~/Projects"],
  "launchers": {
    "ide": "",
    "terminal": "",
    "files": "",
    "agy": ""
  }
}
```

- **`scanDirs`**: directories scanned one level deep for projects (supports `~`). If you keep repos in `~/Code`, `~/workspace`, or `~/src`, change it here.
- **`launchers`**: leave blank to auto-detect, or set a single executable name/path (no shell syntax). Unavailable launchers are automatically hidden in the dashboard.
  - **IDE**: `agy-ide`, `code`, `cursor`, `zed`, `codium`, `subl`
  - **Terminal**: `ghostty`, `ptyxis`, `kitty`, `alacritty`, `gnome-terminal`, `konsole`, `xfce4-terminal`
  - **Files**: `xdg-open`, `nautilus`, `dolphin`, `thunar`, `nemo`
  - **Antigravity App**: `~/Applications/antigravity_app.appimage`, `antigravity-app`

---

## Web Dashboard (`https://vhost.test`)

A Catppuccin (Latte light / Mocha dark), Noto Sans dashboard served locally from `127.0.0.1:2026` through Caddy:

- **Keyboard-first**: press `/` or `Ctrl+K` to search, `↑`/`↓` to select, `↵` to open (site URL for linked sites, IDE for projects), `⇧↵` to open in Antigravity App (when installed), `Esc` to clear.
- **Purpose-driven layout**:
  - **Linked Sites**: active `.test` sites with live proxy status (`● Live :PORT` / `Offline :PORT`), full left-side clickable row (`_blank`), and `⋯` menu (`Terminal`, `Copy URL`, `Configure…`, `Switch to HTTP / Enable HTTPS`, `Unlink`).
  - **Web Apps Ready to Link**: unlinked web projects sorted with running dev servers first and a one-click **Link** button.
  - **Other Projects**: accurately classified non-web repos (`Android`, `Extension`, `Userscript`, `CLI Tool`, `Dashboard`).
- **In-place edit & rename**: clicking **Configure…** on a linked site edits or renames it atomically via `PUT /api/sites/:name` without creating duplicates.
- **Real favicons**: automatically discovered in order from (1) extension/web manifests, (2) HTML `<link rel="icon">`, (3) bounded scored directory scan, and (4) Android adaptive icon XML (`ic_launcher.xml` rendered to sandboxed SVG) or mipmap rasters. Falls back cleanly to a tinted SVG icon when none exists.

---

## CLI Usage

```sh
vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--root <dir>] [--insecure] [--preserve-host]
vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]
vhost unlink [site-name]
vhost secure [site-name]
vhost unsecure [site-name]
vhost restart
vhost list [directory] [--json]
vhost info [--json]
vhost prune [--json]
vhost doctor [--json]
vhost dashboard [--port <port>] [--open]
vhost setup
```

### Examples

```sh
# Inside a Nuxt/Next/Vite/Astro project (auto-detects driver & port or static dist/)
vhost link

# Force static build directory instead of proxying
vhost link --static

# Proxy any port or URL directly
vhost proxy api 8080
vhost link my-app 5173

# Serve a static folder without HTTPS
vhost link docs ./docs --static --insecure

# Open the dashboard (uses https://vhost.test when healthy, else http://127.0.0.1:2026)
vhost dashboard --open
```

---

## How Drivers Work

When linking a directory without `--proxy`, `--port`, or `--static`:

1. **`astro`**: prefers a static production build (`dist/index.html` without `dist/server/entry.mjs`) with clean-URL `.html` resolution and `404.html` fallback; otherwise proxies `localhost:<port>` (default `4321`).
2. **`nuxt`** / **`next`**: proxy `localhost:<port>` (default `3000`).
3. **`sveltekit`** / **`vite`**: proxy `localhost:<port>` (default `5173`).
4. **`static-public`** / **`static-dist`** / **`static`**: serves static files with `zstd`/`gzip` compression, `try_files {path}.html {path} {path}/index.html`, and `404.html` handling.

For `localhost` proxy upstreams, Caddy automatically:
- Tries both `127.0.0.1:<port>` and `[::1]:<port>` (handles Node IPv6-only listeners).
- Rewrites `Host` to `localhost:<port>` so Vite/Nuxt dev servers don't return `403 Forbidden` (pass `--preserve-host` to keep the `.test` `Host` header).

---

## Environment Overrides

```sh
VHOST_CONFIG_FILE=/path/to/config.json
VHOST_SCAN_DIRS=~/code:~/work
VHOST_VHOSTS_FILE=/path/to/vhosts.caddy
VHOST_CADDYFILE=/path/to/Caddyfile
VHOST_RELOAD_CMD="caddy reload --config /path/to/Caddyfile"
VHOST_RESTART_CMD="systemctl --user restart vhost-caddy.service"
```

---

## Development & Tests

```sh
npm test
```

*(Note: `vhost doctor` checks Caddy's admin API with `node:http` instead of `fetch()` because Node's `fetch()` sends `Sec-Fetch-Mode: cors`, which Caddy's admin API rejects with HTTP 403.)*
