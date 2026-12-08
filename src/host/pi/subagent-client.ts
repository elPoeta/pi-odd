/**
 * SubagentClient over pi-subagents' structured delegation API (foreground, one leaf agent).
 *
 * Events (pi-subagents src/api/delegation.ts):
 *   request  prompt-template:subagent:request
 *   started  prompt-template:subagent:started
 *   update   prompt-template:subagent:update
 *   response prompt-template:subagent:response   (at most one terminal response per attempt)
 *   cancel   prompt-template:subagent:cancel
 * The names are used directly instead of importing "pi-subagents/delegation": the docs say a
 * separately installed Pi package is not automatically a Node dependency of this one.
 *
 * Fail closed: anything that is not an explicit success becomes a stopReason other than
 * "completed", which dispatch.ts records as a failed attempt.
 *
 * Verified against pi-subagents 0.90.0 (src/api/delegation.d.ts, src/slash/delegation-adapters.js):
 *   - status is one of completed | failed | timed_out | cancelled | interrupted | tool_budget_exhausted |
 *     structured_output_failed | acceptance_failed | duplicate_node | unavailable_context (+ invalid_request,
 *     which may omit ownerRunId/nodeId); only "completed" is success here;
 *   - result is { kind: "structured", value } (or { kind: "text", text }); error is a string;
 *   - cancel takes the same { requestId, ownerRunId, nodeId } tuple.
 * "failed" means the child ended with an error, a non-zero exit code, or without delivering the requested
 * structured result. Read-only roles are retried once on "failed" (idempotent); writers never are.
 * Still unverified against a live run: that a request emitted from inside a tool's execute() is accepted.
 */
import { randomUUID } from 'node:crypto'
import type { RunRequest, RunResult, SubagentClient } from '../../core/dispatch'
import { debugLog } from './debug'
import type { PiLike, RoleAgents } from './role-agents'

export const DELEGATION_EVENTS = {
  request: 'prompt-template:subagent:request',
  started: 'prompt-template:subagent:started',
  update: 'prompt-template:subagent:update',
  response: 'prompt-template:subagent:response',
  cancel: 'prompt-template:subagent:cancel',
} as const

export interface PiSubagentsClientOptions {
  /** Extra attempts for a read-only role whose child ended "failed". Writers are never retried. Default 1. */
  retryReadonly?: number
  /** Nobody answered (no started/update/response) within this time: pi-subagents is missing or not ready. */
  startTimeoutMs?: number
  /** After an abort, how long to wait for the terminal response before giving up. */
  abortGraceMs?: number
  /** Optional wall-clock cap forwarded to the delegation request. */
  timeoutMs?: number
}

const text = (v: unknown) => (typeof v === 'string' ? v : '')

function errorText(e: unknown): string {
  if (!e) return ''
  if (typeof e === 'string') return e
  const o = e as { message?: unknown; code?: unknown }
  return [text(o.code), text(o.message)].filter(Boolean).join(': ')
}

/** "[model x, 20 turns, 26 tool calls, 962k input tokens, 30.0 min, 90s/turn; provider errors: 3 (rate_limited)]" */
export function statsSuffix(r: any): string {
  const u = r?.usage
  const d = r?.providerDiagnostics
  const parts: string[] = []
  const run: string[] = []
  if (typeof r?.model === 'string') run.push(`model ${r.model}`)
  if (u) {
    run.push(`${u.turns} turns`, `${u.toolCalls} tool calls`, `${Math.round((u.input ?? 0) / 1000)}k input tokens`)
    if (u.durationMs) run.push(`${(u.durationMs / 60000).toFixed(1)} min`)
    if (u.turns && u.durationMs) run.push(`${Math.round(u.durationMs / u.turns / 1000)}s/turn`)
  }
  if (run.length) parts.push(run.join(', '))
  if (d?.errorCount) parts.push(`provider errors: ${d.errorCount}${d.lastError?.kind ? ` (${d.lastError.kind})` : ''}`)
  return parts.length ? ` [${parts.join('; ')}]` : ''
}

export function toRunResult(response: any): RunResult {
  const status = String(response?.status)
  const detail = errorText(response?.error)
  const base = status === 'completed' ? 'completed' : detail ? `${status}: ${detail}` : status
  // Say what the child did before it ended, so a timeout explains itself without turning debug on.
  const stopReason = status === 'completed' ? base : base + statsSuffix(response)
  const r = response?.result
  // Structured mode returns the validated JSON value; tolerate a { kind, value } wrapper.
  const structured = r && typeof r === 'object' && (r as any).kind === 'structured' && 'value' in (r as any) ? (r as any).value : r
  return { stopReason, structured, outputText: text(r) }
}

