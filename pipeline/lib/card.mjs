/**
 * Card compilation and prompt rendering.
 *
 * The authoritative task graph lives in `specs/m1-units.json`; the contract
 * text is copied verbatim out of the fixture's M1 prompt (`tasks/<slug>.json`)
 * so no model ever paraphrases it. The pipeline plugin and the orchestrator
 * share this module, which is why it takes explicit roots instead of globals.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CARD_VERSION = 1
const MAX_CONTEXT_FILES = 4
const ACCEPTANCE_TYPES = new Set([
  'file_exists',
  'min_lines',
  'regex_present',
  'no_forbidden_pattern',
  'json_equals',
  'parses',
  'scene_tree_resolves',
])

/** Load the unit graph for a slug. */
export function loadUnits(root) {
  return JSON.parse(readFileSync(join(root, 'specs', 'm1-units.json'), 'utf8'))
}

/** Load the fixture that carries the M1 contract prompt. */
export function loadFixture(root, slug) {
  return JSON.parse(readFileSync(join(root, 'tasks', `${slug}.json`), 'utf8'))
}

/** Unit ids whose dependency set is fully satisfied by `accepted`. */
export function readyUnits(units, accepted) {
  return units.filter((unit) => !accepted.has(unit.id)
    && unit.deps.every((dep) => accepted.has(dep)))
}

/**
 * Cut one heading section out of the fixture prompt. The heading may carry a
 * trailing qualifier (`### GameState（autoload，…）`), so it matches on a word
 * boundary; the section ends at the next heading of the same or a higher level,
 * so `### Hub` stops at `### Gacha` and `## 数据` stops at `## 测试`.
 */
export function extractSection(prompt, heading) {
  const name = heading.replace(/^#+\s*/, '')
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^(#{1,6})\\s+${escaped}(?![A-Za-z0-9_])`)
  const lines = prompt.split(/\r?\n/)
  const start = lines.findIndex((line) => pattern.test(line.trim()))
  if (start < 0) throw new Error(`fixture prompt has no heading ${JSON.stringify(heading)}`)
  const level = lines[start].trim().match(/^#+/)[0].length
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    const next = lines[index].match(/^(#{1,6})\s/)
    if (next !== null && next[1].length <= level) {
      end = index
      break
    }
  }
  return lines.slice(start + 1, end).join('\n').trim()
}

/** Resolve a unit's `contract_ref` (`tasks/<slug>.json#Hub`) to its section text. */
function sectionFor(prompt, contractRef) {
  const name = contractRef.split('#')[1]
  if (name === undefined || name === '') throw new Error(`bad contract_ref ${JSON.stringify(contractRef)}`)
  return extractSection(prompt, name)
}

/** Contract lines that name a signature, in fixture order. */
function signatureLines(section) {
  return section
    .split(/\r?\n/)
    .filter((line) => /^-\s+func\s/.test(line.trim()))
    .map((line) => line.trim().replace(/^-\s+/, ''))
}

/** Everything else in the section is a rule: bullets and numbered steps kept verbatim. */
function ruleLines(section, signatures) {
  const signatureSet = new Set(signatures)
  return section
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !signatureSet.has(line.replace(/^-\s+/, '')))
}

/** The fixture's hard constraints apply to every card. */
function hardConstraints(prompt) {
  return extractSection(prompt, '## 硬性约束')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2))
}

/**
 * Compile one unit into a card. Contract text, acceptance and outputs are
 * resolved from the frozen inputs; the model only picks the unit and may add a
 * one-sentence focus.
 */
export function compileCard({ units, fixture, unitId, focus }) {
  const prompt = fixture.agent.prompt
  const unit = units.units.find((candidate) => candidate.id === unitId)
  if (unit === undefined) {
    throw new Error(`unknown unit ${JSON.stringify(unitId)}; units: ${units.units.map((u) => u.id).join(', ')}`)
  }
  const section = sectionFor(prompt, unit.contract_ref)
  const signatures = signatureLines(section)
  const constraints = hardConstraints(prompt)
  const bulletLines = section
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2))
  // Non-code units (data, tests) have no `func` lines; their contract is the
  // bullet list itself, kept verbatim so nothing is paraphrased.
  const fallbackSignatures = signatures.length > 0
    ? signatures
    : bulletLines.length > 0
      ? bulletLines.slice(0, 6)
      : [section.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? section]
  const rules = ruleLines(section, fallbackSignatures)
  const forbidden = [
    ...constraints,
    `禁止写入或修改 ${unit.outputs.map((output) => output.path).join('、')} 以外的任何文件`,
  ]
  const card = {
    card_version: CARD_VERSION,
    card_id: unit.id,
    goal: (focus ?? unit.goal).slice(0, 200),
    outputs: unit.outputs.map((output) => ({ path: output.path, op: output.op })),
    contract: {
      signatures: fallbackSignatures,
      rules: rules.length > 0 ? rules : [section],
    },
    context_files: (unit.context_files ?? []).slice(0, MAX_CONTEXT_FILES),
    acceptance: [
      ...unit.acceptance,
      // Every GDScript output must at least parse in Godot before the card counts.
      ...unit.outputs
        .map((output) => output.path)
        .filter((path) => path.endsWith('.gd'))
        .map((path) => ({ type: 'parses', path })),
    ],
    model_tier: unit.model_tier,
    max_steps: unit.outputs.length > 1 ? 3 : 2,
    timeout_s: unit.model_tier === 'small' ? 900 : 2400,
    forbidden,
  }
  validateCard(card)
  return card
}

