import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { commitForTask, isSecretLike, parsePorcelainZ } from '../../src/core/commit'
import { DEFAULT_CONFIG, parseConfig, DEFAULT_CONFIG_YAML } from '../../src/core/config'
import { parseReport, toAdvanceInput } from '../../src/core/contract'
import { delegateWork, dispatchPhase, type SubagentClient } from '../../src/core/dispatch'
import { buildPacket } from '../../src/core/packet'
import { resolveProject } from '../../src/core/project'
import { checkRegistry, loadResolvedSkill, scanRegistry } from '../../src/core/registry'
import { archiveTask, createTask, formatStatus, initOdd, listTasks, loadConfig, mutateTask, readTask, unresolvedBlockers } from '../../src/core/store'
import { appendToSection, briefTask, checkItem, demote, getSection, parseTask, sectionProgress, serializeTask, setSection } from '../../src/core/task'
import { advance, resolveInput } from '../../src/core/workflow'

const tmp = () => mkdtempSync(join(tmpdir(), 'odd-'))
const BUILTIN = join(__dirname, '..', '..', 'builtin-skills')
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' })
function repo() {
  const d = tmp()
  git(d, 'init', '-q', '-b', 'work'); git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't'); git(d, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(d, 'a.txt'), '1'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'init')
  return d
}

describe('config', () => {
  it('default yaml parses to the default config', () => {
    const c = parseConfig(DEFAULT_CONFIG_YAML)
    expect(c.workflows).toEqual(DEFAULT_CONFIG.workflows)
    expect(Object.keys(c.dispatch)).toEqual(['code-review', 'verify'])
    expect(Object.keys(c.delegate)).toEqual(['implement', 'explore'])
    expect(c.guards.readonly_phases).toContain('grill')
  })
  it('rejects a dispatch entry that is not a phase', () => {
    expect(() => parseConfig('dispatch:\n  nope: {}\n')).toThrow(/not a phase/)
  })
})

describe('task format', () => {
  const body = '# T\n\n## Goal\ng\n\n## Test list\n- [ ] alpha (svc)\n- [ ] beta (svc)\n'
  it('round-trips through frontmatter', () => {
    const t = parseTask(serializeTask({ frontmatter: { id: 'x', type: 'feature', title: 'X', status: 'todo', phase: 'story', review_loops: 0, step_retries: 0, blocked_by: [], done_phases: [], skipped_phases: [], created: 'c', updated: 'u' }, body }))
    expect(t.frontmatter.id).toBe('x'); expect(getSection(t.body, 'Goal')).toBe('g')
  })
  it('ticks the first matching item and reports progress', () => {
    const b = checkItem(body, 'Test list', 'beta', true)
    expect(sectionProgress(b, 'Test list')).toEqual({ done: 1, total: 2 })
    expect(checkItem(b, 'Test list', 'beta', true)).toBe(b)
  })
  it('keeps canonical section order and demotes headings', () => {
    const b = appendToSection(setSection(body, 'Evidence', 'e'), 'Story', '# Big\ntext')
    const names = [...b.matchAll(/^## (.+)$/gm)].map((m) => m[1])
    expect(names).toEqual(['Goal', 'Story', 'Test list', 'Evidence'])
    expect(getSection(b, 'Story')).toContain('### Big')
    expect(demote('```\n# keep\n```\n## no')).toBe('```\n# keep\n```\n### no')
  })
  it('brief view drops heavy sections and trims Evidence', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `- l${i}`).join('\n')
    const r = briefTask(parseTask(serializeTask({ frontmatter: { id: 'x', type: 'feature', title: 'X', status: 'todo', phase: 'pair', review_loops: 0, step_retries: 0, blocked_by: [], done_phases: [], skipped_phases: [], created: '', updated: '' }, body: setSection(setSection(body, 'Evidence', lines), 'Log', '- a') })))
    expect(r.omitted).toEqual(['Log']); expect(r.evidenceTrimmed).toBe(true)
    expect(getSection(r.task.body, 'Evidence')!.split('\n')).toHaveLength(15)
  })
})

