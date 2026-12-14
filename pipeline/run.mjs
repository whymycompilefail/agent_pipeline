#!/usr/bin/env node
/**
 * Pipeline orchestrator: main issues one card, a worker process executes it,
 * mechanical acceptance decides whether it lands, and every step is recorded in
 * the run manifest. The models never grade their own work, and a step that
 * stalls or degrades is killed instead of waited on.
 *
 * Usage: node pipeline/run.mjs [--slug game-m1-hub-gacha] [--max-cards 40] [--skip-verify]
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cardLib from './lib/card.mjs'
import * as manifest from './lib/manifest.mjs'
import { runAgent, toolCallCount, writeTarget } from './lib/dsh.mjs'
import { runAcceptance } from './lib/checks.mjs'
import { runVerification } from './verify.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DSH_HOME = join(ROOT, 'tools', 'dsh_home')
const DSH_BIN = join(ROOT, 'tools', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const PROFILE_DIR = join(DSH_HOME, 'profiles', 'pipeline')
const OVERLAYS = {
  main: join(PROFILE_DIR, 'overlays', 'main.yml'),
  worker: join(PROFILE_DIR, 'overlays', 'worker.yml'),
  workerRepair: join(PROFILE_DIR, 'overlays', 'worker-repair.yml'),
}

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

const slug = value('slug', 'game-m1-hub-gacha')
const maxCards = Number(value('max-cards', '40'))
const skipVerify = flag('skip-verify')
/** Repair rounds are a fixed budget for the whole manifest, not per invocation. */
const MAX_REPAIR_ROUNDS = 3

/** Which provider/model each role must use; verified against /v1/models below. */
const ROUTES = {
  main: { route: 'local/minicpm5-15b-q4', slots: 'http://127.0.0.1:18091/slots' },
  worker: { route: 'local-gpu/minicpm5-15b-iq2s', slots: 'http://127.0.0.1:18092/slots' },
}
const MODEL_IDENTITY = [
  { port: 18091, contains: 'Q4_K_M', route: ROUTES.main.route },
  { port: 18092, contains: 'IQ2_S', route: ROUTES.worker.route },
]

const units = cardLib.loadUnits(ROOT)
const fixture = cardLib.loadFixture(ROOT, slug)
const cwd = fixture.cwd.replace(/\\/g, '/')
const runDir = fixture.artifacts_dir.replace(/\\/g, '/')
const manifestFile = join(runDir, 'manifest.jsonl')
const cardsDir = join(runDir, 'cards')
const streamsDir = join(runDir, 'streams')
mkdirSync(cardsDir, { recursive: true })
mkdirSync(streamsDir, { recursive: true })

