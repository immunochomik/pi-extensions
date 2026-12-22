# Pi extensions

My personal extensions for the Pi coding agent. The TypeScript files are copied from my local `~/.pi/agent/extensions` setup.

Current version: **0.3.0**. See [CHANGELOG.md](CHANGELOG.md) for release notes and [VERSION](VERSION) for the version number.

## Installation

Requires Pi (`@earendil-works/pi-coding-agent`) installed with the `pi` command available on your `PATH`.

Clone this repository, then copy the general-purpose extensions into Pi's global extensions directory:

```sh
git clone https://github.com/immunochomik/pi-extensions.git
cd pi-extensions
mkdir -p ~/.pi/agent/extensions
cp subagent.ts wait.ts costs.ts exit-word.ts ~/.pi/agent/extensions/
cp -r lib ~/.pi/agent/extensions/
```

Back up any existing files with the same names before copying. Start a new Pi session or run `/reload` to load the extensions.

Copy `aws-env.ts`, `env-guard.ts`, `mcp-tool-dedup.ts`, and `secret-guard.ts` individually if their settings match your setup. Their configuration is described below.

## Extensions

### `aws-env.ts`

Reads the Bedrock bearer token from `~/work/token` into `AWS_BEARER_TOKEN_BEDROCK` and sets `AWS_REGION` to `eu-north-1`. The token file must be readable when Pi loads the extension.

### `env-guard.ts`

Hides `GITLAB_TOKEN`, `GITLAB_USER_TOKEN`, and `VAULT_TOKEN` from the agent so it uses the MCP servers instead of calling APIs with `curl`. Overrides the built-in `bash` tool to remove these variables from its environment, and blocks any tool call that mentions their names. Pi's own environment is unchanged, so MCP servers still receive the tokens. `wait.ts` removes the same variables from `wait_for` commands. Both read the list from `lib/hidden-env.ts`; edit `HIDDEN_ENV` there.

### `mcp-tool-dedup.ts`

Deduplicates selected tools from `gitlab-mr-author`, `gitlab-code-review`, and `gitlab-ci-debug`, in that priority order. Tools are matched by their unprefixed name and serialized parameter schema. Uses Pi's built-in MCP support and requires `"exposure": "direct"` for those servers in `~/.pi/agent/mcp.json`. Dropped copies stay callable from codemode. Edit `GROUPS` to use a different set of server names.

### `secret-guard.ts`

Blocks tool calls whose inputs reference the licence-file patterns configured in `BLOCKED`. Replaces JWT-shaped strings with `<REDACTED_JWT>` in prompts, tool results, and the context sent to the model. Matching operates on plain text and skips image blocks.

### `costs.ts`

Records estimated model costs across Pi sessions and parallel subagents. Each completed assistant response is saved as an individual JSON record under `~/.pi/agent/costs/YYYY-MM-DD/`. Daily totals include input, output, and cache costs reported by Pi. Days follow the recording process's local timezone.

| Command | Purpose |
| --- | --- |
| `/costs` | Show today's total and breakdown by provider/model. |
| `/costs YYYY-MM-DD` | Show a specific day's total and model breakdown. |
| `/costs all` | Show daily totals across all recorded days. |

Reports include repository totals, daily session totals with direct and subagent spend, and month-to-date costs. Subagents are grouped under their parent session. Older records remain readable and appear as untracked.

Records contain timestamps, provider/model names, token usage, estimated costs in USD, session IDs, working directories, and repository paths. Prompts, response text, and credentials are not saved. Files are created with owner-only permissions. Atomic file creation prevents partial records and duplicate writes when several Pi processes run together. Repeated identical response events do not increase totals, and resuming a session does not import its old messages.

Compaction and branch-summary costs are also recorded when Pi supplies usage. Because these events do not identify the model, they appear under `unattributed/compaction` and `unattributed/branch-summary`. Aborted or failed assistant responses are counted when Pi reports usage for them.

Tracking starts when the extension is loaded; existing session history is not imported. Subagents must load this extension too (the global installation above does this for the included `subagent.ts`). Costs are estimates based on Pi's configured prices, not a billing statement. Zero costs can mean free usage or missing model pricing. Calls made outside these response/summary events, such as cache warming or nested calls made privately by another extension, are not included.

Set `PI_COSTS_DIR` to override the storage directory. If using the included subagent extension, add `PI_COSTS_DIR` to its `ALLOWED_ENV` list to forward a custom directory to child processes; the default directory already works across processes.

Run the cost-tracker tests with Node.js 22.19 or newer:

```sh
node --test costs.test.mjs
```

### `subagent.ts`

Adds a `subagent` tool that runs one to five independent Pi agents in parallel, in the current working directory. Each agent receives a self-contained task and returns its output or an error. Child agents run without session persistence and cannot spawn further subagents through this extension.

Jobs run in the background by default: the tool returns a job ID immediately, and a `subagent-result` follow-up message delivers the combined results and starts a new agent turn when every task finishes. Continue independent work or end the turn while waiting; avoid editing files a running subagent may be changing. Set `background: false` to wait for results within the tool call. Use the optional `then` field to include an instruction in the completion message.

The status bar shows the number of running background subagents. Jobs are cancelled when the session shuts down.

| Tool or command | Purpose |
| --- | --- |
| `subagent_list` / `/subagents` | List active jobs, progress, elapsed time, and task summaries. |
| `subagent_cancel` | Cancel a job with `{"id":1}`, or all jobs with `{"all":true}`. |
| `/subagent-cancel <id\|all>` | Cancel one job or all jobs interactively. |

Example tool arguments:

```json
{
  "tasks": [
    { "task": "Review the authentication code for bugs", "model": "opus" },
    { "task": "Summarize the test coverage", "model": "sonnet" }
  ],
  "then": "Review the findings and address any confirmed issues."
}
```

The default model is `sonnet`. Model aliases are configured in the `MODELS` constant:

| Alias | Model ID |
| --- | --- |
| `sonnet` | `eu.anthropic.claude-sonnet-5-5` |
| `opus` | `eu.anthropic.claude-opus-5-5` |
| `haiku` | `eu.anthropic.claude-haiku-5-5` |

Adjust these IDs to match the models available in your Pi setup. Subagents use locally configured extensions and MCP tools. The extension forwards only `PATH`, `HOME`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE` from the parent environment; configure these as needed for your setup. Credential values are not stored in this repository.

### `exit-word.ts`

Typing `exit` closes Pi without sending the word to the model. Matching ignores case and surrounding whitespace. Inputs sent by extensions are left alone.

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
