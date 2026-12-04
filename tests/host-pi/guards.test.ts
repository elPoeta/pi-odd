import { describe, expect, it } from 'vitest'
import { gitMutation, isInstructionFile, isTaskFile } from '../../src/host/pi/guards'

describe('gitMutation', () => {
  it.each([
    'git commit -m "x"', 'git add -A', 'git push origin main', 'cd a && git push', 'echo hi; git reset --hard', 'git -C ../x commit -m y',
    'git -c user.name=a commit -m z', 'sudo git stash', 'git tag v1', 'git rebase -i HEAD~2', 'ls | git am', '(git merge x)', 'FOO=1 git commit', '$(git commit)', 'env GIT_X=1 git push', 'command git commit -m a', '/usr/bin/git commit -m a', 'A=1 B=2 git add .', 'echo a && FOO=bar git reset',
  ])('blocks %s', (c) => expect(gitMutation(c)).toBeDefined())
  it.each([
    'git status', 'git log --oneline', 'git diff HEAD', 'git show HEAD', 'git branch --show-current', 'echo "run git commit later"', 'npm run commit-lint', 'git rev-parse HEAD', 'digit commit',
  ])('allows %s', (c) => expect(gitMutation(c)).toBeUndefined())
})

describe('path guards', () => {
  it('isTaskFile', () => {
    expect(isTaskFile('.odd/tasks/a.md', '/p')).toBe(true)
    expect(isTaskFile('/p/.odd/tasks/archive/a.md', '/p')).toBe(true)
    expect(isTaskFile('.odd/config.yml', '/p')).toBe(false)
    expect(isTaskFile('src/.odd/tasks/a.md', '/p')).toBe(false)
    expect(isTaskFile('../.odd/tasks/a.md', '/p')).toBe(false)
  })
  it('isInstructionFile', () => { expect(isInstructionFile('docs/AGENTS.md')).toBe(true); expect(isInstructionFile('README.md')).toBe(false) })
})
