/**
 * pi-odd: ODD (Organic Driven Development) orchestrator as a Pi extension.
 *
 *   tools      odd_* (model-facing protocol; sequential, they write the task md)
 *   commands   /odd-init /odd-status /odd-skills /odd-memory /odd-resume /odd-detach
 *   guards     tool_call: no git history/index mutation in the shell, no direct writes to .odd/tasks,
 *              no writes in read-only phases, no generic `subagent` tool (all only in projects with .odd/)
 *   persona    before_agent_start: the orchestrator section of the system prompt (only in ODD projects)
 *   subagents  odd_dispatch / odd_delegate over the pi-subagents delegation API (install pi-subagents)
 *   memory     Engram through the native mem_* tools of gentle-engram (optional)
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StringEnum } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { Type, type TSchema } from 'typebox'
import { CommitError, commitForTask, formatCommit } from '../../core/commit'
import { phaseDispatch, skillFor, subagentsEnabled } from '../../core/config'
import { assertDispatchable, assertSubagentsEnabled, delegateWork, dispatchPhase, formatDelegateReport, formatReport, phaseMode } from '../../core/dispatch'
import { defaultExec } from '../../core/exec'
import {
  assertCapturable, formatCapture, formatMemoryStatus, formatRecall, missingMemoryTools, planCapture, planRecall, recordCapture, type CapturePlan,
} from '../../core/memory'
import { resolveProject } from '../../core/project'
import { SkillError, checkRegistry, formatCheck, formatSkillList, readSkillBody, resolveSkill, scanRegistry } from '../../core/registry'
import {
  DEFAULT_ROOT, archiveTask, createTask, formatBlockers, formatStatus, initOdd, isInitialized, listTasks, loadConfig, mutateTask, readTask,
  unblockTask, unresolvedBlockers,
} from '../../core/store'
import {
  BRIEF_EVIDENCE_LINES, KNOWN_SECTIONS, TASK_TYPES, appendLog, getSection, appendToSection, briefTask, checkItem, sectionNames, sectionProgress, serializeTask,
  setNextStep, setSection, uncheckedItems, type TaskType,
} from '../../core/task'
import { OUTCOMES, advance, resolveInput, type Outcome } from '../../core/workflow'
import {
  GIT_BLOCK_REASON, READONLY_PHASE_REASON, SUBAGENT_TOOL_REASON, TASK_FILE_REASON, gitMutation, isInstructionFile, isTaskFile,
} from './guards'
import { PERSONA_SECTION, personaText } from './persona'
import { RoleAgents } from './role-agents'
import { createPiSubagentsClient } from './subagent-client'

declare const __dirname: string | undefined

export interface OddOptions {
  /** Explicit project directory. When omitted it is resolved per call from the session cwd. */
  cwd?: string
  rootDir?: string
  builtinDirs?: string[]
  /** Test hook: the home directory ODD refuses to use as a project. */
  home?: string
}

const here = (() => { try { return dirname(fileURLToPath(import.meta.url)) } catch { return typeof __dirname === 'string' ? __dirname : process.cwd() } })()
const BUILTIN_SKILLS = join(here, '..', '..', '..', 'builtin-skills')

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }], details: {} })

type Args = Record<string, string | undefined>
interface Run { ctx: ExtensionToolContext; signal: AbortSignal | undefined; cwd: string }

