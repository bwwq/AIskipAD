(() => {
  'use strict';

  const Core = globalThis.SkipADCore;
  const tracks = video => [...video.querySelectorAll('track[kind="subtitles"], track[kind="captions"]')];

  globalThis.SkipADAdapters.register({
    id: 'generic-html5', name: '通用 HTML5', priority: -100,
    match: (url, { genericDomains = [] }) => genericDomains.includes(url.hostname),
    getRouteKey: url => url.pathname + url.search,
    findVideo(doc) {
      const videos = [...doc.querySelectorAll('video')];
      return videos.find(video => tracks(video).length && !video.paused)
        || videos.find(video => tracks(video).length)
        || videos.find(video => !video.paused) || videos[0] || null;
    },
    getPlayerRoot: video => video.parentElement,
    getIdentity({ url, video, document }) {
      const source = video.currentSrc || video.src;
      if (!source) return null;
      const key = Core.md5(`${url.pathname}${url.search}\n${source}`);
      return { key, id: key.slice(0, 10), title: document.title, desc: '' };
    },
    async getSubtitles(_identity, ctx) {
      const available = tracks(ctx.video).map(node => ({
        node, languageCode: node.srclang, baseUrl: node.src || 'native',
      }));
      let failed = false;
      while (available.length && ctx.active()) {
        const selected = Core.selectBestYouTubeTrack(available);
        const { node } = selected;
        const cues = node.track?.cues;
        const language = node.srclang || node.label || '未知';
        if (cues?.length) {
          const lines = Array.from(cues, cue => ({
            from: cue.startTime, to: cue.endTime, content: cue.getCueAsHTML?.()?.textContent ?? cue.text,
          }));
          if (Core.subtitleLines(lines).length) return { language, lines };
        }
        available.splice(available.indexOf(selected), 1);
        if (!node.hasAttribute('src')) continue;
        try {
          const url = new URL(node.src);
          if (!['https:', 'http:'].includes(url.protocol)) continue;
          const response = await ctx.fetch(url.href, { credentials: 'same-origin', timeout: 6000 });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const lines = Core.parseWebVtt(await response.text());
          if (lines.length) return { language, lines };
        } catch { failed = true; }
      }
      return failed ? { pendingReason: '字幕文件读取失败，请开启播放器字幕后重试' } : null;
    },
    getProgressTargets: root => [{ host: root, method: 'append', className: 'skipad-generic-track' }],
    getControlHost: root => ({ host: root, method: 'append', buttonClass: 'skipad-generic-control' }),
    getToastHost: root => root,
  });
})();
