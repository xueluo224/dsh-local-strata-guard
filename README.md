# dsh-local-strata-guard

Host-only DeepSeek Harness guard for one configured local Strata model route. The default target is provider `local`, model `qwen4-35b-a3b-gsq-rco-iq2_s`.

The v1 guard is deliberately small and deterministic:

- injects a stable stop-loss / factual-checklist section only for the target provider and model;
- caps the number of model steps with top-level tool calls in one turn;
- pauses further top-level tools after deterministic same-tool, same-error failures;
- asks the model to answer from what it has already observed: completed work and verified facts, blockers, and the next useful action.

It does not implement an HTTP transport, alter thinking levels or `maxTokens`, summarize history, or replace DSH's compaction, spill, repeat-tool reminder, or retry plugins. **Runtime model prompts, notices, deny messages, and the default notice summary are Chinese-only in v1.** The package metadata and this README are bilingual or English; see the Chinese locale for a Chinese description.

## Quick start

Requires Node.js 22 or newer and DSH `0.3.0-rc.4` (declared as `engines.dsh: ^0.3.0-rc.4`).

```sh
pnpm install
pnpm build
```

1. In DSH open **Plugins > Add plugin** and choose this local directory after it is built. (For a profile that already links this checkout, the row is `local-strata-guard`.)
2. Enable the **Local Strata guard** plugin row if it is not already enabled.
3. Use provider `local` and model `qwen4-35b-a3b-gsq-rco-iq2_s` (or another route you explicitly configure). Other sessions are not touched.
4. To update a linked checkout, run `pnpm build`, then disable and re-enable the plugin row in **Plugins** so DSH recomposes the linked directory. To remove it, disable or remove the bundle from **Plugins**.

## Configuration

The bundle inserts one row, `local-strata-guard`, with these defaults. v1 exposes them through the row config in the profile patch; it does not ship a separate settings form.

| Key | Default | Meaning |
| --- | --- | --- |
| `target_provider` | `local` | Provider route to guard. Matching is exact and case-sensitive. |
| `target_model` | `qwen4-35b-a3b-gsq-rco-iq2_s` | Exact model id to guard. |
| `max_tool_steps` | `6` | Distinct steps containing top-level tool calls allowed per turn (integer >= 1). |
| `same_error_limit` | `2` | Consecutive identical normalized failures that pause tools (integer >= 2). |

Missing keys use the defaults above. Present invalid values or unknown keys fail loud when the plugin activates. Override the row in the active profile's `cordis.patch.yml`:

```yaml
- id: local-strata-guard
  name: dsh-local-strata-guard
  config:
    target_provider: local
    target_model: qwen4-35b-a3b-gsq-rco-iq2_s
    max_tool_steps: 6
    same_error_limit: 2
```

A matching patch replaces the row's whole `config`, not a deep merge. Include all four keys as above; omitted keys fall back to this plugin's defaults.

## Behavior

### Prompt section

The plugin registers one early, non-interpolated prompt section named `local-strata-guard:stop-loss`. Its text is fixed for the target route and empty for every other route, so non-target sessions receive no extra prompt. The plugin never rewrites history or an existing system head. A route switch is expected to flow through DSH's normal prompt-update path; this repository does not rewrite system messages itself.

### Step budget

- Counts only top-level tool calls (`exec.parent === undefined`) for the configured provider/model.
- Multiple parallel calls in one model step increase `toolSteps` only once.
- Calls consisting only of bookkeeping tools (`todo_write`, `team_task_update`, `update_goal`) are transparent: they neither consume a step nor reset the error chain.
- Successful calls to `wait_agent`, `job_output`, and `ask_user_question` observe new state: they reset the error chain and consume no step. Failed calls to these tools feed the error chain but still consume no step.
- With the default `max_tool_steps: 6`, the first six counted steps are allowed. When the first `tools/post-execute` result in the sixth counted step advances the budget to the limit, a pause notice is attached and subsequent top-level tool calls are denied for that turn. Parallel calls already dispatched in that same step may still finish; they are not retroactively denied and do not count as another step.

### Same-error breaker

Failures are identified by a deterministic signature: tool name + normalized error code + one cleaned key error line. Volatile paths, line numbers, timestamps, and hex addresses are normalized. After `same_error_limit` consecutive matching failures, the post-execute result carries a pause notice and the turn enters the paused state. A success, a different error signature, or a real user message resets the chain.

