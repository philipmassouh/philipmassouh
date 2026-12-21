/**
 * Cloud infrastructure for philipmassouh.com, managed with Alchemy.
 *
 *   cd infra && bun install
 *   bun run profile --add Cloudflare   # one time; on Cloudflare's page, turn on
 *                                      # "Account API Token Provisioning"
 *   gh auth login                      # one time
 *   bun run profile --add GitHub       # one time; pick the gh CLI
 *   bun run deploy
 *   bun run env                        # write R2 keys to ../.env.local
 *
 * - One R2 bucket, "philipmassouh", for site content. Each site gets a prefix
 *   in it (SnakeNews lives under snakenews/), plus a token that can read and
 *   write the bucket's objects over R2's S3 API.
 * - The GitHub Actions secrets SnakeNews Daily needs. The R2 ones come from
 *   the token above, the rest from ../.env.local.
 */
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { R2_TOKEN, r2SecretAccessKey, STACK, state } from "./shared.ts";

const BUCKET = "philipmassouh";
const REPO = { owner: "philipmassouh", repository: "philipmassouh" };

export default Alchemy.Stack(
  STACK,
  { providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()), state: state() },
  Effect.gen(function* () {
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const bucket = yield* Cloudflare.R2.Bucket("SiteContent", {
      name: BUCKET,
      locationHint: "wnam", // Western North America
      // Caddy proxies the r2.dev URL under /snakenews/content/ (deploy/Caddyfile).
      publicAccess: true,
    });

    const token = yield* Cloudflare.ApiToken.AccountApiToken(R2_TOKEN, {
      name: "philipmassouh-site-content",
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            "Workers R2 Storage Bucket Item Read",
            "Workers R2 Storage Bucket Item Write",
          ],
          // Bucket-scoped, so the token can't touch any other bucket.
          resources: { [`com.cloudflare.edge.r2.bucket.${accountId}_default_${BUCKET}`]: "*" },
        },
      ],
    });

    const secrets = {
      R2_ACCOUNT_ID: Redacted.make(accountId),
      R2_ACCESS_KEY_ID: token.tokenId.pipe(Output.map((id) => Redacted.make(id))),
      R2_SECRET_ACCESS_KEY: token.value.pipe(Output.map(r2SecretAccessKey)),
      EXA_API_KEY: yield* Config.Redacted("EXA_API_KEY"),
      DEEPSEEK_API_KEY: yield* Config.Redacted("DEEPSEEK_API_KEY"),
      ELEVENLABS_API_KEY: yield* Config.Redacted("ELEVENLABS_API_KEY"),
    };
    for (const [name, value] of Object.entries(secrets)) {
      yield* GitHub.Secret(name, { ...REPO, name, value });
    }

    return {
      accountId,
      bucket: bucket.bucketName,
      publicDomain: bucket.publicDomain,
      r2AccessKeyId: token.tokenId,
    };
  }),
);
