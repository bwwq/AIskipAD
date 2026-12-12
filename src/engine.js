(() => {
  'use strict';

  const Core = globalThis.SkipADCore;
  const Registry = globalThis.SkipADAdapters;
  const { CATEGORY_LABEL } = Core;
  const SETTINGS_KEY = 'skipad_settings_v1';
  const CACHE_KEY = 'skipad_cache_v4';
  const DEFAULT_SETTINGS = Object.freeze({
    baseUrl: '', apiKey: '', model: '',
    enabled: true, autoSkip: true, sponsor: true, selfpromo: true, sendDescription: true,
    minConfidence: 0.8, genericDomains: Object.freeze([]),
  });
  const PRESETS = [
    ['DeepSeek', 'https://api.deepseek.com', 'deepseek-flash'],
    ['硅基流动', 'https://api.siliconflow.cn/v1', 'deepseek-ai/DeepSeek-V4-Flash'],
    ['OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini'],
    ['Gemini（OpenAI 兼容）', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-4-hydrogen'],
    ['本地 Ollama', 'http://localhost:11434/v1', 'qwen2.5:7b'],
  ];
  const BADGES = { found: '●', clean: '●', analyzing: '◌', error: '!', noSubtitle: '／', waitingCaption: 'CC' };
  const WATCHED_NODES = 'video, track, .bpx-player-progress, .bpx-player-shadow-progress-area, .bpx-player-mini-progress, '
    + '.bpx-player-control-bottom-right, .bpx-player-video-area, .ytp-progress-bar, .ytp-right-controls, .skipad-overlay, .skipad-control';
  const videoEvents = ['loadedmetadata', 'durationchange'];
  const waitingForCaption = kind => kind === 'waitingCaption' || kind === 'noSubtitle';
  const configured = settings => Boolean(settings.baseUrl && settings.model);
  const range = segment => `${Core.formatTime(segment.start)} – ${Core.formatTime(segment.end)}`;

  function settingsFrom(stored) {
    const settings = { ...DEFAULT_SETTINGS };
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      const value = stored?.[key];
      if (typeof value === typeof DEFAULT_SETTINGS[key] && value != null) settings[key] = value;
    }
    settings.minConfidence = Number.isFinite(settings.minConfidence) ? Math.max(0, Math.min(1, settings.minConfidence)) : 0.8;
    settings.genericDomains = Object.freeze(Registry.normalizeDomains(settings.genericDomains));
    return Object.freeze(settings);
  }

  function modelRequest(config, messages) {
    if (!configured(config)) throw new Error('请先填写 Base URL 和 Model');
    return {
      purpose: 'model', url: Core.normalizeApiUrl(config.baseUrl), apiKey: config.apiKey,
      payload: { model: config.model, messages, temperature: 0.1, stream: false },
    };
  }

  async function chatCompletion(platform, config, messages) {
    const text = await platform.request(modelRequest(config, messages));
    let response;
    try { response = JSON.parse(text); } catch { throw new Error('模型接口未返回 JSON'); }
    if (response?.error) throw new Error('模型接口返回错误，请检查模型与接口配置');
    const content = response?.choices?.[0]?.message?.content;
    const result = Array.isArray(content) ? content.map(part => part?.text || '').join('') : content;
    if (typeof result !== 'string' || !result.trim()) throw new Error('接口未返回有效的模型回复');
    return result;
  }

  function redactError(error, key = '') {
    let message = Core.cleanText(error?.message || String(error));
    if (key) message = message.replaceAll(key, '••••');
    return message.replace(/https?:\/\/[^\s]+/gi, '[地址]').slice(0, 240);
  }

  function createResultStore(storage) {
    let queue = Promise.resolve();
    return operation => {
      const task = queue.then(async () => {
        const saved = await storage.get(CACHE_KEY);
        const version = saved?.version ?? 'initial';
        const cache = Core.createLruCache(200, saved?.entries);
        if (operation.action === 'clear') {
          // 版本随清空一起落盘，已开始的分析无法把旧记录写回。
          const version = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
          await storage.set(CACHE_KEY, { version, entries: [] });
        } else if (operation.action === 'set' && operation.version === version) {
          cache.set(operation.key, operation.record);
          await storage.set(CACHE_KEY, { version, entries: cache.entries() });
        } else if (operation.action === 'get') {
          const record = cache.get(operation.key);
          if (record) await storage.set(CACHE_KEY, { version, entries: cache.entries() });
          return { version, record };
        }
        return null;
      });
      queue = task.catch(() => {});
      return task;
    };
  }

  function createPageClient(onChange) {
    const site = location.protocol === 'https:' && ({ 'www.bilibili.com': 'bilibili', 'www.youtube.com': 'youtube' })[location.hostname];
    if (!site) return { site: '', ping() {}, getSnapshot: () => null, getCaptions: () => [] };
    const channel = 'SkipAD:page:v1';
    const captures = new Map();
    let captureSize = 0;
    let lastSnapshot;
    let lastPing = -Infinity;
    const send = type => window.postMessage({ channel, direction: 'to-page', type }, location.origin);
    const serialize = value => { try { return JSON.stringify(value); } catch { return ''; } };

    window.addEventListener('message', event => {
      const data = event.data;
      if (event.source !== window || event.origin !== location.origin || data?.channel !== channel
          || data.direction !== 'to-runtime' || data.site !== site) return;
      if (data.type === 'navigation') {
        lastPing = -Infinity;
        onChange('navigation');
      } else if (data.type === 'snapshot' && data.href === location.href && data.snapshot && typeof data.snapshot === 'object') {
        const signature = serialize(data.snapshot);
        if (!signature || signature.length > 1_400_000 || (lastSnapshot?.href === data.href && lastSnapshot.signature === signature)) return;
        const hadTracks = lastSnapshot?.href === data.href && Boolean(lastSnapshot.snapshot.tracks?.length);
        lastSnapshot = { href: data.href, signature, snapshot: data.snapshot };
        onChange('snapshot', { captionsAvailable: !hadTracks && Boolean(data.snapshot.tracks?.length) });
      } else if (data.type === 'caption') {
        const entry = data.entry;
        if (typeof entry?.id !== 'string' || !/^[\w-]{1,32}$/.test(entry.id)
            || typeof entry.language !== 'string' || entry.language.length > 40) return;
        const signature = site === 'bilibili' && Array.isArray(entry.tracks) ? serialize(entry.tracks) : entry.text;
        if (typeof signature !== 'string' || !signature || signature.length > 4_000_000) return;
        const key = `${entry.id}:${entry.language}:${entry.kind === 'asr' ? 'asr' : ''}`;
        const previous = captures.get(key);
        if (previous?.signature === signature) return;
        captures.delete(key);
        captureSize += signature.length - (previous?.signature.length ?? 0);
        captures.set(key, { entry, signature });
        while (captures.size > (site === 'bilibili' ? 100 : 20) || captureSize > 8_000_000) {
          const oldest = captures.keys().next().value;
          captureSize -= captures.get(oldest).signature.length;
          captures.delete(oldest);
        }
        onChange('caption', entry);
      }
    });
    send('hello');
    return {
      site,
      ping() {
        const now = performance.now();
        if (now - lastPing < 300) return;
        lastPing = now;
        send('snapshot');
      },
      getSnapshot: () => lastSnapshot?.href === location.href ? lastSnapshot.snapshot : null,
      getCaptions: id => [...captures.values()].filter(({ entry }) => entry.id === id).map(({ entry }) => entry),
    };
  }

  async function nativeFetch(fetcher, input, { timeout = 8000, ...options } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetcher(input, { ...options, signal: controller.signal });
      // Keep the timeout active until the body is downloaded.
      const body = await response.text();
      return { ok: response.ok, status: response.status, text: async () => body, json: async () => JSON.parse(body) };
    } catch (error) {
      if (controller.signal.aborted) throw new Error('字幕或视频信息请求超时');
      throw error;
    } finally { clearTimeout(timer); }
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(text, action, className = 'skipad-button') {
    const node = element('button', className, text);
    node.type = 'button';
    node.addEventListener('click', event => {
      event.stopPropagation();
      action();
    });
    return node;
  }

  function create(platform, initialSettings) {
    let settings = settingsFrom(initialSettings);
    let adapter = null;
    let routeKey = '';
    let video = null;
    let playerRoot = null;
    let identity = null;
    let duration = 0;
    let blocked = false;
    let started = false;
    let runToken = 0;
    let captionVersion = 0;
    let result = null;
    let subtitleInfo = null;
    let segments = [];
    let controller = Core.createSkipController();
    let status = { kind: 'waiting', text: '等待播放器' };
    let interval = null;
    let refreshTimer = null;
    let navigationCleanup;
    let control = null;
    let badge = null;
    const overlays = new Map();
    const positioned = new Set();
    let toast = null;
    let suppressedPrompt = '';
    let panel = null;
    const observer = new MutationObserver(records => {
      const isMountNode = node => node.nodeType === 1 && (node.matches(WATCHED_NODES) || node.querySelector(WATCHED_NODES));
      if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(isMountNode))) scheduleRefresh();
    });
    const blockObserver = new MutationObserver(() => {
      if (playbackBlocked() !== blocked) refresh();
    });

    function scheduleRefresh() {
      if (refreshTimer === null) refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 35);
    }

    function resetSession() {
      runToken++;
      started = false;
      duration = 0;
      result = null;
      subtitleInfo = null;
      segments = [];
      controller = Core.createSkipController();
      suppressedPrompt = '';
      dismissToast();
    }

    function playerContext(url, active = () => true) {
      const trustedBridge = !adapter.external && adapter.id === platform.bridge.site;
      return {
        url, document, video, playerRoot, currentIdentity: identity, enabled: settings.enabled,
        active, refresh: scheduleRefresh,
        parseWebVtt: Core.parseWebVtt,
        fetch: (input, options) => nativeFetch(platform.fetch, input, options),
        snapshot: trustedBridge ? platform.bridge.getSnapshot() : null,
        getCaptions: trustedBridge ? platform.bridge.getCaptions : () => [],
        ...(!adapter.external && adapter.id === 'bilibili' ? {
          requestSubtitle: url => platform.request({ purpose: 'subtitle', url }),
        } : {}),
      };
    }

    function listenToVideo(node, action) {
      node[action]('timeupdate', onTimeupdate);
      node[action]('seeking', onSeeking);
      node[action]('emptied', onEmptied);
      for (const event of videoEvents) node[action](event, refresh);
    }

    function onEmptied() {
      if (!playbackBlocked()) {
        identity = null;
        resetSession();
      }
      scheduleRefresh();
    }

    function bindVideo(next) {
      if (next === video) return;
      if (video) listenToVideo(video, 'removeEventListener');
      video = next;
      if (video) listenToVideo(video, 'addEventListener');
      identity = null;
      resetSession();
    }

    function bindPlayer(next) {
      if (next === playerRoot) return;
      observer.disconnect();
      blockObserver.disconnect();
      for (const overlay of overlays.values()) overlay.remove();
      overlays.clear();
      for (const node of positioned) node.classList.remove('skipad-position');
      positioned.clear();
      control?.remove();
      control = null;
      playerRoot = next;
      if (!playerRoot) return;
      observer.observe(playerRoot, { childList: true, subtree: true });
      if (adapter.isPlaybackBlocked) blockObserver.observe(playerRoot, { attributes: true, attributeFilter: ['class'] });
    }

    function bindAdapter(next, nextRoute) {
      if (next !== adapter) {
        navigationCleanup?.();
        bindVideo(null);
        bindPlayer(null);
        adapter = next;
        navigationCleanup = adapter?.watchNavigation?.(scheduleRefresh);
        if (adapter && interval === null) interval = setInterval(refresh, 1000);
        if (!adapter && interval !== null) { clearInterval(interval); interval = null; }
        updateSiteInfo();
      } else if (nextRoute === routeKey) return;
      routeKey = nextRoute;
      identity = null;
      resetSession();
    }

    function playbackBlocked() {
      return Boolean(adapter?.isPlaybackBlocked?.(video, playerRoot));
    }

    function readDuration() {
      const value = video?.duration;
      if (!(video?.readyState >= 1 && Number.isFinite(value) && value > 0)) return 0;
      const expected = identity?.durationHint;
      // YouTube 的媒体元素可在广告标记切换前后短暂保留贴片时长。
      return expected > 0 && Math.abs(expected - value) > 2 ? 0 : value;
    }

    function refresh() {
      try {
        const url = new URL(location.href);
        const next = Registry.match(url.href, { genericDomains: settings.genericDomains });
        bindAdapter(next, next?.getRouteKey(url) ?? '');
        if (!adapter) {
          setStatus('unsupported', '未适配站点');
          return;
        }
        bindVideo(document.documentElement ? adapter.findVideo(document) : null);
        bindPlayer(video ? adapter.getPlayerRoot(video, document) : null);
        if (video) platform.bridge.ping();
        const wasBlocked = blocked;
        blocked = playbackBlocked();
        if (blocked) {
          dismissToast();
          syncPlayerUi();
          if (!wasBlocked) renderCurrent();
          return;
        }
        const nextIdentity = video && adapter.getIdentity(playerContext(url));
        if (nextIdentity?.key !== identity?.key) {
          identity = nextIdentity || null;
          resetSession();
        } else if (nextIdentity) {
          const metadataChanged = nextIdentity.title !== identity.title || nextIdentity.metaText !== identity.metaText;
          identity = nextIdentity;
          if (metadataChanged) renderCurrent();
        }
        const length = identity ? readDuration() : 0;
        if (duration !== length || wasBlocked) {
          duration = length;
          if (result) applyResult();
          else renderSegments();
        }
        if (!settings.enabled) setStatus('disabled', '脚本已停用');
        else if (!configured(settings)) setStatus('unconfigured', '未配置 API');
        else if (!identity || !duration) setStatus('waiting', '等待视频身份与时长');
        else if (!started) void analyze();
        syncPlayerUi();
      } catch (error) {
        resetSession();
        for (const overlay of overlays.values()) overlay.remove();
        setStatus('error', `适配器错误 · ${redactError(error, settings.apiKey)}`);
      }
    }

    function sameVideo() {
      if (!adapter || !video?.isConnected || !identity) return false;
      const url = new URL(location.href);
      if (adapter.getRouteKey(url) !== routeKey || Registry.match(url.href, { genericDomains: settings.genericDomains }) !== adapter) return false;
      return playbackBlocked() || adapter.getIdentity(playerContext(url))?.key === identity.key;
    }

    function playbackIsCurrent() {
      try {
        if (!playbackBlocked() && duration && readDuration() === duration && sameVideo()) return true;
      } catch { /* 自定义适配器异常时停止本次操作。 */ }
      refresh();
      return false;
    }

    function applyResult() {
      segments = settings.enabled && configured(settings) && duration && result
        ? Core.normalizeAndMergeSegments(result.raw, duration, settings) : [];
      if (result && settings.enabled && configured(settings) && duration) {
        const text = segments.length ? `已发现 ${segments.length} 段广告` : '当前规则下无广告';
        setStatus(segments.length ? 'found' : 'clean', `${text}${result.cached ? ' · 本地缓存' : ''}`);
      }
      renderSegments();
    }

    async function analyze(force = false) {
      if (!identity || !duration || playbackBlocked() || !settings.enabled || !configured(settings)) return;
      const token = ++runToken;
      const active = () => {
        if (token !== runToken) return false;
        try { if (sameVideo()) return true; } catch {}
        refresh();
        return false;
      };
      const info = { ...identity, duration };
      const config = settings;
      const observedCaptions = captionVersion;
      const key = `${adapter.id}:${info.key}:${Core.md5(JSON.stringify([config.baseUrl, config.model, config.sendDescription]))}`;
      const context = playerContext(new URL(location.href), active);
      started = true;
      result = null;
      subtitleInfo = null;
      segments = [];
      dismissToast();
      setStatus('analyzing', '正在获取字幕');
      renderSegments();
      try {
        const cached = await platform.cache({ action: 'get', key }).catch(() => null);
        if (!active()) return;
        if (!force && Array.isArray(cached?.record?.raw)) {
          subtitleInfo = cached.record.subtitleInfo;
          result = { raw: cached.record.raw, cached: true };
          applyResult();
          return;
        }
        const transcript = await adapter.getSubtitles(info, context);
        if (!active()) return;
        const lines = Array.isArray(transcript?.lines) ? Core.subtitleLines(transcript.lines) : [];
        if (!lines.length) {
          setStatus(transcript?.pendingReason ? 'waitingCaption' : 'noSubtitle', transcript?.pendingReason || '无可用字幕');
          if (captionVersion !== observedCaptions) { started = false; scheduleRefresh(); }
          return;
        }
        const chapters = Array.isArray(transcript?.chapters) ? transcript.chapters : [];
        subtitleInfo = {
          language: Core.cleanText(transcript.language || info.subtitleLabel) || '未知',
          count: lines.length,
          sourceKind: transcript.sourceKind || 'subtitle',
          hasPinned: Boolean(Core.cleanText(transcript.pinnedComment)),
          chapterCount: chapters.length,
        };
        const promptInfo = {
          ...info,
          pinnedComment: transcript.pinnedComment || '',
          chapters,
          sourceKind: subtitleInfo.sourceKind,
        };
        const chunks = subtitleInfo.sourceKind === 'chapters' ? [''] : Core.chunkSubtitles(lines);
        const rawResults = [];
        for (let i = 0; i < chunks.length; i++) {
          setStatus('analyzing', `AI 分析中（${i + 1}/${chunks.length}）`);
          const text = await chatCompletion(platform, config, Core.buildPromptMessages(promptInfo, chunks[i], config));
          if (!active()) return;
          const parsed = Core.extractJsonFromLlmText(text, null);
          if (!parsed) throw new Error(`第 ${i + 1} 块未返回有效的广告 JSON`);
          for (const item of parsed) rawResults.push(item);
        }
        const raw = Core.normalizeAndMergeSegments(rawResults, duration || info.duration, { minConfidence: 0, minDuration: 4, merge: false });
        result = { raw, cached: false };
        if (cached) void platform.cache({ action: 'set', key, version: cached.version, record: { raw, subtitleInfo } }).catch(() => {});
        applyResult();
      } catch (error) {
        if (active()) setStatus('error', `识别失败 · ${redactError(error, config.apiKey)}`);
      }
    }

    function setStatus(kind, text) {
      if (status.kind === kind && status.text === text) return;
      status = { kind, text };
      updateControl();
      renderCurrent();
    }

    function updateControl() {
      if (!control) return;
      control.dataset.status = status.kind;
      control.setAttribute('aria-label', `AI 广告跳过，${status.text}`);
      control.title = `AI 广告跳过 · ${status.text}`;
      badge.textContent = status.kind === 'found' ? String(segments.length) : BADGES[status.kind] || '●';
    }

    function syncPlayerUi() {
      if (!playerRoot) return;
      const target = adapter.getControlHost(playerRoot);
      if (target?.host) {
        if (!control) {
          control = button('AI', () => togglePanel(), 'skipad-control');
          control.setAttribute('aria-haspopup', 'dialog');
          control.setAttribute('aria-expanded', String(Boolean(panel && !panel.shade.hidden)));
          badge = element('span', 'skipad-badge');
          badge.setAttribute('aria-hidden', 'true');
          control.append(badge);
        }
        control.className = `skipad-control ${target.buttonClass || ''}`;
        if (target.buttonClass === 'skipad-generic-control') position(target.host);
        if (control.parentNode !== target.host) mount(target.host, target.method, control);
        updateControl();
      } else control?.remove();

      const hosts = new Set();
      if (segments.length && duration && !blocked) {
        for (const { host, method, className } of adapter.getProgressTargets(playerRoot, video)) {
          if (!host || hosts.has(host)) continue;
          hosts.add(host);
          if (overlays.get(host)?.parentNode === host) continue;
          position(host);
          const overlay = element('ul', `skipad-overlay ${className || ''}`);
          overlay.setAttribute('aria-hidden', 'true');
          mount(host, method, overlay);
          overlays.set(host, overlay);
          paintOverlay(overlay);
        }
      }
      for (const [host, overlay] of overlays) {
        if (hosts.has(host)) continue;
        overlay.remove();
        overlays.delete(host);
      }
      for (const node of positioned) {
        if (!node.isConnected) positioned.delete(node);
      }
      const area = toast && adapter.getToastHost(playerRoot, video);
      if (area && toast.node.parentNode !== area) {
        position(area);
        area.append(toast.node);
      }
    }

    function position(node) {
      if (getComputedStyle(node).position === 'static') {
        node.classList.add('skipad-position');
        positioned.add(node);
      }
    }

    function mount(host, method, node) {
      if (method === 'prepend') host.prepend(node);
      else host.append(node);
    }

    function paintOverlay(overlay) {
      overlay.replaceChildren(...segments.map(segment => {
        const marker = element('li', 'skipad-segment');
        marker.dataset.category = segment.category;
        marker.classList.toggle('skipad-ignored', controller.ignoredIds.has(segment.id));
        marker.style.left = `${segment.start / duration * 100}%`;
        marker.style.width = `${(segment.end - segment.start) / duration * 100}%`;
        return marker;
      }));
    }

    function renderSegments() {
      for (const overlay of overlays.values()) paintOverlay(overlay);
      syncPlayerUi();
      renderCurrent();
    }

    function dismissToast() {
      if (!toast) return;
      clearTimeout(toast.timer);
      toast.node.remove();
      toast = null;
    }

    function ignoreOrRestore(segment) {
      if (!controller.ignoredIds.delete(segment.id)) controller.ignoredIds.add(segment.id);
      if (toast?.segment.id === segment.id) dismissToast();
      renderSegments();
    }

    function jumpToSegment(segment) {
      if (!playbackIsCurrent()) return;
      video.currentTime = controller.undo(segment);
      dismissToast();
      renderSegments();
    }

    function showToast(type, segment) {
      if (toast?.type === type && toast.segment.id === segment.id) return;
      dismissToast();
      const automatic = type === 'skip';
      const node = element('div', 'skipad-toast');
      node.dataset.category = segment.category;
      const title = `${automatic ? '已跳过' : '可跳过'}${CATEGORY_LABEL[segment.category]} ${range(segment)}`;
      node.append(element('strong', '', title));
      if (segment.reason) node.append(element('p', '', segment.reason));
      const actions = element('div', 'skipad-actions');
      if (automatic) actions.append(button('撤回', () => jumpToSegment(segment), 'skipad-button skipad-primary'));
      else actions.append(
        button('跳过广告', () => {
          if (!playbackIsCurrent()) return;
          if (!Core.inSkipRange(segment, video.currentTime)) return;
          video.currentTime = controller.skip(segment, duration);
          showToast('skip', segment);
        }, 'skipad-button skipad-primary'),
        button('忽略本次', () => ignoreOrRestore(segment)),
      );
      const close = button('×', () => {
        if (!automatic) suppressedPrompt = segment.id;
        dismissToast();
      }, 'skipad-button skipad-close');
      close.setAttribute('aria-label', '关闭提示');
      node.append(actions, close);
      toast = { node, type, segment, timer: null };
      if (automatic) {
        let remaining = 5000;
        let deadline;
        const timeToast = () => {
          deadline = Date.now() + remaining;
          toast.timer = setTimeout(dismissToast, remaining);
        };
        node.addEventListener('mouseenter', () => {
          if (toast?.node !== node) return;
          clearTimeout(toast.timer);
          remaining = Math.max(0, deadline - Date.now());
        });
        node.addEventListener('mouseleave', () => { if (toast?.node === node) timeToast(); });
        timeToast();
      }
      syncPlayerUi();
    }

    function onTimeupdate() {
      if (!segments.length || !video || video.seeking || video.ended || playbackBlocked()) return;
      const seconds = video.currentTime;
      if (segments.some(segment => Core.inSkipRange(segment, seconds)
          && !controller.ignoredIds.has(segment.id)) && !playbackIsCurrent()) return;
      const action = controller.timeupdate(seconds, segments, { autoSkip: settings.autoSkip, duration });
      if (!action) {
        if (toast?.type === 'prompt') dismissToast();
        suppressedPrompt = '';
      } else if (action.type === 'skip') {
        video.currentTime = action.target;
        showToast('skip', action.segment);
      } else if (action.segment.id !== suppressedPrompt && toast?.type !== 'skip') {
        showToast('prompt', action.segment);
      }
    }

    function onSeeking() {
      if (!segments.length || !video || !playbackIsCurrent()) return;
      if (controller.seeking(video.currentTime, segments)) renderSegments();
      if (toast?.type === 'prompt' && (!Core.inSkipRange(toast.segment, video.currentTime)
          || controller.ignoredIds.has(toast.segment.id))) dismissToast();
    }

    function movePanel() {
      if (!panel || panel.shade.hidden) return;
      const host = document.fullscreenElement || document.body;
      if (host && host !== panel.host.parentNode) {
        if (panel.host.isConnected && typeof host.moveBefore === 'function') host.moveBefore(panel.host, null);
        else {
          const moved = panel.host.isConnected;
          host.append(panel.host);
          if (moved) panel.settings?.reattach?.();
        }
      }
    }

    function togglePanel(open) {
      if (!document.body) {
        document.addEventListener('DOMContentLoaded', () => togglePanel(open), { once: true });
        return;
      }
      if (!panel) panel = createPanel();
      const visible = open ?? panel.shade.hidden;
      panel.shade.hidden = !visible;
      control?.setAttribute('aria-expanded', String(visible));
      if (visible) {
        movePanel();
        renderCurrent();
        panel.activeTab.focus();
      } else if (control?.isConnected) {
        control.focus();
      }
    }

    function describeAdapters() {
      return {
        active: adapter?.name || '',
        adapters: Registry.list().map(({ id, name }) => ({ id, name })),
      };
    }

    function updateSiteInfo() {
      panel?.settings?.setSiteInfo(describeAdapters());
      renderCurrent();
    }

    function createPanel() {
      const host = element('div', 'skipad-panel-host');
      const shadow = host.attachShadow({ mode: 'closed' });
      platform.addPanelStyle(shadow);
      const shade = element('div', 'skipad-shade');
      shade.hidden = true;
      const dialog = element('section', 'skipad-dialog');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', 'SkipAD 广告跳过设置');
      const header = element('header', 'skipad-header');
      const close = button('×', () => togglePanel(false), 'skipad-button skipad-close-icon');
      close.setAttribute('aria-label', '关闭设置');
      header.append(element('h2', '', 'SkipAD'), close);
      const nav = element('nav', 'skipad-tabs');
      nav.setAttribute('aria-label', '设置页面');
      const current = element('div', 'skipad-panel-body');
      const config = element('div', 'skipad-config');
      const currentTab = button('当前视频', () => select(false));
      const settingsTab = button('配置与规则', () => select(true));
      const state = { host, shade, current, activeTab: currentTab, settings: null };
      function select(showSettings) {
        current.hidden = showSettings;
        config.hidden = !showSettings;
        state.activeTab = showSettings ? settingsTab : currentTab;
        currentTab.setAttribute('aria-pressed', String(!showSettings));
        settingsTab.setAttribute('aria-pressed', String(showSettings));
        if (showSettings && !state.settings) {
          if (platform.mountSettings) state.settings = platform.mountSettings(config, () => togglePanel(false));
          else {
            state.settings = createSettingsForm(platform, settings, applySettings);
            config.append(state.settings.form);
          }
          state.settings.setSiteInfo(describeAdapters());
        }
        if (!showSettings) renderCurrent();
      }
      nav.append(currentTab, settingsTab);
      dialog.append(header, nav, current, config);
      shade.append(dialog);
      shadow.append(shade);
      shade.addEventListener('click', event => { if (event.target === shade) togglePanel(false); });
      for (const name of ['keydown', 'keyup', 'keypress']) dialog.addEventListener(name, event => event.stopPropagation());
      select(!configured(settings) || !adapter);
      return state;
    }

    function renderCurrent() {
      if (!panel || panel.shade.hidden || panel.current.hidden) return;
      const heading = element('h3', '', identity?.title || '当前视频');
      const summary = element('div', 'skipad-summary');
      const sourceLabel = subtitleInfo
        ? subtitleInfo.sourceKind === 'chapters'
          ? `视频分段 · 共 ${subtitleInfo.chapterCount || subtitleInfo.count} 段章节`
          : subtitleInfo.sourceKind === 'danmaku'
            ? `弹幕兜底 · 共 ${subtitleInfo.count} 段时间桶`
            : `字幕 ${subtitleInfo.language} · 共 ${subtitleInfo.count} 句`
        : '字幕来源待确认';
      const sourceExtras = subtitleInfo
        ? `${subtitleInfo.sourceKind !== 'chapters' && subtitleInfo.chapterCount ? ` · 含 ${subtitleInfo.chapterCount} 段章节` : ''}${subtitleInfo.hasPinned ? ' · 含置顶评论线索' : ''}`
        : '';
      const source = sourceLabel + sourceExtras;
      const site = adapter ? `当前站点：${adapter.name}` : '未适配站点';
      const ids = identity?.metaText || (identity ? `视频 ID：${identity.id}` : '正在读取视频身份');
      summary.append(heading, element('p', '', site));
      if (adapter) summary.append(element('p', '', ids), element('p', '', source));
      const message = blocked && adapter ? '正在播放站内贴片广告，已暂停跳过' : status.text;
      const statusEl = element('p', 'skipad-current-status', message);
      statusEl.dataset.status = blocked && adapter ? 'waiting' : status.kind;
      summary.append(statusEl);
      const rerun = button('重新用 AI 识别', () => { if (playbackIsCurrent()) void analyze(true); }, 'skipad-button skipad-rerun');
      rerun.disabled = !identity || !duration || blocked || !settings.enabled || !configured(settings) || status.kind === 'analyzing';
      const list = element('ul', 'skipad-results');
      for (const segment of blocked ? [] : segments) {
        const ignored = controller.ignoredIds.has(segment.id);
        const item = element('li', 'skipad-result');
        item.dataset.category = segment.category;
        if (ignored) item.classList.add('skipad-result-ignored');
        const line = element('div', 'skipad-result-head');
        const label = element('span', 'skipad-category', CATEGORY_LABEL[segment.category]);
        label.dataset.category = segment.category;
        line.append(element('strong', 'skipad-time', range(segment)), label,
          element('span', 'skipad-muted skipad-conf', `${Math.round(segment.confidence * 100)}%`));
        item.append(line);
        if (segment.reason) item.append(element('p', '', segment.reason));
        const actions = element('div', 'skipad-actions');
        actions.append(button('跳至起点', () => jumpToSegment(segment), 'skipad-button skipad-ghost'),
          button(ignored ? '本轮恢复' : '本轮忽略', () => ignoreOrRestore(segment), 'skipad-button skipad-ghost'));
        item.append(actions);
        list.append(item);
      }
      panel.current.replaceChildren(summary);
      if (adapter) panel.current.append(rerun, list);
    }

    function applySettings(next) {
      const old = settings;
      settings = settingsFrom(next);
      const requestChanged = ['baseUrl', 'model', 'apiKey', 'sendDescription'].some(key => old[key] !== settings[key]);
      if (old.enabled !== settings.enabled || requestChanged) {
        resetSession();
        if (settings.enabled && configured(settings)) setStatus('waiting', '等待视频身份与时长');
      }
      if (old.autoSkip !== settings.autoSkip || !settings.enabled || !configured(settings)) dismissToast();
      suppressedPrompt = '';
      if (result) applyResult();
      refresh();
    }

    function pageChanged(type, data) {
      if (type === 'caption' || (type === 'snapshot' && data.captionsAvailable)) {
        if (adapter?.id !== platform.bridge.site) return;
        if (type === 'caption' && data.id !== (identity?.captionKey || identity?.id)) return;
        captionVersion++;
        if (waitingForCaption(status.kind)) started = false;
      }
      scheduleRefresh();
    }

    Registry.subscribe(() => { refresh(); updateSiteInfo(); });
    document.addEventListener('fullscreenchange', movePanel);
    window.addEventListener('keydown', event => {
      if (event.key === 'Escape' && panel && !panel.shade.hidden) {
        event.preventDefault();
        event.stopImmediatePropagation();
        togglePanel(false);
      }
    }, true);
    refresh();
    return { refresh: scheduleRefresh, applySettings, pageChanged, openSettings: () => togglePanel(true) };
  }

  function createSettingsForm(platform, initial, saved = () => {}) {
    let settings = settingsFrom(initial);
    const form = element('form', 'skipad-panel-body skipad-settings');
    const fields = {};
    function field(key, label, type = 'text') {
      const row = element('label', type === 'checkbox' ? 'skipad-switch' : 'skipad-field');
      const input = element('input');
      input.type = type;
      if (type === 'checkbox') input.checked = settings[key];
      else if (key !== 'apiKey') input.value = settings[key];
      fields[key] = input;
      row.append(element('span', '', label), input);
      return row;
    }
    const presets = element('div', 'skipad-actions skipad-presets');
    for (const [name, url, model] of PRESETS) {
      presets.append(button(name, () => {
        if (fields.baseUrl.value !== url) fields.apiKey.value = '';
        fields.baseUrl.value = url;
        fields.model.value = model;
        updateKeyHint();
      }, 'skipad-button skipad-chip'));
    }
    const urlRow = field('baseUrl', 'Base URL');
    fields.baseUrl.placeholder = 'https://api.example.com/v1';
    fields.baseUrl.spellcheck = false;
    const keyRow = field('apiKey', 'API Key', 'password');
    fields.apiKey.autocomplete = 'off';
    const emptyKey = element('input');
    emptyKey.type = 'checkbox';
    const clearKey = element('label', 'skipad-switch');
    clearKey.append(element('span', '', '清除已保存的 API Key'), emptyKey);
    const keyToggle = button('显示', () => {
      fields.apiKey.type = fields.apiKey.type === 'password' ? 'text' : 'password';
      keyToggle.textContent = fields.apiKey.type === 'password' ? '显示' : '隐藏';
    });
    const keyInput = element('div', 'skipad-key');
    keyInput.append(keyRow, keyToggle);
    const modelRow = field('model', 'Model');
    fields.model.spellcheck = false;
    const note = element('p', 'skipad-note');
    note.setAttribute('role', 'status');
    const testNote = element('p', 'skipad-note');
    testNote.setAttribute('role', 'status');
    const origin = url => { try { return new URL(url.trim()).origin; } catch { return ''; } };
    const retainKey = () => Boolean(settings.apiKey && origin(settings.baseUrl) && origin(fields.baseUrl.value) === origin(settings.baseUrl));
    function updateKeyHint() {
      fields.apiKey.placeholder = retainKey() ? '已保存，留空保留' : '按服务要求填写';
      clearKey.hidden = !retainKey();
    }
    fields.baseUrl.addEventListener('input', updateKeyHint);
    updateKeyHint();
    const connection = () => ({
      baseUrl: fields.baseUrl.value.trim(),
      apiKey: fields.apiKey.value.trim() || (!emptyKey.checked && retainKey() ? settings.apiKey : ''),
      model: fields.model.value.trim(),
    });
    const test = button('测试连接', async () => {
      test.disabled = true;
      testNote.textContent = '正在测试连接…';
      const start = performance.now();
      const config = connection();
      try {
        await chatCompletion(platform, config, [{ role: 'user', content: '只回复“正常”。' }]);
        testNote.textContent = `连接成功 · ${Math.round(performance.now() - start)} ms`;
      } catch (error) {
        testNote.textContent = `连接失败 · ${Math.round(performance.now() - start)} ms · ${redactError(error, config.apiKey)}`;
      } finally { test.disabled = false; }
    });
    const rules = element('div', 'skipad-rules');
    for (const [key, label] of [['enabled', '启用脚本'], ['autoSkip', '自动跳过（关闭后显示手动提示）'],
      ['sponsor', '跳过商业恰饭'], ['selfpromo', '跳过自我推广'], ['sendDescription', '发送视频简介辅助识别']]) {
      rules.append(field(key, label, 'checkbox'));
    }
    const slider = field('minConfidence', '最低置信度', 'range');
    const confidence = fields.minConfidence;
    confidence.min = '0';
    confidence.max = '1';
    confidence.step = '0.05';
    confidence.value = settings.minConfidence;
    const percentage = element('output', 'skipad-muted');
    const updatePercentage = () => { percentage.textContent = `${Math.round(Number(confidence.value) * 100)}%`; };
    confidence.addEventListener('input', updatePercentage);
    updatePercentage();
    slider.append(percentage);

    const sites = element('section', 'skipad-sites');
    const activeSite = element('p', 'skipad-note');
    const adapterList = element('ul', 'skipad-adapter-list');
    const domains = field('genericDomains', '启用通用 HTML5 的域名（逗号分隔）');
    fields.genericDomains.value = settings.genericDomains.join(', ');
    fields.genericDomains.placeholder = 'example.com, video.example.org';
    fields.genericDomains.spellcheck = false;
    sites.append(element('h3', '', '站点适配与自定义域名'), activeSite, adapterList, domains);

    const actions = element('div', 'skipad-actions');
    const save = element('button', 'skipad-button skipad-primary', '保存设置');
    save.type = 'submit';
    actions.append(save, button('清空本地缓存', async () => {
      try {
        await platform.cache({ action: 'clear' });
        note.textContent = '已清空本地缓存。';
      } catch { note.textContent = '清空缓存失败，请重试。'; }
    }));
    form.append(presets, urlRow, keyInput, clearKey, modelRow, test, testNote, rules, slider, sites, actions, note);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      const next = { ...connection(), minConfidence: Number(confidence.value),
        genericDomains: Registry.normalizeDomains(fields.genericDomains.value) };
      for (const [key, input] of Object.entries(fields)) if (input.type === 'checkbox') next[key] = input.checked;
      save.disabled = true;
      try {
        if (next.baseUrl) Core.normalizeApiUrl(next.baseUrl);
        await platform.save(next);
        settings = settingsFrom(next);
        fields.apiKey.value = '';
        emptyKey.checked = false;
        fields.genericDomains.value = settings.genericDomains.join(', ');
        updateKeyHint();
        saved(next);
        note.textContent = '设置已保存。';
      } catch (error) {
        note.textContent = `保存失败 · ${redactError(error, next.apiKey)}`;
      } finally { save.disabled = false; }
    });
    return {
      form,
      setSiteInfo(info) {
        activeSite.textContent = info.active ? `当前站点：${info.active}` : '未适配站点';
        adapterList.replaceChildren(...info.adapters.map(({ name, id }) => element('li', '', `${name} (${id})`)));
      },
    };
  }

  globalThis.SkipADEngine = Object.freeze({
    SETTINGS_KEY, CACHE_KEY, settingsFrom, create, createPageClient, createResultStore, createSettingsForm,
  });
})();

