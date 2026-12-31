/**
 * Headless check of the browser half of this plugin.
 *
 * The bundle is evaluated the way the page evaluates a profile plugin's client
 * module (a classic script that registers one factory). The factory must return
 * a plugin that takes over the `activity` cell of the composer dock, the pill
 * must render the measured reading, and it must keep the last measured reading
 * on screen when no fresh sample is available.
 *
 * The measurement is the shipped decode measure over a recent window: the
 * `sessionStats` projection is cumulative, so the plugin differences it over the
 * samples it collected while the projection advanced.
 *
 * Run: node test/client.test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'lib', 'client.js')
const source = fs.readFileSync(CLIENT, 'utf8')

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useMemo: (fn) => fn(),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
}
const PRIMITIVES = { IconGaugeOutlineRegular: () => ({ type: 'gauge' }) }

// A localStorage stub: the remembered reading must survive a page reload.
const store = new Map()
const localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, value),
}

// A clock the test drives, so the two-minute window can be crossed.
let clock = Date.parse('2026-01-01T12:00:00Z')
const FakeDate = { now: () => clock }

/** Load a fresh copy of the bundle; each call is one page load. */
function loadBundle() {
  let registration = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (r) => { registration = r } } },
    console,
    localStorage,
    Date: FakeDate,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: CLIENT })
  if (registration === null) throw new Error('no bundle registration')
  return registration
}

const registration = loadBundle()
if (registration.id !== 'dsh-recent-tps') throw new Error(`unexpected id ${registration.id}`)

const plugin = registration.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
  throw new Error(`unexpected require ${name}`)
})

if (plugin === undefined || typeof plugin.apply !== 'function') throw new Error('factory returned no plugin')
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('slots')) throw new Error('no slots injection')

let options = null
let component = null
const locales = []
plugin.apply({
  locale: { register: (ns, locale) => locales.push(`${ns}:${locale}`) },
  slots: {
    inject: (slot, fn) => { fn() },
    register: (opts, cmp) => { options = opts; component = cmp },
  },
})

console.log('registration id :', registration.id)
console.log('plugin inject   :', plugin.inject.join(', '))
console.log('locales         :', locales.join(', '))
console.log('slot options    :', JSON.stringify(options))
if (options.name !== 'conversation.composer.dock') throw new Error('wrong slot')
if (options.id !== 'activity') throw new Error('did not take over the activity cell')
if (options.order !== 0) throw new Error('wrong order')
if (typeof options.priority !== 'number') throw new Error('no priority')
if (typeof component !== 'function') throw new Error('no component registered')
if (!locales.includes('dsh-recent-tps:zh') || !locales.includes('dsh-recent-tps:en')) {
  throw new Error('locales were not registered')
}

const dict = {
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
const t = (key, params) => dict[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k] ?? ''))

const SESSION = 'session-test'

/** The cumulative projection of one session: tokens and decode milliseconds. */
function projection(decodeTokens, decodeMs, extra = {}) {
  return { turns: 3, steps: 5, llmMs: 30000, toolMs: 1000, ttftMs: 5000, ttftSteps: 5, decodeTokens, decodeMs, ...extra }
}

const render = (value, sessionId = SESSION, cmp = component) => cmp({
  sessionId,
  useChat: (selector) => selector({ nodes: { valuesCache: [] } }),
  useProjection: (key) => (key === 'sessionStats' ? value : undefined),
  t,
})
const labelOf = (tree) => tree.children[0].children[1].children[0]
const opacityOf = (tree) => tree.children[0].children[1].props.style.opacity

// 1. the first projection advance only opens the window: there is no recent
//    measurement yet, so the session average answers
const first = render(projection(1000, 10000))
console.log('first label     :', JSON.stringify(labelOf(first)), '| tooltip:', first.props.title.split('\n').join(' / '))
if (!String(labelOf(first)).includes('100 tok/s')) throw new Error(`expected the session average: ${labelOf(first)}`)
if (!first.props.title.includes('暂无近期样本')) throw new Error('the fallback is not announced')

