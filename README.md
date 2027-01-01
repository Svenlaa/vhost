# vhost

Local `.test` wildcard domains with automatic HTTPS and a clean web dashboard (`https://vhost.test`) for Linux and macOS. Powered by **Caddy** and **Node.js ≥ 26**.

Works with static sites, Astro (`dist/` production builds with clean URLs), Nuxt, Next.js, SvelteKit, Vite, Node HTTP servers (Hono, Express, Fastify, Koa), and any local port or URL.

## Quick Start

### Linux

```sh
git clone https://github.com/Svenlaa/vhost.git
cd vhost
pkexec ./scripts/setup.sh
```

### macOS (Homebrew)

```sh
git clone https://github.com/Svenlaa/vhost.git
cd vhost
./scripts/setup.sh
```

`setup.sh` auto-detects your workspace directories (e.g. `~/dev`, `~/Projects`, `~/Code`) and suggests `.test` — just **press Enter** to accept, or type your own. For scripts or AI agents, pass `--non-interactive`:

```sh
# Linux:
pkexec ./scripts/setup.sh --non-interactive
# macOS (run as your normal user; sudo is prompted only for /etc/resolver, dnsmasq, and System Keychain):
./scripts/setup.sh --non-interactive --scan-dirs "~/Code,~/work" --tld internal
```

- **Linux**: detects your distro and version (**Fedora / RHEL**, **Ubuntu / Debian**, **Arch**, **openSUSE**), installs `caddy`, `dnsmasq`, and `nss-tools` from official default repositories only, configures wildcard DNS and trusted local HTTPS, symlinks `vhost` into `~/.local/bin`, and enables `systemd --user` services so everything comes back on reboot.
- **macOS**: installs `caddy` and `dnsmasq` via Homebrew, configures `/etc/resolver/<tld>`, trusts Caddy's local root CA in `/Library/Keychains/System.keychain`, symlinks `vhost` into `~/.local/bin`, and installs `launchd` LaunchAgents (`~/Library/LaunchAgents/dev.vhost.*.plist`) with logs in `~/Library/Logs/vhost/`.

Verify with:

```sh
vhost doctor
```

Then open **https://vhost.test**.

<details>
<summary>Manual setup (other Linux distros)</summary>

1. Install `caddy`, `dnsmasq`, `nss-tools` (`libnss3-tools` / `nss`), and `curl`. Disable the system `caddy.service` (and default `dnsmasq.service` if it binds port 53).
2. Allow unprivileged ports 80/443:
   ```sh
   echo 'net.ipv4.ip_unprivileged_port_start=80' | sudo tee /etc/sysctl.d/99-vhost-ports.conf
   sudo sysctl -w net.ipv4.ip_unprivileged_port_start=80
   ```
3. Run `dnsmasq` on `127.0.0.2:53` and `198.18.53.1:53` with `--bind-dynamic --no-resolv --no-hosts --address=/.test/127.0.0.1 --address=/.test/::1`, and route `~test` to global-scope `198.18.53.1` via NetworkManager (`testdns0`, `198.18.53.1/32`, `ipv4.dns-search "~test"`, `ipv4.never-default yes`) or `systemd-networkd`.
4. Symlink `bin/vhost` → `~/.local/bin/vhost`, configure `~/.config/vhost/Caddyfile` (routing `https://vhost.test` → `127.0.0.1:2026` and importing `~/.config/vhost/vhosts.caddy`), and enable user units `vhost-dashboard.service` and `vhost-caddy.service`.
5. Trust `~/.local/share/caddy/pki/authorities/local/root.crt` in your distro's CA store and `~/.pki/nssdb` (plus Firefox profiles via `certutil`).

</details>

## Dashboard (`https://vhost.test`)

- **Keyboard-first**: press `/` or `Ctrl+K` to search, `↑`/`↓` to select, `↵` to open (same tab; `Ctrl+↵` for a new tab), `⇧↵` for Antigravity App (when installed), `Esc` to clear.
- **Live status**: shows whether linked and unlinked dev servers are currently running (`● Live :PORT`).
- **Quick launchers**: open any project in your **IDE**, **Files**, **Terminal**, **Git repo**, or **Antigravity App**. Unavailable launchers are hidden automatically.
- **In-place editing**: **Configure…** edits or renames a linked site directly without creating duplicates.
- **Automatic favicons**: picks up icons from manifests, HTML `<link rel="icon">`, project directories, and Android adaptive launcher XML.

## Configuration

Edit `~/.config/vhost/config.json` or open **Settings…** from the `⋯` menu in the dashboard. Changes take effect immediately.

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

Leave launcher fields blank to auto-detect (Linux: `code`, `cursor`, `zed`, `codium`, `subl`, `agy-ide`; `ghostty`, `ptyxis`, `kitty`, `alacritty`, `gnome-terminal`, `konsole`, `xfce4-terminal`; `xdg-open`, `nautilus`, `dolphin`, `thunar`, `nemo`. macOS: CLI editors or `/Applications/*.app`, `Ghostty.app`/`iTerm.app`/`Warp.app`/`Terminal.app`, `open`).

## CLI Usage

```sh
vhost link [site-name] [target] [--port <port>] [--proxy <url|port>] [--static] [--service] [--root <dir>] [--insecure] [--preserve-host]
vhost proxy [site-name] <port|url> [--insecure] [--preserve-host]
vhost unlink [site-name]
vhost secure [site-name]
vhost unsecure [site-name]
vhost start [site-name]
vhost stop [site-name]
vhost restart [site-name]
vhost logs [site-name] [--lines <n>] [--follow]
vhost list [directory] [--json]
vhost info [--json]
vhost prune [--json]
vhost doctor [--json]
vhost dashboard [--port <port>] [--open]
vhost setup
```

### Examples

```sh
vhost link                       # Auto-detect project in current directory
vhost link --static              # Force static build directory
vhost proxy api 8080             # Proxy api.test -> localhost:8080
vhost link docs ./docs --static  # Serve a static folder
vhost dashboard --open           # Open https://vhost.test in your browser
```

### Auto-detected drivers

- **Nuxt**: runs `.output/server/index.mjs` as a managed `systemd --user` (Linux) or `launchd` (macOS) service (`nuxt build`), serves `.output/public` statically (`nuxt generate`), or proxies `localhost:3000`.
- **Next.js**: runs `.next/standalone/server.js` or `next start` (`.next/BUILD_ID`) as a managed service, serves `out/` statically (`output: 'export'`), or proxies `localhost:3000`.
- **Astro**: runs `dist/server/entry.mjs` as a managed service, serves `dist/` statically with clean URLs and `404.html`, or proxies `localhost:4321`.
- **SvelteKit**: runs `build/index.js` as a managed service (`adapter-node`, with `ORIGIN` set automatically), serves `build/` statically, or proxies `localhost:5173`.
- **Vite**: serves `dist/` statically with SPA `/index.html` fallback, or proxies `localhost:5173`.
- **Hono / Express / Fastify / Koa**: runs `package.json` `"start": "node <entry>"` (including native Node TypeScript like `node src/server.ts`) as a managed service when the entrypoint exists, or proxies `localhost:3000` (or the port from `scripts.dev`/`.env`). Passing `--service` also runs any plain Node.js project with a `"start": "node <entry>"` script as a managed service.

*(Managed services load `.env`/`.env.local`, bind a dedicated `127.0.0.1:4100+` port, and preserve the `.test` `Host` header. Pass `--service` to force a managed service, `--static` to force static output, or use `vhost start|stop|restart|logs [site-name]` and the dashboard `⋯` menu to manage services.)*

## Tests

```sh
npm test
```