/** Fail-loud free validation of the card contract in `specs/card.schema.json`. */
export function validateCard(card) {
  const fail = (message) => { throw new Error(`card schema: ${message}`) }
  const isText = (value, min = 1, max = Number.POSITIVE_INFINITY) =>
    typeof value === 'string' && value.length >= min && value.length <= max
  if (card.card_version !== CARD_VERSION) fail('card_version must be 1')
  if (!isText(card.card_id) || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(card.card_id)) fail('card_id pattern')
  if (!isText(card.goal, 1, 200)) fail('goal must be 1..200 characters')
  if (!Array.isArray(card.outputs) || card.outputs.length < 1 || card.outputs.length > 2) fail('outputs must have 1..2 items')
  for (const output of card.outputs) {
    if (!isText(output.path)) fail('output path')
    if (!['create', 'modify'].includes(output.op)) fail(`output op ${output.op}`)
  }
  if (!isText(card.contract?.signatures?.[0])) fail('contract.signatures needs at least one entry')
  if (!isText(card.contract?.rules?.[0])) fail('contract.rules needs at least one entry')
  if (!Array.isArray(card.context_files) || card.context_files.length > MAX_CONTEXT_FILES) fail('context_files max 4')
  for (const file of card.context_files) if (!isText(file)) fail('context file name')
  if (!Array.isArray(card.acceptance) || card.acceptance.length === 0) fail('acceptance needs at least one item')
  for (const check of card.acceptance) {
    if (!ACCEPTANCE_TYPES.has(check.type)) fail(`acceptance type ${check.type}`)
    if (check.type !== 'json_equals' && !isText(check.path)) fail(`${check.type} needs path`)
    if (check.type === 'min_lines' && !(Number.isInteger(check.min) && check.min >= 1)) fail('min_lines needs integer min')
    if ((check.type === 'regex_present' || check.type === 'no_forbidden_pattern') && !isText(check.pattern)) fail(`${check.type} needs pattern`)
    if (check.type === 'json_equals' && (!isText(check.path) || !isText(check.json_path))) fail('json_equals needs path and json_path')
    if (check.type === 'json_equals' && !('value' in check)) fail('json_equals needs value')
    if (check.type === 'parses' && !isText(check.path)) fail('parses needs path')
  }
  if (!['small', 'medium', 'large'].includes(card.model_tier)) fail('model_tier')
  if (!(Number.isInteger(card.max_steps) && card.max_steps >= 1 && card.max_steps <= 3)) fail('max_steps 1..3')
  if (!(Number.isInteger(card.timeout_s) && card.timeout_s >= 60 && card.timeout_s <= 3600)) fail('timeout_s 60..3600')
  if (!Array.isArray(card.forbidden) || card.forbidden.length === 0) fail('forbidden needs at least one item')
  return card
}