const startedAt = Date.now()
function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`
  console.log(text)
  appendFileSync(join(runDir, 'pipeline.log'), `${text}\n`, 'utf8')
}

function record(event) {
  manifest.appendEvent(manifestFile, event)
}

function childEnv(actor) {
  return {
    ...process.env,
    DSH_HOME,
    LOCAL_API_KEY: 'sk-local',
    PIPELINE_ROOT: ROOT,
    PIPELINE_RUN_DIR: runDir,
    PIPELINE_SLUG: slug,
    PIPELINE_ACTOR: actor,
  }
}

function saveStream(label, run) {
  const lines = run.events.map((entry) => JSON.stringify({ t: entry.t, ...entry.event }))
  writeFileSync(join(streamsDir, `${label}.ndjson`), `${lines.join('\n')}\n`, 'utf8')
}

/** Per-step wall clock and usage, so decode rate is auditable after the fact. */
function stepStats(run) {
  const steps = []
  let startedAtMs
  for (const { t, event } of run.events) {
    if (event.type === 'status' && event.phase === 'step_start') startedAtMs = t
    if (event.type === 'status' && event.phase === 'step_end' && startedAtMs !== undefined) {
      const ms = t - startedAtMs
      const output = event.usage?.outputTokens ?? 0
      steps.push({ ms, input: event.usage?.inputTokens ?? 0, output, tps: ms > 0 ? Number(((output * 1000) / ms).toFixed(2)) : 0 })
      startedAtMs = undefined
    }
  }
  return steps
}

/** Record every write tool call of a run as manifest evidence. */
function recordWrites(run, { actor, cardId, op, fallbackReason }) {
  let count = 0
  for (const { event } of run.events) {
    const absolute = writeTarget(event, cwd)
    if (absolute === undefined) continue
    const path = absolute.startsWith(`${cwd}/`) ? absolute.slice(cwd.length + 1) : absolute
    const pathOp = op(path)
    record({
      event: 'file_write',
      actor,
      card_id: cardId ?? null,
      path,
      op: pathOp,
      ...(fallbackReason === undefined ? {} : { fallback_reason: fallbackReason }),
    })
    count += 1
  }
  return count
}

function releaseReason(run) {
  if (run.killed !== null) return run.killed.reason
  if (toolCallCount(run.events) === 0) return 'no_tool_call'
  return 'card_failed'
}

/** Run one agent turn and record its timing evidence. */
async function step({ actor, overlay, prompt, timeoutMs, cardId, label }) {
  const run = await runAgent({
    dshBin: DSH_BIN,
    cwd,
    prompt,
    overlay,
    env: childEnv(actor),
    timeoutMs,
    slotsUrl: ROUTES[actor].slots,
  })
  saveStream(label, run)
  const stats = stepStats(run)
  record({
    event: 'agent_step',
    actor,
    route: ROUTES[actor].route,
    card_id: cardId ?? null,
    exit: run.code,
    signal: run.signal,
    elapsed_ms: run.elapsedMs,
    killed: run.killed?.reason ?? null,
    tool_calls: toolCallCount(run.events),
    steps: stats,
    decode_samples: run.samples,
  })
  log(`${actor} ${label} exit=${run.code} elapsed=${(run.elapsedMs / 1000).toFixed(1)}s steps=${stats.length} tools=${toolCallCount(run.events)}${run.killed === null ? '' : ` killed=${run.killed.reason}`}`)
  // A killed step leaves server-side generation running until the socket
  // closes; give llama.cpp a moment before the next request claims the slot.
  if (run.killed !== null) await new Promise((resolve) => { setTimeout(resolve, 3000) })
  return run
}

/** Ask main for exactly one card; returns the created card id or null. */
async function issueCard(accepted, lastReceipt) {
  const prompt = cardLib.renderMainPrompt({ units, accepted, lastReceipt })
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    // Main may re-issue a unit whose earlier attempt failed, so "new" means
    // "appended after this snapshot", not "a card id we have not seen".
    const before = manifest.readEvents(manifestFile).length
    const run = await step({
      actor: 'main',
      overlay: OVERLAYS.main,
      prompt,
      timeoutMs: 600_000,
      cardId: null,
      label: `main-issue-${accepted.size}-${attempt}`,
    })
    const created = manifest.readEvents(manifestFile)
      .slice(before)
      .filter((event) => event.event === 'card_created')
    if (created.length > 0) return created.at(-1).card_id
    const reason = releaseReason(run)
    record({ event: 'guard', actor: 'main', card_id: null, reason, attempt, detail: 'main produced no card' })
    log(`main produced no card (${reason}), attempt ${attempt}`)
  }
  return null
}

/** Resolve the op a write call really performs: card-declared, else by file existence. */
function opResolver(compiled) {
  const ops = new Map(compiled.outputs.map((output) => [output.path, output.op]))
  return (path) => ops.get(path) ?? (existsSync(join(cwd, path)) ? 'modify' : 'create')
}

/** Dispatch one card; returns the acceptance outcome after retries. */
async function dispatchCard(cardId) {
  const cardPath = join(cardsDir, `${cardId}.json`)
  const compiled = JSON.parse(readFileSync(cardPath, 'utf8'))
  const opOf = opResolver(compiled)
  let failures = []
  let reason
  // Scene repairs are structural rewrites of one file; the worker's second
  // attempt has never landed one, so it goes straight to the main fallback.
  const sceneRepair = cardId.startsWith('R') && compiled.outputs.every((output) => output.path.endsWith('.tscn'))
  const attempts = sceneRepair ? 1 : 2
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    record({
      event: 'card_dispatched',
      card_id: cardId,
      actor: 'worker',
      attempt,
      model_tier: compiled.model_tier,
      outputs: compiled.outputs.map((output) => output.path),
    })
    const run = await step({
      actor: 'worker',
      overlay: cardId.startsWith('R') ? OVERLAYS.workerRepair : OVERLAYS.worker,
      prompt: cardLib.renderWorkerPrompt(compiled, cwd),
      timeoutMs: compiled.timeout_s * 1000,
      cardId,
      label: `worker-${cardId}-${attempt}`,
    })
    const writes = recordWrites(run, { actor: 'worker', cardId, op: opOf })
    failures = runAcceptance(cwd, compiled)
    // A repair card's only mechanical acceptance is "the file still exists", so
    // a run that wrote nothing would look accepted while changing nothing.
    if (cardId.startsWith('R') && writes === 0) failures = ['no_write: worker 没有写入任何文件', ...failures]
    reason = failures.length === 0 ? undefined : (writes === 0 ? 'no_write' : releaseReason(run))
    record({
      event: 'card_acceptance',
      card_id: cardId,
      attempt,
      actor: 'worker',
      ok: failures.length === 0,
      reason: reason ?? null,
      failures,
    })
    log(`worker ${cardId} attempt ${attempt}: ${failures.length === 0 ? 'accepted' : `failed (${reason}) ${failures[0]}`}`)
    if (failures.length === 0) return { accepted: true, failures, reason: null }
  }
  record({ event: 'guard', actor: 'worker', card_id: cardId, reason, detail: failures[0] ?? 'acceptance failed' })
  return { accepted: false, failures, reason }
}

/** R3 fallback: main writes the card's files itself, and says why. */
async function fallbackWrite(cardId, failure) {
  const compiled = JSON.parse(readFileSync(join(cardsDir, `${cardId}.json`), 'utf8'))
  const opOf = opResolver(compiled)
  const fallbackReason = failure.reason ?? 'acceptance_failed'
  record({ event: 'card_fallback', card_id: cardId, actor: 'main', fallback_reason: fallbackReason })
  const run = await step({
    actor: 'main',
    overlay: OVERLAYS.main,
    prompt: cardLib.renderFallbackPrompt(compiled, failure.failures),
    timeoutMs: compiled.timeout_s * 1000,
    cardId,
    label: `main-fallback-${cardId}`,
  })
  const writes = recordWrites(run, { actor: 'main', cardId, op: opOf, fallbackReason })
  let failures = runAcceptance(cwd, compiled)
  // Same guard as the worker path: a repair card whose file already exists would
  // look accepted after a run that changed nothing, and the next round would
  // blame the same file again.
  if (cardId.startsWith('R') && writes === 0) failures = ['no_write: main fallback 没有写入任何文件', ...failures]
  record({
    event: 'card_acceptance',
    card_id: cardId,
    attempt: 'fallback',
    actor: 'main',
    ok: failures.length === 0,
    reason: failures.length === 0 ? null : 'acceptance_failed',
    failures,
  })
  log(`main fallback ${cardId}: ${failures.length === 0 ? 'accepted' : `failed ${failures[0]}`}`)
  return failures.length === 0
}

/** Every `.tscn` under the project that references `resourcePath`. */
function findReferrers(resourcePath, dir = 'game') {
  const referrers = []
  let entries
  try {
    entries = readdirSync(join(cwd, dir), { withFileTypes: true })
  } catch {
    return referrers
  }
  for (const entry of entries) {
    if (entry.name === '.godot') continue
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      referrers.push(...findReferrers(resourcePath, path))
    } else if (entry.name.endsWith('.tscn') && readFileSync(join(cwd, path), 'utf8').includes(resourcePath)) {
      referrers.push(path)
    }
  }
  return referrers
}

let scriptIndexCache
/**
 * Godot names a script by its basename ("on a base object of type 'Node
 * (GameState.gd)'"), which is often the only pointer to the culprit file.
 */
function scriptIndex() {
  if (scriptIndexCache !== undefined) return scriptIndexCache
  const index = new Map()
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(join(cwd, dir), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.godot') continue
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.gd')) {
        const list = index.get(entry.name) ?? []
        list.push(path)
        index.set(entry.name, list)
      }
    }
  }
  walk('game')
  scriptIndexCache = index
  return index
}

/** Project-relative files the failing checks blame, most-cited first. */
function implicatedFiles(postconditions) {
  const files = new Map()
  const bump = (path) => files.set(path, (files.get(path) ?? 0) + 1)
  const relays = []
  for (const item of postconditions) {
    if (item.ok) continue
    for (const line of item.error_lines ?? item.tail ?? []) {
      // "Failed loading scene: X" names a victim: X failed because something it
      // instances is invalid, and the culprit appears on its own line.
      if (/Failed loading scene:/.test(line)) continue
      // A warning names files it merely mentions (Hub.tscn appears in "parent
      // path has vanished"), which is not where the failure comes from.
      if (line.includes('WARNING:') && !line.includes('ERROR:')) continue
      // A scene that only re-points at a broken resource is a victim too: the
      // broken resource is named on the same line and gets blamed instead.
      const dependency = line.match(/([A-Za-z0-9_./-]+\.tscn):\d+ - Parse Error: \[ext_resource\] referenced non-existent resource at: ([A-Za-z0-9_./-]+\.tscn)/)
      if (dependency !== null) {
        relays.push([dependency[1], dependency[2]])
      }
      for (const match of line.matchAll(/(?:res:\/\/|\/game\/|game\/)[A-Za-z0-9_./-]+\.(?:gd|tscn)/g)) {
        const raw = match[0]
        // res:// already points inside game/, so "res://game/data/x.json" would
        // otherwise become the non-existent "game/game/data/x.json".
        const path = (raw.startsWith('res://') ? `game/${raw.slice(6)}` : raw.replace(/^\/?game\//, 'game/'))
          .replace(/^game\/game\//, 'game/')
        if (!/\.(gd|tscn)$/.test(path)) continue
        // The runner states the contract; only a parse error in it is its own
        // defect. An assertion failure belongs to the code it exercises.
        if (path === 'game/tests/test_runner.gd' && !/Parse Error/.test(line)) continue
        // A scene that cannot be loaded because it is absent blames the scene
        // that declares it; a scene that exists but fails to parse blames
        // itself — its parser error names the offending line.
        const unloadable = /(No loader found|Cannot open file)/.test(line)
          || !existsSync(join(cwd, path))
        if (path.endsWith('.tscn') && unloadable) {
          const referrers = findReferrers(raw)
          if (referrers.length > 0) {
            for (const referrer of referrers) bump(referrer)
            continue
          }
        }
        bump(path)
      }
      for (const match of line.matchAll(/(^|[^/\w.])([A-Za-z0-9_]+\.gd)\b/g)) {
        const candidates = scriptIndex().get(match[2]) ?? []
        if (candidates.length === 1) bump(candidates[0])
      }
    }
  }
  const relativize = (path) => (path.startsWith('res://') ? `game/${path.slice(6)}` : path.replace(/^\/?game\//, 'game/'))
  for (const [relay, target] of relays) {
    const referrer = relativize(relay)
    const culprit = relativize(target)
    if (files.has(referrer) && files.has(culprit)) files.delete(referrer)
  }
  // The file named by most error lines is the one that unblocks the rest.
  return [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([path]) => path)
}

/** Distinct verifier error lines, most specific first. */
function errorLines(checks) {
  const all = []
  for (const item of checks) {
    if (item.ok) continue
    for (const line of item.error_lines ?? []) {
      const text = line.trim()
      if (text !== '') all.push(text)
    }
  }
  const specific = all.filter((line) => /(SCRIPT ERROR|Parse Error|No loader found|Failed to load)/.test(line))
  return [...new Set([...specific, ...all])].slice(0, 8)
}

/** Repair rounds: verify, blame files from its output, dispatch one card per file. */
async function repairLoop(verification) {
  let current = verification
  // The budget is consumed by the manifest, so rerunning the orchestrator cannot
  // buy more rounds: 3 rounds total, ever.
  const recorded = manifest.readEvents(manifestFile)
    .filter((event) => event.event === 'repair_card_created')
    .map((event) => event.round ?? 0)
  const usedRounds = recorded.length === 0 ? 0 : Math.max(...recorded)
  if (usedRounds >= MAX_REPAIR_ROUNDS) {
    log(`repair budget exhausted: ${usedRounds}/${MAX_REPAIR_ROUNDS} rounds already recorded, stopping at FAIL`)
    return current
  }
  for (let round = usedRounds + 1; round <= MAX_REPAIR_ROUNDS; round += 1) {
    const blamed = implicatedFiles(current.checks)
    // A repair edits files that exist; only fall back to creating one when the
    // verifier names a file that is genuinely missing.
    const existing = blamed.filter((file) => existsSync(join(cwd, file)))
    const files = existing.length > 0 ? existing : blamed
    const errors = errorLines(current.checks)
    if (files.length === 0 || errors.length === 0) {
      log('repair: verifier output blames no file, stopping')
      return current
    }
    log(`repair round ${round}: ${files.join(', ')}`)
    for (const [offset, file] of files.entries()) {
      const unit = units.units.find((candidate) => candidate.outputs.some((output) => output.path === file))
      const unitCard = unit === undefined ? undefined : cardLib.compileCard({ units, fixture, unitId: unit.id })
      const card = cardLib.compileRepairCard({ round, index: offset + 1, file, errorLines: errors, unitCard })
      writeFileSync(join(cardsDir, `${card.card_id}.json`), `${JSON.stringify(card, null, 2)}\n`, 'utf8')
      record({ event: 'repair_card_created', card_id: card.card_id, round, outputs: [file], errors: errors.slice(0, 4) })
      const outcome = await dispatchCard(card.card_id)
      const accepted = outcome.accepted ? true : await fallbackWrite(card.card_id, outcome)
      record({ event: 'repair_done', card_id: card.card_id, round, accepted })
    }
    current = runVerification({ fixture, units, manifestFile, cwd, streamsDir })
    for (const item of current.postconditions) record({ event: 'postcondition', ...item })
    record({ event: 'verify', ok: current.ok, round })
    log(`verify after repair round ${round}: ${current.ok ? 'PASS' : 'FAIL'}`)
    if (current.ok) break
  }
  return current
}

/**
 * Refuse to run on mislabeled services: the config says which model each port
 * should serve, the server's own /v1/models says what it actually serves, and
 * only the latter is evidence.
 */
async function checkModelIdentity() {
  const seen = []
  for (const item of MODEL_IDENTITY) {
    let model = ''
    try {
      const response = await fetch(`http://127.0.0.1:${item.port}/v1/models`, { signal: AbortSignal.timeout(5000) })
      const body = await response.json()
      model = body?.data?.[0]?.id ?? ''
    } catch {
      model = ''
    }
    seen.push({ port: item.port, route: item.route, model, ok: model.includes(item.contains) })
  }
  record({ event: 'model_identity', models: seen })
  const bad = seen.filter((item) => !item.ok)
  if (bad.length > 0) {
    log(`model identity mismatch: ${bad.map((item) => `${item.port} expected *${MODEL_IDENTITY.find((m) => m.port === item.port).contains}* got ${item.model || 'unreachable'}`).join('; ')}`)
    return false
  }
  log(`model identity ok: ${seen.map((item) => `${item.port}=${item.model.split('\\').pop()}`).join(' ')}`)
  return true
}

