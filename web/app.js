const SVG_NS = 'http://www.w3.org/2000/svg';
const csrfToken = document.querySelector('meta[name="vhost-token"]')?.content ?? '';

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

const elements = {
  searchInput: document.getElementById('search-input'),
  doctorBtn: document.getElementById('doctor-btn'),
  doctorDot: document.getElementById('doctor-dot'),
  doctorLabel: document.getElementById('doctor-label'),
  headerMenu: document.getElementById('header-menu'),
  headerMenuBtn: document.getElementById('header-menu-btn'),
  settingsBtn: document.getElementById('settings-btn'),
  hintAgy: document.getElementById('hint-agy'),
  restartBtn: document.getElementById('restart-btn'),
  pruneBtn: document.getElementById('prune-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  setupBanner: document.getElementById('setup-banner'),
  setupBannerCmd: document.getElementById('setup-banner-cmd'),
  copySetupBannerBtn: document.getElementById('copy-setup-banner-btn'),
  sitesSection: document.getElementById('sites-section'),
  sitesCount: document.getElementById('sites-count'),
  sitesList: document.getElementById('sites-list'),
  sitesEmpty: document.getElementById('sites-empty'),
  webappsSection: document.getElementById('webapps-section'),
  webappsCount: document.getElementById('webapps-count'),
  webappsList: document.getElementById('webapps-list'),
  otherSection: document.getElementById('other-section'),
  otherCount: document.getElementById('other-count'),
  otherList: document.getElementById('other-list'),
  searchEmpty: document.getElementById('search-empty'),
  linkDialog: document.getElementById('link-dialog'),
  linkDialogTitle: document.getElementById('link-dialog-title'),
  linkTldSuffix: document.getElementById('link-tld-suffix'),
  linkPreserveHostTld: document.getElementById('link-preserve-host-tld'),
  linkSubmitBtn: document.getElementById('link-submit-btn'),
  newLinkBtn: document.getElementById('new-link-btn'),
  linkForm: document.getElementById('link-form'),
  linkFormError: document.getElementById('link-form-error'),
  linkSiteName: document.getElementById('link-site-name'),
  linkProjectDir: document.getElementById('link-project-dir'),
  projectDirList: document.getElementById('project-dir-list'),
  linkMode: document.getElementById('link-mode'),
  linkProxyField: document.getElementById('link-proxy-field'),
  linkProxy: document.getElementById('link-proxy'),
  linkRootField: document.getElementById('link-root-field'),
  linkRoot: document.getElementById('link-root'),
  linkSsl: document.getElementById('link-ssl'),
  linkPreserveHost: document.getElementById('link-preserve-host'),
  doctorDialog: document.getElementById('doctor-dialog'),
  doctorList: document.getElementById('doctor-list'),
  doctorSetupBox: document.getElementById('doctor-setup-box'),
  doctorSetupCmd: document.getElementById('doctor-setup-cmd'),
  copyDoctorCmdBtn: document.getElementById('copy-doctor-cmd-btn'),
  doctorRefreshBtn: document.getElementById('doctor-refresh-btn'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsForm: document.getElementById('settings-form'),
  settingsFormError: document.getElementById('settings-form-error'),
  settingsScanDirs: document.getElementById('settings-scan-dirs'),
  settingsIde: document.getElementById('settings-ide'),
  settingsTerminal: document.getElementById('settings-terminal'),
  settingsFiles: document.getElementById('settings-files'),
  settingsAgy: document.getElementById('settings-agy'),
  settingsConfigPath: document.getElementById('settings-config-path'),
  toastRegion: document.getElementById('toast-region'),
  liveRegion: document.getElementById('live-region'),
};

setupCompatibilityFallbacks();
wireEvents();
loadState();

function setupCompatibilityFallbacks() {
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    document.addEventListener('click', (event) => {
      const btn = event.target.closest('button[commandfor][command]');
      if (!btn) {
        return;
      }
      const target = document.getElementById(btn.getAttribute('commandfor'));
      if (!target) {
        return;
      }
      const command = btn.getAttribute('command');
      if (command === 'show-modal' && typeof target.showModal === 'function') {
        target.showModal();
      } else if (command === 'close' && typeof target.close === 'function') {
        target.close();
      }
    });
  }

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (event, dialog) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (event) => {
        pressedOutside = isOutside(event, dialog);
      });
      dialog.addEventListener('pointerup', (event) => {
        if (pressedOutside && isOutside(event, dialog)) {
          dialog.close();
        }
      });
    }
  }

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
  }
}

