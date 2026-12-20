# 抖音直播实时在线人数 · Douyin Live Online Count

> 一个 Edge / Chromium 浏览器扩展：在抖音网页版直播间里，把「在线观众」栏原本的 `1.2万` 式人数，替换成**实时、精确的在线人数**（如 `12,345`）。

[![test](https://github.com/LuvJX0635/douyin-live-online-count/actions/workflows/test.yml/badge.svg)](https://github.com/LuvJX0635/douyin-live-online-count/actions/workflows/test.yml) ![version](https://img.shields.io/badge/version-v1.0.1-fe2c55)

> 作者：**酷安：TheStar635** · GitHub：[@LuvJX0635](https://github.com/LuvJX0635)

> **新手先看 👉 [模块介绍与使用方法（MODULE.md）](./MODULE.md)**：包含模块信息、功能对照、安装 / 更新 / 卸载步骤、弹窗说明、状态提示含义与常见问题。<br>
> 本 README 侧重技术实现（工作原理、协议字段、目录结构、开发测试）。

## 特性

- **原位替换**：只用精确数字替换直播间右侧聊天面板顶部「在线观众 · 1.2万」里的数字节点（`data-e2e="live-room-audience"`），位置、字号、样式保持不变
- **数据精确**：数据来自抖音直播间 IM 实时推送的统计消息 `WebcastRoomStatsMessage` 中的 `display_value` 字段（精确在线人数），而不是从 `1.2万` 这种缩写文案反推
- **实时刷新**：每收到一条统计推送立即更新；被 React 重新渲染覆盖后会在同一帧内写回；SPA 切换房间时自动清空上一房间的数值
- **纯只读旁听**：仅通过 Proxy 旁听 WebSocket（以及 `/webcast/im/fetch/` 轮询的 XHR），不修改、不拦截、不延迟页面自身数据，也不上传任何信息
- **多种显示格式**：`12,345`（精确数字，默认）/ `1.2万`（紧凑）/ `12,345 人在线`（带单位），可在弹窗中切换
- **防错处理**：忽略乱序旧版本推送；当 `display_value` 与抖音官方文案明显矛盾时不采用；主播隐藏在线人数（`is_hidden`）时恢复原始显示；未收到推送前不臆测数字
- **支持「人看过」模式**：当抖音该位置显示为「xx人看过」时，自动替换为「12,345 人在线」

## 安装（Edge，约 30 秒）

1. 下载本仓库（`Code → Download ZIP`，或 `git clone`）并解压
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

- 鼠标悬停在数字上可以看到：实时在线人数、抖音原显示文案、数据更新时间
- 弹窗底部会显示当前标签页的状态（是否找到「在线观众」栏、是否已收到推送数据）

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
│   ├── inject.js              # MAIN world：旁听 WebSocket，解析 WebcastRoomStatsMessage
│   ├── content.js             # ISOLATED world：定位「在线观众」节点并实时替换
│   └── content.css            # 等宽数字，避免数字跳动
├── tests/
│   └── extension-test.js      # jsdom 自动化测试（合成 gzip PushFrame 推送帧）
├── .github/workflows/test.yml # GitHub Actions：每次 push 运行测试
├── package.json
└── LICENSE                    # MIT
```

## 开发与测试

测试脚本会合成与抖音线上协议一致的 gzip 压缩 `PushFrame → Response → WebcastRoomStatsMessage` 数据，在 jsdom 中加载 `src/inject.js` 与 `src/content.js`，覆盖 20 项断言：替换、千分位、React 覆盖写回、乱序版本忽略、`is_hidden` 还原、格式切换（exact / compact / unit）、`enabled` 开关、兜底匹配、`xx人看过` 模式、SPA 切房间清空、裸 `Response`、脏数据一致性校验、弹窗状态接口，以及弹窗页的作者信息与版本号显示。

```bash
npm install
npm test
```

需要 Node.js 20+。

## 更新日志

- **v1.0.1**：弹窗页底部新增作者信息「酷安：TheStar635」与版本号显示；`manifest.json` / `package.json` 补充作者字段；新增 2 项弹窗页测试。
- **v1.0.0**：首个版本。

## 常见问题

- **数字没变化？** 确认打开的是 `live.douyin.com/房间号` 的直播间页面；刷新一次页面；点扩展图标看弹窗状态提示。
- **为什么刚进直播间时还是「1.2万」？** 抖音的统计推送是按周期下发的，收到第一条推送后就会变成精确人数（通常几秒内）。在此之前不会臆测数字。
- **看到的是「12,345」而不是「1.2万」？** 这是默认的「精确数字」格式；想要缩写可在弹窗里切到「紧凑」。
- **主播关闭了在线人数显示？** 消息里 `is_hidden=true` 时会自动恢复抖音原始显示，不做替换。
- **以后抖音改版导致失效？** 优先改 `src/content.js` 顶部的 `PRIMARY_SELECTOR`；`src/inject.js` 的字段号在文件注释里都有标注。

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