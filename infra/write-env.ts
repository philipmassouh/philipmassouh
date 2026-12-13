/**
 * Write the deployed R2 credentials into ../.env.local without printing them.
 *
 *   bun run env
 *
 * R2's S3 API takes an API token as credentials: the access key id is the
 * token id and the secret access key is the SHA-256 (hex) of the token value.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Glob } from "bun";

const stateDir = new URL("./.alchemy/state/", import.meta.url).pathname;
const tokenFile = [...new Glob("philipmassouh/*/SiteContentToken.json").scanSync(stateDir)][0];
if (!tokenFile) throw new Error("No SiteContentToken in infra/.alchemy/state. Run `bunx alchemy deploy` first.");

const { attr } = JSON.parse(readFileSync(stateDir + tokenFile, "utf8"));
const value: string = attr.value?.__redacted__ ?? attr.value;

const vars: Record<string, string> = {
  R2_ACCOUNT_ID: attr.accountId,
  R2_ACCESS_KEY_ID: attr.tokenId,
  R2_SECRET_ACCESS_KEY: createHash("sha256").update(value).digest("hex"),
};

const envPath = new URL("../.env.local", import.meta.url).pathname;
const kept = existsSync(envPath)
  ? readFileSync(envPath, "utf8").split("\n").filter((line) => line && !(line.split("=")[0] in vars))
  : [];
writeFileSync(envPath, [...kept, ...Object.entries(vars).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n", {
  mode: 0o600,
});
console.log(`wrote ${Object.keys(vars).join(", ")} to .env.local`);
