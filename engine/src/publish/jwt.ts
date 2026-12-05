import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { PublishError } from "./errors.ts";

const MIN_RSA_BITS = 2048;
// GitHub rejects a JWT that lives longer than 10 minutes or starts in its future.
const BACKDATE_SEC = 60;
const LIFETIME_SEC = 9 * 60;

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** Parse a PEM private key; only RSA of at least 2048 bits can sign for a GitHub App. */
export function loadAppKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // The parser's message can quote key material.
    throw new PublishError("TOKEN_CONFIG", "the app private key is not a readable PEM private key");
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_RSA_BITS) {
    throw new PublishError("TOKEN_CONFIG", `the app private key must be RSA of at least ${MIN_RSA_BITS} bits`);
  }
  return key;
}

/** RS256 JWT for `iss` = app id, valid from 60 s ago (clock drift) to 9 minutes ahead. */
export function signAppJwt(appId: string, key: KeyObject, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000) - BACKDATE_SEC;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat, exp: iat + BACKDATE_SEC + LIFETIME_SEC, iss: appId }));
  const data = `${head}.${body}`;
  return `${data}.${b64url(sign("sha256", Buffer.from(data), key))}`;
}
