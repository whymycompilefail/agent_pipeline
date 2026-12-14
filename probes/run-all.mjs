/**
 * Capability probe runner for the dsh pipeline.
 *
 * Runs five probes in order and prints a PASS/FAIL/BLOCKED table with the
 * evidence path for each one. P1–P4 execute the repository's own authoritative
 * vitest cases (no re-implemented semantics); P5 runs the local SSE timing and
 * cancellation probe.
 *
 * Usage: node probes/run-all.mjs [--only P3]
 *
 * Every step's raw stdout/stderr lands in probes/evidence/<probe>-<step>.log.
 */
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const EVIDENCE = join(HERE, 'evidence')
const HARNESS = join(HERE, '..', 'deepseek-harness')
const VITEST_ENTRY = join(HARNESS, 'node_modules', 'vitest', 'vitest.mjs')

/** Signatures that mean "the native addon was never built", not "the code is wrong". */
const NATIVE_MISSING = [
  'ERR_DLOPEN_FAILED',
  'NODE_MODULE_VERSION',
  'The specified module could not be found',
  'Cannot find module',
  'native/system',
  'build:native-system',
]

const probes = [
  {
    id: 'P1',
    capability: 'tool-subagent spawn 子级是 fresh context',
    staticNotes: [
      'deepseek-harness/packages/subagent/subagent-spawn-in-process/src/index.ts:46 — `readonly inheritsParentContext = false`',
      'deepseek-harness/packages/subagent/subagent-spawn-in-process/src/index.ts:4 — module doc: "its own session, own system prompt, zero parent context"',
    ],
    steps: [
      {
        kind: 'vitest',
        file: 'packages/subagent/subagent-spawn-in-process/tests/subagent-spawn-in-process.spec.ts',
        pattern: 'fresh child does NOT inherit',
        target: 'subagent-spawn-in-process.spec.ts:95 «a fresh child does NOT inherit the parent conversation (its log starts empty before the prompt)»',
      },
    ],
  },
  {
    id: 'P2',
    capability: '完成通知只带最终回答（摘要上行）',
    staticNotes: [
      'deepseek-harness/packages/subagent/subagent/src/continuation-messages.ts:152 — closing text is the only child content copied into the notice',
      'deepseek-harness/packages/subagent/subagent/src/continuation-messages.ts:106-129 — notice is one summary line + closing text, no transcript',
    ],
    steps: [
      {
        kind: 'vitest',
        file: 'packages/subagent/subagent/tests/continuation-messages.spec.ts',
        pattern: 'reports only the closing text',
        target: 'continuation-messages.spec.ts:41 «reports only the closing text with reasoning before the answer / a tool call after the answer»',
      },
      {
        kind: 'vitest',
        file: 'packages/subagent/subagent/tests/continuation-messages.spec.ts',
        pattern: 'records the exact',
        target: 'continuation-messages.spec.ts:14 «records the exact <stopReason> stop reason without changing model content»',
      },
    ],
  },
  {
    id: 'P3',
    capability: '子级 preset 限制工具集',
    staticNotes: [
      'deepseek-harness/packages/core/tools/src/contracts.ts:395 — ToolRestriction { allow?, deny? }',
      'deepseek-harness/packages/subagent/subagent/src/child-agent.ts:223 — applyChildOverrides → childCtx.tools.restrict(composition.toolFilter)',
    ],
    steps: [
      {
        kind: 'vitest',
        file: 'packages/subagent/subagent/tests/activation-presets.spec.ts',
        pattern: 'reaches the model with its parent',
        target: 'activation-presets.spec.ts:73 «reaches the model with its parent\'s preset tools» (child request tools === [\'preset_only\'])',
      },
      {
        kind: 'vitest',
        file: 'packages/subagent/tool-subagent/tests/preset-selection.spec.ts',
        pattern: 'hides preset delegation',
        target: 'preset-selection.spec.ts:307 «hides preset delegation from schemas, guidance, and execution» (agent restriction / inherited / selected historical filter)',
      },
    ],
  },
  {
    id: 'P4',
    capability: 'agent/pre-step 阻断某一步并记录原因',
    staticNotes: [
      'deepseek-harness/packages/core/agent/src/runtime-types.ts:139-146 — PreStepDecision = { kind: \'reject\' } | { kind: \'enter\', messages } (no free-text reason field)',
      'deepseek-harness/packages/core/agent/src/runtime-types.ts:351 — agent/pre-step waterfall signature',
    ],
    steps: [
      {
        kind: 'vitest',
        file: 'packages/core/agent-loop/tests/interception.spec.ts',
        pattern: 'reject closes the claimed prompt turn',
        target: 'interception.spec.ts:254 «reject closes the claimed prompt turn without a step or model call» (turn/end reason === {kind:\'blocked\'})',
      },
      {
        kind: 'vitest',
        file: 'packages/acp/acp/tests/turns.spec.ts',
        pattern: 'pre-step',
        target: 'turns.spec.ts:963 «a pre-step-rejected prompt settles instead of hanging» + :987 «rejects a prompt when pre-step fails inside its open turn»',
      },
    ],
  },
  {
    id: 'P5',
    capability: '流式逐 token 时间戳 + 中途 cancel',
    staticNotes: [
      'deepseek-harness/packages/llm/llm/src/types.ts:594 — GenerateOptions.signal?: AbortSignal',
      'deepseek-harness/packages/llm/llm/src/index.ts:284 — adapter contract; :281 requires implementations to honor options.signal',
      'deepseek-harness/packages/llm/llm/src/index.ts:78 — \'llm/stream\' waterfall over AsyncIterable<StreamChunk> (per-chunk interception, dispatched at :1162)',
      'deepseek-harness/packages/core/agent-loop/src/assistant-stream.ts:62 — { time: Date.now(), chunk } stamps every token; frame.time at :69',
      'deepseek-harness/packages/core/agent/src/runtime-types.ts:171 — AssistantStreamFrame chunk variant carries time + index',
      'deepseek-harness/packages/core/agent-loop/src/agent.ts:476 — emits agent/assistant-stream per frame',
    ],
    steps: [
      {
        kind: 'script',
        script: 'probe_stream_timing.mjs',
        target: 'probes/probe_stream_timing.mjs (per-token arrival timings, tokens/s, AbortController cancel, server-side truncation)',
      },
    ],
  },
]

