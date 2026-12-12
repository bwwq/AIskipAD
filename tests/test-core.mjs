import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';

const context = { TextEncoder, URL, URLSearchParams, crypto: webcrypto, setTimeout };
for (const name of ['core.js', 'adapters/registry.js', 'adapters/bilibili.js', 'adapters/youtube.js', 'adapters/generic-html5.js', 'engine.js']) {
  const script = new URL('../src/' + name, import.meta.url);
  runInNewContext(readFileSync(script, 'utf8'), context, { filename: script.pathname });
}
const Core = context.SkipADCore;
const Registry = context.SkipADAdapters;
const Bilibili = Registry.list().find(adapter => adapter.id === 'bilibili');
const YouTube = Registry.list().find(adapter => adapter.id === 'youtube');
const own = value => structuredClone(value);

test('字幕优先级、同级顺序和无效地址', () => {
  const en = { lan: 'en', subtitle_url: '/en' };
  const ai = { lan: 'ai-zh', subtitle_url: '//aisubtitle.hdslb.com/ai' };
  const other = { lan: 'zh', subtitle_url: '/zh' };
  const hant = { lan: 'ZH-hant', subtitle_url: '/hant' };
  const hans = { lan: 'zh-Hans', subtitle_url: '/hans' };
  const cn = { lan: 'zh-CN', subtitle_url: '/cn' };
  const empty = { lan: 'zh-CN', subtitle_url: '' };
  assert.equal(Core.selectBestBilibiliSubtitle([empty, en, other, ai, hant, hans, cn]), hans);
  assert.equal(Core.selectBestBilibiliSubtitle([empty, en, ai, hant]), hant);
  assert.equal(Core.selectBestBilibiliSubtitle([empty, en, other, ai]), ai);
  assert.equal(Core.selectBestBilibiliSubtitle([en, other]), other);
  assert.equal(Core.selectBestBilibiliSubtitle([en]), en);
  assert.equal(Core.selectBestBilibiliSubtitle([null, empty, { subtitle_url: '   ' }, { subtitle_url: 42 }]), null);
});

test('紧凑格式、短字幕单块和长字幕 30 秒重叠', () => {
  const short = [{ from: 12.46, content: ' 第一句\n 台词 ' }, { from: 14, content: ' ' }, { from: 16, content: '下一句' }];
  const want = '[12.5] 第一句 台词\n[16.0] 下一句';
  assert.equal(Core.formatSubtitles(short), want);
  assert.deepEqual(own(Core.chunkSubtitles(short)), [want]);
  assert.deepEqual(own(Core.chunkSubtitles([{ from: 1, content: ' ' }])), []);
  const long = Array.from({ length: 40 }, (_, i) => ({ from: i * 5, content: `测试字幕 ${i} ${'长'.repeat(13)}` }));
  const maxChars = 260;
  const chunks = own(Core.chunkSubtitles(long, { maxChars, overlapSec: 30 }));
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every(chunk => chunk.length <= maxChars));
  const textLines = Core.formatSubtitles(long).split('\n');
  const firstNewIndex = chunks[0].split('\n').length;
  assert.ok(firstNewIndex > 6);
  assert.equal(chunks[1].split('\n')[0], textLines[firstNewIndex - 6]);
  assert.deepEqual([...new Set(chunks.flatMap(chunk => chunk.split('\n')))], textLines);
  const longLine = '中文😀'.repeat(40);
  const pieces = own(Core.chunkSubtitles([{ from: 5, content: longLine }], { maxChars: 23, overlapSec: 0 }));
  assert.ok(pieces.every(piece => piece.length <= 23));
  assert.equal(pieces.map(piece => piece.replace(/^\[5\.0\] /, '')).join(''), longLine);
  assert.ok(pieces.every(piece => typeof piece.isWellFormed !== 'function' || piece.isWellFormed()));
});

test('模型 JSON 对象、代码块、夹杂说明、顶层数组和错误容错', () => {
  const segments = [{ start: 11, end: 22, reason: '带括号 [示例] 和引号 "测试"' }];
  const json = JSON.stringify({ segments });
  for (const answer of [json, '```json\n' + json + '\n```', `[说明] 以下是结果 ${json} 谢谢`, JSON.stringify(segments)]) {
    assert.deepEqual(own(Core.extractJsonFromLlmText(answer)), segments);
  }
  assert.deepEqual(own(Core.extractJsonFromLlmText('{"segments": {坏数据}')), []);
  assert.equal(Core.extractJsonFromLlmText('{"segments":[{"start":11,"end":22}]', null), null);
  assert.equal(Core.extractJsonFromLlmText('接口未给出 JSON', null), null);
  assert.deepEqual(own(Core.extractJsonFromLlmText('[]', null)), []);
  const unescapedReason = '{"segments":[{"start":120,"end":185,"category":"sponsor","confidence":0.95,"reason":"章节标题明确标注"恰饭时间""}]}';
  assert.deepEqual(own(Core.extractJsonFromLlmText(unescapedReason)), [
    { start: 120, end: 185, category: 'sponsor', confidence: 0.95, reason: "章节标题明确标注'恰饭时间'" },
  ]);
});

