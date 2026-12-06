/** Persistence of tasks under <project>/<rootDir>/tasks/*.md, with a lock around every write. */
import { access, mkdir, readdir, readFile, rename, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_CONFIG, DEFAULT_CONFIG_YAML, parseConfig, type OddConfig } from './config'
import {
  newBody, parseTask, serializeTask, sectionProgress, appendLog, getSection, setSection, TASK_TYPES,
  type Task, type TaskStatus, type TaskType,
} from './task'
import { nextStepText, renderPlan } from './workflow'

export const DEFAULT_ROOT = '.odd'
const NAME = /^[a-z0-9][a-z0-9-]{0,79}$/

const exists = (p: string) => access(p).then(() => true, () => false)
export const oddDir = (cwd: string, rootDir = DEFAULT_ROOT) => join(cwd, rootDir)
const tasksDir = (cwd: string, rootDir = DEFAULT_ROOT) => join(oddDir(cwd, rootDir), 'tasks')
const taskFile = (cwd: string, name: string, rootDir = DEFAULT_ROOT) => {
  if (!NAME.test(name)) throw new Error(`Invalid task name "${name}": use lowercase letters, digits and hyphens (max 80)`)
  return join(tasksDir(cwd, rootDir), `${name}.md`)
}

export async function isInitialized(cwd: string, rootDir = DEFAULT_ROOT): Promise<boolean> {
  return exists(tasksDir(cwd, rootDir))
}

/** Missing config.yml means defaults. With `tolerant`, an invalid one also falls back to defaults. */
export async function loadConfig(cwd: string, rootDir = DEFAULT_ROOT, tolerant = false): Promise<OddConfig> {
  const file = join(oddDir(cwd, rootDir), 'config.yml')
  let text: string
  try { text = await readFile(file, 'utf8') } catch { return structuredClone(DEFAULT_CONFIG) }
  try { return parseConfig(text) } catch (e) {
    if (tolerant) return structuredClone(DEFAULT_CONFIG)
    throw new Error(`Invalid ${rootDir}/config.yml: ${(e as Error).message}`)
  }
}

/** Idempotent, never overwrites. Returns what it created (paths relative to the project). */
export async function initOdd(cwd: string, rootDir = DEFAULT_ROOT, _opts: { skipAgentsMd?: boolean } = {}): Promise<string[]> {
  const created: string[] = []
  for (const d of ['tasks', 'skills']) {
    const dir = join(oddDir(cwd, rootDir), d)
    if (!(await exists(dir))) { await mkdir(dir, { recursive: true }); created.push(`${rootDir}/${d}/`) }
  }
  const cfg = join(oddDir(cwd, rootDir), 'config.yml')
  if (!(await exists(cfg))) { await writeFile(cfg, DEFAULT_CONFIG_YAML, 'utf8'); created.push(`${rootDir}/config.yml`) }
  return created
}

// ------------------------------------------------------------------ read / write

export async function readTask(cwd: string, name: string, rootDir = DEFAULT_ROOT): Promise<Task> {
  const file = taskFile(cwd, name, rootDir)
  let text: string
  try { text = await readFile(file, 'utf8') } catch {
    const known = (await taskIds(cwd, rootDir)).join(', ') || 'none'
    throw new Error(`Task "${name}" not found. Existing tasks: ${known}`)
  }
  return parseTask(text)
}

async function taskIds(cwd: string, rootDir: string): Promise<string[]> {
  try { return (await readdir(tasksDir(cwd, rootDir))).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort() } catch { return [] }
}

async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const deadline = Date.now() + 5000
  for (;;) {
    try { await mkdir(lock); break } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try { if (Date.now() - (await stat(lock)).mtimeMs > 30_000) { await rmdir(lock); continue } } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error(`Task file is locked (${lock}). If no other session is writing, delete that folder`)
      await new Promise((r) => setTimeout(r, 40))
    }
  }
  try { return await fn() } finally { await rmdir(lock).catch(() => undefined) }
}

async function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}

/** Read-modify-write under a lock. `fn` may be sync or async; throwing leaves the file untouched. */
export async function mutateTask(
  cwd: string, name: string, fn: (t: Task, cfg: OddConfig) => Task | Promise<Task>, rootDir = DEFAULT_ROOT,
): Promise<Task> {
  const file = taskFile(cwd, name, rootDir)
  const cfg = await loadConfig(cwd, rootDir)
  return withLock(file, async () => {
    const current = await readTask(cwd, name, rootDir)
    const next = await fn(current, cfg)
    next.frontmatter.updated = new Date().toISOString()
    await writeAtomic(file, serializeTask(next))
    return next
  })
}

// ------------------------------------------------------------------ create / archive / dependencies

export interface CreateInput { name: string; type: TaskType; title?: string; goal?: string; phase?: string; parent?: string; blockedBy?: string[] }