function wireEvents() {
  elements.searchInput.addEventListener('input', () => {
    state.query = elements.searchInput.value.trim().toLowerCase();
    state.selectedIndex = state.query ? 0 : -1;
    render();
  });

  document.addEventListener('keydown', handleGlobalKeydown);

  attachPopoverPositioning(elements.headerMenu, elements.headerMenuBtn);

  elements.settingsBtn.addEventListener('click', () => {
    closePopover(elements.headerMenu);
    loadSettingsDialog();
  });
  elements.settingsForm.addEventListener('submit', handleSettingsSubmit);
  elements.settingsDialog.addEventListener('close', () => {
    elements.settingsFormError.hidden = true;
    elements.settingsFormError.textContent = '';
  });

  elements.refreshBtn.addEventListener('click', () => {
    closePopover(elements.headerMenu);
    loadState({ notify: true });
  });
  elements.restartBtn.addEventListener('click', () => {
    closePopover(elements.headerMenu);
    handleRestart();
  });
  elements.pruneBtn.addEventListener('click', () => {
    closePopover(elements.headerMenu);
    handlePrune();
  });

  elements.doctorBtn.addEventListener('click', loadDoctorDetails);
  elements.doctorRefreshBtn.addEventListener('click', loadDoctorDetails);

  elements.copySetupBannerBtn.addEventListener('click', () => copyText(state.setupCommand));
  elements.copyDoctorCmdBtn.addEventListener('click', () => copyText(state.setupCommand));

  elements.newLinkBtn.addEventListener('click', resetLinkDialogForCreate);
  elements.linkMode.addEventListener('change', syncLinkModeFields);
  elements.linkForm.addEventListener('submit', handleLinkSubmit);
  elements.linkDialog.addEventListener('close', () => {
    state.editingServerName = null;
    elements.linkFormError.hidden = true;
    elements.linkFormError.textContent = '';
  });
}

function handleGlobalKeydown(event) {
  if (isAnyModalOpen()) {
    return;
  }

  const active = document.activeElement;
  const isSearch = active === elements.searchInput;
  const isTyping =
    active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    elements.searchInput.focus();
    elements.searchInput.select();
    return;
  }

  if (event.key === '/' && !isTyping) {
    event.preventDefault();
    elements.searchInput.focus();
    return;
  }

  if (event.key === 'Escape' && (isSearch || state.selectedIndex >= 0)) {
    if (isSearch && elements.searchInput.value) {
      elements.searchInput.value = '';
      state.query = '';
    }
    state.selectedIndex = -1;
    updateSelectionHighlight();
    if (isSearch && !elements.searchInput.value) {
      elements.searchInput.blur();
    } else {
      render();
    }
    return;
  }

  if (isTyping && !isSearch) {
    return;
  }

  if (event.key === 'ArrowDown' && state.visibleEntries.length > 0) {
    event.preventDefault();
    state.selectedIndex = (state.selectedIndex + 1) % state.visibleEntries.length;
    updateSelectionHighlight({ scroll: true });
    return;
  }

  if (event.key === 'ArrowUp' && state.visibleEntries.length > 0) {
    event.preventDefault();
    state.selectedIndex =
      state.selectedIndex <= 0 ? state.visibleEntries.length - 1 : state.selectedIndex - 1;
    updateSelectionHighlight({ scroll: true });
    return;
  }

  if (event.key === 'Enter' && state.selectedIndex >= 0 && state.selectedIndex < state.visibleEntries.length) {
    event.preventDefault();
    const entry = state.visibleEntries[state.selectedIndex];
    if (event.shiftKey) {
      if (!state.launchers.agy) {
        return;
      }
      const dir = entry.type === 'site' ? entry.item.projectRoot ?? entry.item.documentRoot : entry.item.path;
      if (dir) {
        handleOpen('agy', dir, 'AGY');
      }
      return;
    }
    if (entry.type === 'site') {
      if (event.ctrlKey || event.metaKey) {
        window.open(entry.item.url, '_blank', 'noopener,noreferrer');
      } else {
        window.location.assign(entry.item.url);
      }
    } else if (entry.item.builtinUrl) {
      if (event.ctrlKey || event.metaKey) {
        window.open(entry.item.builtinUrl, '_blank', 'noopener,noreferrer');
      } else {
        window.location.assign(entry.item.builtinUrl);
      }
    } else {
      handleOpen('ide', entry.item.path, 'IDE');
    }
  }
}

function updateSelectionHighlight({ scroll = false } = {}) {
  for (let i = 0; i < state.visibleEntries.length; i += 1) {
    const { row } = state.visibleEntries[i];
    const selected = i === state.selectedIndex;
    row.classList.toggle('is-selected', selected);
    if (selected && scroll) {
      row.scrollIntoView({ block: 'nearest' });
    }
  }
}

function attachPopoverPositioning(popover, trigger) {
  popover.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') {
      return;
    }
    requestAnimationFrame(() => positionPopoverNear(popover, trigger));
  });
  popover.addEventListener('toggle', (event) => {
    if (event.newState === 'open') {
      positionPopoverNear(popover, trigger);
    }
  });
}