test('片段时间解析、裁剪、过滤和同类合并', () => {
  const ad = (start, end, confidence = 0.85, category = 'sponsor', reason = '') => ({ start, end, confidence, category, reason });
  const candidates = [
    ad(-15, 9, 0.85, 'sponsor', '片头口播'),
    ad(12, '00:00:22', 0.94, 'sponsor', '优惠券'),
    ad(17, 32, 0.85, 'selfpromo', '群聊'),
    ad(14, 20, 0.92, 'sponsor', '一句带过致谢'),
    ad(50, 61.9, 0.9, 'sponsor', '不足12秒短提及'),
    ad(65, 82, 0.79),
    ad('01:30', '01:45', 0.85),
    ad(165, 225, 0.9), ad(0, 155, 0.99),
    ad('01:90', '01:50'), ad(undefined, 16), ad(42, 60, 1.1), ad(52, 70, 1, 'other'),
  ];
  // 单独 6 秒一句带过致谢必须被默认 12 秒阈值过滤
  assert.equal(Core.normalizeAndMergeSegments([ad(14, 20, 0.92, 'sponsor', '提到P社提前试玩')], 600).length, 0);
  const actual = own(Core.normalizeAndMergeSegments(candidates, 180, { minConfidence: 0.8, selfpromo: false }));
  assert.deepEqual(actual.map(({ start, end, confidence, reason }) => [start, end, confidence, reason]), [
    [0, 22, 0.94, '片头口播；优惠券；一句带过致谢'], [90, 105, 0.85, ''], [165, 180, 0.9, ''],
  ]);
  assert.equal(new Set(actual.map(item => item.id)).size, actual.length);
  assert.equal(Core.normalizeAndMergeSegments([ad(0, 88)], 89).length, 1);
  // 3 分钟短视频后半段 70% 恰饭应保留，超过 85% 整片误标才拦截
  assert.equal(Core.normalizeAndMergeSegments([ad(60, 200)], 200).length, 1);
  assert.equal(Core.normalizeAndMergeSegments([ad(0, 80), ad(82, 185)], 200).length, 0);
  const raw = Core.normalizeAndMergeSegments(candidates, 180, { minConfidence: 0, minDuration: 4, merge: false });
  assert.ok(raw.some(item => item.confidence === 0.79));
  assert.ok(raw.some(item => item.category === 'selfpromo'));
});

test('自动跳过、程序定位、撤回和手动拖回保护', () => {
  const ad = { id: 'ad', start: 15, end: 32 };
  const overlap = { id: 'overlap', start: 31, end: 40 };
  const segments = [ad, overlap];
  const controller = Core.createSkipController();
  const playback = { autoSkip: true, duration: 60, now: 1000 };
  assert.equal(controller.timeupdate(14.9, segments, playback), null);
  const event = controller.timeupdate(15, segments, playback);
  assert.equal(event.type, 'skip');
  assert.equal(event.target, 32);
  assert.equal(controller.lastProgrammaticSeek.seconds, 32);
  assert.equal(controller.seeking(32.2, segments, 1030), false);
  assert.equal(controller.ignoredIds.has('overlap'), false);
  assert.equal(controller.undo(ad, 1100), 15);
  assert.equal(controller.seeking(15, segments, 1120), false);
  assert.equal(controller.timeupdate(17, segments, playback), null);
  assert.equal(controller.timeupdate(31.8, segments, playback), null);
  assert.equal(controller.timeupdate(32, segments, playback).segment, overlap);

  const manual = Core.createSkipController();
  assert.equal(manual.seeking(16, segments, 1000), true);
  assert.ok(manual.ignoredIds.has('ad'));
  assert.equal(manual.timeupdate(16, segments, playback), null);
  const prompted = Core.createSkipController();
  assert.equal(prompted.timeupdate(16, segments, { ...playback, autoSkip: false }).type, 'prompt');
  assert.equal(prompted.lastProgrammaticSeek, null);
  assert.equal(prompted.timeupdate(31.5, [ad], playback), null);
  assert.equal(prompted.skip(overlap, 40, 1000), 39.8);
  assert.equal(prompted.seeking(39.75, [{ id: 'tail', start: 39, end: 42 }], 2200), true);
});

