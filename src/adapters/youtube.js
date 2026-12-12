(() => {
  'use strict';

  const Core = globalThis.SkipADCore;
  const currentId = url => url.searchParams.get('v') ?? '';
  const waiting = '检测到字幕轨道，请点一下播放器 CC 字幕按钮触发捕获';

  function parseTimedText(text) {
    const start = typeof text === 'string' ? text.trimStart() : '';
    if (start.startsWith('WEBVTT')) return Core.parseWebVtt(text);
    if (start.startsWith('<')) return Core.parseYouTubeXml(text);
    return Core.parseYouTubeJson3(text);
  }

  function timedTextUrl(input, id) {
    try {
      const url = new URL(input, 'https://www.youtube.com');
      return url.origin === 'https://www.youtube.com' && !url.username && !url.password
        && url.pathname === '/api/timedtext' && url.searchParams.get('v') === id ? url : null;
    } catch { return null; }
  }

  function selectCaptured(id, ctx) {
    const tracks = ctx.getCaptions(id).map(entry => ({
      baseUrl: 'captured', languageCode: entry.language, kind: entry.kind, text: entry.text,
    }));
    while (tracks.length) {
      const selected = Core.selectBestYouTubeTrack(tracks);
      const lines = parseTimedText(selected.text);
      if (lines.length) return { language: selected.languageCode || '未知', lines };
      tracks.splice(tracks.indexOf(selected), 1);
    }
    return null;
  }

  async function fetchCaption(url, language, ctx) {
    try {
      const response = await ctx.fetch(url.href, { credentials: 'same-origin', redirect: 'error', timeout: 4500 });
      if (!response.ok) return null;
      const lines = parseTimedText(await response.text());
      return lines.length ? { language: language || '未知', lines } : null;
    } catch { return null; }
  }

  async function getSubtitles(identity, ctx) {
    const { id } = identity;
    const captured = selectCaptured(id, ctx);
    if (captured) return captured;

    const response = ctx.snapshot;
    const tracks = response?.details?.videoId === id && Array.isArray(response.tracks) ? response.tracks : [];
    const track = Core.selectBestYouTubeTrack(tracks.filter(item => timedTextUrl(item?.baseUrl, id)));
    const direct = track && timedTextUrl(track.baseUrl, id);
    if (direct) {
      direct.searchParams.set('fmt', 'json3');
      const transcript = await fetchCaption(direct, track.languageCode, ctx);
      if (!ctx.active()) return null;
      const late = selectCaptured(id, ctx) || transcript;
      if (late) return late;
    }

    // 只重用此页面的播放器已经发出的同一视频字幕地址，保留签名和原格式。
    const entries = ctx.document.defaultView?.performance?.getEntriesByType('resource') ?? [];
    const retries = new Map();
    for (let i = entries.length - 1; i >= 0 && retries.size < 3; i--) {
      const url = timedTextUrl(entries[i].name, id);
      if (url?.searchParams.get('pot') && url.href !== direct?.href) retries.set(url.href, url);
    }
    for (const url of retries.values()) {
      if (!ctx.active()) return null;
      const transcript = await fetchCaption(url, url.searchParams.get('tlang') || url.searchParams.get('lang'), ctx);
      if (!ctx.active()) return null;
      const late = selectCaptured(id, ctx) || transcript;
      if (late) return late;
    }

    return tracks.length || retries.size ? { pendingReason: waiting } : null;
  }

  globalThis.SkipADAdapters.register({
    id: 'youtube', name: 'YouTube', priority: 100,
    match: url => url.hostname === 'www.youtube.com' && url.pathname === '/watch' && /^[\w-]{1,32}$/.test(currentId(url)),
    getRouteKey: currentId,
    findVideo: doc => doc.querySelector('#movie_player video.html5-main-video')
      || doc.querySelector('.html5-video-player video.html5-main-video'),
    getPlayerRoot: video => video.closest('#movie_player') || video.closest('.html5-video-player'),
    isPlaybackBlocked: (_video, root) => Boolean(root?.classList.contains('ad-showing') || root?.classList.contains('ad-interrupting')),
    getIdentity(ctx) {
      const id = currentId(ctx.url);
      const { liveId, responseId, details } = ctx.snapshot ?? {};
      if (!id || (liveId && liveId !== id) || (responseId && responseId !== id)) return null;
      const watch = ctx.document.querySelector('ytd-watch-flexy[video-id]');
      if (details?.videoId !== id && liveId !== id && watch?.getAttribute('video-id') !== id) return null;
      const title = ctx.document.querySelector('ytd-watch-metadata h1')?.textContent;
      return {
        key: id, id, title: Core.cleanText(details?.title || title), desc: Core.cleanText(details?.shortDescription),
        durationHint: Number(details?.lengthSeconds) || 0,
      };
    },
    getSubtitles,
    getProgressTargets(root) {
      return [...root.querySelectorAll('.ytp-progress-bar')].map(host => ({
        host, method: 'prepend', className: 'skipad-fill-track',
      }));
    },
    getControlHost(root) {
      const host = root.querySelector('.ytp-right-controls');
      return host ? { host, method: 'prepend', buttonClass: 'ytp-button' } : null;
    },
    getToastHost: root => root,
    watchNavigation(onChange) {
      const events = ['yt-navigate-finish', 'yt-page-data-updated'];
      for (const event of events) document.addEventListener(event, onChange);
      return () => { for (const event of events) document.removeEventListener(event, onChange); };
    },
  });
})();
