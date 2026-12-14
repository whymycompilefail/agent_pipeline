/**
 * The pipeline's only card outlet: `create_task_card`.
 *
 * The main model chooses which unit to dispatch; this tool resolves the
 * contract text, outputs, acceptance and context from the frozen unit graph and
 * fixture, validates the result against the card schema, records `card_created`
 * in the run manifest, and returns a compact receipt. A card that breaks the
 * schema or the dependency order is rejected before it exists.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'pipeline-task-card'
export const inject = ['tools']

export async function apply(ctx) {
  const root = process.env.PIPELINE_ROOT
  const runDir = process.env.PIPELINE_RUN_DIR
  const slug = process.env.PIPELINE_SLUG ?? 'game-m1-hub-gacha'
  if (root === undefined || runDir === undefined) {
    throw new Error('pipeline-task-card needs PIPELINE_ROOT and PIPELINE_RUN_DIR')
  }
  const card = await import(pathToFileURL(join(root, 'pipeline', 'lib', 'card.mjs')).href)
  const manifest = await import(pathToFileURL(join(root, 'pipeline', 'lib', 'manifest.mjs')).href)
  const { defineTool } = await import('@deepseek-ai/dsh-tools')

  const units = card.loadUnits(root)
  const fixture = card.loadFixture(root, slug)
  const manifestFile = join(runDir, 'manifest.jsonl')
  const cardsDir = join(runDir, 'cards')
  const accepted = () => manifest.acceptedUnits(manifest.readEvents(manifestFile))

  ctx.tools.register(defineTool({
    name: 'create_task_card',
    description: 'Dispatch exactly one ready unit as a task card. Call this once per turn. It fails when the unit is unknown, already accepted, or still blocked by an unfinished dependency.',
    parameters: {
      unit: {
        type: 'string',
        required: true,
        description: 'Unit id from the unit table, for example U03.',
      },
      focus: {
        type: 'string',
        description: 'Optional one-sentence focus for this card, at most 200 characters.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(args) {
      const done = accepted()
      if (done.has(args.unit)) {
        throw new Error(`unit ${args.unit} is already accepted; pick a ready unit`)
      }
      const unit = units.units.find((candidate) => candidate.id === args.unit)
      if (unit === undefined) {
        throw new Error(`unknown unit ${JSON.stringify(args.unit)}; units: ${units.units.map((u) => u.id).join(', ')}`)
      }
      const missing = unit.deps.filter((dep) => !done.has(dep))
      if (missing.length > 0) {
        const ready = card.readyUnits(units.units, done).map((candidate) => candidate.id).join(', ')
        throw new Error(`unit ${args.unit} still needs ${missing.join(', ')}; ready units: ${ready}`)
      }
      const compiled = card.compileCard({ units, fixture, unitId: args.unit, focus: args.focus })
      mkdirSync(cardsDir, { recursive: true })
      writeFileSync(join(cardsDir, `${compiled.card_id}.json`), `${JSON.stringify(compiled, null, 2)}\n`, 'utf8')
      manifest.appendEvent(manifestFile, {
        event: 'card_created',
        actor: 'main',
        card_id: compiled.card_id,
        model_tier: compiled.model_tier,
        goal: compiled.goal,
        outputs: compiled.outputs.map((output) => output.path),
      })
      return JSON.stringify({
        card_id: compiled.card_id,
        outputs: compiled.outputs.map((output) => output.path),
        acceptance_items: compiled.acceptance.length,
        contract_signatures: compiled.contract.signatures.length,
        message: 'card created and queued for worker dispatch',
      })
    },
  }))
}
