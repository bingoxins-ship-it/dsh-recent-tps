# dsh-recent-tps

A [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) client plugin: shows
the **recent** decode speed in the composer statistics dock instead of the
whole-session average.

The pill sits next to the composer, where the stock build already puts a speed
reading. This plugin takes over that same cell, so the number answers "how fast
is it right now" instead of "how fast has this whole conversation been".

## The problem

The stock `conversation.composer.dock` cell (id `activity`) reports the speed of
the whole session: the durable `sessionStats` projection sums every step of the
log since the session started. One slow patch of a long conversation — upstream
rate limits, retries, a slower model — therefore drags the reading down for the
rest of the session.

## What it shows

- **Primary reading** — the decode speed of the steps that settled in the last
  **two minutes**. When fewer than two steps fall inside that window, the last
  eight settled steps are used instead and the tooltip says so.
- **Sticky reading** — when no step settles at all, the last measured reading
  stays on screen (dimmed) instead of blanking, and the tooltip says how long
  ago it was measured. The reading is remembered per session in `localStorage`,
  so it also survives a page reload and a session switch. A reading older than a
  day is dropped.
- **Fallback** — with neither a recent sample nor a remembered reading, the
  session average is shown (dimmed) rather than a dash.
- **Tooltip** — the recent reading with its sample count, the session average,
  the average time to first token, and a note when the fallback sample is in use.

## How the recent measurement is obtained

The `sessionStats` projection is a cumulative fold over the durable log:
`decodeTokens` and `decodeMs` only ever grow, and they grow by exactly the
provider-reported output tokens and the first-token-to-message wall time of every
step that reports usage. Differencing that counter over a short window therefore
yields the stock decode measure restricted to that window — the same arithmetic
the projection itself uses, without needing per-step data the client does not
carry.

The client keeps a small history of `(time, decodeTokens, decodeMs)` samples per
session. Each time the projection advances, one sample is appended, so the
history is step-aligned and a window of the last two minutes holds exactly the
steps that settled inside it.

Because it is the same measure the stock pill reports, the two numbers are
directly comparable; only the sample is recent instead of the whole log.

> **Note on an easy mistake here.** An earlier version of this plugin fell back
> to the *whole step* (request start → message complete) when the client had no
> first-token timestamp, which reported a fifth of the real token speed on
> sessions with a slow time-to-first-token, and looked like a slowdown that was
> not there. The measurement must stay the decode measure: first token → message
> complete. Whole-step timing is useful, but it answers a different question.

## Install

The plugin is a DSH *bundle*: a package with a `cordis.patch.yml` that inserts
one host entry, plus a Client module the page loads.

1. Copy this directory into your DSH profile's `node_modules/` (or install it
   as a local package there).
2. Add it to the profile's `cordis.patch.yml` bundle list — the copy inside this
   repository inserts the entry:

   ```yaml
   - insert:
       - id: dsh-recent-tps
         name: 'dsh-recent-tps'
   ```

3. Reload the app. The reading replaces the stock speed pill as soon as the
   client module loads.

Nothing to configure.

## Test

The browser half is checked headlessly, without DSH: the bundle is evaluated the
way the page evaluates it, and the pill is rendered against synthetic projection
values.

```bash
node test/client.test.mjs
```

The suite covers a fresh window, the single-step window, the fallback sample, a
page reload (the remembered reading), a session switch, an expired reading, the
no-data dash, and a session id whose counters restart.

## Layout

```
lib/index.js       host half (no work; the Client module owns the rendering)
lib/client.js      browser half: registers the composer dock cell
locale/zh.json     plugin title/description for the plugin list
locale/en.json
cordis.patch.yml   bundle patch that inserts the host entry
test/client.test.mjs
```

## Limits

- The reading is computed from settled steps, so a step still streaming is not
  counted until it finishes.
- The window is time-based. A conversation whose steps each take minutes shows
  the fallback sample (the last eight steps) and says so in the tooltip.
- The history lives in the page, so after a reload the reading needs one new step
  before it is a windowed measurement again; until then the remembered value is
  shown.
- The detailed statistics dialog of the stock pill is not reproduced; this plugin
  renders the compact reading with a tooltip.
- Compaction rewrites the visible window, so a compacted conversation reports the
  speed of the steps it still shows.

## 中文说明

把 DSH 输入框下方的 token 速度读数，从「整段会话的平均值」换成「最近两分钟的速度」。

- 主读数：最近两分钟内完成的步骤的解码速度（首 token → 消息完成，与官方口径一致）。
- 粘住：没有新步骤时保留上次读数（变灰），提示气泡里写明是多久之前测的；读数按会话存进 `localStorage`，刷新页面、切换会话都不会丢。超过一天才丢弃。
- 兜底：既没有近期样本、也没有记忆值时，显示会话平均值（变灰），而不是显示横杠。
- 提示气泡：近期读数的步数、会话平均、首 token 平均，以及启用兜底样本时的说明。

两点值得注意：

1. **口径必须和官方一致**。早期版本在拿不到首 token 时间戳时退回了「整步口径」（请求开始 → 完成），把等待首 token 的时间也算进了分母 —— 首 token 慢的会话会显示成真实速度的五分之一，看着像突然变慢，其实不是。
2. **首 token 慢 ≠ 出 token 慢**。只看 tok/s 会把「上游排队 30 秒」和「模型真的出字慢」混为一谈；气泡里那行首 token 平均就是用来区分这两件事的。

安装：把本目录放进 DSH profile 的 `node_modules/`，在 profile 的 `cordis.patch.yml` 里登记本仓库自带的 bundle 条目，然后重载应用。

## License

MIT
