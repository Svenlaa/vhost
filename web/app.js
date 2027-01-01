const SVG_NS = 'http://www.w3.org/2000/svg';
const LAUNCHER_KEYS = ['ide', 'terminal', 'files', 'agy'];
const csrfToken = document.querySelector('meta[name="vhost-token"]')?.content ?? '';
const $ = (id) => document.getElementById(id);

const KIND_VISUALS = {
  dashboard: { icon: 'i-compass', tone: 'tone-dashboard' },
  extension: { icon: 'i-puzzle', tone: 'tone-extension' },
  android: { icon: 'i-android', tone: 'tone-android' },
  userscript: { icon: 'i-scroll', tone: 'tone-userscript' },
  cli: { icon: 'i-terminal', tone: 'tone-repo' },
  repo: { icon: 'i-folder', tone: 'tone-repo' },
};

const DRIVER_VISUALS = {
  nuxt: { icon: 'i-layers', tone: 'tone-nuxt' },
  astro: { icon: 'i-rocket', tone: 'tone-astro' },
  vite: { icon: 'i-zap', tone: 'tone-vite' },
  next: { icon: 'i-code', tone: 'tone-next' },
  sveltekit: { icon: 'i-zap', tone: 'tone-sveltekit' },
  hono: { icon: 'i-flame', tone: 'tone-hono' },
  express: { icon: 'i-server', tone: 'tone-express' },
  fastify: { icon: 'i-zap', tone: 'tone-fastify' },
  koa: { icon: 'i-server', tone: 'tone-koa' },
  service: { icon: 'i-server', tone: 'tone-proxy' },
  proxy: { icon: 'i-server', tone: 'tone-proxy' },
};

const GIT_PROVIDER_VISUALS = {
  github: { icon: 'i-git-github', label: 'GitHub' },
  gitlab: { icon: 'i-git-gitlab', label: 'GitLab' },
  bitbucket: { icon: 'i-git-bitbucket', label: 'Bitbucket' },
  codeberg: { icon: 'i-git-codeberg', label: 'Codeberg' },
  forgejo: { icon: 'i-git-forgejo', label: 'Forgejo' },
  gitea: { icon: 'i-git-gitea', label: 'Gitea' },
  sourcehut: { icon: 'i-git-sourcehut', label: 'SourceHut' },
  tangled: { icon: 'i-git-tangled', label: 'Tangled' },
};

const state = {
  tld: 'test',
  sites: [],
  projects: [],
  launchers: {},
  doctorSummary: { ok: false, passing: 0, total: 0 },
  setupCommand: 'vhost setup',
  query: '',
  selectedIndex: -1,
  visibleEntries: [],
  editingServerName: null,
};

setupCompatibilityFallbacks();
wireEvents();
loadState();

function setupCompatibilityFallbacks() {
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    document.addEventListener('click', (event) => {
      const btn = event.target.closest('button[commandfor][command]');
      const target = btn && $(btn.getAttribute('commandfor'));
      if (!target) {
        return;
      }
      const cmd = btn.getAttribute('command');
      if (cmd === 'show-modal') {
        target.showModal?.();
      } else if (cmd === 'close') {
        target.close?.();
      }
    });
  }

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      dialog.addEventListener('click', (event) => {
        if (event.target !== dialog) {
          return;
        }
        const r = dialog.getBoundingClientRect();
        const inside = r.top <= event.clientY && event.clientY <= r.bottom && r.left <= event.clientX && event.clientX <= r.right;
        if (!inside) {
          dialog.close();
        }
      });
    }
  }
}

