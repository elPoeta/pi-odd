/**
 * Specification of the clean-context CHILD session ODD spawns for dispatch/delegate work:
 * its tool allowlist and its system prompt. Kept separate from the process management
 * (session-client.ts) so both stay testable.
 */
import type { RoleConfig } from '../../core/config'

export const READ_TOOLS = ['read', 'grep', 'find', 'ls'] as const

/** Least privilege: a tool a role does not name does not exist in the child. submit_report is always present: it is how the child reports. */
export function allowedTools(role: RoleConfig): string[] {
  const tools: string[] = [...READ_TOOLS]
  if (role.allow_shell || !role.readonly) tools.push('bash')
  if (!role.readonly) tools.push('write', 'edit')
  tools.push('submit_report')
  return [...new Set(tools)].filter((t) => !role.tool_deny.includes(t))
}

/**
 * The child's whole system prompt. The task itself travels as the user message (the
 * handoff packet); this is only who the child is and the rules it must follow.
 */
export function childSystemPrompt(role: RoleConfig): string {
  const rules = [
    'You are a clean-context worker spawned by pi-odd. You did not take part in the conversation that produced this task and you remember nothing of it: the handoff packet in your first message is everything you may use.',
    'Never commit, push, stash, reset or rewrite git history. Never edit anything under .odd/.',
    'You report ONLY through the submit_report tool (it is always available). Call it exactly once, as your LAST action, alone in its turn — never in the same turn as another tool call. Arguments are FLAT JSON fields: status, summary, and optionally verdict, findings, decisions, files_touched, tests_command, tests_result, details. Never wrap them in a "value" object. Never answer with a bare JSON blob or prose instead of the tool. Never claim a test passed that you did not run.',
    'Bash hygiene (your biggest failure mode): ALWAYS pass `timeout` (seconds) to every bash call, sized to the command (120-300 for tests and builds, more for installs). Never run watchers, dev servers or watch-mode test runners. The environment sets CI=true; use one-shot forms (`vitest run`, `npm test -- --run`, `tsc --noEmit`). Pipe very verbose output through `| tail -n 50`. Never leave background processes holding stdout/stderr.',
    'If you hit the tool budget you will be steered to finish early and then cut off: spend calls on evidence, not on reading the world.',
    'If a command fails, read the error before retrying; after two failed attempts at the same thing, report the failure instead of looping.',
  ]
  if (role.readonly) rules.push('You are read-only: you have no write or edit tools. Work around it by reporting, never by trying to modify files.')
  const persona = role.persona?.trim()
  return [persona, ...rules].filter(Boolean).join('\n\n')
}