export function createOddExtension(opts: OddOptions = {}) {
  const rootDir = opts.rootDir ?? DEFAULT_ROOT
  const builtinDirs = opts.builtinDirs ?? [BUILTIN_SKILLS]

  return function oddExtension(pi: ExtensionAPI): void {
    pi.registerFlag('odd', { type: 'boolean', description: 'Act as the ODD orchestrator even in a project without .odd/', default: false })

    let activeTask: string | undefined
    let agents: RoleAgents | undefined
    const getAgents = () => (agents ??= new RoleAgents(pi))

    const projectOf = (ctx: { cwd: string }) => resolveProject(ctx.cwd, { override: opts.cwd, home: opts.home })
    const registry = async (cwd: string) => scanRegistry(cwd, await loadConfig(cwd, rootDir, true), { builtinDirs, home: opts.home })
    /** Is ODD in charge of this project? (.odd/ exists, or --odd was passed). Never throws. */
    const oddProject = async (ctx: { cwd: string }): Promise<string | undefined> => {
      try {
        const cwd = await projectOf(ctx)
        return existsSync(join(cwd, rootDir)) ? cwd : undefined
      } catch { return undefined }
    }
    const track = (name: string | undefined) => {
      if (!name || name === activeTask) return
      activeTask = name
      try { pi.appendEntry('odd-active', { name }) } catch { /* not persisted: fine */ }
    }

    const initReport = async (cwd: string) => {
      const created = await initOdd(cwd, rootDir)
      return created.length ? `Initialized ODD in ${cwd}:\n${created.map((c) => `- ${c}`).join('\n')}` : `ODD already initialized in ${cwd}.`
    }

    // ------------------------------------------------------------------ lifecycle

    pi.on('session_start', async (_e, ctx) => {
      activeTask = undefined
      try {
        for (const entry of ctx.sessionManager.getEntries() as Array<{ type?: string; customType?: string; data?: { name?: unknown } }>) {
          if (entry.type === 'custom' && entry.customType === 'odd-active' && typeof entry.data?.name === 'string') activeTask = entry.data.name
        }
      } catch { /* no history to restore */ }
    })
    pi.on('session_shutdown', async () => { agents?.disposeAll(); agents = undefined })

    // ------------------------------------------------------------------ persona

    pi.on('before_agent_start', async (event, ctx) => {
      const flagged = pi.getFlag('odd') === true
      if (!flagged && !(await oddProject(ctx))) return
      event.systemPromptOptions.sections[PERSONA_SECTION] = personaText(activeTask ? { name: activeTask } : undefined)
    })

    // ------------------------------------------------------------------ guards

    pi.on('tool_call', async (event, ctx) => {
      const cwd = await oddProject(ctx)
      if (!cwd) return
      const g = (await loadConfig(cwd, rootDir, true)).guards
      if (!g.enabled) return
      const input = event.input as Record<string, unknown>

      if ((event.toolName === 'bash' || event.toolName === 'powershell') && g.block_git) {
        const verb = gitMutation(String(input.command ?? ''))
        if (verb) return { block: true, reason: GIT_BLOCK_REASON(verb) }
      }
      if (event.toolName === 'write' || event.toolName === 'edit') {
        const file = String(input.path ?? input.file_path ?? '')
        if (g.protect_task_files && file && isTaskFile(file, cwd, rootDir)) return { block: true, reason: TASK_FILE_REASON }
        if (activeTask && g.readonly_phases.length && file && !isInstructionFile(file) && !isTaskFile(file, cwd, rootDir)) {
          try {
            const fm = (await readTask(cwd, activeTask, rootDir)).frontmatter
            if ((fm.status === 'todo' || fm.status === 'in_progress') && g.readonly_phases.includes(fm.phase)) {
              return { block: true, reason: READONLY_PHASE_REASON(fm.id, fm.phase) }
            }
          } catch { /* the active task is gone: nothing to enforce */ }
        }
      }
      if (event.toolName === 'subagent' && g.block_subagent_tool) return { block: true, reason: SUBAGENT_TOOL_REASON }
    })

    // ------------------------------------------------------------------ driver: subagent phases are not optional

    /** One nudge per (task, phase, loop, retry): bounded by the same limits as the workflow itself. */
    const nudged = new Set<string>()
    pi.on('agent_before_settle', async (event, ctx) => {
      if (event.outcome !== 'completed' || !activeTask) return
      const cwd = await oddProject(ctx)
      if (!cwd) return
      const cfg = await loadConfig(cwd, rootDir, true)
      if (!cfg.guards.enabled || !cfg.guards.nudge_dispatch) return
      try {
        const task = await readTask(cwd, activeTask, rootDir)
        const fm = task.frontmatter
        if (fm.status !== 'in_progress' && fm.status !== 'todo') return
        if (!phaseDispatch(cfg, fm.phase, fm.type) || (await unresolvedBlockers(cwd, task, rootDir)).length) return
        const key = `${fm.id}|${fm.phase}|${fm.review_loops}|${fm.step_retries}`
        if (nudged.has(key)) return
        nudged.add(key)
        return {
          entries: [...event.entries, {
            type: 'custom_message' as const,
            customType: 'odd-nudge',
            display: false,
            content: `[odd] Task "${fm.id}" is in phase "${fm.phase}", which runs in a clean-context subagent. Call odd_dispatch with name "${fm.id}" now. Do not review or verify it yourself and do not stop here.`,
          }],
          continue: true,
        }
      } catch { /* the active task is gone: nothing to drive */ }
    })

    // ------------------------------------------------------------------ commands (human only)

    const show = (ctx: ExtensionCommandContext, t: string, level: 'info' | 'warning' | 'error' = 'info') => {
      if (ctx.hasUI) ctx.ui.notify(t, level); else console.log(t)
    }
    const command = (name: string, description: string, run: (args: string, ctx: ExtensionCommandContext, cwd: string) => Promise<string | void>) =>
      pi.registerCommand(name, {
        description,
        handler: async (args, ctx) => {
          try { const out = await run(args.trim(), ctx, await projectOf(ctx)); if (out) show(ctx, out) } catch (e) { show(ctx, message(e), 'error') }
        },
      })

    command('odd-init', 'Create the .odd/ structure in this project', async (_a, _c, cwd) => initReport(cwd))
    command('odd-status', 'List ODD tasks with phase, progress and next step', async (_a, _c, cwd) => formatStatus(await listTasks(cwd, rootDir)))
    command('odd-skills', 'List the skill registry (ODD project > project > user > builtin); "check" validates it', async (a, _c, cwd) => {
      const reg = await registry(cwd)
      if (a === 'check') return formatCheck(checkRegistry(reg, await loadConfig(cwd, rootDir, true)))
      return `${formatSkillList(reg)}\n\nRoots (highest precedence first):\n${reg.roots.map((r) => `- ${r.source}: ${r.dir}${r.exists ? '' : ' [missing]'}`).join('\n')}`
    })
    command('odd-memory', 'Show the Engram integration status', async (_a, _c, cwd) =>
      formatMemoryStatus((await loadConfig(cwd, rootDir, true)).memory, pi.getAllTools().map((t) => t.name)))
    command('odd-detach', 'Stop treating the current task as active (lifts the read-only phase guard)', async () => {
      const was = activeTask
      activeTask = undefined
      try { pi.appendEntry('odd-active', { name: null }) } catch { /* ignore */ }
      return was ? `Detached from "${was}".` : 'No active task.'
    })
    command('odd-resume', 'Resume an ODD task: /odd-resume <task-name> [--new] (--new opens a fresh session first)', async (a, ctx, cwd) => {
      const fresh = /(^|\s)--new(\s|$)/.test(a)
      const name = a.replace(/(^|\s)--new(\s|$)/g, ' ').trim()
      if (!name) throw new Error('Usage: /odd-resume <task-name> [--new]')
      const fm = (await readTask(cwd, name, rootDir)).frontmatter
      const summary = `${fm.id} [${fm.type}] status=${fm.status} phase=${fm.phase}`
      if (fm.status === 'done') return `${summary}\nThis task is done; nothing to resume.`
      const request = `Resume ODD task "${fm.id}". First call odd_skill_load with name "odd-orchestrator" and follow that protocol, then call odd_task_read for "${fm.id}" and continue from its Next step.`
      track(fm.id)
      if (fresh) {
        const r = await ctx.newSession({ withSession: async (c) => { await c.sendUserMessage(request) } })
        return r.cancelled ? `${summary}\nThe new session was cancelled.` : undefined
      }
      pi.sendUserMessage(request, ctx.isIdle() ? undefined : { deliverAs: 'followUp' })
      return `${summary}\nSent the resume request to the agent.`
    })

    // ------------------------------------------------------------------ tools (model-facing)

    const str = (description?: string) => Type.String(description ? { description } : undefined)
    const opt = (t: TSchema) => Type.Optional(t)

    const tool = (
      name: string, snippet: string, description: string, props: Record<string, TSchema>,
      run: (a: Args, r: Run) => Promise<string>,
    ) => pi.registerTool({
      name,
      label: name,
      description,
      promptSnippet: snippet,
      parameters: Type.Object(props),
      executionMode: 'sequential', // these tools write the task md
      async execute(_id, params, signal, _onUpdate, ctx) {
        const cwd = await projectOf(ctx)
        const a = params as unknown as Args
        const out = await run(a, { ctx, signal, cwd })
        if (typeof a.name === 'string' && a.name) track(a.name)
        return text(out)
      },
    })

    const assertNotBlocked = async (cwd: string, name: string) => {
      const blockers = await unresolvedBlockers(cwd, await readTask(cwd, name, rootDir), rootDir)
      if (blockers.length) throw new Error(`Task "${name}" is blocked by ${formatBlockers(blockers)}. Work a task that is ready (odd_task_list), or remove the dependency with odd_task_unblock if it is no longer needed.`)
    }
    const abortable = (s: AbortSignal | undefined) => s ?? new AbortController().signal

    tool('odd_init', 'Set up ODD (.odd/ config, tasks) in this project', 'Set up ODD in the current project (.odd/ config, templates, tasks). Idempotent and never overwrites. odd_task_create already does this when needed.',
      {}, async (_a, r) => initReport(r.cwd))

    tool('odd_task_list', 'List ODD tasks with status, phase and next step (call first)', 'List the ODD tasks of this project with status, phase, progress and next step. Call it first to decide whether to resume a task or create one.',
      {}, async (_a, r) => {
        const list = formatStatus(await listTasks(r.cwd, rootDir))
        return (await isInitialized(r.cwd, rootDir)) ? list : `${list}\n(ODD is not initialized in ${r.cwd}; odd_task_create sets it up.)`
      })

    tool('odd_task_create', 'Create an ODD task (feature | hotfix | refactor | plan)',
      'Create an ODD task markdown file (plan | feature | hotfix | refactor). Sets up .odd/ first if the project has none. Optional phase starts the task later in its workflow (earlier phases are marked skipped), e.g. phase "story" for one already-defined story. Optional parent (the plan task that produced it) and blocked_by (comma-separated ids of tasks that must be done first; they must already exist, so create blockers first).',
      { name: str(), type: StringEnum(TASK_TYPES), title: opt(str()), goal: opt(str()), phase: opt(str()), parent: opt(str()), blocked_by: opt(str()) },
      async (a, r) => {
        const setup = (await isInitialized(r.cwd, rootDir)) ? '' : `[odd] ODD was not set up in ${r.cwd}; ${await initReport(r.cwd)}\n\n`
        const task = await createTask(r.cwd, {
          name: a.name!, type: a.type as TaskType, title: a.title, goal: a.goal, phase: a.phase,
          parent: a.parent || undefined, blockedBy: a.blocked_by ? a.blocked_by.split(',') : undefined,
        }, rootDir)
        const hint = (await loadConfig(r.cwd, rootDir)).memory.enabled ? '\n\n[odd] Engram is enabled: call odd_memory_recall for related past work before planning.' : ''
        return `${setup}${serializeTask(task)}${hint}\n\n[odd] NEXT: load the protocol with odd_skill_load "odd-orchestrator" (if you have not in this session), then follow the task's "Next step".`
      })

    tool('odd_task_read', 'Read a task file (call first when resuming)',
      'Read a task file. Always call this first when resuming work. The first line says whether the current phase runs inline or via odd_dispatch, and which skill applies. By default it returns a brief view (no Log, Handoffs, Reviews, Verification, Delivery or Memory, and only the tail of Evidence) to spare your context; pass view "full" only when you need those.',
      { name: str(), view: opt(StringEnum(['brief', 'full'] as const)) },
      async (a, r) => {
        const t = await readTask(r.cwd, a.name!, rootDir)
        const cfg = await loadConfig(r.cwd, rootDir)
        const mode = phaseMode(cfg, t.frontmatter.phase, t.frontmatter.type)
        const skillName = skillFor(cfg, t.frontmatter.phase)
        const hint = mode === 'subagent' ? 'call odd_dispatch to run it in a clean-context subagent' : `run it inline: call odd_skill_load with "${skillName}" and follow it`
        let skillInfo = `skill=MISSING "${skillName}" (tell the human; do not change the task state; see /odd-skills check)`
        try { const e = resolveSkill(await registry(r.cwd), skillName); skillInfo = `skill=${e.key}@${e.source}` } catch (err) { if (!(err instanceof SkillError)) throw err }
        const blockers = await unresolvedBlockers(r.cwd, t, rootDir)
        const blocked = blockers.length ? `\n[odd] BLOCKED by ${formatBlockers(blockers)}. Do not work on this task; pick a ready one (odd_task_list), or odd_task_unblock if the dependency is no longer needed.` : ''
        const over = cfg.limits.delegate_over_files
        const roles = Object.keys(cfg.delegate)
        const budget = mode === 'inline' && roles.length && subagentsEnabled(cfg, t.frontmatter.type)
          ? `\n[odd] context budget: keep your context for decisions. ` + (over === 0
            ? 'Delegate every implementation step with odd_delegate (role implement) and every exploration over 3 files (role explore).'
            : `Delegate with odd_delegate (roles: ${roles.join(', ')}) when a step touches more than ${over} files, or when understanding the code means reading more than 3.`)
          : ''
        const brief = a.view !== 'full' ? briefTask(t) : undefined
        const footer = brief && (brief.omitted.length || brief.evidenceTrimmed)
          ? `\n\n[odd] brief view: ${[brief.omitted.length ? `omitted ${brief.omitted.join(', ')}` : '', brief.evidenceTrimmed ? `Evidence shows the last ${BRIEF_EVIDENCE_LINES} lines` : ''].filter(Boolean).join('; ')}. Call odd_task_read with view "full" for everything.`
          : ''
        return `[odd] phase=${t.frontmatter.phase} mode=${mode} ${skillInfo} -> ${hint}${blocked}${budget}\n\n${serializeTask(brief ? brief.task : t)}${footer}`
      })

    tool('odd_dispatch', "Run the task's current phase in a clean-context subagent (mode=subagent phases)",
      "Run the task's CURRENT phase in a clean-context subagent (only phases with mode=subagent). Records the result in the md and advances the workflow.",
      { name: str() },
      async (a, r) => {
        await assertNotBlocked(r.cwd, a.name!)
        // Fail BEFORE touching the task when pi-subagents is missing: that is a setup problem, not a failed attempt.
        const cfg = await loadConfig(r.cwd, rootDir)
        const fm = (await readTask(r.cwd, a.name!, rootDir)).frontmatter
        assertSubagentsEnabled(cfg, fm.type)
        assertDispatchable(cfg, fm.phase, fm.type)
        const phase = fm.phase
        const role = cfg.dispatch[phase]
        if (role) getAgents().ensure(`dispatch:${phase}`, role)
        const client = createPiSubagentsClient(pi, { cwd: r.cwd }, getAgents())
        return formatReport(await dispatchPhase({ client, exec: defaultExec, builtinDirs }, r.cwd, a.name!, abortable(r.signal), rootDir))
      })

    tool('odd_delegate', 'Hand ONE unit of work to a clean-context subagent (implement | explore)',
      'Hand ONE unit of work to a clean-context subagent WITHOUT leaving your phase, so file reads, edits and test output stay out of your context. Use it when a step touches more than the threshold of files shown in odd_task_read, or when understanding the code means reading many files. Roles: "implement" edits files and runs commands (test first, never commits, never touches the task file); "explore" is read-only and answers a question with path:line references. The subagent sees none of this conversation: the order must be self-contained (what to do, which tests or criteria, known files, the test command, constraints). It does not advance the workflow: you read the report, show the human what changed and decide the next order.',
      { name: str(), role: str(), order: str() },
      async (a, r) => {
        await assertNotBlocked(r.cwd, a.name!)
        const cfg = await loadConfig(r.cwd, rootDir)
        assertSubagentsEnabled(cfg, (await readTask(r.cwd, a.name!, rootDir)).frontmatter.type)
        const role = cfg.delegate[a.role!]
        if (role) getAgents().ensure(`delegate:${a.role}`, role)
        const client = createPiSubagentsClient(pi, { cwd: r.cwd }, getAgents())
        return formatDelegateReport(await delegateWork({ client, exec: defaultExec, builtinDirs }, r.cwd, a.name!, a.role!, a.order!, abortable(r.signal), rootDir))
      })

    tool('odd_commit', 'Make ONE approved commit (ship phase only); never run git commit yourself',
      'Make ONE commit of a finished task, only in the ship phase and only after the human approved the exact message and files. Stages exactly the listed files (one path per line, relative to the repo root, files not directories), runs the project hooks, never pushes, never skips hooks, refuses protected branches, secret-like files and files already staged for something else, and records the commit in the task file. Use the commit skill; do not run git add or git commit yourself (they are blocked).',
      { name: str(), message: str(), paths: str('One file path per line') },
      async (a, r) => {
        await assertNotBlocked(r.cwd, a.name!)
        try { return formatCommit(await commitForTask(r.cwd, a.name!, { message: a.message!, paths: a.paths! }, rootDir)) }
        catch (e) { if (e instanceof CommitError) throw new Error(`odd_commit refused: ${e.message}`); throw e }
      })

    tool('odd_task_advance', 'Record a phase result and move the workflow forward',
      'Record a phase result and move the workflow forward (applies circuit breakers).',
      { name: str(), outcome: StringEnum(OUTCOMES), summary: str(), question: opt(str()) },
      async (a, r) => {
        await assertNotBlocked(r.cwd, a.name!)
        const t = await mutateTask(r.cwd, a.name!, (task, cfg) => advance(task, cfg, { outcome: a.outcome as Outcome, summary: a.summary!, question: a.question || undefined }), rootDir)
        const closed = t.frontmatter.status === 'done' || t.frontmatter.status === 'blocked'
        const hint = closed && (await loadConfig(r.cwd, rootDir)).memory.enabled
          ? `\n[odd] Task closed: record Decisions, Lessons${t.frontmatter.type === 'hotfix' ? ' and Root cause' : ''} in the task file, then call odd_memory_capture.` : ''
        const tip = a.outcome === 'done' && t.frontmatter.status === 'in_progress'
          ? `\n[odd] Phase finished. All state is in the task file, so this is a good moment to /compact, or to run /odd-resume ${t.frontmatter.id} --new.` : ''
        const next = t.frontmatter.status === 'in_progress' || t.frontmatter.status === 'needs_input' || t.frontmatter.status === 'blocked' || t.frontmatter.status === 'done'
          ? `\n[odd] NEXT: ${(getSection(t.body, 'Next step') ?? '').split('\n')[0]}` : ''
        return `status=${t.frontmatter.status} phase=${t.frontmatter.phase} review_loops=${t.frontmatter.review_loops}${next}${hint}${tip}`
      })

    tool('odd_task_unblock', 'Remove a dependency edge (only when the human agrees)',
      'Remove a dependency edge from a task (the blocker was dropped, merged or is no longer needed). Logged in the task. Only do this when the human agrees.',
      { name: str(), blocker: str() },
      async (a, r) => `blocked_by: ${((await unblockTask(r.cwd, a.name!, a.blocker!, rootDir)).frontmatter.blocked_by).join(', ') || 'nothing'}`)

    tool('odd_task_answer', "Record the human's answer to a needs_input question",
      "Record the human's answer to a needs_input question and resume the phase.",
      { name: str(), answer: str() },
      async (a, r) => {
        const t = await mutateTask(r.cwd, a.name!, (task) => resolveInput(task, a.answer!), rootDir)
        return `status=${t.frontmatter.status} phase=${t.frontmatter.phase}`
      })

    tool('odd_task_note', 'Write to a task section (append or replace)',
      `Write to a task section. mode "append" (default) adds to the end; mode "replace" overwrites it (use it for Backlog, Story, Acceptance criteria, Implementation plan, Out of scope, Suggestions, Test list). Known sections: ${KNOWN_SECTIONS.join(', ')}. Headings inside the text are demoted so they cannot split the file.`,
      { name: str(), section: str(), text: str(), mode: opt(StringEnum(['append', 'replace'] as const)) },
      async (a, r) => {
        await mutateTask(r.cwd, a.name!, (task) => {
          const wanted = a.section!.trim()
          const canonical = [...KNOWN_SECTIONS, ...sectionNames(task.body)].find((n) => n.toLowerCase() === wanted.toLowerCase())
          if (!canonical) throw new Error(`Unknown section "${wanted}". Use one of: ${KNOWN_SECTIONS.join(', ')}`)
          if (canonical === 'Next step') return setNextStep(task, a.text!)
          if (canonical === 'Log') return appendLog(task, 'orchestrator', a.text!)
          if (a.mode === 'replace') return { ...task, body: setSection(task.body, canonical, a.text!) }
          return { ...task, body: appendToSection(task.body, canonical, a.text!) }
        }, rootDir)
        return 'ok'
      })

    tool('odd_task_check', 'Tick a checklist item (Test list, Acceptance criteria)',
      'Tick an item of a checklist section (default "Test list"; also "Acceptance criteria"). item is the start of the item text, or a distinctive part of it. Returns the section progress.',
      { name: str(), item: str(), section: opt(str()) },
      async (a, r) => {
        const section = a.section?.trim() || 'Test list'
        let progress = ''
        await mutateTask(r.cwd, a.name!, (task) => {
          const body = checkItem(task.body, section, a.item!, true)
          if (body === task.body) {
            const open = uncheckedItems(task.body, section)
            throw new Error(`No unchecked item in "${section}" matches "${a.item}". ` + (open.length ? `Unchecked items:\n${open.map((t) => `- ${t}`).join('\n')}` : 'Nothing is left to check.'))
          }
          const p = sectionProgress(body, section)
          progress = `${section}: ${p.done}/${p.total} done`
          return { ...task, body }
        }, rootDir)
        return progress
      })

    tool('odd_skill_list', 'List available skills in ODD precedence order', 'List available skills (name, source, description) in ODD precedence order. Includes ODD-only project skills.',
      {}, async (_a, r) => formatSkillList(await registry(r.cwd)))

    tool('odd_skill_load', 'Load a skill by name with ODD precedence', 'Load the full instructions of a skill by name, resolved with ODD precedence (project overrides global). Works before ODD is initialized.',
      { name: str() },
      async (a, r) => {
        const entry = resolveSkill(await registry(r.cwd), a.name!)
        return `# Skill: ${entry.name} (${entry.source})\n\n${await readSkillBody(entry)}`
      })

    const requireMemory = async (cwd: string) => {
      const cfg = await loadConfig(cwd, rootDir)
      if (!cfg.memory.enabled) throw new Error('Engram integration is disabled. Set memory.enabled: true in .odd/config.yml and install gentle-engram (see /odd-memory).')
      return cfg.memory
    }
    const toolNames = () => pi.getAllTools().map((t) => t.name)

    tool('odd_memory_recall', 'Plan Engram lookups for related past work', 'Plan Engram lookups for related past work (decisions, bug causes) before starting a task. Returns the exact mem_* calls to run. Memory is a hint: the task file always wins.',
      { name: str() },
      async (a, r) => {
        const mem = await requireMemory(r.cwd)
        if (missingMemoryTools(toolNames())?.length) return formatMemoryStatus(mem, toolNames())
        const task = await readTask(r.cwd, a.name!, rootDir)
        return formatRecall(task, planRecall(task, mem), mem)
      })

    tool('odd_memory_capture', 'Prepare the Engram saves of a closed task', 'When a task is closed (done or blocked), prepare the Engram saves: decisions, root cause, lessons and a digest, with idempotent topic keys. Returns the exact mem_save calls to run. Never includes logs, evidence or transcripts.',
      { name: str() },
      async (a, r) => {
        const mem = await requireMemory(r.cwd)
        if (missingMemoryTools(toolNames())?.length) return formatMemoryStatus(mem, toolNames())
        let plan!: CapturePlan
        const task = await mutateTask(r.cwd, a.name!, (t) => { assertCapturable(t); plan = planCapture(t, mem); return recordCapture(t, plan) }, rootDir)
        return formatCapture(task, plan, mem)
      })

    tool('odd_task_archive', 'Move a finished task to .odd/tasks/archive/', 'Move a finished task to .odd/tasks/archive/.',
      { name: str() }, async (a, r) => `archived: ${await archiveTask(r.cwd, a.name!, rootDir)}`)

  }
}

export default createOddExtension()