function positionPopoverNear(popover, trigger) {
  const triggerRect = trigger.getBoundingClientRect();
  const menuRect = popover.getBoundingClientRect();
  const margin = 8;

  let top = triggerRect.bottom + 6;
  if (top + menuRect.height > window.innerHeight - margin) {
    top = Math.max(margin, triggerRect.top - menuRect.height - 6);
  }

  let left = triggerRect.right - menuRect.width;
  if (left < margin) {
    left = margin;
  }
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - menuRect.width - margin;
  }

  popover.style.position = 'fixed';
  popover.style.top = `${Math.round(top)}px`;
  popover.style.left = `${Math.round(left)}px`;
  popover.style.right = 'auto';
  popover.style.bottom = 'auto';
}

function closePopover(popover) {
  if (!popover) {
    return;
  }
  if (typeof popover.hidePopover === 'function') {
    try {
      popover.hidePopover();
    } catch {
      // Already closed.
    }
  } else {
    popover.classList.remove(':popover-open');
  }
}

function syncLinkModeFields() {
  const mode = elements.linkMode.value;
  elements.linkProxyField.hidden = mode !== 'proxy';
  elements.linkRootField.hidden = mode !== 'static';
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
    const brandTld = document.querySelector('.brand-tld');
    if (brandTld) {
      brandTld.textContent = `.${state.tld}`;
    }
    document.title = `vhost.${state.tld}`;
    if (elements.linkTldSuffix) {
      elements.linkTldSuffix.textContent = `.${state.tld}`;
    }
    if (elements.linkPreserveHostTld) {
      elements.linkPreserveHostTld.textContent = `.${state.tld}`;
    }
    if (elements.sitesEmpty) {
      elements.sitesEmpty.textContent = `No linked .${state.tld} sites yet — link a web app below or click + Link.`;
    }
    render();
    if (notify) {
      showToast('Refreshed', 'ok');
    }
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function loadDoctorDetails() {
  try {
    const data = await apiRequest('/api/doctor');
    renderDoctor(data);
    state.doctorSummary = {
      ok: data.ok,
      passing: data.checks.filter((c) => c.ok).length,
      total: data.checks.length,
    };
    renderDoctorBadge();
  } catch (error) {
    elements.doctorList.replaceChildren();
    const item = createEl('li', 'doctor-item');
    item.append(createEl('span', 'status-dot is-err'), createEl('strong', '', error.message));
    elements.doctorList.append(item);
  }
}

function renderDoctor(data) {
  elements.doctorList.replaceChildren();
  for (const check of data.checks ?? []) {
    const li = createEl('li', 'doctor-item');
    const dot = createEl('span', `status-dot ${check.ok ? 'is-ok' : 'is-err'}`);
    const name = createEl('strong', 'mono', check.name);
    const detail = createEl('span', 'doctor-detail', check.detail);
    li.append(dot, name, detail);
    elements.doctorList.append(li);
  }
  elements.doctorSetupCmd.textContent = data.setupCommand || state.setupCommand;
  elements.doctorSetupBox.hidden = Boolean(data.ok);
}

function renderDoctorBadge() {
  const { ok, passing, total } = state.doctorSummary;
  elements.doctorDot.className = `status-dot ${ok ? 'is-ok' : total > 0 ? 'is-warn' : ''}`;
  elements.doctorLabel.textContent = ok
    ? 'Healthy'
    : total > 0
      ? `Setup (${passing}/${total})`
      : 'Health';
  elements.setupBannerCmd.textContent = state.setupCommand;
  elements.setupBanner.hidden = ok;
}

function render() {
  renderDoctorBadge();
  renderDatalist();
  if (elements.hintAgy) {
    elements.hintAgy.hidden = !state.launchers.agy;
  }

  const linkedSites = [...state.sites]
    .filter((site) => matchesQuery(site))
    .sort((a, b) => Number(Boolean(b.live?.reachable)) - Number(Boolean(a.live?.reachable)) || a.serverName.localeCompare(b.serverName));

  const unlinked = state.projects.filter((project) => !project.linked && matchesQuery(project));

  const webApps = unlinked
    .filter((project) => project.webLinkable)
    .sort((a, b) => Number(Boolean(b.live?.reachable)) - Number(Boolean(a.live?.reachable)) || a.name.localeCompare(b.name));

  const otherProjects = unlinked.filter((project) => !project.webLinkable);

  state.visibleEntries = [];

  // Linked Sites
  const showSites = linkedSites.length > 0 || !state.query;
  elements.sitesSection.hidden = !showSites;
  elements.sitesCount.textContent = String(linkedSites.length);
  const siteRows = linkedSites.map((site, idx) => {
    const row = buildSiteRow(site, idx);
    state.visibleEntries.push({ type: 'site', item: site, row });
    return row;
  });
  elements.sitesList.replaceChildren(...siteRows);
  elements.sitesEmpty.hidden = linkedSites.length > 0;

  // Web Apps Ready to Link
  elements.webappsSection.hidden = webApps.length === 0;
  elements.webappsCount.textContent = String(webApps.length);
  const webRows = webApps.map((project, idx) => {
    const row = buildWebAppRow(project, idx);
    state.visibleEntries.push({ type: 'project', item: project, row });
    return row;
  });
  elements.webappsList.replaceChildren(...webRows);

  // Other Projects
  elements.otherSection.hidden = otherProjects.length === 0;
  elements.otherCount.textContent = String(otherProjects.length);
  const otherRows = otherProjects.map((project, idx) => {
    const row = buildOtherProjectRow(project, idx);
    state.visibleEntries.push({ type: 'project', item: project, row });
    return row;
  });
  elements.otherList.replaceChildren(...otherRows);

  // Empty search feedback
  const nothingFound = Boolean(state.query) && state.visibleEntries.length === 0;
  elements.searchEmpty.hidden = !nothingFound;

  if (state.selectedIndex >= state.visibleEntries.length) {
    state.selectedIndex = state.visibleEntries.length - 1;
  }
  updateSelectionHighlight();
}

function renderDatalist() {
  const options = state.projects.map((project) => {
    const option = document.createElement('option');
    option.value = project.path;
    return option;
  });
  elements.projectDirList.replaceChildren(...options);
}

function matchesQuery(item) {
  if (!state.query) {
    return true;
  }

  const haystack = [
    item.serverName,
    item.name,
    item.driver,
    item.kind,
    item.kindLabel,
    item.mode,
    item.upstream,
    item.documentRoot,
    item.projectRoot,
    item.path,
    item.git?.branch,
    item.git?.provider,
    item.git?.repoWebUrl,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return haystack.includes(state.query);
}

function itemVisual(item) {
  if (item.kind === 'dashboard') {
    return { icon: 'i-compass', tone: 'tone-dashboard' };
  }
  if (item.kind === 'extension') {
    return { icon: 'i-puzzle', tone: 'tone-extension' };
  }
  if (item.kind === 'android') {
    return { icon: 'i-android', tone: 'tone-android' };
  }
  if (item.kind === 'userscript') {
    return { icon: 'i-scroll', tone: 'tone-userscript' };
  }
  if (item.kind === 'cli') {
    return { icon: 'i-terminal', tone: 'tone-repo' };
  }
  if (item.kind === 'repo') {
    return { icon: 'i-folder', tone: 'tone-repo' };
  }

  const baseDriver = String(item.driver ?? '').replace(/-(?:static|service|ssr)$/, '');
  switch (baseDriver) {
    case 'nuxt':
      return { icon: 'i-layers', tone: 'tone-nuxt' };
    case 'astro':
      return { icon: 'i-rocket', tone: 'tone-astro' };
    case 'vite':
      return { icon: 'i-zap', tone: 'tone-vite' };
    case 'next':
      return { icon: 'i-code', tone: 'tone-next' };
    case 'sveltekit':
      return { icon: 'i-zap', tone: 'tone-sveltekit' };
    case 'hono':
      return { icon: 'i-flame', tone: 'tone-hono' };
    case 'express':
      return { icon: 'i-server', tone: 'tone-express' };
    case 'fastify':
      return { icon: 'i-zap', tone: 'tone-fastify' };
    case 'koa':
      return { icon: 'i-server', tone: 'tone-koa' };
    case 'service':
    case 'ssr':
    case 'proxy':
      return { icon: 'i-server', tone: 'tone-proxy' };
    default:
      return { icon: 'i-file', tone: 'tone-static' };
  }
}

function shortenPath(path) {
  if (!path) {
    return '';
  }
  return path.replace(/^\/home\/[^/]+/, '~');
}

function formatTarget(item) {
  if ((item.mode === 'proxy' || item.mode === 'service') && item.upstream) {
    return item.upstream.replace(/^https?:\/\//, '');
  }
  if (item.mode === 'service' && item.serviceEntry) {
    if (item.serviceEntry.endsWith('/next')) {
      return 'next start';
    }
    return relativeSubdir(item.path, item.serviceEntry) || shortenPath(item.serviceEntry);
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
  const iconWrap = createEl('div', `kind-icon ${visual.tone}`);
  iconWrap.setAttribute('aria-hidden', 'true');

  if (item.faviconUrl) {
    iconWrap.classList.add('has-favicon');
    const img = document.createElement('img');
    img.className = 'favicon-img';
    img.src = item.faviconUrl;
    img.alt = '';
    img.width = 22;
    img.height = 22;
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      iconWrap.classList.remove('has-favicon');
      iconWrap.replaceChildren(createIcon(visual.icon));
    }, { once: true });
    iconWrap.append(img);
    return iconWrap;
  }

  iconWrap.append(createIcon(visual.icon));
  return iconWrap;
}

function buildSiteRow(site, index) {
  const row = createEl('article', 'list-row');
  row.setAttribute('role', 'listitem');

  const main = createSameTabLink(site.url, 'row-main row-main-link');
  const iconWrap = createItemIconWrap(site);

  const info = createEl('div', 'row-info');
  const titleLine = createEl('div', 'row-title-line');

  const title = createEl('h3', 'row-title');
  const extIcon = createIcon('i-arrow-up-right');
  extIcon.classList.add('ext-arrow');
  title.append(document.createTextNode(site.serverName), extIcon);
  titleLine.append(title);

  if ((site.mode === 'proxy' || site.mode === 'service') && site.live) {
    titleLine.append(createLivePill(site.live, site.serviceStatus));
  }
  if (!site.ssl) {
    titleLine.append(createEl('span', 'http-pill', 'HTTP'));
  }

  const meta = createEl('div', 'row-meta');
  meta.append(createEl('span', '', site.driverLabel ?? site.driver));
  meta.append(createEl('span', 'meta-sep', '·'));
  const target = createEl('span', 'meta-path mono', formatTarget(site));
  target.title = site.mode === 'static' ? site.documentRoot : site.upstream;
  meta.append(target);

  if (site.git?.isGit && site.git.branch) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const branch = createEl('span', 'meta-branch mono');
    branch.append(createIcon('i-git-branch'), document.createTextNode(site.git.branch));
    meta.append(branch);
  }

  info.append(titleLine, meta);
  main.append(iconWrap, info);

  const actions = createEl('div', 'row-actions');
  const targetDir = site.projectRoot ?? site.documentRoot;
  appendPrimaryActionButtons(actions, targetDir, site.git);

  const menuId = `site-menu-${index}`;
  const menuBtn = createIconButton('i-more', `More actions for ${site.serverName}`);
  menuBtn.setAttribute('popovertarget', menuId);

  const menu = createEl('div', 'popover-menu');
  menu.id = menuId;
  menu.setAttribute('popover', 'auto');

  if (targetDir && state.launchers.terminal) {
    menu.append(
      createMenuItem('i-terminal', 'Open terminal', () => {
        closePopover(menu);
        handleOpen('terminal', targetDir, 'Terminal');
      }),
    );
  }
  if (site.mode === 'service') {
    const isRunning = site.serviceStatus === 'active' || site.live?.reachable;
    menu.append(
      createMenuItem('i-refresh', 'Restart service', () => {
        closePopover(menu);
        handleSiteService(site, 'restart');
      }),
      createMenuItem(
        isRunning ? 'i-square' : 'i-play',
        isRunning ? 'Stop service' : 'Start service',
        () => {
          closePopover(menu);
          handleSiteService(site, isRunning ? 'stop' : 'start');
        },
      ),
    );
  }
  menu.append(
    createMenuItem('i-copy', 'Copy URL', () => {
      closePopover(menu);
      copyText(site.url);
    }),
    createMenuItem('i-sliders', 'Configure…', () => {
      closePopover(menu);
      openLinkDialogForSite(site);
    }),
    createMenuItem(
      site.ssl ? 'i-lock-open' : 'i-lock',
      site.ssl ? 'Switch to HTTP' : 'Enable HTTPS',
      () => {
        closePopover(menu);
        handleToggleSsl(site);
      },
    ),
    createEl('div', 'menu-sep'),
    createMenuItem(
      'i-unlink',
      'Unlink site',
      () => {
        closePopover(menu);
        handleUnlink(site);
      },
      true,
    ),
  );
  attachPopoverPositioning(menu, menuBtn);

  actions.append(menuBtn, menu);
  row.append(main, actions);
  return row;
}

function buildWebAppRow(project, index) {
  const row = createEl('article', 'list-row');
  row.setAttribute('role', 'listitem');

  const main = createEl('div', 'row-main');
  const iconWrap = createItemIconWrap(project);

  const info = createEl('div', 'row-info');
  const titleLine = createEl('div', 'row-title-line');
  titleLine.append(createEl('h3', 'row-title', project.name));
  if (project.live) {
    titleLine.append(createLivePill(project.live));
  }

  const meta = createEl('div', 'row-meta');
  meta.append(createEl('span', '', project.kindLabel ?? project.driver));
  const targetText = formatTarget(project);
  if (targetText) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const targetSpan = createEl('span', 'meta-path mono', targetText);
    targetSpan.title = project.mode === 'proxy'
      ? project.upstream
      : project.mode === 'service'
        ? project.serviceEntry
        : project.documentRoot;
    meta.append(targetSpan);
  }
  if (project.git?.isGit && project.git.branch) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const branch = createEl('span', 'meta-branch mono');
    branch.append(createIcon('i-git-branch'), document.createTextNode(project.git.branch));
    meta.append(branch);
  }

  info.append(titleLine, meta);
  main.append(iconWrap, info);

  const actions = createEl('div', 'row-actions');
  appendPrimaryActionButtons(actions, project.path, project.git);

  const linkBtn = createEl('button', 'btn btn-link-soft');
  linkBtn.type = 'button';
  linkBtn.append(createIcon('i-link'), createEl('span', '', 'Link'));
  linkBtn.addEventListener('click', () => handleQuickLink(project));
  actions.append(linkBtn);

  const menuId = `web-menu-${index}`;
  const menuBtn = createIconButton('i-more', `More actions for ${project.name}`);
  menuBtn.setAttribute('popovertarget', menuId);

  const menu = createEl('div', 'popover-menu');
  menu.id = menuId;
  menu.setAttribute('popover', 'auto');

  if (state.launchers.terminal) {
    menu.append(
      createMenuItem('i-terminal', 'Open terminal', () => {
        closePopover(menu);
        handleOpen('terminal', project.path, 'Terminal');
      }),
    );
  }
  menu.append(
    createMenuItem('i-sliders', 'Configure link…', () => {
      closePopover(menu);
      openLinkDialogForProject(project);
    }),
  );
  attachPopoverPositioning(menu, menuBtn);

  actions.append(menuBtn, menu);
  row.append(main, actions);
  return row;
}

