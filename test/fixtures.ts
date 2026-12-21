// Synthetic test-only credentials and identities. None of these are real.

export const PEER_A_TOKEN = "test-peer-a-token-" + "a".repeat(32);
export const PEER_B_TOKEN = "test-peer-b-token-" + "b".repeat(32);
export const PEER_A_TOKEN_NEXT = "test-peer-a-next-token-" + "c".repeat(32);
export const HOOK_A = "https://hooks.example.test/peer-a";
export const HOOK_B = "https://hooks.example.test/peer-b";
export const HOOK_SECRET_B = "webhook-signing-secret-b-000000";
export const HOOK_SECRET_A = "webhook-signing-secret-a-000000";

export const TEAM_DOMAIN = "testteam.cloudflareaccess.com";
export const ACCESS_AUD = "test-aud-" + "0".repeat(16);
export const ALLOWED_EMAIL = "allowed@example.com";
export const OTHER_ALLOWED_EMAIL = "partner@example.com";
export const KID = "test-key-1";

function b64url(bytes: Uint8Array | string): string {
  const bin = typeof bytes === "string" ? bytes : String.fromCharCode(...bytes);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let keyPairPromise: Promise<CryptoKeyPair> | null = null;
export function accessKeyPair(): Promise<CryptoKeyPair> {
  if (!keyPairPromise) {
    keyPairPromise = crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    ) as Promise<CryptoKeyPair>;
  }
  return keyPairPromise;
}

export async function accessJwks(): Promise<{ keys: JsonWebKey[] }> {
  const kp = await accessKeyPair();
  const jwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey & Record<string, unknown>;
  return { keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" } as JsonWebKey] };
}

export async function mintAccessJwt(
  claims: Record<string, unknown> = {},
  opts: { alg?: string; kid?: string; tamper?: boolean } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: opts.alg ?? "RS256", kid: opts.kid ?? KID, typ: "JWT" };
  const payload = {
    aud: [ACCESS_AUD],
    iss: "https://" + TEAM_DOMAIN,
    exp: now + 600,
    iat: now,
    email: ALLOWED_EMAIL,
    ...claims,
  };
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const kp = await accessKeyPair();
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(h + "." + p)));
  if (opts.tamper) sig[0] = (sig[0] ?? 0) ^ 0xff;
  return h + "." + p + "." + b64url(sig);
}
