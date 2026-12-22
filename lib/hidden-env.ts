/**
 * Env vars hidden from the agent (used by env-guard.ts and wait.ts).
 * Lives in a subfolder without index.ts, so Pi does not load it as an extension.
 */
export const HIDDEN_ENV = ["GITLAB_TOKEN", "GITLAB_USER_TOKEN", "VAULT_TOKEN"];
