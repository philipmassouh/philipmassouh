/**
 * Cloud infrastructure for philipmassouh.com, managed with Alchemy.
 *
 *   cd infra && bun install
 *   bunx alchemy profile edit --add Cloudflare   # one time: sign in to Cloudflare
 *   bunx alchemy deploy
 *   bun run env                                  # write R2 keys to ../.env.local
 *
 * Today this is one R2 bucket, "philipmassouh", for site content. Each site
 * gets a prefix in it (SnakeNews lives under snakenews/), plus a token that
 * can read and write the bucket's objects over R2's S3 API.
 */
import * as Alchemy from "alchemy";
import { localState } from "alchemy/State";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

const BUCKET = "philipmassouh";

export default Alchemy.Stack(
  "philipmassouh",
  // State lives in infra/.alchemy/ (gitignored); it holds the token value.
  { providers: Cloudflare.providers(), state: localState() },
  Effect.gen(function* () {
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const bucket = yield* Cloudflare.R2.Bucket("SiteContent", {
      name: BUCKET,
      locationHint: "wnam", // Western North America
      // Caddy proxies the r2.dev URL under /snakenews/content/ (deploy/Caddyfile).
      publicAccess: true,
    });

    // R2 derives S3 credentials from an API token: the access key id is the
    // token id and the secret is the SHA-256 of the token value (bun run env).
    const token = yield* Cloudflare.ApiToken.AccountApiToken("SiteContentToken", {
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

    return {
      accountId,
      bucket: bucket.bucketName,
      publicDomain: bucket.publicDomain,
      r2AccessKeyId: token.tokenId,
    };
  }),
);
