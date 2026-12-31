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
  A windowed reading says `最近 2 分钟（N 步）`; a fallback says `最近 N 步`, so
  steps older than two minutes are never labelled as a window reading.

## How the recent measurement is obtained

The `sessionStats` projection is a cumulative fold over the durable log:
`decodeTokens` and `decodeMs` only ever grow, and they grow by exactly the
provider-reported output tokens and the first-token-to-message wall time of every
step that reports usage. Differencing that counter over a short window therefore
yields the stock decode measure restricted to that window — the same arithmetic
the projection itself uses, without needing per-step data the client does not
carry.

The client keeps a small history of `(time, decodeTokens, decodeMs)` samples per
session. The first sample is the opening balance (the projection value when the
page started observing the session); each time the projection advances, one
more sample is appended, and its delta from the previous sample is that step's
contribution. The steps that settled inside the window are therefore the
deltas from the sample just *before* the first in-window step through the last
sample. Starting the subtraction at the first in-window sample instead would
silently drop the earliest in-window step - a backtest of an earlier version
found exactly that off-by-one error.

Because it is the same measure the stock pill reports, the two numbers are
directly comparable; only the sample is recent instead of the whole log.

> **Note on an easy mistake here.** An earlier version of this plugin fell back
> to the *whole step* (request start → message complete) when the client had no
> first-token timestamp, which reported a fifth of the real token speed on
> sessions with a slow time-to-first-token, and looked like a slowdown that was
> not there. The measurement must stay the decode measure: first token → message
> complete. Whole-step timing is useful, but it answers a different question.

> **Second easy mistake, caught by backtest.** A windowed reading must cover
> *every* step that settled in the window. Anchoring at the first in-window
> sample dropped that step's delta, so a window with N steps was reported as
> N-1 steps. The window also needs at least two *steps* (not two samples) to be
> trusted; with only one recent step the documented fallback (last eight
> settled steps) applies. Both are covered by regression tests.

## Backtest

`test/backtest.mjs` loads this exact client bundle in a VM (the same way the
page loads it), feeds it the real `sessionStats` history of recent DSH sessions
from `~/.dsh/sessions`, and compares the displayed reading with ground truth
computed independently from the per-step log records: decoded tokens over
first-token-to-complete time for every step that finished in the trailing
two-minute window, or the last eight settled steps when fewer than two fall in
the window. Projection totals are checked against the sum of the step logs;
only sessions where they agree are scored.

On a frozen 7-day snapshot (43 verified sessions, 6,777 settled steps):

| full observer: session open from its first step | old client | fixed client |
|---|---|---|
| window ≥ 2 steps: readings | 5,604 | 5,604 |
| median absolute error | 3.7% | **0.11%** |
| 90th percentile | 28.5% | **0.30%** |
| 99th percentile | 304% | **1.0%** |
| readings off by >10% | 1,416 | **0** |
| step-count mismatches | 5,428 | **0** |

The old client also treated a single in-window step as a windowed reading
(446 such observations, median error 17.5%); the fixed client applies the
documented last-eight fallback there, with a median error of 0.13%.

After a reload or opening a session mid-way, the in-memory history starts at
that moment. Backtest of the late-mount case: 2,785 window readings, median
error 0.11%, p90 0.30%, p99 11.6%, with all >10% errors confined to the first
ten settled steps after mount. From the 21st observed step onward, only one
reading of 2,565 was off by more than 1%. This warm-up is a known limit (below),
not a measurement error once the history has filled.

Some source logs contain impossible-looking steps (e.g. 513 output tokens in
1 ms); those come from the recorded timing itself and also feed the stock
`sessionStats` projection. Weighting by decode time makes their effect small
inside a window, but a lone such step can still show a very high number.

## Install

The plugin is a DSH *bundle*: a package with a `cordis.patch.yml` that inserts
one host entry, plus a Client module the page loads.