function wireEvents() {
  const searchInput = $('search-input');
  searchInput.addEventListener('input', () => {
    state.query = searchInput.value.trim().toLowerCase();
    state.selectedIndex = state.query ? 0 : -1;
    render();
  });

  document.addEventListener('keydown', handleGlobalKeydown);
  attachPopoverPositioning($('header-menu'), $('header-menu-btn'));

  $('settings-btn').addEventListener('click', () => {
    closePopover($('header-menu'));
    loadSettingsDialog();
  });
  $('settings-form').addEventListener('submit', handleSettingsSubmit);
  $('settings-dialog').addEventListener('close', () => clearError('settings-form-error'));

  $('refresh-btn').addEventListener('click', () => {
    closePopover($('header-menu'));
    loadState({ notify: true });
  });
  $('restart-btn').addEventListener('click', () => {
    closePopover($('header-menu'));
    runApiAction('/api/restart', { method: 'POST', body: '{}' }, 'Caddy restarted');
  });
  $('prune-btn').addEventListener('click', () => {
    closePopover($('header-menu'));
    runApiAction('/api/prune', { method: 'POST', body: '{}' }, (data) => {
      const n = data.removed?.length ?? 0;
      return n > 0 ? `Pruned ${n} stale site${n === 1 ? '' : 's'}` : 'No stale sites found';
    });
  });

  $('doctor-btn').addEventListener('click', loadDoctorDetails);
  $('doctor-refresh-btn').addEventListener('click', loadDoctorDetails);
  $('copy-setup-banner-btn').addEventListener('click', () => copyText(state.setupCommand));
  $('copy-doctor-cmd-btn').addEventListener('click', () => copyText(state.setupCommand));

  $('new-link-btn').addEventListener('click', () => populateLinkDialog({}));
  $('link-mode').addEventListener('change', syncLinkModeFields);
  $('link-form').addEventListener('submit', handleLinkSubmit);
  $('link-dialog').addEventListener('close', () => {
    state.editingServerName = null;
    clearError('link-form-error');
  });
}

function handleGlobalKeydown(event) {
  if (isAnyModalOpen()) {
    return;
  }

  const searchInput = $('search-input');
  const active = document.activeElement;
  const isSearch = active === searchInput;
  const isTyping = active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
    return;
  }

  if (event.key === '/' && !isTyping) {
    event.preventDefault();
    searchInput.focus();
    return;
  }

  if (event.key === 'Escape' && (isSearch || state.selectedIndex >= 0)) {
    const hadText = isSearch && Boolean(searchInput.value);
    if (hadText) {
      searchInput.value = '';
      state.query = '';
    }
    state.selectedIndex = -1;
    updateSelectionHighlight();
    if (isSearch && !hadText) {
      searchInput.blur();
    } else {
      render();
    }
    return;
  }

  if (isTyping && !isSearch) {
    return;
  }

  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && state.visibleEntries.length > 0) {
    event.preventDefault();
    const len = state.visibleEntries.length;
    state.selectedIndex = event.key === 'ArrowDown'
      ? (state.selectedIndex + 1) % len
      : (state.selectedIndex <= 0 ? len - 1 : state.selectedIndex - 1);
    updateSelectionHighlight({ scroll: true });
    return;
  }

  if (event.key === 'Enter' && state.selectedIndex >= 0 && state.selectedIndex < state.visibleEntries.length) {
    event.preventDefault();
    const entry = state.visibleEntries[state.selectedIndex];
    if (event.shiftKey) {
      const dir = entry.type === 'site' ? entry.item.projectRoot ?? entry.item.documentRoot : entry.item.path;
      if (state.launchers.agy && dir) {
        handleOpen('agy', dir, 'AGY');
      }
      return;
    }
    const targetUrl = entry.type === 'site' ? entry.item.url : entry.item.builtinUrl;
    if (targetUrl) {
      if (event.ctrlKey || event.metaKey) {
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
      } else {
        window.location.assign(targetUrl);
      }
    } else {
      handleOpen('ide', entry.item.path, 'IDE');
    }
  }
}

function updateSelectionHighlight({ scroll = false } = {}) {
  state.visibleEntries.forEach(({ row }, i) => {
    const selected = i === state.selectedIndex;
    row.classList.toggle('is-selected', selected);
    if (selected && scroll) {
      row.scrollIntoView({ block: 'nearest' });
    }
  });
}

