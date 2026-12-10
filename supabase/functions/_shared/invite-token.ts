const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
function bytes(value: string) {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw new Error("Invalid encrypted invitation.");
  return Uint8Array.from(value.match(/../g)!, part => parseInt(part, 16));
}
async function key(secret: string) {
  if (!secret) throw new Error("Missing invitation encryption key.");
  const material = await crypto.subtle.digest("SHA-256", encoder.encode("esign-invitation-v1:" + secret));
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptInviteToken(token: string, sessionId: string, tokenHash: string, secret: string) {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("Invalid signing token.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(sessionId + ":" + tokenHash) }, await key(secret), encoder.encode(token));
  return hex(iv) + "." + hex(new Uint8Array(encrypted));
}
export async function decryptInviteToken(encrypted: string, sessionId: string, tokenHash: string, secret: string) {
  const parts = encrypted.split(".");
  if (parts.length !== 2 || parts[0].length !== 24) throw new Error("Invalid encrypted invitation.");
  const token = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(parts[0]), additionalData: encoder.encode(sessionId + ":" + tokenHash) }, await key(secret), bytes(parts[1])));
  const actual = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token))));
  if (!/^[0-9a-f]{64}$/.test(token) || actual !== tokenHash) throw new Error("Invitation integrity check failed.");
  return token;
}
export function tokenFromInviteUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) throw new Error("Paste the original signing link from the invitation email.");
  let hash: string;
  try { hash = new URL(value.trim()).hash; } catch { throw new Error("Paste a complete signing URL."); }
  const match = /^#\/sign\/([0-9a-f]{64})$/.exec(hash);
  if (!match) throw new Error("Paste a signing link containing #/sign/ followed by its token.");
  return match[1];
}
