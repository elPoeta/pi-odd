import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'

/**
 * Debug log, off by default. Enabled per project with `debug: true` in .odd/config.yml,
 * or per shell/session with ODD_DEBUG=1 (the env var wins, so ODD_DEBUG=0 disables even
 * if the config says on). ODD_DEBUG_FILE overrides the destination (default: <project>/.odd/debug.log).
 * Goes to a FILE because Pi's TUI hides stderr.
 */

export function debugFile(cwd: string): string {
  return process.env.ODD_DEBUG_FILE || join(cwd, '.odd', 'debug.log')
}

/** Reads `debug:` from .odd/config.yml. The file is tiny and reads happen only on tool events, so no cache. */
function enabledInConfig(cwd: string): boolean {
  try {
    const doc = (parse(readFileSync(join(cwd, '.odd', 'config.yml'), 'utf8')) ?? {}) as Record<string, unknown>
    return doc.debug === true
  } catch {
    return false
  }
}

export function debugEnabled(cwd: string): boolean {
  const env = process.env.ODD_DEBUG
  if (env !== undefined && env !== '') return !/^(0|false|no)$/i.test(env)
  return enabledInConfig(cwd)
}

export function debugLog(cwd: string, message: string): void {
  if (!debugEnabled(cwd)) return
  try {
    const file = debugFile(cwd)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`, 'utf8')
  } catch { /* logging must never break a run */ }
}