function attachPopoverPositioning(popover, trigger) {
  if (CSS.supports?.('position-area: block-end')) {
    return;
  }
  const position = () => {
    const tr = trigger.getBoundingClientRect();
    const mr = popover.getBoundingClientRect();
    const margin = 8;
    let top = tr.bottom + 6;
    if (top + mr.height > window.innerHeight - margin) {
      top = Math.max(margin, tr.top - mr.height - 6);
    }
    const left = Math.min(Math.max(margin, tr.right - mr.width), window.innerWidth - mr.width - margin);
    Object.assign(popover.style, { position: 'fixed', margin: '0', top: `${Math.round(top)}px`, left: `${Math.round(left)}px`, right: 'auto', bottom: 'auto' });
  };
  popover.addEventListener('beforetoggle', (e) => e.newState === 'open' && requestAnimationFrame(position));
  popover.addEventListener('toggle', (e) => e.newState === 'open' && position());
}

function closePopover(popover) {
  if (!popover) {
    return;
  }
  if (typeof popover.hidePopover === 'function') {
    try { popover.hidePopover(); } catch {}
  } else {
    popover.classList.remove(':popover-open');
  }
}

function syncLinkModeFields() {
  const mode = $('link-mode').value;
  $('link-proxy-field').hidden = mode !== 'proxy';
  $('link-root-field').hidden = mode !== 'static';
}