1. Copy this directory into your DSH profile's `node_modules/` (or install it
   as a local package there, `"dsh-recent-tps": "link:<path>"`).
2. Register the bundle. Current DSH profiles list bundles in `package.json`
   under `dsh.profile.bundles` (`... "dsh-recent-tps" ...`). Older profiles use
   the patch list in `cordis.patch.yml`; the copy inside this repository
   inserts the entry:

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
no-data dash, a session id whose counters restart, the window-boundary delta
regression (a 200 tok/s step followed by a 50 tok/s step in the same window
must read 125 tok/s over 2 steps), and the one-step-in-window fallback.

The historical backtest runs against the local DSH session logs:

```bash
node test/backtest.mjs --days 7 --json backtest.json
```

## Layout

```
lib/index.js       host half (no work; the Client module owns the rendering)
lib/client.js      browser half: registers the composer dock cell
locale/zh.json     plugin title/description for the plugin list
locale/en.json
cordis.patch.yml   bundle patch that inserts the host entry
test/client.test.mjs
test/backtest.mjs  historical accuracy check against real session logs
```

## Limits

- The reading is computed from settled steps, so a step still streaming is not
  counted until it finishes.
- The window is time-based. A conversation whose steps each take minutes shows
  the fallback sample (the last eight steps) and says so in the tooltip.
- The history lives in memory in the page. After a reload or opening a session
  mid-way it starts empty: the remembered value is shown until a new step
  settles, and the first few readings only cover the steps observed since mount
  (the backtest measures the warm-up in the Backtest section). It converges to
  the full-window reading as the history fills.
- The detailed statistics dialog of the stock pill is not reproduced; this plugin
  renders the compact reading with a tooltip.
- Compaction rewrites the visible window, so a compacted conversation reports the
  speed of the steps it still shows.

## 中文说明

把 DSH 输入框下方的 token 速度读数，从「整段会话的平均值」换成「最近两分钟的速度」。

- 主读数：最近两分钟内完成的步骤的解码速度（首 token → 消息完成，与官方口径一致）。
  窗口里至少要有 2 步才采用窗口读数；只有 1 步时按文档回退到最近 8 步，气泡会写「最近 N 步」而不是「最近 2 分钟」。
- 粘住：没有新步骤时保留上次读数（变灰），提示气泡里写明是多久之前测的；读数按会话存进 `localStorage`，刷新页面、切换会话都不会丢。超过一天才丢弃。
- 兜底：既没有近期样本、也没有记忆值时，显示会话平均值（变灰），而不是显示横杠。
- 提示气泡：近期读数的步数、会话平均、首 token 平均，以及启用兜底样本时的说明。

两点值得注意：

1. **口径必须和官方一致**。早期版本在拿不到首 token 时间戳时退回了「整步口径」（请求开始 → 完成），把等待首 token 的时间也算进了分母 —— 首 token 慢的会话会显示成真实速度的五分之一，看着像突然变慢，其实不是。
2. **首 token 慢 ≠ 出 token 慢**。只看 tok/s 会把「上游排队 30 秒」和「模型真的出字慢」混为一谈；气泡里那行首 token 平均就是用来区分这两件事的。

3. **回测发现的窗口边界 bug（已修）**。旧实现从窗口内第一条样本开始做差，把「窗口内最早的那一步」整个漏掉：真实 2 分钟窗口有 N 步，它只算后 N−1 步。7 天日志回测里 5604 次多步窗口中 5428 次步数不对，中位误差 3.7%、90 分位 28.5%；修正后中位误差 0.11%、90 分位 0.30%，步数全部正确。页面刚刷新/中途打开会话时，内存历史从零开始，前十几步属于预热期，仍有误差，历史填满后收敛。

安装：把本目录放进 DSH profile 的 `node_modules/`，在 profile 的 `cordis.patch.yml` 里登记本仓库自带的 bundle 条目，然后重载应用。

## License

MIT
