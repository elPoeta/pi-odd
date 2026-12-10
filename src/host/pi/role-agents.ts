/**
 * Roles of .odd/config.yml -> runtime agents of pi-subagents.
 *
 * DSH hid tools from the child with a deny list (CHILD_DENY + READONLY_DENY), and a new tool
 * that nobody added to the list leaked into every child. Here a role is an ALLOW list:
 * a tool the role does not name does not exist for the child. The odd_* and mem_* tools are
 * never named, and foreground children do not load the parent's extensions anyway.
 *
 * Contract used (pi-subagents extension-api.md, "Runtime agent registration"):
 *   pi.events.emit("pi-subagents:runtime-agent-register:v1", { version: 1, name, definition })
 *   -> request.result = { ok: true, registration: { dispose() } } | { ok: false, error }
 * Registrations belong to the runtime that made them: create one RoleAgents per extension
 * runtime (session_start) and call disposeAll() on session_shutdown.
 */
import type { RoleConfig } from '../../core/config'

export const RUNTIME_AGENT_REGISTER_EVENT = 'pi-subagents:runtime-agent-register:v1'

/** Pi built-in tool names (extensions.md: read, bash, write, edit; the ceiling example adds grep, find, ls). */
export const PI_READ_TOOLS = ['read', 'grep', 'find', 'ls'] as const
export const PI_WRITE_TOOLS = ['write', 'edit'] as const
export const PI_SHELL_TOOL = 'bash'

/** Minimal view of the extension API this module needs (keeps core and tests free of Pi imports). */
export interface EventBusLike {
  on(event: string, handler: (payload: unknown) => void): () => void
  emit(event: string, payload: unknown): void
}
export interface PiLike { events: EventBusLike }

/**
 * Same semantics as the old effectiveDeny():
 *  - read-only role: read tools, plus the shell only when allow_shell (verify runs the software);
 *  - writable role: everything above plus write/edit, and the shell (as before, it was never denied).
 * `tool_deny` still removes names from the result.
 */
export function allowedTools(role: RoleConfig): string[] {
  const tools: string[] = [...PI_READ_TOOLS]
  if (role.allow_shell || !role.readonly) tools.push(PI_SHELL_TOOL)
  if (!role.readonly) tools.push(...PI_WRITE_TOOLS)
  return [...new Set(tools)].filter((t) => !role.tool_deny.includes(t))
}

const RULES = [
  'You are a clean-context ODD subagent: you remember nothing of the conversation, everything is in the handoff packet.',
  'Never commit, push, stash, reset or rewrite git history. Never edit anything under .odd/.',
  'Deliver your result through the structured output (the report contract in the packet). Do not claim a test passed unless you ran it.',
  'Use ls or find to list a directory: read is for files only and fails on a directory.',
  'Submit the structured report as your LAST step, alone: only after every other tool call has returned, never in the same turn as other tool calls.',
  'The `value` of structured_output is a JSON OBJECT, passed as an object: never a string containing JSON (that fails with "root: must be object"), never an array, no code fences.',
].join('\n')

export interface RuntimeAgentDefinition {
  description: string
  systemPrompt: string
  tools: string[]
  /** A lean child: our prompt only (no Pi base prompt), no AGENTS.md, no skills catalog. Fewer tokens on every turn. */
  systemPromptMode: 'replace'
  inheritProjectContext: boolean
  inheritGlobalContext: false
  inheritSkills: false
}

export function definitionFor(roleId: string, role: RoleConfig): RuntimeAgentDefinition {
  return {
    description: `ODD ${roleId} subagent (${role.readonly ? 'read-only' : 'may edit files'}, clean context)`,
    systemPrompt: role.persona ? `${role.persona}\n\n${RULES}` : RULES,
    tools: allowedTools(role),
    systemPromptMode: 'replace',
    inheritProjectContext: role.inherit_context === true,
    inheritGlobalContext: false,
    inheritSkills: false,
  }
}

/** pi-subagents names: [A-Za-z0-9][A-Za-z0-9._-]*, at most 128 chars, "use an extension prefix". */
export function agentNameFor(roleId: string): string {
  return `odd.${roleId.replace(/[^A-Za-z0-9._-]/g, '.')}`.slice(0, 128)
}

export class RoleAgents {
  private regs = new Map<string, { digest: string; dispose(): void }>()
  constructor(private pi: PiLike) {}

  /** Registers (or re-registers when the config changed) the agent for a role and returns its name. */
  ensure(roleId: string, role: RoleConfig): string {
    const name = agentNameFor(roleId)
    const def = definitionFor(roleId, role)
    const digest = JSON.stringify(def)
    const current = this.regs.get(name)
    if (current?.digest === digest) return name
    current?.dispose()
    this.regs.delete(name)

    const request: { version: 1; name: string; definition: RuntimeAgentDefinition; result?: any } = { version: 1, name, definition: def }
    this.pi.events.emit(RUNTIME_AGENT_REGISTER_EVENT, request)
    if (!request.result) throw new Error('pi-subagents is not installed or not ready (nobody handled the agent registration). Install it: pi install npm:pi-subagents')
    if (!request.result.ok) throw request.result.error instanceof Error ? request.result.error : new Error(String(request.result.error))
    this.regs.set(name, { digest, dispose: () => request.result.registration?.dispose?.() })
    return name
  }

  disposeAll(): void {
    for (const r of this.regs.values()) { try { r.dispose() } catch { /* shutting down */ } }
    this.regs.clear()
  }
}
