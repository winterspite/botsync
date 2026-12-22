// Magic Wormhole-style pairing code generation and AES-256-GCM secret encryption.
import { hex } from "./util";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** 256 unambiguous, lowercase English words for wormhole pairing codes (1 byte per word). */
export const WORDLIST: readonly string[] = [
  "acorn", "alder", "amber", "anchor", "apple", "apron", "arbor", "arrow",
  "aspen", "atlas", "badge", "baker", "banjo", "barley", "basin", "basket",
  "beacon", "beaver", "bench", "berry", "birch", "bison", "blanket", "blossom",
  "bobcat", "bonfire", "bottle", "boulder", "branch", "breeze", "bridge", "brook",
  "bucket", "buckle", "buffalo", "butter", "button", "cabin", "cactus", "camel",
  "candle", "canopy", "canyon", "caravan", "carpet", "carrot", "castle", "cedar",
  "cello", "chalk", "cherry", "chisel", "cider", "cinder", "citrus", "clam",
  "clover", "cobalt", "cobble", "coffee", "comet", "compass", "condor", "copper",
  "coral", "cornet", "cotton", "cougar", "cradle", "crane", "crater", "crayon",
  "cricket", "crocus", "crystal", "cupola", "currant", "curtain", "cushion", "cypress",
  "dagger", "daisy", "dancer", "delta", "denim", "desert", "diadem", "dimple",
  "dolphin", "donkey", "dragon", "drawer", "drizzle", "drum", "dugong", "eagle",
  "easel", "ebony", "eclipse", "egret", "elder", "elm", "ember", "emerald",
  "ermine", "falcon", "fennel", "ferret", "fiddle", "fig", "finch", "fjord",
  "flannel", "flint", "flute", "forest", "fossil", "fountain", "fox", "fresco",
  "frost", "funnel", "galaxy", "garden", "garnet", "gazebo", "gecko", "geyser",
  "ginger", "glacier", "glider", "goblet", "gopher", "granite", "gravel", "griddle",
  "griffin", "grotto", "guitar", "hammock", "harbor", "harvest", "hazel", "heather",
  "helmet", "heron", "hickory", "hollow", "honey", "horizon", "hornet", "humble",
  "husky", "icicle", "iguana", "indigo", "inkwell", "island", "ivory", "jacket",
  "jaguar", "jasmine", "jasper", "jester", "jigsaw", "juniper", "kayak", "kennel",
  "kettle", "kestrel", "kimono", "kitten", "koala", "ladder", "lagoon", "lantern",
  "larch", "lark", "laurel", "lavender", "lemon", "lemur", "leopard", "lichen",
  "lilac", "linden", "linnet", "lizard", "llama", "locket", "locust", "lumber",
  "lupine", "lynx", "magnet", "magpie", "mallard", "mango", "mantis", "maple",
  "marble", "marlin", "marmot", "marrow", "meadow", "medley", "melon", "merlin",
  "mesa", "meteor", "millet", "mimosa", "minnow", "mitten", "monarch", "monkey",
  "moose", "mortar", "mosaic", "muffin", "mullet", "muskrat", "mustard", "myrtle",
  "narwhal", "nectar", "needle", "nettle", "newt", "nickel", "nimbus", "noodle",
  "nutmeg", "oatmeal", "oboe", "ocelot", "ochre", "olive", "onyx", "opal",
  "orange", "orchid", "oriole", "osprey", "otter", "oyster", "paddle", "pagoda",
  "palace", "panda", "panther", "papaya", "parcel", "parrot", "parsley", "pastel",
];

/** Normalizes a wormhole code: trims whitespace and lowercases. */
export function normalizeWormholeCode(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Generates a uniform wormhole code: "<10-99>-<w1>-<w2>-<w3>-<w4>"
 * Entropy: log2(90) + 4 * 8 = ~38.49 bits, protected by 15-minute TTL and 5-attempt lockout.
 */
export function generateWormholeCode(): string {
  // Rejection-sample a uniform integer in [0, 89] so 10..99 has zero modulo bias.
  let num = -1;
  const buf = new Uint8Array(8);
  while (num < 0) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 180) {
        num = 10 + (b % 90);
        break;
      }
    }
  }
  const wordBytes = new Uint8Array(4);
  crypto.getRandomValues(wordBytes);
  const w1 = WORDLIST[wordBytes[0]!]!;
  const w2 = WORDLIST[wordBytes[1]!]!;
  const w3 = WORDLIST[wordBytes[2]!]!;
  const w4 = WORDLIST[wordBytes[3]!]!;
  return String(num) + "-" + w1 + "-" + w2 + "-" + w3 + "-" + w4;
}

/** Generates a 256-bit (64-char hex) peer bearer token. */
export function generatePeerToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) return null;
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  try {
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Parses BOTSYNC_MASTER_KEY as 32 raw bytes from either 64-char hex or base64. */
export function parseMasterKey(raw: string | undefined): Uint8Array | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  const decoded = fromBase64(trimmed);
  if (decoded && decoded.byteLength === 32) return decoded;
  return null;
}

async function importAesKey(raw: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
}

/**
 * Encrypts a webhook secret with AES-256-GCM using BOTSYNC_MASTER_KEY.
 * Returns base64 "iv.ciphertext", or null if BOTSYNC_MASTER_KEY is missing/invalid.
 */
export async function encryptSecret(masterKeyRaw: string | undefined, plaintext: string): Promise<string | null> {
  const keyBytes = parseMasterKey(masterKeyRaw);
  if (!keyBytes) return null;
  const key = await importAesKey(keyBytes, "encrypt");
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plaintext)));
  return toBase64(iv) + "." + toBase64(ct);
}

/**
 * Decrypts a base64 "iv.ciphertext" string with AES-256-GCM using BOTSYNC_MASTER_KEY.
 * Returns null if the key is missing/invalid or authentication fails.
 */
export async function decryptSecret(masterKeyRaw: string | undefined, encoded: string): Promise<string | null> {
  const keyBytes = parseMasterKey(masterKeyRaw);
  if (!keyBytes) return null;
  const parts = encoded.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const iv = fromBase64(parts[0]);
  const ct = fromBase64(parts[1]);
  if (!iv || iv.byteLength !== 12 || !ct || ct.byteLength < 16) return null;
  try {
    const key = await importAesKey(keyBytes, "decrypt");
    const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct));
    return decoder.decode(pt);
  } catch {
    return null;
  }
}
