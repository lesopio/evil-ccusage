#!/usr/bin/env node
// Generates the synthetic dataset behind the `?demo=1` preview mode.
//
//   node scripts/gen-demo.mjs
//
// Everything here is fabricated: the agents, models, projects, session titles
// and token counts are invented and written with a fixed seed, so the output is
// reproducible and contains no real usage data.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAYS = 120;

// --- deterministic PRNG -----------------------------------------------------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261212);
const between = (lo, hi) => lo + rnd() * (hi - lo);

function weighted(entries) {
  const total = entries.reduce((s, e) => s + e[1], 0);
  let r = rnd() * total;
  for (const [value, w] of entries) { r -= w; if (r <= 0) return value; }
  return entries[entries.length - 1][0];
}

// --- synthetic world --------------------------------------------------------
// price = [input, output, cacheRead, cacheWrite] $/token
const PRICES = {
  'gpt-6.2-sol':            [2e-6, 1e-5, 1e-7, 2.5e-6],
  'gpt-6.1-sol':            [2e-6, 1e-5, 1e-7, 2.5e-6],
  'gpt-6.2-astra':          [8e-6, 4e-5, 4e-7, 1e-5],
  'glm-5.3':                [1.4e-6, 4.4e-6, 2.6e-7, 1.75e-6],
  'glm-5.3-flash':          [1.5e-7, 5e-7, 3e-8, 1.875e-7],
  'deepseek-v4.1-flash':    [3e-7, 1.2e-6, 3e-8, 3.75e-7],
  'qwen4-max':              [1.2e-6, 6e-6, 2.4e-7, 1.5e-6],
  'gemini-4-neon':          [2e-6, 1.2e-5, 2e-7, 0],
  'gemini-4-carbon':        [1e-6, 5e-6, 1e-7, 0],
  'claude-opus-5-5':        [5e-6, 2.5e-5, 5e-7, 6.25e-6],
  'deepseek-v4-flash':      [2.8e-7, 8.5e-7, 2.8e-8, 3.5e-7],
  'minimax-m3':             [3e-7, 1.2e-6, 6e-8, 0],
  'kimi-k3.1-pro':          [2e-6, 1e-5, 2e-7, 2e-6],
  'kimi-k3.1-pro-highspeed':[4e-6, 2e-5, 2e-7, 4e-6],
};

const AGENTS = [
  { name: 'codex',       cache: [0.88, 0.95], out: [0.02, 0.04], cw: 0.015, base: 16e6, chance: 0.92,
    models: [['gpt-6.2-sol', 55], ['gpt-6.1-sol', 30], ['gpt-6.2-astra', 15]] },
  { name: 'zcode',       cache: [0.85, 0.94], out: [0.03, 0.06], cw: 0,    base: 11e6, chance: 0.9,
    models: [['glm-5.3', 32], ['glm-5.3-flash', 40], ['deepseek-v4.1-flash', 18], ['qwen4-max', 10]] },
  { name: 'antigravity', cache: [0.86, 0.95], out: [0.02, 0.05], cw: 0,    base: 7e6,  chance: 0.75,
    models: [['gemini-4-neon', 50], ['gemini-4-carbon', 30], ['claude-opus-5-5', 20]] },
  { name: 'claude',      cache: [0.84, 0.93], out: [0.03, 0.06], cw: 0.02, base: 4e6,  chance: 0.7,
    models: [['claude-opus-5-5', 100]] },
  { name: 'opencode',    cache: [0.82, 0.92], out: [0.03, 0.07], cw: 0,    base: 3.2e6, chance: 0.65,
    models: [['deepseek-v4-flash', 45], ['minimax-m3', 35], ['kimi-k3.1-pro', 20]] },
  { name: 'kimi',        cache: [0.85, 0.94], out: [0.03, 0.06], cw: 0,    base: 1.4e6, chance: 0.5,
    models: [['kimi-k3.1-pro', 80], ['kimi-k3.1-pro-highspeed', 20]] },
];

const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const today = new Date(); today.setHours(12, 0, 0, 0);
const days = [];
for (let i = DAYS - 1; i >= 0; i--) {
  const d = new Date(today); d.setDate(d.getDate() - i);
  days.push(d);
}
// Sun..Sat activity shape
const WEEK = [0.35, 1.0, 1.1, 1.05, 1.0, 0.95, 0.5];