/** Create one per tool call: `ctx` must be the context of that call (it goes stale after a session replacement). */
export function createPiSubagentsClient(
  pi: PiLike, ctx: { cwd: string }, agents: RoleAgents, opts: PiSubagentsClientOptions = {},
): SubagentClient {
  const startTimeoutMs = opts.startTimeoutMs ?? 10_000
  const abortGraceMs = opts.abortGraceMs ?? 15_000

  /** One delegation request, one terminal response. */
  const attempt = async (req: RunRequest, agent: string): Promise<RunResult> => {
      const requestId = randomUUID()
      const ownerRunId = req.label
      // Unique per attempt: retries and review loops reuse the same task and role.
      const nodeId = `${req.roleId.replace(/[^A-Za-z0-9._-]/g, '-')}-${requestId.slice(0, 8)}`
      const tuple = { requestId, ownerRunId, nodeId }
      const timeoutMs = req.role.timeout_minutes ? Math.round(req.role.timeout_minutes * 60_000) : opts.timeoutMs
      // invalid_request responses may carry only the identity fields that were valid
      const mine = (p: any) => !!p && p.requestId === requestId && (p.ownerRunId === undefined || p.ownerRunId === ownerRunId) && (p.nodeId === undefined || p.nodeId === nodeId)

      return await new Promise<RunResult>((resolve, reject) => {
        const unsubs: Array<() => void> = []
        let startTimer: ReturnType<typeof setTimeout> | undefined
        let graceTimer: ReturnType<typeof setTimeout> | undefined
        let settled = false

        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(startTimer); clearTimeout(graceTimer)
          req.signal.removeEventListener('abort', onAbort)
          for (const u of unsubs) { try { u() } catch { /* already gone */ } }
          fn()
        }
        const alive = (p: unknown) => { if (mine(p)) clearTimeout(startTimer) }
        const onAbort = () => {
          clearTimeout(startTimer)
          try { pi.events.emit(DELEGATION_EVENTS.cancel, tuple) } catch { /* best effort */ }
          graceTimer = setTimeout(() => finish(() => resolve({ stopReason: 'aborted', outputText: '' })), abortGraceMs)
        }

        // Subscribe BEFORE emitting: a handler may answer synchronously.
        unsubs.push(pi.events.on(DELEGATION_EVENTS.started, alive))
        let lastKey = ''
        let lastLoggedAt = 0
        unsubs.push(pi.events.on(DELEGATION_EVENTS.update, (p: any) => {
          alive(p)
          if (!process.env.ODD_DEBUG || !mine(p)) return
          // Log on change, plus a heartbeat every 30 s: a long gap between lines means the child (or the provider) is waiting.
          const diag = p.providerDiagnostics ? ` providerDiagnostics=${JSON.stringify(p.providerDiagnostics)}` : ''
          const key = `${p.usage?.turns}|${p.toolCount}|${p.currentTool}|${diag}`
          const now = Date.now()
          if (key === lastKey && now - lastLoggedAt < 30_000) return
          lastKey = key; lastLoggedAt = now
          const u = p.usage ?? {}
          debugLog(ctx.cwd, `update ${nodeId}: t=${Math.round((p.durationMs ?? 0) / 1000)}s turns=${u.turns ?? '-'} tools=${p.toolCount ?? '-'} tool=${p.currentTool ?? '-'} in=${u.input ?? '-'} cacheRead=${u.cacheRead ?? '-'} out=${u.output ?? '-'}${p.model ? ` model=${p.model}` : ''}${diag}`)
        }))
        unsubs.push(pi.events.on(DELEGATION_EVENTS.response, (p) => {
          if (!mine(p)) return
          debugLog(ctx.cwd, `response ${req.roleId} ${nodeId}: ${JSON.stringify(p).slice(0, 4000)}`)
          finish(() => resolve(toRunResult(p)))
        }))

        startTimer = setTimeout(
          () => finish(() => reject(new Error(`no answer from pi-subagents within ${startTimeoutMs} ms (is it installed? pi install npm:pi-subagents)`))),
          startTimeoutMs,
        )
        req.signal.addEventListener('abort', onAbort, { once: true })

        debugLog(ctx.cwd, `request ${req.roleId} agent=${agent} owner=${ownerRunId} node=${nodeId}`)
        try {
          pi.events.emit(DELEGATION_EVENTS.request, {
            ...tuple,
            agent,
            task: req.prompt,
            context: 'fresh',
            cwd: ctx.cwd,
            result: { kind: 'structured', schema: req.outputSchema },
            ...(timeoutMs ? { timeoutMs } : {}),
            ...(req.role.model ? { model: req.role.model } : {}),
            ...(req.role.thinking ? { thinking: req.role.thinking } : {}),
            // Read-only roles only (pi-subagents advises against budgets on writers). Soft = nudge to finalize;
            // the hard cap is twice that, because hitting it turns the run into tool_budget_exhausted and loses the report.
            ...(req.role.readonly && req.role.max_tool_calls ? { toolBudget: { soft: req.role.max_tool_calls, hard: req.role.max_tool_calls * 2 } } : {}),
          })
        } catch (e) {
          finish(() => reject(e))
        }
      })
  }

  return {
    async run(req: RunRequest): Promise<RunResult> {
      // Foreground children do not load the parent's extensions, so mem_* cannot reach them.
      if (req.role.memory !== 'none') {
        throw new Error(`role memory="${req.role.memory}" is not supported with pi-subagents (children load no extensions, so mem_* tools are unavailable). Use memory: none`)
      }
      if (req.signal.aborted) return { stopReason: 'aborted', outputText: '' }
      const agent = agents.ensure(req.roleId, req.role)
      const attempts = 1 + (req.role.readonly ? Math.max(0, opts.retryReadonly ?? 1) : 0)
      let last: RunResult = { stopReason: 'aborted', outputText: '' }
      for (let i = 0; i < attempts; i++) {
        if (req.signal.aborted) return last
        last = await attempt(req, agent)
        const failed = last.stopReason === 'failed' || last.stopReason.startsWith('failed: ')
        if (!failed) return last
        debugLog(ctx.cwd, `attempt ${i + 1}/${attempts} of ${req.roleId} failed: ${last.stopReason}`)
      }
      return last
    },
  }
}
