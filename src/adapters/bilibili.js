(() => {
  'use strict';

  const Core = globalThis.SkipADCore;
  const API = 'https://api.bilibili.com';
  const cleanText = Core.cleanText;

  function parseVideoRoute(href) {
    const url = new URL(href);
    const videoId = /^\/video\/(BV[\da-z]+|av\d+)(?:\/|$)/i.exec(url.pathname)?.[1] ?? '';
    const prefix = videoId.slice(0, 2).toLowerCase();
    const list = url.pathname.startsWith('/list/');
    const p = positiveId(url.searchParams.get('p')) || (videoId ? '1' : '');
    const bvid = prefix === 'bv' ? `BV${videoId.slice(2)}` : (list ? url.searchParams.get('bvid') || '' : '');
    const aid = positiveId(prefix === 'av' ? videoId.slice(2) : (list ? url.searchParams.get('aid') : ''));
    const oid = list ? positiveId(url.searchParams.get('oid')) : '';
    return { key: `${url.pathname}:${bvid}:${aid}:${p}:${oid}`, bvid, aid, p, oid, list, supported: Boolean(videoId || list) };
  }

  function positiveId(value) {
    const text = String(value ?? '');
    return /^\d+$/.test(text) && Number(text) > 0 ? text : '';
  }

  function resolveVideoIdentity(route, manifest, initial, view) {
    const matches = (source, bvid, aid) => Boolean(
      (bvid && source.bvid === bvid) || (aid && positiveId(source.aid) === aid),
    );
    const liveAid = positiveId(manifest.aid);
    const liveCid = positiveId(manifest.cid);
    const livePart = positiveId(manifest.p);
    const playlistLive = route.list && (manifest.bvid || liveAid);
    const targetBvid = (playlistLive ? manifest.bvid : route.bvid || (!route.aid ? manifest.bvid : '')) || '';
    const targetAid = playlistLive ? liveAid : route.aid || (!route.bvid ? liveAid : '') || (!targetBvid ? route.oid : '');
    const detail = (!targetBvid && !targetAid) || matches(initial, targetBvid, targetAid) ? initial : {};
    const bvid = targetBvid || view.bvid || detail.bvid || '';
    const aid = targetAid || positiveId(view.aid) || positiveId(detail.aid) || (bvid === manifest.bvid ? liveAid : '');
    const routePart = !playlistLive || (!route.bvid && !route.aid && !route.oid)
      || matches(manifest, route.bvid, route.aid || route.oid) ? route.p : '';
    const p = routePart || livePart || positiveId(detail.p) || '1';
    const pages = view.pages || detail.pages;
    const pageCid = Array.isArray(pages) ? positiveId(pages.find(item => positiveId(item?.page) === p)?.cid) : '';
    // URL 已切换时等待播放器跟上，避免使用新分 P 的字幕跳过旧画面。
    const staleVideo = (bvid && manifest.bvid && bvid !== manifest.bvid) || (aid && liveAid && aid !== liveAid);
    const stalePart = routePart && ((livePart && livePart !== p) || (liveCid && pageCid && pageCid !== liveCid));
    const ambiguousCid = !manifest.bvid && !liveAid && liveCid && Array.isArray(pages) && pages.length
      && !pages.some(item => positiveId(item?.cid) === liveCid);
    const initialCid = (positiveId(detail.p) || '1') === p ? positiveId(detail.cid) : '';
    const cid = liveCid || pageCid || initialCid || (p === '1' ? positiveId(view.cid) : '');
    const title = cleanText(view.title || detail.title || (!staleVideo ? manifest.title : ''));
    const desc = cleanText(view.desc || detail.desc || (!staleVideo ? manifest.desc : ''));
    const key = cid && (bvid || aid) && !staleVideo && !stalePart && !ambiguousCid ? `${bvid || `av${aid}`}:${cid}` : '';
    return { bvid, aid, cid, p, title, desc, key };
  }

  const viewCache = Core.createLruCache(24);
  let lastViewLookup = { key: '', retryAt: 0 };
  let mixinKey = null;

  async function fetchJson(ctx, url, credentials) {
    const response = await ctx.fetch(url, { credentials, timeout: 8000 });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  function loadView(bvid, aid, key, ctx) {
    if (lastViewLookup.key === key && Date.now() < lastViewLookup.retryAt) return lastViewLookup.retryAt === Infinity;
    const lookup = { key, retryAt: Infinity };
    lastViewLookup = lookup;
    const query = new URLSearchParams(bvid ? { bvid } : { aid });
    fetchJson(ctx, `${API}/x/web-interface/view?${query}`, 'include').then(json => {
      if (json?.code !== 0 || !json.data) return;
      const data = json.data;
      viewCache.set(key, data);
      if (data.bvid) viewCache.set(data.bvid, data);
      if (data.aid) viewCache.set(`av${data.aid}`, data);
    }).catch(() => {}).finally(() => {
      lookup.retryAt = Date.now() + 15000;
      ctx.refresh();
    });
    return true;
  }

  function getIdentity(ctx) {
    const route = parseVideoRoute(ctx.url);
    const { manifest = {}, initial = {} } = ctx.snapshot ?? {};
    const provisional = resolveVideoIdentity(route, manifest, initial, {});
    if (!provisional.bvid && !provisional.aid) return null;
    const id = provisional.bvid || `av${provisional.aid}`;
    const view = viewCache.get(id);
    const info = view ? resolveVideoIdentity(route, manifest, initial, view) : provisional;
    if (!view && ctx.enabled && (!info.cid || !info.title || !info.bvid)) {
      const pending = loadView(info.bvid, info.aid, id, ctx);
      if (pending && ctx.currentIdentity?.key !== info.key && (!info.bvid || !info.title)) return null;
    }
    return info.key ? { ...info, id, captionKey: info.cid, metaText: `${id} / CID ${info.cid} · P${info.p}` } : null;
  }

  const chaptersByCid = Core.createLruCache(40);

  function extractChapters(points) {
    if (!Array.isArray(points)) return [];
    return points.slice(0, 200).flatMap(point => {
      const from = Number(point?.from);
      const to = Number(point?.to);
      const content = cleanText(point?.content).slice(0, 120);
      return Number.isFinite(from) && Number.isFinite(to) && to > from && content ? [{ from, to, content }] : [];
    });
  }

  function rememberChapters(cid, points) {
    const list = extractChapters(points);
    if (cid && list.length) chaptersByCid.set(String(cid), list);
    return list;
  }

  function currentChapters(cid, ctx) {
    const captured = ctx.getCaptions(cid)[0]?.chapters;
    if (Array.isArray(captured) && captured.length) return captured;
    return chaptersByCid.get(String(cid)) || [];
  }

  function intercepted(info, ctx, expired) {
    const entry = ctx.getCaptions(info.cid)[0];
    if (Array.isArray(entry?.chapters) && entry.chapters.length) rememberChapters(info.cid, entry.chapters);
    return Core.selectBestBilibiliSubtitle(entry?.tracks?.filter(track => track?.subtitle_url !== expired));
  }

  async function activeSubtitle(info, ctx, expired) {
    const params = { [info.bvid ? 'bvid' : 'aid']: info.bvid || info.aid, cid: info.cid };
    const endpoint = `${API}/x/player/wbi/v2?`;
    let unsigned;
    let unsignedError;
    try {
      unsigned = await fetchJson(ctx, endpoint + new URLSearchParams(params), 'include');
      if (unsigned?.code === 0) rememberChapters(info.cid, unsigned.data?.view_points);
      const track = unsigned?.code === 0 && Core.selectBestBilibiliSubtitle(unsigned.data?.subtitle?.subtitles);
      if (track && track.subtitle_url !== expired) return track;
      if (track && track.subtitle_url === expired) unsigned = null;
    } catch (error) { unsignedError = error; }
    if (!ctx.active()) return null;
    const captured = intercepted(info, ctx, expired);
    if (captured) return captured;

    try {
      if (!mixinKey || mixinKey.expires < Date.now()) {
        const nav = await fetchJson(ctx, `${API}/x/web-interface/nav`, 'include');
        const images = nav?.data?.wbi_img;
        if (!images?.img_url || !images?.sub_url) throw new Error(`B站未返回 WBI 密钥（${nav?.code ?? '未知'}）`);
        mixinKey = { value: Core.makeMixinKey(images.img_url, images.sub_url), expires: Date.now() + 15 * 60000 };
      }
      if (!ctx.active()) return null;
      const signed = await fetchJson(ctx, endpoint + Core.encodeWbiParams(params, mixinKey.value), 'include');
      if (signed?.code !== 0) {
        mixinKey = null;
        throw new Error(`B站字幕接口 ${signed?.code ?? '未知'} · ${cleanText(signed?.message) || '请求失败'}`);
      }
      rememberChapters(info.cid, signed.data?.view_points);
      return intercepted(info, ctx, expired) || Core.selectBestBilibiliSubtitle(signed.data?.subtitle?.subtitles);
    } catch (error) {
      const late = intercepted(info, ctx, expired);
      if (late) return late;
      if (unsigned?.code === 0) return null;
      const earlier = unsignedError?.message || (unsigned ? `B站字幕接口 ${unsigned.code}` : '');
      throw new Error(earlier ? `${error.message}（首次请求：${earlier}）` : error.message);
    }
  }

  async function loadSubtitleBody(track, ctx) {
    const url = Core.bilibiliSubtitleUrl(track.subtitle_url.trim());
    if (!url) throw new Error('B站字幕地址无效');
    let json;
    try { json = await fetchJson(ctx, url.href, 'omit'); }
    catch { json = JSON.parse(await ctx.requestSubtitle(url.href)); }
    const lines = json?.body ?? json?.data?.body;
    if (!Array.isArray(lines)) throw new Error('字幕 JSON 缺少正文');
    return { language: cleanText(track.lan || track.lan_doc) || '未知', lines };
  }

  async function fetchPinnedComment(info, ctx) {
    if (!info.aid) return '';
    try {
      const response = await ctx.fetch(`${API}/x/v2/reply/main?type=1&oid=${encodeURIComponent(info.aid)}&mode=3&ps=1`, {
        credentials: 'include', timeout: 4000,
      });
      if (!response.ok) return '';
      const json = await response.json();
      const message = json?.data?.top?.upper?.content?.message || json?.data?.top_replies?.[0]?.content?.message || '';
      return cleanText(message).slice(0, 500);
    } catch { return ''; }
  }

  async function loadDanmakuFallback(info, ctx) {
    if (!info.cid) return null;
    const url = `https://comment.bilibili.com/${encodeURIComponent(info.cid)}.xml`;
    let xml = '';
    try {
      const response = await ctx.fetch(url, { credentials: 'omit', timeout: 5000 });
      if (response.ok) xml = await response.text();
    } catch { /* 跨域受限时尝试扩展/油猴通道。 */ }
    if (!xml && ctx.active()) {
      try { xml = await ctx.requestSubtitle(url); } catch { return null; }
    }
    const rawItems = Core.parseBilibiliDanmakuXml(xml);
    if (rawItems.length < 15) return null;
    const lines = Core.formatDanmakuBuckets(rawItems);
    return lines.length ? { language: '弹幕时间轴', sourceKind: 'danmaku', lines } : null;
  }

  async function getSubtitles(info, ctx) {
    const pinnedPromise = fetchPinnedComment(info, ctx);
    const attachMeta = async transcript => {
      if (!transcript) return null;
      const pinnedComment = await pinnedPromise;
      const chapters = currentChapters(info.cid, ctx);
      return {
        ...transcript,
        ...(pinnedComment ? { pinnedComment } : {}),
        ...(chapters.length ? { chapters } : {}),
      };
    };
    let track = intercepted(info, ctx);
    let expired;
    if (!track) {
      await new Promise(resolve => setTimeout(resolve, 600));
      if (!ctx.active()) return null;
      track = intercepted(info, ctx);
    }
    if (track) {
      try {
        const transcript = await loadSubtitleBody(track, ctx);
        if (Core.subtitleLines(transcript.lines).length) return attachMeta(transcript);
      } catch { /* 播放器缓存的字幕链接可能已经过期。 */ }
      expired = track.subtitle_url;
    }
    if (!ctx.active()) return null;
    track = await activeSubtitle(info, ctx, expired);
    if (track && ctx.active()) {
      const transcript = await loadSubtitleBody(track, ctx);
      if (Core.subtitleLines(transcript.lines).length) return attachMeta(transcript);
    }
    if (!ctx.active()) return null;
    // 无可用字幕时，降级拉取该分 P 弹幕池与置顶评论做时间轴分析。
    const danmaku = await loadDanmakuFallback(info, ctx);
    if (danmaku) return attachMeta(danmaku);
    // 既无字幕也无足够弹幕时，若 UP 主打了视频分段章节，仍可基于章节识别明确标出的恰饭段。
    const chapters = currentChapters(info.cid, ctx);
    if (chapters.length) {
      return attachMeta({ language: '视频分段', sourceKind: 'chapters', lines: chapters });
    }
    return null;
  }

  const progress = [
    ['.bpx-player-progress', 'prepend', ''],
    ['.bpx-player-shadow-progress-area', 'prepend', 'skipad-fill-track'],
    ['.bpx-player-mini-progress', 'append', 'skipad-fill-track'],
  ];

  globalThis.SkipADAdapters.register({
    id: 'bilibili', name: 'Bilibili', priority: 100,
    match: url => url.hostname === 'www.bilibili.com' && parseVideoRoute(url).supported,
    getRouteKey: url => parseVideoRoute(url).key,
    parseVideoRoute, resolveVideoIdentity,
    findVideo(doc) {
      const candidates = [...doc.querySelectorAll('#bilibili-player video, .bpx-player-video-area video')]
        .filter(item => !item.classList.contains('bpx-player-seamless-replacement') && !item.closest('.v-recommend-inline-player'));
      return candidates.find(item => !item.paused && item.readyState >= 1)
        || candidates.find(item => item.readyState >= 1) || candidates[0] || null;
    },
    getPlayerRoot: video => video.closest('#bilibili-player') || video.closest('.bpx-player-container')
      || video.closest('.bpx-player-video-area')?.parentElement || null,
    getIdentity, getSubtitles,
    getProgressTargets(root) {
      return progress.flatMap(([selector, method, className]) => [...root.querySelectorAll(selector)]
        .filter(host => !host.closest('.v-recommend-inline-player')).map(host => ({ host, method, className })));
    },
    getControlHost(root) {
      const host = root.querySelector('.bpx-player-control-bottom-right');
      return host ? { host, method: 'prepend', buttonClass: 'bpx-player-ctrl-btn' } : null;
    },
    getToastHost: (root, video) => video.closest('.bpx-player-video-area') || root.querySelector('.bpx-player-video-area') || root,
  });
})();

