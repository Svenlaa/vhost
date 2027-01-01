# vhost — Agent Guidelines

- Prefer Node ≥ 26 built-ins over adding npm dependencies where practical (`git clone` → `./scripts/setup.sh` works without `npm install`).
- Run `scripts/setup.sh` with `pkexec` in desktop sessions (`sudo` when headless); never silently add third-party package repos (COPR, PPAs, external apt/dnf/zypper repos) without explicit user consent.
- Keep commits atomic per feature; never commit or push exploratory or unrequested work.
- After editing `src/` or `web/`, run `npm test`, restart `vhost-dashboard.service` (`systemctl --user restart vhost-dashboard.service`), and verify `vhost doctor`.
- Dashboard style: Catppuccin Latte (light) & Mocha (dark), Noto Sans + JetBrains Mono, frameless real favicons, native `<dialog>`/`popover`.
- Tests must isolate side effects (`vhostsFile`, `configFile`, `systemdUserDir`, `runner`, `serviceManager`, `tld`) and never touch `~/.config/vhost/` or real `systemctl --user`.
- Single source of truth for frameworks: `FRAMEWORK_SPECS` in `src/drivers.js` (plus `itemVisual()` in `web/app.js` and `.tone-<name>` in `web/app.css`).
