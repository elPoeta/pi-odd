/** odd_commit: the ONLY way ODD commits. Guards hold even when the agent is wrong; the human approved message and files. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import type { CommitConfig } from './config'
import { appendLog, appendToSection, type Task } from './task'
import { mutateTask, readTask, loadConfig, DEFAULT_ROOT } from './store'

export class CommitError extends Error {}

interface GitResult { code: number; stdout: string; stderr: string }
const git = (cwd: string, args: string[]): Promise<GitResult> =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }))
  })

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 'i')
}
const EXEMPT = [/\.example$/i, /\.sample$/i, /\.template$/i]
export function isSecretLike(path: string, c: CommitConfig): boolean {
  const base = basename(path)
  if (EXEMPT.some((r) => r.test(base))) return false
  return c.deny_globs.some((g) => globToRegExp(g).test(base))
}

/** Parses `git status --porcelain=v1 -z` into the set of changed paths (new name for renames). */
export function parsePorcelainZ(out: string): Set<string> {
  const parts = out.split('\0').filter(Boolean)
  const paths = new Set<string>()
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!
    paths.add(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') i++ // the next entry is the old name
  }
  return paths
}

export function parsePaths(raw: string): string[] {
  return [...new Set(raw.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))]
}

export interface CommitResult { hash: string; subject: string; files: string[]; branch: string }

export async function commitForTask(
  cwd: string, name: string, input: { message: string; paths: string }, rootDir = DEFAULT_ROOT,
): Promise<CommitResult> {
  const cfg = await loadConfig(cwd, rootDir)
  const c = cfg.commit
  const task = await readTask(cwd, name, rootDir)
  const fm = task.frontmatter
  if (fm.status !== 'todo' && fm.status !== 'in_progress') throw new CommitError(`task "${name}" is ${fm.status}`)
  if (!c.phases.includes(fm.phase)) throw new CommitError(`commits are only allowed in phase(s) ${c.phases.join(', ')}; "${name}" is in "${fm.phase}"`)

  const message = input.message.replace(/\r\n/g, '\n').trim()
  const subject = message.split('\n')[0]!.trim()
  if (!subject) throw new CommitError('the commit message is empty')
  if (subject.length > c.max_subject) throw new CommitError(`the subject is ${subject.length} characters; the limit is ${c.max_subject}`)

  const paths = parsePaths(input.paths)
  if (!paths.length) throw new CommitError('no files given (one path per line)')
  for (const p of paths) {
    if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new CommitError(`"${p}" must be relative to the repository root`)
    if (p.split('/').includes('..')) throw new CommitError(`"${p}" leaves the repository`)
    if (p.startsWith('-') || /[*?[\]]/.test(p) || p.endsWith('/')) throw new CommitError(`"${p}" must be an exact file path (no globs, no directories, no leading dash)`)
    if (isSecretLike(p, c)) throw new CommitError(`"${p}" looks like a secret or credential and is never staged`)
  }

  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0) throw new CommitError('this is not a git repository')
  const branch = (await git(cwd, ['branch', '--show-current'])).stdout.trim()
  if (!branch) throw new CommitError('HEAD is detached; check out a branch first')
  if (c.protected_branches.includes(branch)) throw new CommitError(`"${branch}" is a protected branch; the human creates a working branch first`)

  const staged = (await git(cwd, ['diff', '--cached', '--name-only'])).stdout.trim()
  if (staged) throw new CommitError(`files are already staged (${staged.split('\n').slice(0, 5).join(', ')}); unstage them or include them knowingly`)

  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const changed = parsePorcelainZ(status.stdout)
  const unchanged = paths.filter((p) => !changed.has(p))
  if (unchanged.length) throw new CommitError(`not changed, or not a file: ${unchanged.join(', ')}`)

  const add = await git(cwd, ['add', '--', ...paths])
  if (add.code !== 0) throw new CommitError(`git add failed: ${(add.stderr || add.stdout).trim()}`)
  const commit = await git(cwd, ['commit', '-m', message])
  if (commit.code !== 0) {
    await git(cwd, ['reset', '-q', '--', ...paths])
    throw new CommitError(`git commit failed (hooks or git said no; nothing stays staged):\n${(commit.stdout + commit.stderr).trim().slice(-2000)}`)
  }
  const hash = (await git(cwd, ['rev-parse', '--short', 'HEAD'])).stdout.trim()

  await mutateTask(cwd, name, (t: Task) => appendLog(
    { ...t, body: appendToSection(t.body, 'Commits', `- ${hash} ${subject} (${paths.join(', ')})`) }, 'commit', `${hash} ${subject}`,
  ), rootDir)
  return { hash, subject, files: paths, branch }
}

export function formatCommit(r: CommitResult): string {
  return `committed ${r.hash} on ${r.branch}: ${r.subject}\nfiles: ${r.files.join(', ')}\nNot pushed. The human pushes and opens the PR.`
}
