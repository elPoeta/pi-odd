import { exec } from 'node:child_process'

export interface ExecResult { code: number; output: string }
/** Runs a shell command line (diff_command and verify_command are command lines). */
export type ExecFn = (command: string, cwd: string) => Promise<ExecResult>

export const defaultExec: ExecFn = (command, cwd) =>
  new Promise((resolve) => {
    exec(command, { cwd, timeout: 10 * 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, output: `${stdout}${stderr ? `\n${stderr}` : ''}` })
    })
  })
