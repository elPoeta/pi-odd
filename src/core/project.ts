import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'

/**
 * The project ODD works in: the plugin config override, else the nearest .git ancestor of the
 * session cwd, else the cwd. The home folder and the filesystem root are refused.
 */
export async function resolveProject(sessionCwd: string | undefined, opts: { override?: string; home?: string } = {}): Promise<string> {
  const start = opts.override ?? sessionCwd
  if (!start) throw new Error('Cannot tell which project this session works in (no working directory)')
  const cwd = resolve(start)
  const home = resolve(opts.home ?? homedir())
  const refuse = (dir: string) => dir === home || dir === parse(dir).root
  if (refuse(cwd)) throw new Error(`ODD will not use ${cwd} as a project (home folder or filesystem root). Tell the human to start pi inside the project directory.`)
  if (opts.override) return cwd
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return refuse(dir) ? cwd : dir
    if (dirname(dir) === dir) return cwd
  }
}
