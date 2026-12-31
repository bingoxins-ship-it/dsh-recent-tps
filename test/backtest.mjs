/**
 * recent-tps-backtest - feed the DEPLOYED dsh-recent-tps client module the real
 * projection history of recent sessions and compare what it would display with
 * the ground truth computed independently from the per-step log records.
 *
 * Ground truth: decoded tokens / decode time of every step that finished in
 * the trailing two-minute window. When the log says fewer than two steps fall
 * inside that window the documented fallback is the last eight settled steps.
 *
 * Simulation: the client bundle is loaded into a vm with a fake React and a
 * controllable clock, exactly the way the headless unit test does. Each logged
 * step completion advances the cumulative sessionStats counters. Two mount
 * histories are tested:
 *
 *   full  - the session was open from its first step, so every completion was
 *           observed and the in-memory sample history covers the whole log.
 *   late  - the page was opened halfway through the session; the in-memory
 *           history starts from that point (a page reload does the same).
 *
 *   node F:\DSH\dsh-recent-tps\test\backtest.mjs
 *   node F:\DSH\dsh-recent-tps\test\backtest.mjs --days 14
 *   node F:\DSH\dsh-recent-tps\test\backtest.mjs --json F:\DSH\tmp\recent-tps-backtest.json
 *   node F:\DSH\dsh-recent-tps\test\backtest.mjs --days 7 --snapshot-out snap.json
 *   node F:\DSH\dsh-recent-tps\test\backtest.mjs --snapshot-in snap.json --client other.js
 *
 * --snapshot-out saves the decoded steps and projection stats as they were at
 * capture time, so an old and a fixed client can be scored on identical data
 * even while sessions are still being written.
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const HOME = process.env.USERPROFILE ?? process.env.HOME
const SESSIONS = path.join(HOME, '.dsh', 'sessions')
const PROJ = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const WINDOW_MS = 120_000
const FALLBACK_STEPS = 8

const argv = process.argv.slice(2)
const argOf = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}
const DAYS = Number(argOf('--days', '7'))
const JSON_PATH = argOf('--json', null)
const CLIENT = argOf('--client', path.join(HERE, '..', 'lib', 'client.js'))
const SOURCE = fs.readFileSync(CLIENT, 'utf8')
const SOURCE_SHA256 = crypto.createHash('sha256').update(SOURCE).digest('hex')
const SNAPSHOT_IN = argOf('--snapshot-in', null)
const SNAPSHOT_OUT = argOf('--snapshot-out', null)

function decodeLog(file) {
  const buf = fs.readFileSync(file)
  const parts = []
  let i = 0
  while ((i = buf.indexOf(MAGIC, i)) !== -1) {
    try {
      const text = zlib.zstdDecompressSync(buf.subarray(i)).toString('utf8')
      if (text.trim().startsWith('{')) parts.push(text)
    } catch { /* not a frame boundary */ }
    i += 1
  }
  return parts.join('').split('\n').filter((line) => line.trim().length > 0)
}

const typeOf = (r) => r.event?.type ?? r.type
const dataOf = (r) => r.event?.data ?? r.data ?? {}
const timeOf = (r) => r.event?.time ?? r.time

function runFirstTokenTime(run) {
  if (!run || typeof run !== 'object') return null
  if (run.type === 'tool-call-chunks' && run.name !== undefined) return run.time0
  const fragments = run.type === 'tool-call-chunks' ? run.args : run.texts
  if (!Array.isArray(fragments)) return null
  let time = run.time0
  for (let i = 0; i < fragments.length; i += 1) {
    if (i > 0) time += (run.dt ?? [])[i - 1] ?? 0
    if (fragments[i] !== '') return time
  }
  return null
}

function isTokenDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta': return chunk.text !== ''
    case 'tool-call-delta': return chunk.argumentsDelta !== '' || chunk.name !== undefined
    default: return false
  }
}

function firstTokenTimeOf(record) {
  const stream = dataOf(record).stream
  if (!stream) return null
  const chunks = stream.chunks ?? stream
  if (!Array.isArray(chunks)) return null
  for (const rec of chunks) {
    if (rec?.type === 'chunk') {
      if (isTokenDelta(rec.chunk)) return rec.time ?? null
    } else {
      const t = runFirstTokenTime(rec)
      if (t !== null) return t
    }
  }
  return null
}

