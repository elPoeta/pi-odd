/**
 * Extension loaded by the CHILD pi process (spawned by session-client via `-e`).
 * Registers `submit_report`: the child's only way to report back.
 *
 * The tool writes the report as JSON to the path in ODD_REPORT_FILE; the parent
 * process validates it with the same rules as always (core/contract parseReport).
 * Validation here is minimal on purpose: a rejected call is a tool error the model
 * can fix; a wrong-but-accepted report is caught by the parent.
 *
 * Keep this file dependency-free except typebox: pi loads it standalone with jiti.
 */
import { writeFileSync } from 'node:fs'
import { Type } from 'typebox'

const STATUSES = ['done', 'failed', 'needs_input', 'blocked'] as const

const PARAMS = Type.Object({
  status: Type.String({ description: 'done | failed | needs_input | blocked' }),
  summary: Type.String({ description: 'One to three lines: what happened and why.' }),
  question: Type.Optional(Type.String({ description: 'Precise question for the human. Required with needs_input.' })),
  verdict: Type.Optional(Type.String({ description: 'approve | changes_requested (code-review and verify only)' })),
  findings: Type.Optional(Type.Array(Type.String(), { description: 'One string per finding.' })),
  decisions: Type.Optional(Type.Array(Type.String(), { description: 'Judgment calls, each with its reason.' })),
  files_touched: Type.Optional(Type.Array(Type.String())),
  tests_command: Type.Optional(Type.String()),
  tests_result: Type.Optional(Type.String()),
  details: Type.Optional(Type.String({ description: 'Markdown, ### headings only.' })),
})

export default function submitReportExtension(pi: {
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: unknown
    execute(id: string, params: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; isError?: boolean; terminate?: boolean }>
  }): void
}): void {
  pi.registerTool({
    name: 'submit_report',
    label: 'Submit report',
    description:
      'Submit the final structured report for this run. Call it EXACTLY ONCE, as your LAST action, alone in its turn, after all other work is done.',
    parameters: PARAMS,
    async execute(_id, params) {
      // Fault tolerance: some models wrap everything in a single `value` key (a habit learned from
      // structured-output tools) or double-encode it. Unwrap once, then validate.
      let flat = params as Record<string, unknown>
      if (flat && typeof flat === 'object' && flat.status === undefined && 'value' in flat) {
        let v = flat.value as unknown
        if (typeof v === 'string') { try { v = JSON.parse(v) } catch { /* leave as-is */ } }
        if (v && typeof v === 'object' && !Array.isArray(v)) flat = v as Record<string, unknown>
      }
      const status = String(flat?.status ?? '')
      if (!(STATUSES as readonly string[]).includes(status)) {
        throw new Error(`submit_report: status must be one of ${STATUSES.join('|')}, got ${JSON.stringify(params?.status)}`)
      }
      if (typeof flat.summary !== 'string' || !flat.summary.trim()) {
        throw new Error('submit_report: summary is required and must be a non-empty string')
      }
      const file = process.env.ODD_REPORT_FILE
      if (!file) {
        return { content: [{ type: 'text', text: 'ODD_REPORT_FILE is not set; cannot deliver the report. Say so in your final message.' }], isError: true, details: {} }
      }
      writeFileSync(file, JSON.stringify(flat), 'utf8')
      return { content: [{ type: 'text', text: 'Report received.' }], details: {}, terminate: true }
    },
  })
}
