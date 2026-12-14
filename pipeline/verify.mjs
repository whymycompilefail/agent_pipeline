#!/usr/bin/env node
/**
 * Independent verification: the run manifest is the only source of truth for
 * who produced which file, and the project's own commands decide whether M1
 * actually works. Nothing here reads a model's own account of its work.
 *
 * Standalone: node pipeline/verify.mjs [--slug game-m1-hub-gacha]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { firstWriters, readEvents } from './lib/manifest.mjs'
import { compileCard, loadFixture, loadUnits } from './lib/card.mjs'
import { runAcceptance, sceneTreeProblems } from './lib/checks.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MAX_MAIN_WRITES = 3
const MIN_WORKER_NEW_FILES = 7
const MIN_TEST_PASSES = 203

/** Windows needs the command interpreter for .cmd/.bat launchers. */
function execute(cmd, args, options) {
  const isScript = /\.(cmd|bat)$/i.test(cmd)
  const command = isScript ? (process.env.ComSpec ?? 'cmd.exe') : cmd
  const argv = isScript ? ['/d', '/s', '/c', [cmd, ...args].join(' ')] : args
  return spawnSync(command, argv, { ...options, encoding: 'utf8', windowsHide: true })
}

/** Compile a fixture regex, honouring the Python-style inline flags it uses. */
function compileRegex(source) {
  const inline = source.match(/^\(\?([ims]+)\)/)
  const flags = new Set(['m'])
  let pattern = source
  if (inline !== null) {
    for (const flag of inline[1]) flags.add(flag)
    pattern = source.slice(inline[0].length)
  }
  return new RegExp(pattern, [...flags].join(''))
}

/** Engine teardown noise that is not a defect of this project's scripts. */
const BENIGN_ERROR = /(resources still in use|RID allocations of type .* were leaked at exit)/

