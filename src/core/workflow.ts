/** The task state machine: phases per type, outcomes, circuit breakers. Pure functions over Task. */
import { phaseDispatch, type OddConfig } from './config'
import {
  appendLog, appendToSection, checkItem, setNextStep, setSection, uncheckedItems, type Frontmatter, type Task,
} from './task'

export const OUTCOMES = ['done', 'changes_requested', 'needs_input', 'failed', 'blocked'] as const
export type Outcome = (typeof OUTCOMES)[number]

/** Phases that judge work and may send the task back to the implementation phase. */
export const REVIEW_PHASES = ['code-review', 'verify']

export interface AdvanceInput { outcome: Outcome; summary: string; question?: string; actor?: string }

export function renderPlan(phases: string[], fm: Pick<Frontmatter, 'done_phases' | 'skipped_phases'>): string {
  return phases.map((p) => (fm.skipped_phases.includes(p) ? `- [-] ${p} (skipped)` : `- [${fm.done_phases.includes(p) ? 'x' : ' '}] ${p}`)).join('\n')
}

export function nextStepText(cfg: OddConfig, phase: string, type: string, id?: string): string {
  if (phaseDispatch(cfg, phase, type)) {
    return `Phase "${phase}" of this ${type} task runs in a clean-context subagent: call odd_dispatch${id ? ` with name "${id}"` : ''} NOW. Do not do this phase yourself and do not ask the human first.`
  }
  return `Phase "${phase}" of this ${type} task runs inline: odd_skill_load "${cfg.phase_skills[phase] ?? phase}" and follow it.`
}

export function advance(task: Task, cfg: OddConfig, input: AdvanceInput, now = new Date()): Task {
  const fm = task.frontmatter
  const actor = input.actor ?? 'orchestrator'
  if (fm.status === 'done') throw new Error(`Task "${fm.id}" is already done`)
  if (fm.status === 'blocked') throw new Error(`Task "${fm.id}" is blocked (circuit breaker). Stop and tell the human; do not work around it`)
  if (fm.status === 'needs_input') throw new Error(`Task "${fm.id}" is waiting for the human's answer. Call odd_task_answer first`)
  const phases = cfg.workflows[fm.type]
  const idx = phases.indexOf(fm.phase)
  if (idx < 0) throw new Error(`Phase "${fm.phase}" is not part of the ${fm.type} workflow`)
  if (!input.summary?.trim()) throw new Error('summary is required')

  let next: Task = { ...task, frontmatter: { ...fm, updated: now.toISOString() } }
  const f = next.frontmatter
  const log = (t: string) => { next = appendLog(next, actor, t, now) }

  switch (input.outcome) {
    case 'done': {
      f.done_phases = [...new Set([...f.done_phases, fm.phase])]
      f.step_retries = 0
      const following = phases[idx + 1]
      if (following === undefined) { f.status = 'done'; log(`${fm.phase} done: ${input.summary} (task complete)`) }
      else { f.phase = following; f.status = 'in_progress'; log(`${fm.phase} done: ${input.summary}`) }
      break
    }
    case 'changes_requested': {
      if (!REVIEW_PHASES.includes(fm.phase)) throw new Error(`changes_requested only comes from a review or a verification, not from "${fm.phase}"`)
      f.review_loops += 1
      const back = cfg.review_loopback[fm.type]
      const backIdx = phases.indexOf(back)
      f.done_phases = f.done_phases.filter((p) => phases.indexOf(p) < backIdx)
      f.step_retries = 0
      if (f.review_loops > cfg.limits.max_review_loops) {
        f.status = 'blocked'
        log(`${fm.phase} requested changes (loop ${f.review_loops}): ${input.summary}. Review loop limit reached: BLOCKED`)
      } else { f.phase = back; f.status = 'in_progress'; log(`${fm.phase} requested changes (loop ${f.review_loops}): ${input.summary}`) }
      break
    }
    case 'needs_input': {
      f.status = 'needs_input'
      const q = input.question?.trim() || input.summary
      next = { ...next, body: appendToSection(next.body, 'Open questions', `- [ ] ${q}`) }
      log(`${fm.phase} needs input: ${q}`)
      break
    }
    case 'failed': {
      f.step_retries += 1
      if (f.step_retries > cfg.limits.max_step_retries) { f.status = 'blocked'; log(`${fm.phase} failed (${f.step_retries}x): ${input.summary}. Retry limit reached: BLOCKED`) }
      else { f.status = 'in_progress'; log(`${fm.phase} failed (attempt ${f.step_retries}): ${input.summary}`) }
      break
    }
    case 'blocked': {
      f.status = 'blocked'
      log(`${fm.phase} blocked: ${input.summary}`)
      break
    }
    default: throw new Error(`Unknown outcome "${String(input.outcome)}"`)
  }

  next = { ...next, body: setSection(next.body, 'Plan', renderPlan(phases, f)) }
  const step =
    f.status === 'done' ? 'Task complete. Offer odd_task_archive and run odd_task_list for the new frontier.'
    : f.status === 'blocked' ? 'BLOCKED. Stop and tell the human why; do not work around it.'
    : f.status === 'needs_input' ? 'Waiting for the human. When they answer: odd_task_answer, then re-run this phase.'
    : nextStepText(cfg, f.phase, f.type, f.id)
  return setNextStep(next, step)
}

/** The human answered a pending question: record it and put the task back in progress. */
export function resolveInput(task: Task, answer: string, now = new Date()): Task {
  const fm = task.frontmatter
  if (fm.status !== 'needs_input') throw new Error(`Task "${fm.id}" is ${fm.status}; there is no pending question`)
  if (!answer.trim()) throw new Error('answer is required')
  const open = uncheckedItems(task.body, 'Open questions')[0]
  let body = appendToSection(task.body, 'Answers', `- (${fm.phase}) ${answer.trim()}`)
  if (open) body = checkItem(body, 'Open questions', open, true)
  let next: Task = { ...task, body, frontmatter: { ...fm, status: 'in_progress', updated: now.toISOString() } }
  next = appendLog(next, 'human', `answered: ${answer.trim()}`, now)
  return setNextStep(next, `Answer recorded. Re-run phase "${fm.phase}" (odd_dispatch or inline) using the Answers section.`)
}