async function main() {
  log(`run start slug=${slug} units=${units.units.length} run_dir=${runDir}`)
  if (!await checkModelIdentity()) {
    record({ event: 'run_stop', reason: 'model_identity_mismatch' })
    process.exitCode = 1
    return
  }
  const accepted = manifest.acceptedUnits(manifest.readEvents(manifestFile))
  let lastReceipt
  let rejects = 0
  let cards = 0
  let stopReason = 'all_accepted'

  while (true) {
    const pending = units.units.filter((unit) => !accepted.has(unit.id))
    if (pending.length === 0) break
    if (cards >= maxCards) { stopReason = 'card_budget'; break }
    const ready = cardLib.readyUnits(units.units, accepted)
    if (ready.length === 0) { stopReason = 'dependency_deadlock'; break }

    const cardId = await issueCard(accepted, lastReceipt)
    if (cardId === null) { stopReason = 'main_no_tool_call'; break }
    cards += 1
    log(`card ${cardId} issued (pending ${pending.map((unit) => unit.id).join(',')})`)

    let outcome = await dispatchCard(cardId)
    if (!outcome.accepted) {
      const ok = await fallbackWrite(cardId, outcome)
      if (!ok) {
        record({ event: 'card_done', card_id: cardId, status: 'rejected' })
        rejects += 1
        lastReceipt = `${cardId} rejected after worker retry and main fallback`
        log(`card ${cardId} rejected (${rejects}/3)`)
        if (rejects >= 3) { stopReason = 'circuit_broken'; break }
        continue
      }
    }
    record({ event: 'card_done', card_id: cardId, status: 'accepted' })
    accepted.add(cardId)
    lastReceipt = `${cardId} accepted`
  }

  record({ event: 'run_stop', reason: stopReason, elapsed_ms: Date.now() - startedAt })

  let verification
  if (!skipVerify && stopReason === 'all_accepted') {
    verification = runVerification({ fixture, units, manifestFile, cwd, streamsDir })
    for (const item of verification.postconditions) record({ event: 'postcondition', ...item })
    for (const item of verification.ownership.checks) record({ event: 'ownership', ...item })
    record({ event: 'verify', ok: verification.ok })
    if (!verification.ok) verification = await repairLoop(verification)
  }
  const allAccepted = units.units.every((unit) => accepted.has(unit.id))
  log(`run stop: ${stopReason}; accepted ${accepted.size}/${units.units.length}; verify ${verification === undefined ? 'skipped' : verification.ok ? 'PASS' : 'FAIL'}`)
  process.exitCode = allAccepted && (verification === undefined || verification.ok) ? 0 : 1
}

await main()
