# vhost — Agent Guidelines

- Zero runtime npm dependencies (Node ≥ 24 built-ins only); `git clone` → `./scripts/setup.sh` must work without `npm install`.
- When running `scripts/setup.sh` from an agent, use `pkexec` (not `sudo`); never add COPR or third-party package repos.
- Keep commits atomic per feature; never commit or push exploratory or unrequested work.
- After editing `src/` or `web/`, run `npm test`, restart `vhost-dashboard.service` (`systemctl --user restart vhost-dashboard.service`), and verify `vhost doctor`.
- Dashboard design: Catppuccin Latte (light) & Mocha (dark), Noto Sans + JetBrains Mono, calm uncluttered rows, frameless real favicons, native `<dialog>`/`popover`, same-tab local site navigation.
- Tests must isolate all side effects (`vhostsFile`, `configFile`, `systemdUserDir`, `runner`, `ssrManager`) and never touch `~/.config/vhost/` or real `systemctl --user`.
- Single source of truth for frameworks: add or modify drivers in `FRAMEWORK_SPECS` inside `src/drivers.js` (and add a `case` in `itemVisual()` in `web/app.js`).