// 2. one step settles: 200 output tokens over 1 s of decode time. Fewer than
//    two steps are in the window, so the documented fallback (last 8) is used
//    and the tooltip says so.
clock += 1000
const second = render(projection(1200, 11000))
console.log('second label    :', JSON.stringify(labelOf(second)), '| tooltip:', second.props.title.split('\n').join(' / '))
if (!String(labelOf(second)).includes('200 tok/s')) throw new Error(`unexpected reading ${labelOf(second)}`)
if (!second.props.title.includes('1 步')) throw new Error('the sample count is missing')
if (!second.props.title.startsWith('最近 1 步：')) throw new Error('fallback must not be labelled as a two-minute window')
if (!second.props.title.includes('近期样本不足')) throw new Error('one window step should use the announced fallback')
if (opacityOf(second) !== 1) throw new Error('a fresh reading should not be dimmed')
if (!store.has('dsh-recent-tps/last')) throw new Error('reading was not remembered')

// 3. a second step settles inside the window: the window carries two steps
clock += 1000
const third = render(projection(1400, 12000))
console.log('third label     :', JSON.stringify(labelOf(third)), '| tooltip:', third.props.title.split('\n').join(' / '))
if (!String(labelOf(third)).includes('200 tok/s')) throw new Error(`unexpected reading ${labelOf(third)}`)
if (!third.props.title.includes('2 步')) throw new Error('the window should carry two steps')
if (!third.props.title.startsWith('最近 2 分钟（2 步）：')) throw new Error('a windowed reading should name its window')
if (third.props.title.includes('近期样本不足')) throw new Error('two window steps must not use the fallback')
if (!third.props.title.includes('会话平均：117 tok/s')) throw new Error('the session average is missing')
if (!third.props.title.includes('首 token 平均：1s')) throw new Error('the first-token average is missing')

// 4. the window empties (nothing settles for ten minutes): the fallback sample
//    (the last steps) takes over and says so
clock += 10 * 60 * 1000
const aged = render(projection(1400, 12000))
console.log('aged label      :', JSON.stringify(labelOf(aged)), '| tooltip:', aged.props.title.split('\n').join(' / '))
if (!aged.props.title.includes('近期样本不足')) throw new Error('the fallback is not announced')

/** A newly loaded bundle's pill component: its history starts empty. */
function freshComponent() {
  const fresh = loadBundle()
  let cmp = null
  fresh.factory((name) => (name === 'react' ? React : PRIMITIVES)).apply({
    locale: { register: () => {} },
    slots: {
      inject: (slot, fn) => { fn() },
      register: (opts, c) => { cmp = c },
    },
  })
  return cmp
}

// 5. a page reload keeps the reading: a fresh module instance starts with an
//    empty history and falls back to the remembered value
if (store.get('dsh-recent-tps/last') === undefined) throw new Error('nothing survived for the next page')

const reloaded = render(projection(1400, 12000), SESSION, freshComponent())
console.log('reloaded label  :', JSON.stringify(labelOf(reloaded)), '| tooltip:', reloaded.props.title.split('\n').join(' / '))
if (!String(labelOf(reloaded)).includes('200 tok/s')) throw new Error(`sticky reading lost: ${labelOf(reloaded)}`)
if (opacityOf(reloaded) !== 0.62) throw new Error('sticky reading should be dimmed')
if (!reloaded.props.title.includes('上次测量')) throw new Error('tooltip does not mark the reading as remembered')

// 6. a reading remembered under another session still answers this one
const otherSession = render(projection(1400, 12000), 'session-other', freshComponent())
console.log('other label     :', JSON.stringify(labelOf(otherSession)), '| tooltip:', otherSession.props.title.split('\n').join(' / '))
if (!String(labelOf(otherSession)).includes('200 tok/s')) throw new Error(`cross-session reading lost: ${labelOf(otherSession)}`)

