/**
 * dsh-recent-tps - browser half (plain JS, no build step).
 *
 * Why this exists
 * ---------------
 * The shipped composer statistics pill (`conversation.composer.dock`, id
 * `activity`) shows the decode speed of the WHOLE session: the durable
 * `sessionStats` projection sums every step of the log since the session
 * started. A long session therefore keeps reporting the average of its own
 * history, and one slow patch of the conversation (upstream rate limits,
 * retries, a slower model) drags the number down forever - the reading stops
 * answering "how fast is it right now".
 *
 * This plugin replaces that one cell with the same measurement over a RECENT
 * window: the steps that settled inside the last two minutes.
 *
 * How the recent measurement is obtained
 * ---------------------------------------
 * The `sessionStats` projection is a cumulative fold over the durable log:
 * `decodeTokens` and `decodeMs` only ever grow, and they grow by exactly the
 * provider-reported output tokens and the first-token-to-message wall time of
 * every step that reports usage. Differencing that counter over a short
 * window therefore yields the shipped decode measure restricted to that
 * window - the same arithmetic the projection itself uses, without needing
 * per-step data the client does not carry.
 *
 * The client keeps a small history of (time, decodeTokens, decodeMs) samples
 * per session. Each time the projection advances, one sample is appended, so
 * the history is step-aligned and a window of the last two minutes holds
 * exactly the steps that settled inside it.
 *
 * The reading is sticky: the last measured value survives a page reload and
 * stays on screen until a new measurement replaces it.
 *
 * The shape follows every other profile plugin: a classic script that
 * registers one bundle factory through the page loader, whose factory returns
 * the plugin.
 */
