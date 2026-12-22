import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export default function (_pi: unknown) {
  process.env.AWS_BEARER_TOKEN_BEDROCK = readFileSync(join(homedir(), "work/token"), "utf8").trim();
  process.env.AWS_REGION = "eu-north-1";
}
