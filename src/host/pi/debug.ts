import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Debug log, off unless ODD_DEBUG is set. Goes to a FILE because Pi's TUI hides stderr.
 * Default: <project>/.odd/debug.log. Override with ODD_DEBUG_FILE=/some/path.log.
 */
export function debugFile(cwd: string): string {
  return process.env.ODD_DEBUG_FILE || join(cwd, '.odd', 'debug.log')
}

export function debugLog(cwd: string, message: string): void {
  if (!process.env.ODD_DEBUG) return
  try {
    const file = debugFile(cwd)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8')
  } catch { /* logging must never break a run */ }
}
