import { WowgetError } from "../errors.ts";
import type { FetchFn } from "../http.ts";
import type { Resolved } from "../sources/types.ts";
import { readZip } from "./addons.ts";

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/** Workers implement MD5 in Web Crypto; Node does not, so there it comes from node:crypto. */
export async function md5Hex(bytes: Uint8Array): Promise<string> {
  try {
    return hex(await crypto.subtle.digest("MD5", bytes));
  } catch (err) {
    const nodeCrypto = globalThis.process?.getBuiltinModule?.("node:crypto");
    if (!nodeCrypto) throw err;
    return nodeCrypto.createHash("md5").update(bytes).digest("hex");
  }
}

/**
 * The error for a download that is an HTML page rather than a zip, or undefined when it is not
 * one. WoWInterface lists a new upload before moderators approve it and serves a page saying so
 * until then.
 */
function webPageError(resolved: Resolved, bytes: Uint8Array): WowgetError | undefined {
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart().toLowerCase();
  if (!head.startsWith("<!doctype html") && !head.startsWith("<html") && !head.includes("<html")) return undefined;
  if (resolved.source.startsWith("wowi:")) {
    return new WowgetError(
      "network",
      `WoWInterface served a web page instead of ${resolved.filename}; the new version is probably still awaiting approval there. Try again later.`,
    );
  }
  return new WowgetError(
    "network",
    `${resolved.downloadUrl} returned a web page instead of the zip ${resolved.filename}.`,
  );
}

function downloadError(url: string, err: unknown): WowgetError {
  return new WowgetError("network", `Download of ${url} failed: ${err instanceof Error ? err.message : String(err)}`, {
    cause: err,
  });
}

async function download(url: string, fetchFn: FetchFn): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchFn(url, { redirect: "follow" });
  } catch (err) {
    throw downloadError(url, err);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new WowgetError("network", `Download of ${url} failed: HTTP ${response.status}.`);
  }
  const lengthHeader = Number(response.headers.get("content-length"));
  const total = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : undefined;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (err) {
    throw downloadError(url, err);
  }
  // With a content encoding the declared length is that of the encoded body.
  if (total !== undefined && !response.headers.has("content-encoding") && bytes.length < total) {
    throw new WowgetError("network", `Download of ${url} ended after ${bytes.length} of ${total} bytes.`);
  }
  return bytes;
}

/**
 * Downloads the release zip and checks it: it must be a readable zip ("zip" error, or "network"
 * when the source served a web page instead) and match the SHA-256 and MD5 the source lists
 * ("network" error).
 */
export async function downloadZip(resolved: Resolved, fetchFn: FetchFn = globalThis.fetch): Promise<Uint8Array> {
  const bytes = await download(resolved.downloadUrl, fetchFn);
  // Checked before the checksums, so a web page served in place of the zip is not reported as corruption.
  try {
    readZip(bytes);
  } catch (err) {
    throw webPageError(resolved, bytes) ?? err;
  }
  const expected = resolved.sha256?.toLowerCase();
  if (expected) {
    const hash = await sha256Hex(bytes);
    if (hash !== expected) {
      throw new WowgetError(
        "network",
        `Checksum mismatch for ${resolved.filename}: expected ${expected}, got ${hash}.`,
      );
    }
  }
  const expectedMd5 = resolved.md5?.toLowerCase();
  if (expectedMd5 && (await md5Hex(bytes)) !== expectedMd5) {
    throw new WowgetError(
      "network",
      `Checksum mismatch for ${resolved.filename}: the source lists MD5 ${expectedMd5}.`,
    );
  }
  return bytes;
}