test('MD5 标准向量与 WBI 签名', () => {
  assert.equal(Core.md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
  for (const text of ['', 'a'.repeat(56), 'B站字幕 😀'.repeat(30)]) {
    assert.equal(Core.md5(text), createHash('md5').update(text).digest('hex'));
  }
  const key = Core.makeMixinKey(
    'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
    'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
  );
  assert.equal(key, 'ea1db124af3c7062474693fa704f4ff8');
  assert.equal(Core.encodeWbiParams({ foo: '114!', bar: 514, zab: '1919810' }, key, 1702204169),
    'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4');
});

test('LRU 命中刷新、覆盖、淘汰和顺序恢复', () => {
  const cache = Core.createLruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.deepEqual(own(cache.entries()), [['a', 1], ['c', 3]]);
  const loaded = Core.createLruCache(2, cache.entries());
  loaded.set('a', 4);
  loaded.set('d', 5);
  assert.deepEqual(own(loaded.entries()), [['a', 4], ['d', 5]]);
});

test('Base URL 拼接和提示词简介开关', () => {
  assert.equal(Core.normalizeApiUrl(' https://api.deepseek.com/ '), 'https://api.deepseek.com/chat/completions');
  assert.equal(Core.normalizeApiUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(Core.normalizeApiUrl('http://localhost:11434/v1/chat/completions/'), 'http://localhost:11434/v1/chat/completions');
  assert.throws(() => Core.normalizeApiUrl('file:///a'));
  const info = { title: '视频', desc: '字'.repeat(401), pinnedComment: '领券链接 https://b23.tv/cm-test', duration: 72.1 };
  const messages = Core.buildPromptMessages(info, '[1.0] 示例', { sendDescription: false });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[1].content, /视频总时长：72\.1 秒/);
  assert.doesNotMatch(messages[1].content, /视频简介/);
  assert.doesNotMatch(messages[1].content, /UP主置顶评论/);
  const withMeta = Core.buildPromptMessages(info, '', { sendDescription: true })[1].content;
  assert.match(withMeta, /视频简介：字{400}\n/);
  assert.match(withMeta, /UP主置顶评论：领券链接 https:\/\/b23\.tv\/cm-test\n/);
  const danmakuPrompt = Core.buildPromptMessages({ ...info, sourceKind: 'danmaku' }, '[75.0] 甲方来了', { sendDescription: true });
  assert.match(danmakuPrompt[0].content, /117工程/);
  assert.match(danmakuPrompt[1].content, /按时间分桶的弹幕/);
  const chapterList = [{ from: 0, to: 120, content: '外观开箱' }, { from: 120, to: 185, content: '恰饭时间' }];
  const chapterPrompt = Core.buildPromptMessages({ ...info, chapters: chapterList, sourceKind: 'chapters' }, '', { sendDescription: true });
  assert.match(chapterPrompt[1].content, /02:00-03:05 \/ 120-185s.*恰饭时间/);
  const parsedDm = own(Core.parseBilibiliDanmakuXml('<i><d p="76.5,1,25,16777215,0,0,0,0">甲方来了 &amp; 恭喜接广</d><d p="78.2,1,25,16777215,0,0,0,0">普通吐槽</d><d p="78.8,1,25,16777215,0,0,0,0">117工程 2:30</d></i>'));
  assert.equal(parsedDm.length, 3);
  assert.equal(parsedDm[0].content, '甲方来了 & 恭喜接广');
  const buckets = own(Core.formatDanmakuBuckets(parsedDm, { maxPerBucket: 2 }));
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].from, 75);
  assert.match(buckets[0].content, /^117工程 2:30 \| 甲方来了/);
});

test('切分 P 抛弃旧 manifest，列表沿用活动视频而非初始视频', () => {
  const initial = { bvid: 'BVone', aid: 1, cid: 11, title: 'P1 标题', pages: [{ page: 1, cid: 11 }, { page: 2, cid: 12 }] };
  const route = Bilibili.parseVideoRoute('https://www.bilibili.com/video/BVone?p=2');
  assert.equal(Bilibili.resolveVideoIdentity(route, initial, initial, {}).key, '');
  assert.equal(Bilibili.resolveVideoIdentity(route, {}, initial, {}).key, 'BVone:12');
  assert.equal(Bilibili.resolveVideoIdentity(route, { bvid: 'BVone', cid: 12, p: 2 }, initial, {}).key, 'BVone:12');
  const byAid = Bilibili.parseVideoRoute('https://www.bilibili.com/video/av1?p=2');
  assert.equal(Bilibili.resolveVideoIdentity(byAid, { cid: 12 }, initial, {}).key, 'BVone:12');
  const list = Bilibili.parseVideoRoute('https://www.bilibili.com/list/watchlater?oid=1');
  const active = Bilibili.resolveVideoIdentity(list, { bvid: 'BVtwo', aid: 2, cid: 21 }, initial, {});
  assert.equal(active.key, 'BVtwo:21');
  assert.equal(active.title, '');
  const listWithOldUrl = Bilibili.parseVideoRoute('https://www.bilibili.com/list/watchlater?bvid=BVone&p=2&oid=1');
  const next = Bilibili.resolveVideoIdentity(listWithOldUrl, { bvid: 'BVtwo', aid: 2, cid: 21, p: 1 }, initial, {});
  assert.equal(next.key, 'BVtwo:21');
  assert.equal(next.p, '1');
});

