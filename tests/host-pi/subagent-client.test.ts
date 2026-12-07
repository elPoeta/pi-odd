// These tests pin OUR side of the contract against a fake event bus. They encode assumptions
// about pi-subagents (see the UNVERIFIED list in subagent-client.ts); they do not prove them.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPiSubagentsClient, DELEGATION_EVENTS } from '../../src/host/pi/subagent-client'
import { RoleAgents, RUNTIME_AGENT_REGISTER_EVENT, allowedTools } from '../../src/host/pi/role-agents'

const ROLE: any = { readonly: true, include_diff: true, tool_deny: [], allow_shell: false, skills: [], require_tests: false, memory: 'none' }

function fakePi(opts: { register?: 'ok' | 'none'; respond?: (req: any, bus: Bus) => void } = {}) {
  const handlers = new Map<string, Array<(p: unknown) => void>>()
  const log: Array<{ event: string; payload: any }> = []
  const bus: Bus = {
    on(e, h) { (handlers.get(e) ?? handlers.set(e, []).get(e)!).push(h); return () => { handlers.set(e, (handlers.get(e) ?? []).filter((x) => x !== h)) } },
    emit(e, p: any) {
      log.push({ event: e, payload: p })
      if (e === RUNTIME_AGENT_REGISTER_EVENT && opts.register !== 'none') p.result = { ok: true, registration: { dispose() { log.push({ event: 'disposed', payload: p.name }) } } }
      if (e === DELEGATION_EVENTS.request) opts.respond?.(p, bus)
      for (const h of handlers.get(e) ?? []) h(p)
    },
  }
  return { pi: { events: bus }, log }
}
type Bus = { on(e: string, h: (p: unknown) => void): () => void; emit(e: string, p: unknown): void }

const reply = (bus: Bus, req: any, extra: object) =>
  queueMicrotask(() => bus.emit(DELEGATION_EVENTS.response, { requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId, ...extra }))

const run = (c: ReturnType<typeof createPiSubagentsClient>, extra: object = {}, signal = new AbortController().signal) =>
  c.run({ label: 'task-a:code-review', roleId: 'dispatch:code-review', prompt: 'PACKET', outputSchema: { type: 'object' } as any, role: ROLE, signal, ...extra } as any)

describe('role tool allowlists', () => {
  it('read-only role has no shell, no write, no edit', () => expect(allowedTools(ROLE)).toEqual(['read', 'grep', 'find', 'ls']))
  it('verify keeps the shell but cannot write', () => expect(allowedTools({ ...ROLE, allow_shell: true })).toEqual(['read', 'grep', 'find', 'ls', 'bash']))
  it('implement can edit and run', () => expect(allowedTools({ ...ROLE, readonly: false, allow_shell: true })).toEqual(['read', 'grep', 'find', 'ls', 'bash', 'write', 'edit']))
  it('never names an odd_* or mem_* tool', () => {
    for (const r of [ROLE, { ...ROLE, readonly: false }]) expect(allowedTools(r).some((t) => /^(odd_|mem_)/.test(t))).toBe(false)
  })
})

describe('retry of read-only roles', () => {
  const scripted = (statuses: string[]) => {
    let n = 0
    return fakePi({ respond: (req, bus) => reply(bus, req, statuses[n++] === 'ok' ? { status: 'completed', result: { kind: 'structured', value: { ok: 1 } } } : { status: 'failed', error: 'read failed (exit 1): EISDIR' }) })
  }
  const count = (log: Array<{ event: string }>) => log.filter((l) => l.event === DELEGATION_EVENTS.request).length

  it('retries once when a read-only child ends failed, with a fresh node each time', async () => {
    const { pi, log } = scripted(['bad', 'ok'])
    const r = await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))
    expect(r).toMatchObject({ stopReason: 'completed', structured: { ok: 1 } })
    const nodes = log.filter((l) => l.event === DELEGATION_EVENTS.request).map((l) => l.payload.nodeId)
    expect(nodes).toHaveLength(2); expect(new Set(nodes).size).toBe(2)
  })
  it('gives up after the retry and reports the child\'s own error', async () => {
    const { pi, log } = scripted(['bad', 'bad', 'ok'])
    const r = await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))
    expect(r.stopReason).toBe('failed: EISDIR'.replace('EISDIR', 'read failed (exit 1): EISDIR')); expect(count(log)).toBe(2)
  })
  it('never retries a writer (implement) or a non-failed status', async () => {
    const w = scripted(['bad', 'ok'])
    await run(createPiSubagentsClient(w.pi, { cwd: '/p' }, new RoleAgents(w.pi)), { role: { ...ROLE, readonly: false } })
    expect(count(w.log)).toBe(1)
    const t = fakePi({ respond: (req, bus) => reply(bus, req, { status: 'timed_out' }) })
    expect((await run(createPiSubagentsClient(t.pi, { cwd: '/p' }, new RoleAgents(t.pi)))).stopReason).toBe('timed_out'); expect(count(t.log)).toBe(1)
  })
  it('retryReadonly: 0 switches it off', async () => {
    const { pi, log } = scripted(['bad', 'ok'])
    await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi), { retryReadonly: 0 }))
    expect(count(log)).toBe(1)
  })
  it('matches an invalid_request answer that carries only the requestId', async () => {
    const { pi } = fakePi({ respond: (req, bus) => queueMicrotask(() => bus.emit(DELEGATION_EVENTS.response, { requestId: req.requestId, status: 'invalid_request', error: 'bad schema' })) })
    expect((await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))).stopReason).toBe('invalid_request: bad schema')
  })
})

