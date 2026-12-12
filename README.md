# SkipAD

<img src="./icons/icon.svg" alt="SkipAD 图标" width="88">

SkipAD 用你配置的 OpenAI 兼容模型，从带时间戳的字幕中识别商业赞助和创作者自我推广。识别结果直接标在播放器的进度条上。Chrome / Edge 扩展与单文件油猴脚本共用同一套纯原生 JavaScript 核心，无需安装 npm 依赖。

- Bilibili 和 YouTube 开箱即用。有原生 `<video>` 与 WebVTT 字幕的站点可以填域名启用。自定义适配器负责站点身份、字幕与播放器挂载点。
- 珊瑚红表示商业恰饭，琥珀黄表示自我推广。可以关闭自动跳过，保留手动提示。自动跳过后的提示停留 5 秒，悬停暂停倒计时，点击 **撤回** 可返回片段起点。
- 手动拖回片段或在结果里点 **跳至起点**，会在本轮放行该片段，避免反复跳过。忽略的区段显示半透明虚线，结果面板可手动恢复。
- 最近 200 份识别结果保存在本地，修改类别与置信度时可直接重新筛选。模型接收标题、时长与字幕。发送前 400 字视频简介默认开启，可在设置关闭。密钥在本机扩展或脚本管理器的存储中，通过 `Authorization` 头发给所配置的服务。使用云服务时，长视频分块可能产生多次计费请求。

## 安装

### Chrome / Edge 扩展