test('B 站先用旁路字幕，主动请求失败时完成 WBI 重试', async () => {
  const identity = { bvid: 'BVdemo', cid: '123' };
  const track = { subtitle_url: '//aisubtitle.hdslb.com/example', lan: 'ai-zh' };
  const lines = [{ from: 1, to: 2, content: 'B 站字幕' }];
  const json = value => ({ ok: true, json: async () => value });
  const visits = [];
  const ctx = {
    active: () => true,
    getCaptions: () => [{ tracks: [track] }],
    async fetch(href, options) {
      const url = new URL(href);
      visits.push([url.pathname, options.credentials, url.searchParams.has('w_rid')]);
      if (url.hostname === 'aisubtitle.hdslb.com') return json({ body: lines });
      if (url.pathname === '/x/web-interface/nav') return json({ data: { wbi_img: {
        img_url: 'https://i0.hdslb.com/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      } } });
      return url.searchParams.has('w_rid') ? json({ code: 0, data: { subtitle: { subtitles: [track] } } })
        : json({ code: -403 });
    },
  };
  assert.deepEqual(own(await Bilibili.getSubtitles(identity, ctx)), { language: 'ai-zh', lines });
  assert.deepEqual(visits, [['/example', 'omit', false]]);
  visits.length = 0;
  assert.deepEqual(own(await Bilibili.getSubtitles(identity, { ...ctx, getCaptions: () => [] })), { language: 'ai-zh', lines });
  assert.deepEqual(visits, [
    ['/x/player/wbi/v2', 'include', false],
    ['/x/web-interface/nav', 'include', false],
    ['/x/player/wbi/v2', 'include', true],
    ['/example', 'omit', false],
  ]);
});

test('YouTube 字幕轨道优先人工中文、人工英文、原语、自动中文与英文', () => {
  const track = (languageCode, kind) => ({ languageCode, kind, baseUrl: '/caption' });
  const asrEn = track('en', 'asr');
  const asrZh = track('zh-Hant', 'asr');
  const ja = track('ja');
  const en = track('en');
  const zh = track('zh-Hans');
  assert.equal(Core.selectBestYouTubeTrack([asrEn, asrZh, ja, en, zh]), zh);
  assert.equal(Core.selectBestYouTubeTrack([asrEn, asrZh, ja, en]), en);
  assert.equal(Core.selectBestYouTubeTrack([asrEn, asrZh, ja]), ja);
  assert.equal(Core.selectBestYouTubeTrack([asrEn, asrZh]), asrZh);
  assert.equal(Core.selectBestYouTubeTrack([null, { languageCode: 'zh-CN' }, asrEn]), asrEn);
  assert.equal(Core.selectBestYouTubeTrack([{ baseUrl: '  ' }]), null);
  assert.equal(Core.selectBestYouTubeTrack([track('de', 'asr')]).languageCode, 'de');
});

test('YouTube JSON3 合并事件片段、清洗换行与音乐噪声', () => {
  const payload = { events: [
    { tStartMs: 1500, dDurationMs: 2750, segs: [{ utf8: 'Hi\n' }, { utf8: ' there ♪!' }] },
    { tStartMs: 100, dDurationMs: 500, segs: [{ utf8: '♪ [Music] ♪' }] },
    { tStartMs: 5000, segs: [{ utf8: '次です' }] },
    { tStartMs: -500, segs: [{ utf8: '无效' }] },
    { tStartMs: 6000 },
  ] };
  const expected = [{ from: 1.5, to: 4.25, content: 'Hi there !' }, { from: 5, content: '次です' }];
  assert.deepEqual(own(Core.parseYouTubeJson3(payload)), expected);
  assert.deepEqual(own(Core.parseYouTubeJson3(JSON.stringify(payload))), expected);
  assert.deepEqual(own(Core.parseYouTubeJson3('{无效')), []);
});

test('YouTube XML / srv3 秒与毫秒、嵌套字幕和实体解码', () => {
  const xml = '<transcript><text start="1.25" dur="2.5">A &amp; B &#39;x&#39; &quot;y&quot; &lt;hi&gt;</text>'
    + '<text start="4">你好<br/>世界 &#x1F600;</text></transcript>';
  assert.deepEqual(own(Core.parseYouTubeXml(xml)), [
    { from: 1.25, to: 3.75, content: 'A & B \'x\' "y" <hi>' }, { from: 4, content: '你好 世界 😀' },
  ]);
  assert.deepEqual(own(Core.parseYouTubeXml("<timedtext><p t='3000' d='1250'><s>日本語</s> <s>&apos;字幕&apos;</s></p></timedtext>")),
    [{ from: 3, to: 4.25, content: "日本語 '字幕'" }]);
  assert.deepEqual(own(Core.parseYouTubeXml('<p>no timestamp</p>')), []);
});

test('WebVTT 支持两种标准时间格式、cue ID、设置和注释', () => {
  const vtt = '\uFEFFWEBVTT - Test\r\n\r\nNOTE ignored\r\nxx\r\n\r\n'
    + 'cue-1\r\n00:00:01.250 --> 00:04.000 position:10%\r\n<v Demo>A &amp; B</v>\r\nNext ♪\r\n\r\n'
    + '01:02.500 --> 01:03.500\r\n第二句\r\n';
  assert.deepEqual(own(Core.parseWebVtt(vtt)), [
    { from: 1.25, to: 4, content: 'A & B Next' }, { from: 62.5, to: 63.5, content: '第二句' },
  ]);
  assert.deepEqual(own(Core.parseWebVtt('00:01.000 --> 00:02.000\n非 VTT')), []);
});

test('YouTube 身份只使用当前视频，且两种贴片状态均阻止跳段', () => {
  const document = { querySelector: () => null };
  const url = new URL('https://www.youtube.com/watch?v=next');
  assert.equal(YouTube.getIdentity({ url, document, snapshot: {
    liveId: 'previous', details: { videoId: 'next', title: '新视频' },
  } }), null);
  assert.equal(YouTube.getIdentity({ url, document, snapshot: {
    responseId: 'previous', details: { videoId: 'previous' },
  } }), null);
  assert.equal(YouTube.getIdentity({ url, document, snapshot: {
    liveId: 'next', details: { videoId: 'next', title: '新视频', lengthSeconds: 60 },
  } }).durationHint, 60);
  const fallback = { querySelector: selector => selector.startsWith('ytd-watch-flexy')
    ? { getAttribute: () => 'next' } : { textContent: 'DOM 标题' } };
  assert.equal(YouTube.getIdentity({ url, document: fallback }).title, 'DOM 标题');
  for (const state of ['ad-showing', 'ad-interrupting', 'playing-mode']) {
    const root = { classList: { contains: value => value === state } };
    assert.equal(YouTube.isPlaybackBlocked(null, root), state.startsWith('ad-'));
  }
});

test('YouTube 字幕优先旁路捕获，主动请求受阻时复用当前视频资源或提示 CC', async () => {
  const id = 'test-video';
  const endpoint = `https://www.youtube.com/api/timedtext?v=${id}&lang=en`;
  const withToken = `${endpoint}&pot=example&fmt=srv3`;
  const requests = [];
  const ctx = {
    getCaptions: () => [], active: () => true,
    snapshot: { details: { videoId: id }, tracks: [{ baseUrl: endpoint, languageCode: 'en' }] },
    document: { defaultView: { performance: { getEntriesByType: () => [
      { name: withToken }, { name: withToken.replace(id, 'stale-video') }, { name: withToken.replace('www.youtube.com', 'example.com') },
    ] } } },
    async fetch(url) {
      requests.push(url);
      if (url === withToken) return { ok: true, text: async () => '<p t="1000" d="2000">Found</p>' };
      return { ok: false, status: 403 };
    },
  };
  assert.deepEqual(own(await YouTube.getSubtitles({ id }, ctx)), {
    language: 'en', lines: [{ from: 1, to: 3, content: 'Found' }],
  });
  assert.deepEqual(requests, [endpoint + '&fmt=json3', withToken]);
  const noResources = { ...ctx, document: {} };
  assert.match((await YouTube.getSubtitles({ id }, noResources)).pendingReason, /CC 字幕按钮/);
  assert.equal(await YouTube.getSubtitles({ id }, { ...noResources, snapshot: null }), null);
  const hasCapture = { ...ctx, getCaptions: () => [{ language: 'zh-Hans', text: '<text start="2">已捕获</text>' }],
    fetch: () => assert.fail('已经捕获时无需再请求') };
  assert.equal((await YouTube.getSubtitles({ id }, hasCapture)).lines[0].content, '已捕获');
});

test('注册中心优先级、SPA 路由、域名选择和动态注册', () => {
  const bili = 'https://www.bilibili.com/video/BVdemo?p=2';
  assert.equal(Registry.match(bili).id, 'bilibili');
  assert.equal(Registry.match('https://www.youtube.com/watch?v=sample&t=4').getRouteKey(new URL('https://www.youtube.com/watch?v=sample')), 'sample');
  assert.equal(Registry.match('https://www.youtube.com/shorts/sample'), null);
  assert.equal(Registry.match('https://example.com/video'), null);
  assert.equal(Registry.match('https://example.com/video', { genericDomains: ['example.com'] }).id, 'generic-html5');
  assert.equal(Registry.match('https://sub.example.com/video', { genericDomains: ['example.com'] }), null);
  assert.deepEqual(own(Registry.normalizeDomains('Example.COM, 视频.example，好.org, https://wrong.example, *.bad.example')),
    ['example.com', 'xn--cy2a840a.example', 'xn--5us.org']);
  let changed = 0;
  const unsubscribe = Registry.subscribe(() => changed++);
  const base = { ...YouTube, name: '自定义站点', match: url => url.hostname === 'other.example' };
  assert.equal(Registry.register({ ...base, id: 'custom-low', priority: 1 }), 'custom-low');
  Registry.register({ ...base, id: 'custom-high', priority: 200 });
  assert.equal(changed, 2);
  unsubscribe();
  assert.deepEqual(own(Registry.list().slice(0, 2).map(adapter => adapter.id)), ['custom-high', 'bilibili']);
  assert.equal(Registry.match('https://other.example/watch?v=sample').id, 'custom-high');
  assert.throws(() => Registry.register({ ...base, id: 'custom-high', priority: 200 }), /已注册/);
  assert.throws(() => Registry.register({ id: 'partial', name: '缺方法', priority: 1 }), /方法无效/);
});

test('本地缓存清空后拒绝旧会话回写，设置的连接默认均为空', async () => {
  const Engine = context.SkipADEngine;
  const settings = Engine.settingsFrom();
  assert.deepEqual([settings.baseUrl, settings.apiKey, settings.model, settings.minConfidence], ['', '', '', 0.8]);
  const saved = new Map();
  const store = Engine.createResultStore({ get: key => saved.get(key), set: (key, value) => saved.set(key, value) });
  const key = 'my-entry';
  const { version } = await store({ action: 'get', key });
  await store({ action: 'set', key, version, record: { raw: [] } });
  assert.ok((await store({ action: 'get', key })).record);
  await store({ action: 'clear' });
  await store({ action: 'set', key, version, record: { raw: [] } });
  assert.equal((await store({ action: 'get', key })).record, undefined);
});

test('页面旁路保留原始 fetch Promise 和响应内容，并按视频关联捕获', { timeout: 1000 }, async () => {
  const script = readFileSync(new URL('../src/page-bridge.js', import.meta.url), 'utf8');
  const result = Promise.resolve(new Response('{"events":[{"tStartMs":10,"segs":[{"utf8":"测试"}]}]}'));
  const location = new URL('https://www.youtube.com/watch?v=abc');
  const sent = [];
  const listeners = new Map();
  let fetched;
  const captured = new Promise(resolve => { fetched = resolve; });
  class Xhr extends EventTarget {
    open(_method, url) { this.responseURL = new URL(url, location.href).href; }
    send() {
      this.responseType = 'json';
      this.status = 200;
      this.response = { events: [{ tStartMs: 20, segs: [{ utf8: 'XHR' }] }] };
      this.dispatchEvent(new Event('load'));
    }
  }
  const window = {
    location, history: {}, XMLHttpRequest: Xhr, fetch: () => result,
    document: { getElementById: () => ({ getPlayerResponse: () => ({ videoDetails: { videoId: 'abc' } }) }) },
    addEventListener: (type, listener) => listeners.set(type, listener),
    postMessage(message) {
      sent.push(message);
      if (message.type === 'caption' && message.entry.id === 'abc') fetched();
    },
  };
  runInNewContext(script, { window, URL });
  assert.equal(window.fetch('/api/timedtext?v=abc&lang=zh'), result);
  assert.match(await (await result).text(), /测试/);
  const xhr = new window.XMLHttpRequest();
  xhr.open('GET', '/api/timedtext?v=xyz&lang=en');
  xhr.send();
  assert.equal(xhr.response.events[0].segs[0].utf8, 'XHR');
  await captured;
  assert.deepEqual(sent.filter(item => item.type === 'caption').map(item => [item.entry.id, item.entry.language]).sort(),
    [['abc', 'zh'], ['xyz', 'en']]);
  listeners.get('message')({
    source: window, origin: location.origin, data: { channel: 'SkipAD:page:v1', direction: 'to-page', type: 'hello' },
  });
  assert.equal(sent.at(-1).snapshot.details.videoId, 'abc');
});

test('引擎从 CC 等待自动唤醒，贴片期间隐藏标记且禁止跳段', { timeout: 2000 }, async t => {
  class Element extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.isConnected = true;
      const classes = new Set();
      this.classList = {
        contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      };
    }
    setAttribute() {}
    append(...children) {
      for (const node of children) {
        node.remove();
        this.children.push(node);
        node.parentNode = this;
      }
    }
    prepend(node) { this.append(node); this.children.unshift(this.children.pop()); }
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
  }

  const video = Object.assign(new Element(), { readyState: 1, currentTime: 0, duration: 20 });
  const player = new Element();
  const track = new Element();
  const controls = new Element();
  video.closest = () => player;
  player.querySelector = () => controls;
  player.querySelectorAll = () => [track];
  const document = Object.assign(new EventTarget(), {
    documentElement: new Element(),
    createElement: () => new Element(),
    querySelector: selector => selector.includes('video.html5-main-video') ? video : null,
  });
  const location = new URL('https://www.youtube.com/watch?v=main');
  const timers = new Set();
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const page = {
    TextEncoder, URL, URLSearchParams, AbortController, document, location, window: new EventTarget(),
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'relative' }),
    setInterval: () => 1, clearInterval() {}, clearTimeout,
    setTimeout(callback, delay) {
      const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
      timers.add(timer);
      return timer;
    },
  };
  for (const name of ['core.js', 'adapters/registry.js', 'adapters/youtube.js', 'engine.js']) {
    runInNewContext(readFileSync(new URL('../src/' + name, import.meta.url), 'utf8'), page);
  }
  const captures = [];
  let modelRequests = 0;
  let captionRequests = 0;
  player.classList.add('ad-showing');
  const engine = page.SkipADEngine.create({
    bridge: {
      site: 'youtube', ping() {}, getCaptions: () => captures,
      getSnapshot: () => ({
        details: { videoId: 'main', title: '正片', lengthSeconds: 120 },
        tracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=main&lang=en', languageCode: 'en' }],
      }),
    },
    cache: async () => null,
    async fetch() { captionRequests++; return { ok: false, status: 403, text: async () => '' }; },
    async request() {
      modelRequests++;
      const content = JSON.stringify({ segments: [{ start: 10, end: 30, category: 'sponsor', confidence: 0.9 }] });
      return JSON.stringify({ choices: [{ message: { content } }] });
    },
  }, { baseUrl: 'https://model.example/v1', model: 'fixture' });
  const badge = () => controls.children[0].children[0].textContent;
  const observe = async predicate => {
    for (let attempt = 0; attempt < 80 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate());
  };
  assert.equal(captionRequests, 0);
  assert.equal(track.children.length, 0);

  player.classList.remove('ad-showing');
  video.duration = 120;
  engine.refresh();
  await observe(() => badge() === 'CC');
  assert.equal(modelRequests, 0);
  const entry = { id: 'main', language: 'en', text: '<text start="10" dur="20">This sponsor segment</text>' };
  captures.push(entry);
  engine.pageChanged('caption', entry);
  await observe(() => track.children.length === 1);
  assert.equal(modelRequests, 1);

  player.classList.add('ad-interrupting');
  video.currentTime = 13;
  video.duration = 20;
  video.dispatchEvent(new Event('timeupdate'));
  assert.equal(video.currentTime, 13);
  engine.refresh();
  await observe(() => track.children.length === 0);
  player.classList.remove('ad-interrupting');
  video.duration = 120;
  engine.refresh();
  await observe(() => track.children.length === 1);
  video.dispatchEvent(new Event('timeupdate'));
  assert.equal(video.currentTime, 30);
  assert.equal(modelRequests, 1);
});

