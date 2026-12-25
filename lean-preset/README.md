# dsh-local-strata-guard-lean-preset

A companion bundle for the local `qwen4` workflow. It adds one Agent preset,
**本地 Strata 精简** (`local-strata-lean`), without changing the shipped
standard preset.

## What it keeps

- Files: `read`, `read_image`, `write`, `edit`, `apply_patch`
- Search: `glob`, `grep`
- One shell: `pwsh` on Windows (`bash` elsewhere)
- Web: `web_search`, `web_fetch`
- Tasks: `todo_write`
- Automatic context compaction and the compact command

## What it removes

The preset does not mount MCP servers, memory tools, Agent Teams/subagents,
workflow, scheduling, jobs, goals, plan mode, skills, plugin manager tools,
document tools, present, or desktop automation. Its own native root registry
limits the model-visible catalog to the allow-list above, including tools
registered globally on the Host or directly on an Agent.

The profile-level `dsh-local-strata-guard` plugin is independent of this
preset and continues to apply its stall guard to the target model.

## Install and use

Install this directory (`E:\AIProjects\dsh-local-strata-guard\lean-preset`)
through DSH's plugin manager as a local bundle. It adds the **本地 Strata 精简**
preset to the preset picker; open a new session, select that preset, and choose
`local / qwen4-35b-a3b-gsq-rco-iq2_s` as usual.

Existing sessions keep the preset they started with. To return to all tools,
start a new session with **标准模式**.