1. [下载仓库](https://github.com/bwwq/AIskipAD) 或克隆 `https://github.com/bwwq/AIskipAD.git`。
2. 打开 `chrome://extensions` 或 `edge://extensions`，开启 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择包含 `manifest.json` 的仓库根目录。
4. 打开视频，点击播放器的 **AI** 按钮或浏览器工具栏的 **SkipAD** 图标。在 **配置与规则** 中填写模型接口，点 **测试连接**，然后保存。

扩展的站点访问权限用于选择自定义网站、读取字幕和请求指定的模型接口，包括本地 HTTP 服务。普通未适配站点保持休眠，工具栏图标仍可打开设置。若网站限制嵌入设置页面，面板会显示 **在扩展页面打开配置**。

### 油猴脚本

1. 安装或更新 Tampermonkey，将 [dist/skipad.user.js](./dist/skipad.user.js) 导入脚本管理器。也可新建脚本并粘贴文件完整内容。
2. 刷新 Bilibili 或 YouTube 的视频页，在控制栏点击 **AI**，或者从油猴菜单选择 **打开 SkipAD 设置**。
3. 测试并保存模型接口。出现跨域许可请求时，核对地址再允许。

默认匹配 B 站 `/video/*`、`/list/*` 和 YouTube。给其他站点启用 HTML5 或安装外部适配器时，在脚本管理器中为 SkipAD 添加对应的匹配规则，或在脚本头追加 `// @match https://video.example.com/*`，然后刷新目标页面。

## 模型接口配置

默认 `Base URL`、`API Key` 和 `Model` 均为空。点击预设会填入地址和模型。已保存的密钥可以留空保留，更换接口来源后请填写新服务的密钥。若接口要求路径前缀，按服务文档填写。也可以直接使用完整的 `/chat/completions` 地址。

| 服务 | Base URL | Model | API Key |
| --- | --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `deepseek-flash` | 服务商密钥。[模型文档](https://api-docs.deepseek.com/api/list-models/) |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V4-Flash` | 服务商密钥。[接口文档](https://docs.siliconflow.cn/docs/api/chat-completions-post) |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` | 服务商密钥。[模型页](https://openrouter.ai/openai/gpt-4o-mini) |
| Gemini（OpenAI 兼容） | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-4-hydrogen` | Google AI Studio 密钥。[接口文档](https://aistudio.google.com/docs/openai) |
| 本地 Ollama | `http://localhost:11434/v1` | `qwen2.5:7b` | 本地默认可留空。[兼容接口](https://docs.ollama.com/api/openai-compatibility)、[模型页](https://ollama.com/library/qwen2.5:7b) |

使用 Ollama 时，启动服务并运行 `ollama pull qwen2.5:7b`，也可填入 `ollama list` 中的其他模型。**测试连接**只发送一句测试文本。

## 已支持站点

| 站点 | 支持范围 | 使用提示 |
| --- | --- | --- |
| Bilibili | BV、av、分 P 和 `/list/*` 播放列表。支持人工字幕、AI 字幕，以及主进度条、底部细条和迷你窗。 | 优先使用播放器已有的字幕轨道，也会主动查询并在需要时进行 WBI 签名。字幕不可见时先登录 B 站，并检查当前分 P 的字幕菜单。 |
| YouTube | `www.youtube.com/watch?v=…`，支持多语种人工及自动字幕。官方贴片广告期间暂停跳段与进度条高亮。 | 优先读取当前页面已加载的字幕。主动读取字幕遇到空响应或 `403` 时，打开一次播放器 **CC**。播放器发出字幕请求后，SkipAD 会自动捕获有效响应并重试。 |
| 通用 HTML5 | 用户允许的域名，支持原生 `<video>` 内的 `<track kind="subtitles">` 或 `<track kind="captions">`。 | 在 **配置与规则 → 站点适配与自定义域名** 填写域名，例如 `example.com, video.example.org`。域名精确匹配，子域名单独填写。跨域字幕依赖字幕服务器允许浏览器读取。 |

## 为任意网站编写自定义适配器

先检查目标网站有没有原生 `<track>`。有的话，从设置启用通用 HTML5 即可尝试。需要处理自有字幕 API、分集或自绘进度条时，从 [template.example.js](./src/adapters/template.example.js) 开始。

### SiteAdapter 契约

每个适配器都是一个对象。方法默认同步，`getSubtitles` 返回 Promise。

| 字段或方法 | 契约 |
| --- | --- |
| `id`、`name`、`priority` | `id` 唯一，以小写字母开头，可使用字母、数字、下划线与连字符。`name` 用于面板显示。`priority` 越高越先匹配，同优先级按注册顺序。Bilibili 和 YouTube 为 100，通用 HTML5 为 -100。 |
| `match(url)` | 接收 `URL`，返回布尔值。把匹配范围限制在目标网站和视频页面。 |
| `getRouteKey(url)` | 返回能表示当前视频或分集的字符串。切集应改变键，播放器时间戳或追踪参数变化可以沿用原键。 |
| `findVideo(doc)` | 返回当前正片的 `HTMLVideoElement` 或 `null`。页面有预览或多个视频时，优先选活动播放器。 |
| `getPlayerRoot(video, doc)` | 返回播放器根元素或 `null`。后面的进度条、按钮和 Toast 都可在此查找挂载点。 |
| `isPlaybackBlocked(video, root)` | 可选。播放器切入官方贴片广告时返回 `true`。引擎暂停跳段并隐藏正片标记，正片时长也不会被贴片覆盖。 |
| `getIdentity(ctx)` | 返回 `{ key, id, title, desc, subtitleLabel?, metaText? }` 或 `null`。`key` 对每个视频或分集唯一，供会话和缓存使用。`id` 显示给用户，`metaText` 可自定义这一行。SPA 切集时应先核对播放器身份。 |
| `getSubtitles(identity, ctx)` | 返回 `{ language, lines: [{ from, to?, content }] }`，时间单位为秒。无字幕返回 `null`，需要用户操作时返回 `{ pendingReason: '提示文字' }`。异步等待后用 `ctx.active()` 检查视频是否仍在播放。 |
| `getProgressTargets(root, video)` | 返回 `[{ host, method, className? }]`。`method` 为 `prepend` 或 `append`。可为迷你窗等返回多条轨道，也可返回空数组。细轨加 `skipad-fill-track` 可填满高度。 |
| `getControlHost(root)` | 返回 `{ host, method, buttonClass? }` 或 `null`。原生按钮样式可通过 `buttonClass` 复用。 |
| `getToastHost(root, video)` | 返回承载撤回提示的播放器容器或 `null`。挂载点应覆盖可见视频区域。 |
| `watchNavigation(onChange)` | 可选。为站点特有的 SPA 事件注册回调并返回清理函数。URL 或播放节点变化也可由引擎的刷新检查发现。 |

`ctx` 提供 `url`、`document`、`video`、`playerRoot`、`currentIdentity` 和 `enabled`。`ctx.fetch(url, { credentials, timeout })` 使用浏览器网络规则读取字幕，`ctx.parseWebVtt(text)` 将 VTT 转成标准字幕数组。需要提示引擎重新检查播放器时可调用 `ctx.refresh()`。适配器读取页面字幕与元数据，模型接口的地址和密钥由运行时管理。

### 五分钟接入

1. 在开发者工具确认视频页 URL、正片 `video`、播放器根节点和字幕来源。复制模板，替换域名、路由匹配和三个播放器选择器。
2. 用真实视频 ID 和分集组成 `key`。如果页面复用 `video` 元素，在 `getIdentity` 中确认播放器 ID 已切换。
3. 确认 `getSubtitles` 输出带秒级时间戳的字幕，例如下方格式。字幕文件地址可先在浏览器网络面板核对。

```js
{
  language: 'zh-CN',
  lines: [{ from: 12.5, to: 15, content: '接下来是本期的赞助内容。' }]
}
```

4. 选择一种接入方式。打开视频后从设置检查命中的适配器、视频 ID 和字幕句数。再测试切集、全屏、跳过与撤回。

**方式 A：扩展源码。** 将文件放进 `src/adapters/`，保留 `globalThis.SkipADAdapters.register(adapter)`。在 `manifest.json` 的 ISOLATED 脚本清单注册，放在 `registry.js` 之后、`engine.js` 之前。回到扩展管理页点击 **重新加载**，再刷新目标网页。如需同时内置进油猴产物，在构建脚本的 `sources` 按相同顺序加入文件，然后重新构建。

**方式 B：外部油猴脚本。** 为 SkipAD 和外部脚本都配置目标域名的 `@match`。外部脚本指定 `@grant unsafeWindow` 和 `@run-at document-idle`，再复制模板。模板会调用 `unsafeWindow.SkipAD.registerAdapter(adapter)`。在同一页面上下文也可使用以下接口。仅在信任的站点运行来历明确的外部适配器。

```js
const skipAD = (typeof unsafeWindow === 'undefined' ? window : unsafeWindow).SkipAD;
skipAD.registerAdapter(adapter);
console.table(skipAD.listAdapters());
console.log(skipAD.getActiveAdapter());
skipAD.openSettings();
```

## 本地开发、构建与测试

需要 Node.js 18 或更新版本。源码修改后重新生成单文件油猴产物。浏览器扩展直接读取仓库源码。

```sh
node scripts/build-userscript.mjs
node --check dist/skipad.user.js
node tests/test-core.mjs
```

`src/core.js` 提供字幕解析、提示词、区间与跳段状态机。`src/adapters/` 处理站点差异。`src/engine.js` 调度适配器、缓存与界面。`src/page-bridge.js` 读取受支持页面的播放器状态并复制字幕响应，扩展的跨域模型请求由后台服务工作线程转发。Node 测试覆盖 B 站和 YouTube 字幕、切集、注册中心、构建产物及扩展资源。

## 排错 FAQ

| 现象 | 检查方法 |
| --- | --- |
| 找不到 **AI** | 检查站点适配器是否命中。重载扩展或保存油猴脚本后刷新目标网页，也可从工具栏或油猴菜单打开设置。 |
| 一直等待视频身份与时长 | 等播放器加载，可以先播放几秒。切集时会等待播放器更新身份。直播或无有限时长的媒体需要等到可定位的回放。 |
| B 站无字幕 | 先登录并检查当前分 P 的原生字幕菜单。字幕稍后出现时可打开 **当前视频**，点击 **重新用 AI 识别**。 |
| YouTube 提示打开 CC | 在原生播放器开启 CC，等待字幕加载。仍处于等待状态时可切换到视频原语字幕或刷新当前页。 |
| 通用 HTML5 无字幕 | 在 **当前视频** 确认命中通用适配器。检查域名是否包含当前子域、`<video>` 是否有字幕轨道，以及字幕地址是否允许浏览器读取。 |
| 连接失败、HTTP 401 / 403 / 404 / 429 | 依次检查密钥、权限、地址或模型名，以及额度或限流。服务端若返回重定向，填写最终的 API 地址。 |
| Ollama 连接超时 | 确认 Ollama 在配置的地址监听、模型已下载、脚本管理器允许访问本地地址。首次推理可能需要等待模型加载。 |
| 模型未返回有效广告 JSON | 尝试替换模型后点击 **重新用 AI 识别**。长视频会显示分析到第几块。 |
| 误跳或漏跳 | 误跳可以撤回、忽略或提高置信度阈值。漏跳可以检查该时段是否有字幕、分类开关和最低置信度。 |

## 许可证

SkipAD 采用 [MIT 许可证](./LICENSE)。