function looksNativeMissing(output) {
  return NATIVE_MISSING.some((signature) => output.includes(signature))
}

function countResults(output) {
  // Strip ANSI so the summary lines parse the same way in every terminal.
  const plain = output.replace(/\u001B\[[0-9;]*m/g, '')
  const passed = plain.match(/Tests\s+(?:.*?\|\s*)?(\d+) passed/)
  const failed = plain.match(/(\d+) failed/)
  const skipped = plain.match(/Tests\s+.*?(\d+) skipped/)
  return {
    passed: passed === null ? 0 : Number(passed[1]),
    failed: failed === null ? 0 : Number(failed[1]),
    skipped: skipped === null ? 0 : Number(skipped[1]),
  }
}

function runVitest(step) {
  return spawnSync(
    process.execPath,
    [VITEST_ENTRY, 'run', step.file, '--config', 'vitest.config.ts', '-t', step.pattern],
    { cwd: HARNESS, encoding: 'utf8', timeout: 600_000, maxBuffer: 32 * 1024 * 1024 },
  )
}

function buildNative() {
  return spawnSync('pnpm', ['run', 'build:native-system'], {
    cwd: HARNESS, encoding: 'utf8', timeout: 900_000, shell: true, maxBuffer: 32 * 1024 * 1024,
  })
}

const results = []
let nativeBuildAttempted = false

async function runStep(probe, step) {
  const slug = (text) => text.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()
  const label = step.kind === 'script'
    ? step.script.replace(/\.mjs$/, '')
    : `${step.file.split('/').at(-1).replace(/\.spec\.ts$/, '')}--${slug(step.pattern)}`
  const logPath = join(EVIDENCE, `${probe.id}-${step.kind}-${label}.log`)

  if (step.kind === 'script') {
    const run = spawnSync(process.execPath, [join(HERE, step.script)], { cwd: HERE, encoding: 'utf8', timeout: 300_000 })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    await writeFile(logPath, output, 'utf8')
    return {
      status: run.status === 0 ? 'PASS' : 'FAIL',
      detail: run.status === 0 ? 'all checks passed' : `script exited ${run.status}`,
      log: logPath,
      output,
    }
  }

  let run = runVitest(step)
  let output = `${run.stdout ?? ''}${run.stderr ?? ''}`
  let note = ''

  if (run.status !== 0 && looksNativeMissing(output)) {
    if (!nativeBuildAttempted) {
      nativeBuildAttempted = true
      const build = buildNative()
      note = `native build attempted: pnpm run build:native-system → exit ${build.status}`
      await writeFile(join(EVIDENCE, 'native-build.log'), `${build.stdout ?? ''}${build.stderr ?? ''}`, 'utf8')
      run = runVitest(step)
      output = `${run.stdout ?? ''}${run.stderr ?? ''}${note}`
    } else {
      note = 'native build already attempted once'
    }
  }

  const counts = countResults(output)
  const finalOutput = `${output}\n\n[pinned] ${step.target}\n[log] ${logPath}\n`
  await writeFile(logPath, finalOutput, 'utf8')

  let status
  if (run.status === 0 && counts.failed === 0 && counts.passed > 0) status = 'PASS'
  else if (run.status === 0 && counts.passed === 0) status = 'FAIL' // pattern drifted: nothing was executed
  else if (run.error !== undefined || looksNativeMissing(output)) status = 'BLOCKED'
  else status = 'FAIL'

  return {
    status,
    detail: status === 'PASS'
      ? `${counts.passed} test(s) passed`
      : counts.passed === 0 && run.status === 0
        ? `testNamePattern matched no test (${counts.skipped} skipped) — the spec title drifted; nothing was executed`
        : `${counts.failed} failed, ${counts.passed} passed${note === '' ? '' : ` (${note})`}`,
    log: logPath,
    output,
  }
}

async function main() {
  await mkdir(EVIDENCE, { recursive: true })
  const onlyArg = process.argv.indexOf('--only')
  const only = onlyArg === -1 ? undefined : process.argv[onlyArg + 1]?.toUpperCase()

  for (const probe of probes) {
    if (only !== undefined && probe.id !== only) continue
    const stepResults = []
    for (const step of probe.steps) {
      const result = await runStep(probe, step)
      stepResults.push({ step, ...result })
      console.log(`  ${probe.id} ${result.status} — ${step.target}`)
      // A failed P-probe stops its remaining steps: the table needs one verdict.
      if (result.status !== 'PASS') break
    }
    const status = stepResults.every((r) => r.status === 'PASS')
      ? 'PASS'
      : stepResults.some((r) => r.status === 'BLOCKED') ? 'BLOCKED' : 'FAIL'
    results.push({ probe, status, steps: stepResults })
  }

  const stamp = new Date().toISOString()
  const summaryPath = join(EVIDENCE, 'run-all.json')
  await writeFile(summaryPath, `${JSON.stringify({
    ranAt: stamp,
    node: process.version,
    harness: HARNESS,
    results: results.map(({ probe, status, steps }) => ({
      id: probe.id,
      capability: probe.capability,
      status,
      staticNotes: probe.staticNotes,
      steps: steps.map(({ step, status: stepStatus, detail, log }) => ({
        target: step.target, status: stepStatus, detail, log,
      })),
    })),
  }, null, 2)}\n`, 'utf8')

  // Pad by display width: CJK glyphs occupy two terminal columns.
  const displayWidth = (text) => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 2 : 1), 0)
  const pad = (text, len) => text + ' '.repeat(Math.max(0, len - displayWidth(text)))
  const rows = [
    ['探针', '能力', '结果', '证据'],
    ...results.map(({ probe, status, steps }) => [
      probe.id,
      probe.capability,
      status,
      steps.map((s) => s.log.replace(`${HERE}\\`, '')).join(' + '),
    ]),
  ]
  const widths = [5, 42, 8, 70]
  const table = rows
    .map((row) => row.map((cell, c) => pad(cell, widths[c])).join(' | '))
    .map((line, i) => (i === 1 ? `${line}\n${'-'.repeat(line.length)}` : line))
    .join('\n')

  const report = [
    '',
    '=== dsh capability probes ===',
    table,
    '',
    'P5 hooks (AbortSignal / per-token timing) found in dsh:',
    ...probes.find((p) => p.id === 'P5').staticNotes.map((note) => `  - ${note}`),
    '',
    `evidence dir: ${EVIDENCE}`,
    `summary json: ${summaryPath}`,
  ].join('\n')
  await writeFile(join(EVIDENCE, 'run-all.log'), `${report}\n`, 'utf8')
  console.log(report)

  const failed = results.filter((r) => r.status === 'FAIL')
  const blocked = results.filter((r) => r.status === 'BLOCKED')
  if (failed.length > 0) process.exitCode = 1
  else if (blocked.length > 0) process.exitCode = 2
}

await main()
