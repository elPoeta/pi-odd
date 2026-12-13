import { parse } from 'yaml'
import { TASK_TYPES, type TaskType } from './task'

/** How one phase is dispatched to a clean-context subagent. */
export interface RoleConfig {
  /** Read-only role: the child gets no write/edit tools (and no shell unless allow_shell). */
  readonly: boolean
  /** Orchestrator runs `diff_command` and embeds the diff in the handoff packet. */
  include_diff: boolean
  /** Tool names removed from the role's allowlist. */
  tool_deny: string[]
  /**
   * Read-only roles normally lose the shell. A role that must RUN things to observe behavior
   * (verify) keeps bash/pwsh but still cannot write or edit files through tools. A shell can
   * write, so this is guidance plus tool-level hiding, not a sandbox.
   */
  allow_shell: boolean
  /** Extra skills embedded in the handoff packet next to the phase skill (e.g. "testing"). */
  skills: string[]
  /** A `done` report must carry the test command and its result, or it is treated as failed. */
  require_tests: boolean
  persona?: string
  /**
   * Engram access for the child. Only 'none' is supported: the child session loads no ODD
   * extensions, so mem_* tools do not exist for it ('read' fails closed).
   */
  memory: 'none' | 'read'
  /** Orchestrator runs this itself after the child reports done; failure => failed. */
  verify_command?: string
  /** Model for the child ("provider/id"). Default: the orchestrator's current model, else pi's default. A fast, non-thinking model suits reviews. */
  model?: string
  /** Thinking level of the child: off | minimal | low | medium | high | xhigh | max. */
  thinking?: string
  /** Let the child inherit AGENTS.md / CLAUDE.md and Pi's skills catalog in its system prompt. Default false: a lean prompt is faster. */
  inherit_context?: boolean
  /** Wall-clock limit for one run of the child, in minutes. Default: 30. A timeout asks YOU what to do. */
  timeout_minutes?: number
  /** OFF by default. Read-only roles only: after this many tool calls the child is steered to finalize, and at twice that it is killed. Limits exploration of big projects. */
  max_tool_calls?: number
  /** Heap ceiling for the child process in MB (NODE_OPTIONS=--max-old-space-size). Unset = Node default. The child has its own heap; this caps it so a runaway cannot eat the machine. */
  memory_mb?: number
}

/** Engram integration. Opt-in: the task md stays the source of truth, Engram is derived memory. */
export interface MemoryConfig {
  enabled: boolean
  scope: 'project' | 'personal'
  /** Optional. When omitted Engram detects the project from the cwd. */
  project?: string
  /** Hard cap per saved observation. */
  max_item_chars: number
  recall_limit: number
}

/** Guards of odd_commit. The human still approves each commit; these hold even if the agent is wrong. */
export interface CommitConfig {
  /** Commits are only allowed while the task is in one of these phases. */
  phases: string[]
  /** Never commit on these branches (the human creates a branch first). */
  protected_branches: string[]
  /** Longest allowed subject line. */
  max_subject: number
  /** File name globs that are never staged (secrets and credentials). *.example, *.sample, *.template are exempt. */
  deny_globs: string[]
}

/** Hard guards enforced by the extension (tool_call handler). They only apply in projects that have .odd/. */
export interface GuardsConfig {
  enabled: boolean
  /** Block git commit/push/merge/rebase/reset/stash/tag/add... in the shell: commits go through odd_commit. */
  block_git: boolean
  /** Block write/edit on .odd/tasks/: only the odd_task_* tools write task files. */
  protect_task_files: boolean
  /** While the active task is in one of these phases, write/edit are blocked (AGENTS.md / CLAUDE.md excepted). */
  readonly_phases: string[]
  /** Block a generic `subagent` tool if some package provides one: delegation goes through odd_dispatch / odd_delegate. */
  block_subagent_tool: boolean
  /** When the agent tries to stop while the active task sits in a subagent phase (code-review, verify), make it call odd_dispatch. */
  nudge_dispatch: boolean
}

