import { WowgetError } from "../errors.ts";
import type { FetchFn } from "../http.ts";
import type { Resolved } from "../sources/types.ts";
import { ZIP_LIMITS, ZipReader, type ZipFiles, type ZipLimits } from "./addons.ts";

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A checksum computed while the body streams past; Workers' DigestStream also implements MD5. */
class Checksum {
  private readonly stream: DigestStream;
  private readonly writer: WritableStreamDefaultWriter<ArrayBuffer | ArrayBufferView>;

  readonly algorithm: "SHA-256" | "MD5";
  readonly expected: string;

  constructor(algorithm: "SHA-256" | "MD5", expected: string) {
    this.algorithm = algorithm;
    this.expected = expected;
    this.stream = new crypto.DigestStream(algorithm);
    this.writer = this.stream.getWriter();
  }

  write(chunk: Uint8Array) {
    return this.writer.write(chunk);
  }

  async actual(): Promise<string> {
    await this.writer.close();
    return hex(await this.stream.digest);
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

/** Limits on a download: the zip limits, and a deadline for the whole request, body included. */
export interface DownloadLimits extends ZipLimits {
  timeoutMs: number;
}

export const DOWNLOAD_LIMITS: DownloadLimits = { ...ZIP_LIMITS, timeoutMs: 120_000 };

/**
 * Downloads the release zip and checks it while it streams, so memory does not grow with its size:
 * it must be a zip whose entries can all be read within `limits` ("zip" error, or "network" when
 * the source served a web page instead) and match the SHA-256 and MD5 the source lists ("network"
 * error). A download past the deadline is a "network" error. Returns the entry names and the
 * contents of the .toc files.
 */
export async function downloadZip(
  resolved: Resolved,
  fetchFn: FetchFn = globalThis.fetch,
  limits: DownloadLimits = DOWNLOAD_LIMITS,
): Promise<ZipFiles> {
  const url = resolved.downloadUrl;
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let response: Response;
  try {
    response = await fetchFn(url, { redirect: "follow", signal });
  } catch (err) {
    throw downloadError(url, err);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new WowgetError("network", `Download of ${url} failed: HTTP ${response.status}.`);
  }
  const lengthHeader = Number(response.headers.get("content-length"));
  // With a content encoding the declared length is that of the encoded body.
  const declared =
    Number.isFinite(lengthHeader) && lengthHeader > 0 && !response.headers.has("content-encoding")
      ? lengthHeader
      : undefined;

  const checksums: Checksum[] = [];
  if (resolved.sha256) checksums.push(new Checksum("SHA-256", resolved.sha256.toLowerCase()));
  if (resolved.md5) checksums.push(new Checksum("MD5", resolved.md5.toLowerCase()));
  const zip = new ZipReader(limits);
  // The start of the body, to tell a web page served in place of the zip from a broken zip.
  let head = new Uint8Array(0);
  let length = 0;
  const reader = response.body?.getReader();
  try {
    for (;;) {
      if (!reader) break;
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (head.length < 1024) head = new Uint8Array([...head, ...value.subarray(0, 1024 - head.length)]);
      for (const checksum of checksums) await checksum.write(value);
      zip.push(value);
    }
  } catch (err) {
    await reader?.cancel().catch(() => {});
    if (err instanceof WowgetError) throw webPageError(resolved, head) ?? err;
    throw downloadError(url, err);
  }
  if (declared !== undefined && length < declared) {
    throw new WowgetError("network", `Download of ${url} ended after ${length} of ${declared} bytes.`);
  }
  let files: ZipFiles;
  // Checked before the checksums, so a web page served in place of the zip is not reported as corruption.
  try {
    files = zip.end();
  } catch (err) {
    throw webPageError(resolved, head) ?? err;
  }
  for (const checksum of checksums) {
    const actual = await checksum.actual();
    if (actual === checksum.expected) continue;
    throw new WowgetError(
      "network",
      checksum.algorithm === "SHA-256"
        ? `Checksum mismatch for ${resolved.filename}: expected ${checksum.expected}, got ${actual}.`
        : `Checksum mismatch for ${resolved.filename}: the source lists MD5 ${checksum.expected}.`,
    );
  }
  return files;
}
