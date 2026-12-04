/**
 * Task file format. A task is one markdown file: YAML frontmatter + `# Title` + `## Section` blocks.
 * Everything here is pure (strings in, strings out) so it is easy to test.
 */
import { parse, stringify } from 'yaml'

export const TASK_TYPES = ['plan', 'feature', 'hotfix', 'refactor'] as const
export type TaskType = (typeof TASK_TYPES)[number]
export type TaskStatus = 'todo' | 'in_progress' | 'needs_input' | 'blocked' | 'done'

export interface Frontmatter {
  id: string
  type: TaskType
  title: string
  status: TaskStatus
  phase: string
  review_loops: number
  step_retries: number
  parent?: string
  blocked_by: string[]
  done_phases: string[]
  skipped_phases: string[]
  created: string
  updated: string
}
export interface Task { frontmatter: Frontmatter; body: string }

/** Canonical order of sections inside the file. */
export const KNOWN_SECTIONS = [
  'Goal', 'Next step', 'Plan', 'Backlog', 'Story', 'Acceptance criteria', 'Implementation plan', 'Out of scope',
  'Suggestions', 'Tickets', 'Test list', 'Root cause', 'Decisions', 'Answers', 'Open questions', 'Lessons',
  'Reviews', 'Verification', 'Delivery', 'Commits', 'Evidence', 'Handoffs', 'Memory', 'Log',
]
/** Left out of the brief view of odd_task_read to spare the orchestrator's context. */
export const BRIEF_OMIT = ['Log', 'Handoffs', 'Reviews', 'Verification', 'Delivery', 'Memory']
export const BRIEF_EVIDENCE_LINES = 15

// ------------------------------------------------------------------ (de)serialization

export function serializeTask(t: Task): string {
  return `---\n${stringify(t.frontmatter, { lineWidth: 0 })}---\n\n${t.body.replace(/^\n+/, '').replace(/\s+$/, '')}\n`
}

export function parseTask(text: string): Task {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) throw new Error('Task file has no YAML frontmatter')
  const fm = parse(m[1]!) as Partial<Frontmatter> | null
  if (!fm || typeof fm.id !== 'string' || !fm.type || !fm.status || !fm.phase) throw new Error('Task frontmatter is incomplete (id, type, status, phase are required)')
  return {
    frontmatter: {
      title: fm.id, review_loops: 0, step_retries: 0, blocked_by: [], done_phases: [], skipped_phases: [], created: '', updated: '',
      ...fm,
    } as Frontmatter,
    body: m[2]!.replace(/^\n+/, ''),
  }
}

// ------------------------------------------------------------------ sections

interface Parsed { head: string; sections: Array<{ name: string; text: string }> }

/** Splits the body at `## ` headings, ignoring anything inside code fences. */
function parseBody(body: string): Parsed {
  const lines = body.split('\n')
  const head: string[] = []
  const sections: Array<{ name: string; lines: string[] }> = []
  let fence = false
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    const h = !fence ? /^## (.+?)\s*$/.exec(line) : null
    if (h) sections.push({ name: h[1]!, lines: [] })
    else (sections.length ? sections[sections.length - 1]!.lines : head).push(line)
  }
  return { head: head.join('\n'), sections: sections.map((s) => ({ name: s.name, text: s.lines.join('\n').replace(/^\n+|\s+$/g, '') })) }
}

function joinBody(p: Parsed): string {
  const parts = [p.head.replace(/\s+$/, '')]
  for (const s of p.sections) parts.push(`## ${s.name}\n${s.text}`.replace(/\s+$/, ''))
  return parts.filter((x) => x !== '').join('\n\n') + '\n'
}

export function sectionNames(body: string): string[] { return parseBody(body).sections.map((s) => s.name) }
export function getSection(body: string, name: string): string | undefined {
  const w = name.toLowerCase()
  return parseBody(body).sections.find((s) => s.name.toLowerCase() === w)?.text
}

/** Headings in inserted text are demoted so they can never split the file into new sections. */
export function demote(text: string): string {
  let fence = false
  return text.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence) return line
    const h = /^(#{1,2})\s+(.*)$/.exec(line)
    return h ? `### ${h[2]}` : line
  }).join('\n')
}