const PROTOCOL = `你不是聊天模型。禁止输出计划、解释、代码块。

规则：
1. 第一步必须调用工具，不得先用自然语言回答。
2. 只写 outputs 列出的文件；禁止读写 context_files 之外的文件。
3. 写完立即结束，不要复查其它文件。
4. 成功只回复：DONE
5. 无法完成只回复：BLOCKED: <一行原因>`

/** Human and model readable acceptance lines. */
function acceptanceLines(card) {
  return card.acceptance.map((check) => {
    if (check.type === 'file_exists') return `- ${check.path} 存在且非空`
    if (check.type === 'min_lines') return `- ${check.path} 至少 ${check.min} 行`
    if (check.type === 'regex_present') return `- ${check.path} 必须命中正则 ${check.pattern}`
    if (check.type === 'no_forbidden_pattern') return `- ${check.path} 不得命中正则 ${check.pattern}`
    if (check.type === 'json_equals') return `- ${check.path} 的 ${check.json_path} 必须都等于 ${JSON.stringify(check.value)}`
    if (check.type === 'parses') return `- ${check.path} 必须能被 Godot 解析通过（--check-only 无 SCRIPT ERROR）`
    return `- ${check.type}`
  })
}

/** Render the worker prompt for a compiled card (protocol §3.3 included). */
export function renderWorkerPrompt(card, cwd) {
  const outputs = card.outputs.map((output) => `- ${output.path}（${output.op === 'create' ? '新建' : '修改'}）`)
  const context = card.context_files.length > 0 ? card.context_files.map((file) => `- ${file}`) : ['- 无']
  return [
    PROTOCOL,
    '',
    '## 目标',
    card.goal,
    '',
    '## 输出文件（只允许写这些）',
    ...outputs,
    '',
    '## 接口契约（逐字，禁止改写）',
    ...card.contract.signatures.map((line) => `- ${line}`),
    '',
    '## 行为要求（逐条实现）',
    ...card.contract.rules.map((line) => `- ${line}`),
    '',
    '## 可以读取的上下文文件',
    ...context,
    '',
    '## 验收（写完后自检）',
    ...acceptanceLines(card),
    '',
    '## 禁止',
    ...card.forbidden.map((line) => `- ${line}`),
    '',
    `工作目录：${cwd}。直接调用 write/edit 工具写文件，不要先解释。`,
    '单个文件目标 200 行以内；实现要短，不要用注释或重复说明凑长度。',
  ].join('\n')
}

/** Render the orchestrator's scheduling prompt for the main model. */
export function renderMainPrompt({ units, accepted, lastReceipt }) {
  const rows = units.units.map((unit) => {
    const missing = unit.deps.filter((dep) => !accepted.has(dep))
    const state = accepted.has(unit.id) ? 'accepted' : missing.length === 0 ? 'ready' : `blocked(${missing.join(',')})`
    const outputs = unit.outputs.map((output) => output.path).join(' + ')
    return `- ${unit.id} [${state}] ${outputs}`
  })
  return [
    PROTOCOL,
    '',
    '你是流水线主编。每次只做一件事：为下一个 ready 单元调用 create_task_card 发卡。',
    '不要写文件，不要解释，不要一次发多张卡。',
    '',
    '## 单元表',
    ...rows,
    '',
    '## 上一步回执',
    lastReceipt === undefined ? '- 无' : `- ${lastReceipt}`,
    '',
    '现在调用 create_task_card，unit 取一个 ready 单元。',
  ].join('\n')
}