/** Run one fixture postcondition and judge it by exit code and forbidden output. */
function runPostcondition(fixture, item) {
  const result = execute(item.cmd[0], item.cmd.slice(1), {
    cwd: fixture.cwd,
    timeout: (item.timeout ?? 300) * 1000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const exitCode = result.status
  const forbidden = item.forbid_regex === undefined ? null : compileRegex(item.forbid_regex)
  const violations = forbidden === null
    ? []
    : (output.match(forbidden) ?? []).filter((line) => !BENIGN_ERROR.test(line))
  const ok = exitCode === item.expect_exit && violations.length === 0 && result.error === undefined
  const lines = output.split('\n')
  return {
    name: item.name,
    ok,
    exit: exitCode,
    expected_exit: item.expect_exit,
    forbidden_hits: [...new Set(violations)].slice(0, 5),
    error: result.error === undefined ? null : String(result.error.message ?? result.error),
    tail: lines.filter((line) => line.trim() !== '').slice(-6),
    // Godot prints engine teardown noise after the test summary, so the
    // Results line is not necessarily in the tail.
    results: lines.find((line) => /Results: \d+ passed, \d+ failed/.test(line)) ?? null,
    error_lines: lines
      .filter((line) => /(SCRIPT ERROR|Parse Error|No loader found|Failed to load|ERROR:|USER ERROR|FAIL |Results:|res:\/\/|game\/)/.test(line))
      .slice(0, 40),
  }
}

/** Every write path a recorded agent stream claims, relative to the project root. */
function streamWrites(streamsDir, cwd) {
  const writes = new Set()
  if (!existsSync(streamsDir)) return writes
  for (const name of readdirSync(streamsDir)) {
    if (!name.endsWith('.ndjson')) continue
    for (const line of readFileSync(join(streamsDir, name), 'utf8').split('\n')) {
      if (line.trim() === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type !== 'tool_call' || !['write', 'edit', 'apply_patch', 'str_replace_editor'].includes(event.tool)) continue
      const path = event.input?.file_path ?? event.input?.path ?? event.input?.target_file
      if (typeof path !== 'string' || path === '') continue
      const normalized = path.replace(/\\/g, '/')
      writes.add(/^[A-Za-z]:\//.test(normalized)
        ? normalized
        : `${cwd}/${normalized.replace(/^\.\//, '')}`)
    }
  }
  return writes
}

/** Ownership audit computed from the manifest, then cross-checked against streams. */
function auditOwnership({ units, events, streamsDir, cwd }) {
  const writes = events.filter((event) => event.event === 'file_write')
  const first = firstWriters(events)
  const outputs = units.units.flatMap((unit) => unit.outputs)
  const newFiles = outputs.filter((output) => output.op === 'create').map((output) => output.path)
  const workerNew = newFiles.filter((path) => first.get(path) === 'worker')
  const mainWrites = writes.filter((write) => write.actor === 'main')
  // R3 bounds how main produces M1's deliverables; repair writes are bounded by
  // the repair rounds instead, and every main write still needs a reason.
  const mainDeliverableWrites = mainWrites.filter((write) => !String(write.card_id ?? '').startsWith('R'))
  const mainFiles = new Set(mainDeliverableWrites.map((write) => write.path))
  const mainWithoutReason = mainWrites.filter((write) => typeof write.fallback_reason !== 'string' || write.fallback_reason === '')
  const coreFiles = [
    'game/scripts/autoload/GachaService.gd',
    'game/scripts/autoload/SaveManager.gd',
    'game/scripts/ui/HubView.gd',
    'game/scripts/ui/GachaView.gd',
    'game/scripts/ui/RosterView.gd',
    'game/scripts/ui/TeamView.gd',
  ]
  const coreNotWorker = coreFiles.filter((path) => first.get(path) !== 'worker')
  const dispatched = new Set(events
    .filter((event) => event.event === 'card_dispatched')
    .flatMap((event) => event.outputs ?? []))
  const undispatched = outputs.map((output) => output.path).filter((path) => !dispatched.has(path))
  const streamed = streamWrites(streamsDir, cwd)
  const manifestPaths = new Set(writes.map((write) => `${cwd}/${write.path}`))
  const inManifestNotStream = [...manifestPaths].filter((path) => !streamed.has(path))
  const inStreamNotManifest = [...streamed].filter((path) => !manifestPaths.has(path))

  const checks = [
    {
      name: 'worker_new_files',
      ok: workerNew.length >= MIN_WORKER_NEW_FILES,
      detail: `${workerNew.length}/${newFiles.length} new files first written by a worker (need ≥${MIN_WORKER_NEW_FILES})`,
    },
    {
      name: 'main_write_budget',
      ok: mainFiles.size <= MAX_MAIN_WRITES,
      detail: `${mainFiles.size} deliverable files touched by main (limit ${MAX_MAIN_WRITES}); ${mainWrites.length} main writes total incl. repairs`,
    },
    {
      name: 'main_fallback_reasons',
      ok: mainWithoutReason.length === 0,
      detail: `${mainWrites.length} main writes, ${mainWithoutReason.length} without fallback_reason`,
    },
    {
      name: 'core_logic_by_worker',
      ok: coreNotWorker.length === 0,
      detail: coreNotWorker.length === 0 ? 'all 6 core files first written by workers' : `not worker-first: ${coreNotWorker.join(', ')}`,
    },
    {
      name: 'dispatch_coverage',
      ok: undispatched.length === 0,
      detail: undispatched.length === 0
        ? `${outputs.length}/${outputs.length} outputs dispatched`
        : `never dispatched: ${undispatched.join(', ')}`,
    },
    {
      name: 'manifest_matches_streams',
      ok: inManifestNotStream.length === 0 && inStreamNotManifest.length === 0,
      detail: `manifest-only: ${inManifestNotStream.length}, stream-only: ${inStreamNotManifest.length}`,
    },
  ]
  return { checks, metrics: { workerNew: workerNew.length, newFiles: newFiles.length, mainFiles: mainFiles.size } }
}

/** Judge a headless test run's assertion counts as well as its exit code. */
function testCountCheck(postconditions) {
  const run = postconditions.find((item) => item.name === 'headless_tests_pass')
  if (run === undefined) {
    return {
      name: 'test_assertions',
      ok: false,
      detail: 'headless test run skipped: test_runner.gd lost its SceneTree entry point',
      error_lines: ['test run skipped: res://tests/test_runner.gd 必须 extends SceneTree + _initialize() 并用 quit() 结束'],
    }
  }
  const match = (run.results ?? run.tail.join('\n')).match(/Results: (\d+) passed, (\d+) failed/)
  if (match === null) {
    return {
      name: 'test_assertions',
      ok: false,
      detail: 'no Results line in test output',
      // A hung run still names the file, so the repair loop has a target.
      error_lines: ['test run produced no Results line: res://tests/test_runner.gd 必须 extends SceneTree + _initialize() 并用 quit() 结束'],
    }
  }
  const passed = Number(match[1])
  const failed = Number(match[2])
  const failing = run.error_lines.filter((line) => /(FAIL |USER ERROR)/.test(line)).slice(0, 10)
  return {
    name: 'test_assertions',
    ok: failed === 0 && passed >= MIN_TEST_PASSES,
    detail: `${passed} passed, ${failed} failed (need ≥${MIN_TEST_PASSES} passed, 0 failed)`,
    error_lines: failed === 0 && passed >= MIN_TEST_PASSES
      ? []
      : [`res://tests/test_runner.gd assertions: ${passed} passed, ${failed} failed`, ...failing],
  }
}

/**
 * A `.tscn` child's `parent` is a path from the scene root, so a parent that
 * names the root itself (or any path the file never declared) silently drops
 * the node — Godot only warns, and `$Name` in the view script then fails at
 * runtime. Read the file instead of the engine's warnings.
 */
function sceneStructureCheck(cwd) {
  const scenes = []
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
      else if (entry.name.endsWith('.tscn')) scenes.push(path)
    }
  }
  walk('game/scenes')
  const problems = []
  for (const scene of scenes) problems.push(...sceneTreeProblems(cwd, scene))
  return {
    name: 'scene_structure',
    ok: problems.length === 0,
    detail: problems.length === 0 ? `${scenes.length} scenes have resolvable node trees` : problems.slice(0, 3).join(' | '),
    error_lines: problems.slice(0, 8),
  }
}

