import { SignJWT, jwtVerify } from "jose";
import type { Corridor } from "./fx";

// Signed, short-lived FX quotes. The browser only ever hands back an opaque
// token, so it can't choose its own exchange rate. The audience keeps quote
// tokens distinct from session tokens, which are signed with the same secret.
const QUOTE_AUDIENCE = "fx-quote";
const QUOTE_TTL_SECONDS = 60; // forms refresh their quote every 20s

function getSecret(): Uint8Array {
  const secret = process.env.NF_SESSION_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    // The dev fallback is public in the repo: signing with it in production
    // would let anyone forge a rate.
    throw new Error("NF_SESSION_SECRET must be set to issue or verify FX quotes");
  }
  return new TextEncoder().encode(secret || "nairaflow-dev-secret-change-me");
}

export async function signQuote(corridor: Corridor, rate: number): Promise<string> {
  return new SignJWT({ corridor, rate })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(QUOTE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${QUOTE_TTL_SECONDS}s`)
    .sign(getSecret());
}

/** Returns the quoted rate, or null if the token is forged, expired, or for another corridor. */
export async function verifyQuote(token: string, corridor: Corridor): Promise<number | null> {
  const secret = getSecret();
  try {
    const { payload } = await jwtVerify(token, secret, {
      audience: QUOTE_AUDIENCE,
      algorithms: ["HS256"],
      requiredClaims: ["exp"],
    });
    if (payload.corridor !== corridor) return null;
    const { rate } = payload;
    return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}
