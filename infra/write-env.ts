/**
 * Write the deployed R2 credentials into ../.env.local without printing them.
 *
 *   bun run env
 */
import { State } from "alchemy/State";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { R2_TOKEN, r2SecretAccessKey, STACK, state } from "./shared.ts";

type TokenAttributes = { accountId: string; tokenId: string; value: Redacted.Redacted<string> };

const program = Effect.gen(function* () {
  const store = yield* yield* State;
  for (const stage of yield* store.listStages(STACK)) {
    const record = yield* store.get({ stack: STACK, stage, fqn: R2_TOKEN });
    const attr = record && "attr" in record ? (record.attr as Partial<TokenAttributes>) : undefined;
    if (attr?.value && attr.accountId && attr.tokenId) {
      return {
        R2_ACCOUNT_ID: attr.accountId,
        R2_ACCESS_KEY_ID: attr.tokenId,
        R2_SECRET_ACCESS_KEY: Redacted.value(r2SecretAccessKey(attr.value)),
      };
    }
  }
  return yield* Effect.die(new Error("No R2 token in infra/.alchemy/. Run `bun run deploy` first."));
});

const vars: Record<string, string> = await Effect.runPromise(
  program.pipe(Effect.provide(state().pipe(Layer.provide(BunServices.layer)))),
);

const envPath = new URL("../.env.local", import.meta.url).pathname;
const kept = existsSync(envPath)
  ? readFileSync(envPath, "utf8").split("\n").filter((line) => line && !(line.split("=")[0]! in vars))
  : [];
writeFileSync(envPath, [...kept, ...Object.entries(vars).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n", {
  mode: 0o600,
});
console.log(`wrote ${Object.keys(vars).join(", ")} to .env.local`);
