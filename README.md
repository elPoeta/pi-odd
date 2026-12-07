# pi-odd

**ODD (Organic Driven Development) for the [Pi](https://pi.dev) coding agent.**
Markdown task files are the source of truth; the agent is an orchestrator that runs one phase at a time
(grill → to-tickets → story → pair/fix/refactor → code-review → verify → ship), delegates reviews and
implementation to clean-context subagents, and can only commit through a guarded tool.

It is a Pi **extension package** (not a shell): tools, commands, guards and a system-prompt section.

## Install

```bash
pi install npm:pi-subagents      # required for odd_dispatch / odd_delegate (clean-context subagents)
pi install npm:gentle-engram     # optional: Engram memory (needs the `engram` binary on PATH, then `pi-engram init`)
pi install <path-or-npm-spec-of-pi-odd>
```

Try it without installing: `pi -e ./src/host/pi/index.ts` (run `npm install` in this folder first).

Then, inside your project (start `pi` in the project directory, never in your home folder):

```
/odd-init            # creates .odd/ (also done by odd_task_create)
/odd-skills check    # every phase, role and embedded skill must resolve
```

and just say what you want ("add login", "fix the crash on empty input"). The agent calls `odd_task_list`,
creates a task, loads the `odd-orchestrator` skill and walks the workflow.

## What you get

| Piece | What it does |
|---|---|
| 17 `odd_*` tools | The protocol: tasks, notes, checklists, advance, dispatch, delegate, commit, skills, memory. All `executionMode: "sequential"` (they write the task file, under a lock). |
| Commands | `/odd-init` `/odd-status` `/odd-skills [check]` `/odd-memory` `/odd-resume <task> [--new]` `/odd-detach` |
| Persona | `before_agent_start` adds an `odd_protocol` section to the system prompt, only in projects with `.odd/` (or with `--odd`). Your `AGENTS.md` is never touched. |
| Guards | `tool_call` handler, only in projects with `.odd/`, configurable under `guards:` in `.odd/config.yml` (see below). |
| 15 bundled skills | `builtin-skills/` (lowest precedence; override per project in `.odd/skills/`). Served only through `odd_skill_load`, so ODD precedence applies. |
| Subagents | `odd_dispatch` (a whole phase: code-review, verify) and `odd_delegate` (implement, explore) over the **pi-subagents** structured delegation API. Each role is a runtime agent with an **allowlist** of tools; the children load none of this extension, so they cannot see `odd_*` or `mem_*`. |
| Memory | Native `mem_*` tools of **gentle-engram** (not MCP). `odd_memory_recall` / `odd_memory_capture` return the exact calls with idempotent `topic_key`s (`odd/<task>/<part>`). |

### Guards

| Guard | Blocks |
|---|---|
| `block_git` | `git commit/push/merge/rebase/reset/stash/tag/cherry-pick/revert/am/add/clean` in `bash`/`powershell` (also behind `VAR=1`, `env`, `sudo`, `-C`, absolute paths). Commits go through `odd_commit`. |
| `protect_task_files` | `write`/`edit` on `.odd/tasks/**`. |
| `readonly_phases` | `write`/`edit` while the active task is in `grill`, `story` or `to-tickets` (`AGENTS.md`/`CLAUDE.md` excepted). `/odd-detach` lifts it. |
| `block_subagent_tool` | The generic `subagent` tool of pi-subagents: it would bypass the packet, the recording and the verification. |
| `nudge_dispatch` | Not a block but a driver: if the agent tries to stop while the active task sits in a subagent phase (`code-review`, `verify`), an `agent_before_settle` hook makes it call `odd_dispatch` (once per task/phase/loop/retry, so it is bounded by the same limits as the workflow). `odd_task_advance` and `odd_task_create` also end with an explicit `[odd] NEXT:` line. |

The guards watch the **main agent**. A subagent with `bash` (implement, verify) is not watched by them: `odd_delegate`
compares `git rev-parse HEAD` before and after and warns if the child committed.

### `odd_commit`

Only in the `ship` phase, never on `main`/`master`, exact files (no globs or directories), refuses secret-like names
(`.env`, `*.pem`, …), refuses when something else is already staged, runs the hooks (never `--no-verify`), unstages
everything if a hook fails, records the hash in the task. Never pushes.

## `.odd/config.yml`

Created by `/odd-init` with every option documented. The ones that changed from `dsh-plugin-odd`:

- `skills_paths` uses `{pi_home}` (`$PI_CODING_AGENT_DIR` or `~/.pi/agent`) instead of `{dsh_home}`, and `.pi/skills` instead of `.dsh/skills`.
- Roles lost `provider` and `max_depth`; a role is `readonly`, `allow_shell`, `tool_deny`, `skills`, `require_tests`, `persona`, `verify_command`.
- `memory.server_name` is gone (native tools). `memory: read` for a child fails closed (children load no extensions).
- `bootstrap:` (AGENTS.md block) is replaced by `guards:`.

Models: subagents use whatever model pi-subagents resolves for them. Configure it as you would for any pi-subagents agent
(a DeepSeek preset in Pi's settings applies the same way).

## Layout

```
src/core/        pure Node: task format, workflow, store (+lock), registry, packet, contract, dispatch, commit, memory
src/host/pi/     the adapter: index.ts (extension), guards.ts, persona.ts, role-agents.ts, subagent-client.ts
builtin-skills/  the 15 skills
tests/           vitest: core, guards, extension against a fake ExtensionAPI, subagent client against a fake bus,
                 and e2e on the real Pi runtime (createAgentSession + scripted faux model)
```

`src/core` does not import Pi. A different host only needs a new `src/host/<name>/`.

## Verification status

Checked in this repo: `tsc --noEmit` against the real Pi 1.8 types; the test suite (including e2e runs on the real Pi
runtime with a scripted model, where `odd_dispatch` goes through Pi's tool pipeline and `agent_before_settle` drives it);
the real `pi` binary loads the extension (`--odd` shows in `pi --help`) and runs `/odd-init` and `/odd-skills check`.

**Verified by reading pi-subagents 0.90.0** (`src/api/delegation.d.ts`, `src/slash/delegation-adapters.js`): the
`response.status` values (only `completed` is success), the `{ kind: "structured", value }` result, and the `cancel` tuple.

**Still unverified against a live run:** that the real pi-subagents accepts a delegation request emitted from inside a
tool's `execute()` (the docs ask for an event callback). The emission itself works on Pi's real event bus with a fake responder.

### When a subagent shows `failed`

`failed` means the child ended with an error, a non-zero exit code, or without delivering the structured report. A single
failing tool call (for example `read` on a directory) does not mark it by itself: pi-subagents only counts tool errors that
come after the child's last text, or after its structured-report call (parallel tool calls in the same turn can land there).
What pi-odd does about it:

- the roles are told to list directories with `ls`/`find` and to submit the report alone, as the last step;
- a **read-only** role (explore, code-review, verify) whose child ends `failed` is retried once; writers never are;
- the tool result carries the child's own error text (`stopReason "failed: <error>"`; expand the `odd_delegate` /
  `odd_dispatch` result in the TUI to read it).

### Debug log

Pi's TUI hides stderr, so the log goes to a **file**. Start Pi with the variable and read the file from another terminal:

```bash
ODD_DEBUG=1 pi                       # writes <project>/.odd/debug.log
tail -f .odd/debug.log               # in a second terminal, from the project folder
ODD_DEBUG=1 ODD_DEBUG_FILE=/tmp/odd.log pi   # or choose the file
```

It records each delegation request, the child's progress (current tool, tool count, turns), every raw response with its
`status` / `error` / `exitCode`, and each failed attempt. Nothing is written when `ODD_DEBUG` is unset. Add `.odd/debug.log`
to your `.gitignore`.

Smoke test with a real model, in a scratch git repo:

1. `pi install npm:pi-subagents`, start `pi`, `/odd-init`.
2. Ask: "create a hotfix task `fix-x` starting at phase `code-review`, then dispatch it". Expect a review report in
   `.odd/tasks/fix-x.md` under *Reviews*, and the task advanced (or sent back).
3. `ODD_DEBUG=1 pi` and repeat to see the raw response if step 2 reports `stopReason`.
4. If (4) fails, replace `createPiSubagentsClient` with an SDK-based client (`createAgentSession`); the `SubagentClient` interface in `src/core/dispatch.ts` does not change.

## Develop

```bash
npm install
npm run typecheck
npm test
```
