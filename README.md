# dsh-local-strata-guard

Host-only DeepSeek Harness guard for a configured local Strata model.

The v1 guard is deliberately small and deterministic:

- injects a stable stop-loss / factual-checklist section only for the target provider and model;
- caps the number of model steps with top-level tool calls in one turn;
- enters convergence mode after the configured number of deterministic same-tool, same-error failures;
- after convergence, denies further top-level tool calls for that turn so the model must answer from what it already observed.

It does not implement an HTTP transport, alter thinking levels or `maxTokens`, summarize history, or replace DSH's compaction, spill, repeat-tool reminder, or retry plugins.

## Configuration

The bundle inserts one row, `local-strata-guard`, with these defaults:

| Key | Default | Meaning |
| --- | --- | --- |
| `target_provider` | `local` | Provider route to guard. |
| `target_model` | `qwen4-35b-a3b-gsq-rco-iq2_s` | Exact model id to guard. |
| `max_tool_steps` | `6` | Number of distinct steps with top-level tool calls allowed per turn (integer >= 1). |
| `same_error_limit` | `2` | Consecutive identical normalized failures that trigger convergence (integer >= 2). |

Missing keys use the defaults. Present invalid values or unknown keys fail loud when the plugin activates. Override the row in the profile patch:

```yaml
- id: local-strata-guard
  name: dsh-local-strata-guard
  config:
    target_provider: local
    target_model: qwen4-35b-a3b-gsq-rco-iq2_s
    max_tool_steps: 6
    same_error_limit: 2
```

## Behavior

### Prompt section

The plugin registers one early, non-interpolated prompt section named `local-strata-guard:stop-loss`. Its text is fixed for the target route and empty for every other route, so non-target sessions keep their existing system prompt unchanged. A new or switched route is reflected in the normal DSH prompt-update path; history and existing system heads are never rewritten by this plugin.

### Step budget

- Counts only top-level tool calls (`exec.parent === undefined`) for the configured provider/model.
- Multiple parallel calls in one model step increase `toolSteps` only once.
- Bookkeeping calls (`todo_write`, `team_task_update`, `update_goal`) are transparent: they neither consume a step nor reset the error chain.
- Successful calls to `wait_agent`, `job_output`, and `ask_user_question` observe new state: they reset the error chain and consume no step. Failed calls to these tools feed the error chain but still consume no step.
- With the default `max_tool_steps: 6`, steps 1–6 are allowed; after the 6th top-level tool result returns, a convergence notice is attached and subsequent top-level tool calls are denied for that turn.

### Same-error circuit

Failures are identified by a deterministic signature: tool name + normalized error code + one cleaned key error line. Volatile paths, line numbers, timestamps, and hex addresses are normalized. After `same_error_limit` consecutive matching failures, the post-execute result carries a convergence notice and the turn enters convergence mode. A success, a different error signature, or a real user message resets the chain.

Once converged, `tools/pre-execute` denies further top-level tool calls for the target model until the turn ends or a real user message resets the state. Nested calls inside `run_code` are neither counted nor denied by this guard. A denied call that re-enters `tools/post-execute` is ignored, so it cannot advance the counters or emit another notice.

Convergence is a hard stop on tool execution, not a guarantee that the model will write a good final answer. The injected notice asks it to report: completed work and verified facts, blockers and excluded attempts, and the smallest useful next action.

### Telemetry

Each convergence event emits one Host log line with a `local-strata-guard:` prefix and compact JSON: session id, reason, turn/step, tool-step count, error count, limits, and elapsed milliseconds since the turn or reset began. Tool arguments and outputs are never logged. Use `dsh-context` or the DSH session log for deeper context inspection.

Runtime state is an in-memory `WeakMap` keyed by the live Agent. No timers, custom session events, or external storage are used. Disabling/unloading removes the prompt section and all hook listeners; already recorded reminders/denials remain part of session history. Reloading the plugin starts counters fresh, just like the built-in repeat reminder.

## Compatibility

The package targets DSH `^0.3.0-rc.4` (`engines.dsh`) and was developed against the installed Desktop profile's Host APIs. It has no runtime dependencies.

## Development

Requires Node.js 22 or newer.

```sh
pnpm install
pnpm test
pnpm build
```

`pnpm test` compiles TypeScript and runs the deterministic `node:test` suites for the pure state machine and the Cordis hook adapter. The built Host entry is `lib/src/index.js`.

To install this checkout as a local bundle, use DSH's Plugins page / plugin manager with the absolute path to this directory after building. The bundle patch is [cordis.patch.yml](cordis.patch.yml).