/** Fold one session log into its settled steps with decode timing. */
function stepsOf(lines) {
  const steps = []
  let open = null
  for (const line of lines) {
    let record
    try { record = JSON.parse(line) } catch { continue }
    const type = typeOf(record)
    const data = dataOf(record)
    if (type === 'step/start') {
      open = { turn: data.turn, step: data.step, startTime: timeOf(record), firstTokenTime: null }
    } else if (type === 'assistant/attempt') {
      if (!open || open.turn !== data.turn || open.step !== data.step || open.firstTokenTime !== null) continue
      const first = firstTokenTimeOf(record)
      if (first != null) open.firstTokenTime = first
    } else if (type === 'assistant/message') {
      if (!open || open.turn !== data.turn || open.step !== data.step) continue
      const first = open.firstTokenTime ?? firstTokenTimeOf(record)
      const usage = data.usage
      const out = usage && typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
        ? usage.outputTokens
        : null
      if (first != null && out != null) {
        steps.push({
          turn: data.turn,
          step: data.step,
          outputTokens: out,
          decodeMs: Math.max(0, timeOf(record) - first),
          ttftMs: open.startTime != null ? Math.max(0, first - open.startTime) : null,
          firstTokenTime: first,
          stepStartTime: open.startTime ?? null,
          completedTime: timeOf(record),
        })
      }
      open = null
    }
  }
  return steps.filter((s) => Number.isFinite(s.completedTime))
}

function projectionOf(sessionId) {
  try {
    const file = path.join(PROJ, `session-${sessionId}.json`)
    const rows = JSON.parse(fs.readFileSync(file, 'utf8')).record.rows
    const stats = rows.sessionStats?.val
    return {
      title: typeof rows.title?.val === 'string' ? rows.title.val : '',
      model: rows.modelSelection?.val?.lastUsed
        ? `${rows.modelSelection.val.lastUsed.provider}/${rows.modelSelection.val.lastUsed.model}`
        : '',
      stats: stats ?? null,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// The deployed client bundle under a fake React and a controllable clock.
// ---------------------------------------------------------------------------

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useMemo: (fn) => fn(),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
}
const PRIMITIVES = { IconGaugeOutlineRegular: () => ({ type: 'gauge' }) }
const DICT = {
  'speed.value': '{tps} tok/s',
  'speed.none': '— tok/s',
  'tip.recent': '最近 {window}（{count} 步）：{tps} tok/s',
  'tip.fallbackSteps': '最近 {count} 步：{tps} tok/s',
  'tip.window': '{minutes} 分钟',
  'tip.session': '会话平均：{tps} tok/s（首 token 起算）',
  'tip.average': '会话平均：{tps} tok/s（暂无近期样本）',
  'tip.ttft': '首 token 平均：{value}',
  'tip.fallback': '近期样本不足，显示最近若干步',
  'tip.last': '上次测量：{tps} tok/s（{age}前）',
  'tip.minutesAgo': '{minutes} 分钟',
  'tip.hoursAgo': '{hours} 小时',
}
const t = (key, params) => DICT[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''))

/** One page load: a fresh module instance with its own in-memory history. */
function loadComponent() {
  const store = new Map()
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  }
  let now = 0
  const DateStub = { now: () => now }
  let registration = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (r) => { registration = r } } },
    console,
    localStorage,
    Date: DateStub,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT })
  let component = null
  registration.factory((name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
    throw new Error(`unexpected require ${name}`)
  }).apply({
    locale: { register: () => {} },
    slots: {
      inject: (slot, fn) => { fn() },
      register: (opts, cmp) => { component = cmp },
    },
  })
  return {
    setNow(value) { now = value },
    render(sessionId, projection) {
      const tree = component({
        sessionId,
        useProjection: (key) => (key === 'sessionStats' ? projection : undefined),
        t,
      })
      return {
        label: tree.children[0].children[1].children[0],
        tooltip: tree.props.title,
        opacity: tree.children[0].children[1].props.style.opacity,
      }
    },
  }
}

function projectionFrom(steps, prefixCount, totals = null) {
  let tokens = 0
  let ms = 0
  let ttftMs = 0
  let ttftSteps = 0
  for (let i = 0; i < prefixCount; i += 1) {
    tokens += steps[i].outputTokens
    ms += steps[i].decodeMs
    if (steps[i].ttftMs != null) { ttftMs += steps[i].ttftMs; ttftSteps += 1 }
  }
  const base = totals ?? {}
  return {
    turns: totals?.turns ?? 0,
    steps: totals?.steps ?? prefixCount,
    llmMs: totals?.llmMs ?? 0,
    toolMs: totals?.toolMs ?? 0,
    ttftMs: base.ttftMs !== undefined ? base.ttftMs : ttftMs,
    ttftSteps: base.ttftSteps !== undefined ? base.ttftSteps : ttftSteps,
    decodeTokens: tokens,
    decodeMs: ms,
  }
}