describe('store + workflow', () => {
  it('creates, advances through a feature workflow, loops back on changes_requested and blocks at the limit', async () => {
    const cwd = tmp(); await initOdd(cwd)
    await createTask(cwd, { name: 'feat-a', type: 'feature', goal: 'do it' })
    const cfg = await loadConfig(cwd)
    const step = (outcome: any, extra: object = {}) => mutateTask(cwd, 'feat-a', (t) => advance(t, cfg, { outcome, summary: 's', ...extra }))
    expect((await step('done')).frontmatter.phase).toBe('pair')
    expect((await step('done')).frontmatter.phase).toBe('code-review')
    const back = await step('changes_requested')
    expect(back.frontmatter.phase).toBe('pair'); expect(back.frontmatter.review_loops).toBe(1)
    expect(getSection(back.body, 'Plan')).toContain('[ ] code-review')
    await step('done'); await step('changes_requested'); await step('done')
    await step('done').catch(() => undefined)
    await mutateTask(cwd, 'feat-a', (t) => advance({ ...t, frontmatter: { ...t.frontmatter, phase: 'code-review', review_loops: 3 } }, cfg, { outcome: 'changes_requested', summary: 'again' }))
    const t = await readTask(cwd, 'feat-a')
    expect(t.frontmatter.status).toBe('blocked')
    await expect(step('done')).rejects.toThrow(/blocked/)
  })
  it('changes_requested is refused outside reviews; needs_input round-trips', async () => {
    const cwd = tmp(); await initOdd(cwd)
    await createTask(cwd, { name: 'f', type: 'feature', phase: 'pair' })
    const cfg = await loadConfig(cwd)
    expect(() => advance(parseTask(serializeTask(readTaskSync(cwd, 'f'))), cfg, { outcome: 'changes_requested', summary: 's' })).toThrow(/only comes from a review/)
    const asked = advance(readTaskSync(cwd, 'f'), cfg, { outcome: 'needs_input', summary: 's', question: 'which db?' })
    expect(asked.frontmatter.status).toBe('needs_input')
    expect(() => advance(asked, cfg, { outcome: 'done', summary: 's' })).toThrow(/odd_task_answer/)
    const resumed = resolveInput(asked, 'sqlite')
    expect(resumed.frontmatter.status).toBe('in_progress')
    expect(getSection(resumed.body, 'Answers')).toContain('sqlite')
    expect(sectionProgress(resumed.body, 'Open questions')).toEqual({ done: 1, total: 1 })
  })
  it('failed retries trip the circuit breaker', async () => {
    const cwd = tmp(); await initOdd(cwd); await createTask(cwd, { name: 'f', type: 'hotfix' })
    const cfg = await loadConfig(cwd); let t = readTaskSync(cwd, 'f')
    for (let i = 0; i < 3; i++) t = advance(t, cfg, { outcome: 'failed', summary: 'x' })
    expect(t.frontmatter.status).toBe('blocked')
  })
  it('dependencies: blocked tasks are not ready, archive needs done', async () => {
    const cwd = tmp(); await initOdd(cwd)
    await createTask(cwd, { name: 'p-01', type: 'feature', phase: 'ship' })
    await createTask(cwd, { name: 'p-02', type: 'feature', blockedBy: ['p-01'] })
    await expect(createTask(cwd, { name: 'p-03', type: 'feature', blockedBy: ['ghost'] })).rejects.toThrow(/does not exist/)
    const list = await listTasks(cwd)
    expect(list.find((t) => t.id === 'p-02')!.ready).toBe(false)
    expect(formatStatus(list)).toMatch(/Ready to work:\n- p-01/)
    expect((await unresolvedBlockers(cwd, await readTask(cwd, 'p-02'))).map((b) => b.id)).toEqual(['p-01'])
    await expect(archiveTask(cwd, 'p-01')).rejects.toThrow(/Only done/)
    const cfg = await loadConfig(cwd)
    await mutateTask(cwd, 'p-01', (t) => advance(t, cfg, { outcome: 'done', summary: 'shipped' }))
    expect(await archiveTask(cwd, 'p-01')).toBe('.odd/tasks/archive/p-01.md')
    expect(await unresolvedBlockers(cwd, await readTask(cwd, 'p-02'))).toEqual([])
  })
  it('concurrent mutations do not lose updates (lock)', async () => {
    const cwd = tmp(); await initOdd(cwd); await createTask(cwd, { name: 'c', type: 'feature' })
    await Promise.all(Array.from({ length: 12 }, (_, i) => mutateTask(cwd, 'c', (t) => ({ ...t, body: appendToSection(t.body, 'Decisions', `- d${i}`) }))))
    expect(getSection((await readTask(cwd, 'c')).body, 'Decisions')!.split('\n')).toHaveLength(12)
  })
  it('rejects unsafe task names', async () => {
    const cwd = tmp(); await initOdd(cwd)
    await expect(createTask(cwd, { name: '../evil', type: 'feature' })).rejects.toThrow(/Invalid task name/)
  })
})
const readTaskSync = (cwd: string, name: string) => parseTask(readFileSync(join(cwd, '.odd', 'tasks', `${name}.md`), 'utf8'))

