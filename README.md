# Peer Extension

Delegate tasks to an isolated subagent with custom role instructions.

## What it does

Registers a `peer` tool that spawns a separate `pi` subprocess with:

- Same `cwd` (inherits AGENTS.md, skills, themes, context files)
- Custom instructions appended to system prompt via `--append-system-prompt`
- Optional model override (defaults to current model and provider)

## Usage

The LLM can call the tool:

```json
{
	"task": "Review this function for bugs",
	"instructions": "You are a senior security engineer. Focus on injection vulnerabilities.",
	"model": "opencode-go/kimi-k2.7-code"
}
```

## Parameters

| Parameter      | Required | Description                                                                     |
| -------------- | -------- | ------------------------------------------------------------------------------- |
| `task`         | Yes      | Specific task to delegate                                                       |
| `instructions` | Yes      | Role/constraints appended to system prompt                                      |
| `model`        | No       | Override model with provider/id syntax (defaults to current model and provider) |

## How it differs from `subagent`

- Takes inline `instructions` instead of predefined agent config files
- Simpler: single blocking delegation only (no parallel/chain modes)
- Inherits parent context automatically via same `cwd`

## Auto-discovered

Place in `~/.pi/agent/extensions/peer/` for global availability.