test('扩展后台仅接收扩展消息，校验转发目标并脱敏异常', async () => {
  const requests = [];
  let onMessage;
  let onAction;
  let notified;
  const extensionId = 'skipad-test';
  const sandbox = {
    URL, AbortController, setTimeout, clearTimeout, SkipADCore: Core, SkipADEngine: context.SkipADEngine,
    importScripts() {},
    chrome: {
      storage: { local: {} },
      runtime: {
        id: extensionId,
        getURL: path => 'chrome-extension://' + extensionId + '/' + path,
        onMessage: { addListener: listener => { onMessage = listener; } },
      },
      action: { onClicked: { addListener: listener => { onAction = listener; } } },
      tabs: { async sendMessage(id, data) { notified = [id, data.type]; } },
    },
    async fetch(url, options) {
      requests.push({ url, options });
      if (url.includes('failure.example')) throw new Error('A debug error containing ' + options.headers.Authorization);
      return { ok: true, text: async () => '{"choices":[]}' };
    },
  };
  runInNewContext(readFileSync(new URL('../src/background.js', import.meta.url), 'utf8'), sandbox);
  const api = 'http://localhost:11434/v1/chat/completions';
  const message = { type: 'SKIPAD_HTTP_REQUEST', purpose: 'model', url: api,
    payload: { model: 'fixture', messages: [{ role: 'user', content: 'probe' }] } };
  assert.equal(onMessage(message, { id: 'external' }, () => assert.fail('外部发送者不能访问后台')), false);
  const send = data => new Promise(resolve => assert.equal(onMessage(data, { id: extensionId }, resolve), true));
  assert.equal((await send(message)).value, '{"choices":[]}');
  assert.equal(requests[0].url, api);
  assert.equal(requests[0].options.credentials, 'omit');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(JSON.parse(requests[0].options.body).model, 'fixture');
  for (const data of [
    { ...message, url: 'file:///v1/chat/completions' },
    { ...message, url: 'http://localhost:11434/admin' },
    { ...message, purpose: 'subtitle', url: 'http://example.com/subtitle' },
  ]) assert.ok((await send(data)).error);
  assert.equal(requests.length, 1);
  const temporaryKey = 'synthetic-bearer-value';
  const failure = await send({ ...message, url: 'https://failure.example/chat/completions', apiKey: temporaryKey });
  assert.match(failure.error, /网络请求失败/);
  assert.ok(!failure.error.includes(temporaryKey));
  onAction({ id: 42 });
  assert.deepEqual(notified, [42, 'SKIPAD_OPEN_SETTINGS']);
});

