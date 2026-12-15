import type { Env } from "../env";

// TCS-126: the signed token of the unsubscribe link in an alert mail.
// Token = "v1." + hex HMAC-SHA256(key, "unsubscribe:v1:<watchlist_id>"). The
// HMAC key comes from HKDF-SHA256 over the raw bytes of the Worker secret
// WEBHOOK_KEK (info "tocsin unsubscribe v1"), so there is no new secret. The
// token has no expiry. A check uses crypto.subtle.verify (constant time).

const VERSION = "v1";
// The size of WEBHOOK_KEK (src/lib/secret-box.ts): a property of the secret, not a knob.
const KEK_BYTES = 32;
const enc = new TextEncoder();

function message(watchlistId: string): Uint8Array {
  return enc.encode(`unsubscribe:${VERSION}:${watchlistId}`);
}

// Throws when the value is not base64 of exactly 32 bytes.
export async function importUnsubscribeKey(kekB64: string): Promise<CryptoKey> {
  let raw: Uint8Array;
  try {
    const bin = atob(kekB64.trim());
    raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  } catch {
    throw new Error("WEBHOOK_KEK is not base64");
  }
  if (raw.length !== KEK_BYTES) throw new Error(`WEBHOOK_KEK must be ${KEK_BYTES} bytes, got ${raw.length}`);
  const ikm = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(`tocsin unsubscribe ${VERSION}`) },
    ikm,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

// The unsubscribe key of this Worker, or null when WEBHOOK_KEK is unset or
// unusable. The reason is logged, never the value.
export async function loadUnsubscribeKey(env: Pick<Env, "WEBHOOK_KEK">, lane: string): Promise<CryptoKey | null> {
  if (!env.WEBHOOK_KEK) {
    console.error(JSON.stringify({ lane, err: "kek_missing: WEBHOOK_KEK is not set, no unsubscribe token can be made" }));
    return null;
  }
  try {
    return await importUnsubscribeKey(env.WEBHOOK_KEK);
  } catch (err) {
    console.error(JSON.stringify({ lane, err: `kek_invalid: ${err instanceof Error ? err.message : String(err)}` }));
    return null;
  }
}

export async function unsubscribeToken(key: CryptoKey, watchlistId: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message(watchlistId)));
  return `${VERSION}.${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// True only for the token of this list id. A malformed token is false.
export async function verifyUnsubscribeToken(key: CryptoKey, watchlistId: string, token: string): Promise<boolean> {
  const m = /^v1\.([0-9a-f]{64})$/.exec(token);
  if (!m) return false;
  const mac = new Uint8Array(32);
  for (let i = 0; i < 32; i++) mac[i] = Number.parseInt(m[1].slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify("HMAC", key, mac, message(watchlistId));
}
