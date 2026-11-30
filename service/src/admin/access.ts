import { verifyWithJwks } from "hono/jwt";
import { decodeHeader } from "hono/utils/jwt/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";
import type { FetchFn } from "../http.ts";

/** Who an Access token belongs to: a signed-in user, or a service token by its client ID. */
export type AccessIdentity = { kind: "user"; email: string } | { kind: "service"; clientId: string };

export interface AccessConfig {
  teamDomain: string;
  aud: string;
}

const KEYS_TTL_MS = 10 * 60 * 1000;
const keyCache = new Map<string, { keys: HonoJsonWebKey[]; fetchedAt: number }>();

async function signingKeys(teamDomain: string, fetch: FetchFn, now: number, refresh: boolean) {
  const cached = keyCache.get(teamDomain);
  if (cached && !refresh && now - cached.fetchedAt < KEYS_TTL_MS) return cached.keys;
  const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs answered ${res.status}`);
  const { keys } = (await res.json()) as { keys?: HonoJsonWebKey[] };
  if (!Array.isArray(keys)) throw new Error("Access certs have no keys");
  keyCache.set(teamDomain, { keys, fetchedAt: now });
  return keys;
}

/** Normalises the configured team domain to an origin without a trailing slash. */
export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string }): AccessConfig | undefined {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return undefined;
  return { teamDomain: env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, ""), aud: env.ACCESS_AUD };
}

/**
 * Verifies a `Cf-Access-Jwt-Assertion` token against the team's signing keys, issuer, audience and
 * expiry. Returns undefined for any token that does not verify.
 */
export async function verifyAccessToken(
  token: string,
  config: AccessConfig,
  fetch: FetchFn,
  now = Date.now(),
): Promise<AccessIdentity | undefined> {
  const verify = async (refresh: boolean) =>
    verifyWithJwks(token, {
      keys: await signingKeys(config.teamDomain, fetch, now, refresh),
      allowedAlgorithms: ["RS256"],
      verification: { iss: config.teamDomain, aud: config.aud },
    });
  let payload: Awaited<ReturnType<typeof verifyWithJwks>>;
  try {
    const { kid } = decodeHeader(token);
    const cached = keyCache.get(config.teamDomain)?.keys ?? [];
    // Access rotates its keys; only a token signed by a key not cached yet needs a fresh set.
    payload = await verify(kid !== undefined && cached.length > 0 && !cached.some((k) => k.kid === kid));
  } catch {
    return undefined;
  }
  if (typeof payload.exp !== "number") return undefined;
  if (typeof payload.email === "string" && payload.email !== "") return { kind: "user", email: payload.email };
  if (typeof payload.common_name === "string" && payload.common_name !== "") {
    return { kind: "service", clientId: payload.common_name };
  }
  return undefined;
}