/**
 * Compile a repair card from a failed global check. Unlike unit cards these are
 * not derived from the unit graph: the orchestrator builds them from the
 * verifier's own output, and the only acceptance that matters is the re-run of
 * the global gate.
 */
export function compileRepairCard({ round, index, file, errorLines, unitCard }) {
  const rules = [
    `只修 ${file} 里导致报错的部分，不要重写整个文件。`,
    '保留已经通过的断言与既有函数，不要删除对外签名。',
    '禁止通过删除引用、函数、断言或节点来消除报错。',
    '改完立即结束，不要运行 Godot，也不要改别的文件。',
  ]
  if (errorLines.some((line) => /with value of type 'Array'/.test(line))) {
    rules.push('typed 数组（如 `Array[Dictionary]`）不接受测试里的无类型字面量 `[]`：字段声明改成 `var roster: Array = []`，不要在 `Array` 后面再加元素类型。')
  }
  if (file.endsWith('.gd')) {
    rules.push('资源路径必须写 `res://...`：`res://` 根就是 game/ 目录，`res://game/data/x.json` 打不开（`FileAccess.open` 返回 null，随后 `.get_as_text()` 空指针），正确是 `res://data/x.json`。')
  }
  if (file.endsWith('tests/test_runner.gd')) {
    rules.push('该文件必须保持 `extends SceneTree` + `func _initialize()` 结构，用 quit() 结束；不得改成 Node 或 _ready()。')
    rules.push('SceneTree 不是 Node：它没有 `get_node()`，也不能用 `@onready`。把每处 `get_node(...)` 改成 `root.get_node(...)`：`get_node("/root/GameState")` → `root.get_node("/root/GameState")`，`get_node("GachaService")` → `root.get_node("GachaService")`。')
    rules.push('删掉所有 `@onready` 前缀：`@onready var X = root.get_node(...)` 改成普通 `var X = ...`。')
    rules.push('成员变量只声明不赋值（`var GameState`），声明处赋值拿不到 autoload。')
    rules.push('`_initialize()` 里也看不到 autoload：此时场景树还没激活，`root.get_node("/root/X")` 会报 `Can\'t use get_node() with absolute paths from outside the active scene tree`，`root.has_node("/root/X")` 返回 false（已用探针实测）。')
    rules.push('正确写法：`func _initialize() -> void:` 里只写 `process_frame.connect(_run, CONNECT_ONE_SHOT)`；在 `func _run() -> void:` 里先 `GameState = root.get_node("/root/GameState")`，跑完所有断言再 `quit(失败数)`。')
    rules.push('只做这一处替换：195 条既有断言与 8 条新增断言逐字保留，不许删断言、不许改期望值、不许改断言顺序。')
  }
  if (file.endsWith('scenes/main/Main.tscn')) {
    rules.push('Godot 的 res:// 根就是 game/ 目录：子场景路径写 res://scenes/hub/Hub.tscn，不要写 res://game/scenes/...。')
    rules.push('子场景必须用 `[node name="Hub" parent="." instance=ExtResource("2_hub")]` 这种实例化写法；不要给普通 Node 写自定义属性。')
  } else if (/^game\/scenes\/[a-z]+\/\w+\.tscn$/.test(file) && !file.includes('/main/')) {
    const page = file.split('/')[2]
    const view = `res://scripts/ui/${page.charAt(0).toUpperCase()}${page.slice(1)}View.gd`
    rules.push(`页面场景必须是合法 .tscn；最小模板（可加子节点，但不要写不存在的标签）：[gd_scene format=3] / [ext_resource type="Script" path="${view}" id="1_view"] / [node name="${page}" type="Control"] / script = ExtResource("1_view")。`)
    rules.push('合法标签只有 gd_scene / ext_resource / sub_resource / connection / node / editable；不要出现 subforest 之类的标签。')
    rules.push('`[gd_scene` 行只能写 `[gd_scene format=3]`，不要带 type；根节点行不许出现 parent 属性（根节点没有父节点）。')
    rules.push('`parent` 是**从根到父节点的完整路径，不含根节点自己的名字**：根的直接子节点写 `parent="."`；根的孙子写 `parent="Panel"`；再深一层写 `parent="Panel/PullArea"`。')
    rules.push('写短了也会丢节点：`[node name="SinglePull" parent="PullArea"]` 错，因为 PullArea 在 Panel 下面，正确是 `parent="Panel/PullArea"`。')
    rules.push('契约里每条 `parent="X" 在文件里不存在（… 应为 "Y"）` 都要改：把该行的 parent 换成 Y，一条都不能漏。')
  }
  // This file's own complaints first: merging them behind other files' errors
  // and truncating left the worker fixing only part of the list.
  const ownLines = errorLines.filter((line) => line.includes(file))
  const otherLines = errorLines.filter((line) => !line.includes(file))
  const signatures = [...ownLines, ...otherLines, ...(unitCard?.contract.signatures ?? [])].slice(0, 12)
  const unitRules = unitCard?.contract.rules ?? []
  // A repair card normally accepts on "file still exists", which a no-op run
  // also satisfies; these extra checks make the card prove it changed what the
  // verifier complained about.
  const acceptance = [{ type: 'file_exists', path: file }]
  if (file.endsWith('.gd')) acceptance.push({ type: 'parses', path: file })
  if (file.endsWith('.gd')) acceptance.push({ type: 'no_forbidden_pattern', path: file, pattern: 'res://game/' })
  if (file.endsWith('.tscn')) acceptance.push({ type: 'scene_tree_resolves', path: file })
  if (file.endsWith('tests/test_runner.gd')) {
    acceptance.push({ type: 'no_forbidden_pattern', path: file, pattern: '@onready' })
    acceptance.push({ type: 'regex_present', path: file, pattern: 'root\\.get_node\\(' })
    acceptance.push({ type: 'no_forbidden_pattern', path: file, pattern: '^var\\s+\\w+\\s*=\\s*root\\.get_node' })
    acceptance.push({ type: 'regex_present', path: file, pattern: 'process_frame\\.connect\\(' })
  }
  const card = {
    card_version: CARD_VERSION,
    card_id: `R${round}-${index}`,
    goal: `修复全局验收失败：${(errorLines[0] ?? '见契约').slice(0, 100)}`,
    outputs: [{ path: file, op: 'modify' }],
    contract: {
      signatures,
      rules: [...rules, ...unitRules.slice(0, 12)],
    },
    context_files: [...new Set([file, ...(unitCard?.context_files ?? [])])].slice(0, 4),
    acceptance,
    model_tier: 'large',
    max_steps: 3,
    timeout_s: 2400,
    forbidden: ['禁止修改未列出的文件', ...['禁止运行 Godot 命令']],
  }
  validateCard(card)
  return card
}

/** Render the fallback prompt: the main model writes the files itself (R3). */
export function renderFallbackPrompt(card, failures) {
  return [
    PROTOCOL,
    '',
    'worker 未能完成这个任务，你现在兜底直接写文件。',
    '',
    '## 目标',
    card.goal,
    '',
    '## 输出文件（只允许写这些）',
    ...card.outputs.map((output) => `- ${output.path}（${output.op === 'create' ? '新建' : '修改'}）`),
    '',
    '## 接口契约（逐字，禁止改写）',
    ...card.contract.signatures.map((line) => `- ${line}`),
    '',
    '## 行为要求（逐条实现）',
    ...card.contract.rules.map((line) => `- ${line}`),
    '',
    '## 可以读取的上下文文件',
    ...(card.context_files.length > 0 ? card.context_files.map((file) => `- ${file}`) : ['- 无']),
    '',
    '## 上次失败原因',
    ...(failures.length > 0 ? failures.map((line) => `- ${line}`) : ['- 未知']),
    '',
    '直接调用 write/edit 工具写文件。',
  ].join('\n')
}