describe('contract', () => {
  it('parses strictly', () => {
    expect(parseReport({ status: 'done', summary: 's' }).findings).toEqual([])
    expect(() => parseReport({ status: 'done' })).toThrow(/summary/)
    expect(() => parseReport({ status: 'done', summary: 's', extra: 1 })).toThrow(/unknown field/)
    expect(() => parseReport({ status: 'needs_input', summary: 's' })).toThrow(/question/)
  })
  it('a review without verdict fails; blocker findings override an approve', () => {
    const r = (o: object) => parseReport({ status: 'done', summary: 's', ...o })
    expect(toAdvanceInput('code-review', r({}), 's').outcome).toBe('failed')
    expect(toAdvanceInput('code-review', r({ verdict: 'approve' }), 's').outcome).toBe('done')
    expect(toAdvanceInput('code-review', r({ verdict: 'approve', findings: ['[major] a.ts:1 - x'] }), 's').outcome).toBe('changes_requested')
    expect(toAdvanceInput('verify', r({ verdict: 'changes_requested' }), 's').outcome).toBe('changes_requested')
  })
})

describe('registry + builtin skills', () => {
  it('every phase, role and embedded skill resolves from the bundled skills', async () => {
    const cwd = tmp(); const reg = await scanRegistry(cwd, DEFAULT_CONFIG, { builtinDirs: [BUILTIN], home: tmp() })
    expect(checkRegistry(reg, DEFAULT_CONFIG).problems).toEqual([])
    expect(reg.entries).toHaveLength(15)
  })
  it('project skills override bundled ones', async () => {
    const cwd = tmp(); mkdirSync(join(cwd, '.odd', 'skills', 'grill'), { recursive: true })
    writeFileSync(join(cwd, '.odd', 'skills', 'grill', 'SKILL.md'), '---\nname: grill\ndescription: mine: with colon\n---\nMY GRILL')
    const s = await loadResolvedSkill(cwd, DEFAULT_CONFIG, 'grill', { builtinDirs: [BUILTIN], home: tmp() })
    expect(s).toMatchObject({ source: 'odd-project', text: 'MY GRILL' })
  })
})

describe('project', () => {
  it('refuses home and root, finds the git root', async () => {
    const home = tmp()
    await expect(resolveProject(home, { home })).rejects.toThrow(/home folder/)
    await expect(resolveProject('/', { home })).rejects.toThrow()
    const r = repo(); mkdirSync(join(r, 'sub'))
    expect(await resolveProject(join(r, 'sub'), { home })).toBe(r)
  })
})

