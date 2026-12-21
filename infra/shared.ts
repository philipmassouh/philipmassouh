import { localState } from "alchemy/State";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { createHash } from "node:crypto";

export const STACK = "philipmassouh";
export const R2_TOKEN = "SiteContentToken";

/**
 * State lives in infra/.alchemy/ (gitignored). Its secrets are encrypted with
 * ALCHEMY_STATE_PASSPHRASE, which with-passphrase.sh takes from the Keychain.
 */
export const state = () => localState().pipe(Layer.provide(passphraseEncryption()), Layer.orDie);

/**
 * R2's S3 API takes any API token as credentials: the access key id is the
 * token id and the secret access key is the SHA-256 (hex) of the token value.
 */
export const r2SecretAccessKey = (token: Redacted.Redacted<string>) =>
  Redacted.make(createHash("sha256").update(Redacted.value(token)).digest("hex"));
