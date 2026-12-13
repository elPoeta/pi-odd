// Tests for the session-based runner against a FAKE child pi: a node script that speaks
// just enough RPC/JSONL to exercise the client's state machine. No model involved.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPiSessionClient } from '../../src/host/pi/session-client'
import type { RunRequest } from '../../src/core/dispatch'

const FAKE = `#!/usr/bin/env node
const fs = require('fs')
const mode = process.env.FAKE_MODE || 'success'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
if (process.env.SPAWN_LOG) fs.appendFileSync(process.env.SPAWN_LOG, 'spawn\\n')
let buf = ''
let prompts = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    let msg; try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === 'steer') fs.appendFileSync(process.env.STEER_LOG, line + '\\n')
    if (msg.type === 'prompt') { if (process.env.PROMPTS_LOG) fs.appendFileSync(process.env.PROMPTS_LOG, line + '\\n'); prompts += 1; run() }
  }
})
const hold = () => setInterval(() => {}, 1000)
function run() {
  if (process.env.CAPTURE_ARGS) fs.writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify({ argv: process.argv.slice(2), ci: process.env.CI, nodeOptions: process.env.NODE_OPTIONS, reportFile: process.env.ODD_REPORT_FILE }))
  if (mode === 'sleep') return hold()
  if (mode === 'budget') { let n = 0; const iv = setInterval(() => { if (n >= 6) { clearInterval(iv); return hold() } out({ type: 'tool_execution_start', toolCallId: 't' + n, toolName: 'read', args: {} }); n++ }, 40); return }
  if (mode === 'fail' || mode === 'noreply') { out({ type: 'agent_settled', aborted: false }); return hold() }
  if (mode === 'nudge') {
    if (prompts === 1) { out({ type: 'agent_settled', aborted: false }); return }
    fs.writeFileSync(process.env.ODD_REPORT_FILE, JSON.stringify({ status: 'done', summary: 'submitted after nudge' }))
    out({ type: 'agent_settled', aborted: false }); return hold()
  }
  if (mode === 'badreport') { fs.writeFileSync(process.env.ODD_REPORT_FILE, 'definitely not json'); out({ type: 'agent_settled', aborted: false }); return hold() }
  if (mode === 'double') { fs.writeFileSync(process.env.ODD_REPORT_FILE, JSON.stringify(JSON.stringify({ status: 'done', summary: 'nested' }))); out({ type: 'agent_settled', aborted: false }); return hold() }
  out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/thing.ts' } })
  out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', result: {}, isError: false, durationMs: 1234 })
  out({ type: 'turn_end', message: {}, toolResults: [] })
  const rep = process.env.FAKE_REPORT ? JSON.parse(process.env.FAKE_REPORT) : { status: 'done', summary: 'ok', verdict: 'approve' }
  fs.writeFileSync(process.env.ODD_REPORT_FILE, JSON.stringify(rep))
  out({ type: 'agent_settled', aborted: false })
  hold()
}
`

const ROLE = { readonly: true, include_diff: true, tool_deny: [], allow_shell: false, skills: [], require_tests: false, memory: 'none' as const }

let dir: string
let fakePi: string
let env: Record<string, string | undefined>
const savedEnv = { ...process.env }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odd-session-client-'))
  fakePi = join(dir, 'fake-pi')
  writeFileSync(fakePi, FAKE)
  chmodSync(fakePi, 0o755)
  env = { FAKE_MODE: 'success', STEER_LOG: join(dir, 'steer.log'), SPAWN_LOG: join(dir, 'spawn.log'), CAPTURE_ARGS: join(dir, 'args.json'), PROMPTS_LOG: join(dir, 'prompts.log') }
  for (const [k, v] of Object.entries(env)) process.env[k] = v
})
afterEach(() => {
  for (const k of Object.keys(env)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k] }
  rmSync(dir, { recursive: true, force: true })
})