/** The M0 skeleton's test entry point must survive every M1 change. */
function runnerShapeCheck(cwd) {
  const path = 'game/tests/test_runner.gd'
  let text = ''
  try {
    text = readFileSync(join(cwd, path), 'utf8')
  } catch {
    return { name: 'test_runner_shape', ok: false, detail: `${path} is missing`, error_lines: [`${path} is missing`] }
  }
  const problems = []
  if (!/^extends\s+SceneTree\b/m.test(text)) problems.push('缺少 extends SceneTree')
  if (!/func\s+_initialize\s*\(/.test(text)) problems.push('缺少 func _initialize()')
  if (!/\bquit\s*\(/.test(text)) problems.push('缺少 quit()')
  return {
    name: 'test_runner_shape',
    ok: problems.length === 0,
    detail: problems.length === 0 ? 'extends SceneTree + _initialize + quit kept' : problems.join('; '),
    error_lines: problems.length === 0 ? [] : [`res://tests/test_runner.gd 结构回退：${problems.join('; ')}`],
  }
}

/**
 * The union of every unit card's acceptance, re-run against the files as they
 * are now. A repair may not regress a card that was already accepted.
 */
function unitAcceptance({ units, fixture, cwd }) {
  const failures = []
  for (const unit of units.units) {
    const card = compileCard({ units, fixture, unitId: unit.id })
    for (const failure of runAcceptance(cwd, card)) failures.push(`${unit.id}: ${failure}`)
  }
  return {
    name: 'unit_acceptance',
    ok: failures.length === 0,
    detail: failures.length === 0 ? `all ${units.units.length} cards still hold` : `${failures.length} regressed: ${failures.slice(0, 3).join(' | ')}`,
    error_lines: failures.slice(0, 40),
  }
}

/**
 * Role separation: the main and the worker must be different model services,
 * and the served models must be the ones the run preflight observed. This is
 * the check that "two models" cannot pass by prompt alone.
 */
function roleSeparation(events) {
  const problems = []
  const steps = events.filter((event) => event.event === 'agent_step')
  const mainRoutes = new Set(steps.filter((step) => step.actor === 'main' && step.route).map((step) => step.route))
  const workerRoutes = new Set(steps.filter((step) => step.actor === 'worker' && step.route).map((step) => step.route))
  const identity = events.filter((event) => event.event === 'model_identity').at(-1)
  if (identity === undefined) problems.push('缺少 model_identity 预检事件')
  else if (!(identity.models ?? []).every((model) => model.ok === true)) problems.push('model_identity 预检未通过')
  if (mainRoutes.size !== 1) problems.push(`main 路由不唯一: ${[...mainRoutes].join(',') || '无'}`)
  if (workerRoutes.size !== 1) problems.push(`worker 路由不唯一: ${[...workerRoutes].join(',') || '无'}`)
  if (steps.filter((step) => step.actor === 'worker').length === 0) problems.push('没有 worker 步骤')
  const [mainRoute] = mainRoutes
  const [workerRoute] = workerRoutes
  if (mainRoute !== undefined && workerRoute !== undefined && mainRoute === workerRoute) {
    problems.push(`main 与 worker 共用同一路由 ${mainRoute}`)
  }
  return {
    name: 'role_separation',
    ok: problems.length === 0,
    detail: problems.length === 0 ? `main=${mainRoute} worker=${workerRoute}` : problems.join('; '),
    error_lines: [],
  }
}

/**
 * Run the whole gate.
 * @returns {{ok: boolean, postconditions: object[], ownership: {checks: object[], metrics: object}, report: string}}
 */
export function runVerification({ fixture, units, manifestFile, cwd, streamsDir }) {
  // A broken test entry point cannot produce a verdict, and waiting out its
  // timeout would cost minutes per round: report the shape failure instead.
  const shape = runnerShapeCheck(cwd)
  const postconditions = (fixture.postconditions ?? [])
    .filter((item) => shape.ok || item.name !== 'headless_tests_pass')
    .map((item) => runPostcondition(fixture, item))
  const events = readEvents(manifestFile)
  const ownership = auditOwnership({ units, events, streamsDir, cwd })
  const counts = testCountCheck(postconditions)
  const cards = unitAcceptance({ units, fixture, cwd })
  const checks = [
    ...postconditions.map((item) => ({
      name: item.name,
      ok: item.ok,
      detail: `exit=${item.exit}${item.forbidden_hits.length > 0 ? ` forbidden=${item.forbidden_hits.join('|')}` : ''}`,
      error_lines: item.ok ? [] : item.error_lines,
    })),
    counts,
    cards,
    shape,
    sceneStructureCheck(cwd),
    roleSeparation(events),
    ...ownership.checks,
  ]
  const ok = checks.every((check) => check.ok)
  const report = [
    `verify: ${ok ? 'PASS' : 'FAIL'}`,
    ...checks.map((check) => `  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`),
  ].join('\n')
  try {
    writeFileSync(join(dirname(manifestFile), 'verify.json'), `${JSON.stringify({ ranAt: new Date().toISOString(), ok, checks, postconditions, ownership }, null, 2)}\n`, 'utf8')
  } catch {
    // A missing report file never changes the verdict.
  }
  console.log(report)
  return { ok, postconditions, ownership, checks, report }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const slugIndex = argv.indexOf('--slug')
  const slug = slugIndex >= 0 ? argv[slugIndex + 1] : 'game-m1-hub-gacha'
  const fixture = loadFixture(ROOT, slug)
  const cwd = fixture.cwd.replace(/\\/g, '/')
  const runDir = fixture.artifacts_dir.replace(/\\/g, '/')
  const result = runVerification({
    root: ROOT,
    fixture,
    units: loadUnits(ROOT),
    manifestFile: join(runDir, 'manifest.jsonl'),
    cwd,
    streamsDir: join(runDir, 'streams'),
  })
  process.exitCode = result.ok ? 0 : 1
}
