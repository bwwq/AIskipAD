(() => {
  'use strict';

  const Engine = globalThis.SkipADEngine;
  const Registry = globalThis.SkipADAdapters;

  async function send(message) {
    const reply = await chrome.runtime.sendMessage(message);
    if (!reply || reply.error) throw new Error(reply?.error || 'SkipAD 后台暂不可用');
    return reply.value;
  }

  const storage = {
    get: async () => (await chrome.storage.local.get(Engine.SETTINGS_KEY))[Engine.SETTINGS_KEY],
    save: settings => chrome.storage.local.set({ [Engine.SETTINGS_KEY]: settings }),
    request: options => send({ type: 'SKIPAD_HTTP_REQUEST', ...options }),
    cache: operation => send({ type: 'SKIPAD_CACHE', operation }),
  };

  async function settingsPage() {
    const embedded = window !== window.top;
    let parentOrigin;
    if (embedded) {
      try {
        parentOrigin = await send({ type: 'SKIPAD_SETTINGS_VALIDATE', ticket: location.hash.slice(1) });
      } catch { return; }
    } else document.body.classList.add('skipad-standalone');
    const view = Engine.createSettingsForm(storage, await storage.get());
    view.setSiteInfo({ active: '', adapters: Registry.list() });
    document.body.append(view.form);
    if (!embedded) return;

    window.addEventListener('message', event => {
      const info = event.data;
      if (event.source !== window.parent || event.origin !== parentOrigin || info?.type !== 'SKIPAD_SETTINGS_SITE'
          || typeof info.active !== 'string' || !Array.isArray(info.adapters)) return;
      const adapters = info.adapters.slice(0, 100).flatMap(item => typeof item?.name === 'string' && typeof item.id === 'string'
        ? [{ name: item.name.slice(0, 100), id: item.id.slice(0, 100) }] : []);
      view.setSiteInfo({ active: info.active.slice(0, 100), adapters });
    });
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        window.parent.postMessage({ type: 'SKIPAD_SETTINGS_CLOSE' }, parentOrigin);
      }
    });
    window.parent.postMessage({ type: 'SKIPAD_SETTINGS_READY' }, parentOrigin);
  }

  if (location.protocol === 'chrome-extension:') {
    void settingsPage().catch(() => {});
    return;
  }

  function mountSettings(host, close) {
    const extensionOrigin = chrome.runtime.getURL('').replace(/\/$/, '');
    const fallback = document.createElement('button');
    fallback.type = 'button';
    fallback.className = 'skipad-button skipad-frame-fallback';
    fallback.textContent = '在扩展页面打开配置';
    fallback.hidden = true;
    fallback.addEventListener('click', () => { void send({ type: 'SKIPAD_OPEN_SETTINGS_PAGE' }).catch(() => {}); });
    let frame;
    let siteInfo;
    let timer;
    let ready = false;
    let revision = 0;

    function updateSite() {
      if (ready && siteInfo) frame.contentWindow.postMessage({ type: 'SKIPAD_SETTINGS_SITE', ...siteInfo }, extensionOrigin);
    }

    window.addEventListener('message', event => {
      if (!frame || event.source !== frame.contentWindow || event.origin !== extensionOrigin) return;
      if (event.data?.type === 'SKIPAD_SETTINGS_READY') {
        ready = true;
        clearTimeout(timer);
        fallback.hidden = true;
        updateSite();
      } else if (event.data?.type === 'SKIPAD_SETTINGS_CLOSE') close();
    });

    async function reattach() {
      const current = ++revision;
      clearTimeout(timer);
      ready = false;
      frame?.remove();
      frame = null;
      fallback.hidden = true;
      try {
        const ticket = await send({ type: 'SKIPAD_SETTINGS_TICKET' });
        if (current !== revision) return;
        frame = document.createElement('iframe');
        frame.className = 'skipad-settings-frame';
        frame.title = 'SkipAD 配置与规则';
        frame.referrerPolicy = 'no-referrer';
        frame.src = `${chrome.runtime.getURL('src/settings.html')}#${ticket}`;
        host.prepend(frame);
        timer = setTimeout(() => {
          frame?.remove();
          frame = null;
          fallback.hidden = false;
        }, 3000);
      } catch { if (current === revision) fallback.hidden = false; }
    }

    host.append(fallback);
    void reattach();
    return { setSiteInfo(info) { siteInfo = info; updateSite(); }, reattach };
  }

  let engine = null;
  let settings = Engine.settingsFrom();
  let initialized = false;
  function activate(force = false) {
    if (engine || !initialized) return engine;
    if (!force && !Registry.match(location.href, { genericDomains: settings.genericDomains })) return null;
    engine = Engine.create(platform, settings);
    return engine;
  }

  function onNavigation() {
    if (engine) engine.refresh();
    else activate();
  }

  const bridge = Engine.createPageClient((type, data) => {
    if (engine) engine.pageChanged(type, data);
    else if (type === 'navigation') activate();
  });
  const platform = {
    ...storage, bridge, fetch: window.fetch.bind(window), mountSettings,
    addPanelStyle(shadow) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = chrome.runtime.getURL('src/styles.css');
      shadow.append(link);
      void send({ type: 'SKIPAD_PANEL_STYLE' }).then(css => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        shadow.adoptedStyleSheets = [sheet];
        link.remove();
      }).catch(() => {});
    },
  };
  if (bridge.site) {
    window.addEventListener('popstate', onNavigation);
    window.navigation?.addEventListener('currententrychange', onNavigation);
    if (bridge.site === 'youtube') {
      document.addEventListener('yt-navigate-finish', onNavigation);
      document.addEventListener('yt-page-data-updated', onNavigation);
    }
  }

  const ready = storage.get().then(stored => { if (!initialized) settings = Engine.settingsFrom(stored); })
    .catch(() => {}).then(() => { initialized = true; activate(); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[Engine.SETTINGS_KEY]) return;
    settings = Engine.settingsFrom(changes[Engine.SETTINGS_KEY].newValue);
    initialized = true;
    if (engine) engine.applySettings(settings);
    else activate();
  });
  Registry.subscribe(() => activate());
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== 'SKIPAD_OPEN_SETTINGS') return false;
    void ready.then(() => activate(true)?.openSettings());
    respond(true);
    return false;
  });
})();
