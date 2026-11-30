export const FLAVORS = ["forever", "mainline", "classic", "bcc", "wrath", "cata", "mists"] as const;
export type Flavor = (typeof FLAVORS)[number];
export type Support = "yes" | "no" | "unknown";

/** One bit per flavor, in FLAVORS order, for the catalogue's indexed flavor column. */
export function flavorMask(flavors: readonly Flavor[]): number {
  return flavors.reduce((mask, f) => mask | (1 << FLAVORS.indexOf(f)), 0);
}

export function isFlavor(value: unknown): value is Flavor {
  return typeof value === "string" && (FLAVORS as readonly string[]).includes(value);
}

/** TOC suffixes that name exactly this flavor. */
export const OWN_SUFFIXES: Record<Flavor, string[]> = {
  forever: ["Forever", "Camelot"],
  mainline: ["Mainline", "Standard"],
  classic: ["Vanilla"],
  bcc: ["TBC", "BCC"],
  wrath: ["Wrath", "WOTLKC"],
  cata: ["Cata"],
  mists: ["Mists"],
};

/** TOC suffixes shared by several flavors; they count only when their interface list is in range. */
export const FAMILY_SUFFIXES: Record<Flavor, string[]> = {
  forever: ["Mainline"],
  mainline: [],
  classic: ["Classic"],
  bcc: ["Classic"],
  wrath: ["Classic"],
  cata: ["Classic"],
  mists: ["Classic"],
};

const KNOWN_SUFFIXES = [...new Set([...Object.values(OWN_SUFFIXES).flat(), ...Object.values(FAMILY_SUFFIXES).flat()])];

/** Splits "Questie-Classic.toc" into base "Questie" and suffix "Classic". */
export function splitTocName(fileName: string): { base: string; suffix: string } {
  const stem = fileName.replace(/\.toc$/i, "");
  const match = /^(.*)[_-]([A-Za-z]+)$/.exec(stem);
  if (match) {
    const known = KNOWN_SUFFIXES.find((s) => s.toLowerCase() === match[2]!.toLowerCase());
    if (known && match[1]) return { base: match[1], suffix: known };
  }
  return { base: stem, suffix: "" };
}

/**
 * The flavor suffix of a TOC file in folder `folderName`, or undefined when the TOC does not
 * belong to the folder. A TOC whose whole stem is the folder name counts as unsuffixed, so
 * "BigWigs_Classic/BigWigs_Classic.toc" belongs to its folder.
 */
export function tocSuffixFor(fileName: string, folderName: string): string | undefined {
  if (!/\.toc$/i.test(fileName)) return undefined;
  const folder = folderName.toLowerCase();
  if (fileName.replace(/\.toc$/i, "").toLowerCase() === folder) return "";
  const { base, suffix } = splitTocName(fileName);
  return base.toLowerCase() === folder ? suffix : undefined;
}

export function interfaceMatchesFlavor(iface: number, flavor: Flavor): Support {
  switch (flavor) {
    case "forever":
      return iface >= 16000 && iface <= 16999 ? "yes" : "no";
    case "classic":
      return iface >= 11000 && iface <= 11999 ? "yes" : "no";
    case "mainline":
      return iface >= 100000 ? "yes" : "no";
    case "bcc":
      return iface >= 20000 && iface <= 29999 ? "yes" : "no";
    case "wrath":
      return iface >= 30000 && iface <= 39999 ? "yes" : "no";
    case "cata":
      return iface >= 40000 && iface <= 49999 ? "yes" : "no";
    case "mists":
      return iface >= 50000 && iface <= 59999 ? "yes" : "no";
    default:
      return "unknown";
  }
}

export interface Toc {
  interface: number[];
  title?: string;
  version?: string;
  fields: Record<string, string>;
}

export function parseInterfaceList(value: string): number[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number);
}

export function parseToc(text: string): Toc {
  const toc: Toc = { interface: [], fields: {} };
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const match = /^##\s*([^:]+?)\s*:\s*(.*?)\s*$/.exec(raw);
    if (!match) continue;
    const key = match[1]!;
    const value = match[2]!;
    toc.fields[key] = value;
    const lower = key.toLowerCase();
    if (lower === "interface") toc.interface = parseInterfaceList(value);
    else if (lower === "title") toc.title = value;
    else if (lower === "version") toc.version = value;
  }
  return toc;
}
