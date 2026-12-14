/**
 * Mechanical card acceptance. These checks answer one question only — "did
 * this card land what it promised" — against real files in the project root.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

function readText(root, path) {
  return readFileSync(join(root, path), 'utf8')
}

/**
 * A `.tscn` child's `parent` is a path from the scene root, so a parent naming
 * the root itself (or any path the file never declared) silently drops the node
 * — Godot only warns, and the view script's `$Name` then fails at runtime.
 */
export function sceneTreeProblems(root, path) {
  const problems = []
  const declared = new Set(['.'])
  const byName = new Map()
  let roots = 0
  const lines = readText(root, path).split('\n')
  for (const [index, line] of lines.entries()) {
    const header = line.match(/^\[node\s+name="([^"]+)"([^\]]*)\]/)
    if (header === null) continue
    const [, name, rest] = header
    const parent = rest.match(/\bparent="([^"]*)"/)
    if (parent === null) {
      roots += 1
      if (roots > 1) problems.push(`${path}:${index + 1} 只能有一个根节点，"${name}" 是第二个根`)
      continue
    }
    const target = parent[1]
    if (!declared.has(target)) {
      const suggestion = byName.get(target)
      const hint = suggestion === undefined ? '直接子节点写 "."' : `应为 "${suggestion}"`
      problems.push(`${path}:${index + 1} "${name}" 的 parent="${target}" 在文件里不存在（parent 是从根开始的完整路径，${hint}）`)
      continue
    }
    const full = target === '.' ? name : `${target}/${name}`
    declared.add(full)
    if (!byName.has(name)) byName.set(name, full)
  }
  return problems
}

/** All values reachable under `$..key` (the only JSONPath form cards use). */
function deepValues(node, key, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) deepValues(item, key, out)
  } else if (node !== null && typeof node === 'object') {
    for (const [name, value] of Object.entries(node)) {
      if (name === key) out.push(value)
      deepValues(value, key, out)
    }
  }
  return out
}

function jsonEquals(root, check) {
  const path = Array.isArray(check.json_path) ? check.json_path.join('.') : check.json_path
  const document = JSON.parse(readText(root, check.path))
  if (path.startsWith('$..')) {
    const values = deepValues(document, path.slice(3))
    if (values.length === 0) return `json_equals: ${check.path} has no ${path.slice(3)}`
    const bad = values.filter((value) => value !== check.value)
    return bad.length === 0 ? null : `json_equals: ${bad.length}/${values.length} values of ${path.slice(3)} are ${JSON.stringify(bad.slice(0, 3))}, want ${JSON.stringify(check.value)}`
  }
  const segments = path.replace(/^\$\.?/, '').split('.').filter((segment) => segment !== '')
  let cursor = document
  for (const segment of segments) {
    if (cursor === null || typeof cursor !== 'object') return `json_equals: ${path} is not reachable in ${check.path}`
    cursor = cursor[segment]
  }
  return cursor === check.value ? null : `json_equals: ${path} is ${JSON.stringify(cursor)}, want ${JSON.stringify(check.value)}`
}

/**
 * Ask Godot to parse one script without running it. This is the cheapest way to
 * stop a card from "landing" a file that cannot even compile.
 *
 * `--check-only` compiles the script before the project's autoload singletons
 * are registered, so "Identifier not found: EventBus" is a checker artifact, not
 * a defect: those names are read from project.godot and exempted.
 */
function parses(root, check) {
  const godot = process.env.GODOT_BIN ?? 'D:/tools/godot/godot.cmd'
  const resource = `res://${check.path.replace(/^game\//, '')}`
  let autoloads = new Set()
  try {
    const projectFile = readText(root, 'game/project.godot')
    for (const line of projectFile.split('\n')) {
      const match = line.match(/^([A-Za-z_]\w*)\s*=\s*"/)
      if (match !== null) autoloads.add(match[1])
    }
  } catch {
    autoloads = new Set()
  }
  const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `${godot} --headless --path game --check-only --script ${resource}`], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  })
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const problems = output
    .split('\n')
    .filter((line) => /(SCRIPT ERROR|Parse Error|Compile Error)/.test(line))
    .filter((line) => {
      const missing = line.match(/Identifier not found: ([A-Za-z_]\w*)/)
      return missing === null || !autoloads.has(missing[1])
    })
    .slice(0, 3)
  if (result.error !== undefined) {
    return `parses: ${check.path} 无法运行 Godot 解析检查（${String(result.error.message ?? result.error).slice(0, 120)}）`
  }
  if (problems.length === 0) return null
  return `parses: ${check.path} 无法通过 Godot 解析（${problems[0].trim().slice(0, 160)}）`
}

/** Run one acceptance item; returns null when it holds or a failure sentence. */
export function runCheck(root, check) {
  const target = check.path === undefined ? undefined : join(root, check.path)
  const exists = target !== undefined && existsSync(target)
  switch (check.type) {
    case 'file_exists':
      if (!exists) return `file_exists: ${check.path} is missing`
      return statSync(target).size > 0 ? null : `file_exists: ${check.path} is empty`
    case 'min_lines': {
      if (!exists) return `min_lines: ${check.path} is missing`
      const lines = readText(root, check.path).split('\n').length
      return lines >= check.min ? null : `min_lines: ${check.path} has ${lines} lines, want ${check.min}`
    }
    case 'regex_present': {
      if (!exists) return `regex_present: ${check.path} is missing`
      const pattern = new RegExp(check.pattern, 'm')
      return pattern.test(readText(root, check.path)) ? null : `regex_present: ${check.path} does not match ${check.pattern}`
    }
    case 'no_forbidden_pattern': {
      if (!exists) return `no_forbidden_pattern: ${check.path} is missing`
      const pattern = new RegExp(check.pattern, 'm')
      return pattern.test(readText(root, check.path)) ? `no_forbidden_pattern: ${check.path} matches ${check.pattern}` : null
    }
    case 'json_equals':
      return jsonEquals(root, check)
    case 'parses':
      return parses(root, check)
    case 'scene_tree_resolves': {
      if (!exists) return `scene_tree_resolves: ${check.path} is missing`
      const problems = sceneTreeProblems(root, check.path)
      return problems.length === 0 ? null : problems[0]
    }
    default:
      return `unknown acceptance type ${check.type}`
  }
}

/** Every failing acceptance sentence for a card. */
export function runAcceptance(root, card) {
  const failures = []
  for (const check of card.acceptance) {
    const failure = runCheck(root, check)
    if (failure !== null) failures.push(failure)
  }
  return failures
}