Once paused, `tools/pre-execute` denies further top-level tool calls for the target model until the turn ends or a real user message resets the state. Nested calls inside `run_code` are neither counted nor denied by this guard. A denied call that re-enters `tools/post-execute` is ignored, so it cannot advance the counters or emit another notice.

Pausing is a hard stop on top-level tool execution, not a guarantee that the model will write a good final answer. The injected notice asks it to report completed work and verified facts, blockers and excluded attempts, and the smallest useful next action. The deny message also says that sending a new message starts fresh work and that `max_tool_steps` / `same_error_limit` are configurable.

### Telemetry and lifecycle

Each pause event emits one Host log line with a `local-strata-guard:` prefix and compact JSON: session id, reason, turn/step, tool-step count, error count, limits, and elapsed milliseconds since the turn or reset began. Tool arguments and outputs are never logged. Use `dsh-context` or the DSH session log for deeper context inspection.

Runtime state is an in-memory `WeakMap` keyed by the live Agent. No timers, custom session events, or external storage are used. Disabling/unloading removes the prompt section and all hook listeners; already recorded notices/denials, if any, stay in session history. Reloading the plugin starts counters fresh, just like the built-in repeat reminder. State on `agent/pre-step` route switches is plain DSH flow; the unit tests use a fake context rather than a live target-model session.

## Compatibility and verification

The package targets DSH `^0.3.0-rc.4` (`engines.dsh`) and has no runtime dependencies. It was built against Node 24 and the installed DSH Desktop profile.

Verified in this development pass:

- `pnpm verify` passes: TypeScript typecheck/build plus 21 deterministic `node:test` cases for the pure state machine and the Cordis Host hook adapter.
- The bundle installed into the running profile with `application: applied`, and the `include:local-strata-guard` row reported `active`; disabling and re-enabling the row also reported `applied`.
- Package manifest, locale JSON, and SVG XML parse correctly.
- A live `local / qwen4-35b-a3b-gsq-rco-iq2_s` session reached the 6-step limit at `6/6`; a `todo_write` call merged into the same step was not counted separately, and a call after convergence was denied with the configured message.
- A live same-error run made two `read` calls against different missing paths. Both returned `isError: true` with `error.code: "FS_NOT_FOUND"`; the guard injected the notice summarized `工具调用已暂停 · 同一错误 2/2` immediately after the second failure, and the model stopped tool use and completed its report. The model did not issue a third read in that run, so the same-error deny was not separately exercised; the deny path itself was covered by the 6-step run.

Not verified here: rendered Plugin Manager metadata/icon in light and dark themes, and live route-switch behavior. Those checks remain for a manual session with the target model.

## Optional lean Agent preset for local qwen4

The companion bundle in [`lean-preset/`](lean-preset/) adds an Agent preset named **本地 Strata 精简** (`local-strata-lean`) without changing DSH's standard preset. It is intended for local `qwen4` sessions where the full tool catalog is too expensive at a 128K context window.

It mounts its own `@deepseek-ai/dsh-tool-registry-native` allow-list, so the model sees only:

- files: `read`, `read_image`, `write`, `edit`, `apply_patch`
- search: `glob`, `grep`
- one shell: `pwsh` on Windows (`bash` elsewhere)
- web: `web_search`, `web_fetch`
- tasks: `todo_write`

It keeps automatic compaction and the compact command, but omits MCP servers, memory tools, Agent Teams/subagents, workflow, scheduling, jobs, goals, plan mode, skills, plugin manager, document tools, present, and desktop automation tools. The profile-level stall guard stays independent and active.

To use it, install [`lean-preset/`](lean-preset/) as a local bundle, open a new session, select **本地 Strata 精简**, and choose `local / qwen4-35b-a3b-gsq-rco-iq2_s`. Existing sessions keep their old preset.

Measured in the current Desktop profile with a short no-tool test turn: the model-visible catalog was 11 tools with about **2.6K tokens** of tool definitions (down from 30.6K under standard mode); total context was about 9.3K (system prompt ~6.7K, dialogue ~0.5K).

## Development

```sh
pnpm install
pnpm verify
pnpm build
```

`pnpm test` compiles TypeScript into `lib/` and runs the deterministic `node:test` suites from `lib/test/*.test.js`. The built Host entry is `lib/src/index.js`. The bundle patch is [cordis.patch.yml](cordis.patch.yml).
