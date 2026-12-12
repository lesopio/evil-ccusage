/*
 * evil-ccusage — local dashboard server
 * ------------------------------------------------------------
 * Zero-dependency Node.js server (uses only built-in modules).
 *
 *  - Runs `ccusage <cmd> --offline --json` for daily/weekly/monthly/session/blocks
 *  - Merges usage from local agent databases (ZCode, Alma, Antigravity, …)
 *  - Caches the aggregated result and refreshes every 60 seconds
 *  - Serves the dashboard (public/index.html) at /  and JSON at /api/data
 *  - Binds to 127.0.0.1 only — the API has no authentication by design
 *
 *  Configuration (environment variables, all optional):
 *    PORT                dashboard port                     (default 7842)
 *    ZCODE_DB_PATH       ZCode CLI sqlite database
 *    ALMA_DB_PATH        Alma chat threads database
 *    ECPROXY_DB_PATH     proxy usage-records database      (unset = skipped)
 *    ANTIGRAVITY_DIR     Antigravity conversations directory
 *    CODEX_DIR           Codex session jsonl directory
 *    CODEX_STATE_DB      Codex desktop state database
 *    CODEX_ANCHOR_ADDITIVE / CODEX_ANCHOR_TIME / CODEX_HIST_UNIT_COST
 *                        calibration for recovering deleted Codex history
 *                        (unset = history recovery disabled)
 *
 *  Launch via `node server.js`, or start.bat on Windows.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const os = require('os');

const PORT = Number(process.env.PORT) || 7842;
const REFRESH_MS = 60_000;            // refresh every minute
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------------------
// ccusage execution helpers
// ---------------------------------------------------------------------------

function runCcusage(args) {
  return new Promise((resolve) => {
    // ccusage is an npm-installed .cmd shim. On Windows, Node (>=18.20) refuses
    // to spawn .cmd/.bat directly, and shell:true triggers a deprecation warning.
    // Resolve by invoking cmd.exe ourselves (it is an .exe, no shell needed).
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : 'ccusage';
    const finalArgs = isWin ? ['/c', 'ccusage', ...args] : args;
    execFile(cmd, finalArgs, {
      maxBuffer: 100 * 1024 * 1024,
      timeout: 120000,
      windowsHide: true,
    }, (err, stdout) => {
        if (err) {
          // ccusage prints JSON to stdout even on some warnings; try to parse anyway
          const parsed = tryParse(stdout);
          if (parsed) return resolve(parsed);
          resolve(null);
          return;
        }
        resolve(tryParse(stdout));
      }
    );
  });
}

function tryParse(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

function firstKey(obj, keys) {
  if (!obj) return [];
  for (const k of keys) { if (Array.isArray(obj[k])) return obj[k]; }
  return [];
}

function sum(arr, f) { return arr.reduce((a, x) => a + (Number(f(x)) || 0), 0); }

function fmtMoney(n) { return (Math.round((Number(n) || 0) * 100) / 100); }

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function aggregateByAgent(sessionRows) {
  const map = new Map();
  for (const r of sessionRows || []) {
    const name = r.agent || 'unknown';
    const cur = map.get(name) || {
      agent: name,
      totalCost: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      sessions: 0,
      models: new Set(),
    };
    cur.totalCost += Number(r.totalCost) || 0;
    cur.totalTokens += Number(r.totalTokens) || 0;
    cur.inputTokens += Number(r.inputTokens) || 0;
    cur.outputTokens += Number(r.outputTokens) || 0;
    cur.cacheReadTokens += Number(r.cacheReadTokens) || 0;
    cur.cacheCreationTokens += Number(r.cacheCreationTokens) || 0;
    cur.sessions += 1;
    (r.modelsUsed || []).forEach((m) => cur.models.add(m));
    map.set(name, cur);
  }
  return [...map.values()]
    .map((a) => ({ ...a, models: [...a.models] }))
    .sort((a, b) => b.totalCost - a.totalCost);
}

function aggregateByModel(rows) {
  // pass 1: 按原始模型名聚合(保留各 agent 各自定价后的成本)
  const orig = new Map();
  for (const r of rows || []) {
    for (const m of r.modelBreakdowns || []) {
      const name = m.modelName || 'unknown';
      // 历史恢复行无输入/输出/缓存明细, 用 totalTokens 承载总量
      const tok = (m.totalTokens != null)
        ? (Number(m.totalTokens) || 0)
        : (Number(m.inputTokens) || 0) + (Number(m.outputTokens) || 0)
          + (Number(m.cacheReadTokens) || 0) + (Number(m.cacheCreationTokens) || 0);
      const cur = orig.get(name) || { model: name, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
      cur.cost += Number(m.cost) || 0;
      cur.tokens += tok;
      cur.inputTokens += Number(m.inputTokens) || 0;
      cur.outputTokens += Number(m.outputTokens) || 0;
      cur.cacheReadTokens += Number(m.cacheReadTokens) || 0;
      orig.set(name, cur);
    }
  }
  // pass 2: 大小写/-free 变体按规范小写键合并(同一模型不同 agent 报法), 成本取各自实际价之和
  const map = new Map();
  for (const e of orig.values()) {
    const key = normModelName(e.model).toLowerCase();
    const cur = map.get(key);
    if (!cur) { map.set(key, { ...e, _best: e.tokens }); continue; }
    cur.cost += e.cost; cur.tokens += e.tokens;
    cur.inputTokens += e.inputTokens; cur.outputTokens += e.outputTokens; cur.cacheReadTokens += e.cacheReadTokens;
    if (e.tokens > cur._best) { cur._best = e.tokens; cur.model = e.model; } // 显示名取 token 最多的原始写法
  }
  return [...map.values()].map(({ _best, ...rest }) => rest).sort((a, b) => b.cost - a.cost);
}

function todayStr() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 10);
}

function thisMonthStr() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 7);
}

function buildSummary(daily, monthly, agents, sessionRows, blocks) {
  const today = todayStr();
  const month = thisMonthStr();
  const todayRow = (daily || []).find((d) => d.period === today) || null;
  const monthRow = (monthly || []).find((m) => m.period === month) || null;

  const totalCost = sum(agents, (a) => a.totalCost);
  const totalTokens = sum(agents, (a) => a.totalTokens);

  const activeBlocks = (blocks || []).filter((b) => b.isActive && !b.isGap);
  const recentBlocks = (blocks || [])
    .filter((b) => !b.isGap)
    .sort((a, b) => new Date(b.startTime) - new Date(a.startTime))
    .slice(0, 8);

  return {
    today,
    month,
    totalCost: fmtMoney(totalCost),
    totalTokens,
    todayCost: fmtMoney(todayRow ? todayRow.totalCost : 0),
    todayTokens: todayRow ? todayRow.totalTokens : 0,
    monthCost: fmtMoney(monthRow ? monthRow.totalCost : 0),
    monthTokens: monthRow ? monthRow.totalTokens : 0,
    sessionCount: (sessionRows || []).length,
    activeBlockCount: activeBlocks.length,
    agentCount: agents.length,
    activeBlocks,
    recentBlocks,
  };
}

// ---------------------------------------------------------------------------
// ZCode usage scanner (authoritative source: ~/.zcode/cli/db/db.sqlite,
// table model_usage — one row per model request with full token counts)
// ---------------------------------------------------------------------------
const ZCODE_DB_PATH = process.env.ZCODE_DB_PATH || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
const ZCODE_SCAN_TTL_MS = 120_000; // full-table aggregate — cache the scan
let zcodeCache = { ts: 0, data: null };

function loadPricingOverrides() {
  try {
    const cfgPath = path.join(os.homedir(), '.claude', 'ccusage.json');
    if (!fs.existsSync(cfgPath)) return {};
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return (cfg && cfg.defaults && cfg.defaults.pricingOverrides) || {};
  } catch (e) { return {}; }
}

// 价格史: ~/.claude/ccusage-price-history.json
// { "模型名": [ {"until":"2026-09-25", ...价}, {"from":"2026-09-26", ...价} ] }
// 命中区间用区间价, 否则退回 flat pricingOverrides(当前价), 都没有则 null(保留原 cost)。
let priceHistoryCache = null;
function loadPriceHistory() {
  if (priceHistoryCache) return priceHistoryCache;
  try {
    const p = path.join(os.homedir(), '.claude', 'ccusage-price-history.json');
    if (!fs.existsSync(p)) return (priceHistoryCache = {});
    priceHistoryCache = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch (e) { priceHistoryCache = {}; }
  return priceHistoryCache;
}

function priceFor(model, dateStr) {
  const hist = loadPriceHistory()[model];
  if (dateStr && Array.isArray(hist)) {
    for (const seg of hist) {
      const from = seg.from || '0000-00-00';
      const until = seg.until || '9999-99-99';
      if (dateStr >= from && dateStr <= until) return seg;
    }
  }
  const ov = loadPricingOverrides()[model];
  return ov || null;
}

function modelCostAt(model, usage, price) {
  if (!price) return null; // 无价格信息 → 调用方保留原 cost
  const inT = Number(usage.inputTokens) || 0;
  const outT = Number(usage.outputTokens) || 0;
  const crT = Number(usage.cacheReadTokens) || 0;
  const cwT = Number(usage.cacheWriteTokens) || 0;
  let cost = 0;
  if (price.inputCostPerToken) cost += inT * price.inputCostPerToken;
  if (price.outputCostPerToken) cost += outT * price.outputCostPerToken;
  if (price.cacheReadInputTokenCost) cost += crT * price.cacheReadInputTokenCost;
  if (cwT) {
    const cwPrice = price.cacheCreationInputTokenCost != null ? price.cacheCreationInputTokenCost
      : (price.inputCostPerToken != null ? price.inputCostPerToken * 1.25 : 0);
    cost += cwT * cwPrice;
  }
  return cost;
}

function zcodeModelCost(model, usage, overrides) {
  return modelCostAt(model, usage, overrides[model] || null);
}

function localDateStr(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const off = d.getTimezoneOffset();
  return new Date(d.getTime() - off * 60000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Agent DB scanners (ZCode / Alma) - generic over model_usage-style tables
// ---------------------------------------------------------------------------
// Alma stores its threads under the platform's app-data directory.
const ALMA_DB_PATH = process.env.ALMA_DB_PATH || path.join(
  os.homedir(), ...(
    process.platform === 'win32' ? ['AppData', 'Roaming', 'alma', 'chat_threads.db'] :
    process.platform === 'darwin' ? ['Library', 'Application Support', 'alma', 'chat_threads.db'] :
    ['.local', 'share', 'alma', 'chat_threads.db']
  ));

function almaModelName(raw) {
  // "provider:model" / "plugin:x:y:model" -> last segment, then drop -free
  if (!raw) return 'unknown';
  const parts = String(raw).split(':');
  return normModelName(parts[parts.length - 1]) || 'unknown';
}

function toIsoOrNull(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') { const d = new Date(v); return isNaN(d) ? null : d.toISOString(); }
  const s = String(v);
  if (/^\d+$/.test(s)) { const d = new Date(Number(s)); return isNaN(d) ? null : d.toISOString(); }
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString();
}
function toMsOrNull(v) {
  const iso = toIsoOrNull(v);
  return iso ? new Date(iso).getTime() : null;
}

function scanAgentDb(dbPath, table, opts) {
  const dayMap = new Map();
  const sessMap = new Map();
  let rows = [];
  const empty = { daily: [], sessions: [], scannedAt: null, rows: 0 };
  // Source not configured / tool not installed → skip quietly.
  if (!dbPath || !fs.existsSync(dbPath)) return empty;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    rows = db.prepare('SELECT ' + opts.cols + ' FROM ' + table + (opts.where ? ' WHERE ' + opts.where : '')).all();
    db.close();
  } catch (e) {
    log(opts.logName + ' db error: ' + (e && e.message ? e.message : e));
    return empty;
  }
  for (const r of rows) {
    const model = opts.modelName(r) || 'unknown';
    const rawIn = Number(r[opts.f.in]) || 0, outT = Number(r[opts.f.out]) || 0;
    const crT = Number(r[opts.f.cr]) || 0, cwT = Number(r[opts.f.cw]) || 0;
    const totT = Number(r[opts.f.total]) || (rawIn + outT);
    const inT = Math.max(0, rawIn - crT - cwT); // input includes cache -> additive ccusage convention
    const startedAt = toIsoOrNull(r[opts.f.started]);
    const completedAt = toIsoOrNull(r[opts.f.completed]);
    const period = opts.dateOf(r);
    const usage = { inputTokens: inT, outputTokens: outT, cacheReadTokens: crT, cacheWriteTokens: cwT };
    const cost = modelCostAt(model, usage, priceFor(model, period)) ?? 0;

    const sessKey = r[opts.f.session];
    let s = sessMap.get(sessKey);
    if (!s) {
      s = {
        id: sessKey, agent: opts.agent, originator: opts.agent, source: opts.agent,
        models: new Set(), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, firstAt: null, lastAt: null, times: [],
      };
      sessMap.set(sessKey, s);
    }
    s.models.add(model);
    s.inputTokens += inT; s.outputTokens += outT; s.cacheReadTokens += crT;
    s.cacheCreationTokens += cwT; s.totalTokens += totT; s.totalCost += cost;
    const startedMs = toMsOrNull(r[opts.f.started]);
    if (startedMs != null) s.times.push(startedMs);
    if (startedAt && (!s.firstAt || startedAt < s.firstAt)) s.firstAt = startedAt;
    if (completedAt && (!s.lastAt || completedAt > s.lastAt)) s.lastAt = completedAt;

    if (!period) continue;
    let d = dayMap.get(period);
    if (!d) {
      d = {
        period, agent: opts.agent, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, sessionIds: new Set(),
        modelMap: new Map(), metadata: { agents: [opts.agent] },
      };
      dayMap.set(period, d);
    }
    d.sessionIds.add(sessKey);
    d.inputTokens += inT; d.outputTokens += outT; d.cacheReadTokens += crT;
    d.cacheCreationTokens += cwT; d.totalTokens += totT; d.totalCost += cost;
    let m = d.modelMap.get(model);
    if (!m) {
      m = { modelName: model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cost: 0 };
      d.modelMap.set(model, m);
    }
    m.inputTokens += inT; m.outputTokens += outT; m.cacheReadTokens += crT;
    m.cacheCreationTokens += cwT; m.cost += cost;
  }
  const daily = [...dayMap.values()]
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((d) => ({
      period: d.period, agent: opts.agent,
      inputTokens: d.inputTokens, outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens, cacheCreationTokens: d.cacheCreationTokens,
      totalTokens: d.totalTokens, totalCost: d.totalCost,
      sessionCount: d.sessionIds.size,
      modelBreakdowns: [...d.modelMap.values()],
      metadata: { agents: [opts.agent] },
    }));
  const sessions = [...sessMap.values()]
    .filter((s) => s.totalTokens > 0)
    .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))
    .map((s) => {
      let longestActiveMs = 0;
      if (s.times.length) {
        const ts = s.times.slice().sort((a, b) => a - b);
        let segStart = ts[0], prev = ts[0];
        for (let i = 1; i < ts.length; i++) {
          if (ts[i] - prev > 2 * 3600 * 1000) {
            longestActiveMs = Math.max(longestActiveMs, prev - segStart);
            segStart = ts[i];
          }
          prev = ts[i];
        }
        longestActiveMs = Math.max(longestActiveMs, prev - segStart);
      }
      return {
        id: s.id, agent: opts.agent, originator: opts.agent, source: opts.agent,
        period: s.lastAt ? localDateStr(s.lastAt) : null,
        modelsUsed: [...s.models],
        inputTokens: s.inputTokens, outputTokens: s.outputTokens,
        cacheReadTokens: s.cacheReadTokens, cacheCreationTokens: s.cacheCreationTokens,
        totalTokens: s.totalTokens, totalCost: s.totalCost,
        metadata: { agents: [opts.agent], lastActivity: s.lastAt, startTime: s.firstAt, longestActiveMs },
      };
    });
  return { daily, sessions, scannedAt: new Date().toISOString(), rows: rows.length };
}

function scanZcodeUsage() {
  const now = Date.now();
  if (zcodeCache.data && now - zcodeCache.ts < ZCODE_SCAN_TTL_MS) return zcodeCache.data;
  const data = scanAgentDb(ZCODE_DB_PATH, 'model_usage', {
    logName: 'zcode',
    agent: 'zcode',
    cols: 'session_id, model_id, started_at, completed_at, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens',
    f: { session: 'session_id', started: 'started_at', completed: 'completed_at', in: 'input_tokens', out: 'output_tokens', cr: 'cache_read_input_tokens', cw: 'cache_creation_input_tokens', total: 'computed_total_tokens' },
    modelName: (r) => normModelName(r.model_id),
    dateOf: (r) => (r.completed_at ? localDateStr(new Date(Number(r.completed_at)).toISOString()) : (r.started_at ? localDateStr(new Date(Number(r.started_at)).toISOString()) : null)),
  });
  if (data.rows || !zcodeCache.data) zcodeCache = { ts: now, data };
  return zcodeCache.data || data;
}

let almaCache = { ts: 0, data: null };
function scanAlmaUsage() {
  const now = Date.now();
  if (almaCache.data && now - almaCache.ts < ZCODE_SCAN_TTL_MS) return almaCache.data;
  const data = scanAgentDb(ALMA_DB_PATH, 'usage_records', {
    logName: 'alma',
    agent: 'alma',
    cols: 'thread_id, model, timestamp, date, input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, total_tokens',
    f: { session: 'thread_id', started: 'timestamp', completed: 'timestamp', in: 'input_tokens', out: 'output_tokens', cr: 'cached_input_tokens', cw: 'cache_write_input_tokens', total: 'total_tokens' },
    modelName: (r) => almaModelName(r.model),
    dateOf: (r) => r.date || (r.timestamp ? localDateStr(r.timestamp) : null),
  });
  almaCache = { ts: now, data };
  return data;
}

// ---------------------------------------------------------------------------
// Codex history recovery (optional, disabled unless calibrated).
//
// When Codex rollout jsonl files are deleted, the desktop app's state DB
// (`threads` table) still keeps a per-session cumulative `tokens_used`
// snapshot plus timestamps. Those snapshots are NOT additive, so they are
// converted with a calibration factor that you must measure on your own
// machine once:
//
//   CODEX_ANCHOR_ADDITIVE  additive token total reported by `ccusage daily`
//                          for all sessions that existed at the anchor time
//   CODEX_ANCHOR_TIME      ISO timestamp of that measurement
//   CODEX_HIST_UNIT_COST   blended $/M tokens for the recovered rows
//
// factor = CODEX_ANCHOR_ADDITIVE / (snapshot sum of the same session set).
// Leave the anchor unset to skip history recovery entirely.
// ---------------------------------------------------------------------------
const CODEX_STATE_DB = process.env.CODEX_STATE_DB || path.join(os.homedir(), '.codex', 'state_5.sqlite');
const CODEX_ANCHOR_ADDITIVE = Number(process.env.CODEX_ANCHOR_ADDITIVE) || 0;
const CODEX_ANCHOR_TIME = process.env.CODEX_ANCHOR_TIME || '';
const CODEX_HIST_UNIT_COST = Number(process.env.CODEX_HIST_UNIT_COST) || 0;
let codexHistCache = { ts: 0, data: null };
function scanCodexHistory() {
  const now = Date.now();
  if (codexHistCache.data && now - codexHistCache.ts < ZCODE_SCAN_TTL_MS) return codexHistCache.data;
  if (!CODEX_ANCHOR_ADDITIVE || !CODEX_ANCHOR_TIME || !CODEX_STATE_DB) {
    return { daily: [], sessions: [], scannedAt: null, rows: 0 };
  }
  let rows = [];
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(CODEX_STATE_DB, { readOnly: true });
    rows = db.prepare('SELECT rollout_path, tokens_used, created_at_ms, updated_at_ms FROM threads').all();
    db.close();
  } catch (e) {
    log('codex history db error: ' + (e && e.message ? e.message : e));
    return { daily: [], sessions: [], scannedAt: null, rows: 0 };
  }
  const anchorMs = new Date(CODEX_ANCHOR_TIME).getTime();
  if (!anchorMs) return { daily: [], sessions: [], scannedAt: null, rows: 0 };
  const gone = [];
  let snapSumAtAnchor = 0;
  for (const r of rows) {
    const goneFile = !r.rollout_path || !fs.existsSync(r.rollout_path);
    const at = Number(r.updated_at_ms) || Number(r.created_at_ms) || 0;
    // 锚点集合 = 锚点时刻已存在的全部会话(消失+存活), 与锚点可加总量口径对齐
    if (at && at <= anchorMs) snapSumAtAnchor += Number(r.tokens_used) || 0;
    if (goneFile && (Number(r.tokens_used) || 0) > 0) gone.push(r);
  }
  // Sessions whose rollout survived (still counted by ccusage) must be excluded
  // from the anchor set; snapshotSumAtAnchor already excludes them above.
  const k = snapSumAtAnchor > 0 ? CODEX_ANCHOR_ADDITIVE / snapSumAtAnchor : 0;
  const dayMap = new Map();
  const sessMap = new Map();
  for (const r of gone) {
    const atMs = Number(r.updated_at_ms) || Number(r.created_at_ms) || 0;
    if (!atMs) continue;
    const iso = new Date(atMs).toISOString();
    const period = localDateStr(iso);
    if (!period) continue;
    const recovered = Math.round((Number(r.tokens_used) || 0) * k);
    const recoveredCost = Math.round(recovered / 1e6 * CODEX_HIST_UNIT_COST * 100) / 100;
    const sessKey = 'hist-' + (r.rollout_path || atMs);
    let s = sessMap.get(sessKey);
    if (!s) {
      s = {
        id: sessKey, agent: 'codex', originator: 'codex', source: 'codex-history', historical: true,
        models: new Set(['(archived)']), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, firstAt: null, lastAt: null, times: [],
      };
      sessMap.set(sessKey, s);
    }
    s.totalTokens += recovered; s.totalCost += recoveredCost;
    if (!s.firstAt || iso < s.firstAt) s.firstAt = iso;
    if (!s.lastAt || iso > s.lastAt) s.lastAt = iso;
    s.times.push(atMs);
    let d = dayMap.get(period);
    if (!d) {
      d = {
        period, agent: 'codex', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, sessionIds: new Set(),
        modelMap: new Map(), metadata: { agents: ['codex'], historical: true },
      };
      dayMap.set(period, d);
    }
    d.sessionIds.add(sessKey);
    d.totalTokens += recovered; d.totalCost += recoveredCost;
    const prevArch = d.modelMap.get('(archived)') || { cost: 0, totalTokens: 0 };
    d.modelMap.set('(archived)', { modelName: '(archived)', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: (prevArch.totalTokens || 0) + recovered, cost: prevArch.cost + recoveredCost });
  }
  const daily = [...dayMap.values()].sort((a, b) => a.period.localeCompare(b.period)).map((d) => ({
    period: d.period, agent: 'codex', historical: true,
    inputTokens: d.inputTokens, outputTokens: d.outputTokens,
    cacheReadTokens: d.cacheReadTokens, cacheCreationTokens: d.cacheCreationTokens,
    totalTokens: d.totalTokens, totalCost: d.totalCost,
    sessionCount: d.sessionIds.size, modelBreakdowns: [...d.modelMap.values()],
    metadata: { agents: ['codex'], historical: true },
  }));
  const sessions = [...sessMap.values()].map((s) => ({
    id: s.id, agent: 'codex', originator: 'codex', source: 'codex-history', historical: true,
    period: s.lastAt ? localDateStr(s.lastAt) : null,
    modelsUsed: [...s.models],
    inputTokens: s.inputTokens, outputTokens: s.outputTokens,
    cacheReadTokens: s.cacheReadTokens, cacheCreationTokens: s.cacheCreationTokens,
    totalTokens: s.totalTokens, totalCost: s.totalCost,
    metadata: { agents: ['codex'], lastActivity: s.lastAt, startTime: s.firstAt, historical: true },
  }));
  const data = { daily, sessions, scannedAt: new Date().toISOString(), rows: rows.length, k: Math.round(k * 1000) / 1000, goneCount: gone.length };
  codexHistCache = { ts: now, data };
  return data;
}

// Optional: a proxy that records usage in a SQLite `usage_events` table.
// Unset → the source is skipped silently.
const ECPROXY_DB_PATH = process.env.ECPROXY_DB_PATH || '';
let ecproxyCache = { ts: 0, data: null };
function ecModelName(raw) {
  // "provider/model" / "a:b:c" -> 最后一段, 再去 -free
  if (!raw) return 'unknown';
  const parts = String(raw).split(/[/:]/).filter(Boolean);
  return normModelName(parts[parts.length - 1]) || 'unknown';
}
function scanEcproxyUsage() {
  const now = Date.now();
  if (ecproxyCache.data && now - ecproxyCache.ts < ZCODE_SCAN_TTL_MS) return ecproxyCache.data;
  const data = scanAgentDb(ECPROXY_DB_PATH, 'usage_events', {
    logName: 'ecproxy',
    agent: 'ecproxy',
    where: 'failed = 0',
    cols: 'source, model, timestamp_ms, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_tokens',
    f: { session: 'source', started: 'timestamp_ms', completed: 'timestamp_ms', in: 'input_tokens', out: 'output_tokens', cr: 'cache_read_tokens', cw: 'cache_creation_tokens', total: 'total_tokens' },
    modelName: (r) => ecModelName(r.model),
    dateOf: (r) => (r.timestamp_ms ? localDateStr(new Date(Number(r.timestamp_ms)).toISOString()) : null),
  });
  ecproxyCache = { ts: now, data };
  return data;
}

// ---------------------------------------------------------------------------
// Antigravity (反重力) usage scanner.
// Source: ~/.gemini/antigravity/conversations/<uuid>.db (protobuf blobs).
// steps(step_type=15) = one model generation: f1={sec,nanos} timestamp,
// f9.2 = tokens consumed this generation, f9.3 = thoughts tokens, f9.5 = cumulative.
// gen_metadata (ordered) f1.f19 = model id, f1.f21 = display name (paired by index).
// Incremental attribution: per-generation f9.2 summed by day/model/conversation.
// ---------------------------------------------------------------------------
const ANTIGRAVITY_DIR = process.env.ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
let antigravityCache = { ts: 0, data: null };
function pbReadVarint(b, p) { let r = 0n, s = 0n; while (p < b.length) { const x = b[p++]; r |= BigInt(x & 0x7f) << s; if (!(x & 0x80)) break; s += 7n; if (s > 63n) break; } return [r, p]; }
function pbParse(b, d) {
  if (d > 10 || !b.length || b.length > 3000000) return null;
  const f = []; let p = 0;
  while (p < b.length) {
    let k; [k, p] = pbReadVarint(b, p);
    const fn = Number(k >> 3n), wt = Number(k & 7n);
    if (fn === 0 || fn > 100000) return null;
    if (wt === 0) { let v; [v, p] = pbReadVarint(b, p); f.push({ fn, wt, v }); }
    else if (wt === 2) { let l; [l, p] = pbReadVarint(b, p); const n = Number(l); if (n < 0 || p + n > b.length) return null; f.push({ fn, wt, sub: b.subarray(p, p + n) }); p += n; }
    else if (wt === 5) { if (p + 4 > b.length) return null; f.push({ fn, wt, v: BigInt(b.readUInt32LE(p)) }); p += 4; }
    else if (wt === 1) { if (p + 8 > b.length) return null; f.push({ fn, wt, v: b.readBigUInt64LE(p) }); p += 8; }
    else return null;
  }
  return f;
}
const pbGet = (f, fn) => f && f.find(x => x.fn === fn);
const pbSub = (f, fn) => { const x = pbGet(f, fn); return x && x.wt === 2 ? pbParse(x.sub, 1) : null; };
const pbStr = (f, fn) => { const x = pbGet(f, fn); return x && x.wt === 2 ? x.sub.toString('utf8') : ''; };
const pbNum = (f, fn) => { const x = pbGet(f, fn); return x && x.wt !== 2 ? Number(x.v) : 0; };

function agyModelName(raw) {
  if (!raw) return 'unknown';
  let s = String(raw).trim().replace(/\s*\([^)]*\)\s*/g, '').trim();  // 去 (High)/(Medium)/(Low)
  s = s.toLowerCase().replace(/\s+/g, '-');
  s = s.replace(/-trial$/, '').replace(/-tiered-(high|medium|low)$/, '').replace(/-(high|medium|low)$/, '');
  s = s.replace('claude-opus-5.5', 'claude-opus-5-5');
  return normModelName(s) || 'unknown';
}
function scanAntigravityUsage() {
  const now = Date.now();
  if (antigravityCache.data && now - antigravityCache.ts < ZCODE_SCAN_TTL_MS) return antigravityCache.data;
  const { DatabaseSync } = require('node:sqlite');
  const dayMap = new Map();
  const sessMap = new Map();
  let files = [];
  try { files = fs.readdirSync(ANTIGRAVITY_DIR).filter(f => f.endsWith('.db')); } catch (e) { files = []; }
  let gensCount = 0;
  for (const file of files) {
    let db;
    try { db = new DatabaseSync(path.join(ANTIGRAVITY_DIR, file), { readOnly: true }); } catch (e) { continue; }
    let gens = [];
    try {
      gens = db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all().map(r => {
        if (!r.data) return null;
        const t = pbParse(Buffer.from(r.data), 0); const f1 = t && pbSub(t, 1); if (!f1) return null;
        const f4 = pbSub(f1, 4) || []; const f9 = pbSub(f1, 9) || []; const f910 = pbSub(f9, 10) || [];
        return {
          model: agyModelName(pbStr(f1, 19) || pbStr(f1, 21)),
          ctx: pbNum(f910, 1),          // 上下文 token = 总输入(含缓存)
          nw: pbNum(f4, 2),             // 新入 token
          out: pbNum(f4, 3),            // 输出(正文)
          thoughts: pbNum(f4, 10),      // 思考
        };
      }).filter(Boolean);
    } catch (e) {}
    let stepSecs = [];
    try { stepSecs = db.prepare('SELECT metadata FROM steps WHERE step_type=15 AND metadata IS NOT NULL ORDER BY idx').all().map(r => { const m = pbParse(Buffer.from(r.metadata), 0); const ts = m && pbSub(m, 1); return ts ? pbNum(ts, 1) : 0; }); } catch (e) {}
    const sessId = file.replace(/\.db$/, '');
    let s = null;
    gens.forEach((g, i) => {
      const ctx = g.ctx, nw = g.nw, out = g.out;
      if (ctx <= 0 && nw <= 0) return;
      const sec = stepSecs[i] || 0;
      const iso = sec ? new Date(sec * 1000).toISOString() : null;
      const period = iso ? localDateStr(iso) : null;
      const model = g.model || 'unknown';
      const inT = nw;                              // 新入
      const crT = Math.max(0, ctx - nw);           // 缓读 = 上下文 - 新入
      const outT = out;                            // 输出
      const totT = ctx + out;                      // 总消耗 = 总输入 + 输出
      const cost = modelCostAt(model, { inputTokens: inT, outputTokens: outT, cacheReadTokens: crT, cacheWriteTokens: 0 }, priceFor(model, period)) ?? 0;
      gensCount++;
      if (!s) {
        s = { id: sessId, agent: 'antigravity', originator: 'antigravity', source: 'antigravity', models: new Set(), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, firstAt: null, lastAt: null };
        sessMap.set(sessId, s);
      }
      s.models.add(model); s.inputTokens += inT; s.outputTokens += outT; s.cacheReadTokens += crT; s.totalTokens += totT; s.totalCost += cost;
      if (iso && (!s.firstAt || iso < s.firstAt)) s.firstAt = iso;
      if (iso && (!s.lastAt || iso > s.lastAt)) s.lastAt = iso;
      if (!period) return;
      let d = dayMap.get(period);
      if (!d) { d = { period, agent: 'antigravity', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, sessionIds: new Set(), modelMap: new Map(), metadata: { agents: ['antigravity'] } }; dayMap.set(period, d); }
      d.sessionIds.add(sessId); d.inputTokens += inT; d.outputTokens += outT; d.cacheReadTokens += crT; d.totalTokens += totT; d.totalCost += cost;
      let mm = d.modelMap.get(model);
      if (!mm) { mm = { modelName: model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cost: 0 }; d.modelMap.set(model, mm); }
      mm.inputTokens += inT; mm.outputTokens += outT; mm.cacheReadTokens += crT; mm.cost += cost;
    });
    try { db.close(); } catch (e) {}
  }
  const daily = [...dayMap.values()].sort((a, b) => a.period.localeCompare(b.period)).map(d => ({
    period: d.period, agent: 'antigravity', inputTokens: d.inputTokens, outputTokens: d.outputTokens,
    cacheReadTokens: d.cacheReadTokens, cacheCreationTokens: d.cacheCreationTokens, totalTokens: d.totalTokens,
    totalCost: d.totalCost, sessionCount: d.sessionIds.size, modelBreakdowns: [...d.modelMap.values()], metadata: { agents: ['antigravity'] },
  }));
  const sessions = [...sessMap.values()].filter(s => s.totalTokens > 0).sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt))).map(s => ({
    id: s.id, agent: 'antigravity', originator: 'antigravity', source: 'antigravity',
    period: s.lastAt ? localDateStr(s.lastAt) : null, modelsUsed: [...s.models],
    inputTokens: s.inputTokens, outputTokens: s.outputTokens, cacheReadTokens: s.cacheReadTokens, cacheCreationTokens: s.cacheCreationTokens,
    totalTokens: s.totalTokens, totalCost: s.totalCost, metadata: { agents: ['antigravity'], lastActivity: s.lastAt, startTime: s.firstAt },
  }));
  const data = { daily, sessions, scannedAt: new Date().toISOString(), rows: gensCount };
  antigravityCache = { ts: now, data };
  return data;
}

