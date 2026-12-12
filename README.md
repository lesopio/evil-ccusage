<div align="center">

# Evil CCUsage

**零依赖的本地 AI CLI 用量监控面板**
**A zero-dependency local dashboard for AI CLI token & cost usage**

[![Node](https://img.shields.io/badge/node-%E2%89%A522.5-0b6bcb?style=flat-square)](https://nodejs.org)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2f9e6e?style=flat-square)](#)
[![License](https://img.shields.io/badge/license-MIT-f08c4a?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-6b7280?style=flat-square)](#)

[简体中文](#简体中文) · [English](#english)

</div>

---

## 简体中文

> 截图均来自内置演示模式（`?demo=1`），数据为**合成的虚构数据**，不含任何真实用量、路径或项目名。

![概览](docs/screenshots/overview.png)

### 这是什么

一个跑在本机的单页面板，把 `ccusage` CLI 的统计和各个 AI 编程 Agent 自己的本地数据库汇总到一处，回答三个问题：**花了多少钱、Token 去哪了、哪个模型/项目用得最多。**

- 服务端只使用 Node.js 内置模块，**不需要 `npm install`**
- 前端单文件，Chart.js、图标、字体全部本地内置，**完全离线可用**
- 只读访问本地数据，无遥测、不上传任何内容

### 功能

| | |
|---|---|
| **多来源汇总** | `ccusage` CLI + ZCode / Alma / Antigravity 本地数据库 + 可选的代理用量库 + Codex 历史恢复 |
| **6 个标签页** | 概览、趋势、月报、模型、会话、区块 |
| **11 张图表** | 按模型多折线趋势、每日花费、Agent 占比环图、Token 构成、模型散点、模型环图、月度双轴、活跃热力图、Token 活动热力图、区块时间线 |
| **月报** | 任意月份切换、环比、输入/输出/缓存明细、Top 模型 |
| **会话浏览** | 按项目分组、搜索、排序、置顶、查看完整对话 |
| **价格体系** | 按模型覆盖单价 + 按日期分段的价格历史（涨价/降价后，历史月份仍按当时价格计算） |
| **演示模式** | `?demo=1` 加载合成数据，无需安装任何工具即可预览 |

### 截图

**趋势**：按模型拆分的 Token 趋势、花费、Agent 占比、Top 10 模型

![趋势](docs/screenshots/trends.png)

<table>
<tr>
<td width="50%"><b>模型</b>：全部模型的使用时间 × Token 散点、Token 占比<br><br><img src="docs/screenshots/models.png" alt="模型"></td>
<td width="50%"><b>月报</b>：月份切换、环比、逐月明细<br><br><img src="docs/screenshots/monthly.png" alt="月报"></td>
</tr>
</table>

### 快速开始

**要求**：Node.js ≥ 22.5（用到内置的 `node:sqlite`），以及全局安装的 [`ccusage`](https://github.com/ryoppippi/ccusage)。

```bash
# 1. 安装 ccusage（面板会调用它读取 Claude Code / Codex / OpenCode 等的用量）
npm install -g ccusage

# 2. （推荐）让 ccusage 保持离线，不再联网取价格表
#    编辑 ~/.claude/ccusage.json，写入：{"defaults":{"offline":true}}

# 3. 启动
git clone https://github.com/lesopio/evil-ccusage.git
cd evil-ccusage
npm start            # 或者直接：node server.js
```

Windows 上也可以直接双击 `start.bat`。启动后打开 <http://localhost:7842>。

只装了其中一部分工具？没关系，没装的数据源会被自动跳过。

**只想看看效果？** 启动后访问 <http://localhost:7842/?demo=1> 即可，不需要安装 ccusage。

### 配置

所有配置都是可选的环境变量：

| 变量 | 作用 | 默认值 |
|---|---|---|
| `PORT` | 面板端口 | `7842` |
| `ZCODE_DB_PATH` | ZCode CLI 的 SQLite 库 | `~/.zcode/cli/db/db.sqlite` |
| `ALMA_DB_PATH` | Alma 的会话数据库 | 平台应用数据目录下的 `alma/chat_threads.db` |
| `ECPROXY_DB_PATH` | 代理用量库（`usage_events` 表） | **未设置 = 跳过** |
| `ANTIGRAVITY_DIR` | Antigravity 会话目录 | `~/.gemini/antigravity/conversations` |
| `CODEX_DIR` | Codex 会话 jsonl 目录 | `~/.codex/sessions` |
| `CODEX_STATE_DB` | Codex 桌面端状态库 | `~/.codex/state_5.sqlite` |

**价格**读取 ccusage 自己的配置，本工具不单独维护一份：

```jsonc
// ~/.claude/ccusage.json
{
  "defaults": {
    "offline": true,
    "pricingOverrides": {
      "your-model": {
        "inputCostPerToken": 0.000001,
        "outputCostPerToken": 0.000005,
        "cacheReadInputTokenCost": 0.0000001,
        "cacheCreationInputTokenCost": 0.00000125
      }
    }
  }
}
```

**价格历史**（可选）——某模型调价后，让历史月份仍按当时价格计算：

```jsonc
// ~/.claude/ccusage-price-history.json
{
  "your-model": [
    { "until": "2026-09-25", "inputCostPerToken": 0.000005, "outputCostPerToken": 0.00003 },
    { "from":  "2026-09-26", "inputCostPerToken": 0.000004, "outputCostPerToken": 0.00002 }
  ]
}
```

**Codex 历史恢复**（可选）：如果 Codex 的会话 jsonl 已被清理，可依据桌面端状态库里的累计快照估算历史用量。需要你先在自己的机器上标定一次，设置 `CODEX_ANCHOR_ADDITIVE`、`CODEX_ANCHOR_TIME`、`CODEX_HIST_UNIT_COST` 三个变量；不设置则不启用。详见 `server.js` 顶部注释。

### 架构

```mermaid
flowchart LR
    subgraph local["本机 / Local machine"]
        A["ccusage CLI<br/>daily · weekly · monthly · session · blocks"]
        B["ZCode SQLite"]
        C["Alma SQLite"]
        D["Antigravity SQLite"]
        E["Proxy usage SQLite<br/>(optional)"]
        F["Codex state DB<br/>(optional)"]
        S["server.js<br/>Node built-ins only · 127.0.0.1"]
        U["index.html<br/>Chart.js · Lucide · Funnel"]
        P["~/.claude/ccusage.json<br/>prices"]
    end
    A --> S
    B --> S
    C --> S
    D --> S
    E --> S
    F --> S
    P --> S
    S -->|"GET /api/data /api/sessions"| U
```

Token 口径统一为 `ccusage` 的**可加口径**：`总量 = 输入 + 输出 + 缓存读 + 缓存写`。部分 Agent 的数据库把缓存算进"输入"，服务端会自动扣减。

### 隐私与安全

- 服务只监听 `127.0.0.1`，不对外网开放；API **没有鉴权**，请不要改成 `0.0.0.0` 或映射到公网
- 接口会返回会话标题、项目路径和对话正文，这些内容只在你自己的机器上
- 所有数据库以只读方式打开；唯一的对外命令是调用 `ccusage`
- 无遥测、无统计、不发起任何网络请求

### 排错

| 现象 | 处理 |
|---|---|
| `Port 7842 already in use` | 换端口：`PORT=8080 node server.js` |
| 启动时报 `node:sqlite` 相关错误 | Node 版本过低，请升级到 22.5 以上 |
| 页面空白 / 一直没有数据 | 确认 `ccusage daily --json` 能正常输出；未安装时服务端会跳过该来源 |
| 某模型成本显示为 0 | 没有该模型的价格，在 `pricingOverrides` 里补一条 |

### 开发

```bash
npm run demo        # 重新生成演示数据（固定随机种子，结果可复现）
```

```
server.js                 服务端（零依赖）
public/index.html         前端单文件
public/vendor/            Chart.js 4.4.3 · Lucide 0.469.0 · Funnel 字体
public/demo/              演示模式用的合成数据
scripts/gen-demo.mjs      演示数据生成器
docs/screenshots/         README 截图
licenses/                 第三方许可证全文
```

### 许可

[MIT](LICENSE) © 2026 lesopio

第三方组件：Chart.js (MIT)、Lucide (ISC)、Funnel Sans / Funnel Display (OFL-1.1)。全文见 [`licenses/`](licenses/)。`ccusage` 为外部依赖，按其自身的 MIT 许可发布。

---

## English

> All screenshots come from the built-in demo mode (`?demo=1`) and show **synthetic data** — no real usage, paths or project names.

![Overview](docs/screenshots/overview.png)

### What it is

A single-page dashboard that runs on your own machine and merges the numbers reported by the `ccusage` CLI with the local databases of several AI coding agents, so you can answer three questions: **how much did it cost, where did the tokens go, and which model or project used the most.**

- The server uses Node.js built-in modules only — **no `npm install` needed**
- A single-file frontend with Chart.js, icons and fonts vendored locally — **works fully offline**
- Read-only access to local data. No telemetry, nothing leaves your machine

### Features

| | |
|---|---|
| **Many sources, one view** | `ccusage` CLI + ZCode / Alma / Antigravity local databases + an optional proxy usage DB + Codex history recovery |
| **6 tabs** | Overview, Trends, Monthly, Models, Sessions, Blocks |
| **11 charts** | per-model token trend, daily cost, agent share donut, token composition, model scatter, model donut, monthly dual-axis, activity heatmap, token activity heatmap, block timeline |
| **Monthly report** | switch between months, month-over-month deltas, input/output/cache breakdown, top models |
| **Session browser** | grouped by project, search, sort, pin, full conversation view |
| **Pricing** | per-model price overrides plus date-ranged price history, so past months keep their old prices after a model gets cheaper (or more expensive) |
| **Demo mode** | `?demo=1` loads a synthetic dataset, no tooling required |

### Screenshots

**Trends**: per-model token trend, spend, agent share, top 10 models

![Trends](docs/screenshots/trends.png)

<table>
<tr>
<td width="50%"><b>Models</b>: first-use date × tokens scatter for every model, token share<br><br><img src="docs/screenshots/models.png" alt="Models"></td>
<td width="50%"><b>Monthly</b>: month switcher, deltas, per-month table<br><br><img src="docs/screenshots/monthly.png" alt="Monthly"></td>
</tr>
</table>

### Quick start

**Requirements**: Node.js ≥ 22.5 (the server uses the built-in `node:sqlite`) and a global [`ccusage`](https://github.com/ryoppippi/ccusage).

```bash
# 1. Install ccusage (the dashboard shells out to it for Claude Code / Codex / OpenCode usage)
npm install -g ccusage

# 2. (Recommended) keep ccusage offline so it never fetches a price table
#    edit ~/.claude/ccusage.json: {"defaults":{"offline":true}}

# 3. Run
git clone https://github.com/lesopio/evil-ccusage.git
cd evil-ccusage
npm start            # or simply: node server.js
```

On Windows you can double-click `start.bat` instead. Open <http://localhost:7842>.

Only use some of these tools? Fine — sources that are not installed are skipped automatically.

**Just want to look around?** Start the server and open <http://localhost:7842/?demo=1>; ccusage is not needed.

### Configuration

Everything is an optional environment variable:

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | dashboard port | `7842` |
| `ZCODE_DB_PATH` | ZCode CLI SQLite database | `~/.zcode/cli/db/db.sqlite` |
| `ALMA_DB_PATH` | Alma thread database | `alma/chat_threads.db` under the platform app-data directory |
| `ECPROXY_DB_PATH` | proxy usage DB (`usage_events` table) | **unset = skipped** |
| `ANTIGRAVITY_DIR` | Antigravity conversations directory | `~/.gemini/antigravity/conversations` |
| `CODEX_DIR` | Codex session jsonl directory | `~/.codex/sessions` |
| `CODEX_STATE_DB` | Codex desktop state database | `~/.codex/state_5.sqlite` |

**Prices** are read from ccusage's own config — this tool does not keep a second copy:

```jsonc
// ~/.claude/ccusage.json
{
  "defaults": {
    "offline": true,
    "pricingOverrides": {
      "your-model": {
        "inputCostPerToken": 0.000001,
        "outputCostPerToken": 0.000005,
        "cacheReadInputTokenCost": 0.0000001,
        "cacheCreationInputTokenCost": 0.00000125
      }
    }
  }
}
```

**Price history** (optional) — keep old prices for old months after a model changes price:

```jsonc
// ~/.claude/ccusage-price-history.json
{
  "your-model": [
    { "until": "2026-09-25", "inputCostPerToken": 0.000005, "outputCostPerToken": 0.00003 },
    { "from":  "2026-09-26", "inputCostPerToken": 0.000004, "outputCostPerToken": 0.00002 }
  ]
}
```

**Codex history recovery** (optional): if Codex session files were cleaned up, past usage can be estimated from the cumulative snapshots kept in the desktop state database. You must calibrate it once on your own machine by setting `CODEX_ANCHOR_ADDITIVE`, `CODEX_ANCHOR_TIME` and `CODEX_HIST_UNIT_COST`; leave them unset to disable. See the comment at the top of `server.js`.

### Architecture

```mermaid
flowchart LR
    subgraph local["Local machine"]
        A["ccusage CLI<br/>daily · weekly · monthly · session · blocks"]
        B["ZCode SQLite"]
        C["Alma SQLite"]
        D["Antigravity SQLite"]
        E["Proxy usage SQLite<br/>(optional)"]
        F["Codex state DB<br/>(optional)"]
        S["server.js<br/>Node built-ins only · 127.0.0.1"]
        U["index.html<br/>Chart.js · Lucide · Funnel"]
        P["~/.claude/ccusage.json<br/>prices"]
    end
    A --> S
    B --> S
    C --> S
    D --> S
    E --> S
    F --> S
    P --> S
    S -->|"GET /api/data /api/sessions"| U
```

Token totals follow the **additive convention used by ccusage**: `total = input + output + cache read + cache write`. Some agent databases count cached tokens as part of "input"; the server subtracts them automatically.

### Privacy & security

- The server binds to `127.0.0.1` only. The API has **no authentication** — do not bind it to `0.0.0.0` or expose it to a network
- Endpoints return session titles, project paths and conversation bodies. That content stays on your machine
- Every database is opened read-only. The only external command is `ccusage`
- No telemetry, no analytics, no outbound requests

### Troubleshooting

| Symptom | Fix |
|---|---|
| `Port 7842 already in use` | use another port: `PORT=8080 node server.js` |
| `node:sqlite` error on startup | Node is too old — upgrade to 22.5 or later |
| Blank page / no data | make sure `ccusage daily --json` works; the source is skipped when ccusage is missing |
| A model shows a cost of 0 | no price for that model — add it to `pricingOverrides` |

### Development

```bash
npm run demo        # regenerate the synthetic demo data (fixed seed, reproducible)
```

```
server.js                 server (zero dependencies)
public/index.html         single-file frontend
public/vendor/            Chart.js 4.4.3 · Lucide 0.469.0 · Funnel fonts
public/demo/              synthetic data for demo mode
scripts/gen-demo.mjs      demo data generator
docs/screenshots/         README screenshots
licenses/                 third-party license texts
```

### License

[MIT](LICENSE) © 2026 lesopio

Third-party components: Chart.js (MIT), Lucide (ISC), Funnel Sans / Funnel Display (OFL-1.1). Full texts in [`licenses/`](licenses/). `ccusage` is an external dependency distributed under its own MIT license.
