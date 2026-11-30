import { unzipSync } from "fflate";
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

/** An addon folder found in a zip, with the files directly inside it by name. */
export interface AddonFolder {
  name: string;
  files: Map<string, Uint8Array>;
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

/** Decompresses every entry of `bytes`, throwing a "zip" error when that fails. */
export function readZip(bytes: Uint8Array): Record<string, Uint8Array> {
  try {
    return unzipSync(bytes);
  } catch (err) {
    throw new WowgetError("zip", `Could not read zip: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

/** The zip as a directory tree: file contents and directories by "/"-joined path. */
interface Tree {
  files: Map<string, Uint8Array>;
  dirs: Set<string>;
}

/** Reads `bytes` into a tree. Every entry is checked before any is used. */
function readTree(bytes: Uint8Array): Tree {
  const plan = Object.entries(readZip(bytes)).map(([name, data]) => ({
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

function filesIn(tree: Tree, dir: string): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const [path, data] of tree.files) {
    if (parentOf(path) === dir && !tree.dirs.has(path)) out.set(baseOf(path), data);
  }
  return out;
}

const hasOwnToc = (name: string, files: Map<string, Uint8Array>) =>
  [...files.keys()].some((file) => tocSuffixFor(file, name) !== undefined);

/**
 * Finds the addon folders in a zip: those at the top level, or, when the top level is a single
 * directory that is not an addon folder, those one level below it.
 */
export function extractAddons(bytes: Uint8Array): AddonFolder[] {
  const tree = readTree(bytes);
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
    .filter((t): t is { data: Uint8Array; suffix: string } => t.suffix !== undefined);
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