// 7. a remembered reading older than the stickiness window falls back to the
//    session average - a real reading beats a dash
store.set('dsh-recent-tps/last', JSON.stringify({
  [SESSION]: { tps: 200, at: clock - 48 * 60 * 60 * 1000, steps: 2 },
}))
const expired = render(projection(1600, 13000), SESSION, freshComponent())
console.log('expired label   :', JSON.stringify(labelOf(expired)), '| tooltip:', expired.props.title.split('\n').join(' / '))
if (!String(labelOf(expired)).includes('123 tok/s')) throw new Error(`expired reading should fall back to the session average: ${labelOf(expired)}`)
if (!expired.props.title.includes('暂无近期样本')) throw new Error('tooltip does not mark the fallback')

// 8. nothing measured anywhere and no session average: the dash is the only
//    honest reading left
store.set('dsh-recent-tps/last', JSON.stringify({}))
const bare = render(undefined, 'session-empty', freshComponent())
console.log('bare label      :', JSON.stringify(labelOf(bare)))
if (!String(labelOf(bare)).includes('— tok/s')) throw new Error(`unexpected reading ${labelOf(bare)}`)

// 9. the counters going backwards means this session id now carries another
//    session's projection: the history restarts instead of reporting a
//    negative delta
const restartComponent = freshComponent()
render(projection(1000, 10000), SESSION, restartComponent)
clock += 1000
render(projection(1200, 11000), SESSION, restartComponent)
clock += 1000
const restarted = render(projection(100, 1000), SESSION, restartComponent)
console.log('restart label   :', JSON.stringify(labelOf(restarted)))
if (String(labelOf(restarted)).includes('-')) throw new Error(`a restart must not report a negative speed: ${labelOf(restarted)}`)

// 10. Regression: the window boundary must include the delta of the FIRST
//     in-window step. The opening sample is older than the window; two steps
//     settle inside it, with very different decode speeds (200 and 50 tok/s).
//     Their weighted speed is 500 tokens / 4 s = 125 tok/s over 2 steps.
//     A bad implementation that starts from the first in-window sample sees
//     only the second step: 50 tok/s over "1 step".
{
  const T = clock + 60_000
  const boundaryComponent = freshComponent()
  const boundary = (value) => render(value, 'session-boundary', boundaryComponent)
  clock = T
  boundary(projection(0, 0))
  clock = T + 100_000
  boundary(projection(400, 2000))
  clock = T + 130_000
  const last = boundary(projection(500, 4000))
  console.log('boundary label  :', JSON.stringify(labelOf(last)), '| tooltip:', last.props.title.split('\n').join(' / '))
  if (!String(labelOf(last)).includes('125 tok/s')) throw new Error(`window boundary dropped the first in-window step: ${labelOf(last)}`)
  if (!last.props.title.includes('2 步')) throw new Error('window boundary miscounted the steps')
  if (last.props.title.includes('近期样本不足')) throw new Error('a two-step window must not use the fallback')
}

// 11. Regression: one step in the window is not enough for a windowed
//     reading; the last eight settled steps are used instead (and announced).
{
  const T = clock + 60_000
  const fallbackComponent = freshComponent()
  const fallbackRender = (value) => render(value, 'session-fallback', fallbackComponent)
  clock = T
  fallbackRender(projection(0, 0))
  clock = T + 1000
  fallbackRender(projection(100, 1000))      // step 1: 100 tokens/s
  clock = T + 2000
  fallbackRender(projection(200, 2000))      // step 2: 100 tokens/s
  clock = T + 200_000
  const singleRecent = fallbackRender(projection(250, 3000)) // step 3: 50 tokens/s, alone in the window
  console.log('single-window   :', JSON.stringify(labelOf(singleRecent)), '| tooltip:', singleRecent.props.title.split('\n').join(' / '))
  if (!String(labelOf(singleRecent)).includes('83 tok/s')) throw new Error(`one window step should fall back to the last 8 steps: ${labelOf(singleRecent)}`)
  if (!singleRecent.props.title.includes('近期样本不足')) throw new Error('the single-step fallback is not announced')
  if (!singleRecent.props.title.includes('3 步')) throw new Error('the fallback should cover the three settled steps')
  if (!singleRecent.props.title.startsWith('最近 3 步：')) throw new Error('fallback must not be labelled as a two-minute window')
}

console.log('\nOK: the recent reading matches the shipped decode measure over a recent window')