export async function createTask(cwd: string, input: CreateInput, rootDir = DEFAULT_ROOT): Promise<Task> {
  if (!TASK_TYPES.includes(input.type)) throw new Error(`type must be one of ${TASK_TYPES.join(', ')}`)
  const file = taskFile(cwd, input.name, rootDir)
  const cfg = await loadConfig(cwd, rootDir)
  const phases = cfg.workflows[input.type]
  const start = input.phase?.trim() || phases[0]!
  const at = phases.indexOf(start)
  if (at < 0) throw new Error(`Phase "${start}" is not in the ${input.type} workflow (${phases.join(' > ')})`)
  if ((await exists(file)) || (await exists(join(tasksDir(cwd, rootDir), 'archive', `${input.name}.md`)))) throw new Error(`Task "${input.name}" already exists`)
  const blockedBy = (input.blockedBy ?? []).map((b) => b.trim()).filter(Boolean)
  for (const b of [...blockedBy, ...(input.parent ? [input.parent] : [])]) {
    if (!(await exists(taskFile(cwd, b, rootDir))) && !(await exists(join(tasksDir(cwd, rootDir), 'archive', `${b}.md`)))) {
      throw new Error(`"${b}" does not exist. Create blockers and parents first`)
    }
  }
  const now = new Date().toISOString()
  const title = input.title?.trim() || input.name
  const skipped = phases.slice(0, at)
  let t: Task = {
    frontmatter: {
      id: input.name, type: input.type, title, status: 'todo', phase: start, review_loops: 0, step_retries: 0,
      ...(input.parent ? { parent: input.parent } : {}), blocked_by: blockedBy, done_phases: [], skipped_phases: skipped, created: now, updated: now,
    },
    body: newBody(title, input.goal),
  }
  t = { ...t, body: setSection(t.body, 'Plan', renderPlan(phases, t.frontmatter)) }
  t = { ...t, body: setSection(t.body, 'Next step', nextStepText(cfg, start, input.type, input.name)) }
  t = appendLog(t, 'orchestrator', `created (${input.type}), starting at ${start}`)
  await mkdir(tasksDir(cwd, rootDir), { recursive: true })
  await writeFile(file, serializeTask(t), { encoding: 'utf8', flag: 'wx' })
  return t
}

export async function archiveTask(cwd: string, name: string, rootDir = DEFAULT_ROOT): Promise<string> {
  const t = await readTask(cwd, name, rootDir)
  if (t.frontmatter.status !== 'done') throw new Error(`Only done tasks can be archived ("${name}" is ${t.frontmatter.status})`)
  const dir = join(tasksDir(cwd, rootDir), 'archive')
  await mkdir(dir, { recursive: true })
  await rename(taskFile(cwd, name, rootDir), join(dir, `${name}.md`))
  return `${rootDir}/tasks/archive/${name}.md`
}

export interface Blocker { id: string; status: TaskStatus | 'missing' }

/** Blockers that are not done. An archived or missing-but-archived task counts as done. */
export async function unresolvedBlockers(cwd: string, task: Task, rootDir = DEFAULT_ROOT): Promise<Blocker[]> {
  const out: Blocker[] = []
  for (const id of task.frontmatter.blocked_by) {
    if (await exists(join(tasksDir(cwd, rootDir), 'archive', `${id}.md`))) continue
    try { const b = await readTask(cwd, id, rootDir); if (b.frontmatter.status !== 'done') out.push({ id, status: b.frontmatter.status }) }
    catch { out.push({ id, status: 'missing' }) }
  }
  return out
}
export const formatBlockers = (b: Blocker[]) => b.map((x) => `${x.id} (${x.status})`).join(', ')

export async function unblockTask(cwd: string, name: string, blocker: string, rootDir = DEFAULT_ROOT): Promise<Task> {
  return mutateTask(cwd, name, (t) => {
    if (!t.frontmatter.blocked_by.includes(blocker)) throw new Error(`"${blocker}" is not a blocker of "${name}" (blocked_by: ${t.frontmatter.blocked_by.join(', ') || 'none'})`)
    return appendLog({ ...t, frontmatter: { ...t.frontmatter, blocked_by: t.frontmatter.blocked_by.filter((b) => b !== blocker) } }, 'human-approved', `dependency on ${blocker} removed`)
  }, rootDir)
}

// ------------------------------------------------------------------ listing

export interface TaskSummary {
  id: string; type: TaskType; title: string; status: TaskStatus; phase: string; position: string; next: string
  blockers: Blocker[]; ready: boolean
}

export async function listTasks(cwd: string, rootDir = DEFAULT_ROOT): Promise<TaskSummary[]> {
  const cfg = await loadConfig(cwd, rootDir, true)
  const out: TaskSummary[] = []
  for (const id of await taskIds(cwd, rootDir)) {
    try {
      const t = await readTask(cwd, id, rootDir)
      const fm = t.frontmatter
      const phases = cfg.workflows[fm.type] ?? []
      const blockers = await unresolvedBlockers(cwd, t, rootDir)
      const tests = sectionProgress(t.body, 'Test list')
      const pos = `${phases.indexOf(fm.phase) + 1}/${phases.length}${tests.total ? `, tests ${tests.done}/${tests.total}` : ''}`
      out.push({
        id, type: fm.type, title: fm.title, status: fm.status, phase: fm.phase, position: pos,
        next: (getSection(t.body, 'Next step') ?? '').split('\n')[0] ?? '',
        blockers, ready: (fm.status === 'todo' || fm.status === 'in_progress') && blockers.length === 0,
      })
    } catch { /* a broken file must not hide the others */ }
  }
  return out
}

export function formatStatus(list: TaskSummary[]): string {
  if (!list.length) return 'No ODD tasks yet. Create one with odd_task_create.'
  const line = (t: TaskSummary) => `- ${t.id} [${t.type}] ${t.status}, phase ${t.phase} (${t.position})${t.next ? `\n    next: ${t.next}` : ''}${t.blockers.length ? `\n    blocked by: ${formatBlockers(t.blockers)}` : ''}`
  const groups: Array<[string, TaskSummary[]]> = [
    ['Ready to work', list.filter((t) => t.ready)],
    ['Waiting for the human', list.filter((t) => t.status === 'needs_input')],
    ['Blocked', list.filter((t) => t.status === 'blocked' || ((t.status === 'todo' || t.status === 'in_progress') && t.blockers.length > 0))],
    ['Done (archive them with odd_task_archive)', list.filter((t) => t.status === 'done')],
  ]
  return groups.filter(([, g]) => g.length).map(([h, g]) => `${h}:\n${g.map(line).join('\n')}`).join('\n\n')
}