test('Manifest V3 引用文件、PNG 数据、构建产物语法与运行时入口', () => {
  const root = new URL('../', import.meta.url);
  const read = name => readFileSync(new URL(name, root));
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.equal(manifest.content_scripts.find(item => item.world === 'MAIN').run_at, 'document_start');
  const paths = new Set([
    manifest.background.service_worker, ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap(item => [...(item.css ?? []), ...item.js]),
    ...manifest.web_accessible_resources.flatMap(item => item.resources),
  ]);
  for (const name of paths) assert.ok(read(name).length, name);
  for (const [, reference] of read('src/settings.html').toString().matchAll(/(?:src|href)="([^"]+)"/g)) {
    assert.ok(read('src/' + reference).length, reference);
  }
  const icon = read(manifest.icons[128]);
  assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(icon.readUInt32BE(16), 128);
  assert.equal(icon.readUInt32BE(20), 128);
  assert.equal(inflateSync(icon.subarray(41, 41 + icon.readUInt32BE(33))).length, 128 * (1 + 128 * 4));
  const file = new URL('dist/skipad.user.js', root);
  const js = readFileSync(file, 'utf8');
  assert.doesNotMatch(js, /https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?=[/:?#"'\s])/i, '产物含硬编码 IP 地址');
  assert.doesNotMatch(js, /\bsk-[a-z0-9_-]{16,}\b/i, '产物含疑似密钥');

  const location = new URL('https://idle.example/');
  const unsafeWindow = { location };
  const globals = {
    URL, TextEncoder, location, unsafeWindow, window: { fetch() { assert.fail('未匹配页面不发请求'); } },
    GM_getValue: () => undefined, GM_setValue: () => {}, GM_deleteValue: () => {},
    GM_addStyle: () => assert.fail('未匹配页面不挂载样式'), GM_registerMenuCommand: () => {},
  };
  runInNewContext(js, globals, { filename: fileURLToPath(file) });
  const { SkipAD } = unsafeWindow;
  assert.equal(SkipAD.getActiveAdapter(), null);
  assert.deepEqual(own(SkipAD.listAdapters().map(adapter => adapter.id)), ['bilibili', 'youtube', 'generic-html5']);
  assert.equal(SkipAD.registerAdapter({
    ...YouTube, id: 'third-party', name: '外部适配器', match: url => url.hostname === 'third.example',
  }), 'third-party');
  assert.ok(SkipAD.listAdapters().some(adapter => adapter.id === 'third-party'));
  assert.equal(typeof SkipAD.openSettings, 'function');
});
