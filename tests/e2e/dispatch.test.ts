// End to end on the REAL Pi runtime (createAgentSession) with a scripted model (pi-ai's faux provider)
// and a fake pi-subagents on the shared event bus. It proves the driver: a model that tries to stop while the
// task waits in a subagent phase is made to call odd_dispatch, and the dispatch runs through Pi's tool pipeline.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { createOddExtension } from '../../src/host/pi/index'
import { DELEGATION_EVENTS } from '../../src/host/pi/subagent-client'
import { RUNTIME_AGENT_REGISTER_EVENT } from '../../src/host/pi/role-agents'

const BUILTIN = join(__dirname, '..', '..', 'builtin-skills')
const dump = (ctx: unknown) => JSON.stringify((ctx as { messages: unknown }).messages)
const calls = (name: string, args: Record<string, string>) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' })

async function run(nudge: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), 'e2e-'))
  execFileSync('git', ['init', '-q'], { cwd })
  mkdirSync(join(cwd, '.odd'))
  if (!nudge) execFileSync('sh', ['-c', `printf 'guards:\\n  nudge_dispatch: false\\n' > .odd/config.yml`], { cwd })

  const faux = fauxProvider()
  const seen: string[] = []
  const dispatched: any[] = []
  faux.setResponses([
    () => calls('odd_task_create', { name: 'feat-a', type: 'feature', phase: 'pair', goal: 'g' }),
    () => calls('odd_task_advance', { name: 'feat-a', outcome: 'done', summary: 'pair finished' }),
    (ctx: unknown) => { seen.push(dump(ctx)); return fauxAssistantMessage([fauxText('Implemented. Moving on.')]) }, // tries to stop
    (ctx: unknown) => { seen.push(dump(ctx)); return calls('odd_dispatch', { name: 'feat-a' }) },                 // only if nudged
    (ctx: unknown) => { seen.push(dump(ctx)); return fauxAssistantMessage([fauxText('Review recorded.')]) },
  ])

  const fakeProviderExt = (pi: any) => {
    pi.registerProvider('faux', {
      api: faux.api, baseUrl: 'http://x', apiKey: 'x', streamSimple: faux.provider.streamSimple,
      models: [{ id: 'm', name: 'm', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4000 }],
    })
    // fake pi-subagents
    pi.events.on(RUNTIME_AGENT_REGISTER_EVENT, (p: any) => { p.result = { ok: true, registration: { dispose() {} } } })
    pi.events.on(DELEGATION_EVENTS.request, (req: any) => {
      dispatched.push(req)
      queueMicrotask(() => pi.events.emit(DELEGATION_EVENTS.response, {
        requestId: req.requestId, ownerRunId: req.ownerRunId, nodeId: req.nodeId, status: 'completed',
        result: { status: 'done', summary: 'clean', verdict: 'approve', details: '### Review\nno findings' },
      }))
    })
  }
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: mkdtempSync(join(tmpdir(), 'agent-')), noExtensions: true,
    extensionFactories: [fakeProviderExt, createOddExtension({ builtinDirs: [BUILTIN], home: mkdtempSync(join(tmpdir(), 'h-')) })],
  } as any)
  await resourceLoader.reload()
  const modelRuntime = await ModelRuntime.create()
  const { session } = await createAgentSession({ cwd, resourceLoader, modelRuntime, sessionManager: SessionManager.inMemory() } as any)
  await (session as any).bindExtensions?.({})
  await (session as any).setModel((await modelRuntime.getAvailable()).find((m: any) => m.provider === 'faux'))
  await session.prompt('add feature a')
  await (session as any).waitForIdle?.()
  session.dispose()
  return { seen, dispatched, task: readFileSync(join(cwd, '.odd', 'tasks', 'feat-a.md'), 'utf8') }
}

it('advance tells the model what is next, and a model that tries to stop is sent to odd_dispatch', async () => {
  const { seen, dispatched, task } = await run(true)
  expect(seen[0]).toContain('[odd] NEXT: Phase')               // the advance result carried the directive...
  expect(seen[0]).toContain('call odd_dispatch with name')      // ...naming the tool
  expect(seen[1]).toContain('Call odd_dispatch with name \\"feat-a\\" now') // the settle hook injected the nudge
  expect(dispatched).toHaveLength(1)
  expect(dispatched[0]).toMatchObject({ agent: 'odd.dispatch.code-review', context: 'fresh', result: { kind: 'structured' } })
  expect(seen[2]).toContain('outcome=done')                     // the real tool pipeline returned the dispatch report
  expect(task).toContain('phase: verify')                       // and the workflow advanced
  expect(task).toContain('no findings')                         // with the review recorded
})

it('with nudge_dispatch: false the model is left alone (and nothing is dispatched)', async () => {
  const { dispatched, task } = await run(false)
  expect(dispatched).toHaveLength(0)
  expect(task).toContain('phase: code-review')
})
