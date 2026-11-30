import { WowgetError } from "../errors.ts";
import type { FetchFn } from "../http.ts";
import type { Resolved } from "../sources/types.ts";
import { formatBytes, readZip, ZIP_LIMITS, type ZipLimits } from "./addons.ts";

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

/**
 * Limits on a download. The archive is held in memory, so its cap stays well under the Worker's
 * 128 MB; a larger archive is a "network" error, which leaves the entry's last verified values.
 */
export interface DownloadLimits extends ZipLimits {
  maxArchiveBytes: number;
  /** The whole request, body included. */
  timeoutMs: number;
}

export const DOWNLOAD_LIMITS: DownloadLimits = {
  ...ZIP_LIMITS,
  maxArchiveBytes: 64 * 1024 * 1024,
  timeoutMs: 120_000,
};

function tooLarge(url: string, max: number): WowgetError {
  return new WowgetError("network", `Download of ${url} is larger than the limit of ${formatBytes(max)}.`);
}

/** Reads the body, throwing as soon as more than `max` bytes arrive, whatever length was declared. */
async function readBody(url: string, response: Response, declared: number | undefined, max: number) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  let buffer = new Uint8Array(Math.min(declared ?? 1024 * 1024, max));
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > max) throw tooLarge(url, max);
      if (length + value.length > buffer.length) {
        const grown = new Uint8Array(Math.min(Math.max(buffer.length * 2, length + value.length), max));
        grown.set(buffer.subarray(0, length));
        buffer = grown;
      }
      buffer.set(value, length);
      length += value.length;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof WowgetError) throw err;
    throw downloadError(url, err);
  }
  return buffer.subarray(0, length);
}

async function download(url: string, fetchFn: FetchFn, limits: DownloadLimits): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchFn(url, { redirect: "follow", signal: AbortSignal.timeout(limits.timeoutMs) });
  } catch (err) {
    throw downloadError(url, err);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new WowgetError("network", `Download of ${url} failed: HTTP ${response.status}.`);
  }
  const lengthHeader = Number(response.headers.get("content-length"));
  const total = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : undefined;
  // With a content encoding the declared length is that of the encoded body.
  const declared = response.headers.has("content-encoding") ? undefined : total;
  if (declared !== undefined && declared > limits.maxArchiveBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge(url, limits.maxArchiveBytes);
  }
  const bytes = await readBody(url, response, declared, limits.maxArchiveBytes);
  if (declared !== undefined && bytes.length < declared) {
    throw new WowgetError("network", `Download of ${url} ended after ${bytes.length} of ${declared} bytes.`);
  }
  return bytes;
}

/**
 * Downloads the release zip and checks it: it must be a zip whose entry list and .toc files can be
 * read within `limits` ("zip" error, or "network" when the source served a web page instead) and
 * match the SHA-256 and MD5 the source lists ("network" error). A download over the size cap or
 * past the deadline is a "network" error.
 */
export async function downloadZip(
  resolved: Resolved,
  fetchFn: FetchFn = globalThis.fetch,
  limits: DownloadLimits = DOWNLOAD_LIMITS,
): Promise<Uint8Array> {
  const bytes = await download(resolved.downloadUrl, fetchFn, limits);
  // Checked before the checksums, so a web page served in place of the zip is not reported as corruption.
  try {
    readZip(bytes, limits);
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