function buildOtherProjectRow(project, index) {
  const row = createEl('article', 'list-row is-compact');
  row.setAttribute('role', 'listitem');

  const main = project.builtinUrl
    ? createSameTabLink(project.builtinUrl, 'row-main row-main-link')
    : createEl('div', 'row-main');
  const iconWrap = createItemIconWrap(project);

  const info = createEl('div', 'row-info');
  const titleLine = createEl('div', 'row-title-line');
  const title = createEl('h3', 'row-title');

  if (project.builtinUrl) {
    const extIcon = createIcon('i-arrow-up-right');
    extIcon.classList.add('ext-arrow');
    title.append(document.createTextNode(project.name), extIcon);
  } else {
    title.textContent = project.name;
  }
  titleLine.append(title);

  const meta = createEl('div', 'row-meta');
  meta.append(createEl('span', '', project.kindLabel ?? 'Project'));
  if (project.git?.isGit && project.git.branch) {
    meta.append(createEl('span', 'meta-sep', '·'));
    const branch = createEl('span', 'meta-branch mono');
    branch.append(createIcon('i-git-branch'), document.createTextNode(project.git.branch));
    meta.append(branch);
  }

  info.append(titleLine, meta);
  main.append(iconWrap, info);

  const actions = createEl('div', 'row-actions');
  appendPrimaryActionButtons(actions, project.path, project.git);

  const menuId = `other-menu-${index}`;
  const menuBtn = createIconButton('i-more', `More actions for ${project.name}`);
  menuBtn.setAttribute('popovertarget', menuId);

  const menu = createEl('div', 'popover-menu');
  menu.id = menuId;
  menu.setAttribute('popover', 'auto');

  if (state.launchers.terminal) {
    menu.append(
      createMenuItem('i-terminal', 'Open terminal', () => {
        closePopover(menu);
        handleOpen('terminal', project.path, 'Terminal');
      }),
    );
  }
  if (project.kind !== 'dashboard') {
    menu.append(
      createMenuItem('i-link', `Link as .${state.tld}…`, () => {
        closePopover(menu);
        openLinkDialogForProject(project);
      }),
    );
  }
  attachPopoverPositioning(menu, menuBtn);

  actions.append(menuBtn, menu);
  row.append(main, actions);
  return row;
}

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

