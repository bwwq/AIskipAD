// 复制此文件即可开始。把域名、路由和播放器选择器替换为目标网站的实际值。
// 这个示例访问同源或允许跨域读取的 WebVTT 字幕。
(() => {
  'use strict';

  const adapter = {
    // id 必须唯一，优先级高的适配器先判定。请精确限定网站和视频路由。
    id: 'example-video',
    name: '示例视频站',
    priority: 50,
    match: url => url.hostname === 'video.example.com' && url.pathname.startsWith('/watch/'),

    // 只保留能表明切换了视频或分集的 URL 信息。
    getRouteKey: url => `${url.pathname}:${url.searchParams.get('episode') || ''}`,
    findVideo: doc => doc.querySelector('.my-player video'),
    getPlayerRoot: video => video.closest('.my-player'),

    // 可选。如播放器切换到官方贴片广告，返回 true 会暂停跳段与标记。
    isPlaybackBlocked: (_video, root) => Boolean(root?.classList.contains('is-playing-ad')),

    // key 对每个正片或分集唯一。SPA 切换时先校验播放器 ID，再返回身份。
    getIdentity({ url, playerRoot, document }) {
      const id = url.pathname.split('/').filter(Boolean).pop();
      const episode = url.searchParams.get('episode') || '';
      if (!id || playerRoot?.dataset.videoId !== id || (playerRoot.dataset.episode || '') !== episode) return null;
      return { key: `${id}:${episode}`, id, title: document.title, desc: '' };
    },

    // 返回秒单位的字幕数组。字幕即将就绪时可返回 { pendingReason: '具体操作提示' }。
    async getSubtitles(_identity, ctx) {
      const track = ctx.video.querySelector('track[kind="subtitles"], track[kind="captions"]');
      if (!track?.src) return null;
      const response = await ctx.fetch(track.src, { credentials: 'same-origin' });
      if (!ctx.active()) return null; // 异步等待后检查是否已经切集。
      if (!response.ok) return { pendingReason: '字幕读取失败，请检查播放器字幕或重试' };
      const lines = ctx.parseWebVtt(await response.text());
      return { language: track.srclang || track.label || '未知', lines };
    },

    // 多轨道播放器可为主进度条、迷你窗等分别返回挂载点。
    getProgressTargets(root) {
      return [...root.querySelectorAll('.my-progress')].map(host => ({ host, method: 'prepend' }));
    },
    getControlHost(root) {
      const host = root.querySelector('.my-right-controls');
      return host ? { host, method: 'append', buttonClass: 'my-player-button' } : null;
    },
    getToastHost: root => root,

    // 可选。为站点特有的 SPA 事件注册监听，返回注销函数。
    watchNavigation(onChange) {
      document.addEventListener('video-navigation', onChange);
      return () => document.removeEventListener('video-navigation', onChange);
    },
  };

  if (globalThis.SkipADAdapters) {
    globalThis.SkipADAdapters.register(adapter);
  } else {
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    // 外部油猴脚本用 document-idle，等主脚本先暴露注册 API。
    if (page.SkipAD) page.SkipAD.registerAdapter(adapter);
  }
})();