describe('commit guards', () => {
  const setup = async (phase = 'ship') => {
    const cwd = repo(); await initOdd(cwd)
    await createTask(cwd, { name: 't', type: 'hotfix', phase }); writeFileSync(join(cwd, 'b.txt'), 'x')
    return cwd
  }
  it('commits exactly the listed files and records it', async () => {
    const cwd = await setup(); writeFileSync(join(cwd, 'other.txt'), 'y')
    const r = await commitForTask(cwd, 't', { message: 'Fix the thing\n\nbecause', paths: 'b.txt' })
    expect(r.files).toEqual(['b.txt'])
    expect(git(cwd, 'show', '--name-only', '--format=%s', 'HEAD').trim().split('\n')).toEqual(['Fix the thing', '', 'b.txt'])
    expect(git(cwd, 'status', '--porcelain')).toContain('other.txt')
    expect(getSection((await readTask(cwd, 't')).body, 'Commits')).toContain(r.hash)
  })
  it.each([
    ['wrong phase', async () => { const c = await setup('fix'); return commitForTask(c, 't', { message: 'm', paths: 'b.txt' }) }, /only allowed in phase/],
    ['protected branch', async () => { const c = await setup(); git(c, 'checkout', '-q', '-b', 'main'); return commitForTask(c, 't', { message: 'm', paths: 'b.txt' }) }, /protected branch/],
    ['secret file', async () => { const c = await setup(); writeFileSync(join(c, '.env'), 's'); return commitForTask(c, 't', { message: 'm', paths: '.env' }) }, /secret/],
    ['long subject', async () => { const c = await setup(); return commitForTask(c, 't', { message: 'x'.repeat(80), paths: 'b.txt' }) }, /limit is 72/],
    ['unchanged file', async () => { const c = await setup(); return commitForTask(c, 't', { message: 'm', paths: 'a.txt' }) }, /not changed/],
    ['directory/glob', async () => { const c = await setup(); return commitForTask(c, 't', { message: 'm', paths: '*.txt' }) }, /exact file path/],
    ['path traversal', async () => { const c = await setup(); return commitForTask(c, 't', { message: 'm', paths: '../x' }) }, /leaves the repository/],
    ['something already staged', async () => { const c = await setup(); writeFileSync(join(c, 'z.txt'), 'z'); git(c, 'add', 'z.txt'); return commitForTask(c, 't', { message: 'm', paths: 'b.txt' }) }, /already staged/],
  ])('refuses: %s', async (_n, fn, re) => { await expect(fn()).rejects.toThrow(re as RegExp) })
  it('a failing hook leaves nothing staged', async () => {
    const cwd = await setup(); writeFileSync(join(cwd, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho nope >&2\nexit 1\n', { mode: 0o755 })
    await expect(commitForTask(cwd, 't', { message: 'm', paths: 'b.txt' })).rejects.toThrow(/nope/)
    expect(git(cwd, 'diff', '--cached', '--name-only').trim()).toBe('')
  })
  it('helpers', () => {
    expect(isSecretLike('config/.env.local', DEFAULT_CONFIG.commit)).toBe(true)
    expect(isSecretLike('.env.example', DEFAULT_CONFIG.commit)).toBe(false)
    expect([...parsePorcelainZ(' M a.txt\0?? b c.txt\0R  new.txt\0old.txt\0')]).toEqual(['a.txt', 'b c.txt', 'new.txt'])
  })
})

describe('dispatch / delegate (fake client)', () => {
  const report = (o: object) => ({ stopReason: 'completed', structured: { status: 'done', summary: 'ok', ...o }, outputText: '' })
  const fake = (res: any, seen: any[] = []): SubagentClient => ({ run: async (req) => { seen.push(req); return typeof res === 'function' ? res(req) : res } })
  const exec = async (cmd: string) => ({ code: cmd.startsWith('git diff') ? 0 : cmd.startsWith('git rev-parse') ? 0 : 0, output: cmd.startsWith('git diff') ? '+changed line' : '' })
  const base = async () => { const cwd = tmp(); await initOdd(cwd); await createTask(cwd, { name: 'f', type: 'feature', phase: 'code-review', goal: 'g' }); return cwd }

  it('approve advances; the packet has the diff, the skill and no Log', async () => {
    const cwd = await base(), seen: any[] = []
    const out = await dispatchPhase({ client: fake(report({ verdict: 'approve', details: '### Review\nfine' }), seen), exec, builtinDirs: [BUILTIN] }, cwd, 'f', new AbortController().signal)
    expect(out).toMatchObject({ outcome: 'done', nextPhase: 'verify' })
    expect(seen[0].roleId).toBe('dispatch:code-review')
    expect(seen[0].prompt).toContain('+changed line'); expect(seen[0].prompt).toContain('# Skill: code-review'); expect(seen[0].prompt).not.toMatch(/## Log/)
    expect(getSection((await readTask(cwd, 'f')).body, 'Reviews')).toContain('fine')
  })
  it('an invalid report or a non-completed child counts as a failed attempt, never as an approval', async () => {
    const cwd = await base()
    const bad = await dispatchPhase({ client: fake({ stopReason: 'completed', structured: { nope: 1 }, outputText: '' }), exec, builtinDirs: [BUILTIN] }, cwd, 'f', new AbortController().signal)
    expect(bad.outcome).toBe('failed')
    const dead = await dispatchPhase({ client: fake({ stopReason: 'failed: boom', outputText: '' }), exec, builtinDirs: [BUILTIN] }, cwd, 'f', new AbortController().signal)
    expect(dead.summary).toMatch(/stopReason/); expect((await readTask(cwd, 'f')).frontmatter.phase).toBe('code-review')
  })
  it('delegate: implement without test evidence fails; explore does not advance anything', async () => {
    const cwd = await base()
    const noTests = await delegateWork({ client: fake(report({})), exec, builtinDirs: [BUILTIN] }, cwd, 'f', 'implement', 'do x', new AbortController().signal)
    expect(noTests.status).toBe('failed'); expect(noTests.warnings[0]).toMatch(/without test evidence/)
    const ok = await delegateWork({ client: fake(report({ tests_command: 'npm test', tests_result: '3 passed' })), exec, builtinDirs: [BUILTIN] }, cwd, 'f', 'implement', 'do x', new AbortController().signal)
    expect(ok.status).toBe('done'); expect(ok.tests).toEqual({ command: 'npm test', result: '3 passed' })
    expect((await readTask(cwd, 'f')).frontmatter.phase).toBe('code-review')
  })
})
