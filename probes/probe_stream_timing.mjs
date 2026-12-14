/**
 * P5 probe: per-token arrival timestamps + mid-stream cancellation against an
 * OpenAI-compatible SSE endpoint (probes/mock_openai_sse.mjs).
 *
 * Three measurements:
 *   A. full stream   — every token frame's arrival time, inter-token gaps,
 *                      tokens/s, plus the server's own emit schedule.
 *   B. abort         — AbortController cancels after the first deltas; the
 *                      probe records how many deltas arrived, the abort-to-throw
 *                      latency, and whether the server saw the socket close.
 *   C. truncation    — the server destroys the socket mid-stream so the client
 *                      observes a truncated stream (a real provider failure).
 *
 * Writes evidence to probes/evidence/p5-stream-timing.{json,log} and exits
 * non-zero when any check fails.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockOpenAiSse } from './mock_openai_sse.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const EVIDENCE = join(HERE, 'evidence')

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Parse an SSE byte stream, stamping each `data:` frame as it arrives. */
async function readSseStream(response, { onFirstDelta } = {}) {
  const decoder = new TextDecoder()
  let buffer = ''
  const frames = []
  let sawDone = false
  let finishReason
  const started = performance.now()

  const flushBlocks = (text) => {
    buffer += text
    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (data.length > 0) {
        if (data === '[DONE]') sawDone = true
        else {
          const payload = JSON.parse(data)
          const choice = payload.choices?.[0]
          const delta = choice?.delta?.content
          const atMs = performance.now() - started
          if (typeof delta === 'string' && delta.length > 0) {
            frames.push({ text: delta, atMs })
            onFirstDelta?.(frames.length)
          }
          if (choice?.finish_reason != null) finishReason = choice.finish_reason
        }
      }
      boundary = buffer.indexOf('\n\n')
    }
  }

  const streamError = { caught: null }
  try {
    for await (const chunk of response.body) flushBlocks(decoder.decode(chunk, { stream: true }))
  } catch (error) {
    streamError.caught = error
  }
  return { frames, sawDone, finishReason, totalMs: performance.now() - started, streamError }
}

function stats(frames) {
  if (frames.length === 0) return { count: 0 }
  const gaps = frames.slice(1).map((frame, i) => frame.atMs - frames[i].atMs)
  const span = frames.at(-1).atMs - frames[0].atMs
  const mean = gaps.length > 0 ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0
  return {
    count: frames.length,
    firstAtMs: frames[0].atMs,
    lastAtMs: frames.at(-1).atMs,
    spanMs: span,
    minGapMs: gaps.length > 0 ? Math.min(...gaps) : 0,
    maxGapMs: gaps.length > 0 ? Math.max(...gaps) : 0,
    meanGapMs: mean,
    tokensPerSecond: span > 0 ? ((frames.length - 1) / span) * 1000 : 0,
    monotone: gaps.every((gap) => gap > 0),
  }
}

const checks = []
function check(id, ok, detail) {
  checks.push({ id, ok, detail })
  return ok
}

