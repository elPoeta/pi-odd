// Drives the real extension factory against a fake ExtensionAPI (same call shapes as Pi 1.8).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createOddExtension } from '../../src/host/pi/index'
import { DELEGATION_EVENTS } from '../../src/host/pi/subagent-client'
import { RUNTIME_AGENT_REGISTER_EVENT } from '../../src/host/pi/role-agents'

const BUILTIN = join(__dirname, '..', '..', 'builtin-skills')

function fakePi(flags: Record<string, unknown> = {}) {
  const tools = new Map<string, any>(), commands = new Map<string, any>(), handlers = new Map<string, Array<(e: any, c: any) => any>>()
  const listeners = new Map<string, Array<(p: unknown) => void>>()
  const sent: Array<{ text: string; opts: unknown }> = []
  const entries: any[] = []
  const events = {
    on(e: string, h: (p: unknown) => void) { (listeners.get(e) ?? listeners.set(e, []).get(e)!).push(h); return () => undefined },
    emit(e: string, p: unknown) { for (const h of listeners.get(e) ?? []) h(p) },
  }
  const pi: any = {
    events,
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, o: any) => commands.set(n, o),
    registerFlag: () => undefined,
    getFlag: (n: string) => flags[n],
    on: (e: string, h: any) => { (handlers.get(e) ?? handlers.set(e, []).get(e)!).push(h); return () => undefined },
    appendEntry: (type: string, data: unknown) => entries.push({ type: 'custom', customType: type, data }),
    getAllTools: () => [...tools.values()].map((t) => ({ name: t.name })),
    sendUserMessage: (text: string, opts: unknown) => sent.push({ text, opts }),
  }
  const emit = async (name: string, event: any, ctx: any) => { let last: any; for (const h of handlers.get(name) ?? []) last = (await h(event, ctx)) ?? last; return last }
  return { pi, tools, commands, events, sent, entries, emit }
}

function project() {
  const d = mkdtempSync(join(tmpdir(), 'oddx-'))
  execFileSync('git', ['init', '-q', '-b', 'work'], { cwd: d })
  return d
}

async function boot(flags: Record<string, unknown> = {}) {
  const cwd = project()
  const f = fakePi(flags)
  createOddExtension({ builtinDirs: [BUILTIN], home: mkdtempSync(join(tmpdir(), 'oddh-')) })(f.pi)
  const ctx: any = { cwd, hasUI: false, sessionManager: { getEntries: () => f.entries }, isIdle: () => true, ui: { notify: () => undefined } }
  const call = async (name: string, params: Record<string, unknown> = {}, c: any = ctx) => {
    const r = await f.tools.get(name).execute('id', params, undefined, undefined, c)
    return r.content[0].text as string
  }
  const guard = (toolName: string, input: Record<string, unknown>, c: any = ctx) => f.emit('tool_call', { type: 'tool_call', toolName, input }, c)
  return { cwd, ctx, call, guard, ...f }
}

describe('registration', () => {
  it('registers the odd_* protocol, all sequential, and the human commands', async () => {
    const { tools, commands } = await boot()
    expect([...tools.keys()].sort()).toEqual([
      'odd_commit', 'odd_delegate', 'odd_dispatch', 'odd_init', 'odd_memory_capture', 'odd_memory_recall', 'odd_skill_list', 'odd_skill_load',
      'odd_task_advance', 'odd_task_answer', 'odd_task_archive', 'odd_task_check', 'odd_task_create', 'odd_task_list', 'odd_task_note', 'odd_task_read', 'odd_task_unblock',
    ])
    for (const t of tools.values()) { expect(t.executionMode).toBe('sequential'); expect(t.promptSnippet).toBeTruthy(); expect(t.parameters.type).toBe('object') }
    expect([...commands.keys()].sort()).toEqual(['odd-detach', 'odd-init', 'odd-memory', 'odd-resume', 'odd-skills', 'odd-status'])
  })
})

describe('protocol flow through the tools', () => {
  it('create -> read -> note -> check -> advance, with skills served from the bundle', async () => {
    const { call } = await boot()
    expect(await call('odd_task_list')).toMatch(/No ODD tasks yet[\s\S]*not initialized/)
    const created = await call('odd_task_create', { name: 'feat-a', type: 'feature', goal: 'Add login' })
    expect(created).toMatch(/ODD was not set up/); expect(created).toContain('id: feat-a')
    expect(await call('odd_task_read', { name: 'feat-a' })).toMatch(/^\[odd\] phase=story mode=inline skill=story@builtin/)
    expect(await call('odd_skill_load', { name: 'odd-orchestrator' })).toContain('# Skill: odd-orchestrator (builtin)')
    await call('odd_task_note', { name: 'feat-a', section: 'Test list', mode: 'replace', text: '- [ ] logs in (endpoint)\n- [ ] rejects bad password (endpoint)' })
    expect(await call('odd_task_check', { name: 'feat-a', item: 'logs in' })).toBe('Test list: 1/2 done')
    await expect(call('odd_task_note', { name: 'feat-a', section: 'Nope', text: 'x' })).rejects.toThrow(/Unknown section/)
    expect(await call('odd_task_advance', { name: 'feat-a', outcome: 'done', summary: '2 criteria' })).toMatch(/status=in_progress phase=pair/)
    expect(await call('odd_task_read', { name: 'feat-a', view: 'full' })).toContain('## Log')
    expect(await call('odd_memory_recall', { name: 'feat-a' }).catch((e) => String(e))).toMatch(/disabled/)
  })
  it('does not work in the home folder', async () => {
    const f = fakePi(); const home = mkdtempSync(join(tmpdir(), 'oddh-'))
    createOddExtension({ builtinDirs: [BUILTIN], home })(f.pi)
    await expect(f.tools.get('odd_task_list').execute('id', {}, undefined, undefined, { cwd: home })).rejects.toThrow(/home folder/)
  })
})

