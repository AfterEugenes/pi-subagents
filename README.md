# pi-subagents

Subagent delegation extension for [Pi](https://github.com/earendil-works/pi) with:
- **`spawn_subagent` tool**: Single, parallel, and chained subagent execution in isolated `pi` subprocesses.
- **Sticky above-editor bar**: Shows started subagents right above the text input box so they stay visible while scrolling, with status icon, agent name, elapsed time, and task summary.
- **Interactive inspector**: Click any subagent row in the sticky bar (or press `Ctrl+Shift+S` / run `/subagents`) to view its system prompt/context, task instruction, full session log, and final output.
- **Sandbox compatibility**: Honors `PI_SECURITY_EXTENSION_ENTRY` and `PI_SECURITY_EXTRA_TOOLS` when `pi-security-sandbox` is active.

## Install

```bash
pi install git:[github.com/](https://github.com/)<OWNER>/pi-subagents
```

## Agents

Includes built-in `worker`, `scout`, `planner`, and `reviewer` presets, and loads custom Markdown agent definitions from `~/.pi/agent/agents/*.md` (and `.pi/agents/*.md` when `agentScope: "both"`).
# pi-subagents