function upsert(body: string, name: string, fn: (current: string | undefined) => string): string {
  const p = parseBody(body)
  const w = name.toLowerCase()
  const i = p.sections.findIndex((s) => s.name.toLowerCase() === w)
  if (i >= 0) { p.sections[i] = { name: p.sections[i]!.name, text: fn(p.sections[i]!.text) }; return joinBody(p) }
  const rank = (n: string) => { const k = KNOWN_SECTIONS.findIndex((x) => x.toLowerCase() === n.toLowerCase()); return k < 0 ? 1000 : k }
  const mine = rank(name)
  let at = p.sections.findIndex((s) => rank(s.name) > mine)
  if (at < 0) at = p.sections.length
  p.sections.splice(at, 0, { name, text: fn(undefined) })
  return joinBody(p)
}

export const setSection = (body: string, name: string, text: string) => upsert(body, name, () => demote(text).trim())
export const appendToSection = (body: string, name: string, text: string) =>
  upsert(body, name, (cur) => (cur ? `${cur}\n${demote(text).trim()}` : demote(text).trim()))

export function setNextStep(t: Task, text: string): Task { return { ...t, body: setSection(t.body, 'Next step', text) } }
export function appendLog(t: Task, actor: string, text: string, now = new Date()): Task {
  const one = text.replace(/\s*\n\s*/g, ' ').trim()
  return { ...t, body: appendToSection(t.body, 'Log', `- ${now.toISOString()} ${actor}: ${one}`) }
}

// ------------------------------------------------------------------ checklists

const ITEM = /^(\s*[-*] \[)([ xX])(\] )(.*)$/

export function uncheckedItems(body: string, section: string): string[] {
  const text = getSection(body, section) ?? ''
  return text.split('\n').map((l) => ITEM.exec(l)).filter((m): m is RegExpExecArray => !!m && m[2] === ' ').map((m) => m[4]!)
}

export function sectionProgress(body: string, section: string): { done: number; total: number } {
  const items = (getSection(body, section) ?? '').split('\n').map((l) => ITEM.exec(l)).filter(Boolean) as RegExpExecArray[]
  return { done: items.filter((m) => m[2] !== ' ').length, total: items.length }
}

/** Ticks (or unticks) the first item whose text starts with, else contains, `item`. Returns the body unchanged when nothing matches. */
export function checkItem(body: string, section: string, item: string, checked: boolean): string {
  const want = item.trim().toLowerCase()
  if (!want) return body
  const cur = getSection(body, section)
  if (cur === undefined) return body
  const lines = cur.split('\n')
  const open = (m: RegExpExecArray) => (checked ? m[2] === ' ' : m[2] !== ' ')
  const find = (pred: (t: string) => boolean) => lines.findIndex((l) => { const m = ITEM.exec(l); return !!m && open(m) && pred(m[4]!.toLowerCase()) })
  let i = find((t) => t.startsWith(want))
  if (i < 0) i = find((t) => t.includes(want))
  if (i < 0) return body
  const m = ITEM.exec(lines[i]!)!
  lines[i] = `${m[1]}${checked ? 'x' : ' '}${m[3]}${m[4]}`
  return upsert(body, section, () => lines.join('\n'))
}

// ------------------------------------------------------------------ brief view

export function briefTask(t: Task): { task: Task; omitted: string[]; evidenceTrimmed: boolean } {
  const p = parseBody(t.body)
  const omitted: string[] = []
  let evidenceTrimmed = false
  const sections = p.sections.flatMap((s) => {
    if (BRIEF_OMIT.includes(s.name)) { if (s.text) omitted.push(s.name); return [] }
    if (s.name === 'Evidence') {
      const lines = s.text.split('\n')
      if (lines.length > BRIEF_EVIDENCE_LINES) { evidenceTrimmed = true; return [{ name: s.name, text: lines.slice(-BRIEF_EVIDENCE_LINES).join('\n') }] }
    }
    return [s]
  })
  return { task: { ...t, body: joinBody({ head: p.head, sections }) }, omitted, evidenceTrimmed }
}

export function newBody(title: string, goal: string | undefined): string {
  return `# ${title}\n\n## Goal\n${demote(goal?.trim() || '(not provided)')}\n`
}