// ---------------------------------------------------------------------------
// Model name normalization: display names drop a trailing "-free"
// (e.g. "deepseek-v4-flash-free" -> "deepseek-v4-flash"); same-name entries merge.
// ---------------------------------------------------------------------------
function normModelName(name) {
  if (!name) return name;
  return String(name).replace(/-free$/i, '');
}
function normalizeModelNames(rows) {
  for (const r of rows || []) {
    if (!r.modelBreakdowns || !r.modelBreakdowns.length) continue;
    const m = new Map();
    for (const mb of r.modelBreakdowns) {
      const name = normModelName(mb.modelName) || 'unknown';
      const cur = m.get(name);
      if (!cur) { m.set(name, { ...mb, modelName: name }); continue; }
      cur.inputTokens = (cur.inputTokens || 0) + (mb.inputTokens || 0);
      cur.outputTokens = (cur.outputTokens || 0) + (mb.outputTokens || 0);
      cur.cacheReadTokens = (cur.cacheReadTokens || 0) + (mb.cacheReadTokens || 0);
      cur.cacheCreationTokens = (cur.cacheCreationTokens || 0) + (mb.cacheCreationTokens || 0);
      if (mb.totalTokens != null || cur.totalTokens != null) cur.totalTokens = (Number(cur.totalTokens) || 0) + (Number(mb.totalTokens) || 0);
      cur.cost = (Number(cur.cost) || 0) + (Number(mb.cost) || 0);
    }
    r.modelBreakdowns = [...m.values()];
  }
}

