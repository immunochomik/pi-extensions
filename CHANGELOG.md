# Changelog

## Unreleased

- Move the hidden variable list to `lib/hidden-env.ts`, shared by `env-guard.ts` and `wait.ts`.
- Remove `GITLAB_TOKEN`, `GITLAB_USER_TOKEN`, and `VAULT_TOKEN` from the environment of `wait_for` commands.
- Add `env-guard.ts` to hide `GITLAB_TOKEN`, `GITLAB_USER_TOKEN`, and `VAULT_TOKEN` from the agent's shell and block tool calls that mention them.

## 0.3.0 — 2026-12-22

- Add `aws-env.ts` to load a local AWS Bedrock bearer token and set the AWS region.
- Add `mcp-tool-dedup.ts` to keep one copy of each matching direct tool across the configured MCP servers.
- Add `secret-guard.ts` to block tool calls that reference configured licence files and redact JWT-shaped strings from prompts, tool output, and model context.

## 0.2.0 — 2026-12-10

- Sync `subagent.ts` from the local Pi extensions directory.
- Run subagents in the background by default and return a job ID immediately. Completed jobs deliver results in a `subagent-result` follow-up message that starts a new agent turn.
- Add optional `then` instructions to completion messages and retain blocking execution with `background: false`.
- Show running subagent counts in the status bar and track completion progress per job.
- Add `subagent_list` and `subagent_cancel` tools, plus `/subagents` and `/subagent-cancel <id|all>` commands.
- Cancel active background jobs when the session shuts down.
- Introduce a repository `VERSION` file and this changelog.

## 0.1.0 — 2026-12-08

Initial versioned baseline for the extensions previously committed on December 6–8:

- Add parallel subagents, background waits, prompt loops, and installation documentation.
- Track daily model costs across sessions, with repository, parent/subagent, and month-to-date totals.
- Record compaction and branch-summary usage when available, and test cost tracking and concurrent record creation.
- Add `exit-word.ts` to close Pi when typing `exit`.
