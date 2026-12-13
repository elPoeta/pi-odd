/**
 * SubagentClient that runs each child as a REAL pi process: `pi --mode rpc`.
 *
 * Replaces the old in-process pi-subagents runner. The orchestrator never shares a heap
 * with the child: the child gets its own V8, its own event loop, a process group that is
 * SIGKILLed wholesale on timeout/tool budget/abort, and an optional heap ceiling via
 * role.memory_mb (NODE_OPTIONS). While the child runs, the orchestrator is idle-waiting
 * inside this tool call and consumes no model tokens.
 *
 * The child talks RPC/JSONL on stdin/stdout. It reports ONLY through the `submit_report`
 * tool (submit-report-extension.ts), which writes $ODD_REPORT_FILE; the parent reads and
 * validates that file after `agent_settled`. Contract with dispatch.ts is unchanged.
 *
 * Sessions are persisted under <cwd>/.odd/sessions (openable later with /resume) so a
 * dispatched run can be inspected after the fact.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RunRequest, RunResult, SubagentClient } from '../../core/dispatch'
import type { RoleConfig } from '../../core/config'
import { debugLog } from './debug'
import { allowedTools, childSystemPrompt } from './child-spec'

const REPORT_EXTENSION = (() => {
  try { return join(dirname(fileURLToPath(import.meta.url)), 'submit-report-extension.ts') } catch { return join(__dirname ?? '', 'submit-report-extension.ts') }
})()

export interface PiSessionClientOptions {
  /** pi executable. Default: $PI_BIN or "pi" (PATH). */
  piBin?: string
  /** Used as --model when the role sets none ("provider/id"). Default: pi's own default model. */
  defaultModel?: string
  /** Where child sessions are persisted. Default: <cwd>/.odd/sessions. */
  sessionDir?: string
  /** Extra attempts for read-only roles whose child ended `failed` (never your timed_out runs). Default 1. */
  retryReadonly?: number
  /** Live progress for the UI: one short line per tool call / lifecycle event (e.g. "read (#3)"). */
  onProgress?: (line: string) => void
}

const clip = (s: string, n: number) => (s.length > n ? `…${s.slice(-n)}` : s)
const oneLine = (s: string, n = 140) => s.replace(/\s+/g, ' ').trim().slice(0, n)

/** Compact, single-line view of a tool call for logs and the live progress line. */
function summarizeArgs(name: string, args?: Record<string, unknown>): string {
  const a = args ?? {}
  const str = (v: unknown, n = 120) => (typeof v === 'string' && v.trim() ? oneLine(v, n) : '')
  switch (name) {
    case 'bash': return `$ ${str(a.command)}`.trim()
    case 'read':
    case 'write': return str(a.path ?? a.file_path)
    case 'edit': return str(a.path ?? a.file_path)
    case 'grep': return [str(a.pattern, 80) && `"${str(a.pattern, 80)}"`, str(a.path, 60)].filter(Boolean).join(' in ')
    case 'find': return [str(a.pattern, 80), str(a.path, 60)].filter(Boolean).join(' in ')
    case 'ls': return str(a.path) || '.'
    case 'submit_report': return `(${str(a.status, 20) || 'report'})`
    default: { try { return oneLine(JSON.stringify(a), 140) } catch { return '' } }
  }
}
const statsSuffix = (s: { model?: string; turns: number; tools: number; ms: number }) => {
  const parts: string[] = []
  if (s.model) parts.push(`model ${s.model}`)
  if (s.turns) parts.push(`${s.turns} turns`)
  if (s.tools) parts.push(`${s.tools} tool calls`)
  if (s.ms) parts.push(`${(s.ms / 60_000).toFixed(1)} min`)
  return parts.length ? ` [${parts.join(', ')}]` : ''
}

interface AttemptOutcome {
  stopReason: string
  structured?: unknown
  outputText: string
}

