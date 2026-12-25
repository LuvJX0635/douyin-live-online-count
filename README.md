# 抖音小助手 · Douyin Assistant

> **抖音小助手**（原名「抖音直播实时在线人数」）是一个 Edge / Chromium 浏览器扩展：在抖音网页版中，把页面上的缩写数字原位替换成**真实数值**——
> 直播间「在线观众」的实时精确在线人数（`1.2万` → `12,345`）、视频的实际点赞数 / 收藏数（`2.8万` → `28,324`、`9106` → `9,106`）、用户主页的完整获赞量 / 粉丝数（`2248.9万` → `22,489,042`、`130.0万` → `1,276,902`）。各项功能均可独立开关。
> v1.0.5 起还支持在弹窗里**下载当前浏览视频的最高画质 MP4** 与**当前视频音频 MP3**。

[![test](https://github.com/LuvJX0635/douyin-live-online-count/actions/workflows/test.yml/badge.svg)](https://github.com/LuvJX0635/douyin-live-online-count/actions/workflows/test.yml) ![version](https://img.shields.io/badge/version-v1.0.5-fe2c55)

> 作者：**酷安：TheStar635** · GitHub：[@LuvJX0635](https://github.com/LuvJX0635)

> **新手先看 👉 [模块介绍与使用方法（MODULE.md）](./MODULE.md)**：包含模块信息、功能对照、安装 / 更新 / 卸载步骤、弹窗说明、状态提示含义与常见问题。<br>
> 本 README 侧重技术实现（工作原理、协议字段、目录结构、开发测试）。

## 特性

### 直播间：实时在线人数

- **原位替换**：只用精确数字替换直播间右侧聊天面板顶部「在线观众 · 1.2万」里的数字节点（`data-e2e="live-room-audience"`），位置、字号、样式保持不变
- **数据精确**：数据来自抖音直播间 IM 实时推送的统计消息 `WebcastRoomStatsMessage` 中的 `display_value` 字段（精确在线人数），而不是从 `1.2万` 这种缩写文案反推
- **实时刷新**：每收到一条统计推送立即更新；被 React 重新渲染覆盖后会在同一帧内写回；SPA 切换房间时自动清空上一房间的数值
- **纯只读旁听**：仅通过 Proxy 旁听 WebSocket（以及 `/webcast/im/fetch/` 轮询的 XHR），不修改、不拦截、不延迟页面自身数据，也不上传任何信息
- **多种显示格式**：`12,345`（精确数字，默认）/ `1.2万`（紧凑）/ `12,345 人在线`（带单位），可在弹窗中切换
- **防错处理**：忽略乱序旧版本推送；当 `display_value` 与抖音官方文案明显矛盾时不采用；主播隐藏在线人数（`is_hidden`）时恢复原始显示；未收到推送前不臆测数字
- **支持「人看过」模式**：当抖音该位置显示为「xx人看过」时，自动替换为「12,345 人在线」

### 视频页：实际点赞数 / 收藏数（v1.0.2 新增）

- **原位替换**：视频播放页（`/video/<id>`）、视频弹窗、视频流、**搜索结果页（结果卡片 + 搜索弹窗播放器）**中，把点赞按钮与收藏按钮上的缩写数字（如 `2.8万`、`9106`）替换成接口返回的真实计数：`28,324`、`9,106`
- **搜索页适配（v1.0.4 新增）**：搜索结果卡片上的点赞数（`2.8万` → `28,324`）按卡片链接里的 `aweme_id` 匹配替换；从搜索结果点开的弹窗播放器通过 `data-e2e-aweme-id` 关联视频，点赞 / 收藏数正常替换；同时兼容搜索接口的 `stats.diggCount / collectCount`（camelCase）与多段流式响应
- **只替换当前正在看的视频**：弹窗里预加载的相邻视频不会被改动；滑动切换后自动跟随激活视频（`data-e2e="feed-active-video"` → `data-e2e-vid`）
- **按 `aweme_id` 精确对应**：从页面自身接口响应（`aweme/detail`、`aweme/post`、`aweme/related`、`module/feed` 等）中读取 `statistics.digg_count` / `statistics.collect_count`，拿不到就不改
- **两个独立开关**：点赞数、收藏数可分别开启 / 关闭
- **自动跟随**：除 700ms 定时巡检外，还会在 DOM 变化（MutationObserver）、滚动 / 滚轮 / 点击 / 键盘切换视频、标签页切回时立即重新扫描，无需手动操作

### 用户主页：完整获赞量 / 粉丝数（v1.0.2 新增）

- **原位替换**：他人主页（`/user/<sec_uid>`）顶部信息栏的「获赞」「粉丝」两处缩写数字（如 `2248.9万`、`130.0万`）替换成接口返回的完整整数：`22,489,042`、`1,276,902`
- **按 `sec_uid` 精确对应**：读取 `user/profile/other` 等接口里的 `total_favorited` / `follower_count`；SPA 切换到另一位用户主页时，不会把上一个用户的数字写过去
- **两个独立开关**：获赞量、粉丝数可分别开启 / 关闭
- **自动跟随**：SPA 切换用户主页（URL 变化）后立即按新的 `sec_uid` 重新匹配

### 视频 / 音频下载（v1.0.5 新增）

- **下载当前视频（MP4 最高画质）**：从页面自身接口返回的 `video.bit_rate[]` 候选中挑选「分辨率最高、码率最高」的一路视频流，直接保存为 `.mp4`（不二次转码，保留原始画质）；没有 `bit_rate` 时回退 `video.play_addr` / `play_addr_h264`
- **下载当前音频（MP3）**：读取 `music.play_url` 等音频地址；源本身是 MP3 时直接保存为 `.mp3`；如果音源是 `.m4a/.aac` 等非 MP3 格式，则在弹窗内用 Web Audio 解码 + lamejs 编码转成真正的 MP3（转码期间需要保持弹窗打开）
- **自动定位当前视频**：视频详情页 / 推荐流 / 搜索弹窗按当前激活播放器或 `data-e2e-aweme-id` 定位；在搜索结果列表里可按最近点击/悬停或视口内第一张卡片定位
- **下载可靠性**：后台 Service Worker 使用 `chrome.downloads` 下载，失败自动切换备用地址；若 CDN 校验 Referer 导致直链失败，会自动改用 Offscreen 文档带 `https://www.douyin.com/` 的 Referer 拉取后保存（不修改抖音页面自身请求）
- **文件保存位置**：一般保存在浏览器默认下载目录的 `抖音小助手/` 文件夹（`标题_awemeId_1080P.mp4` / `标题_awemeId_音频.mp3`）；Offscreen 兜底路径或转码路径会直接保存到默认下载目录
- **只解析当前作品**：拿不到媒体地址或当前是图文作品时会明确提示，不会下载错别的视频

## 安装（Edge，约 30 秒）

1. 下载最新版安装包（[Releases · v1.0.5](https://github.com/LuvJX0635/douyin-live-online-count/releases/tag/v1.0.5)，或本仓库 `Code → Download ZIP` / `git clone`）并解压
2. 打开 Edge，地址栏输入 `edge://extensions/` 回车
3. 打开 **「开发人员模式」** 开关
4. 点击 **「加载解压缩的扩展」**，选择本仓库根目录（里面直接能看到 `manifest.json` 的那一层）
5. 打开任意抖音直播间（`https://live.douyin.com/房间号`），「在线观众」后面的数字就会变成实时精确人数

> 提示：如果加载时已经打开了直播间页面，请刷新一次页面让脚本生效。
> Chrome 用户可在 `chrome://extensions/` 中按相同步骤加载（需要 Chrome 111+）。

## 使用说明

点击工具栏里的扩展图标打开弹窗：

| 设置项 | 说明 |
| --- | --- |
| 启用实时在线人数 | 关闭后立即还原抖音原始显示 |
| 精确数字（默认） | `12,345`，千分位分隔的精确在线人数 |
| 紧凑 | `1.2万`，和抖音风格一致的缩写 |
| 带单位 | `12,345 人在线` |
| 视频 · 实际点赞数 | 独立开关；在视频页 / 视频弹窗把点赞数替换为真实计数（如 `28,324`） |
| 视频 · 实际收藏数 | 独立开关；把收藏数替换为真实计数（如 `9,106`） |
| 主页 · 完整获赞量 | 独立开关；在用户主页把获赞量替换为完整整数（如 `22,489,042`） |
| 主页 · 完整粉丝数 | 独立开关；把粉丝数替换为完整整数（如 `1,276,902`） |
| 下载视频 MP4（最高画质） | 下载当前浏览视频中分辨率/码率最高的一路 MP4（弹窗会显示识别到的画质，如 `1080P · H.264 · 4.5 Mbps`） |
| 下载音频 MP3 | 下载当前视频的音频并保存为 `.mp3`（非 MP3 音源会自动转码） |

- 鼠标悬停在数字上可以看到：真实数值与抖音原显示文案（直播间数字还包含数据更新时间）
- 弹窗底部会显示当前标签页的状态（是否找到「在线观众」栏、是否已收到推送数据、视频 / 主页数据是否已生效）

## 工作原理

以下 DOM 结构与推送协议整理自 `live.douyin.com` 当前线上 JS（`ChatRoom` 与 IM schema 相关 chunk）：

1. **显示位置**：聊天面板顶部的在线观众栏由 `ChatRoom` 模块渲染，数字节点带有 `data-e2e="live-room-audience"`，其文本来自 `room.room_view_stats.display_middle`。没有该标记时（如「人看过」模式），扩展会按「在线观众」标题的兄弟节点 / 叶子计数文本兜底匹配。
2. **数据来源**：直播间 IM 通过 WebSocket 推送 `PushFrame`（protobuf，`compress_type: gzip` 压缩）→ `Response` → `Message{method, payload}`，其中 `method === "WebcastRoomStatsMessage"` 的消息体字段为：

   | 字段号 | 名称 | 说明 |
   | --- | --- | --- |
   | 2 | `display_short` | 短文案 |
   | 3 | `display_middle` | 中文案（页面「1.2万」的来源） |
   | 4 | `display_long` | 长文案 |
   | 5 | `display_value` | **精确在线人数（int64）** |
   | 6 | `display_version` | 版本号，用于丢弃乱序旧消息 |
   | 7 | `incremental` | 是否增量更新 |
   | 8 | `is_hidden` | 主播是否隐藏在线人数 |
   | 9 | `total` | 累计值 |

3. **注入脚本** `src/inject.js`（MAIN world，`document_start`）：用 Proxy 包装 `window.WebSocket`（以及 `/webcast/im/fetch/` 轮询的 XHR）被动旁听，只在解压后的消息里出现 `RoomStatsMessage` 时才解析，并通过 `window.postMessage` 把结果交给内容脚本。
4. **内容脚本** `src/content.js`（ISOLATED world）：
   - 与抖音页面相同的版本校验规则（`display_version` 更大才采用；`incremental` 时要求 `display_value` 递增），忽略乱序旧消息；
   - 用 `display_middle` 反推数值区间做一致性校验（例如 `1.2万` 对应 11500–12500，带 `+` 为下界到无穷），明显矛盾的数据不采用；
   - 每个被替换的节点单独挂 `MutationObserver`，React 重渲染覆盖后立刻写回；
   - 每 700ms 轻量检查一次节点是否还在（SPA 切换房间时清空旧房间数值）。

5. **视频与主页数据（v1.0.2）**：
   - `src/inject.js` 同时对 XHR / `fetch` 旁听匹配 `/aweme/vN/web/` 的接口响应，递归提取两类数据并通过 `postMessage` 发送：
     - `aweme_id → statistics.digg_count / collect_count`（来自 `aweme/detail`、`aweme/post`、`aweme/related`、`module/feed` 等）
     - `sec_uid → follower_count / total_favorited`（来自 `user/profile/other` 等，以及视频作者对象）
   - `src/content.js` 按 `data-e2e` 定位节点：`video-player-digg`、`video-player-collect`（只处理当前激活视频 `feed-active-video` / 视口内按钮）、`user-info-like`、`user-info-fans`；
   - 用 `aweme_id` / `sec_uid` 精确匹配到数据后才替换原位置的数字文本（千分位整数），匹配不到或开关关闭时保持页面原显示；
   - 数据按 id 缓存（不按展示顺序猜测），避免不同视频 / 不同用户之间串数据。

## 目录结构

```
.
├── manifest.json              # Manifest V3 配置
├── MODULE.md                  # 模块介绍与使用方法（面向使用者）
├── README.md                  # 项目说明（面向开发者）
├── icons/                     # 16 / 32 / 48 / 128 图标
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js               # 开关、显示格式、当前页状态
├── src/
│   ├── inject.js              # MAIN world：旁听 WebSocket / XHR / fetch，解析直播统计与视频/主页数据
│   ├── content.js             # ISOLATED world：定位在线观众、点赞/收藏、获赞/粉丝节点并原位替换
│   └── content.css            # 等宽数字，避免数字跳动
├── tests/
│   └── extension-test.js      # jsdom 自动化测试（合成直播推送帧 + 模拟视频/主页接口响应）
├── .github/workflows/test.yml # GitHub Actions：每次 push 运行测试
├── package.json
└── LICENSE                    # MIT
```

## 开发与测试

测试脚本会合成与抖音线上协议一致的 gzip 压缩 `PushFrame → Response → WebcastRoomStatsMessage` 数据，并模拟 `aweme/detail`、`aweme/post`、`user/profile/other` 等接口响应（XHR 与 fetch 两条路径），在 jsdom 中加载 `src/inject.js` 与 `src/content.js`，覆盖 56 项断言：直播间替换、千分位、React 覆盖写回、乱序版本忽略、`is_hidden` 还原、格式切换（exact / compact / unit）、`enabled` 开关、兜底匹配、`xx人看过` 模式、SPA 切房间清空、裸 `Response`、脏数据一致性校验；视频点赞 / 收藏替换与独立开关、弹窗多视频只改激活视频、滑动切换跟随、主页获赞 / 粉丝替换与独立开关、跨用户防串数据、fetch 旁听；搜索页卡片与搜索弹窗适配；视频/音频地址解析与最高画质选择、MP3 直接下载 / 转码标记、弹窗下载交互、后台 `chrome.downloads`、失败切换备用地址与 Offscreen 兜底；以及弹窗状态接口、新开关与作者信息 / 版本号显示。

```bash
npm install
npm test
```

需要 Node.js 20+。

## 更新日志

- **v1.0.5**：弹窗新增「下载视频 MP4（最高画质）」与「下载音频 MP3」：从 `video.bit_rate` 中按分辨率、码率挑最高画质 MP4；读取 `music.play_url` 下载 MP3，非 MP3 音源在弹窗内用 lamejs 转码；支持视频页 / 搜索弹窗 / 推荐流 / 搜索卡片定位当前视频；新增后台 Service Worker（`downloads`）+ Offscreen 带 Referer 兜底下载 + DNR 规则；新增 10 项下载相关测试（共 56 项）。[下载 v1.0.5 安装包](https://github.com/LuvJX0635/douyin-live-online-count/releases/download/v1.0.5/douyin-live-online-count-v1.0.5.zip)
- **v1.0.4**：修复搜索页视频不适配的问题——① 搜索结果卡片上的点赞数原位替换为真实计数（按卡片链接的 `aweme_id` 匹配，不影响无数据卡片）；② 搜索弹窗播放器支持通过 `data-e2e-aweme-id` 关联视频，点赞 / 收藏数正常替换；③ `inject.js` 兼容搜索接口的驼峰字段（`awemeId`、`stats.diggCount / collectCount`）与多段拼接响应；新增 6 项搜索页测试（共 46 项）。
- **v1.0.3**：模块更名为「抖音小助手」（原名「抖音直播实时在线人数」），弹窗标题、扩展名称同步更新；功能与 v1.0.2 相同，无代码逻辑变化。
- **v1.0.2**：新增「视频 · 实际点赞数 / 实际收藏数」原位替换（视频详情页 / 视频弹窗 / 视频流，只改当前激活视频，滑动自动跟随）；新增「主页 · 完整获赞量 / 完整粉丝数」原位替换（按 `sec_uid` 匹配，跨用户不串数据）；四项新功能均为独立开关；弹窗新增对应开关与视频 / 主页状态提示；自动刷新增强（DOM 变化、滚动 / 切换视频、SPA 导航时立即重扫，激活标记缺失时按视口可见性兜底）；新增 20 项测试（共 40 项）。
- **v1.0.1**：弹窗页底部新增作者信息「酷安：TheStar635」与版本号显示；`manifest.json` / `package.json` 补充作者字段；新增 2 项弹窗页测试。
- **v1.0.0**：首个版本。

## 常见问题

- **数字没变化？** 确认打开的是 `live.douyin.com/房间号` 的直播间页面；刷新一次页面；点扩展图标看弹窗状态提示。
- **视频点赞 / 收藏数、主页获赞 / 粉丝数没变化？** 这些数字要等页面自己把接口数据拉回来之后才替换（通常页面打开后几秒内），在此之前保持原显示；另外确认对应开关是开启的。若页面刚加载完就切换了视频，稍等片刻或刷新一次即可。
- **为什么刚进直播间时还是「1.2万」？** 抖音的统计推送是按周期下发的，收到第一条推送后就会变成精确人数（通常几秒内）。在此之前不会臆测数字。
- **看到的是「12,345」而不是「1.2万」？** 这是默认的「精确数字」格式；想要缩写可在弹窗里切到「紧凑」。
- **主播关闭了在线人数显示？** 消息里 `is_hidden=true` 时会自动恢复抖音原始显示，不做替换。
- **下载没有反应 / 提示解析不到视频？** 先确认视频正在播放（播放页、搜索弹窗或推荐流里当前视频），播放几秒后再打开弹窗；如果按钮是灰的，说明页面接口还没返回该视频的 `video` / `music` 数据，刷新页面或等视频加载完再试。搜索页列表请先点击或悬停目标视频卡片。
- **下载的音频转码很久？** 只有非 MP3 音源才需要转码（弹窗会显示“需转码”），转码期间请不要关闭弹窗；普通 MP3 音源是后台直接下载的。
- **以后抖音改版导致失效？** 优先改 `src/content.js` 顶部的选择器常量（如直播间的 `PRIMARY_SELECTOR`、搜索卡片的 `CARD_LIKE_SEL`）；`src/inject.js` 的字段号在文件注释里都有标注。

## 兼容性

- Microsoft Edge 111+ / Chrome 111+（`manifest.json` 使用了 `world: "MAIN"` 的静态内容脚本声明）
- 匹配站点：`https://live.douyin.com/*`、`https://www.douyin.com/*`

## 作者

- 酷安：**TheStar635**
- GitHub：[@LuvJX0635](https://github.com/LuvJX0635)

扩展弹窗页底部也会显示作者信息与当前版本号。

## 免责声明

- 本项目仅用于个人观看时更清楚地了解直播间人气，仅供学习与交流使用，请勿用于任何违规用途。
- 本项目与抖音 / 字节跳动无任何关联；页面结构与协议可能随官方更新而变化，届时需自行调整。

## License

[MIT](./LICENSE)