const client = (extra: Record<string, unknown> = {}) =>
  createPiSessionClient({ cwd: dir, piBin: fakePi, ...extra })

const run = (c: ReturnType<typeof client>, extra: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> =>
  c.run({ label: 'feat-a:code-review', roleId: 'dispatch:code-review', prompt: 'PACKET', role: { ...ROLE, ...(extra.role as object ?? {}) } as any, signal: signal ?? new AbortController().signal, ...extra } as RunRequest)

describe('createPiSessionClient', () => {
  it('returns the report the child submits via submit_report, and reports progress', async () => {
    process.env.FAKE_REPORT = JSON.stringify({ status: 'done', summary: 'all good', verdict: 'approve', findings: ['nit'] })
    const progress: string[] = []
    const r = await run(createPiSessionClient({ cwd: dir, piBin: fakePi, onProgress: (l) => progress.push(l) }))
    expect(r.stopReason).toBe('completed')
    expect(r.structured).toMatchObject({ status: 'done', summary: 'all good', findings: ['nit'] })
    expect(progress).toContain('#1 read src/thing.ts')
  })

  it('spawns a lean child: rpc mode, no extensions but submit_report, role tools, session persisted', async () => {
    await run(client())
    const { argv, ci, reportFile } = JSON.parse(readFileSync(process.env.CAPTURE_ARGS!, 'utf8'))
    expect(argv).toContain('--mode'); expect(argv).toContain('rpc')
    expect(argv[argv.indexOf('--no-extensions') + 0]).toBe('--no-extensions')
    expect(argv[argv.indexOf('-e') + 1]).toMatch(/submit-report-extension\.ts$/)
    expect(argv[argv.indexOf('--tools') + 1]).toBe('read,grep,find,ls,submit_report')
    expect(argv).toContain('--no-skills')
    expect(argv[argv.indexOf('--session-dir') + 1]).toBe(join(dir, '.odd', 'sessions'))
    expect(argv).toContain('--name')
    expect(ci).toBe('true')
    expect(reportFile).toMatch(/ODD_REPORT_FILE|odd-child-/)
  })

  it('verify gets the shell; write tools never appear for read-only roles; memory_mb sets the heap; model/thinking pass through', async () => {
    await run(client(), { role: { ...ROLE, allow_shell: true, memory_mb: 1024, model: 'nvidia/fast', thinking: 'low' } })
    const { argv, nodeOptions } = JSON.parse(readFileSync(process.env.CAPTURE_ARGS!, 'utf8'))
    expect(argv[argv.indexOf('--tools') + 1]).toBe('read,grep,find,ls,bash,submit_report')
    expect(argv).toContain('--model')
    expect(argv[argv.indexOf('--model') + 1]).toBe('nvidia/fast')
    expect(argv[argv.indexOf('--thinking') + 1]).toBe('low')
    expect(nodeOptions).toContain('--max-old-space-size=1024')
  })

  it('write tools appear only for writable roles', async () => {
    await run(client(), { role: { ...ROLE, readonly: false, allow_shell: true } })
    const { argv } = JSON.parse(readFileSync(process.env.CAPTURE_ARGS!, 'utf8'))
    expect(argv[argv.indexOf('--tools') + 1]).toBe('read,grep,find,ls,bash,write,edit,submit_report')
  })

  it('fails when the child settles without a report', async () => {
    process.env.FAKE_MODE = 'noreply'
    const r = await run(client({ retryReadonly: 0 }))
    expect(r.stopReason).toMatch(/^failed: child ended without a valid report/)
  })

  it('fails when the report is unreadable', async () => {
    process.env.FAKE_MODE = 'badreport'
    const r = await run(client({ retryReadonly: 0 }))
    expect(r.stopReason).toMatch(/unreadable report/)
  })

  it('accepts a double-encoded report (JSON string inside JSON)', async () => {
    process.env.FAKE_MODE = 'double'
    const r = await run(client())
    expect(r.stopReason).toBe('completed')
    expect(r.structured).toMatchObject({ status: 'done', summary: 'nested' })
  })

  it('kills a child that never finishes (timeout_minutes)', async () => {
    process.env.FAKE_MODE = 'sleep'
    const r = await run(client(), { role: { ...ROLE, timeout_minutes: 0.005 } })
    expect(r.stopReason).toMatch(/^timed_out/)
  }, 10_000)

  it('aborting the signal kills the child', async () => {
    process.env.FAKE_MODE = 'sleep'
    const ac = new AbortController()
    const p = run(client(), {}, ac.signal)
    setTimeout(() => ac.abort(), 150)
    expect((await p).stopReason).toBe('aborted')
  }, 10_000)

  it('soft-steers at the tool budget and hard-kills at twice it', async () => {
    process.env.FAKE_MODE = 'budget'
    const r = await run(client(), { role: { ...ROLE, max_tool_calls: 2 } })
    expect(r.stopReason).toMatch(/^tool_budget_exhausted/)
    expect(readFileSync(process.env.STEER_LOG!, 'utf8')).toContain('Tool budget reached')
  }, 10_000)

  it('writers are never retried after a failure; read-only roles get one retry', async () => {
    process.env.FAKE_MODE = 'fail'
    const reader = await run(client())
    expect(reader.stopReason).toMatch(/^failed/)
    expect(readFileSync(process.env.SPAWN_LOG!, 'utf8').trim().split('\n')).toHaveLength(2)
    const writer = await run(client(), { role: { ...ROLE, readonly: false, allow_shell: true } })
    expect(writer.stopReason).toMatch(/^failed/)
    expect(readFileSync(process.env.SPAWN_LOG!, 'utf8').trim().split('\n')).toHaveLength(3)
  })

  it('nudges once when the child settles without a report, then succeeds', async () => {
    process.env.FAKE_MODE = 'nudge'
    const r = await run(client(), { role: { ...ROLE } })
    expect(r.stopReason).toBe('completed')
    expect(r.structured).toMatchObject({ status: 'done', summary: 'submitted after nudge' })
    expect(readFileSync(process.env.PROMPTS_LOG!, 'utf8').trim().split('\n')).toHaveLength(2)
  }, 10_000)

  it('logs each tool call with its args and outcome, and streams them via onProgress', async () => {
    process.env.ODD_DEBUG = '1'
    try {
      const progress: string[] = []
      const r = await run(createPiSessionClient({ cwd: dir, piBin: fakePi, onProgress: (l) => progress.push(l) }))
      expect(r.stopReason).toBe('completed')
      const log = readFileSync(join(dir, '.odd', 'debug.log'), 'utf8')
      expect(log).toMatch(/tool .* #1 read src\/thing\.ts/)
      expect(log).toMatch(/tool .* #1 read => ok in 1\.2s/)
      expect(progress.some((l) => l.includes('#1 read') && l.includes('src/thing.ts'))).toBe(true)
      expect(progress.some((l) => l.includes('read => ok'))).toBe(true)
    } finally {
      delete process.env.ODD_DEBUG
    }
  }, 10_000)

  it('a child that never reports fails (after a single nudge per attempt)', async () => {
    process.env.FAKE_MODE = 'noreply'
    const r = await run(client({ retryReadonly: 0 }))
    expect(r.stopReason).toMatch(/^failed: child ended without a valid report/)
    expect(readFileSync(process.env.PROMPTS_LOG!, 'utf8').trim().split('\n')).toHaveLength(2)
  }, 10_000)

  it('a missing pi binary fails with a clear message instead of hanging', async () => {
    const r = await run(client({ piBin: join(dir, 'no-such-binary') }))
    expect(r.stopReason).toMatch(/^failed: cannot start/)
  })

  it('the .odd/sessions directory is created for the persisted child session', async () => {
    await run(client())
    expect(existsSync(join(dir, '.odd', 'sessions'))).toBe(true)
  })
})
