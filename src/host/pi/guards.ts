/** Pure decision functions for the tool_call guards, so they can be tested without Pi. */
import { basename, relative, resolve, sep } from 'node:path'

const OPT = String.raw`(?:\s+-C\s+\S+|\s+-c\s+\S+|\s+--[\w-]+(?:=\S+)?)*`
const VERBS = 'commit|push|merge|rebase|reset|stash|tag|cherry-pick|revert|am|add|clean'
/** Things that may precede the git binary: VAR=value, env, command, exec, sudo, nohup, time, and an absolute path to git. */
const PREFIX = String.raw`(?:(?:[A-Za-z_]\w*=\S*|env|command|exec|sudo|nohup|time)\s+)*(?:\S*[\\/])?`
const GIT = new RegExp(String.raw`(?:^|[;&|(\n` + '`' + String.raw`]|\$\()\s*` + PREFIX + String.raw`git${OPT}\s+(${VERBS})\b`)

/** The git verb that mutates history or the index, if the command line contains one. */
export function gitMutation(command: string): string | undefined {
  return GIT.exec(command)?.[1]
}

export const GIT_BLOCK_REASON = (verb: string) =>
  `ODD guard: \`git ${verb}\` is blocked in this project. Commits happen only through odd_commit (the commit skill), after the human approves the exact message and files. Pushing, merging, tagging, stashing and rewriting history are the human's job.`

/** True when `file` is inside <project>/<rootDir>/tasks. */
export function isTaskFile(file: string, cwd: string, rootDir = '.odd'): boolean {
  const rel = relative(resolve(cwd, rootDir, 'tasks'), resolve(cwd, file))
  return rel !== '' && !rel.startsWith('..') && !rel.split(sep).includes('..') && !/^[A-Za-z]:/.test(rel)
}

const INSTRUCTION_FILES = ['agents.md', 'claude.md']
/** grill may save context in AGENTS.md / CLAUDE.md; everything else is read-only in the read-only phases. */
export const isInstructionFile = (file: string) => INSTRUCTION_FILES.includes(basename(file).toLowerCase())

export const TASK_FILE_REASON = 'ODD guard: task files in .odd/tasks/ are written only by the odd_task_* tools (they lock, validate and keep the structure). Use odd_task_note / odd_task_check / odd_task_advance.'
export const READONLY_PHASE_REASON = (task: string, phase: string) =>
  `ODD guard: task "${task}" is in the "${phase}" phase, which writes no code or project files. Finish the phase (odd_task_advance) or, if the human wants to stop working on this task, ask them to run /odd-detach.`
export const SUBAGENT_TOOL_REASON = 'ODD guard: use odd_dispatch (a whole phase) or odd_delegate (one unit of work). They build the handoff packet, record the result in the task file and verify it; the generic subagent tool does none of that.'
