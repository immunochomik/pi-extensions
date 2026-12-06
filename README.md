# Pi extensions

My personal extensions for the Pi coding agent. The TypeScript files are copied from my local `~/.pi/agent/extensions` setup.

## Installation

Requires Pi (`@earendil-works/pi-coding-agent`) installed with the `pi` command available on your `PATH`.

Clone this repository, then copy the extensions into Pi's global extensions directory:

```sh
git clone https://github.com/immunochomik/pi-extensions.git
cd pi-extensions
mkdir -p ~/.pi/agent/extensions
cp subagent.ts wait.ts ~/.pi/agent/extensions/
```

Back up any existing files with the same names before copying. Start a new Pi session to load the extensions.

## Extensions

### `subagent.ts`

Adds a `subagent` tool that runs one to five independent Pi agents in parallel, in the current working directory. Each agent receives a self-contained task and returns its output or an error. Child agents run without session persistence and cannot spawn further subagents through this extension.

Example tool arguments:

```json
{
  "tasks": [
    { "task": "Review the authentication code for bugs", "model": "opus" },
    { "task": "Summarize the test coverage", "model": "sonnet" }
  ]
}
```

The default model is `sonnet`. Model aliases are configured in the `MODELS` constant:

| Alias | Model ID |
| --- | --- |
| `sonnet` | `eu.anthropic.claude-sonnet-5-5` |
| `opus` | `eu.anthropic.claude-opus-5-5` |

Adjust these IDs to match the models available in your Pi setup. Subagents use locally configured extensions and MCP tools. The extension forwards only `PATH`, `HOME`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE` from the parent environment; configure these as needed for your setup. Credential values are not stored in this repository.

### `wait.ts`

Adds background waits that return immediately and notify the agent when a condition is met, a timeout occurs, or a check fails. Active waits are cancelled when the session shuts down.

| Tool | Purpose |
| --- | --- |
| `wait_for` | Wait for a shell command to succeed, a file to exist, or a delay to finish. |
| `wait_list` | List active waits and their check counts. |
| `wait_cancel` | Cancel a wait by ID, or all active waits. |
| `sleep` | Block for up to 60 seconds inside short codemode polling loops. |

Example tool arguments for a background health check:

```json
{
  "command": "curl -sf http://localhost:3000/health",
  "match": "ok",
  "intervalSeconds": 10,
  "timeoutSeconds": 300,
  "then": "Run the integration tests once the server is ready."
}
```

For a file, use `{"file":"build/output.json"}`. For a reminder, use `{"seconds":60,"then":"Check the deployment."}`. File paths are resolved from the current working directory. Command and file checks default to a 10-second interval and a 30-minute timeout; pure delays use `seconds`.

Interactive commands:

| Command | Purpose |
| --- | --- |
| `/waits` | Show active waits. |
| `/wait-cancel <id\|all>` | Cancel one wait or all waits. |
| `/loop <n> <prompt>` | Repeat a prompt for N agent turns. |
| `/loop-stop` | Stop the active loop. |

For example, `/loop 5 check CI and fix failures` runs the prompt five times unless stopped or aborted.