export function createPiSessionClient(opts: { cwd: string } & PiSessionClientOptions): SubagentClient {
  const piBin = opts.piBin ?? process.env.PI_BIN ?? 'pi'
  const sessionDir = opts.sessionDir ?? join(opts.cwd, '.odd', 'sessions')
  const retryReadonly = opts.retryReadonly ?? 1

  const attempt = (req: RunRequest): Promise<AttemptOutcome> => {
    const role = req.role
    const cwd = opts.cwd
    const model = role.model ?? opts.defaultModel
    const startedAt = Date.now()
    const timeoutMs = (role.timeout_minutes ?? 30) * 60_000

    const tmp = mkdtempSync(join(tmpdir(), 'odd-child-'))
    const reportFile = join(tmp, 'report.json')
    const promptFile = join(tmp, 'system.md')
    writeFileSync(promptFile, childSystemPrompt(role), 'utf8')
    try { mkdirSync(sessionDir, { recursive: true }) } catch { /* pi falls back to its default session dir */ }

    const args = [
      '--mode', 'rpc',
      '--approve',               // the user asked ODD to run here; do not block on the trust prompt
      '--no-extensions', '-e', REPORT_EXTENSION,
      '--no-skills', '--no-prompt-templates',
      ...(role.inherit_context ? [] : ['--no-context-files']),
      '--system-prompt', promptFile,
      '--tools', allowedTools(role).join(','),
      ...(model ? ['--model', model] : []),
      ...(role.thinking ? ['--thinking', role.thinking] : []),
      '--session-dir', sessionDir,
      '--name', `odd-${req.roleId.replace(/[^A-Za-z0-9_-]+/g, '.')}-${Date.now().toString(36)}`,
    ]
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CI: process.env.CI ?? 'true',
      ODD_REPORT_FILE: reportFile,
    }
    if (role.memory_mb) {
      env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--max-old-space-size=${role.memory_mb}`].filter(Boolean).join(' ')
    }

    debugLog(cwd, `spawn ${req.label}: ${piBin} ${args.join(' ')}`)

    return new Promise<AttemptOutcome>((resolve) => {
      let settled = false
      let killTimer: NodeJS.Timeout | undefined
      let settleTimer: NodeJS.Timeout | undefined
      let killReason: 'timeout' | 'budget' | 'abort' | undefined
      let nudged = false
      let turns = 0, tools = 0, toolBudgetWarned = false
      const pendingTools = new Map<string, { name: string; args: Record<string, unknown> | undefined; n: number }>()
      let lastText = ''
      let spawnError: string | undefined
      let promptRejected: string | undefined
      let stderrTail = ''
      let stdoutBuf = ''

      const child: ChildProcess = spawn(piBin, args, {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      })
      const cleanupTmp = () => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } }
      const send = (obj: unknown) => { try { child.stdin?.write(JSON.stringify(obj) + '\n') } catch { /* dying */ } }
      const killTree = (reason: 'timeout' | 'budget' | 'abort') => {
        if (killReason) return
        killReason = reason
        debugLog(cwd, `kill ${req.label}: ${reason}`)
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch { try { child.kill('SIGKILL') } catch { /* already dead */ } }
      }

      const finish = (code: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(settleTimer)
        req.signal.removeEventListener('abort', onAbort)
        const stats = statsSuffix({ model, turns, tools, ms: Date.now() - startedAt })
        let out: AttemptOutcome
        const raw = existsSync(reportFile) ? safeRead(reportFile) : undefined
        const parsed = raw !== undefined ? tryParseReport(raw) : undefined
        if (parsed?.ok) {
          out = { stopReason: 'completed', structured: parsed.value, outputText: clip(lastText, 2000) }
          debugLog(cwd, `done ${req.label}${stats}`)
        } else if (spawnError) {
          out = { stopReason: `failed: cannot start ${piBin}: ${spawnError}`, outputText: '' }
        } else if (killReason === 'timeout') {
          out = { stopReason: `timed_out: killed after ${(timeoutMs / 60_000).toFixed(1)}m${stats}`, outputText: clip(lastText, 2000) }
        } else if (killReason === 'budget') {
          out = { stopReason: `tool_budget_exhausted: killed after ${tools} tool calls (limit ${role.max_tool_calls})${stats}`, outputText: clip(lastText, 2000) }
        } else if (killReason === 'abort') {
          out = { stopReason: 'aborted', outputText: clip(lastText, 2000) }
        } else if (promptRejected) {
          out = { stopReason: `failed: prompt rejected: ${clip(promptRejected, 300)}`, outputText: clip(lastText, 2000) }
        } else {
          const detail = stderrTail.trim() ? `; stderr: ${clip(stderrTail.trim(), 300)}` : lastText ? `; last message: ${clip(lastText, 300)}` : ''
          const why = raw !== undefined ? '; submit_report wrote an unreadable report' : ''
          out = { stopReason: `failed: child ended without a valid report (exit ${code ?? '?'}${why})${detail}${stats}`, outputText: clip(lastText, 2000) }
        }
        cleanupTmp()
        resolve(out)
      }

      const onSettled = () => {
        // The report file is written synchronously by the submit_report tool before the agent settles.
        const hasReport = existsSync(reportFile) && safeRead(reportFile) !== undefined
        if (!hasReport && !killReason && !promptRejected && !nudged) {
          // Second chance: ask once, in the same session, instead of failing a run that did the work.
          nudged = true
          debugLog(cwd, `no report from ${req.label}; nudging`)
          opts.onProgress?.('child ended without a report — asking it to submit')
          clearTimeout(killTimer)
          killTimer = setTimeout(() => killTree('timeout'), 3 * 60_000)
          send({ type: 'prompt', message: 'You ended your turn without calling submit_report. Call submit_report NOW, as your only action in this turn, with FLAT arguments (status, summary, and optionally verdict, findings, decisions, files_touched, tests_command, tests_result, details). Do not write anything else.' })
          return
        }
        try { child.stdin?.end() } catch { /* ignore */ }
        finish(null) // report is on disk by now; the process is no longer needed
        settleTimer = setTimeout(() => {
          killTreeSoon()
        }, 2000)
        settleTimer.unref?.()
      }

      const killTreeSoon = () => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM')
          else child.kill('SIGTERM')
        } catch { /* already gone */ }
      }

      const handleLine = (line: string) => {
        if (!line.trim()) return
        let ev: any
        try { ev = JSON.parse(line) } catch { return }
        switch (ev?.type) {
          case 'response':
            if (ev.command === 'prompt' && ev.success === false) promptRejected = String(ev.error ?? ev.message ?? 'unknown error')
            break
          case 'turn_end':
            turns += 1
            break
          case 'tool_execution_start': {
            tools += 1
            const toolName = typeof ev.toolName === 'string' ? ev.toolName : 'tool'
            const args = (ev.args && typeof ev.args === 'object' ? ev.args : undefined) as Record<string, unknown> | undefined
            pendingTools.set(String(ev.toolCallId ?? tools), { name: toolName, args, n: tools })
            const summary = summarizeArgs(toolName, args)
            debugLog(cwd, `tool ${req.label}: #${tools} ${toolName} ${summary}`)
            opts.onProgress?.(`#${tools} ${toolName} ${summary}`.trim())
            const limit = role.readonly ? role.max_tool_calls : undefined
            if (limit) {
              if (tools === limit + 1 && !toolBudgetWarned) {
                toolBudgetWarned = true
                send({ type: 'steer', message: `Tool budget reached (${limit}). Stop exploring and call submit_report NOW with what you have.` })
              } else if (tools >= 2 * limit) {
                killTree('budget')
              }
            }
            break
          }
          case 'tool_execution_end': {
            const id = String(ev.toolCallId ?? '')
            const p = pendingTools.get(id)
            const ok = ev.isError !== true
            const secs = typeof ev.durationMs === 'number' ? `${(ev.durationMs / 1000).toFixed(1)}s` : ''
            const name = p?.name ?? (typeof ev.toolName === 'string' ? ev.toolName : 'tool')
            debugLog(cwd, `tool ${req.label}: ${p ? `#${p.n} ` : ''}${name} => ${ok ? 'ok' : 'FAIL'}${secs ? ` in ${secs}` : ''}`)
            opts.onProgress?.(`${name} => ${ok ? 'ok' : 'FAIL'}${secs ? ` (${secs})` : ''}`)
            if (p) pendingTools.delete(id)
            break
          }
          case 'message_end': {
            const m = ev.message
            if (m?.role === 'assistant' && Array.isArray(m.content)) {
              lastText = m.content.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text ?? '')).join('\n') || lastText
            }
            break
          }
          case 'agent_settled':
            debugLog(cwd, `settled ${req.label} after ${turns} turns, ${tools} tool calls`)
            onSettled()
            break
          case 'extension_error':
            debugLog(cwd, `child extension error (${ev.extensionPath ?? '?'}): ${ev.error ?? ''}`)
            break
        }
      }

      const onAbort = () => killTree('abort')
      req.signal.addEventListener('abort', onAbort, { once: true })
      if (req.signal.aborted) killTree('abort')

      killTimer = setTimeout(() => killTree('timeout'), timeoutMs)
      child.stdout!.setEncoding('utf8')
      child.stdout!.on('data', (chunk: string) => {
        stdoutBuf += chunk
        let i: number
        while ((i = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, i); stdoutBuf = stdoutBuf.slice(i + 1)
          handleLine(line)
        }
      })
      child.stderr!.setEncoding('utf8')
      child.stderr!.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-8000) })
      child.on('error', (err) => { spawnError = err.message; finish(null) })
      child.on('close', (code) => { clearTimeout(settleTimer); finish(code) })

      // Send the work order. The child answers with events; agent_settled ends the run.
      send({ id: 'odd-prompt', type: 'prompt', message: req.prompt })
    })
  }

  return {
    async run(req: RunRequest): Promise<RunResult> {
      const maxAttempts = req.role.readonly ? retryReadonly + 1 : 1
      let last: AttemptOutcome | undefined
      for (let i = 0; i < maxAttempts; i++) {
        last = await attempt(req)
        const retryable = last.stopReason.startsWith('failed') && !last.stopReason.startsWith('failed: cannot start')
        if (!retryable || i === maxAttempts - 1) return last
        debugLog(opts.cwd, `retrying ${req.label} after ${last.stopReason}`)
      }
      return last!
    },
  }
}

function safeRead(file: string): string | undefined {
  try { return readFileSync(file, 'utf8') } catch { return undefined }
}

/** Accepts a JSON object, tolerating a double-encoded string (a known weakness of some models). */
function tryParseReport(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    let v = JSON.parse(raw)
    if (typeof v === 'string') v = JSON.parse(v)
    if (v && typeof v === 'object' && !Array.isArray(v)) return { ok: true, value: v }
    return { ok: false }
  } catch { return { ok: false } }
}