/** Global and per-task-type switch for running phases in clean-context subagents. */
export interface SubagentsConfig {
  /** false: every phase runs inline, whatever `dispatch` and `delegate` say. */
  enabled: boolean
  /** Per task type override of `enabled`. A type missing here follows `enabled`. */
  by_type: Partial<Record<TaskType, boolean>>
  /** Per task type, per phase override of `dispatch`. `true` needs `dispatch.<phase>`; a missing phase follows `dispatch`. */
  phases: Partial<Record<TaskType, Record<string, boolean>>>
}

export interface OddConfig {
  version: number
  /** manual = ask the human between phases; auto = only for low-risk phases. */
  mode: 'manual' | 'auto'
  /** Write .odd/debug.log (same effect as ODD_DEBUG=1; the env var wins when set). */
  debug: boolean
  limits: { max_review_loops: number; max_step_retries: number; delegate_over_files: number; max_diff_chars: number }
  /** Ordered phases per task type. Each phase maps to a skill name. */
  workflows: Record<TaskType, string[]>
  /** Phase to return to when code-review requests changes. */
  review_loopback: Record<TaskType, string>
  /** Skill search paths, highest precedence first. */
  skills_paths: string[]
  /** Phases that run in a subagent. Phases not listed run inline in the main agent. */
  dispatch: Record<string, RoleConfig>
  /** Units of work an agent hands to a clean-context subagent without leaving its phase (odd_delegate). */
  delegate: Record<string, RoleConfig>
  /** Global and per-task-type switch over `dispatch` and `delegate`. */
  subagents: SubagentsConfig
  /** Map a phase to a skill with a different name (use your own skills without renaming them). */
  phase_skills: Record<string, string>
  /** Command whose stdout is the change set handed to reviewers. */
  diff_command: string
  memory: MemoryConfig
  guards: GuardsConfig
  commit: CommitConfig
}

/** Tokens usable in skills_paths. {project} = nearest .git ancestor (or cwd); {pi_home} = $PI_CODING_AGENT_DIR or ~/.pi/agent. */
export const SKILL_PATH_TOKENS = ['project', 'pi_home', 'agents_home']

export const ROLE_DEFAULTS: RoleConfig = {
  readonly: true, include_diff: false, tool_deny: [], allow_shell: false, skills: [], require_tests: false, memory: 'none',
}

/**
 * Precedence, highest first. Mirrors Pi's own roots (project .pi, project .agents, user pi,
 * user agents) with the ODD project root on top; the package's bundled skills are always
 * appended last as "builtin".
 */
export const DEFAULT_SKILLS_PATHS = [
  '.odd/skills',
  '{project}/.pi/skills',
  '{project}/.agents/skills',
  '{pi_home}/skills',
  '{agents_home}/skills',
]

