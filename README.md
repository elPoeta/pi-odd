# pi-odd

**ODD (Organic Driven Development) for the [Pi](https://pi.dev) coding agent.**
Markdown task files are the source of truth; the agent is an orchestrator that runs one phase at a time
(grill → to-tickets → story → pair/fix/refactor → code-review → verify → ship), delegates reviews and
exploration and reviews to clean-context sessions (separate pi processes), and can only commit through a guarded tool.

It is a Pi **extension package** (not a shell): tools, commands, guards and a system-prompt section.

## Install

```bash
pi install npm:gentle-engram     # optional: Engram memory (needs the `engram` binary on PATH, then `pi-engram init`)
pi install <path-or-npm-spec-of-pi-odd>
```

No other Pi packages are required: `odd_dispatch` and `odd_delegate` spawn their own clean-context child sessions
(`pi --mode rpc`) for you. Odd functions need `pi` on `PATH` (override with `PI_BIN`).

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
| Sessions | `odd_dispatch` (a whole phase: code-review, verify) and `odd_delegate` (explore) spawn a **separate pi process** per run: own heap, own event loop, own session file under `.odd/sessions/`, killed by process group on timeout. Each child gets an **allowlist** of tools and no ODD extensions, so it cannot see `odd_*` or `mem_*`. Implementation runs inline in the orchestrator, never in a delegated session. |
| Memory | Native `mem_*` tools of **gentle-engram** (not MCP). `odd_memory_recall` / `odd_memory_capture` return the exact calls with idempotent `topic_key`s (`odd/<task>/<part>`). |

### Guards

| Guard | Blocks |
|---|---|
| `block_git` | `git commit/push/merge/rebase/reset/stash/tag/cherry-pick/revert/am/add/clean` in `bash`/`powershell` (also behind `VAR=1`, `env`, `sudo`, `-C`, absolute paths). Commits go through `odd_commit`. |
| `protect_task_files` | `write`/`edit` on `.odd/tasks/**`. |
| `readonly_phases` | `write`/`edit` while the active task is in `grill`, `story` or `to-tickets` (`AGENTS.md`/`CLAUDE.md` excepted). `/odd-detach` lifts it. |
| `block_subagent_tool` | A generic `subagent` tool from any package: it would bypass the packet, the recording and the verification. |
| `nudge_dispatch` | Not a block but a driver: if the agent tries to stop while the active task sits in a session phase (`code-review`, `verify`), an `agent_before_settle` hook makes it call `odd_dispatch` (once per task/phase/loop/retry, so it is bounded by the same limits as the workflow). `odd_task_advance` and `odd_task_create` also end with an explicit `[odd] NEXT:` line. |

The guards watch the **main agent**. A child session with `bash` (verify) is not watched by them: `odd_delegate`
compares `git status` before and after and warns if the workspace changed.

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

Models: each role picks its model with `model: "provider/id"` (and `thinking:`) in `.odd/config.yml`; when unset, the child
uses the orchestrator's current model, falling back to pi's default. A fast, non-thinking model suits reviews and exploration.
Child sessions are persisted under `.odd/sessions/` (add it to your `.gitignore`): you can open any of them with `/resume`
and see exactly what the reviewer saw and did. Children run with `CI=true` and `--max-old-space-size` when `memory_mb` is set.

Delegation is on by default. `subagents:` turns it off globally, per task type, or per phase of a type, without
touching `dispatch`/`delegate`:

```yaml
subagents:
  enabled: false        # every phase runs inline; odd_dispatch / odd_delegate refuse
  by_type:
    plan: false         # plan tasks run inline; the rest follow `enabled`
  phases:               # wins over `dispatch`; `true` needs dispatch.<phase> to exist
    hotfix:
      code-review: false  # session for feature/refactor, inline for hotfix
```

## Layout

```
src/core/        pure Node: task format, workflow, store (+lock), registry, packet, contract, dispatch, commit, memory
src/host/pi/     the adapter: index.ts (extension), guards.ts, persona.ts, session-client.ts (spawns `pi --mode rpc`),
                 child-spec.ts (child tools + system prompt), submit-report-extension.ts (the child's report tool)
builtin-skills/  the 15 skills
tests/           vitest: core, guards, extension against a fake ExtensionAPI, session client against a fake child pi,
                 and e2e on the real Pi runtime (createAgentSession + scripted faux model)
```

`src/core` does not import Pi. A different host only needs a new `src/host/<name>/`.

## Verification status

Checked in this repo: `tsc --noEmit` against the real Pi types; the test suite (including e2e runs on the real Pi
runtime with a scripted model, where `odd_dispatch` goes through Pi's tool pipeline and `agent_before_settle` drives it,
and the session-client tests against a scripted child `pi` process speaking RPC); the real `pi` binary loads the extension
(`--odd` shows in `pi --help`) and runs `/odd-init` and `/odd-skills check`.

### When a child session shows `failed`

`failed` means the child exited without a valid report (it crashed, it was killed, or it never called `submit_report`),
or its provider gave up. The tool result carries the child's own error text and the stderr tail
(`stopReason "failed: ..."`; expand the `odd_delegate` / `odd_dispatch` result in the TUI to read it), plus `.odd/debug.log`
with `ODD_DEBUG=1`. What pi-odd does about it:

- the child is told to list directories with `ls`/`find`, to pass `timeout` on every `bash` call, and to call `submit_report`
  alone as the last step;
- a **read-only** role (explore, code-review, verify) whose child ends `failed` is retried once; writers never are;
- the child is a separate process group: a timeout or budget kill takes the whole tree (vitest included) with it.

### What a child session actually is

`odd_dispatch` / `odd_delegate` spawn `pi --mode rpc --approve --no-extensions -e <submit-report ext>` with a lean system
prompt (the handoff packet is the only context), an allowlist of tools, and no extensions or skills of its own. It talks
JSONL/RPC on stdin/stdout. It reports exclusively through the `submit_report` tool (always in its tool allowlist), which
writes the report to a file the parent validates with the same schema as before; a human-readable copy of every session is
kept under `.odd/sessions/`. While it runs, the tool streams one progress line per tool call (`[odd] read (#3)`) so you can
see what the child is doing. If the child settles without calling `submit_report`, ODD asks it once, in the same session,
before failing the run.

### Timeouts, tool budgets, memory and models

Each role defaults to `timeout_minutes: 15` (hard default 30 if unset), enforced by killing the child's whole process
group — a hung `npm test` cannot outlive its budget. Opt into more limits per role in `.odd/config.yml`:

```yaml
dispatch:
  code-review:
    timeout_minutes: 45    # wall-clock limit of one run; on timeout the task asks YOU what to do
    max_tool_calls: 60     # read-only roles: after 60 calls the child is steered to finalize; at 120 it is killed
    model: "provider/id"   # default: the orchestrator's current model (then pi's default)
    thinking: low          # off | minimal | low | medium | high | xhigh | max
    memory_mb: 1024        # NODE_OPTIONS=--max-old-space-size for the child's own heap
```

Use `max_tool_calls` with care: it makes a child stop exploring, which hurts on big projects. When a child **times out**
(or exhausts its budget) ODD does not retry blindly or burn the retry counter: the task goes to `needs_input` and asks you
what to do. After you answer, `odd_dispatch` runs again.

### Why a child can be slower than the orchestrator, even on the same model

The orchestrator has a warm session (prompt cache); a child starts cold and re-sends its whole context on **every** turn.
So ODD keeps that context small:

- children start **lean**: their own system prompt, no `AGENTS.md`, no Pi skills catalog (`inherit_context: true`
  on a role brings the project instructions back), no extensions except the report tool;
- the diff in the handoff packet is clipped at `limits.max_diff_chars` (default 40000, ~10k tokens; it used to be 120000) and
  the child reads the changed files itself when it needs more;
- a failed run says what it did before ending, e.g. `timed_out: ... [model x, 20 turns, 26 tool calls, 12.3 min]`,
  so you can tell a slow provider from a child that explores too much (many turns and tool calls).

### The child never calls `submit_report` (or calls it badly)

`submit_report` validates the obvious things (status enum, non-empty summary) and rejects with a tool error the model can
fix — and it unwraps a leading `{"value": ...}` wrapper or a double-encoded JSON string, a known habit of models exposed to
`structured_output`-style tools. Note the failure mode from before v0.2: the role allowlist must include `submit_report`
(now always the case), or the child literally cannot see the tool and will hand you prose instead of a report. If the child
settles without reporting, ODD sends it one "call submit_report now" message in the same session before failing the run.
If it still fails — crash, kill, or a model that rambles — the run ends `failed: child ended without a valid report` with the
exit code, stderr tail and last message in `stopReason`. Read it with `ODD_DEBUG=1` and the child's session under
`.odd/sessions/`. If a model keeps doing this, give that role a more reliable tool-calling model (`model:` in the role config).

### Debug log

Pi's TUI hides stderr, so the log goes to a **file**. Start Pi with the variable and read the file from another terminal:

```yaml
# .odd/config.yml
debug: true                          # persistent, per project (override: ODD_DEBUG=0 to mute for one run)
```

```bash
ODD_DEBUG=1 pi                       # or per-run, without touching .odd/config.yml (env var wins)
tail -f .odd/debug.log               # in a second terminal, from the project folder
ODD_DEBUG=1 ODD_DEBUG_FILE=/tmp/odd.log pi   # or choose the file
```

It records each spawn (full argv), one line per tool call with its arguments (`tool <task>: #3 bash $ npm test -- --run`),
the outcome of each call (`#3 bash => ok in 12.4s`, or `FAIL`), `agent_settled` with turns and tool calls, retries and
timeouts, and the final outcome. The tool also streams the same one-liners live while the child runs (`[odd] #3 bash $ npm
test -- --run`). Nothing is written unless `debug: true` (or `ODD_DEBUG=1`). Add `.odd/debug.log` and `.odd/sessions/` to your `.gitignore`.

Smoke test with a real model, in a scratch git repo:

1. Start `pi`, `/odd-init`.
2. Ask: "create a hotfix task `fix-x` starting at phase `code-review`, then dispatch it". Expect a review report in
   `.odd/tasks/fix-x.md` under *Reviews*, the task advanced (or sent back), and a child session under `.odd/sessions/`.
3. `ODD_DEBUG=1 pi` and repeat; watch `tail -f .odd/debug.log` if the dispatch looks stuck.
4. If the child cannot start, the error says so (`failed: cannot start pi ...`); check `pi` on PATH or set `PI_BIN`.

## Develop

```bash
npm install
npm run typecheck
npm test
```
