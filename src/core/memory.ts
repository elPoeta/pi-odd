/**
 * Engram integration (gentle-engram registers NATIVE mem_* tools in Pi, not MCP ones).
 * The task md is the source of truth; Engram only holds derived, durable knowledge.
 * This module only PLANS: it returns the exact mem_* calls for the orchestrator to run.
 */
import type { MemoryConfig } from './config'
import { appendLog, appendToSection, getSection, type Task } from './task'

/** What the orchestrator itself needs; all of them are in gentle-engram's agent profile. */
export const REQUIRED_MEMORY_TOOLS = ['mem_save', 'mem_search', 'mem_get_observation', 'mem_context']

/** Undefined = the tool registry could not be read; [] = all present. */
export function missingMemoryTools(known: string[] | undefined): string[] | undefined {
  if (!known) return undefined
  return REQUIRED_MEMORY_TOOLS.filter((t) => !known.includes(t))
}

export function formatMemoryStatus(mem: MemoryConfig, known: string[] | undefined): string {
  const missing = missingMemoryTools(known)
  const lines = [`Engram integration: ${mem.enabled ? 'enabled' : 'disabled'} (scope ${mem.scope}${mem.project ? `, project ${mem.project}` : ', project auto-detected'}).`]
  if (!mem.enabled) lines.push('Enable it with `memory.enabled: true` in .odd/config.yml.')
  if (missing === undefined) lines.push('Could not read the tool registry.')
  else if (missing.length) {
    lines.push(`Missing tools: ${missing.join(', ')}.`, 'Install the Pi package and the engram binary:', '  pi install npm:gentle-engram', '  pi-engram init   (needs the `engram` binary on PATH)')
  } else lines.push('mem_* tools are available.')
  lines.push('Tip: set ENGRAM_DEFER_MEMORY=1 if you want ODD, not Engram\'s own protocol, to decide when to save.')
  return lines.join('\n')
}

// ------------------------------------------------------------------ recall

export interface RecallPlan { queries: string[]; limit: number }

const STOP = new Set('the a an and or of to in for on with is are be this that it as at by from de la el los las y o en un una que para con por se del al'.split(' '))
const keywords = (s: string, n: number) => [...new Set(s.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))].slice(0, n)

export function planRecall(task: Task, mem: MemoryConfig): RecallPlan {
  const fm = task.frontmatter
  const base = keywords(`${fm.title} ${getSection(task.body, 'Goal') ?? ''}`, 6).join(' ')
  const queries = [base]
  if (fm.type === 'hotfix') queries.push(`${keywords(fm.title, 4).join(' ')} root cause bug`)
  return { queries: queries.filter(Boolean), limit: mem.recall_limit }
}

const q = (s: string) => JSON.stringify(s)
const scopeArgs = (mem: MemoryConfig) => `${mem.project ? `, project: ${q(mem.project)}` : ''}`

export function formatRecall(task: Task, plan: RecallPlan, mem: MemoryConfig): string {
  const calls = plan.queries.map((query) => `mem_search({ query: ${q(query)}, limit: ${plan.limit}${scopeArgs(mem)} })`)
  return [
    `Look for related past work for "${task.frontmatter.id}". Run these, then mem_get_observation on any hit that clearly applies:`,
    ...calls.map((c) => `- ${c}`),
    'Memory is a hint, never a source of truth. If a memory changes what you do, write it as a Decision in the task file and cite the observation id. If nothing applies, say nothing and continue.',
  ].join('\n')
}

// ------------------------------------------------------------------ capture

export interface CaptureItem { title: string; content: string; type: string; topic_key: string }
export interface CapturePlan { items: CaptureItem[] }

export function assertCapturable(t: Task): void {
  if (t.frontmatter.status !== 'done' && t.frontmatter.status !== 'blocked') {
    throw new Error(`Capture only runs when the task is closed (done or blocked); "${t.frontmatter.id}" is ${t.frontmatter.status}`)
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function planCapture(t: Task, mem: MemoryConfig): CapturePlan {
  const id = t.frontmatter.id
  const sec = (name: string) => (getSection(t.body, name) ?? '').trim()
  const items: CaptureItem[] = []
  const add = (part: string, title: string, type: string, text: string) => {
    if (text) items.push({ title, type, topic_key: `odd/${id}/${part}`, content: clip(text, mem.max_item_chars) })
  }
  add('decisions', `${id}: decisions`, 'decision', sec('Decisions'))
  if (t.frontmatter.type === 'hotfix') add('root-cause', `${id}: root cause`, 'bugfix', sec('Root cause'))
  add('lessons', `${id}: lessons`, 'learning', sec('Lessons'))
  const story = sec('Story') || sec('Goal')
  add('digest', `${id}: ${t.frontmatter.status} digest`, 'discovery', `${t.frontmatter.title} (${t.frontmatter.type}, ${t.frontmatter.status}). ${story.split('\n')[0] ?? ''}`.trim())
  return { items }
}

export function recordCapture(t: Task, plan: CapturePlan, now = new Date()): Task {
  const line = plan.items.length ? `- ${now.toISOString()} prepared ${plan.items.length} save(s): ${plan.items.map((i) => i.topic_key).join(', ')}` : `- ${now.toISOString()} nothing durable to save`
  return appendLog({ ...t, body: appendToSection(t.body, 'Memory', line) }, 'orchestrator', 'memory capture prepared', now)
}

export function formatCapture(t: Task, plan: CapturePlan, mem: MemoryConfig): string {
  if (!plan.items.length) return `Nothing durable to save for "${t.frontmatter.id}" (no Decisions, Lessons or Root cause recorded).`
  const calls = plan.items.map((i) =>
    `- mem_save({ title: ${q(i.title)}, type: ${q(i.type)}, topic_key: ${q(i.topic_key)}, scope: ${q(mem.scope)}${scopeArgs(mem)}, content: ${q(i.content)} })`)
  return [
    `Save these ${plan.items.length} observation(s) for "${t.frontmatter.id}". Run the calls exactly as given (topic_key makes them idempotent):`,
    ...calls,
    'Do not add logs, test output, transcripts or secrets.',
  ].join('\n')
}