// ---------------------------------------------------------------------------
// Cache + refresh loop
// ---------------------------------------------------------------------------

let cache = { data: null, ts: 0, updating: false, error: null, lastOk: null };

async function refresh() {
  if (cache.updating) return;
  cache.updating = true;
  try {
    const [daily, weekly, monthly, session, blocks] = await Promise.all([
      runCcusage(['daily', '--offline', '--json']),
      runCcusage(['weekly', '--offline', '--json']),
      runCcusage(['monthly', '--offline', '--json']),
      runCcusage(['session', '--offline', '--json']),
      runCcusage(['blocks', '--offline', '--json', '--order', 'desc']),
    ]);

    const dailyRows = firstKey(daily, ['daily']);
    const weeklyRows = firstKey(weekly, ['weekly']);
    const monthlyRows = firstKey(monthly, ['monthly']);
    const sessionRows = firstKey(session, ['session']);
    const blockRows = firstKey(blocks, ['blocks']);

    // ---- merge agent DB usage (ZCode + Alma) ----
    const agentSessions = [];
    try {
      const mergeInto = (rows, aRow, agentName) => {
        const ex = rows.find((r) => r.period === aRow.period);
        if (!ex) { rows.push(aRow); return; }
        ex.inputTokens = (ex.inputTokens || 0) + aRow.inputTokens;
        ex.outputTokens = (ex.outputTokens || 0) + aRow.outputTokens;
        ex.cacheReadTokens = (ex.cacheReadTokens || 0) + aRow.cacheReadTokens;
        ex.cacheCreationTokens = (ex.cacheCreationTokens || 0) + aRow.cacheCreationTokens;
        ex.totalTokens = (ex.totalTokens || 0) + aRow.totalTokens;
        ex.totalCost = (Number(ex.totalCost) || 0) + aRow.totalCost;
        ex.modelBreakdowns = [...(ex.modelBreakdowns || []), ...aRow.modelBreakdowns];
        ex.metadata = ex.metadata || {};
        ex.metadata.agents = [...new Set([...(ex.metadata.agents || []), agentName])];
      };
      for (const [agentName, scanFn] of [['zcode', scanZcodeUsage], ['alma', scanAlmaUsage], ['ecproxy', scanEcproxyUsage], ['codex', scanCodexHistory], ['antigravity', scanAntigravityUsage]]) {
        let agent;
        try { agent = scanFn(); } catch (e) { log(agentName + ' scan error: ' + e); continue; }
        agentSessions.push(...(agent.sessions || []));
        // 按月聚合(monthly period 为 YYYY-MM)
        const monthlyMap = new Map();
        for (const a of agent.daily || []) {
          const mp = a.period.slice(0, 7);
          const cur = monthlyMap.get(mp) || {
            period: mp, agent: agentName, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
            cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, modelBreakdowns: [], metadata: { agents: [agentName] },
          };
          cur.inputTokens += a.inputTokens; cur.outputTokens += a.outputTokens;
          cur.cacheReadTokens += a.cacheReadTokens; cur.cacheCreationTokens += a.cacheCreationTokens;
          cur.totalTokens += a.totalTokens; cur.totalCost += a.totalCost;
          cur.modelBreakdowns.push(...a.modelBreakdowns);
          monthlyMap.set(mp, cur);
        }
        for (const a of agent.daily || []) {
        // 历史恢复行无具体模型, 归入"(已清理历史)"以便 donut/汇总可见
        if (a.historical && (!a.modelBreakdowns || !a.modelBreakdowns.length) && a.totalTokens > 0) {
          a.modelBreakdowns = [{ modelName: '(archived)', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: a.totalTokens, cost: 0 }];
        }
        mergeInto(dailyRows, a, agentName);
      }
        for (const am of monthlyMap.values()) mergeInto(monthlyRows, am, agentName);
      }
    } catch (e) { log('agent db merge error: ' + e); }

    const allSessions = [...sessionRows, ...agentSessions];
    // 模型名归一化: 去掉尾部 -free, 同名合并(daily/monthly 的 modelBreakdowns 与 session 的 modelsUsed)
    normalizeModelNames(dailyRows);
    normalizeModelNames(monthlyRows);
    for (const s of allSessions) {
      if (Array.isArray(s.modelsUsed)) s.modelsUsed = [...new Set(s.modelsUsed.map(normModelName).filter(Boolean))];
    }
    // ---- 价格史重算: daily 按当日生效价重算成本(历史月份用旧价), 再由 daily 重建 monthly ----
    for (const r of dailyRows) {
      let sum = 0;
      let priced = false;
      for (const mb of r.modelBreakdowns || []) {
        const p = priceFor(mb.modelName, r.period);
        if (!p) { sum += Number(mb.cost) || 0; continue; }
        priced = true;
        mb.cost = modelCostAt(mb.modelName, {
          inputTokens: mb.inputTokens, outputTokens: mb.outputTokens,
          cacheReadTokens: mb.cacheReadTokens, cacheWriteTokens: mb.cacheCreationTokens,
        }, p) ?? 0;
        sum += mb.cost;
      }
      if (priced) r.totalCost = sum;
    }
    {
      const mMap = new Map();
      for (const r of dailyRows) {
        const mp = r.period.slice(0, 7);
        let m = mMap.get(mp);
        if (!m) {
          m = { period: mp, agent: r.agent || 'all', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, modelBreakdowns: [], metadata: { agents: [] } };
          mMap.set(mp, m);
        }
        m.inputTokens += r.inputTokens || 0; m.outputTokens += r.outputTokens || 0;
        m.cacheReadTokens += r.cacheReadTokens || 0; m.cacheCreationTokens += r.cacheCreationTokens || 0;
        m.totalTokens += r.totalTokens || 0; m.totalCost += Number(r.totalCost) || 0;
        m.modelBreakdowns.push(...(r.modelBreakdowns || []));
        for (const ag of (r.metadata && r.metadata.agents) || []) {
          if (!m.metadata.agents.includes(ag)) m.metadata.agents.push(ag);
        }
      }
      monthlyRows.length = 0;
      monthlyRows.push(...[...mMap.values()].sort((a, b) => a.period.localeCompare(b.period)));
    }
    const agents = aggregateByAgent(allSessions);
    // NOTE: only daily rows — monthly rows are a rollup of the same days (including both double-counts)
    const models = aggregateByModel(dailyRows);
    const summary = buildSummary(dailyRows, monthlyRows, agents, allSessions, blockRows);

    cache.data = {
      timestamp: new Date().toISOString(),
      daily: dailyRows,
      weekly: weeklyRows,
      monthly: monthlyRows,
      session: allSessions,
      blocks: blockRows,
      agents,
      models,
      summary,
      zcode: { sessions: agentSessions.filter((s) => s.agent === 'zcode').length, scannedAt: zcodeCache.data ? zcodeCache.data.scannedAt : null },
      alma: { sessions: agentSessions.filter((s) => s.agent === 'alma').length, scannedAt: almaCache.data ? almaCache.data.scannedAt : null },
      ecproxy: { sessions: agentSessions.filter((s) => s.agent === 'ecproxy').length, scannedAt: ecproxyCache.data ? ecproxyCache.data.scannedAt : null },
      antigravity: { sessions: agentSessions.filter((s) => s.agent === 'antigravity').length, scannedAt: antigravityCache.data ? antigravityCache.data.scannedAt : null },
    };
    cache.lastOk = cache.data.timestamp;
    cache.error = null;
    cache.ts = Date.now();
    log(`refreshed OK — agents:${agents.length} sessions:${allSessions.length}(agents-db:${agentSessions.length}) totalCost:$${summary.totalCost}`);
  } catch (e) {
    cache.error = String(e && e.message ? e.message : e);
    log('refresh error: ' + cache.error);
  } finally {
    cache.updating = false;
  }
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---------------------------------------------------------------------------
// Codex session management — scan ~/.codex/sessions/**/*.jsonl
// ---------------------------------------------------------------------------
const CODEX_DIR = process.env.CODEX_DIR || path.join(os.homedir(), '.codex', 'sessions');
const SESSION_INDEX_TTL = 120_000; // rebuild at most every 2 min

let sessionIndex = { sessions: [], projects: [], builtAt: 0, error: null };
let sessionMtimeCache = new Map(); // relPath -> { mtime, parsed }
let sessionBuilding = false;

function listJsonlSync(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listJsonlSync(full, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

// One pass over a session file → metadata for the index
function parseCodexSession(absPath, relPathNoExt) {
  const meta = { project: '(未命名)', projectPath: '', startTime: null, lastTime: null,
                 originator: '', source: '', model: '' };
  const userMsgs = [];
  let messageCount = 0, usage = null;
  try {
    const content = fs.readFileSync(absPath, 'utf8');
    const lines = content.split('\n');
    for (const line of lines) {
      if (!line || !line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.timestamp && (!meta.lastTime || o.timestamp > meta.lastTime)) meta.lastTime = o.timestamp;
      const t = o.type, p = o.payload || {};
      if (t === 'session_meta') {
        meta.projectPath = p.cwd || meta.projectPath;
        meta.project = meta.projectPath ? path.basename(meta.projectPath) : meta.project;
        meta.startTime = p.timestamp || meta.startTime;
        meta.originator = p.originator || meta.originator;
        meta.source = p.source || meta.source;
        if (!meta.model) meta.model = p.model_provider || '';
      } else if (t === 'turn_context') {
        if (!meta.model && p.model) meta.model = p.model;
      } else if (t === 'event_msg') {
        const et = p.type;
        if (et === 'user_message') { messageCount++; if (p.message) userMsgs.push(String(p.message)); }
        else if (et === 'agent_message') { messageCount++; }
        else if (et === 'token_count' && p.info && p.info.total_token_usage) { usage = p.info.total_token_usage; }
      }
    }
  } catch { /* unreadable file — skip */ }
  if (!meta.startTime) meta.startTime = meta.lastTime;
  const tokens = usage ? (usage.total_tokens || 0) : 0;
  // skip auto-injected / template user messages when picking a title
  const isInjected = (s) => !s || /^\s*</.test(s) ||
    /启动子智能体|子智能体|sub-?agent|探索此代码仓库|explore this (code ?)?repo|launch (a )?sub/i.test(s);
  const firstUser = userMsgs.find((m) => !isInjected(m)) || userMsgs[0] || '';
  const title = firstUser.replace(/\s+/g, ' ').trim().slice(0, 140) || '(无标题会话)';
  return {
    id: relPathNoExt, title, project: meta.project, projectPath: meta.projectPath,
    startTime: meta.startTime, lastTime: meta.lastTime,
    originator: meta.originator, source: meta.source, model: meta.model,
    tokens,
    inputTokens: usage ? (usage.input_tokens || 0) : 0,
    outputTokens: usage ? (usage.output_tokens || 0) : 0,
    cachedTokens: usage ? (usage.cached_input_tokens || 0) : 0,
    messageCount,
    cost: null,
  };
}

function attachCost(parsed, ccuMap) {
  const s = ccuMap.get(parsed.id);
  if (s) {
    parsed.cost = Number(s.totalCost) || 0;
    if (!parsed.tokens) parsed.tokens = Number(s.totalTokens) || 0; // fallback
  }
  return parsed;
}

async function buildSessionIndex() {
  if (sessionBuilding) return;
  sessionBuilding = true;
  try {
    const files = listJsonlSync(CODEX_DIR);
    // map ccusage codex sessions by relative path (period) for cost join
    const ccuMap = new Map();
    if (cache.data && Array.isArray(cache.data.session)) {
      for (const s of cache.data.session) {
        if (s.agent === 'codex' && s.period) ccuMap.set(s.period, s);
      }
    }
    const sessions = [];
    for (const abs of files) {
      const rel = abs.slice(CODEX_DIR.length + 1).replace(/\\/g, '/').replace(/\.jsonl$/, '');
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      const cached = sessionMtimeCache.get(rel);
      let parsed;
      if (cached && cached.mtime === st.mtimeMs && cached.parsed) {
        parsed = { ...cached.parsed };
      } else {
        parsed = parseCodexSession(abs, rel);
        sessionMtimeCache.set(rel, { mtime: st.mtimeMs, parsed });
      }
      sessions.push(attachCost(parsed, ccuMap));
    }
    sessions.sort((a, b) => (b.startTime || '').localeCompare(a.startTime || ''));

    // aggregate by project
    const pmap = new Map();
    for (const s of sessions) {
      const k = s.project;
      const c = pmap.get(k) || { project: k, path: s.projectPath, count: 0, tokens: 0, cost: 0, lastTime: null };
      c.count++; c.tokens += s.tokens; c.cost += s.cost || 0;
      if (s.lastTime && (!c.lastTime || s.lastTime > c.lastTime)) c.lastTime = s.lastTime;
      pmap.set(k, c);
    }
    const projects = [...pmap.values()].sort((a, b) => b.tokens - a.tokens);

    sessionIndex = { sessions, projects, builtAt: Date.now(), error: null };
    log(`session index built — ${sessions.length} sessions, ${projects.length} projects`);
  } catch (e) {
    sessionIndex.error = String(e && e.message ? e.message : e);
    log('session index error: ' + sessionIndex.error);
  } finally {
    sessionBuilding = false;
  }
}

// Full conversation for one session (on-demand)
function parseCodexContent(absPath) {
  const meta = { project: '', projectPath: '', startTime: null, model: '', originator: '', source: '' };
  const messages = [];
  let usage = null;
  let content = '';
  try { content = fs.readFileSync(absPath, 'utf8'); } catch (e) { return { meta, messages, usage, error: String(e.message || e) }; }
  for (const line of content.split('\n')) {
    if (!line || !line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload || {};
    if (o.type === 'session_meta') {
      meta.projectPath = p.cwd || ''; meta.project = meta.projectPath ? path.basename(meta.projectPath) : '';
      meta.startTime = p.timestamp || meta.startTime; meta.originator = p.originator || ''; meta.source = p.source || '';
      if (!meta.model) meta.model = p.model_provider || '';
    } else if (o.type === 'turn_context') {
      if (!meta.model && p.model) meta.model = p.model;
    } else if (o.type === 'event_msg') {
      const et = p.type;
      if (et === 'user_message' && p.message != null) {
        messages.push({ role: 'user', text: String(p.message), time: o.timestamp });
      } else if (et === 'agent_message' && p.message != null) {
        messages.push({ role: 'assistant', text: String(p.message), time: o.timestamp, phase: p.phase || '' });
      } else if (et === 'agent_reasoning' && p.message != null) {
        messages.push({ role: 'reasoning', text: String(p.message), time: o.timestamp });
      } else if (et === 'token_count' && p.info && p.info.total_token_usage) {
        usage = p.info.total_token_usage;
      }
    }
  }
  return { meta, messages, usage };
}

// resolve & validate an id (relative path without extension) to an absolute file
function resolveSessionPath(id) {
  if (!id || typeof id !== 'string') return null;
  const clean = id.replace(/\.\.\//g, '').replace(/\\/g, '/');
  const abs = path.join(CODEX_DIR, clean + '.jsonl');
  const norm = path.resolve(abs);
  if (norm !== path.resolve(CODEX_DIR) && !norm.startsWith(path.resolve(CODEX_DIR) + path.sep)) return null;
  return norm;
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  // Same-origin only: the dashboard is served from this host, so no CORS header
  // is emitted. That keeps other web pages from reading local usage/conversations.
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  // prevent path traversal
  const rel = path.normalize(urlPath).replace(/^([/\\])+/, '');
  const abs = path.join(PUBLIC_DIR, rel);
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(abs, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' };
    // never cache the app shell / vendored JS so updates always show
    if (ext === '.html' || ext === '.js') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }

  if (req.url.startsWith('/api/data')) {
    const payload = {
      ok: !!cache.data,
      timestamp: cache.data ? cache.data.timestamp : null,
      lastOk: cache.lastOk,
      error: cache.error,
      nextRefreshInMs: Math.max(0, REFRESH_MS - (Date.now() - cache.ts)),
      data: cache.data,
    };
    sendJson(res, 200, payload);
    return;
  }

  if (req.url.startsWith('/api/refresh')) {
    refresh().then(() => {
      sendJson(res, 200, { ok: !!cache.data, timestamp: cache.data ? cache.data.timestamp : null, error: cache.error });
    });
    return;
  }

  if (req.url === '/api/health') {
    sendJson(res, 200, { ok: true, uptime: process.uptime() });
    return;
  }

  // Codex session index (built/cached; rebuilt in background if stale)
  if (req.url.startsWith('/api/sessions')) {
    const stale = (Date.now() - sessionIndex.builtAt) > SESSION_INDEX_TTL;
    if (stale && !sessionBuilding) buildSessionIndex();
    sendJson(res, 200, {
      ok: true,
      builtAt: sessionIndex.builtAt,
      error: sessionIndex.error,
      sessions: sessionIndex.sessions,
      projects: sessionIndex.projects,
    });
    return;
  }

  // Full conversation for a single session: /api/session-content?id=<relPath>
  if (req.url.startsWith('/api/session-content')) {
    const u = new URL(req.url, 'http://localhost');
    const id = u.searchParams.get('id');
    const abs = resolveSessionPath(id);
    if (!abs) { sendJson(res, 400, { ok: false, error: 'invalid id' }); return; }
    if (!fs.existsSync(abs)) { sendJson(res, 404, { ok: false, error: 'session not found' }); return; }
    try {
      const result = parseCodexContent(abs);
      sendJson(res, 200, { ok: true, id, ...result });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
    }
    return;
  }

  serveStatic(req, res);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`Port ${PORT} already in use — the monitor is probably already running. Opening the browser and exiting.`);
    openBrowser();
    process.exit(0);
  } else {
    log('server error: ' + (e.message || e));
  }
});

// ---------------------------------------------------------------------------
// Browser open
// ---------------------------------------------------------------------------

function openBrowser() {
  const url = `http://localhost:${PORT}`;
  const spawn = require('child_process').spawn;
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

server.listen(PORT, '127.0.0.1', () => {
  log(`evil-ccusage running at http://localhost:${PORT}`);
  log(`Auto-refresh every ${REFRESH_MS / 1000}s. Press Ctrl+C to stop.`);
});

// initial refresh immediately, then on interval
refresh().then(() => buildSessionIndex()); // build session index once ccusage data is ready
setInterval(refresh, REFRESH_MS);
setInterval(() => { buildSessionIndex(); }, SESSION_INDEX_TTL);

// keep timer alive so the process stays up
setInterval(() => {}, 1 << 30);
