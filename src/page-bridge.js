(() => {
  'use strict';

  function install(page, expose) {
    const { hostname, origin } = page.location;
    const site = hostname === 'www.bilibili.com' ? 'bilibili' : hostname === 'www.youtube.com' ? 'youtube' : '';
    if (!site || page.location.protocol !== 'https:') return;

    const channel = 'SkipAD:page:v1';
    const captured = new Map();
    const requestInfo = new WeakMap();
    let capturedSize = 0;

    function send(type, data = {}) {
      page.postMessage({ channel, direction: 'to-runtime', site, type, ...data }, origin);
    }

    function requestDetails(input) {
      try {
        const url = new URL(typeof input === 'string' ? input : input?.url ?? input, page.location.href);
        if (site === 'bilibili') {
          if (!['api.bilibili.com', 'www.bilibili.com'].includes(url.hostname)
              || !/^\/x\/player\/(?:wbi\/)?v2\/?$/.test(url.pathname)) return null;
          const cid = url.searchParams.get('cid');
          return /^\d+$/.test(cid ?? '') ? { id: cid, language: '' } : null;
        }
        if (url.origin !== origin || url.pathname !== '/api/timedtext') return null;
        const id = url.searchParams.get('v');
        if (!/^[\w-]{1,32}$/.test(id ?? '')) return null;
        const language = (url.searchParams.get('tlang') || url.searchParams.get('lang') || '').slice(0, 40);
        return { id, language, kind: url.searchParams.get('kind') === 'asr' ? 'asr' : '' };
      } catch { return null; }
    }

    function text(value, limit = 500) {
      return typeof value === 'string' ? value.slice(0, limit) : '';
    }

    function capture(info, raw) {
      if (typeof raw !== 'string' || !raw.trim() || raw.length > 4_000_000) return;
      let entry = { ...info, text: raw };
      if (site === 'bilibili') {
        const data = JSON.parse(raw)?.data;
        const tracks = Array.isArray(data?.subtitle?.subtitles) ? data.subtitle.subtitles : [];
        const safeTracks = tracks.slice(0, 100).flatMap(track => {
          const subtitle_url = text(track?.subtitle_url, 4000);
          return subtitle_url ? [{ subtitle_url, lan: text(track.lan, 50), lan_doc: text(track.lan_doc, 100) }] : [];
        });
        const points = Array.isArray(data?.view_points) ? data.view_points : [];
        const safeChapters = points.slice(0, 200).flatMap(point => {
          const from = Number(point?.from);
          const to = Number(point?.to);
          const content = text(point?.content, 120).trim();
          return Number.isFinite(from) && Number.isFinite(to) && to > from && content ? [{ from, to, content }] : [];
        });
        if (!safeTracks.length && !safeChapters.length) return;
        entry = { ...info, tracks: safeTracks, chapters: safeChapters };
      }
      const key = `${info.id}:${info.language}:${info.kind ?? ''}`;
      const signature = entry.text ?? JSON.stringify({ t: entry.tracks, c: entry.chapters });
      const previous = captured.get(key);
      if (signature === previous?.signature) return;
      captured.delete(key);
      capturedSize += signature.length - (previous?.signature.length ?? 0);
      captured.set(key, { entry, signature });
      while (captured.size > (site === 'bilibili' ? 100 : 20) || capturedSize > 8_000_000) {
        const oldest = captured.keys().next().value;
        capturedSize -= captured.get(oldest).signature.length;
        captured.delete(oldest);
      }
      send('caption', { entry });
    }

    function wrap(object, key, around) {
      if (typeof object?.[key] !== 'function') return;
      const original = object[key];
      function wrapper(...args) { return around(original, this, args); }
      object[key] = expose ? expose(wrapper, page) : wrapper;
    }

    try {
      wrap(page, 'fetch', (original, context, args) => {
        const result = Reflect.apply(original, context, args);
        const info = requestDetails(args[0]);
        if (info) {
          result.then(response => {
            if (!response.ok || (response.url && requestDetails(response.url)?.id !== info.id)) return;
            return response.clone().text().then(raw => capture(info, raw));
          }).catch(() => {});
        }
        return result;
      });
    } catch { /* 页面请求保持可用，适配器仍可主动取字幕。 */ }

    try {
      const xhr = page.XMLHttpRequest.prototype;
      wrap(xhr, 'open', (original, context, args) => {
        const result = Reflect.apply(original, context, args);
        const previous = requestInfo.get(context);
        if (previous?.listener) context.removeEventListener('load', previous.listener);
        requestInfo.delete(context);
        const info = requestDetails(args[1]);
        if (info) requestInfo.set(context, { info });
        return result;
      });
      wrap(xhr, 'send', (original, context, args) => {
        const record = requestInfo.get(context);
        if (record && !record.listener) {
          record.listener = () => {
            try {
              if (context.status < 200 || context.status >= 300 || requestDetails(context.responseURL)?.id !== record.info.id) return;
              const raw = context.responseType === 'json' ? JSON.stringify(context.response)
                : context.responseType === 'document' ? new page.XMLSerializer().serializeToString(context.response)
                : context.responseText;
              capture(record.info, raw);
            } catch { /* 原页面仍可读取响应。 */ }
          };
          try { context.addEventListener('load', record.listener, { once: true }); } catch {}
        }
        return Reflect.apply(original, context, args);
      });
    } catch { /* 不能挂接 XHR 时保持页面行为。 */ }

    function biliFields(value) {
      const data = {};
      for (const name of ['bvid', 'aid', 'cid', 'p', 'title', 'desc']) {
        const field = value?.[name];
        if (typeof field === 'string') data[name] = field.slice(0, name === 'desc' ? 3000 : 500);
        else if (typeof field === 'number' && Number.isFinite(field)) data[name] = field;
      }
      if (Array.isArray(value?.pages)) {
        data.pages = Array.from(value.pages.slice(0, 2000), item => ({
          page: Number(item?.page) || 0, cid: Number(item?.cid) || 0,
        }));
      }
      return data;
    }

    function bilibiliSnapshot() {
      let manifest = {};
      try { manifest = biliFields(page.player?.getManifest?.()); } catch {}
      const state = page.__INITIAL_STATE__ ?? {};
      const data = state.videoData ?? {};
      return { manifest, initial: biliFields({
        bvid: data.bvid || state.bvid, aid: data.aid || state.aid, cid: state.cid || data.cid,
        p: state.p, title: data.title, desc: data.desc, pages: data.pages,
      }) };
    }

    function youtubeSnapshot() {
      const id = new URL(page.location.href).searchParams.get('v');
      const player = page.document.getElementById('movie_player');
      let live;
      let liveId = '';
      try {
        live = player?.getPlayerResponse?.();
        liveId = text(player?.getVideoData?.()?.video_id, 32);
      } catch {}
      const liveResponseId = text(live?.videoDetails?.videoId, 32);
      const response = liveResponseId ? live : page.ytInitialPlayerResponse;
      if (!id || (liveId && liveId !== id) || response?.videoDetails?.videoId !== id) {
        return { liveId, responseId: liveResponseId, details: null, tracks: [] };
      }
      const details = response.videoDetails;
      const tracks = response.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return {
        liveId, responseId: text(details.videoId, 32),
        details: {
          videoId: text(details.videoId, 32), title: text(details.title, 500), shortDescription: text(details.shortDescription, 3000),
          lengthSeconds: Number(details.lengthSeconds) || 0,
        },
        tracks: Array.isArray(tracks) ? Array.from(tracks.slice(0, 100), track => ({
          baseUrl: text(track?.baseUrl, 12000), languageCode: text(track?.languageCode, 50), kind: text(track?.kind, 30),
        })) : [],
      };
    }

    page.addEventListener('message', event => {
      const data = event.data;
      if (event.source !== page || event.origin !== origin || data?.channel !== channel || data.direction !== 'to-page') return;
      if (data.type === 'hello') {
        for (const { entry } of captured.values()) send('caption', { entry });
      }
      if (data.type === 'hello' || data.type === 'snapshot') {
        try {
          send('snapshot', { href: page.location.href, snapshot: site === 'bilibili' ? bilibiliSnapshot() : youtubeSnapshot() });
        } catch { /* 播放器对象尚未就绪，下次刷新再读取。 */ }
      }
    });
    for (const key of ['pushState', 'replaceState']) {
      try {
        wrap(page.history, key, (original, context, args) => {
          const before = page.location.href;
          const result = Reflect.apply(original, context, args);
          try { if (page.location.href !== before) send('navigation'); } catch {}
          return result;
        });
      } catch { /* 内容端另有导航事件和兜底轮询。 */ }
    }
  }

  if (typeof window !== 'undefined') {
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    install(page, typeof exportFunction === 'function' ? exportFunction : null);
  }
})();
