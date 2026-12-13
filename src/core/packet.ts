/** Builds the handoff packet: the ONLY thing a clean-context subagent knows. */
import type { RoleConfig } from './config'
import { REPORT_SCHEMA } from './contract'
import { getSection, type Task } from './task'

export interface PacketSkill { name: string; text: string }
export interface PacketInput {
  task: Task
  phase: string
  skillName: string
  skillText: string
  extraSkills?: PacketSkill[]
  role: RoleConfig
  diff?: string
  diffError?: string
  workOrder?: string
  /** Diff clip, in characters. Default MAX_DIFF_CHARS. */
  maxDiffChars?: number
}

/** Sections handed over. Never the Log, Handoffs, Open questions or Memory. */
export const PACKET_SECTIONS = [
  'Goal', 'Story', 'Acceptance criteria', 'Implementation plan', 'Out of scope', 'Test list', 'Root cause', 'Decisions', 'Answers', 'Evidence',
]
export const MAX_DIFF_CHARS = 40_000

export function buildPacket(p: PacketInput): string {
  const fm = p.task.frontmatter
  const out: string[] = []
  if (p.workOrder) out.push(`# Work order\n\n${p.workOrder}\n`)
  out.push(`# Handoff packet\n\nTask: ${fm.id} (${fm.type}), phase: ${p.phase}.\nYou have no memory of the conversation that led here: everything you may use is in this packet.`)
  for (const name of PACKET_SECTIONS) {
    const text = getSection(p.task.body, name)
    if (text?.trim()) out.push(`## ${name}\n${text}`)
  }
  if (p.diff !== undefined || p.diffError) {
    if (p.diffError) out.push(`## Changes\nThe diff is unavailable (${p.diffError}). Inspect the files named in Evidence.`)
    else if (!p.diff?.trim()) out.push('## Changes\nThere are no changes.')
    else {
      const max = p.maxDiffChars ?? MAX_DIFF_CHARS
      const clipped = p.diff.length > max
      out.push(`## Changes (diff)\n\`\`\`diff\n${clipped ? p.diff.slice(0, max) : p.diff}\n\`\`\`${clipped ? `\n(diff clipped at ${max} of ${p.diff.length} characters; read the changed files for the rest. \`git diff HEAD --stat\` lists them)` : ''}`)
    }
  }
  out.push(`# Skill: ${p.skillName}\n\n${p.skillText.trim()}`)
  if (p.extraSkills?.length) {
    out.push('# Reference skills (embedded; you cannot load skills yourself)')
    for (const s of p.extraSkills) out.push(`## ${s.name}\n\n${s.text.trim()}`)
  }
  out.push(
    '# How to report\n\nDeliver your result ONLY by calling the `submit_report` tool. Arguments are FLAT JSON fields: ' +
    Object.keys(REPORT_SCHEMA.properties).join(', ') +
    '. Required: status, summary. Use verdict only for code-review and verify. Do NOT wrap the fields in a `value` object and do NOT pass a JSON string: flat arguments only. Call submit_report exactly once, as your last action, alone in its turn — never as your answer in prose. Report only what you saw; never claim a test passed that you did not run.',
  )
  return out.join('\n\n') + '\n'
}