// ---------------------------------------------------------------------------
// Independent ground truth from the log records.
// ---------------------------------------------------------------------------

function tpsOf(run) {
  if (run.length === 0) return null
  let tokens = 0
  let ms = 0
  for (const s of run) { tokens += s.outputTokens; ms += s.decodeMs }
  return ms > 0 ? tokens / (ms / 1000) : null
}

function truthAt(steps, settledCount, now) {
  const settled = steps.slice(0, settledCount)
  const windowed = settled.filter((s) => s.completedTime >= now - WINDOW_MS)
  const fallback = settled.slice(-FALLBACK_STEPS)
  return {
    windowCount: windowed.length,
    windowTps: tpsOf(windowed),
    windowTokens: windowed.reduce((a, s) => a + s.outputTokens, 0),
    windowMs: windowed.reduce((a, s) => a + s.decodeMs, 0),
    fallbackCount: fallback.length,
    fallbackTps: tpsOf(fallback),
    // The documented policy: trailing window when it holds >=2 steps, else last 8.
    policyTps: windowed.length >= 2 ? tpsOf(windowed) : tpsOf(fallback),
    sessionTps: tpsOf(settled),
  }
}

function summarise(records) {
  const pct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`
  const out = {}
  for (const cat of ['window>=2', 'window=1', 'window=0']) {
    const rows = records.filter((r) => r.category === cat && r.pluginTps != null && r.truthTps != null)
    if (rows.length === 0) { out[cat] = { n: 0 }; continue }
    const rel = rows.map((r) => (r.pluginTps - r.truthTps) / r.truthTps * 100)
    const abs = rel.map(Math.abs).sort((a, b) => a - b)
    const mean = rel.reduce((a, x) => a + x, 0) / rel.length
    const q = (p) => abs[Math.min(abs.length - 1, Math.max(0, Math.ceil(p * abs.length) - 1))]
    const countMismatch = rows.filter((r) => r.reportedCount !== r.expectedCount).length
    const over = rel.filter((x) => x > 1).length
    const under = rel.filter((x) => x < -1).length
    const absAll = rel.map(Math.abs).sort((a, b) => a - b)
    const signedSorted = [...rel].sort((a, b) => a - b)
    const medianSigned = signedSorted[Math.floor(signedSorted.length / 2)]
    const exact = absAll.filter((x) => x <= 0.5).length
    out[cat] = {
      n: rows.length,
      meanSignedPct: mean,
      medianSignedPct: medianSigned,
      medianAbsPct: absAll[Math.floor(absAll.length / 2)],
      p90AbsPct: q(0.9),
      p99AbsPct: q(0.99),
      maxAbsPct: abs[abs.length - 1],
      over1Pct: over,
      over10Pct: absAll.filter((x) => x > 10).length,
      over25Pct: absAll.filter((x) => x > 25).length,
      under1Pct: under,
      withinHalfPct: exact,
      countMismatch,
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Run.
// ---------------------------------------------------------------------------

let rows = []
const cutoff = Date.now() - DAYS * 86_400_000
if (SNAPSHOT_IN) {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT_IN, 'utf8'))
  rows = snap.rows
  console.log(`snapshot          : ${SNAPSHOT_IN} (captured ${snap.capturedAt})`)
} else {
for (const group of fs.readdirSync(SESSIONS)) {
  const groupDir = path.join(SESSIONS, group)
  let entries
  try { entries = fs.readdirSync(groupDir, { withFileTypes: true }) } catch { continue }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue
    const dirName = entry.name
    const sessionId = dirName.slice('session-'.length)
    const dir = path.join(groupDir, dirName)
    let log = null
    try { log = fs.readdirSync(dir).find((f) => f.endsWith('.jsonl.zstd')) } catch { continue }
    if (!log) continue
    const full = path.join(dir, log)
    let stat
    try { stat = fs.statSync(full) } catch { continue }
    if (stat.mtimeMs < cutoff) continue
    const meta = projectionOf(sessionId)
    if (!meta?.stats) continue
    let steps
    try { steps = stepsOf(decodeLog(full)) } catch { continue }
    if (steps.length === 0) continue
    steps.sort((a, b) => a.completedTime - b.completedTime)
    const sumTokens = steps.reduce((a, s) => a + s.outputTokens, 0)
    const sumMs = steps.reduce((a, s) => a + s.decodeMs, 0)
    const stats = meta.stats
    const sumTtft = steps.reduce((a, s) => a + (s.ttftMs ?? 0), 0)
    const ttftSteps = steps.filter((s) => s.ttftMs != null).length
    rows.push({
      sessionId, title: meta.title, model: meta.model, steps,
      mtime: stat.mtimeMs,
      stats,
      sums: { tokens: sumTokens, ms: sumMs, ttftMs: sumTtft, ttftSteps, steps: steps.length },
      projectionMatch: sumTokens === stats.decodeTokens && sumMs === stats.decodeMs,
    })
  }
}
if (SNAPSHOT_OUT) {
  fs.mkdirSync(path.dirname(SNAPSHOT_OUT), { recursive: true })
  fs.writeFileSync(SNAPSHOT_OUT, JSON.stringify({ capturedAt: new Date().toISOString(), days: DAYS, rows }))
  console.log(`snapshot written  : ${SNAPSHOT_OUT}`)
}
}

console.log(`client under test : ${CLIENT}`)
console.log(`client sha256     : ${SOURCE_SHA256}`)
console.log(`window            : last ${DAYS} days of session logs, mtime cutoff ${new Date(cutoff).toISOString()}`)
console.log(`sessions parsed   : ${rows.length}`)
const matched = rows.filter((r) => r.projectionMatch)
const mismatchSamples = rows.filter((r) => !r.projectionMatch).slice(0, 5)
console.log(`projection == sum(step logs): ${matched.length}/${rows.length}`)
if (mismatchSamples.length) {
  console.log(`  mismatches (first 5):`)
    for (const r of mismatchSamples) {
    console.log(`   ${r.sessionId.slice(0, 8)} steps=${r.steps.length}/${r.stats.steps} tokens=${r.sums.tokens}/${r.stats.decodeTokens} ms=${r.sums.ms}/${r.stats.decodeMs}`)
  }
}

/** Record one observation after `stepIndex` settled. */
function observe(sim, sessionId, steps, stepIndex, rich, mode, mountStep) {
  const r = sim.render(sessionId, rich.projection)
  const label = r.label
  const tooltip = r.tooltip
  const m = /^([0-9]+(?:\.[0-9]+)?) tok\/s$/.exec(String(label))
  const pluginTps = m ? Number(m[1]) : null
  const tooltipCount = /最近 (?:\d+ 分钟（)?(\d+) 步/.exec(tooltip)
  const reportedCount = tooltipCount ? Number(tooltipCount[1]) : null
  const fallback = tooltip.includes('近期样本不足')
  const stale = tooltip.includes('上次测量')
  const averaged = tooltip.includes('暂无近期样本')
  const truth = truthAt(steps, stepIndex + 1, rich.now)
  if (pluginTps == null || stale || averaged) return null
  let category
  let truthTps
  let expectedCount
  // Ground truth is the DOCUMENTED policy: the full trailing two-minute
// window when it holds at least two settled steps, otherwise the last eight
// settled steps. The old implementation used a single window step as a
// "recent" reading and dropped the earliest in-window step; both show up here.
  if (truth.windowCount >= 2) {
    category = 'window>=2'
    truthTps = truth.windowTps
    expectedCount = truth.windowCount
  } else if (truth.windowCount === 1) {
    category = 'window=1'
    truthTps = truth.fallbackTps
    expectedCount = truth.fallbackCount
  } else {
    category = 'window=0'
    truthTps = truth.fallbackTps
    expectedCount = truth.fallbackCount
  }
  return {
    mode, sessionId, model: rich.model ?? '', title: rich.title ?? '',
    stepIndex, now: rich.now, label: String(label), tooltip,
    pluginTps, reportedCount, expectedCount, fallback, stale, averaged,
    category, truthTps, truthPolicyTps: truth.policyTps,
    truthWindowCount: truth.windowCount, truthWindowTps: truth.windowTps,
    truthFallbackTps: truth.fallbackTps, truthSessionTps: truth.sessionTps,
    outputTokens: steps[stepIndex].outputTokens,
    decodeMs: steps[stepIndex].decodeMs,
    mountStep,
  }
}

const records = { full: [], late: [] }
for (const r of matched) {
  const { steps, sessionId } = r
  const n = steps.length
  const totals = {
    turns: 0, steps: r.stats.steps, llmMs: r.stats.llmMs ?? 0, toolMs: r.stats.toolMs ?? 0,
    ttftMs: r.stats.ttftMs, ttftSteps: r.stats.ttftSteps,
  }
  // --- full: mounted before the first step. ---
  {
    const sim = loadComponent()
    const beforeFirst = projectionFrom(steps, 0, totals)
    const t0 = steps[0].stepStartTime ?? steps[0].firstTokenTime ?? steps[0].completedTime - 1000
    sim.setNow(t0)
    sim.render(sessionId, beforeFirst)
    for (let k = 0; k < n; k += 1) {
      sim.setNow(steps[k].completedTime)
      const projection = projectionFrom(steps, k + 1, totals)
      const rec = observe(sim, sessionId, steps, k, { projection, now: steps[k].completedTime, model: r.model, title: r.title }, 'full', 0)
      if (rec) records.full.push(rec)
    }
  }
  // --- late: mounted at the step start of a step halfway through the log. ---
  {
    const m = Math.floor(n / 2)
    if (m > 0 && m < n) {
      const sim = loadComponent()
      const baseline = projectionFrom(steps, m, totals)
      const tMount = steps[m].stepStartTime ?? Math.max(steps[m - 1].completedTime + 1, steps[m].completedTime - 1000)
      sim.setNow(tMount)
      sim.render(sessionId, baseline)
      for (let k = m; k < n; k += 1) {
        sim.setNow(steps[k].completedTime)
        const projection = projectionFrom(steps, k + 1, totals)
        const rec = observe(sim, sessionId, steps, k, { projection, now: steps[k].completedTime, model: r.model, title: r.title }, 'late', m)
        if (rec) records.late.push(rec)
      }
    }
  }
}

const fmtPct = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`
function printSummary(title, recs) {
  console.log(`\n=== ${title} (${recs.length} post-step readings) ===`)
  const s = summarise(recs)
  for (const cat of ['window>=2', 'window=1', 'window=0']) {
    const x = s[cat]
    if (!x.n) { console.log(`${cat}: n=0`); continue }
    console.log(`${cat}: n=${x.n} | median signed ${fmtPct(x.medianSignedPct)} | median |err| ${x.medianAbsPct.toFixed(1)}% | p90 |err| ${x.p90AbsPct.toFixed(1)}% | p99 ${x.p99AbsPct.toFixed(0)}% | >1% ${x.over1Pct}, >10% ${x.over10Pct}, >25% ${x.over25Pct} | count mismatch ${x.countMismatch}`)
  }
  return s
}
const summaryFull = printSummary('FULL observer (session open since first step)', records.full)
const summaryLate = printSummary('LATE mount (page opened halfway through)', records.late)

// Concrete worst cases from the full observer with >=2 steps in the window.
const worst = records.full
  .filter((r) => r.category === 'window>=2' && r.truthTps != null)
  .map((r) => ({ ...r, rel: (r.pluginTps - r.truthTps) / r.truthTps * 100 }))
  .sort((a, b) => Math.abs(b.rel) - Math.abs(a.rel))
  .slice(0, 10)
console.log('\n=== worst full-observer readings (>=2 steps in the real 2-min window) ===')
if (worst.length === 0) console.log('(none)')
for (const r of worst) {
  console.log(`${r.sessionId.slice(0, 8)} ${r.model.split('/').pop().padEnd(24)} step ${String(r.stepIndex + 1).padStart(3)}/${String(r.truthWindowCount).padStart(3)}win | shown ${r.label.padStart(10)} (${r.reportedCount}步) | truth ${r.truthTps.toFixed(1).padStart(6)} tok/s (${r.truthWindowCount}步) | ${fmtPct(r.rel)} | ${r.tooltip.split('\n')[0]}`)
}

// Show the most recent sessions' final reading after their last logged step.
console.log('\n=== last logged step: shown vs truth (full observer, latest 12 sessions) ===')
const lastPerSession = new Map()
for (const rec of records.full) lastPerSession.set(rec.sessionId, rec)
const latest = [...lastPerSession.values()].sort((a, b) => b.now - a.now).slice(0, 12)
for (const rec of latest) {
  const r = rows.find((x) => x.sessionId === rec.sessionId)
  console.log(`${rec.sessionId.slice(0, 8)} ${rec.model.split('/').pop().padEnd(24)} shown ${rec.label.padStart(9)} | truth ${rec.truthTps?.toFixed(1).padStart(6)} (${rec.category}, ${rec.truthWindowCount} in win, ${rec.expectedCount} expected) | ${rec.title.slice(0, 24)}`)
}

if (JSON_PATH) {
  fs.mkdirSync(path.dirname(JSON_PATH), { recursive: true })
  fs.writeFileSync(JSON_PATH, JSON.stringify({
    generatedAt: new Date().toISOString(), client: CLIENT, clientSha256: SOURCE_SHA256, days: DAYS,
    sessionsParsed: rows.length, projectionMatch: matched.length,
    summary: { full: summaryFull, late: summaryLate }, records,
    sessions: matched.map((r) => ({ sessionId: r.sessionId, title: r.title, model: r.model, stepCount: r.steps.length })),
  }, null, 2))
  console.log(`\nJSON written: ${JSON_PATH}`)
}