import { Inflate } from "fflate";
import { WowgetError } from "../errors.ts";
import {
  FAMILY_SUFFIXES,
  interfaceMatchesFlavor,
  OWN_SUFFIXES,
  parseInterfaceList,
  parseToc,
  tocSuffixFor,
  type Flavor,
  type Support,
} from "../flavor.ts";

/**
 * An addon folder found in a zip, with the files directly inside it by name. Only .toc files have
 * their contents; the others map to undefined.
 */
export interface AddonFolder {
  name: string;
  files: Map<string, Uint8Array | undefined>;
}

/** Splits a zip entry name into safe path segments, or throws on absolute paths and "..". */
function entrySegments(name: string): string[] {
  const normalised = name.replace(/\\/g, "/");
  if (normalised.startsWith("/") || /^[A-Za-z]:/.test(normalised)) {
    throw new WowgetError("zip", `Refusing zip entry with an absolute path: ${name}`);
  }
  const segments = normalised.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) {
    throw new WowgetError("zip", `Refusing zip entry that escapes the target directory: ${name}`);
  }
  return segments;
}

/** Limits on what an archive may unpack to; the entry count and unpacked size match the client's. */
export interface ZipLimits {
  maxEntries: number;
  maxUnpackedBytes: number;
  /** The .toc files are the only ones inflated, so they are all that is held in memory. */
  maxTocBytes: number;
}

export const ZIP_LIMITS: ZipLimits = {
  maxEntries: 50_000,
  maxUnpackedBytes: 1024 * 1024 * 1024,
  maxTocBytes: 16 * 1024 * 1024,
};

const isToc = (name: string) => name.toLowerCase().endsWith(".toc");

export const formatBytes = (n: number) =>
  n >= 1024 * 1024 && n % (1024 * 1024) === 0
    ? `${n / (1024 * 1024)} MiB`
    : n >= 1024 && n % 1024 === 0
      ? `${n / 1024} KiB`
      : `${n} bytes`;

const zipError = (message: string) => new WowgetError("zip", message);
const unreadable = (why: string) => zipError(`Could not read zip: ${why}.`);

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 2 ** 32;

interface ZipEntry {
  name: string;
  compression: number;
  size: number;
  originalSize: number;
  /** Where the entry's compressed data starts. */
  start: number;
}

/**
 * The entries of the zip's central directory, in order. Read here rather than by fflate's
 * unzipSync, which inflates each entry in one call that runs to the end of its deflate stream
 * however much it declares.
 */
function* zipEntries(bytes: Uint8Array): Generator<ZipEntry> {
  let end = bytes.length - 22;
  while (end >= 0 && u32(bytes, end) !== 0x06054b50) {
    if (bytes.length - end > 65557) break;
    end--;
  }
  if (end < 0 || u32(bytes, end) !== 0x06054b50) throw unreadable("no end of central directory");
  let count = u16(bytes, end + 10);
  let offset = u32(bytes, end + 16);
  if (end >= 20 && u32(bytes, end - 20) === 0x07064b50) {
    const zip64 = u64(bytes, end - 12);
    if (zip64 + 56 <= bytes.length && u32(bytes, zip64) === 0x06064b50) {
      count = u64(bytes, zip64 + 32);
      offset = u64(bytes, zip64 + 48);
    }
  }
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || u32(bytes, offset) !== 0x02014b50) throw unreadable("bad central directory");
    const flags = u16(bytes, offset + 8);
    const nameLength = u16(bytes, offset + 28);
    const extraLength = u16(bytes, offset + 30);
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const name = flags & 0x800 ? new TextDecoder().decode(nameBytes) : String.fromCharCode(...nameBytes);
    let size = u32(bytes, offset + 20);
    let originalSize = u32(bytes, offset + 24);
    let local = u32(bytes, offset + 42);
    // Sizes and offsets that do not fit in 32 bits are in the zip64 extra field, in this order.
    const extra = bytes.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
    for (let e = 0; e + 4 <= extra.length; e += 4 + u16(extra, e + 2)) {
      if (u16(extra, e) !== 1) continue;
      let field = e + 4;
      const next = () => {
        const value = u64(extra, field);
        field += 8;
        return value;
      };
      if (originalSize === 0xffffffff) originalSize = next();
      if (size === 0xffffffff) size = next();
      if (local === 0xffffffff) local = next();
      break;
    }
    if (local + 30 > bytes.length || u32(bytes, local) !== 0x04034b50) throw unreadable(`bad local header for ${name}`);
    const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
    if (start + size > bytes.length) throw unreadable(`${name} runs past the end of the archive`);
    yield { name, compression: u16(bytes, offset + 10), size, originalSize, start };
    offset += 46 + nameLength + extraLength + u16(bytes, offset + 32);
  }
}