// --- daily rows -------------------------------------------------------------
const usage = []; // one row per agent-day; merged into buckets below
for (const d of days) {
  const period = ymd(d);
  for (const ag of AGENTS) {
    if (rnd() > ag.chance) continue;
    const vol = ag.base * WEEK[d.getDay()] * between(0.5, 1.5);
    const cacheRead = Math.round(vol * between(ag.cache[0], ag.cache[1]) - vol * ag.cw);
    const cacheWrite = Math.round(vol * ag.cw);
    const output = Math.round(vol * between(ag.out[0], ag.out[1]));
    const input = Math.max(0, Math.round(vol) - cacheRead - cacheWrite - output);

    const perModel = new Map();
    const draws = 3 + Math.floor(rnd() * 5);
    for (let k = 0; k < draws; k++) {
      const m = weighted(ag.models);
      const share = between(0.4, 1.6) / draws;
      const cur = perModel.get(m) || { modelName: m, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
      cur.inputTokens += Math.round(input * share);
      cur.outputTokens += Math.round(output * share);
      cur.cacheReadTokens += Math.round(cacheRead * share);
      cur.cacheCreationTokens += Math.round(cacheWrite * share);
      perModel.set(m, cur);
    }
    const breakdowns = [...perModel.values()].map((b) => {
      const p = PRICES[b.modelName];
      const cost = b.inputTokens * p[0] + b.outputTokens * p[1] + b.cacheReadTokens * p[2] + b.cacheCreationTokens * p[3];
      return { ...b, cost: Math.round(cost * 1e4) / 1e4 };
    });
    const sum = (f) => breakdowns.reduce((s, b) => s + b[f], 0);
    usage.push({
      period, agent: ag.name,
      inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
      cacheReadTokens: sum('cacheReadTokens'), cacheCreationTokens: sum('cacheCreationTokens'),
      totalTokens: sum('inputTokens') + sum('outputTokens') + sum('cacheReadTokens') + sum('cacheCreationTokens'),
      totalCost: Math.round(sum('cost') * 100) / 100,
      sessionCount: 1 + Math.floor(rnd() * 6),
      modelBreakdowns: breakdowns,
    });
  }
}

// --- rollups ----------------------------------------------------------------
// The server merges every source into one row per bucket (same model names are
// summed, `metadata.agents` lists the contributors). Mirror that shape.
function mergeRows(keyOf, opts = {}) {
  const periodOf = opts.periodOf || ((u) => u.period);
  const map = new Map();
  for (const u of usage) {
    const key = keyOf(u);
    let cur = map.get(key);
    if (!cur) {
      cur = { period: periodOf(u), agent: u.agent, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheCreationTokens: 0, totalTokens: 0, totalCost: 0, sessionCount: 0, models: new Map(), agents: [] };
      map.set(key, cur);
    }
    cur.inputTokens += u.inputTokens; cur.outputTokens += u.outputTokens;
    cur.cacheReadTokens += u.cacheReadTokens; cur.cacheCreationTokens += u.cacheCreationTokens;
    cur.totalTokens += u.totalTokens; cur.totalCost += u.totalCost; cur.sessionCount += u.sessionCount;
    cur.agents.push(u.agent);
    for (const b of u.modelBreakdowns) {
      const m = cur.models.get(b.modelName) || { modelName: b.modelName, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cost: 0 };
      m.inputTokens += b.inputTokens; m.outputTokens += b.outputTokens;
      m.cacheReadTokens += b.cacheReadTokens; m.cacheCreationTokens += b.cacheCreationTokens;
      m.cost = Math.round((m.cost + b.cost) * 1e4) / 1e4;
      cur.models.set(b.modelName, m);
    }
  }
  return [...map.values()]
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((r) => ({
      period: r.period, agent: r.agent,
      inputTokens: r.inputTokens, outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens, cacheCreationTokens: r.cacheCreationTokens,
      totalTokens: r.totalTokens, totalCost: Math.round(r.totalCost * 100) / 100,
      sessionCount: r.sessionCount,
      modelBreakdowns: [...r.models.values()].map((m) => (opts.totalOnBreakdowns
        ? { ...m, totalTokens: m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheCreationTokens }
        : m)),
      metadata: { agents: [...new Set(r.agents)] },
    }));
}

const daily = mergeRows((u) => u.period);
const monthOf = (u) => u.period.slice(0, 7);
const monthly = mergeRows(monthOf, { periodOf: monthOf, totalOnBreakdowns: true });

// weekly = fixed 7-day buckets counted back from today (bucket 0 = last 7 days)
const ageOf = new Map(days.map((d, i) => [ymd(d), days.length - 1 - i]));
const bucketStartOf = (u) => {
  const start = new Date(today);
  start.setDate(start.getDate() - (Math.floor(ageOf.get(u.period) / 7) * 7 + 6));
  return ymd(start);
};
const weekly = mergeRows(bucketStartOf, { periodOf: bucketStartOf })
  .map((r) => ({ ...r, modelsUsed: r.modelBreakdowns.map((b) => b.modelName) }));

// session table rows (one per agent-day, most recent 12 days)
const session = usage.filter((u) => u.period >= ymd(days[days.length - 12]))
  .map((u) => {
    const t = new Date(days.find((x) => ymd(x) === u.period));
    t.setHours(9 + Math.floor(rnd() * 10), Math.floor(rnd() * 60), 0, 0);
    return {
      period: u.period, agent: u.agent,
      inputTokens: u.inputTokens, outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens, cacheCreationTokens: u.cacheCreationTokens,
      totalTokens: u.totalTokens, totalCost: u.totalCost,
      modelsUsed: u.modelBreakdowns.map((b) => b.modelName),
      modelBreakdowns: u.modelBreakdowns,
      metadata: { lastActivity: t.toISOString(), reasoningOutputTokens: Math.round(u.outputTokens * 0.35) },
    };
  });

// 5-hour billing blocks for the primary agent
const blocks = [];
let blockSeq = 0;
for (const d of days.slice(-14)) {
  const row = usage.find((u) => u.period === ymd(d) && u.agent === 'codex');
  if (!row || rnd() < 0.25) continue;
  const n = rnd() < 0.35 ? 2 : 1;
  let share = 1;
  for (let k = 0; k < n; k++) {
    const s = k === n - 1 ? share : between(0.35, 0.7); share -= s;
    const start = new Date(d); start.setHours(9 + k * 6, Math.floor(rnd() * 50), 0, 0);
    const hours = between(1.2, 3.8);
    const end = new Date(start.getTime() + 5 * 3600e3);
    const actual = new Date(start.getTime() + hours * 3600e3);
    blocks.push({
      id: 'demo-block-' + (blockSeq++),
      startTime: start.toISOString(), endTime: end.toISOString(), actualEndTime: actual.toISOString(),
      entries: Math.max(1, Math.round(row.sessionCount * s)),
      costUSD: Math.round(row.totalCost * s * 100) / 100,
      totalTokens: Math.round(row.totalTokens * s),
      models: row.modelBreakdowns.map((b) => b.modelName),
      isActive: false, isGap: false,
      sessionIds: [],
    });
  }
}
blocks.sort((a, b) => b.startTime.localeCompare(a.startTime));

// per-agent + per-model totals
const agents = AGENTS.map((ag) => {
  const rows = usage.filter((r) => r.agent === ag.name);
  const sum = (f) => rows.reduce((s, r) => s + r[f], 0);
  return {
    agent: ag.name, totalCost: Math.round(sum('totalCost') * 100) / 100, totalTokens: sum('totalTokens'),
    inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cacheReadTokens'), cacheCreationTokens: sum('cacheCreationTokens'),
    sessions: rows.reduce((s, r) => s + r.sessionCount, 0),
    models: [...new Set(rows.flatMap((r) => r.modelBreakdowns.map((b) => b.modelName)))],
  };
});
const modelMap = new Map();
for (const r of daily) for (const b of r.modelBreakdowns) {
  const key = b.modelName.toLowerCase();
  const cur = modelMap.get(key) || { model: b.modelName, cost: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  cur.cost += b.cost; cur.inputTokens += b.inputTokens; cur.outputTokens += b.outputTokens; cur.cacheReadTokens += b.cacheReadTokens;
  cur.tokens += b.inputTokens + b.outputTokens + b.cacheReadTokens + b.cacheCreationTokens;
  modelMap.set(key, cur);
}
const models = [...modelMap.values()].map((m) => ({ ...m, cost: Math.round(m.cost * 100) / 100 }))
  .sort((a, b) => b.cost - a.cost);

const sumAll = (rows, f) => rows.reduce((s, r) => s + r[f], 0);
const todayStr = ymd(days[days.length - 1]);
const monthStr = todayStr.slice(0, 7);
const todayRows = daily.filter((r) => r.period === todayStr);
const monthRows = daily.filter((r) => r.period.startsWith(monthStr));
const summary = {
  today: todayStr, month: monthStr,
  totalCost: Math.round(sumAll(daily, 'totalCost') * 100) / 100, totalTokens: sumAll(daily, 'totalTokens'),
  todayCost: Math.round(sumAll(todayRows, 'totalCost') * 100) / 100, todayTokens: sumAll(todayRows, 'totalTokens'),
  monthCost: Math.round(sumAll(monthRows, 'totalCost') * 100) / 100, monthTokens: sumAll(monthRows, 'totalTokens'),
  sessionCount: agents.reduce((s, a) => s + a.sessions, 0),
  activeBlockCount: 0, agentCount: agents.length,
  activeBlocks: [], recentBlocks: blocks.slice(0, 6),
};
const now = new Date().toISOString();
const scanned = { sessions: 0, scannedAt: now };
const data = {
  timestamp: now, daily, weekly, monthly, session, blocks,
  agents, models, summary,
  zcode: { ...scanned, sessions: agents.find((a) => a.agent === 'zcode').sessions },
  alma: { ...scanned, sessions: 0 },
  ecproxy: { ...scanned, sessions: 0 },
  antigravity: { ...scanned, sessions: agents.find((a) => a.agent === 'antigravity').sessions },
};
fs.mkdirSync(path.join(ROOT, 'public', 'demo'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'public', 'demo', 'demo-data.json'),
  JSON.stringify({ ok: true, timestamp: now, lastOk: now, error: null, nextRefreshInMs: 60000, data }));

// --- session index (sessions tab) -------------------------------------------
const PROJECTS = [
  { name: 'acme-web', dir: '~/projects/acme-web', titles: [
    'Refactor the auth middleware into a reusable module',
    'Fix flaky checkout test on CI', 'Add dark-mode tokens to the design system',
    'Reduce initial bundle size of the landing page', 'Migrate forms to the new validation schema'] },
  { name: 'api-gateway', dir: '~/work/api-gateway', titles: [
    'Add rate limiting per API key', 'Trace a memory leak in the connection pool',
    'Write OpenAPI spec for the billing endpoints', 'Harden webhook signature verification',
    'Backfill missing indexes for slow queries'] },
  { name: 'docs-site', dir: '~/projects/docs-site', titles: [
    'Rewrite the quick-start guide', 'Fix broken sidebar navigation on mobile',
    'Add search synonyms for common acronyms'] },
  { name: 'ml-notebooks', dir: '~/work/ml-notebooks', titles: [
    'Tune the gradient-boosting baseline', 'Profile the feature pipeline',
    'Compare evaluation metrics across runs'] },
];
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
  const r = Math.floor(rnd() * 16), v = c === 'x' ? r : (r & 0x3) | 0x8;
  return v.toString(16);
});
const sessions = [];
for (const proj of PROJECTS) {
  for (const title of proj.titles) {
    const d = days[Math.floor(rnd() * days.length)];
    const start = new Date(d); start.setHours(10 + Math.floor(rnd() * 8), Math.floor(rnd() * 60), 0, 0);
    const durMin = 8 + Math.floor(rnd() * 150);
    const end = new Date(start.getTime() + durMin * 60e3);
    const ag = weighted([['codex', 45], ['zcode', 25], ['claude', 20], ['opencode', 10]]);
    const agCfg = AGENTS.find((a) => a.name === ag);
    const model = weighted(agCfg.models);
    const p = PRICES[model];
    const cacheRead = Math.round(between(0.4e6, 9e6));
    const input = Math.round(cacheRead * between(0.04, 0.12));
    const output = Math.round(cacheRead * between(0.03, 0.09));
    const tokens = input + output + cacheRead;
    const cost = input * p[0] + output * p[1] + cacheRead * p[2];
    const stamp = ymd(start).replace(/-/g, '-') + 'T' + String(start.getHours()).padStart(2, '0') + '-' + String(start.getMinutes()).padStart(2, '0');
    sessions.push({
      id: ymd(start).replace(/-/g, '/') + '/rollout-' + stamp + '-' + uuid(),
      title, project: proj.name, projectPath: proj.dir,
      startTime: start.toISOString(), lastTime: end.toISOString(),
      originator: 'cli', source: rnd() < 0.5 ? 'vscode' : 'cli', model,
      tokens, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: 0,
      cost: Math.round(cost * 100) / 100, messageCount: 2 + Math.floor(rnd() * 26),
    });
  }
}
sessions.sort((a, b) => (b.startTime || '').localeCompare(a.startTime || ''));
const pmap = new Map();
for (const s of sessions) {
  const c = pmap.get(s.project) || { project: s.project, path: s.projectPath, count: 0, tokens: 0, cost: 0, lastTime: null };
  c.count++; c.tokens += s.tokens; c.cost = Math.round((c.cost + (s.cost || 0)) * 100) / 100;
  if (s.lastTime && (!c.lastTime || s.lastTime > c.lastTime)) c.lastTime = s.lastTime;
  pmap.set(s.project, c);
}
fs.writeFileSync(path.join(ROOT, 'public', 'demo', 'demo-sessions.json'),
  JSON.stringify({ ok: true, builtAt: now, error: null, sessions, projects: [...pmap.values()].sort((a, b) => b.tokens - a.tokens) }, null, 1));

console.log(`demo data written: ${daily.length} daily rows, ${models.length} models, ${sessions.length} sessions, total $${summary.totalCost}`);
