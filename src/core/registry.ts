/** Skill registry with ODD precedence: .odd/skills > project > user > builtin. First match wins. */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { skillFor, type OddConfig } from './config'

export class SkillError extends Error {}

export interface SkillEntry { name: string; key: string; source: string; path: string; description: string }
export interface Root { source: string; dir: string; exists: boolean }
export interface Registry { roots: Root[]; entries: SkillEntry[]; shadowed: SkillEntry[] }
export interface ScanOptions { builtinDirs?: string[]; home?: string; piHome?: string }

/** Line-based on purpose: unquoted descriptions with colons are not valid YAML but common in skill files. */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { body: text }
  const get = (k: string) => {
    const l = new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(m[1]!)?.[1]?.trim()
    return l ? l.replace(/^(["'])(.*)\1$/, '$2') : undefined
  }
  return { name: get('name'), description: get('description'), body: m[2]! }
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false)

function sourceLabel(template: string): string {
  if (template.startsWith('.odd') || template.startsWith('odd')) return 'odd-project'
  if (template.includes('{project}')) return 'project'
  if (template.includes('{pi_home}')) return 'user-pi'
  if (template.includes('{agents_home}')) return 'user-agents'
  return 'path'
}

export async function scanRegistry(cwd: string, cfg: OddConfig, opts: ScanOptions = {}): Promise<Registry> {
  const home = opts.home ?? homedir()
  const tokens: Record<string, string> = {
    project: cwd,
    pi_home: opts.piHome ?? process.env.PI_CODING_AGENT_DIR ?? join(home, '.pi', 'agent'),
    agents_home: process.env.ODD_AGENTS_HOME ?? join(home, '.agents'),
  }
  const templates = cfg.skills_paths.map((t) => ({ source: sourceLabel(t), dir: t.replace(/\{(\w+)\}/g, (_m, k: string) => tokens[k] ?? '') }))
  const roots: Root[] = []
  for (const t of templates) {
    const dir = isAbsolute(t.dir) ? t.dir : resolve(cwd, t.dir)
    roots.push({ source: t.source, dir, exists: await isDir(dir) })
  }
  for (const b of opts.builtinDirs ?? []) roots.push({ source: 'builtin', dir: b, exists: await isDir(b) })

  const entries: SkillEntry[] = []
  const shadowed: SkillEntry[] = []
  for (const root of roots.filter((r) => r.exists)) {
    let names: string[] = []
    try { names = (await readdir(root.dir)).sort() } catch { continue }
    for (const d of names) {
      const file = join(root.dir, d, 'SKILL.md')
      let text: string
      try { text = await readFile(file, 'utf8') } catch { continue }
      const fm = parseSkillFrontmatter(text)
      const name = fm.name || d
      const entry: SkillEntry = { name, key: name, source: root.source, path: file, description: fm.description ?? '' }
      if (entries.some((e) => e.name === name)) shadowed.push(entry); else entries.push(entry)
    }
  }
  return { roots, entries, shadowed }
}

export function resolveSkill(reg: Registry, name: string): SkillEntry {
  const e = reg.entries.find((x) => x.name === name)
  if (!e) throw new SkillError(`Unknown skill "${name}". Available: ${reg.entries.map((x) => x.name).join(', ') || 'none'}`)
  return e
}

export async function readSkillBody(entry: SkillEntry): Promise<string> {
  return parseSkillFrontmatter(await readFile(entry.path, 'utf8')).body.trim()
}

export async function loadResolvedSkill(
  cwd: string, cfg: OddConfig, name: string, opts: ScanOptions = {},
): Promise<{ name: string; source: string; text: string }> {
  const entry = resolveSkill(await scanRegistry(cwd, cfg, opts), name)
  return { name: entry.name, source: entry.source, text: await readSkillBody(entry) }
}

export function formatSkillList(reg: Registry): string {
  if (!reg.entries.length) return 'No skills found.'
  const rows = reg.entries.map((e) => `- ${e.name} (${e.source}): ${e.description.slice(0, 110)}${e.description.length > 110 ? '…' : ''}`)
  const hidden = reg.shadowed.length ? `\n\nOverridden by a higher-precedence skill: ${reg.shadowed.map((e) => `${e.name}@${e.source}`).join(', ')}` : ''
  return rows.join('\n') + hidden
}

export interface RegistryCheck { problems: string[]; notes: string[] }

/** Every phase, role and embedded skill the config names must resolve. */
export function checkRegistry(reg: Registry, cfg: OddConfig): RegistryCheck {
  const have = new Set(reg.entries.map((e) => e.name))
  const problems: string[] = []
  const need = (name: string, why: string) => { if (!have.has(name)) problems.push(`${why}: skill "${name}" not found`) }
  need('odd-orchestrator', 'orchestrator protocol')
  const phases = new Set(Object.values(cfg.workflows).flat())
  for (const p of phases) need(skillFor(cfg, p), `phase "${p}"`)
  for (const [phase, role] of Object.entries(cfg.dispatch)) role.skills.forEach((s) => need(s, `dispatch.${phase}`))
  for (const [name, role] of Object.entries(cfg.delegate)) { need(name, `delegate.${name}`); role.skills.forEach((s) => need(s, `delegate.${name}`)) }
  const notes = reg.shadowed.map((e) => `${e.name}@${e.source} is overridden by a higher-precedence skill`)
  return { problems, notes }
}

export function formatCheck(c: RegistryCheck): string {
  const head = c.problems.length ? `${c.problems.length} problem(s):\n${c.problems.map((p) => `- ${p}`).join('\n')}` : 'Registry OK: every phase, role and embedded skill resolves.'
  return c.notes.length ? `${head}\n\nNotes:\n${c.notes.map((n) => `- ${n}`).join('\n')}` : head
}
