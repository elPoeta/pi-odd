/** The report every subagent returns (structured output) and how it maps to a workflow outcome. */
import { REVIEW_PHASES, type AdvanceInput } from './workflow'

export const REPORT_STATUSES = ['done', 'failed', 'needs_input', 'blocked'] as const
export const REPORT_SCHEMA = {
  type: 'object',
  // The child passes this object to submit_report. Some models double-encode it as a JSON string;
  // the report reader tolerates that (it re-parses strings), so keep the guidance in the schema too.
  description: 'The report, passed directly as a JSON OBJECT. Never a string that contains JSON, never an array, never wrapped in code fences.',
  properties: {
    status: { type: 'string', enum: [...REPORT_STATUSES], description: 'done | failed | needs_input | blocked' },
    summary: { type: 'string', description: 'One to three lines: what happened and why.' },
    question: { type: 'string', description: 'Precise question for the human. Required with needs_input.' },
    verdict: { type: 'string', enum: ['approve', 'changes_requested'], description: 'Only for code-review and verify.' },
    findings: { type: 'array', items: { type: 'string' }, description: 'One string per finding.' },
    decisions: { type: 'array', items: { type: 'string' }, description: 'Judgment calls, each with its reason.' },
    files_touched: { type: 'array', items: { type: 'string' } },
    tests_command: { type: 'string' },
    tests_result: { type: 'string' },
    details: { type: 'string', description: 'Markdown, `###` headings only.' },
  },
  required: ['status', 'summary'],
  additionalProperties: false,
} as const

export interface SubagentReport {
  status: (typeof REPORT_STATUSES)[number]
  summary: string
  question?: string
  verdict?: 'approve' | 'changes_requested'
  findings: string[]
  decisions: string[]
  files_touched: string[]
  tests_command?: string
  tests_result?: string
  details?: string
}

function strList(v: unknown, key: string): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`"${key}" must be a list of strings`)
  return v as string[]
}
function optStr(v: unknown, key: string): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new Error(`"${key}" must be a string`)
  return v
}

/** Strict: a child that returns something else did not deliver a report, and the attempt counts as failed. */
export function parseReport(raw: unknown): SubagentReport {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the report is not an object')
  const o = raw as Record<string, unknown>
  const allowed = Object.keys(REPORT_SCHEMA.properties)
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`unknown field "${k}"`)
  if (!REPORT_STATUSES.includes(o.status as never)) throw new Error(`"status" must be one of ${REPORT_STATUSES.join(', ')}`)
  if (typeof o.summary !== 'string' || !o.summary.trim()) throw new Error('"summary" is required')
  const verdict = o.verdict
  if (verdict !== undefined && verdict !== 'approve' && verdict !== 'changes_requested') throw new Error('"verdict" must be approve or changes_requested')
  const r: SubagentReport = {
    status: o.status as SubagentReport['status'],
    summary: o.summary.trim(),
    question: optStr(o.question, 'question'),
    verdict: verdict as SubagentReport['verdict'],
    findings: strList(o.findings, 'findings'),
    decisions: strList(o.decisions, 'decisions'),
    files_touched: strList(o.files_touched, 'files_touched'),
    tests_command: optStr(o.tests_command, 'tests_command'),
    tests_result: optStr(o.tests_result, 'tests_result'),
    details: optStr(o.details, 'details'),
  }
  if (r.status === 'needs_input' && !r.question?.trim()) throw new Error('needs_input requires a "question"')
  return r
}

/** Report of a dispatched phase -> workflow outcome. A review without a verdict is a failed attempt, never an approval. */
export function toAdvanceInput(phase: string, r: SubagentReport, summary: string): AdvanceInput {
  const actor = `subagent:${phase}`
  if (r.status === 'needs_input') return { outcome: 'needs_input', summary, question: r.question, actor }
  if (r.status === 'blocked') return { outcome: 'blocked', summary, actor }
  if (r.status === 'failed') return { outcome: 'failed', summary, actor }
  if (REVIEW_PHASES.includes(phase)) {
    if (!r.verdict) return { outcome: 'failed', summary: `${phase} finished without a verdict (approve or changes_requested)`, actor }
    const serious = r.findings.some((f) => /^\s*\[(blocker|major)\]/i.test(f))
    if (r.verdict === 'changes_requested' || serious) return { outcome: 'changes_requested', summary, actor }
  }
  return { outcome: 'done', summary, actor }
}