function gitProviderVisual(provider) {
  if (provider && Object.hasOwn(GIT_PROVIDER_VISUALS, provider)) {
    return GIT_PROVIDER_VISUALS[provider];
  }
  return { icon: 'i-git-generic', label: null };
}

function appendPrimaryActionButtons(container, dirPath, git) {
  if (dirPath) {
    if (state.launchers.ide) {
      const ideBtn = createActionButton('i-code', 'IDE', 'tone-ide', 'Open in IDE');
      ideBtn.addEventListener('click', () => handleOpen('ide', dirPath, 'IDE'));
      container.append(ideBtn);
    }

    if (state.launchers.agy) {
      const agyBtn = createActionButton('i-sparkles', 'AGY', 'tone-agy', 'Open in Antigravity App');
      agyBtn.addEventListener('click', () => handleOpen('agy', dirPath, 'AGY'));
      container.append(agyBtn);
    }

    if (state.launchers.files) {
      const filesBtn = createActionButton('i-folder', 'Files', 'tone-files', 'Open folder in Files');
      filesBtn.addEventListener('click', () => handleOpen('files', dirPath, 'Files'));
      container.append(filesBtn);
    }
  }

  const repoWebUrl = git?.repoWebUrl;
  if (repoWebUrl) {
    const provider = gitProviderVisual(git?.provider);
    const title = provider.label ? `Open on ${provider.label}` : 'Open Git repository';
    const gitLink = createExternalLink(repoWebUrl, 'act-btn', title);
    gitLink.append(createIcon(provider.icon), createEl('span', '', 'Git'));
    container.append(gitLink);
  }
}