async function requestCompletion(server, { query, signal, onFirstDelta }) {
  const response = await fetch(`${server.url}/v1/chat/completions${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ model: 'mock-model', stream: true, messages: [{ role: 'user', content: 'count' }] }),
    signal,
  })
  return readSseStream(response, { onFirstDelta })
}

// ── A. full stream: per-token timestamps ──────────────────────────────────────
const TOKENS = 10
const INTERVAL = 40
const serverA = await startMockOpenAiSse()
const fullA = await requestCompletion(serverA, { query: `?tokens=${TOKENS}&interval=${INTERVAL}&finish=stop` })
const serverRecordA = serverA.requests.at(-1)
const statsA = stats(fullA.frames)
const expectedTokensPerSecond = 1000 / INTERVAL
await serverA.close()

check('chunk-count', statsA.count === TOKENS, `received ${statsA.count} delta frames, expected ${TOKENS}`)
check('timestamp-per-chunk', fullA.frames.every((frame) => Number.isFinite(frame.atMs)), 'every delta carries an arrival timestamp (ms)')
check('timestamp-monotone', statsA.monotone === true, 'each arrival is strictly later than the previous one')
const rateErrorRatio = Math.abs(statsA.tokensPerSecond - expectedTokensPerSecond) / expectedTokensPerSecond
check('rate-in-tolerance', rateErrorRatio < 0.5,
  `measured ${statsA.tokensPerSecond.toFixed(1)} tok/s vs configured ${expectedTokensPerSecond.toFixed(1)} tok/s (error ${(rateErrorRatio * 100).toFixed(1)}%)`)
check('finish-reason', fullA.finishReason === 'stop' && fullA.sawDone, `finish_reason=${fullA.finishReason}, [DONE]=${fullA.sawDone}`)
const serverEmitGaps = serverRecordA.emitted.filter((e) => e.kind === 'token').map((e) => e.atMs)
const clientMinusServer = statsA.count === serverEmitGaps.length
  ? (statsA.lastAtMs - statsA.firstAtMs) - (serverEmitGaps.at(-1) - serverEmitGaps[0])
  : null
check('server-schedule-match', serverEmitGaps.length === TOKENS,
  `server emitted ${serverEmitGaps.length} token frames; client span differs from server span by ${clientMinusServer === null ? 'n/a' : `${clientMinusServer.toFixed(1)}ms`}`)

// ── B. mid-stream cancellation ────────────────────────────────────────────────
const serverB = await startMockOpenAiSse()
const controller = new AbortController()
let abortAtMs
let abortedDuring = 0
const abortRun = requestCompletion(serverB, {
  query: '?tokens=200&interval=40&finish=stop',
  signal: controller.signal,
  onFirstDelta: (count) => {
    if (count === 1) {
      // Abort while the stream is still producing tokens.
      abortAtMs = performance.now()
      setTimeout(() => { controller.abort() }, 120)
    }
  },
})
const aborted = await abortRun
const abortLatencyMs = abortAtMs === undefined ? null : performance.now() - abortAtMs
abortedDuring = aborted.frames.length
await sleep(300)
const serverRecordB = serverB.requests.at(-1)
const serverStoppedEarly = serverRecordB.emitted.filter((e) => e.kind === 'token').length
await serverB.close()

check('abort-throws', aborted.streamError.caught !== null,
  `stream rejected with ${aborted.streamError.caught?.name ?? 'nothing'}: ${aborted.streamError.caught?.message ?? ''}`)
check('abort-error-name', aborted.streamError.caught?.name === 'AbortError',
  `error name = ${aborted.streamError.caught?.name}`)
check('abort-truncates', abortedDuring >= 1 && abortedDuring < 200,
  `${abortedDuring} of 200 delta frames arrived before cancellation`)
check('abort-no-done', aborted.sawDone === false && aborted.finishReason === undefined,
  `[DONE]=${aborted.sawDone}, finish_reason=${aborted.finishReason}`)
check('abort-server-sees-close', serverRecordB.clientClosed === true,
  `server observed client close within 300ms; it had written ${serverStoppedEarly} token frames`)
check('abort-latency', abortLatencyMs !== null && abortLatencyMs < 1000,
  `abort() → stream rejection in ${abortLatencyMs?.toFixed(1)}ms`)

// ── C. server-side truncation ────────────────────────────────────────────────
const serverC = await startMockOpenAiSse()
const truncated = await requestCompletion(serverC, { query: '?tokens=50&interval=30&finish=stop&disconnectAfter=4' })
const serverRecordC = serverC.requests.at(-1)
await serverC.close()

check('truncation-detected', truncated.sawDone === false && truncated.finishReason === undefined,
  `client saw ${truncated.frames.length} deltas, [DONE]=${truncated.sawDone}, server truncated=${serverRecordC.truncated}`)
check('truncation-is-not-silent-success', truncated.streamError.caught !== null || !truncated.sawDone,
  `stream error: ${truncated.streamError.caught?.name ?? truncated.streamError.caught ?? 'none (clean end, no [DONE])'}`)

// ── evidence ─────────────────────────────────────────────────────────────────
const passed = checks.filter((c) => c.ok).length
const summary = {
  probe: 'P5',
  ranAt: new Date().toISOString(),
  node: process.version,
  verdict: passed === checks.length ? 'PASS' : 'FAIL',
  checks,
  fullStream: {
    configured: { tokens: TOKENS, intervalMs: INTERVAL },
    stats: statsA,
    perToken: fullA.frames,
    serverEmitOffsetsMs: serverRecordA.emitted.map((e) => ({ kind: e.kind, atMs: Number(e.atMs.toFixed(1)) })),
    finishReason: fullA.finishReason,
    sawDone: fullA.sawDone,
  },
  abort: {
    deltasBeforeAbort: abortedDuring,
    abortLatencyMs,
    errorName: aborted.streamError.caught?.name ?? null,
    serverTokensWritten: serverStoppedEarly,
    serverSawClose: serverRecordB.clientClosed,
  },
  truncation: {
    deltas: truncated.frames.length,
    sawDone: truncated.sawDone,
    serverTruncated: serverRecordC.truncated,
    error: truncated.streamError.caught?.name ?? null,
  },
}

await mkdir(EVIDENCE, { recursive: true })
await writeFile(join(EVIDENCE, 'p5-stream-timing.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

const lines = [
  `P5 stream timing probe — ${summary.verdict}`,
  `node ${process.version}`,
  '',
  'A. full stream',
  `  chunks: ${statsA.count}  span: ${statsA.spanMs.toFixed(1)}ms  gap avg/min/max: ${statsA.meanGapMs.toFixed(1)}/${statsA.minGapMs.toFixed(1)}/${statsA.maxGapMs.toFixed(1)}ms`,
  `  tokens/s: ${statsA.tokensPerSecond.toFixed(1)} (configured ${expectedTokensPerSecond.toFixed(1)})`,
  `  per-token arrivals (ms): ${fullA.frames.map((f) => f.atMs.toFixed(1)).join(', ')}`,
  '',
  'B. abort',
  `  deltas before abort: ${abortedDuring}  abort→throw: ${abortLatencyMs?.toFixed(1)}ms  error: ${summary.abort.errorName}`,
  `  server saw close: ${serverRecordB.clientClosed}  server tokens written: ${serverStoppedEarly}`,
  '',
  'C. server truncation',
  `  deltas: ${truncated.frames.length}  [DONE]: ${truncated.sawDone}  error: ${summary.truncation.error ?? 'none'}`,
  '',
  'checks',
  ...checks.map((c) => `  ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`),
  '',
  `evidence: ${join(EVIDENCE, 'p5-stream-timing.json')}`,
]
const text = `${lines.join('\n')}\n`
await writeFile(join(EVIDENCE, 'p5-stream-timing.log'), text, 'utf8')
console.log(text)
process.exit(passed === checks.length ? 0 : 1)