describe('guards', () => {
  it('do nothing in a project without .odd/', async () => {
    const { guard } = await boot()
    expect(await guard('bash', { command: 'git commit -m x' })).toBeUndefined()
  })
  it('block git mutation, task-file writes and the generic subagent tool in an ODD project', async () => {
    const { call, guard, cwd } = await boot()
    await call('odd_task_create', { name: 'feat-a', type: 'feature', phase: 'pair' })
    expect(await guard('bash', { command: 'git commit -m x' })).toMatchObject({ block: true, reason: expect.stringContaining('odd_commit') })
    expect(await guard('powershell', { command: 'git push' })).toMatchObject({ block: true })
    expect(await guard('bash', { command: 'git status' })).toBeUndefined()
    expect(await guard('write', { path: '.odd/tasks/feat-a.md', content: 'x' })).toMatchObject({ block: true, reason: expect.stringContaining('odd_task_') })
    expect(await guard('edit', { path: join(cwd, '.odd', 'tasks', 'feat-a.md') })).toMatchObject({ block: true })
    expect(await guard('write', { path: 'src/a.ts', content: 'x' })).toBeUndefined()
    expect(await guard('subagent', { agent: 'worker' })).toMatchObject({ block: true, reason: expect.stringContaining('odd_dispatch') })
  })
  it('read-only phases block project writes but not AGENTS.md; a later phase unblocks', async () => {
    const { call, guard } = await boot()
    await call('odd_task_create', { name: 'feat-a', type: 'feature' }) // story phase
    expect(await guard('write', { path: 'src/a.ts', content: 'x' })).toMatchObject({ block: true, reason: expect.stringContaining('"story" phase') })
    expect(await guard('write', { path: 'AGENTS.md', content: 'x' })).toBeUndefined()
    await call('odd_task_advance', { name: 'feat-a', outcome: 'done', summary: 's' })
    expect(await guard('write', { path: 'src/a.ts', content: 'x' })).toBeUndefined()
  })
  it('/odd-detach lifts the read-only guard', async () => {
    const { call, guard, commands, ctx } = await boot()
    await call('odd_task_create', { name: 'feat-a', type: 'feature' })
    await commands.get('odd-detach').handler('', ctx)
    expect(await guard('write', { path: 'src/a.ts', content: 'x' })).toBeUndefined()
  })
  it('guards.enabled: false switches everything off', async () => {
    const { call, guard, cwd } = await boot()
    await call('odd_init')
    writeFileSync(join(cwd, '.odd', 'config.yml'), 'guards:\n  enabled: false\n')
    expect(await guard('bash', { command: 'git commit -m x' })).toBeUndefined()
  })
})

describe('persona', () => {
  it('is injected only in ODD projects (or with --odd), and names the active task', async () => {
    const plain = await boot()
    const ev = () => ({ type: 'before_agent_start', systemPromptOptions: { sections: {} as Record<string, string> } })
    const e1 = ev(); await plain.emit('before_agent_start', e1, plain.ctx)
    expect(e1.systemPromptOptions.sections).toEqual({})
    await plain.call('odd_task_create', { name: 'feat-a', type: 'feature' })
    const e2 = ev(); await plain.emit('before_agent_start', e2, plain.ctx)
    expect(e2.systemPromptOptions.sections.odd_protocol).toContain('odd-orchestrator'); expect(e2.systemPromptOptions.sections.odd_protocol).toContain('"feat-a"')
    const flagged = await boot({ odd: true })
    const e3 = ev(); await flagged.emit('before_agent_start', e3, flagged.ctx)
    expect(e3.systemPromptOptions.sections.odd_protocol).toBeDefined()
  })
  it('restores the active task from session entries', async () => {
    const b = await boot()
    b.entries.push({ type: 'custom', customType: 'odd-active', data: { name: 'old-task' } })
    await b.emit('session_start', { type: 'session_start' }, b.ctx)
    await b.call('odd_init')
    const e = { type: 'before_agent_start', systemPromptOptions: { sections: {} as Record<string, string> } }
    await b.emit('before_agent_start', e, b.ctx)
    expect(e.systemPromptOptions.sections.odd_protocol).toContain('"old-task"')
  })
})

