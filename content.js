(() => {
  'use strict';

  const STORAGE_KEY = 'gaim_archived_threads';
  const OPEN_STATE_KEY = 'gaim_archive_drawer_open';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** @type {Record<string, {id: string, title: string, iconUrl?: string, url?: string, archivedAt: number}>} */
  let archived = {};
  let storageLoaded = false;
  let storageReadyPromise = null;
  let isDrawerOpen = false;
  let pendingOpenArchive = false;
  let searchQuery = '';
  let lastMenuThread = null;
  let toastTimer = null;
  let rafScheduled = false;

  // Material Symbols Outlined paths on 0 -960 960 960 grid (matches Google AI Mode)
  const PATH_ARCHIVE =
    'M200-640v440h560v-440H200Zm0 500q-24.75 0-42.37-17.63Q140-175.25 140-200v-440q0-17 6.5-31.5T165-698l67-82q11-13 26.5-20t32.5-7h378q17 0 32.5 7t26.5 20l67 82q12 12 18.5 26.5T820-640v440q0 24.75-17.63 42.37Q784.75-140 760-140H200Zm9-560h542l-50-60H259l-50 60Zm271 420 156-156-42-42-84 84v-166h-60v166l-84-84-42 42 156 156Z';
  // Material Symbols Outlined: clear_all
  const PATH_ARCHIVE_ALL =
    'M120-280v-70h560v70H120Zm80-165v-70h560v70H200Zm80-165v-70h560v70H280Z';
  const PATH_UNARCHIVE =
    'M200-640v440h560v-440H200Zm0 500q-24.75 0-42.37-17.63Q140-175.25 140-200v-440q0-17 6.5-31.5T165-698l67-82q11-13 26.5-20t32.5-7h378q17 0 32.5 7t26.5 20l67 82q12 12 18.5 26.5T820-640v440q0 24.75-17.63 42.37Q784.75-140 760-140H200Zm9-560h542l-50-60H259l-50 60Zm271 180L324-364l42 42 84-84v166h60v-166l84 84 42-42-156-156Z';
  const PATH_CHEVRON_UP =
    'M480-544 294-358l-42-42 228-228 228 228-42 42-186-186Z';

  function createSvg(pathD, size, className) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 -960 960 960');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', pathD);
    svg.appendChild(path);
    return svg;
  }

  function getActiveThreadIdFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('mtid') || '';
    } catch {
      return '';
    }
  }

  function getStorage(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch {
        resolve({});
      }
    });
  }

  function setStorage(obj) {
    try {
      chrome.storage.local.set(obj);
    } catch {
      // Extension context may be invalidated after reload
    }
  }

  function persistArchived() {
    if (!storageLoaded) return;
    setStorage({ [STORAGE_KEY]: archived });
  }

  function syncActiveThreadUrl() {
    if (!storageLoaded) return;
    const mtid = getActiveThreadIdFromUrl();
    if (!mtid || !archived[mtid]) return;
    if (archived[mtid].url !== window.location.href) {
      archived[mtid] = { ...archived[mtid], url: window.location.href };
      persistArchived();
    }
  }

  function getThreadInfoFromElement(el) {
    if (!el) return null;
    const item = el.closest('[role="listitem"], .j8c53');
    if (!item) return null;
    const threadBtn = item.querySelector('[data-thread-id]');
    if (!threadBtn) return null;
    const id = threadBtn.getAttribute('data-thread-id');
    if (!id) return null;

    const titleEl = item.querySelector('.Se0jFd');
    const title =
      (titleEl?.textContent || '').trim() ||
      cleanAriaTitle(threadBtn.getAttribute('aria-label')) ||
      'Без названия';
    const thumbEl = item.querySelector('img.RKMwI');
    const iconUrl = thumbEl?.getAttribute('src') || undefined;
    const url = getActiveThreadIdFromUrl() === id ? window.location.href : undefined;

    return { id, title, iconUrl, url };
  }

  function cleanAriaTitle(label) {
    if (!label) return '';
    return label.replace(/,\s*\d+\s+(?:из|of)\s+\d+\s*$/i, '').trim();
  }

  function getVisibleUnarchivedThreads() {
    const buttons = document.querySelectorAll('[data-xid="threads-list-root"] [data-thread-id]');
    const list = [];
    const seen = new Set();
    for (const btn of buttons) {
      const id = btn.getAttribute('data-thread-id');
      if (!id || seen.has(id) || archived[id]) continue;
      seen.add(id);
      const info = getThreadInfoFromElement(btn);
      if (info) list.push(info);
    }
    return list;
  }

  function findThreadInfoFromMenu(menuEl) {
    if (lastMenuThread && lastMenuThread.id) {
      const btn = document.querySelector(`[data-thread-id="${CSS.escape(lastMenuThread.id)}"]`);
      if (btn) {
        return getThreadInfoFromElement(btn) || lastMenuThread;
      }
      return lastMenuThread;
    }

    const labelBtn = menuEl.querySelector('[data-id="deleteButton"] button, [data-id="pinButton"] button');
    const aria = labelBtn?.getAttribute('aria-label') || '';
    const match = aria.match(/[«"](.+?)[»"]/);
    if (match && match[1]) {
      const targetTitle = match[1].trim();
      const buttons = document.querySelectorAll('[data-xid="threads-list-root"] [data-thread-id]');
      for (const btn of buttons) {
        const info = getThreadInfoFromElement(btn);
        if (info && info.title === targetTitle) {
          return info;
        }
      }
    }
    return null;
  }

  function showToast(text, undoCallback) {
    if (!document.body) return;
    let toast = document.querySelector('.gaim-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'gaim-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.textContent = '';

    const msg = document.createElement('span');
    msg.textContent = text;
    toast.appendChild(msg);

    if (undoCallback) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'gaim-toast-undo';
      undoBtn.textContent = 'Отменить';
      undoBtn.addEventListener('click', () => {
        hideToast();
        undoCallback();
      });
      toast.appendChild(undoBtn);
    }

    void toast.offsetWidth;
    toast.classList.add('is-visible');

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 4500);
  }

  function hideToast() {
    const toast = document.querySelector('.gaim-toast');
    if (toast) toast.classList.remove('is-visible');
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function closeMenu(menuEl) {
    const esc = new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true
    });
    (menuEl || document).dispatchEvent(esc);
    document.dispatchEvent(esc);

    setTimeout(() => {
      if (menuEl && menuEl.isConnected && getComputedStyle(menuEl).display !== 'none') {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
    }, 60);
  }

  function refreshUI() {
    applyHiddenState();
    renderArchiveList();
    updateBadgeAndRail();
    updateArchiveAllButton();
  }

  async function archiveThread(info) {
    if (!info || !info.id) return;
    if (storageReadyPromise) await storageReadyPromise;

    const prev = archived[info.id];
    const entry = {
      id: info.id,
      title: info.title || prev?.title || 'Без названия',
      archivedAt: Date.now()
    };
    if (info.iconUrl || prev?.iconUrl) entry.iconUrl = info.iconUrl || prev.iconUrl;
    if (info.url || prev?.url) entry.url = info.url || prev.url;

    archived[info.id] = entry;
    persistArchived();
    refreshUI();

    showToast('Чат перемещён в архив', () => {
      unarchiveThread(info.id, { silent: true });
    });
  }

  async function archiveAllVisible() {
    if (storageReadyPromise) await storageReadyPromise;

    const items = getVisibleUnarchivedThreads();
    if (items.length === 0) return;

    const now = Date.now();
    const addedIds = [];
    items.forEach((info, idx) => {
      const entry = {
        id: info.id,
        title: info.title || 'Без названия',
        archivedAt: now + (items.length - idx)
      };
      if (info.iconUrl) entry.iconUrl = info.iconUrl;
      if (info.url) entry.url = info.url;
      archived[info.id] = entry;
      addedIds.push(info.id);
    });

    persistArchived();
    refreshUI();

    showToast(`В архив перемещено: ${addedIds.length}`, () => {
      for (const id of addedIds) {
        delete archived[id];
      }
      persistArchived();
      refreshUI();
    });
  }

  async function unarchiveThread(id, opts = {}) {
    if (storageReadyPromise) await storageReadyPromise;
    if (!id || !archived[id]) return;

    const removed = archived[id];
    delete archived[id];
    persistArchived();
    refreshUI();

    if (!opts.silent) {
      showToast('Чат возвращён в «Недавнее»', () => {
        archived[id] = removed;
        persistArchived();
        refreshUI();
      });
    }
  }

  function openArchivedThread(entry) {
    if (!entry || !entry.id) return;
    const btn = document.querySelector(`[data-xid="threads-list-root"] [data-thread-id="${CSS.escape(entry.id)}"]`);
    if (btn) {
      btn.click();
      return;
    }
    if (entry.url) {
      window.location.href = entry.url;
      return;
    }
    showToast('Чат пока не загружен в списке Google');
  }

  function applyHiddenState() {
    const buttons = document.querySelectorAll('[data-xid="threads-list-root"] [data-thread-id]');
    let dirty = false;

    for (const btn of buttons) {
      const id = btn.getAttribute('data-thread-id');
      const item = btn.closest('[role="listitem"], .j8c53');
      if (!item) continue;

      if (id && archived[id]) {
        item.classList.add('gaim-archived-hidden');
        const titleEl = item.querySelector('.Se0jFd');
        const freshTitle = (titleEl?.textContent || '').trim();
        const thumbEl = item.querySelector('img.RKMwI');
        const freshIcon = thumbEl?.getAttribute('src') || undefined;
        if (freshTitle && freshTitle !== archived[id].title) {
          archived[id].title = freshTitle;
          dirty = true;
        }
        if (freshIcon && freshIcon !== archived[id].iconUrl) {
          archived[id].iconUrl = freshIcon;
          dirty = true;
        }
      } else {
        item.classList.remove('gaim-archived-hidden');
      }
    }

    if (dirty) persistArchived();
  }

  function buildArchiveSection() {
    const section = document.createElement('div');
    section.className = 'gaim-archive-section';
    section.setAttribute('data-gaim-archive-section', 'true');
    if (isDrawerOpen) section.classList.add('is-open');

    // Expandable panel above the "Архив" button
    const panel = document.createElement('div');
    panel.className = 'gaim-archive-panel';
    panel.id = 'gaim-archive-panel';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Архив чатов');

    const searchWrap = document.createElement('div');
    searchWrap.className = 'gaim-archive-search-wrap';
    searchWrap.style.display = 'none';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'gaim-archive-search';
    searchInput.placeholder = 'Поиск в архиве…';
    searchInput.setAttribute('aria-label', 'Поиск в архиве');
    searchInput.value = searchQuery;
    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      renderArchiveList();
    });
    searchWrap.appendChild(searchInput);

    const list = document.createElement('div');
    list.className = 'gaim-archive-list';
    list.setAttribute('role', 'list');

    panel.appendChild(searchWrap);
    panel.appendChild(list);

    // Main toggle button ("Архив")
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'gaim-archive-toggle';
    toggleBtn.setAttribute('aria-expanded', String(isDrawerOpen));
    toggleBtn.setAttribute('aria-controls', 'gaim-archive-panel');

    const iconSpan = document.createElement('span');
    iconSpan.className = 'gaim-archive-toggle-icon';
    iconSpan.appendChild(createSvg(PATH_ARCHIVE, 22));

    const labelSpan = document.createElement('span');
    labelSpan.className = 'gaim-archive-toggle-label';
    labelSpan.textContent = 'Архив';

    const badge = document.createElement('span');
    badge.className = 'gaim-archive-badge';

    const chevron = document.createElement('span');
    chevron.className = 'gaim-archive-chevron';
    chevron.appendChild(createSvg(PATH_CHEVRON_UP, 18));

    toggleBtn.appendChild(iconSpan);
    toggleBtn.appendChild(labelSpan);
    toggleBtn.appendChild(badge);
    toggleBtn.appendChild(chevron);

    toggleBtn.addEventListener('click', () => {
      if (Object.keys(archived).length === 0) return;
      setDrawerOpen(!isDrawerOpen);
    });

    // "Архивировать всё" button directly below "Архив" (above "Настройки")
    const archiveAllBtn = document.createElement('button');
    archiveAllBtn.type = 'button';
    archiveAllBtn.className = 'gaim-archive-all-btn';
    archiveAllBtn.setAttribute('aria-label', 'Архивировать все чаты из «Недавнего»');

    const allIconSpan = document.createElement('span');
    allIconSpan.className = 'gaim-archive-toggle-icon';
    allIconSpan.appendChild(createSvg(PATH_ARCHIVE_ALL, 22));

    const allLabelSpan = document.createElement('span');
    allLabelSpan.className = 'gaim-archive-toggle-label';
    allLabelSpan.textContent = 'Архивировать всё';

    const allBadge = document.createElement('span');
    allBadge.className = 'gaim-archive-badge gaim-archive-all-badge';

    archiveAllBtn.appendChild(allIconSpan);
    archiveAllBtn.appendChild(allLabelSpan);
    archiveAllBtn.appendChild(allBadge);

    archiveAllBtn.addEventListener('click', () => {
      archiveAllVisible();
    });

    section.appendChild(panel);
    section.appendChild(toggleBtn);
    section.appendChild(archiveAllBtn);
    return section;
  }

  function setDrawerOpen(open) {
    isDrawerOpen = Boolean(open);
    setStorage({ [OPEN_STATE_KEY]: isDrawerOpen });
    const section = document.querySelector('[data-gaim-archive-section]');
    if (!section) return;
    section.classList.toggle('is-open', isDrawerOpen);
    const toggleBtn = section.querySelector('.gaim-archive-toggle');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(isDrawerOpen));
    if (isDrawerOpen) renderArchiveList();
  }

  function renderArchiveList() {
    const section = document.querySelector('[data-gaim-archive-section]');
    if (!section) return;
    const list = section.querySelector('.gaim-archive-list');
    const searchWrap = section.querySelector('.gaim-archive-search-wrap');
    if (!list) return;

    const allEntries = Object.values(archived).sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));

    if (searchWrap) {
      searchWrap.style.display = allEntries.length >= 8 ? '' : 'none';
      if (allEntries.length < 8 && searchQuery) {
        searchQuery = '';
        const input = searchWrap.querySelector('input');
        if (input) input.value = '';
      }
    }

    const q = searchQuery.trim().toLowerCase();
    const entries = q ? allEntries.filter((e) => (e.title || '').toLowerCase().includes(q)) : allEntries;
    const activeId = getActiveThreadIdFromUrl();

    list.textContent = '';

    if (allEntries.length === 0) {
      return;
    }

    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gaim-archive-empty';
      empty.textContent = 'Ничего не найдено.';
      list.appendChild(empty);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'gaim-archive-row';
      row.setAttribute('role', 'listitem');
      row.setAttribute('data-gaim-archived-id', entry.id);
      if (activeId && activeId === entry.id) row.classList.add('is-active');

      const hasDomNode = Boolean(
        document.querySelector(`[data-xid="threads-list-root"] [data-thread-id="${CSS.escape(entry.id)}"]`)
      );
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'gaim-archive-open-btn';
      if (!hasDomNode && !entry.url) openBtn.classList.add('is-unavailable');
      openBtn.title = entry.title;

      const titleSpan = document.createElement('span');
      titleSpan.className = 'gaim-archive-row-title';
      titleSpan.textContent = entry.title;
      openBtn.appendChild(titleSpan);

      if (entry.iconUrl) {
        const img = document.createElement('img');
        img.className = 'gaim-archive-row-thumb';
        img.src = entry.iconUrl;
        img.alt = '';
        img.loading = 'lazy';
        openBtn.appendChild(img);
      }

      openBtn.addEventListener('click', () => openArchivedThread(entry));

      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'gaim-archive-restore-btn';
      restoreBtn.title = 'Вернуть из архива';
      restoreBtn.setAttribute('aria-label', `Вернуть «${entry.title}» из архива`);
      restoreBtn.appendChild(createSvg(PATH_UNARCHIVE, 18));
      restoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        unarchiveThread(entry.id);
      });

      row.appendChild(openBtn);
      row.appendChild(restoreBtn);
      list.appendChild(row);
    }
  }

  function updateBadgeAndRail() {
    const count = Object.keys(archived).length;
    const section = document.querySelector('[data-gaim-archive-section]');
    const toggleBtn = section?.querySelector('.gaim-archive-toggle');
    const badge = toggleBtn?.querySelector('.gaim-archive-badge');

    if (badge) badge.textContent = count > 0 ? String(count) : '';
    if (toggleBtn) toggleBtn.disabled = count === 0;

    if (count === 0 && isDrawerOpen) {
      isDrawerOpen = false;
      if (section) section.classList.remove('is-open');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
      setStorage({ [OPEN_STATE_KEY]: false });
    }

    const railBtns = document.querySelectorAll('.gaim-rail-archive-btn');
    for (const railBtn of railBtns) {
      railBtn.classList.toggle('has-items', count > 0);
      railBtn.disabled = count === 0;
      const label = count > 0 ? `Архив (${count})` : 'Архив';
      railBtn.setAttribute('aria-label', label);
      railBtn.title = label;
    }
  }

  function updateArchiveAllButton() {
    const btn = document.querySelector('[data-gaim-archive-section] .gaim-archive-all-btn');
    if (!btn) return;
    const visibleCount = getVisibleUnarchivedThreads().length;
    const badge = btn.querySelector('.gaim-archive-all-badge');
    if (badge) badge.textContent = visibleCount > 0 ? String(visibleCount) : '';
    btn.disabled = visibleCount === 0;
  }

  function ensureSidebarSection() {
    const sidebar = document.querySelector('[data-xid="BVEPif"]');
    if (!sidebar) return false;
    const footer = sidebar.querySelector('.UHDKPe');
    if (!footer || !footer.parentElement) return false;

    if (!sidebar.querySelector('[data-gaim-archive-section]')) {
      const section = buildArchiveSection();
      footer.parentElement.insertBefore(section, footer);
      renderArchiveList();
      updateBadgeAndRail();
      updateArchiveAllButton();
      return true;
    }
    return false;
  }

  function openSidebarAndArchive() {
    const openSidebarBtn = document.querySelector(
      '[data-xid="m3fCN"] .qEn1od button.ONx74b, [data-xid="m3fCN"] button[aria-label="Открыть боковую панель"]'
    );
    if (openSidebarBtn) {
      pendingOpenArchive = false;
      openSidebarBtn.click();
      setDrawerOpen(true);
      return true;
    }
    // Homepage placeholder rail (.PnNbc) hasn't hydrated [data-xid="m3fCN"] yet — trigger it
    pendingOpenArchive = true;
    const placeholderOpenBtn = document.querySelector('.PnNbc .iXiiDe[data-lhsb="open"]');
    const placeholderRail = document.querySelector('.PnNbc');
    if (placeholderRail) {
      placeholderRail.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    }
    if (placeholderOpenBtn) {
      placeholderOpenBtn.click();
    }
    return false;
  }

  function ensureRailButton() {
    // Support both hydrated rail (.XeJWVd) and homepage static placeholder rail (.PnNbc .ldelsc)
    const railFooters = document.querySelectorAll('[data-xid="m3fCN"] .XeJWVd, .PnNbc .ldelsc');
    let added = false;

    for (const railFooter of railFooters) {
      if (railFooter.querySelector('.gaim-rail-archive-wrap')) continue;

      const wrap = document.createElement('div');
      wrap.className = 'gaim-rail-archive-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gaim-rail-archive-btn';
      btn.setAttribute('aria-label', 'Архив');
      btn.title = 'Архив';
      btn.appendChild(createSvg(PATH_ARCHIVE, 22));

      const dot = document.createElement('span');
      dot.className = 'gaim-rail-archive-dot';
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (Object.keys(archived).length === 0) return;
        openSidebarAndArchive();
      });

      wrap.appendChild(btn);
      railFooter.insertBefore(wrap, railFooter.firstChild);
      added = true;
    }

    if (added) updateBadgeAndRail();
    return added;
  }

  function ensureMenuItems() {
    const menus = document.querySelectorAll('div[role="menu"]');
    for (const menuEl of menus) {
      const deleteItem = menuEl.querySelector('[data-id="deleteButton"]');
      if (!deleteItem || !deleteItem.parentElement) continue;
      if (menuEl.querySelector('[data-id="gaimArchiveButton"]')) continue;

      const info = findThreadInfoFromMenu(menuEl);
      if (!info) continue;

      const isAlreadyArchived = Boolean(archived[info.id]);

      const wrapper = document.createElement('div');
      wrapper.className = 'zJrqFf';
      wrapper.setAttribute('role', 'none');
      wrapper.setAttribute('data-id', 'gaimArchiveButton');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.className = 'w7Y0zd gaim-menu-btn';
      const actionLabel = isAlreadyArchived ? 'Вернуть из архива' : 'В архив';
      btn.setAttribute('aria-label', `${actionLabel} цепочку "${info.title}"`);

      const icon = createSvg(
        isAlreadyArchived ? PATH_UNARCHIVE : PATH_ARCHIVE,
        22,
        'EQxvpc EpPcde gaim-menu-icon'
      );
      const text = document.createElement('span');
      text.className = 'R0NjJb';
      text.textContent = actionLabel;

      btn.appendChild(icon);
      btn.appendChild(text);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(menuEl);
        if (isAlreadyArchived) {
          unarchiveThread(info.id);
        } else {
          archiveThread(info);
        }
      });

      wrapper.appendChild(btn);
      deleteItem.parentElement.insertBefore(wrapper, deleteItem);
    }
  }

  function captureActionClick(e) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const actionBtn = target.closest('[id^="actions-button-"], button.fMed7');
    if (!actionBtn) return;

    const info = getThreadInfoFromElement(actionBtn);
    if (info) {
      lastMenuThread = info;
      ensureMenuItems();
      scheduleSync();
    }
  }

  function syncAll() {
    rafScheduled = false;
    ensureSidebarSection();
    ensureRailButton();
    if (pendingOpenArchive) {
      const openSidebarBtn = document.querySelector(
        '[data-xid="m3fCN"] .qEn1od button.ONx74b, [data-xid="m3fCN"] button[aria-label="Открыть боковую панель"]'
      );
      if (openSidebarBtn) {
        pendingOpenArchive = false;
        openSidebarBtn.click();
        setDrawerOpen(true);
      }
    }
    applyHiddenState();
    ensureMenuItems();
    updateArchiveAllButton();
    syncActiveThreadUrl();
  }

  function scheduleSync() {
    if (rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(syncAll);
  }

  function init() {
    // 1. Start reading storage immediately (in parallel with page parsing)
    storageReadyPromise = getStorage([STORAGE_KEY, OPEN_STATE_KEY]).then((data) => {
      if (data[STORAGE_KEY] && typeof data[STORAGE_KEY] === 'object') {
        archived = data[STORAGE_KEY];
      }
      isDrawerOpen = Boolean(data[OPEN_STATE_KEY]);
      storageLoaded = true;

      const section = document.querySelector('[data-gaim-archive-section]');
      if (section) {
        section.classList.toggle('is-open', isDrawerOpen);
        const toggleBtn = section.querySelector('.gaim-archive-toggle');
        if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(isDrawerOpen));
      }

      refreshUI();
      syncActiveThreadUrl();
    });

    // 2. Capture thread info before Google opens the flyout menu
    document.addEventListener('pointerdown', captureActionClick, true);
    document.addEventListener('click', captureActionClick, true);
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter' || e.key === ' ') captureActionClick(e);
      },
      true
    );

    // 3. Keep tabs in sync when archiving/unarchiving in another tab
    try {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        if (changes[STORAGE_KEY]) {
          archived = changes[STORAGE_KEY].newValue || {};
          refreshUI();
        }
        if (changes[OPEN_STATE_KEY]) {
          isDrawerOpen = Boolean(changes[OPEN_STATE_KEY].newValue);
          const section = document.querySelector('[data-gaim-archive-section]');
          if (section) {
            section.classList.toggle('is-open', isDrawerOpen);
            const toggleBtn = section.querySelector('.gaim-archive-toggle');
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(isDrawerOpen));
            if (isDrawerOpen) renderArchiveList();
          }
        }
      });
    } catch {
      // Ignore if unavailable
    }

    // 4. Mount UI and observe DOM changes (document_idle)
    syncAll();
    setTimeout(syncAll, 300);
    setTimeout(syncAll, 1000);

    const observer = new MutationObserver(() => {
      scheduleSync();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  init();
})();
