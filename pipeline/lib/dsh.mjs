/**
 * One dsh agent invocation, observed from the outside.
 *
 * The orchestrator never trusts the model. It stamps every line of the `--json`
 * event stream, and — because llama.cpp reports per-slot progress — it reads the
 * server's own `n_decoded` counter to measure decode speed and `n_past` while
 * the step is still running. A step that stays under the circuit-breaker line
 * is killed and its output discarded. Nothing here patches dsh.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const SLOT_HISTORY_MS = 12_000
const SLOT_MIN_SPAN_MS = 6_000
const WARMUP_GRACE_MS = 20_000
const LOW_SAMPLES_TO_KILL = 3

/** Write-ish tool names whose calls count as file writes for the manifest. */
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/**
 * Run one agent turn.
 * @param {object} options
 * @param {string} options.dshBin absolute path of the dsh entry script
 * @param {string} options.cwd workspace the agent runs in
 * @param {string} options.prompt task prompt (sent on stdin)
 * @param {string} options.overlay absolute path of the role patch overlay
 * @param {Record<string,string>} options.env child environment
 * @param {number} options.timeoutMs whole-run deadline
 * @param {number} [options.stepBudgetMs] single-step wall-clock ceiling
 * @param {number} [options.decodeFloorTps] circuit-breaker line, tokens/s
 * @param {string|null} [options.slotsUrl] llama.cpp `/slots` endpoint, null to skip
 * @param {(event: object) => void} [options.onEvent] live observer
 */
export async function runAgent(options) {
  const {
    dshBin, cwd, prompt, overlay, env,
    timeoutMs,
    stepBudgetMs = 1_250_000,
    maxSteps = 12,
    decodeFloorTps = 3.5,
    slotsUrl = 'http://127.0.0.1:18091/slots',
    onEvent,
  } = options
  const args = [
    dshBin,
    '--profile', 'pipeline',
    '--patch', overlay,
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    '--json', '-',
  ]
  const started = Date.now()
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true })
  // The prompt travels on stdin: multi-line text survives argv quirks and the
  // Windows command-line length limit.
  child.stdin.end(prompt, 'utf8')
  const events = []
  const samples = []
  const slotHistory = new Map()
  let stderr = ''
  let stepStarted = started
  let inStep = false
  let lowStreak = 0
  let killed = null

  child.stderr.on('data', (chunk) => {
    if (stderr.length < 16_384) stderr += chunk.toString()
  })

  const kill = (reason) => {
    if (killed !== null) return
    killed = { reason, at: Date.now() - started }
    child.kill()
  }

  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    const text = line.trim()
    if (!text.startsWith('{')) return
    let event
    try {
      event = JSON.parse(text)
    } catch {
      return
    }
    const t = Date.now()
    events.push({ t, event })
    onEvent?.({ t, event })
    if (event.type === 'status' && event.phase === 'step_start') {
      inStep = true
      stepStarted = t
      lowStreak = 0
      // A runaway loop must not consume the whole card budget.
      if (event.step > maxSteps) kill('step_budget')
    } else if (event.type === 'status' && event.phase === 'step_end') {
      inStep = false
    }
  })

  /** Read llama.cpp's own counters: per-slot decode speed and prompt position. */
  const pollSlots = async () => {
    if (killed !== null) return
    if (!inStep) {
      slotHistory.clear()
      return
    }
    const now = Date.now()
    if (now - stepStarted > stepBudgetMs) {
      kill('step_timeout')
      return
    }
    let slots
    try {
      const response = await fetch(slotsUrl, { signal: AbortSignal.timeout(2000) })
      if (!response.ok) return
      slots = await response.json()
    } catch {
      return
    }
    if (!Array.isArray(slots)) return
    let best
    for (const slot of slots) {
      const decoded = slot.next_token?.[0]?.n_decoded ?? 0
      const entry = slotHistory.get(slot.id)
      // A new llama.cpp task resets n_decoded; history from the previous task
      // would read as a negative rate.
      const sameTask = entry !== undefined && entry.task === slot.id_task
      const history = sameTask ? entry.points : []
      const startedAt = sameTask && entry.startedAt !== undefined
        ? entry.startedAt
        : (slot.is_processing === true && decoded > 0 ? now : undefined)
      history.push({ t: now, decoded })
      while (history.length > 0 && now - history[0].t > SLOT_HISTORY_MS) history.shift()
      slotHistory.set(slot.id, { task: slot.id_task, points: history, startedAt })
      if (slot.is_processing !== true) continue
      const span = history.at(-1).t - history[0].t
      if (span < SLOT_MIN_SPAN_MS) continue
      const gained = history.at(-1).decoded - history[0].decoded
      if (gained <= 0) continue
      if (history.at(-1).decoded < 4) continue
      // Warm-up grace: a fresh request spends its first seconds on prefill and
      // KV setup, which would read as a low rate.
      if (startedAt === undefined || now - startedAt < WARMUP_GRACE_MS) continue
      const tps = (gained * 1000) / span
      if (best === undefined || tps > best.tps) {
        best = {
          slot: slot.id,
          tps: Number(tps.toFixed(2)),
          n_decoded: history.at(-1).decoded,
          n_past: slot.n_prompt_tokens ?? null,
          other_busy: slots.filter((other) => other.is_processing === true).length - 1,
        }
      }
    }
    if (best === undefined) return
    samples.push({ atMs: now - started, ...best })
    if (best.tps < decodeFloorTps) {
      lowStreak += 1
      if (lowStreak >= LOW_SAMPLES_TO_KILL) kill('degraded_decode')
    } else {
      lowStreak = 0
    }
  }

  const timers = [setInterval(() => void pollSlots(), 2000)]
  timers.push(setInterval(() => {
    if (killed === null && Date.now() - started > timeoutMs) kill('timeout')
  }, 5000))

  const code = await new Promise((resolve) => {
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
    child.on('error', () => resolve({ exitCode: null, signal: null }))
  })
  for (const timer of timers) clearInterval(timer)

  return {
    code: code.exitCode,
    signal: code.signal,
    elapsedMs: Date.now() - started,
    events,
    samples,
    stderr: stderr.trim(),
    killed,
  }
}

/** Absolute path a write call targets, or undefined. */
export function writeTarget(event, root) {
  if (event.type !== 'tool_call' || !WRITE_TOOLS.has(event.tool)) return undefined
  const input = event.input ?? {}
  const path = input.file_path ?? input.path ?? input.target_file
  if (typeof path !== 'string' || path === '') return undefined
  const normalized = path.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(normalized)) return normalized
  return `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${normalized.replace(/^\.\//, '')}`
}

/** Count tool calls in a run (any tool). */
export function toolCallCount(events) {
  return events.filter((entry) => entry.event.type === 'tool_call').length
}