describe('/odd-resume', () => {
  it('sends the resume request, as a follow-up when the agent is busy', async () => {
    const { call, commands, ctx, sent } = await boot()
    await call('odd_task_create', { name: 'feat-a', type: 'feature' })
    await commands.get('odd-resume').handler('feat-a', ctx)
    expect(sent[0]!.text).toContain('odd-orchestrator'); expect(sent[0]!.opts).toBeUndefined()
    await commands.get('odd-resume').handler('feat-a', { ...ctx, isIdle: () => false })
    expect(sent[1]!.opts).toEqual({ deliverAs: 'followUp' })
  })
  it('--new opens a fresh session and sends the request there', async () => {
    const { call, commands, ctx } = await boot()
    await call('odd_task_create', { name: 'feat-a', type: 'feature' })
    const got: string[] = []
    const c = { ...ctx, newSession: async (o: any) => { await o.withSession({ sendUserMessage: async (t: string) => got.push(t) }); return { cancelled: false } } }
    await commands.get('odd-resume').handler('feat-a --new', c)
    expect(got[0]).toContain('"feat-a"')
  })
})

describe('odd_dispatch over a fake pi-subagents', () => {
  function respond(b: Awaited<ReturnType<typeof boot>>, report: object, seen: any[]) {
    b.events.on(RUNTIME_AGENT_REGISTER_EVENT, (p: any) => { p.result = { ok: true, registration: { dispose() {} } } })
    b.events.on(DELEGATION_EVENTS.request, (req: any) => {
      seen.push(req)
      queueMicrotask(() => b.events.emit(DELEGATION_EVENTS.response, { requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId, status: 'completed', result: report }))
    })
  }
  it('runs code-review in the child, records it and advances; the child gets a read-only agent', async () => {
    const b = await boot(); const seen: any[] = []
    await b.call('odd_task_create', { name: 'feat-a', type: 'feature', phase: 'code-review', goal: 'g' })
    const regs: any[] = []; b.events.on(RUNTIME_AGENT_REGISTER_EVENT, (p: any) => regs.push(p))
    respond(b, { status: 'done', summary: 'looks good', verdict: 'approve', details: '### Review\nok' }, seen)
    const out = await b.call('odd_dispatch', { name: 'feat-a' })
    expect(out).toMatch(/outcome=done -> status=in_progress phase=verify/)
    expect(seen[0]).toMatchObject({ agent: 'odd.dispatch.code-review', context: 'fresh', cwd: b.cwd, result: { kind: 'structured' } })
    expect(regs[0].definition.tools).toEqual(['read', 'grep', 'find', 'ls'])
    expect(await b.call('odd_task_read', { name: 'feat-a', view: 'full' })).toContain('### code-review (loop 1')
  })
  it('without pi-subagents installed the error says what to do and the task is untouched', async () => {
    const b = await boot()
    await b.call('odd_task_create', { name: 'feat-a', type: 'feature', phase: 'code-review' })
    await expect(b.call('odd_dispatch', { name: 'feat-a' })).rejects.toThrow(/pi-subagents is not installed/)
    const t = await b.call('odd_task_read', { name: 'feat-a', view: 'full' })
    expect(t).toContain('status: todo'); expect(t).toContain('step_retries: 0') // no failed attempt was recorded
  })
  it('a blocked task cannot be dispatched', async () => {
    const b = await boot()
    await b.call('odd_task_create', { name: 'p-01', type: 'feature' })
    await b.call('odd_task_create', { name: 'p-02', type: 'feature', phase: 'code-review', blocked_by: 'p-01' })
    await expect(b.call('odd_dispatch', { name: 'p-02' })).rejects.toThrow(/blocked by p-01/)
  })
})

describe('odd_commit through the tool', () => {
  it('commits in ship, refuses elsewhere', async () => {
    const b = await boot()
    const g = (...a: string[]) => execFileSync('git', a, { cwd: b.cwd, encoding: 'utf8' })
    g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false')
    writeFileSync(join(b.cwd, 'x.txt'), '1'); g('add', '.'); g('commit', '-qm', 'init')
    await b.call('odd_task_create', { name: 'fix-a', type: 'hotfix', phase: 'ship' })
    mkdirSync(join(b.cwd, 'src')); writeFileSync(join(b.cwd, 'src', 'a.ts'), 'x')
    expect(await b.call('odd_commit', { name: 'fix-a', message: 'Fix crash on empty input', paths: 'src/a.ts' })).toMatch(/committed [0-9a-f]+ on work/)
    await b.call('odd_task_create', { name: 'fix-b', type: 'hotfix' })
    writeFileSync(join(b.cwd, 'src', 'b.ts'), 'y')
    await expect(b.call('odd_commit', { name: 'fix-b', message: 'm', paths: 'src/b.ts' })).rejects.toThrow(/odd_commit refused: .*only allowed in phase/)
  })
})
