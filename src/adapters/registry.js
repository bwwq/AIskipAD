(() => {
  'use strict';

  const adapters = new Map();
  const listeners = new Set();
  const required = ['match', 'getRouteKey', 'findVideo', 'getPlayerRoot', 'getIdentity', 'getSubtitles',
    'getProgressTargets', 'getControlHost', 'getToastHost'];
  const optional = ['isPlaybackBlocked', 'watchNavigation'];

  function normalizeDomains(value) {
    const domains = new Set();
    for (const item of Array.isArray(value) ? value : String(value ?? '').split(/[,，\s]+/u)) {
      const host = String(item).trim().replace(/\.$/, '').toLowerCase();
      if (!host || /[/:@?#%*\\]/.test(host)) continue;
      try {
        const { hostname } = new URL(`https://${host}`);
        if (/^[\da-z-]+(?:\.[\da-z-]+)*$/i.test(hostname)) domains.add(hostname);
      } catch { /* 跳过无效域名。 */ }
    }
    return [...domains];
  }

  function register(adapter, external = false) {
    if (typeof adapter?.id !== 'string' || !/^[a-z][\w-]*$/.test(adapter.id) || typeof adapter.name !== 'string' || !adapter.name.trim()
        || !Number.isFinite(adapter.priority)) throw new TypeError('适配器需要有效的 id、name 和 priority');
    if (adapters.has(adapter.id)) throw new Error(`适配器已注册：${adapter.id}`);
    const entry = { id: adapter.id, name: adapter.name, priority: adapter.priority, external };
    for (const name of [...required, ...optional]) {
      const method = adapter[name];
      if (typeof method === 'function') entry[name] = method.bind(adapter);
      else if (required.includes(name) || method != null) throw new TypeError(`适配器方法无效：${name}`);
    }
    // 供 Node 测试及站点源码复用的纯逻辑保持可访问。
    if (!external) {
      for (const [key, value] of Object.entries(adapter)) if (!(key in entry)) entry[key] = value;
    }
    adapters.set(entry.id, Object.freeze(entry));
    for (const listener of listeners) listener();
    return entry.id;
  }

  function list() {
    return [...adapters.values()].sort((a, b) => b.priority - a.priority);
  }

  function match(href, preferences = {}) {
    let url;
    try { url = new URL(href); } catch { return null; }
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    for (const adapter of list()) {
      try {
        if (adapter.match(new URL(url.href), adapter.id === 'generic-html5' ? preferences : undefined)) return adapter;
      } catch { /* 一个自定义适配器失败时继续匹配。 */ }
    }
    return null;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  globalThis.SkipADAdapters = Object.freeze({ register, list, match, subscribe, normalizeDomains });
})();