/**
 * Inflates `entry`, stopping as soon as it unpacks to more than it declares. The data is fed in
 * small pieces, so one piece cannot inflate to more than about a megabyte. Returns the data when
 * `keep`, else only checks that it can be read.
 */
function inflateEntry(bytes: Uint8Array, entry: ZipEntry, keep: boolean): Uint8Array | undefined {
  const data = bytes.subarray(entry.start, entry.start + entry.size);
  if (entry.compression === 0) return keep ? data.slice(0, entry.originalSize) : undefined;
  if (entry.compression !== 8) throw unreadable(`${entry.name} uses unsupported compression ${entry.compression}`);
  const out = keep ? new Uint8Array(entry.originalSize) : undefined;
  let length = 0;
  const inflater = new Inflate((chunk) => {
    if (length + chunk.length > entry.originalSize) {
      throw zipError(`Refusing zip: ${entry.name} unpacks to more than the ${entry.originalSize} bytes it declares.`);
    }
    out?.set(chunk, length);
    length += chunk.length;
  });
  try {
    const piece = 1024;
    for (let i = 0; i < data.length || i === 0; i += piece) {
      inflater.push(data.subarray(i, i + piece), i + piece >= data.length);
    }
  } catch (err) {
    if (err instanceof WowgetError) throw err;
    throw unreadable(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out?.subarray(0, length);
}

/**
 * Reads the entry names of `bytes` and the contents of its .toc files, the only files the check
 * reads; other names map to undefined. With `readAll`, the other entries are inflated too, to check
 * that they can be read. Throws a "zip" error when the archive cannot be read, has more entries or
 * declares more unpacked bytes than `limits`, or an entry unpacks to more than it declares.
 */
export function readZip(
  bytes: Uint8Array,
  limits: ZipLimits = ZIP_LIMITS,
  readAll = false,
): Map<string, Uint8Array | undefined> {
  const files = new Map<string, Uint8Array | undefined>();
  let count = 0;
  let unpacked = 0;
  let tocBytes = 0;
  for (const entry of zipEntries(bytes)) {
    if (++count > limits.maxEntries) {
      throw zipError(`Refusing zip: it has more than the limit of ${limits.maxEntries} entries.`);
    }
    unpacked += entry.originalSize;
    if (unpacked > limits.maxUnpackedBytes) {
      throw zipError(`Refusing zip: it unpacks to more than the limit of ${formatBytes(limits.maxUnpackedBytes)}.`);
    }
    const toc = isToc(entry.name);
    if (toc) {
      tocBytes += entry.originalSize;
      if (tocBytes > limits.maxTocBytes) {
        throw zipError(
          `Refusing zip: its .toc files unpack to more than the limit of ${formatBytes(limits.maxTocBytes)}.`,
        );
      }
    }
    files.set(entry.name, toc || readAll ? inflateEntry(bytes, entry, toc) : undefined);
  }
  return files;
}

/** The zip as a directory tree: file contents (.toc files only) and directories by "/"-joined path. */
interface Tree {
  files: Map<string, Uint8Array | undefined>;
  dirs: Set<string>;
}

/** Reads `bytes` into a tree. Every entry is checked before any is used. */
function readTree(bytes: Uint8Array, limits?: ZipLimits): Tree {
  const plan = [...readZip(bytes, limits)].map(([name, data]) => ({
    segments: entrySegments(name),
    isDir: name.endsWith("/") || name.endsWith("\\"),
    data,
  }));
  const tree: Tree = { files: new Map(), dirs: new Set() };
  for (const { segments, isDir, data } of plan) {
    if (segments.length === 0) continue;
    for (let i = 1; i < segments.length; i++) tree.dirs.add(segments.slice(0, i).join("/"));
    if (isDir) tree.dirs.add(segments.join("/"));
    else tree.files.set(segments.join("/"), data);
  }
  return tree;
}

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function subdirectories(tree: Tree, dir: string): string[] {
  return [...tree.dirs]
    .filter((d) => parentOf(d) === dir)
    .map(baseOf)
    .filter((name) => name !== "__MACOSX" && !name.startsWith("."))
    .sort();
}

function filesIn(tree: Tree, dir: string): Map<string, Uint8Array | undefined> {
  const out = new Map<string, Uint8Array | undefined>();
  for (const [path, data] of tree.files) {
    if (parentOf(path) === dir && !tree.dirs.has(path)) out.set(baseOf(path), data);
  }
  return out;
}

const hasOwnToc = (name: string, files: Map<string, Uint8Array | undefined>) =>
  [...files.keys()].some((file) => tocSuffixFor(file, name) !== undefined);

/**
 * Finds the addon folders in a zip: those at the top level, or, when the top level is a single
 * directory that is not an addon folder, those one level below it.
 */
export function extractAddons(bytes: Uint8Array, limits?: ZipLimits): AddonFolder[] {
  const tree = readTree(bytes, limits);
  const collect = (dir: string) => {
    const found: AddonFolder[] = [];
    for (const name of subdirectories(tree, dir)) {
      const files = filesIn(tree, dir ? `${dir}/${name}` : name);
      if (hasOwnToc(name, files)) found.push({ name, files });
    }
    return found;
  };

  let folders = collect("");
  if (folders.length === 0) {
    const top = subdirectories(tree, "");
    if (top.length === 1) folders = collect(top[0]!);
  }
  if (folders.length === 0) {
    throw new WowgetError("zip", "The zip contains no addon folder (a directory with a matching .toc file).");
  }
  return folders;
}

const sameSuffix = (list: string[], suffix: string) => list.some((s) => s.toLowerCase() === suffix.toLowerCase());

/**
 * A TOC with the flavor's own suffix means yes. A family-suffixed or unsuffixed TOC, and each
 * `## Interface-<Suffix>:` line, counts by its interface list: yes when a number is in the
 * flavor's range, no when every list is entirely outside it, unknown otherwise.
 */
export function folderSupportsFlavor(folder: AddonFolder, flavor: Flavor): Support {
  const tocs = [...folder.files]
    .map(([file, data]) => ({ data, suffix: tocSuffixFor(file, folder.name) }))
    .filter((t): t is { data: Uint8Array; suffix: string } => t.suffix !== undefined && t.data !== undefined);
  if (tocs.length === 0) return "unknown";
  const own = OWN_SUFFIXES[flavor];
  const family = FAMILY_SUFFIXES[flavor];
  if (tocs.some((t) => sameSuffix(own, t.suffix))) return "yes";

  const lists: number[][] = [];
  for (const { data, suffix } of tocs) {
    if (suffix !== "" && !sameSuffix(family, suffix)) continue;
    const toc = parseToc(new TextDecoder().decode(data));
    lists.push(toc.interface);
    for (const [key, value] of Object.entries(toc.fields)) {
      const typed = /^interface-(.+)$/i.exec(key);
      if (!typed) continue;
      const parsed = parseInterfaceList(value);
      if (sameSuffix(own, typed[1]!) && parsed.length) return "yes";
      if (sameSuffix(family, typed[1]!)) lists.push(parsed);
    }
  }

  let result: Support = "no";
  for (const list of lists) {
    if (list.length === 0) {
      result = "unknown";
      continue;
    }
    const matches = list.map((n) => interfaceMatchesFlavor(n, flavor));
    if (matches.includes("yes")) return "yes";
    if (matches.includes("unknown")) result = "unknown";
  }
  return result;
}