window.__ModuleLoader__.load({
  id: 'dsh-recent-tps',
  factory(require) {
    const React = require('react')
    const { useMemo, useState, useEffect } = React

    const NS = 'dsh-recent-tps'
    /** Recent window: steps that settled inside it define the reading. */
    const WINDOW_MS = 120000
    /** Steps kept when the window holds too few samples to be meaningful. */
    const FALLBACK_STEPS = 8
    /** A window needs at least this many settled steps before it is trusted. */
    const MIN_WINDOW_SAMPLES = 2
    /** Lower than any shipped registration, so this entry masks it. */
    const PRIORITY = -100
    /**
     * How long a remembered reading stays on screen.
     *
     * The reading is meant to be sticky: it answers "how fast is it right now"
     * even while the session sits idle, so it must survive a pause. Half an
     * hour of silence used to be enough to make the pill fall back to a dash,
     * which reads as "the plugin broke" rather than "nothing happened yet"; a
     * day covers every realistic pause, and the tooltip always states how long
     * ago the number was measured.
     */
    const STALE_LIMIT_MS = 24 * 60 * 60 * 1000
    /** Where the last measured reading survives a page reload. */
    const STORAGE_KEY = 'dsh-recent-tps/last'
    /** How many projection samples one session keeps. */
    const HISTORY_LIMIT = 64
    /** How often the window is re-evaluated so the label never goes stale. */
    const TICK_MS = 30000
    /** Projection samples per session, keyed by the dock's session id. */
    const histories = new Map()

    /**
     * Read the remembered reading of one session.
     *
     * When the requested session has no entry, the newest entry of any
     * session is used: it is still the last speed this machine measured, which
     * is exactly what the pill is asked to show.
     * @param sessionId - the session the dock belongs to.
     * @returns the stored entry, or null when there is none.
     */
    function readStored(sessionId) {
      try {
        const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
        if (raw === undefined || raw === null) return null
        const map = JSON.parse(raw)
        const entry = map[sessionId]
        if (entry !== null && typeof entry === 'object') return entry
        let newest = null
        let newestAt = -Infinity
        for (const value of Object.values(map)) {
          if (value === null || typeof value !== 'object') continue
          if (typeof value.tps !== 'number' || !Number.isFinite(value.tps)) continue
          const at = typeof value.at === 'number' ? value.at : 0
          if (newest === null || at > newestAt) {
            newest = value
            newestAt = at
          }
        }
        return newest
      } catch {
        return null
      }
    }

    /**
     * Remember the latest measured reading of one session.
     * @param sessionId - the session the dock belongs to.
     * @param entry - the measured reading.
     */
    function writeStored(sessionId, entry) {
      try {
        const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
        const map = raw === undefined || raw === null ? {} : JSON.parse(raw)
        const current = map[sessionId]
        if (current !== undefined && current.tps === entry.tps && current.at === entry.at) return
        map[sessionId] = entry
        globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
      } catch {
        /* storage is optional; the in-memory reading still renders */
      }
    }

    const DICT_ZH = {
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
    const DICT_EN = {
      'speed.value': '{tps} tok/s',
      'speed.none': '— tok/s',
      'tip.recent': 'Last {window} ({count} steps): {tps} tok/s',
      'tip.fallbackSteps': 'Last {count} steps: {tps} tok/s',
      'tip.window': '{minutes} min',
      'tip.session': 'Session average: {tps} tok/s (from the first token)',
      'tip.average': 'Session average: {tps} tok/s (no recent samples)',
      'tip.ttft': 'Average time to first token: {value}',
      'tip.fallback': 'Few recent samples; showing the last settled steps',
      'tip.last': 'Last measured: {tps} tok/s ({age} ago)',
      'tip.minutesAgo': '{minutes} min',
      'tip.hoursAgo': '{hours} h',
    }

    /** Inline gauge, used when the host icon package is unavailable. */
    function fallbackGauge() {
      return React.createElement(
        'svg',
        { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, style: { display: 'block', flex: 'none' } },
        React.createElement('path', {
          d: 'M2.5 12a5.5 5.5 0 1 1 11 0',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
        React.createElement('path', {
          d: 'M8 12 10.5 8.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      )
    }

    /**
     * The whole-session speed, as the shipped pill reports it.
     * @param projection - the `sessionStats` projection value.
     * @returns tokens per second, or null when the projection is absent.
     */
    function sessionSpeed(projection) {
      if (projection === null || typeof projection !== 'object') return null
      const tokens = projection.decodeTokens
      const decodeMs = projection.decodeMs
      if (typeof tokens !== 'number' || typeof decodeMs !== 'number' || decodeMs <= 0) return null
      return tokens / (decodeMs / 1000)
    }

    /**
     * The session's average time to first token, as the projection folds it.
     * @param projection - the `sessionStats` projection value.
     * @returns milliseconds, or null when the projection has no timing.
     */
    function sessionTtft(projection) {
      if (projection === null || typeof projection !== 'object') return null
      const ttftMs = projection.ttftMs
      const steps = projection.ttftSteps
      if (typeof ttftMs !== 'number' || typeof steps !== 'number' || steps <= 0) return null
      return ttftMs / steps
    }

    /**
     * Format a speed the way the host does: whole numbers from ten up, one
     * decimal below.
     * @param tps - tokens per second.
     * @returns the display number without a unit.
     */
    function formatSpeed(tps) {
      const clamped = Math.max(0, tps)
      return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
    }

    /**
     * Format a duration in seconds as the host does.
     * @param ms - a duration in milliseconds.
     * @returns compact duration text.
     */
    function formatSeconds(ms) {
      const seconds = ms / 1000
      if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`
      const whole = Math.round(seconds)
      return `${Math.floor(whole / 60)}m${whole % 60}s`
    }

    /**
     * The recent decode speed out of the projection's advance.
     *
     * samples[0] is the opening balance (the projection value when the page
     * first observed this session). Every later sample is one settled step:
     * its delta from the previous sample is that step's tokens and decode
     * time. A window's first in-window step therefore needs its preceding
     * sample as the opening balance as well - starting at the first in-window
     * sample would silently drop that step's delta.
     * @param samples - the session's projection samples, oldest first.
     * @param now - current wall clock.
     * @returns the speed, the number of steps it covers, and whether the
     *   two-minute window carried at least two of them.
     */
    function recentSpeed(samples, now) {
      if (samples.length < 2) return { tps: null, steps: 0, windowed: false }
      const cutoff = now - WINDOW_MS
      // samples[0] is only an opening balance; step samples start at index 1.
      let firstStep = 1
      while (firstStep < samples.length && samples[firstStep].at < cutoff) firstStep += 1
      const stepsInWindow = samples.length - firstStep
      if (stepsInWindow >= MIN_WINDOW_SAMPLES) {
        return { ...speedOf(samples.slice(firstStep - 1)), windowed: true }
      }
      // Fewer than two steps settled inside the window: use the last eight
      // settled steps, exactly as the tooltip and README describe.
      return { ...speedOf(samples.slice(-(FALLBACK_STEPS + 1))), windowed: false }
    }

    /**
     * The decode speed covered by a run of projection samples.
     * @param run - the samples, oldest first.
     * @returns the speed and the number of steps it covers.
     */
    function speedOf(run) {
      const first = run[0]
      const last = run[run.length - 1]
      const tokens = last.tokens - first.tokens
      const ms = last.ms - first.ms
      if (ms <= 0 || tokens < 0) return { tps: null, steps: 0 }
      return { tps: tokens / (ms / 1000), steps: run.length - 1 }
    }

    /**
     * The composer statistics reading: recent decode speed.
     * @param props - slot props: the projection seat, the locale seat and the
     *   session the dock belongs to.
     * @returns the rendered pill.
     */
    function RecentSpeedPill(props) {
      const { useProjection } = props
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : 'default'
      // The dock's locale seat knows the plugin's namespace, but a seat that
      // was bound to an older dictionary of that namespace resolves only the
      // keys it has. Every key the seat cannot resolve falls back to the
      // plugin's own copy, in the language the seat itself speaks.
      const seat = typeof props.t === 'function' ? props.t : null
      const probe = seat !== null ? String(seat('tip.session', { tps: 0 })) : ''
      const locale = /[㐀-鿿]/.test(probe) ? 'zh' : 'en'
      const own = (key, params) => {
        const table = locale === 'zh' ? DICT_ZH : DICT_EN
        const template = table[key] ?? DICT_ZH[key] ?? key
        return template.replace(/\{(\w+)\}/g, (_, name) => String((params ?? {})[name] ?? ''))
      }
      const t = (key, params) => {
        if (seat !== null) {
          const rendered = seat(key, params)
          if (typeof rendered === 'string' && rendered !== '' && rendered !== key) return rendered
        }
        return own(key, params)
      }

      const projection = typeof useProjection === 'function' ? useProjection('sessionStats') : undefined

      // The window is time-based, so the reading has to be re-evaluated even
      // when no step settles; the tick makes that happen without a render
      // storm.
      const [tick, setTick] = useState(0)
      useEffect(() => {
        const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
        return () => clearInterval(timer)
      }, [])

      // One sample per projection advance: the counters only grow, and they
      // grow by exactly one step's contribution.
      const samples = histories.get(sessionId) ?? []
      if (projection !== null && typeof projection === 'object'
        && typeof projection.decodeMs === 'number' && typeof projection.decodeTokens === 'number') {
        const last = samples.length > 0 ? samples[samples.length - 1] : null
        if (last === null || last.tokens !== projection.decodeTokens || last.ms !== projection.decodeMs) {
          if (last !== null && (projection.decodeTokens < last.tokens || projection.decodeMs < last.ms)) {
            // The counters went backwards: this session id now carries another
            // session's projection, so the history starts over.
            samples.length = 0
          }
          samples.push({ at: Date.now(), tokens: projection.decodeTokens, ms: projection.decodeMs })
          if (samples.length > HISTORY_LIMIT) samples.shift()
          histories.set(sessionId, samples)
        }
      }

      const reading = useMemo(() => {
        const now = Date.now()
        const { tps: recentTps, steps, windowed } = recentSpeed(samples, now)
        const session = sessionSpeed(projection)
        const ttft = sessionTtft(projection)

        // A fresh measurement wins; otherwise the last measured reading stays
        // on screen - including across a page reload - until new steps land.
        let tps = recentTps
        let ageMs = 0
        let stale = false
        let averaged = false
        if (tps === null) {
          const remembered = readStored(sessionId)
          if (remembered !== null && typeof remembered.tps === 'number') {
            ageMs = now - (typeof remembered.at === 'number' ? remembered.at : now)
            if (ageMs <= STALE_LIMIT_MS) {
              tps = remembered.tps
              stale = true
            }
          }
        } else {
          writeStored(sessionId, { tps, at: now, steps })
        }
        // Nothing recent and nothing remembered: the session average is still
        // a true reading of this session, so it beats a dash.
        if (tps === null && session !== null) {
          tps = session
          averaged = true
        }

        const speedText = tps === null
          ? t('speed.none')
          : t('speed.value', { tps: formatSpeed(tps) })
        const lines = []
        const shownTps = tps === null ? '—' : formatSpeed(tps)
        if (stale) {
          const age = ageMs >= 60 * 60 * 1000
            ? t('tip.hoursAgo', { hours: Math.max(1, Math.round(ageMs / 3600000)) })
            : t('tip.minutesAgo', { minutes: Math.max(1, Math.round(ageMs / 60000)) })
          lines.push(t('tip.last', { tps: shownTps, age }))
        } else if (averaged) {
          lines.push(t('tip.average', { tps: shownTps }))
        } else if (windowed) {
          lines.push(t('tip.recent', {
            window: t('tip.window', { minutes: Math.round(WINDOW_MS / 60000) }),
            tps: shownTps,
            count: steps,
          }))
          if (session !== null) lines.push(t('tip.session', { tps: formatSpeed(session) }))
        } else {
          // The fallback sample is the last eight settled steps, which may be
          // older than the two-minute window: never label it as a windowed
          // reading.
          lines.push(t('tip.fallbackSteps', { count: steps, tps: shownTps }))
          if (session !== null) lines.push(t('tip.session', { tps: formatSpeed(session) }))
        }
        if (ttft !== null) lines.push(t('tip.ttft', { value: formatSeconds(ttft) }))
        if (!windowed && !stale && !averaged) lines.push(t('tip.fallback'))
        return { speedText, tooltip: lines.join('\n'), stale: stale || averaged }
      }, [projection, t, sessionId, tick])

      let icon = fallbackGauge()
      try {
        const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
        if (primitives !== undefined && primitives !== null && primitives.IconGaugeOutlineRegular !== undefined) {
          icon = React.createElement(primitives.IconGaugeOutlineRegular)
        }
      } catch {
        icon = fallbackGauge()
      }

      return React.createElement(
        'span',
        {
          className: 'dsh-recent-tps-anchor',
          'data-composer-stat': 'activity',
          title: reading.tooltip,
          style: {
            minWidth: 0,
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
            display: 'inline-flex',
          },
        },
        React.createElement(
          'span',
          {
            className: 'dsh-recent-tps-pill',
            style: {
              boxSizing: 'border-box',
              borderRadius: 'var(--dsw-radius-sm)',
              maxWidth: '100%',
              color: 'var(--dsw-alias-label-tertiary)',
              font: 'inherit',
              fontVariantNumeric: 'tabular-nums',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            },
          },
          icon,
          React.createElement(
            'span',
            {
              className: 'dsh-recent-tps-label',
              style: {
                textOverflow: 'ellipsis',
                minWidth: 0,
                overflow: 'hidden',
                whiteSpace: 'nowrap',
                opacity: reading.stale ? 0.62 : 1,
              },
            },
            reading.speedText,
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Visible text goes through the Client locale service; the pill's own
        // namespace keeps its copy next to the plugin. A locale rejection must
        // never cost the reading, so the pill falls back to its own copy.
        try {
          if (ctx.locale !== undefined && typeof ctx.locale.register === 'function') {
            ctx.locale.register(NS, 'zh', DICT_ZH)
            ctx.locale.register(NS, 'en', DICT_EN)
          }
        } catch {
          /* the pill renders from its built-in copy */
        }

        // The same cell the shipped pill occupies, so the reading replaces it
        // in place instead of adding a second speed next to it. The explicit
        // priority masks the shipped entry whether or not the runtime
        // allocates one for plugin registrations.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'activity',
          order: 0,
          priority: PRIORITY,
          locale: NS,
        }, RecentSpeedPill))
      },
    }
  },
})
