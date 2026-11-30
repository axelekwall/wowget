import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";

export const SESSION_COOKIE = "wowget_admin";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const encoder = new TextEncoder();

async function digest(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(text));
}

/** Compares two secrets in constant time; hashing first makes the lengths equal. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function mac(key: string, message: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sets a session cookie signed with the admin key, so changing the key ends every session. */
export async function startSession(c: Context, adminKey: string, now: number): Promise<void> {
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  setCookie(c, SESSION_COOKIE, `${expires}.${await mac(adminKey, `session:${expires}`)}`, {
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    path: "/admin",
    maxAge: SESSION_SECONDS,
  });
}

export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/admin", secure: true });
}

export async function validSession(c: Context, adminKey: string, now: number): Promise<boolean> {
  const value = getCookie(c, SESSION_COOKIE);
  const match = value?.match(/^(\d+)\.([0-9a-f]{64})$/);
  if (!match) return false;
  const expires = Number(match[1]);
  if (expires * 1000 <= now) return false;
  return sameSecret(match[2]!, await mac(adminKey, `session:${expires}`));
}

/** The token of an `Authorization: Bearer <token>` header. */
export function bearer(header: string | undefined): string | undefined {
  return header?.match(/^Bearer\s+(\S+)$/i)?.[1];
}
