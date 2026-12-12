'use strict';

importScripts('core.js', 'adapters/registry.js', 'engine.js');

const store = SkipADEngine.createResultStore({
  get: async key => (await chrome.storage.local.get(key))[key],
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
});
const settingsUrl = chrome.runtime.getURL('src/settings.html');
const tickets = new Map();

async function requestHttp(request) {
  const { purpose, url: input, apiKey = '', payload } = request;
  let url;
  try { url = new URL(input); } catch { throw new Error('请求地址无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('仅允许无登录信息的 HTTP(S) 地址');
  const model = purpose === 'model';
  if (model) {
    if (!url.pathname.endsWith('/chat/completions') || typeof apiKey !== 'string' || apiKey.length > 4096
        || typeof payload?.model !== 'string' || !payload.model || payload.model.length > 512
        || !Array.isArray(payload.messages) || payload.messages.length > 4
        || payload.messages.some(message => !['system', 'user'].includes(message?.role)
          || typeof message.content !== 'string' || message.content.length > 32_000)) {
      throw new Error('聊天请求格式无效');
    }
  } else if (purpose !== 'subtitle' || !SkipADCore.bilibiliSubtitleUrl(url.href)) {
    throw new Error('不允许转发该字幕地址');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), model ? 27_000 : 10_000);
  try {
    const headers = model ? { 'Content-Type': 'application/json' } : {};
    if (model && apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const response = await fetch(url.href, {
      method: model ? 'POST' : 'GET', headers, credentials: 'omit', redirect: 'error',
      body: model ? JSON.stringify({ model: payload.model, messages: payload.messages, temperature: 0.1, stream: false }) : undefined,
      signal: controller.signal,
    });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    const body = await response.text();
    if (body.length > 5_000_000) return { error: '响应超过大小限制' };
    return { value: body };
  } catch {
    // 浏览器或服务商的原始错误可能包含地址、密钥或签名参数。
    return { error: controller.signal.aborted ? '请求超时' : '网络请求失败，请检查地址、连接和重定向' };
  } finally { clearTimeout(timer); }
}

function issueTicket(sender) {
  if (sender.frameId !== 0 || !sender.tab) throw new Error('设置窗口请求无效');
  const origin = new URL(sender.url).origin;
  const now = Date.now();
  for (const [id, ticket] of tickets) if (ticket.expires < now) tickets.delete(id);
  if (tickets.size >= 200) tickets.delete(tickets.keys().next().value);
  const id = crypto.randomUUID();
  tickets.set(id, { tab: sender.tab.id, origin, expires: now + 30_000 });
  return id;
}

function validateTicket(ticketId, sender) {
  const ticket = tickets.get(ticketId);
  if (sender.frameId === 0 || sender.url?.split('#')[0] !== settingsUrl
      || !ticket || ticket.tab !== sender.tab?.id || ticket.expires < Date.now()) throw new Error('设置窗口授权已失效');
  tickets.delete(ticketId);
  return ticket.origin;
}

async function dispatch(message, sender) {
  switch (message.type) {
    case 'SKIPAD_HTTP_REQUEST':
      return requestHttp(message);
    case 'SKIPAD_CACHE': {
      const { operation } = message;
      if (operation?.action === 'clear'
          || (['get', 'set'].includes(operation?.action) && typeof operation.key === 'string' && operation.key.length <= 500
              && (operation.action === 'get' || Array.isArray(operation.record?.raw)))) {
        return { value: await store(operation) };
      }
      throw new Error('缓存请求无效');
    }
    case 'SKIPAD_SETTINGS_TICKET':
      return { value: issueTicket(sender) };
    case 'SKIPAD_SETTINGS_VALIDATE':
      return { value: validateTicket(message.ticket, sender) };
    case 'SKIPAD_PANEL_STYLE': {
      const response = await fetch(chrome.runtime.getURL('src/styles.css'));
      if (!response.ok) throw new Error('无法读取面板样式');
      return { value: await response.text() };
    }
    case 'SKIPAD_OPEN_SETTINGS_PAGE':
      await chrome.tabs.create({ url: settingsUrl });
      return { value: null };
    default:
      return { error: '未知请求' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !message?.type?.startsWith?.('SKIPAD_')) return false;
  // 只接收自身扩展消息。网页旁路通道没有访问后台接口的入口。
  dispatch(message, sender).then(respond, () => respond({ error: 'SkipAD 后台请求失败，请重试' }));
  return true;
});

chrome.action.onClicked.addListener(tab => {
  if (tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: 'SKIPAD_OPEN_SETTINGS' }).catch(() => chrome.tabs.create({ url: settingsUrl })).catch(() => {});
});
