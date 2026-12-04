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
 * UNVERIFIED against a live pi-subagents (settle with the smoke test, see README of this folder):
 *   1. the values of response.status (only "completed" is treated as success),
 *   2. the exact shape of response.result in structured mode (parseReport validates it anyway),
 *   3. the payload of the cancel event (assumed to be the same identity tuple).
 */
import { randomUUID } from 'node:crypto'
import type { RunRequest, RunResult, SubagentClient } from '../../core/dispatch'
import type { PiLike, RoleAgents } from './role-agents'

export const DELEGATION_EVENTS = {
  request: 'prompt-template:subagent:request',
  started: 'prompt-template:subagent:started',
  update: 'prompt-template:subagent:update',
  response: 'prompt-template:subagent:response',
  cancel: 'prompt-template:subagent:cancel',
} as const

export interface PiSubagentsClientOptions {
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

export function toRunResult(response: any): RunResult {
  const status = String(response?.status)
  const detail = errorText(response?.error)
  const stopReason = status === 'completed' ? 'completed' : detail ? `${status}: ${detail}` : status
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

  return {
    async run(req: RunRequest): Promise<RunResult> {
      // Foreground children do not load the parent's extensions, so mem_* cannot reach them.
      if (req.role.memory !== 'none') {
        throw new Error(`role memory="${req.role.memory}" is not supported with pi-subagents (children load no extensions, so mem_* tools are unavailable). Use memory: none`)
      }
      if (req.signal.aborted) return { stopReason: 'aborted', outputText: '' }
      const agent = agents.ensure(req.roleId, req.role)

      const requestId = randomUUID()
      const ownerRunId = req.label
      // Unique per attempt: retries and review loops reuse the same task and role.
      const nodeId = `${req.roleId.replace(/[^A-Za-z0-9._-]/g, '-')}-${requestId.slice(0, 8)}`
      const tuple = { requestId, ownerRunId, nodeId }
      const mine = (p: any) => !!p && p.requestId === requestId && p.ownerRunId === ownerRunId && p.nodeId === nodeId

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
        unsubs.push(pi.events.on(DELEGATION_EVENTS.update, alive))
        unsubs.push(pi.events.on(DELEGATION_EVENTS.response, (p) => {
          if (!mine(p)) return
          // ODD_DEBUG=1 prints the raw response: use it to settle the UNVERIFIED items in the header.
          if (process.env.ODD_DEBUG) console.error('[odd] delegation response', JSON.stringify(p).slice(0, 4000))
          finish(() => resolve(toRunResult(p)))
        }))

        startTimer = setTimeout(
          () => finish(() => reject(new Error(`no answer from pi-subagents within ${startTimeoutMs} ms (is it installed? pi install npm:pi-subagents)`))),
          startTimeoutMs,
        )
        req.signal.addEventListener('abort', onAbort, { once: true })

        try {
          pi.events.emit(DELEGATION_EVENTS.request, {
            ...tuple,
            agent,
            task: req.prompt,
            context: 'fresh',
            cwd: ctx.cwd,
            result: { kind: 'structured', schema: req.outputSchema },
            ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          })
        } catch (e) {
          finish(() => reject(e))
        }
      })
    },
  }
}