function createSameTabLink(href, className) {
  const link = createEl('a', className);
  link.href = href;
  return link;
}

function createExternalLink(href, className, title) {
  const link = createEl('a', className);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  if (title) {
    link.title = title;
  }
  return link;
}

function createActionButton(symbolId, label, toneClass, title, disabled = false) {
  const btn = createEl('button', `act-btn ${toneClass}`);
  btn.type = 'button';
  btn.title = title;
  btn.disabled = disabled;
  btn.append(createIcon(symbolId), createEl('span', '', label));
  return btn;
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

function createMenuItem(symbolId, label, onClick, isDanger = false) {
  const btn = createEl('button', `menu-item ${isDanger ? 'menu-item-danger' : ''}`);
  btn.type = 'button';
  btn.append(createIcon(symbolId), createEl('span', '', label));
  btn.addEventListener('click', onClick);
  return btn;
}

function resetLinkDialogForCreate() {
  state.editingServerName = null;
  elements.linkDialogTitle.textContent = `Link .${state.tld} Site`;
  elements.linkSubmitBtn.textContent = 'Link Site';
  elements.linkSiteName.value = '';
  elements.linkProjectDir.value = '';
  elements.linkMode.value = 'auto';
  elements.linkProxy.value = '';
  elements.linkRoot.value = '';
  elements.linkSsl.checked = true;
  elements.linkPreserveHost.checked = false;
  elements.linkFormError.hidden = true;
  syncLinkModeFields();
}

function relativeSubdir(projectRoot, documentRoot) {
  if (!projectRoot || !documentRoot) {
    return '';
  }
  const base = projectRoot.replace(/\/+$/, '');
  const full = documentRoot.replace(/\/+$/, '');
  if (full === base) {
    return '';
  }
  if (full.startsWith(`${base}/`)) {
    return full.slice(base.length + 1);
  }
  return '';
}

function openLinkDialogForProject(project) {
  state.editingServerName = null;
  elements.linkDialogTitle.textContent = `Link .${state.tld} Site`;
  elements.linkSubmitBtn.textContent = 'Link Site';
  elements.linkSiteName.value = project.name;
  elements.linkProjectDir.value = project.path;
  elements.linkMode.value = 'auto';
  elements.linkProxy.value = project.upstream ?? '';
  elements.linkRoot.value = '';
  elements.linkSsl.checked = true;
  elements.linkPreserveHost.checked = false;
  elements.linkFormError.hidden = true;
  syncLinkModeFields();
  elements.linkDialog.showModal();
}

function openLinkDialogForSite(site) {
  state.editingServerName = site.serverName;
  elements.linkDialogTitle.textContent = `Configure ${site.serverName}`;
  elements.linkSubmitBtn.textContent = 'Save Changes';
  const tldSuffix = new RegExp(`\\.${state.tld.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  elements.linkSiteName.value = site.serverName.replace(tldSuffix, '');
  elements.linkProjectDir.value = site.projectRoot ?? site.documentRoot ?? '';
  elements.linkMode.value = site.mode === 'proxy'
    ? 'proxy'
    : site.mode === 'service'
      ? 'service'
      : 'static';
  elements.linkProxy.value = site.upstream ?? '';
  elements.linkRoot.value = site.mode === 'static'
    ? relativeSubdir(site.projectRoot, site.documentRoot)
    : '';
  elements.linkSsl.checked = Boolean(site.ssl);
  elements.linkPreserveHost.checked = Boolean(site.preserveHost);
  elements.linkFormError.hidden = true;
  syncLinkModeFields();
  elements.linkDialog.showModal();
}

async function handleLinkSubmit(event) {
  event.preventDefault();
  elements.linkFormError.hidden = true;

  const editingName = state.editingServerName;
  const mode = elements.linkMode.value;
  const payload = {
    siteName: elements.linkSiteName.value.trim() || undefined,
    projectDir: elements.linkProjectDir.value.trim() || undefined,
    ssl: elements.linkSsl.checked,
    preserveHost: elements.linkPreserveHost.checked,
  };

  if (mode === 'proxy') {
    payload.proxy = elements.linkProxy.value.trim();
  } else if (mode === 'service') {
    payload.serviceMode = true;
  } else if (mode === 'static') {
    payload.staticMode = true;
    const root = elements.linkRoot.value.trim();
    if (root) {
      payload.root = root;
    }
  }

  try {
    const endpoint = editingName
      ? `/api/sites/${encodeURIComponent(editingName)}`
      : '/api/sites';
    const method = editingName ? 'PUT' : 'POST';
    const data = await apiRequest(endpoint, {
      method,
      body: JSON.stringify(payload),
    });
    elements.linkDialog.close();
    await loadState();
    if (editingName && data.site.serverName !== editingName) {
      showToast(`Renamed ${editingName} → ${data.site.serverName}`, 'ok');
    } else if (editingName) {
      showToast(`Updated ${data.site.serverName}`, 'ok');
    } else {
      showToast(`Linked ${data.site.serverName}`, 'ok');
    }
  } catch (error) {
    elements.linkFormError.textContent = error.message;
    elements.linkFormError.hidden = false;
  }
}

async function handleQuickLink(project) {
  try {
    const data = await apiRequest('/api/sites', {
      method: 'POST',
      body: JSON.stringify({
        siteName: project.name,
        projectDir: project.path,
        ssl: true,
      }),
    });
    await loadState();
    showToast(`Linked ${data.site.serverName}`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function handleUnlink(site) {
  try {
    await apiRequest(`/api/sites/${encodeURIComponent(site.serverName)}`, {
      method: 'DELETE',
    });
    await loadState();
    showToast(`Unlinked ${site.serverName}`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function handleToggleSsl(site) {
  try {
    const nextSsl = !site.ssl;
    await apiRequest(`/api/sites/${encodeURIComponent(site.serverName)}/ssl`, {
      method: 'POST',
      body: JSON.stringify({ ssl: nextSsl }),
    });
    await loadState();
    showToast(`${site.serverName} → ${nextSsl ? 'HTTPS' : 'HTTP'}`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function handleSiteService(site, action) {
  try {
    const data = await apiRequest(`/api/sites/${encodeURIComponent(site.serverName)}/service`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    await loadState();
    const verb = action === 'start' ? 'Started' : action === 'stop' ? 'Stopped' : 'Restarted';
    showToast(`${verb} ${site.serverName} (${data.serviceStatus})`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function handlePrune() {
  try {
    const data = await apiRequest('/api/prune', { method: 'POST', body: '{}' });
    const count = data.removed?.length ?? 0;
    await loadState();
    showToast(count > 0 ? `Pruned ${count} stale site${count === 1 ? '' : 's'}` : 'No stale sites found', 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function loadSettingsDialog() {
  elements.settingsFormError.hidden = true;
  try {
    const data = await apiRequest('/api/config');
    elements.settingsScanDirs.value = (data.scanDirs ?? []).join('\n');
    elements.settingsIde.value = data.launchers?.ide ?? '';
    elements.settingsTerminal.value = data.launchers?.terminal ?? '';
    elements.settingsFiles.value = data.launchers?.files ?? '';
    elements.settingsAgy.value = data.launchers?.agy ?? '';

    const detected = data.detectedLaunchers ?? {};
    elements.settingsIde.placeholder = detected.ide ? `Auto (${detected.ide})` : 'Auto (not found)';
    elements.settingsTerminal.placeholder = detected.terminal ? `Auto (${detected.terminal})` : 'Auto (not found)';
    elements.settingsFiles.placeholder = detected.files ? `Auto (${detected.files})` : 'Auto (not found)';
    elements.settingsAgy.placeholder = detected.agy ? `Auto (${detected.agy})` : 'Auto (not found)';

    if (data.configFile) {
      elements.settingsConfigPath.textContent = shortenPath(data.configFile);
    }
  } catch (error) {
    elements.settingsFormError.textContent = error.message;
    elements.settingsFormError.hidden = false;
  }
}

async function handleSettingsSubmit(event) {
  event.preventDefault();
  elements.settingsFormError.hidden = true;

  const scanDirs = elements.settingsScanDirs.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const payload = {
    scanDirs,
    launchers: {
      ide: elements.settingsIde.value.trim(),
      terminal: elements.settingsTerminal.value.trim(),
      files: elements.settingsFiles.value.trim(),
      agy: elements.settingsAgy.value.trim(),
    },
  };

  try {
    await apiRequest('/api/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    elements.settingsDialog.close();
    await loadState();
    showToast('Settings saved', 'ok');
  } catch (error) {
    elements.settingsFormError.textContent = error.message;
    elements.settingsFormError.hidden = false;
  }
}

async function handleRestart() {
  try {
    await apiRequest('/api/restart', { method: 'POST', body: '{}' });
    await loadState();
    showToast('Caddy restarted', 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function handleOpen(action, path, label) {
  try {
    await apiRequest('/api/open', {
      method: 'POST',
      body: JSON.stringify({ action, path }),
    });
    showToast(`Opened in ${label}`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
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

function showToast(message, kind = 'info') {
  if (isAnyModalOpen()) {
    return;
  }

  const toast = createEl('div', `toast ${kind === 'error' ? 'is-error' : kind === 'ok' ? 'is-ok' : ''}`);
  toast.setAttribute('popover', 'manual');
  const text = createEl('span', '', message);
  const closeBtn = createIconButton('i-x', 'Dismiss notification');
  closeBtn.addEventListener('click', () => {
    closePopover(toast);
    toast.remove();
  });

  toast.append(text, closeBtn);
  elements.toastRegion.append(toast);

  if (typeof toast.showPopover === 'function') {
    toast.showPopover();
  } else {
    toast.classList.add(':popover-open');
  }

  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
  } else {
    elements.liveRegion.textContent = message;
  }

  const timeoutMs = kind === 'error' ? 7000 : 2800;
  let timer = setTimeout(dismiss, timeoutMs);

  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', () => {
    timer = setTimeout(dismiss, timeoutMs);
  });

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