export const DEFAULT_CONFIG: OddConfig = {
  version: 1,
  mode: 'manual',
  debug: false,
  limits: { max_review_loops: 3, max_step_retries: 2, delegate_over_files: 3, max_diff_chars: 40000 },
  workflows: {
    plan: ['grill', 'to-tickets'],
    feature: ['story', 'pair', 'code-review', 'verify', 'ship'],
    hotfix: ['fix', 'code-review', 'verify', 'ship'],
    refactor: ['refactor', 'code-review', 'ship'],
  },
  review_loopback: { plan: 'grill', feature: 'pair', hotfix: 'fix', refactor: 'refactor' },
  skills_paths: [...DEFAULT_SKILLS_PATHS],
  dispatch: {
    'code-review': { ...ROLE_DEFAULTS, include_diff: true, skills: ['testing'], timeout_minutes: 15 },
    verify: { ...ROLE_DEFAULTS, allow_shell: true, timeout_minutes: 15 },
  },
  delegate: {
    explore: { ...ROLE_DEFAULTS, readonly: true, allow_shell: false, timeout_minutes: 15 },
  },
  subagents: { enabled: true, by_type: {}, phases: {} },
  phase_skills: {},
  diff_command: 'git diff HEAD',
  memory: { enabled: false, scope: 'project', max_item_chars: 1500, recall_limit: 5 },
  guards: { enabled: true, block_git: true, protect_task_files: true, readonly_phases: ['grill', 'story', 'to-tickets'], block_subagent_tool: true, nudge_dispatch: true },
  commit: {
    phases: ['ship'],
    protected_branches: ['main', 'master'],
    max_subject: 72,
    deny_globs: ['.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'credentials.json', 'service-account*.json', '.npmrc', '.pypirc', '.netrc'],
  },
}

export const DEFAULT_CONFIG_YAML = `# ODD configuration. Markdown task files are the source of truth.
version: 1
mode: manual            # manual | auto
debug: false            # write .odd/debug.log (same as ODD_DEBUG=1; the env var wins when set)
limits:
  max_review_loops: 3   # pair <-> code-review iterations before the task is blocked
  max_step_retries: 2   # failed retries per phase before the task is blocked
  delegate_over_files: 3 # explorations touching more files than this go to a clean-context session (0 = always delegate)
  max_diff_chars: 40000  # the diff in a handoff packet is clipped here (~10k tokens); it is resent on EVERY turn of the child, so keep it small. The child can read the files itself
workflows:
  plan: [grill, to-tickets]   # an idea becomes tickets; each ticket is a feature task
  feature: [story, pair, code-review, verify, ship]
  hotfix: [fix, code-review, verify, ship]
  refactor: [refactor, code-review, ship]
review_loopback:       # where a failed review or verification sends the task back to
  plan: grill
  feature: pair
  hotfix: fix
  refactor: refactor
skills_paths:           # precedence: first match wins (ODD project > project > user > built-in)
  - .odd/skills                  # ODD-only project skills (relative to where .odd lives)
  - "{project}/.pi/skills"       # {project} = nearest .git ancestor
  - "{project}/.agents/skills"
  - "{pi_home}/skills"           # $PI_CODING_AGENT_DIR or ~/.pi/agent
  - "{agents_home}/skills"       # $ODD_AGENTS_HOME or ~/.agents
# phase_skills:         # use your own skills under other names: phase -> skill name
#   grill: grill-me
diff_command: git diff HEAD   # change set embedded in the reviewer's handoff packet
subagents:              # whether dispatch/delegate may spawn clean-context sessions at all
  enabled: true         # false = every phase runs inline, whatever dispatch/delegate say
  by_type: {}           # per task type: plan | feature | hotfix | refactor, e.g. {plan: false}
  phases: {}            # per type, per phase override of dispatch, e.g. {hotfix: {code-review: false}}
dispatch:               # phases run in a clean-context subagent; others run inline
  code-review:
    readonly: true      # hides write/edit/shell/delegation/odd tools from the child
    include_diff: true
    skills: [testing]   # extra skills embedded in the packet (the child cannot load skills itself)
    # tool_deny: []     # extra tools to hide
    # memory: none      # only "none" works: the child session loads no ODD extensions (no mem_* tools)
    # verify_command: "" # orchestrator-run check after the child reports done
    # timeout_minutes: 15 # wall-clock limit of one run (default: 30); on timeout YOU are asked what to do
    # max_tool_calls: 60  # OFF by default. Read-only roles: after this many tool calls the child is steered to wrap up and,
    #                     # at twice that, the child is killed. It limits exploration of big projects: opt in only if needed
    # model: "provider/id" # default: the orchestrator's model. A fast, non-thinking model suits reviews
    # thinking: low     # off | minimal | low | medium | high | xhigh | max
    # memory_mb: 1024   # heap ceiling of the child process (NODE_OPTIONS). Unset = Node default
  verify:
    readonly: true      # no write/edit tools...
    allow_shell: true   # ...but it may run commands to observe behavior (curl, the app, the CLI)
    include_diff: false # it judges behavior, not the diff
  # to disable: set a phase to null, e.g.  code-review: null
commit:                 # odd_commit, used by the commit skill after YOU approve the exact messages and files
  phases: [ship]        # commits are only allowed while the task is in these phases
  protected_branches: [main, master]
  max_subject: 72
  deny_globs: ['.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'credentials.json', 'service-account*.json', '.npmrc', '.pypirc', '.netrc']
guards:                 # enforced by the extension while the project has .odd/
  enabled: true
  block_git: true       # no git commit/push/merge/rebase/reset/stash/tag/add in the shell: use odd_commit
  protect_task_files: true # write/edit cannot touch .odd/tasks/ (only odd_task_* tools do)
  readonly_phases: [grill, story, to-tickets] # no write/edit while the active task is in these phases
  block_subagent_tool: true # the generic subagent tool (if some package provides one) is blocked: use odd_dispatch / odd_delegate
  nudge_dispatch: true  # the agent cannot stop while the active task waits for odd_dispatch (bounded by the retry/loop limits)
delegate:               # units of work handed to a clean-context session without leaving the phase
  explore:
    readonly: true      # reads and searches only; returns a compact answer with file:line references
    timeout_minutes: 15   # hard cap; on timeout YOU are asked what to do
    # max_tool_calls: 60 # OFF by default; see dispatch.code-review
    # model: "provider/id"
memory:                 # Engram integration (opt-in, needs the gentle-engram Pi package). The task md stays the source of truth.
  enabled: false
  scope: project        # project | personal
  # project: ""         # optional; Engram detects it from the cwd when omitted
  max_item_chars: 1500
  recall_limit: 5
`

type RawRoles = Record<string, Partial<RoleConfig> | null>
type RawConfig = Partial<Omit<OddConfig, 'dispatch' | 'delegate' | 'memory' | 'guards' | 'limits' | 'commit' | 'subagents'>> & {
  limits?: Partial<OddConfig['limits']>
  dispatch?: RawRoles
  delegate?: RawRoles
  subagents?: Partial<SubagentsConfig>
  memory?: Partial<MemoryConfig>
  guards?: Partial<GuardsConfig>
  commit?: Partial<CommitConfig>
}

export function mergeConfig(user: RawConfig | null | undefined): OddConfig {
  const u = user ?? {}
  /** A user entry overrides only the keys it mentions; null removes a role. */
  const roles = (defaults: Record<string, RoleConfig>, user: RawRoles | undefined) => {
    const out: Record<string, RoleConfig> = {}
    for (const [key, role] of Object.entries({ ...defaults, ...(user ?? {}) } as RawRoles)) {
      if (role === null || role === undefined) continue
      out[key] = { ...ROLE_DEFAULTS, ...(defaults[key] ?? {}), ...role } as RoleConfig
    }
    return out
  }
  const dispatch = roles(DEFAULT_CONFIG.dispatch, u.dispatch)
  const delegate = roles(DEFAULT_CONFIG.delegate, u.delegate)
  const cfg: OddConfig = {
    ...DEFAULT_CONFIG,
    ...u,
    limits: { ...DEFAULT_CONFIG.limits, ...(u.limits ?? {}) },
    workflows: { ...DEFAULT_CONFIG.workflows, ...(u.workflows ?? {}) },
    review_loopback: { ...DEFAULT_CONFIG.review_loopback, ...(u.review_loopback ?? {}) },
    dispatch,
    delegate,
    subagents: {
      ...DEFAULT_CONFIG.subagents,
      ...(u.subagents ?? {}),
      by_type: { ...DEFAULT_CONFIG.subagents.by_type, ...(u.subagents?.by_type ?? {}) },
      phases: { ...DEFAULT_CONFIG.subagents.phases, ...(u.subagents?.phases ?? {}) },
    },
    phase_skills: { ...DEFAULT_CONFIG.phase_skills, ...(u.phase_skills ?? {}) },
    memory: { ...DEFAULT_CONFIG.memory, ...(u.memory ?? {}) },
    guards: { ...DEFAULT_CONFIG.guards, ...(u.guards ?? {}) },
    commit: { ...DEFAULT_CONFIG.commit, ...(u.commit ?? {}) },
  }
  validateConfig(cfg)
  return cfg
}

export function parseConfig(yamlText: string): OddConfig {
  return mergeConfig(parse(yamlText) as RawConfig | null)
}

export function validateConfig(cfg: OddConfig): void {
  if (typeof cfg.debug !== 'boolean') throw new Error('debug must be true or false')
  const allPhases = new Set<string>()
  for (const [type, phases] of Object.entries(cfg.workflows)) {
    if (!Array.isArray(phases) || phases.length === 0) throw new Error(`Workflow "${type}" must list at least one phase`)
    phases.forEach((p) => allPhases.add(p))
    const lb = cfg.review_loopback[type as TaskType]
    if (lb && !phases.includes(lb)) throw new Error(`review_loopback "${lb}" is not a phase of workflow "${type}"`)
  }
  if (cfg.limits.max_review_loops < 1 || cfg.limits.max_step_retries < 0) throw new Error('Invalid limits')
  if (cfg.mode !== 'manual' && cfg.mode !== 'auto') throw new Error(`Invalid mode: ${String(cfg.mode)}`)
  for (const p of cfg.skills_paths) {
    for (const m of p.matchAll(/\{(\w+)\}/g)) {
      if (!SKILL_PATH_TOKENS.includes(m[1]!)) throw new Error(`Unknown token {${m[1]}} in skills_paths (allowed: ${SKILL_PATH_TOKENS.join(', ')})`)
    }
  }
  const checkRole = (where: string, role: RoleConfig) => {
    if (role.memory !== 'none' && role.memory !== 'read') throw new Error(`${where}.memory must be "none" or "read"`)
    if (typeof role.allow_shell !== 'boolean') throw new Error(`${where}.allow_shell must be true or false`)
    if (typeof role.require_tests !== 'boolean') throw new Error(`${where}.require_tests must be true or false`)
    if (role.inherit_context !== undefined && typeof role.inherit_context !== 'boolean') throw new Error(`${where}.inherit_context must be true or false`)
    if (role.model !== undefined && (typeof role.model !== 'string' || !role.model.trim())) throw new Error(`${where}.model must be a non-empty string`)
    if (role.thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(role.thinking)) throw new Error(`${where}.thinking must be one of off, minimal, low, medium, high, xhigh, max`)
    if (role.timeout_minutes !== undefined && !(typeof role.timeout_minutes === 'number' && role.timeout_minutes > 0 && role.timeout_minutes <= 1440)) throw new Error(`${where}.timeout_minutes must be a number between 0 and 1440`)
    if (role.max_tool_calls !== undefined && !(Number.isInteger(role.max_tool_calls) && role.max_tool_calls >= 2)) throw new Error(`${where}.max_tool_calls must be an integer of at least 2`)
    if (role.memory_mb !== undefined && !(Number.isInteger(role.memory_mb) && role.memory_mb >= 64)) throw new Error(`${where}.memory_mb must be an integer of at least 64`)
    if (!Array.isArray(role.skills) || role.skills.some((n) => typeof n !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(n))) {
      throw new Error(`${where}.skills must be a list of skill names`)
    }
  }
  for (const [phase, role] of Object.entries(cfg.dispatch)) {
    if (!allPhases.has(phase)) throw new Error(`dispatch."${phase}" is not a phase of any workflow`)
    checkRole(`dispatch."${phase}"`, role)
  }
  for (const [name, role] of Object.entries(cfg.delegate)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(`delegate."${name}" must be a skill-style name`)
    checkRole(`delegate."${name}"`, role)
  }
  if (!Number.isInteger(cfg.limits.delegate_over_files) || cfg.limits.delegate_over_files < 0) {
    throw new Error('limits.delegate_over_files must be an integer >= 0 (0 = always delegate)')
  }
  if (!Number.isInteger(cfg.limits.max_diff_chars) || cfg.limits.max_diff_chars < 2000) throw new Error('limits.max_diff_chars must be an integer >= 2000')
  for (const [phase, skill] of Object.entries(cfg.phase_skills)) {
    if (!allPhases.has(phase)) throw new Error(`phase_skills."${phase}" is not a phase of any workflow`)
    if (typeof skill !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(skill)) throw new Error(`phase_skills."${phase}" must be a skill name (lowercase letters, digits, hyphens)`)
  }
  const c = cfg.commit
  const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0)
  if (!strings(c.phases) || c.phases.some((p) => !allPhases.has(p))) throw new Error('commit.phases must be a list of workflow phases')
  if (!strings(c.protected_branches)) throw new Error('commit.protected_branches must be a list of branch names')
  if (!strings(c.deny_globs)) throw new Error('commit.deny_globs must be a list of file name globs')
  if (!Number.isInteger(c.max_subject) || c.max_subject < 20 || c.max_subject > 200) throw new Error('commit.max_subject must be an integer between 20 and 200')
  const g = cfg.guards
  for (const k of ['enabled', 'block_git', 'protect_task_files', 'block_subagent_tool', 'nudge_dispatch'] as const) {
    if (typeof g[k] !== 'boolean') throw new Error(`guards.${k} must be true or false`)
  }
  if (!strings(g.readonly_phases) && !(Array.isArray(g.readonly_phases) && g.readonly_phases.length === 0)) throw new Error('guards.readonly_phases must be a list of phase names')
  const s = cfg.subagents
  if (typeof s.enabled !== 'boolean') throw new Error('subagents.enabled must be true or false')
  if (typeof s.by_type !== 'object' || s.by_type === null || Array.isArray(s.by_type)) throw new Error('subagents.by_type must map a task type to true or false')
  for (const [type, on] of Object.entries(s.by_type)) {
    if (!(TASK_TYPES as readonly string[]).includes(type)) throw new Error(`subagents.by_type."${type}" is not a task type (${TASK_TYPES.join(', ')})`)
    if (typeof on !== 'boolean') throw new Error(`subagents.by_type."${type}" must be true or false`)
  }
  if (typeof s.phases !== 'object' || s.phases === null || Array.isArray(s.phases)) throw new Error('subagents.phases must map a task type to a phase map')
  for (const [type, phases] of Object.entries(s.phases)) {
    if (!(TASK_TYPES as readonly string[]).includes(type)) throw new Error(`subagents.phases."${type}" is not a task type (${TASK_TYPES.join(', ')})`)
    if (typeof phases !== 'object' || phases === null || Array.isArray(phases)) throw new Error(`subagents.phases."${type}" must map a phase to true or false`)
    const workflow = cfg.workflows[type as TaskType] ?? []
    for (const [phase, on] of Object.entries(phases)) {
      if (!workflow.includes(phase)) throw new Error(`subagents.phases."${type}"."${phase}" is not a phase of the ${type} workflow`)
      if (typeof on !== 'boolean') throw new Error(`subagents.phases."${type}"."${phase}" must be true or false`)
      if (on && !cfg.dispatch[phase]) throw new Error(`subagents.phases."${type}"."${phase}": true needs a role; define dispatch."${phase}" first`)
    }
  }
  const m = cfg.memory
  if (m.scope !== 'project' && m.scope !== 'personal') throw new Error('memory.scope must be "project" or "personal"')
  if (!Number.isInteger(m.max_item_chars) || m.max_item_chars < 200) throw new Error('memory.max_item_chars must be an integer >= 200')
  if (!Number.isInteger(m.recall_limit) || m.recall_limit < 1 || m.recall_limit > 20) throw new Error('memory.recall_limit must be 1-20')
}

/** Name of the skill that runs a phase: the mapped one, else the phase name itself. */
export function skillFor(cfg: OddConfig, phase: string): string {
  return cfg.phase_skills[phase] ?? phase
}

/** Whether a phase of this task type may run in a clean-context subagent. */
export function subagentsEnabled(cfg: OddConfig, type?: string): boolean {
  if (!cfg.subagents.enabled) return false
  return !(type && cfg.subagents.by_type[type as TaskType] === false)
}

/** Whether `phase` of `type` runs in a subagent: the per-type override wins, then `dispatch`. */
export function phaseDispatch(cfg: OddConfig, phase: string, type?: string): boolean {
  if (!subagentsEnabled(cfg, type)) return false
  const override = type ? cfg.subagents.phases[type as TaskType]?.[phase] : undefined
  return override ?? !!cfg.dispatch[phase]
}