describe('createPiSubagentsClient', () => {
  it('registers the agent once, sends a structured fresh-context request and maps the response', async () => {
    const { pi, log } = fakePi({ respond: (req, bus) => reply(bus, req, { status: 'completed', result: { status: 'done', summary: 's' } }) })
    const agents = new RoleAgents(pi)
    const c = createPiSubagentsClient(pi, { cwd: '/proj' }, agents)
    const a = await run(c); const b = await run(c)
    expect(a).toEqual({ stopReason: 'completed', structured: { status: 'done', summary: 's' }, outputText: '' })
    expect(b.stopReason).toBe('completed')
    expect(log.filter((l) => l.event === RUNTIME_AGENT_REGISTER_EVENT)).toHaveLength(1)
    const req = log.filter((l) => l.event === DELEGATION_EVENTS.request)[0]!.payload
    expect(req).toMatchObject({ agent: 'odd.dispatch.code-review', task: 'PACKET', context: 'fresh', cwd: '/proj', ownerRunId: 'task-a:code-review', result: { kind: 'structured' } })
    const nodes = log.filter((l) => l.event === DELEGATION_EVENTS.request).map((l) => l.payload.nodeId)
    expect(new Set(nodes).size).toBe(2) // unique node per attempt
  })

  it('unwraps a { kind: "structured", value } result', async () => {
    const { pi } = fakePi({ respond: (req, bus) => reply(bus, req, { status: 'completed', result: { kind: 'structured', value: { ok: 1 } } }) })
    expect((await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))).structured).toEqual({ ok: 1 })
  })

  it('anything but "completed" is a failure with the error text', async () => {
    const { pi } = fakePi({ respond: (req, bus) => reply(bus, req, { status: 'failed', error: { code: 'boom', message: 'bad' } }) })
    const r = await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))
    expect(r.stopReason).toBe('failed: boom: bad')
  })

  it('ignores responses for other attempts', async () => {
    const { pi } = fakePi({ respond: (req, bus) => { reply(bus, { ...req, requestId: 'other' }, { status: 'completed', result: 'X' }); reply(bus, req, { status: 'completed', result: { mine: true } }) } })
    expect((await run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))).structured).toEqual({ mine: true })
  })

  it('rejects when nobody handles the agent registration (pi-subagents missing)', async () => {
    const { pi } = fakePi({ register: 'none' })
    await expect(run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)))).rejects.toThrow(/pi-subagents is not installed/)
  })

  it('rejects when the request is never answered', async () => {
    const { pi } = fakePi()
    await expect(run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi), { startTimeoutMs: 20 }))).rejects.toThrow(/no answer from pi-subagents/)
  })

  it('refuses memory: read instead of silently ignoring it', async () => {
    const { pi } = fakePi()
    await expect(run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi)), { role: { ...ROLE, memory: 'read' } })).rejects.toThrow(/not supported/)
  })

  it('emits a cancel for the exact tuple on abort and gives up after the grace period', async () => {
    const { pi, log } = fakePi({ respond: (req, bus) => queueMicrotask(() => bus.emit(DELEGATION_EVENTS.started, { requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId })) })
    const ac = new AbortController()
    const p = run(createPiSubagentsClient(pi, { cwd: '/p' }, new RoleAgents(pi), { abortGraceMs: 20 }), {}, ac.signal)
    setTimeout(() => ac.abort(), 5)
    expect((await p).stopReason).toBe('aborted')
    const cancel = log.find((l) => l.event === DELEGATION_EVENTS.cancel)!.payload
    const req = log.find((l) => l.event === DELEGATION_EVENTS.request)!.payload
    expect(cancel).toEqual({ requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId })
  })

  it('re-registers when the role config changes and disposes the old registration', async () => {
    const { pi, log } = fakePi({ respond: (req, bus) => reply(bus, req, { status: 'completed', result: {} }) })
    const agents = new RoleAgents(pi)
    const c = createPiSubagentsClient(pi, { cwd: '/p' }, agents)
    await run(c); await run(c, { role: { ...ROLE, allow_shell: true } })
    expect(log.filter((l) => l.event === RUNTIME_AGENT_REGISTER_EVENT)).toHaveLength(2)
    expect(log.some((l) => l.event === 'disposed')).toBe(true)
    agents.disposeAll()
  })
})

describe('ODD_DEBUG log file', () => {
  it('writes request, update and response to <project>/.odd/debug.log, and nothing when off', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'oddlog-'))
    const { pi } = fakePi({ respond: (req, bus) => { bus.emit(DELEGATION_EVENTS.update, { requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId, currentTool: 'read', toolCount: 3 }); reply(bus, req, { status: 'failed', error: 'read failed (exit 1): EISDIR' }) } })
    delete process.env.ODD_DEBUG
    await run(createPiSubagentsClient(pi, { cwd }, new RoleAgents(pi), { retryReadonly: 0 }))
    expect(() => readFileSync(join(cwd, '.odd', 'debug.log'), 'utf8')).toThrow()
    process.env.ODD_DEBUG = '1'
    try { await run(createPiSubagentsClient(pi, { cwd }, new RoleAgents(pi), { retryReadonly: 0 })) } finally { delete process.env.ODD_DEBUG }
    const log = readFileSync(join(cwd, '.odd', 'debug.log'), 'utf8')
    expect(log).toMatch(/request dispatch:code-review agent=odd\.dispatch\.code-review/)
    expect(log).toMatch(/update .*tool=read toolCount=3/)
    expect(log).toMatch(/response dispatch:code-review .*EISDIR/)
  })
})