async function apiRequest(url, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.method && options.method !== 'GET') {
    headers['X-Vhost-Token'] = csrfToken;
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

async function runApiAction(url, options, successMsg, { reload = true } = {}) {
  try {
    const data = await apiRequest(url, options);
    if (reload) {
      await loadState();
    }
    const msg = typeof successMsg === 'function' ? successMsg(data) : successMsg;
    if (msg) {
      showToast(msg, 'ok');
    }
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function loadState({ notify = false } = {}) {
  try {
    const data = await apiRequest('/api/state');
    state.tld = data.tld ?? 'test';
    state.sites = data.sites ?? [];
    state.projects = data.projects ?? [];
    state.launchers = data.launchers ?? {};
    state.doctorSummary = data.doctorSummary ?? { ok: false, passing: 0, total: 0 };
    if (data.setupCommand) {
      state.setupCommand = data.setupCommand;
    }

    const dotTld = `.${state.tld}`;
    document.title = `vhost${dotTld}`;
    const brandTld = document.querySelector('.brand-tld');
    if (brandTld) {
      brandTld.textContent = dotTld;
    }
    $('link-tld-suffix').textContent = dotTld;
    $('link-preserve-host-tld').textContent = dotTld;
    $('sites-empty').textContent = `No linked ${dotTld} sites yet — link a web app below or click + Link.`;

    render();
    if (notify) {
      showToast('Refreshed', 'ok');
    }
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function loadDoctorDetails() {
  const list = $('doctor-list');
  try {
    const data = await apiRequest('/api/doctor');
    list.replaceChildren(...(data.checks ?? []).map((check) => {
      const li = createEl('li', 'doctor-item');
      li.append(
        createEl('span', `status-dot ${check.ok ? 'is-ok' : 'is-err'}`),
        createEl('strong', 'mono', check.name),
        createEl('span', 'doctor-detail', check.detail),
      );
      return li;
    }));
    $('doctor-setup-cmd').textContent = data.setupCommand || state.setupCommand;
    $('doctor-setup-box').hidden = Boolean(data.ok);
    state.doctorSummary = {
      ok: data.ok,
      passing: data.checks.filter((c) => c.ok).length,
      total: data.checks.length,
    };
    renderDoctorBadge();
  } catch (error) {
    const item = createEl('li', 'doctor-item');
    item.append(createEl('span', 'status-dot is-err'), createEl('strong', '', error.message));
    list.replaceChildren(item);
  }
}

function renderDoctorBadge() {
  const { ok, passing, total } = state.doctorSummary;
  $('doctor-dot').className = `status-dot ${ok ? 'is-ok' : total > 0 ? 'is-warn' : ''}`;
  $('doctor-label').textContent = ok ? 'Healthy' : total > 0 ? `Setup (${passing}/${total})` : 'Health';
  $('setup-banner-cmd').textContent = state.setupCommand;
  $('setup-banner').hidden = ok;
}

function render() {
  renderDoctorBadge();
  $('project-dir-list').replaceChildren(...state.projects.map((p) => {
    const option = document.createElement('option');
    option.value = p.path;
    return option;
  }));
  $('hint-agy').hidden = !state.launchers.agy;

  const byLiveThenName = (key) => (a, b) =>
    Number(Boolean(b.live?.reachable)) - Number(Boolean(a.live?.reachable)) || a[key].localeCompare(b[key]);

  const linkedSites = state.sites.filter(matchesQuery).sort(byLiveThenName('serverName'));
  const unlinked = state.projects.filter((p) => !p.linked && matchesQuery(p));
  const webApps = unlinked.filter((p) => p.webLinkable).sort(byLiveThenName('name'));
  const otherProjects = unlinked.filter((p) => !p.webLinkable);

  state.visibleEntries = [];

  renderSection('sites', linkedSites, {
    showWhenEmpty: !state.query,
    buildRow: (site, idx) => buildSiteRow(site, idx),
    entryType: 'site',
  });
  $('sites-empty').hidden = linkedSites.length > 0;

  renderSection('webapps', webApps, {
    buildRow: (project, idx) => buildWebAppRow(project, idx),
    entryType: 'project',
  });

  renderSection('other', otherProjects, {
    buildRow: (project, idx) => buildOtherProjectRow(project, idx),
    entryType: 'project',
  });

  $('search-empty').hidden = !(state.query && state.visibleEntries.length === 0);
  if (state.selectedIndex >= state.visibleEntries.length) {
    state.selectedIndex = state.visibleEntries.length - 1;
  }
  updateSelectionHighlight();
}

function renderSection(prefix, items, { showWhenEmpty = false, buildRow, entryType }) {
  $(`${prefix}-section`).hidden = items.length === 0 && !showWhenEmpty;
  $(`${prefix}-count`).textContent = String(items.length);
  const rows = items.map((item, idx) => {
    const row = buildRow(item, idx);
    state.visibleEntries.push({ type: entryType, item, row });
    return row;
  });
  $(`${prefix}-list`).replaceChildren(...rows);
}

function matchesQuery(item) {
  if (!state.query) {
    return true;
  }
  const haystack = [
    item.serverName, item.name, item.driver, item.kind, item.kindLabel, item.mode,
    item.upstream, item.documentRoot, item.projectRoot, item.path,
    item.git?.branch, item.git?.provider, item.git?.repoWebUrl,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(state.query);
}

function itemVisual(item) {
  if (item.kind && Object.hasOwn(KIND_VISUALS, item.kind)) {
    return KIND_VISUALS[item.kind];
  }
  const baseDriver = String(item.driver ?? '').replace(/-(?:static|service)$/, '');
  return Object.hasOwn(DRIVER_VISUALS, baseDriver)
    ? DRIVER_VISUALS[baseDriver]
    : { icon: 'i-file', tone: 'tone-static' };
}

function shortenPath(path) {
  return path ? path.replace(/^\/(?:home|Users)\/[^/]+/, '~') : '';
}

function relativeSubdir(projectRoot, documentRoot) {
  if (!projectRoot || !documentRoot) {
    return '';
  }
  const base = projectRoot.replace(/\/+$/, '');
  const full = documentRoot.replace(/\/+$/, '');
  return full.startsWith(`${base}/`) ? full.slice(base.length + 1) : '';
}

function formatTarget(item) {
  if ((item.mode === 'proxy' || item.mode === 'service') && item.upstream) {
    return item.upstream.replace(/^https?:\/\//, '');
  }
  if (item.mode === 'service' && item.serviceEntry) {
    return item.serviceEntry.endsWith('/next')
      ? 'next start'
      : (relativeSubdir(item.path, item.serviceEntry) || shortenPath(item.serviceEntry));
  }
  return shortenPath(item.documentRoot);
}

function createLivePill(live, serviceStatus = null) {
  const pill = createEl('span', `live-pill ${live.reachable ? 'is-live' : 'is-offline'}`);
  if (live.reachable) {
    pill.append(createEl('span', 'status-dot is-ok'), document.createTextNode(`Live :${live.port}`));
  } else if (serviceStatus === 'failed') {
    pill.append(createEl('span', 'status-dot is-err'), document.createTextNode('Failed'));
  } else if (serviceStatus && serviceStatus !== 'active') {
    pill.append(document.createTextNode('Stopped'));
  } else {
    pill.append(document.createTextNode(`Offline :${live.port}`));
  }
  return pill;
}

function createItemIconWrap(item) {
  const visual = itemVisual(item);
  const wrap = createEl('div', `kind-icon ${visual.tone}`);
  wrap.setAttribute('aria-hidden', 'true');

  if (item.faviconUrl) {
    wrap.classList.add('has-favicon');
    const img = document.createElement('img');
    img.className = 'favicon-img';
    img.src = item.faviconUrl;
    img.alt = '';
    img.width = 22;
    img.height = 22;
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      wrap.classList.remove('has-favicon');
      wrap.replaceChildren(createIcon(visual.icon));
    }, { once: true });
    wrap.append(img);
    return wrap;
  }

  wrap.append(createIcon(visual.icon));
  return wrap;
}

function buildListRow({
  item, titleText, href = null, compact = false, pills = [],
  metaLabel, targetText = null, targetTitle = null,
  actionDir, extraActions = [], menuId, menuLabel, menuItems,
}) {
  const row = createEl('article', compact ? 'list-row is-compact' : 'list-row');
  row.setAttribute('role', 'listitem');

  const main = href ? createEl('a', 'row-main row-main-link') : createEl('div', 'row-main');
  if (href) {
    main.href = href;
  }

  const titleLine = createEl('div', 'row-title-line');
  const title = createEl('h3', 'row-title');
  title.append(document.createTextNode(titleText));
  if (href) {
    const extIcon = createIcon('i-arrow-up-right');
    extIcon.classList.add('ext-arrow');
    title.append(extIcon);
  }
  titleLine.append(title, ...pills);

  const meta = createEl('div', 'row-meta');
  meta.append(createEl('span', '', metaLabel));
  if (targetText) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const targetSpan = createEl('span', 'meta-path mono', targetText);
    if (targetTitle) {
      targetSpan.title = targetTitle;
    }
    meta.append(targetSpan);
  }
  if (item.git?.isGit && item.git.branch) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const branch = createEl('span', 'meta-branch mono');
    branch.append(createIcon('i-git-branch'), document.createTextNode(item.git.branch));
    meta.append(branch);
  }

  const info = createEl('div', 'row-info');
  info.append(titleLine, meta);
  main.append(createItemIconWrap(item), info);

  const actions = createEl('div', 'row-actions');
  appendPrimaryActionButtons(actions, actionDir, item.git);
  actions.append(...extraActions, ...createPopoverMenu(menuId, menuLabel, menuItems));

  row.append(main, actions);
  return row;
}

function buildSiteRow(site, index) {
  const targetDir = site.projectRoot ?? site.documentRoot;
  const pills = [];
  if ((site.mode === 'proxy' || site.mode === 'service') && site.live) {
    pills.push(createLivePill(site.live, site.serviceStatus));
  }
  if (!site.ssl) {
    pills.push(createEl('span', 'http-pill', 'HTTP'));
  }

  const isRunning = site.serviceStatus === 'active' || site.live?.reachable;
  const menuItems = [
    targetDir && state.launchers.terminal && { icon: 'i-terminal', label: 'Open terminal', onClick: () => handleOpen('terminal', targetDir, 'Terminal') },
    ...(site.mode === 'service' ? [
      { icon: 'i-refresh', label: 'Restart service', onClick: () => handleSiteService(site, 'restart') },
      { icon: isRunning ? 'i-square' : 'i-play', label: isRunning ? 'Stop service' : 'Start service', onClick: () => handleSiteService(site, isRunning ? 'stop' : 'start') },
    ] : []),
    { icon: 'i-copy', label: 'Copy URL', onClick: () => copyText(site.url) },
    { icon: 'i-sliders', label: 'Configure…', onClick: () => openLinkDialogForSite(site) },
    { icon: site.ssl ? 'i-lock-open' : 'i-lock', label: site.ssl ? 'Switch to HTTP' : 'Enable HTTPS', onClick: () => handleToggleSsl(site) },
    'sep',
    { icon: 'i-unlink', label: 'Unlink site', danger: true, onClick: () => handleUnlink(site) },
  ];

  return buildListRow({
    item: site,
    titleText: site.serverName,
    href: site.url,
    pills,
    metaLabel: site.driverLabel ?? site.driver,
    targetText: formatTarget(site),
    targetTitle: site.mode === 'static' ? site.documentRoot : site.upstream,
    actionDir: targetDir,
    menuId: `site-menu-${index}`,
    menuLabel: `More actions for ${site.serverName}`,
    menuItems,
  });
}

function buildWebAppRow(project, index) {
  const linkBtn = createEl('button', 'btn btn-link-soft');
  linkBtn.type = 'button';
  linkBtn.append(createIcon('i-link'), createEl('span', '', 'Link'));
  linkBtn.addEventListener('click', () =>
    runApiAction('/api/sites', {
      method: 'POST',
      body: JSON.stringify({ siteName: project.name, projectDir: project.path, ssl: true }),
    }, (data) => `Linked ${data.site.serverName}`),
  );

  return buildListRow({
    item: project,
    titleText: project.name,
    pills: project.live ? [createLivePill(project.live)] : [],
    metaLabel: project.kindLabel ?? project.driver,
    targetText: formatTarget(project),
    targetTitle: project.mode === 'proxy' ? project.upstream : project.mode === 'service' ? project.serviceEntry : project.documentRoot,
    actionDir: project.path,
    extraActions: [linkBtn],
    menuId: `web-menu-${index}`,
    menuLabel: `More actions for ${project.name}`,
    menuItems: [
      state.launchers.terminal && { icon: 'i-terminal', label: 'Open terminal', onClick: () => handleOpen('terminal', project.path, 'Terminal') },
      { icon: 'i-sliders', label: 'Configure link…', onClick: () => openLinkDialogForProject(project) },
    ],
  });
}

function buildOtherProjectRow(project, index) {
  return buildListRow({
    item: project,
    titleText: project.name,
    href: project.builtinUrl ?? null,
    compact: true,
    metaLabel: project.kindLabel ?? 'Project',
    actionDir: project.path,
    menuId: `other-menu-${index}`,
    menuLabel: `More actions for ${project.name}`,
    menuItems: [
      state.launchers.terminal && { icon: 'i-terminal', label: 'Open terminal', onClick: () => handleOpen('terminal', project.path, 'Terminal') },
      project.kind !== 'dashboard' && { icon: 'i-link', label: `Link as .${state.tld}…`, onClick: () => openLinkDialogForProject(project) },
    ],
  });
}

function createPopoverMenu(menuId, label, items) {
  const menuBtn = createIconButton('i-more', label);
  menuBtn.setAttribute('popovertarget', menuId);

  const menu = createEl('div', 'popover-menu');
  menu.id = menuId;
  menu.setAttribute('popover', 'auto');

  for (const item of items.filter(Boolean)) {
    if (item === 'sep') {
      menu.append(createEl('div', 'menu-sep'));
      continue;
    }
    const btn = createEl('button', item.danger ? 'menu-item menu-item-danger' : 'menu-item');
    btn.type = 'button';
    btn.append(createIcon(item.icon), createEl('span', '', item.label));
    btn.addEventListener('click', () => {
      closePopover(menu);
      item.onClick();
    });
    menu.append(btn);
  }

  attachPopoverPositioning(menu, menuBtn);
  return [menuBtn, menu];
}

function appendPrimaryActionButtons(container, dirPath, git) {
  if (dirPath) {
    const launchers = [
      ['ide', 'i-code', 'IDE', 'tone-ide', 'Open in IDE'],
      ['agy', 'i-sparkles', 'AGY', 'tone-agy', 'Open in Antigravity App'],
      ['files', 'i-folder', 'Files', 'tone-files', 'Open folder in Files'],
    ];
    for (const [key, icon, label, tone, title] of launchers) {
      if (!state.launchers[key]) {
        continue;
      }
      const btn = createEl('button', `act-btn ${tone}`);
      btn.type = 'button';
      btn.title = title;
      btn.append(createIcon(icon), createEl('span', '', label));
      btn.addEventListener('click', () => handleOpen(key, dirPath, label));
      container.append(btn);
    }
  }

  if (git?.repoWebUrl) {
    const provider = git.provider && Object.hasOwn(GIT_PROVIDER_VISUALS, git.provider)
      ? GIT_PROVIDER_VISUALS[git.provider]
      : { icon: 'i-git-generic', label: null };
    const link = createEl('a', 'act-btn');
    link.href = git.repoWebUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = provider.label ? `Open on ${provider.label}` : 'Open Git repository';
    link.append(createIcon(provider.icon), createEl('span', '', 'Git'));
    container.append(link);
  }
}

function createIcon(symbolId) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `/icons.svg#${symbolId}`);
  svg.append(use);
  return svg;
}

function createIconButton(symbolId, label) {
  const btn = createEl('button', 'icon-btn');
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.append(createIcon(symbolId));
  return btn;
}

function populateLinkDialog({
  editingServerName = null,
  title = `Link .${state.tld} Site`,
  submitLabel = 'Link Site',
  siteName = '',
  projectDir = '',
  mode = 'auto',
  proxy = '',
  root = '',
  ssl = true,
  preserveHost = false,
  open = false,
}) {
  state.editingServerName = editingServerName;
  $('link-dialog-title').textContent = title;
  $('link-submit-btn').textContent = submitLabel;
  $('link-site-name').value = siteName;
  $('link-project-dir').value = projectDir;
  $('link-mode').value = mode;
  $('link-proxy').value = proxy;
  $('link-root').value = root;
  $('link-ssl').checked = ssl;
  $('link-preserve-host').checked = preserveHost;
  clearError('link-form-error');
  syncLinkModeFields();
  if (open) {
    $('link-dialog').showModal();
  }
}

function openLinkDialogForProject(project) {
  populateLinkDialog({
    siteName: project.name,
    projectDir: project.path,
    proxy: project.upstream ?? '',
    open: true,
  });
}

function openLinkDialogForSite(site) {
  const tldSuffix = new RegExp(`\\.${state.tld.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  populateLinkDialog({
    editingServerName: site.serverName,
    title: `Configure ${site.serverName}`,
    submitLabel: 'Save Changes',
    siteName: site.serverName.replace(tldSuffix, ''),
    projectDir: site.projectRoot ?? site.documentRoot ?? '',
    mode: site.mode === 'proxy' || site.mode === 'service' ? site.mode : 'static',
    proxy: site.upstream ?? '',
    root: site.mode === 'static' ? relativeSubdir(site.projectRoot, site.documentRoot) : '',
    ssl: Boolean(site.ssl),
    preserveHost: Boolean(site.preserveHost),
    open: true,
  });
}

async function handleLinkSubmit(event) {
  event.preventDefault();
  clearError('link-form-error');

  const editingName = state.editingServerName;
  const mode = $('link-mode').value;
  const payload = {
    siteName: $('link-site-name').value.trim() || undefined,
    projectDir: $('link-project-dir').value.trim() || undefined,
    ssl: $('link-ssl').checked,
    preserveHost: $('link-preserve-host').checked,
    ...(mode === 'proxy' ? { proxy: $('link-proxy').value.trim() } : {}),
    ...(mode === 'service' ? { serviceMode: true } : {}),
    ...(mode === 'static' ? { staticMode: true, root: $('link-root').value.trim() || undefined } : {}),
  };

  try {
    const data = await apiRequest(editingName ? `/api/sites/${encodeURIComponent(editingName)}` : '/api/sites', {
      method: editingName ? 'PUT' : 'POST',
      body: JSON.stringify(payload),
    });
    $('link-dialog').close();
    await loadState();
    const verb = !editingName ? 'Linked' : data.site.serverName !== editingName ? `Renamed ${editingName} →` : 'Updated';
    showToast(`${verb} ${data.site.serverName}`, 'ok');
  } catch (error) {
    showError('link-form-error', error.message);
  }
}

function handleUnlink(site) {
  return runApiAction(`/api/sites/${encodeURIComponent(site.serverName)}`, { method: 'DELETE' }, `Unlinked ${site.serverName}`);
}

function handleToggleSsl(site) {
  const nextSsl = !site.ssl;
  return runApiAction(
    `/api/sites/${encodeURIComponent(site.serverName)}/ssl`,
    { method: 'POST', body: JSON.stringify({ ssl: nextSsl }) },
    `${site.serverName} → ${nextSsl ? 'HTTPS' : 'HTTP'}`,
  );
}

function handleSiteService(site, action) {
  const verb = action === 'start' ? 'Started' : action === 'stop' ? 'Stopped' : 'Restarted';
  return runApiAction(
    `/api/sites/${encodeURIComponent(site.serverName)}/service`,
    { method: 'POST', body: JSON.stringify({ action }) },
    (data) => `${verb} ${site.serverName} (${data.serviceStatus})`,
  );
}

function handleOpen(action, path, label) {
  return runApiAction(
    '/api/open',
    { method: 'POST', body: JSON.stringify({ action, path }) },
    `Opened in ${label}`,
    { reload: false },
  );
}

async function loadSettingsDialog() {
  clearError('settings-form-error');
  try {
    const data = await apiRequest('/api/config');
    $('settings-scan-dirs').value = (data.scanDirs ?? []).join('\n');
    const detected = data.detectedLaunchers ?? {};
    for (const key of LAUNCHER_KEYS) {
      const input = $(`settings-${key}`);
      input.value = data.launchers?.[key] ?? '';
      input.placeholder = detected[key] ? `Auto (${detected[key]})` : 'Auto (not found)';
    }
    if (data.configFile) {
      $('settings-config-path').textContent = shortenPath(data.configFile);
    }
  } catch (error) {
    showError('settings-form-error', error.message);
  }
}

async function handleSettingsSubmit(event) {
  event.preventDefault();
  clearError('settings-form-error');

  const scanDirs = $('settings-scan-dirs').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const launchers = Object.fromEntries(LAUNCHER_KEYS.map((key) => [key, $(`settings-${key}`).value.trim()]));

  try {
    await apiRequest('/api/config', { method: 'PUT', body: JSON.stringify({ scanDirs, launchers }) });
    $('settings-dialog').close();
    await loadState();
    showToast('Settings saved', 'ok');
  } catch (error) {
    showError('settings-form-error', error.message);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Copied', 'ok');
  } catch {
    showToast('Could not copy automatically', 'error');
  }
}

function isAnyModalOpen() {
  return Boolean(document.querySelector('dialog[open]'));
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message;
  el.hidden = false;
}

function clearError(id) {
  const el = $(id);
  el.hidden = true;
  el.textContent = '';
}

function showToast(message, kind = 'info') {
  if (isAnyModalOpen()) {
    return;
  }

  const toast = createEl('div', `toast ${kind === 'error' ? 'is-error' : kind === 'ok' ? 'is-ok' : ''}`);
  toast.setAttribute('popover', 'manual');
  const closeBtn = createIconButton('i-x', 'Dismiss notification');
  closeBtn.addEventListener('click', () => {
    closePopover(toast);
    toast.remove();
  });
  toast.append(createEl('span', '', message), closeBtn);
  $('toast-region').append(toast);

  if (typeof toast.showPopover === 'function') {
    toast.showPopover();
  } else {
    toast.classList.add(':popover-open');
  }

  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
  } else {
    $('live-region').textContent = message;
  }

  const timeoutMs = kind === 'error' ? 7000 : 2800;
  let timer = setTimeout(dismiss, timeoutMs);
  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', () => { timer = setTimeout(dismiss, timeoutMs); });

  function dismiss() {
    if (!toast.isConnected || toast.contains(document.activeElement)) {
      return;
    }
    closePopover(toast);
    toast.remove();
  }
}

function createEl(tag, className = '', text = undefined) {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}
