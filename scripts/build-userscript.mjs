import { mkdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const sources = [
  'src/core.js',
  'src/adapters/registry.js',
  'src/adapters/bilibili.js',
  'src/adapters/youtube.js',
  'src/adapters/generic-html5.js',
  'src/engine.js',
  'src/page-bridge.js',
];
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
const css = await readFile(new URL('src/styles.css', root), 'utf8');
const files = await Promise.all(sources.map(path => readFile(new URL(path, root), 'utf8')));

const header = `// ==UserScript==
// @name         SkipAD
// @namespace    https://github.com/bwwq/AIskipAD
// @version      ${manifest.version}
// @description  用 AI 识别视频字幕中的广告并跳过，支持 Bilibili、YouTube 与自定义适配器
// @license      MIT
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.youtube.com/*
// @run-at       document-start
// @noframes
// @sandbox      JavaScript
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==`;

const entry = String.raw`
  const Engine = globalThis.SkipADEngine;
  const Registry = globalThis.SkipADAdapters;
  const Core = globalThis.SkipADCore;
  const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
  const defaults = Engine.settingsFrom();
  let settings = Engine.settingsFrom(GM_getValue(Engine.SETTINGS_KEY));
  let engine = null;

  function request(options) {
    const { purpose, url, apiKey = '', payload } = options;
    const model = purpose === 'model';
    if (!model && (purpose !== 'subtitle' || !Core.bilibiliSubtitleUrl(url))) {
      return Promise.reject(new Error('不允许转发该字幕地址'));
    }
    return new Promise((resolve, reject) => {
      let handle;
      let timer;
      const finish = (callback, value) => { clearTimeout(timer); callback(value); };
      const timeout = () => {
        finish(reject, new Error('请求超时'));
        handle?.abort();
      };
      const headers = model ? { 'Content-Type': 'application/json' } : {};
      if (model && apiKey) headers.Authorization = 'Bearer ' + apiKey;
      timer = setTimeout(timeout, model ? 45_000 : 10_000);
      try {
        handle = GM_xmlhttpRequest({
          url, headers, method: model ? 'POST' : 'GET', data: model ? JSON.stringify(payload) : undefined,
          anonymous: true, redirect: 'error',
          onload(response) {
            if (response.status < 200 || response.status >= 300) {
              finish(reject, new Error('HTTP ' + response.status));
            } else if (typeof response.responseText !== 'string' || response.responseText.length > 5_000_000) {
              finish(reject, new Error('响应无效或超过大小限制'));
            } else finish(resolve, response.responseText);
          },
          onerror() { finish(reject, new Error('网络请求失败，请检查地址、连接和重定向')); },
          onabort() { finish(reject, new Error('请求已取消')); },
        });
      } catch { finish(reject, new Error('脚本管理器拒绝了请求')); }
    });
  }

  let styleInjected = false;
  function injectStyle() {
    if (styleInjected) return;
    if (!document.head && !document.documentElement) {
      document.addEventListener('DOMContentLoaded', injectStyle, { once: true });
      return;
    }
    styleInjected = true;
    GM_addStyle(skipadCss);
  }

  function activate(force = false) {
    if (engine) return engine;
    if (!force && !Registry.match(location.href, { genericDomains: settings.genericDomains })) return null;
    injectStyle();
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
  const cache = Engine.createResultStore({ get: GM_getValue, set: GM_setValue });
  const platform = {
    bridge, fetch: skipadFetch, request, cache,
    save(next) {
      settings = Engine.settingsFrom(next);
      if (JSON.stringify(settings) === JSON.stringify(defaults)) GM_deleteValue(Engine.SETTINGS_KEY);
      else GM_setValue(Engine.SETTINGS_KEY, settings);
    },
    addPanelStyle(shadow) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(skipadCss);
        shadow.adoptedStyleSheets = [sheet];
      } catch {
        const style = document.createElement('style');
        style.textContent = skipadCss;
        shadow.append(style);
      }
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
  if (typeof GM_addValueChangeListener === 'function') {
    GM_addValueChangeListener(Engine.SETTINGS_KEY, (_key, _old, next, remote) => {
      if (!remote) return;
      settings = Engine.settingsFrom(next);
      if (engine) engine.applySettings(settings);
      else activate();
    });
  }
  Registry.subscribe(() => activate());
  const openSettings = () => { activate(true).openSettings(); };
  GM_registerMenuCommand('打开 SkipAD 设置', openSettings);

  function describe(adapter) {
    return adapter ? { id: adapter.id, name: adapter.name, priority: adapter.priority } : null;
  }
  const copyToPage = value => typeof cloneInto === 'function' && value !== null ? cloneInto(value, page) : value;
  const publicApi = {
    registerAdapter(adapter) { return Registry.register(adapter?.wrappedJSObject ?? adapter, true); },
    listAdapters() { return copyToPage(Registry.list().map(describe)); },
    getActiveAdapter() { return copyToPage(describe(Registry.match(location.href, { genericDomains: settings.genericDomains }))); },
    openSettings,
  };
  try {
    const exposed = typeof exportFunction === 'function' && typeof cloneInto === 'function' ? cloneInto({}, page) : {};
    for (const [name, method] of Object.entries(publicApi)) {
      exposed[name] = typeof exportFunction === 'function' ? exportFunction(method, page) : method;
    }
    Object.defineProperty(page, 'SkipAD', { value: exposed, configurable: true });
  } catch { /* 禁止访问页面对象时，内置适配器和油猴菜单仍可用。 */ }
  activate();
})();
`;

const code = [
  header, '', '(() => {', "  'use strict';",
  '  const skipadFetch = window.fetch.bind(window);',
  `  const skipadCss = ${JSON.stringify(css)};`,
  ...files.map(file => file.trimEnd()), entry,
].join('\n\n');

await mkdir(new URL('dist/', root), { recursive: true });
await writeFile(new URL('dist/skipad.user.js', root), code);
console.log('已生成 dist/skipad.user.js');
