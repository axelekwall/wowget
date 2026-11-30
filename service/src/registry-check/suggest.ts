import { WowgetError } from "../errors.ts";
import { defaultAddonName, parseSource } from "../sources/parse.ts";
import { checkEntry, mapLimited, parseRegistryText, tomlList, type CheckDeps, type EntryReport } from "./check.ts";

/** Most suggestions one issue is checked for, to bound the run. */
export const MAX_SUGGESTIONS = 25;
const MAX_NAME_LENGTH = 100;

export interface Suggestion {
  source: string;
  name?: string;
}

/**
 * A source string for comparing registry entries: GitHub owner and repo are case-insensitive.
 * Unparseable strings compare as they are.
 */
export function sourceKey(source: string): string {
  try {
    const spec = parseSource(source);
    if (spec.kind === "github") return `github:${spec.owner}/${spec.repo}`.toLowerCase();
    return spec.raw;
  } catch {
    return source;
  }
}

/**
 * Suggestions from the issue form's addons field: `<source>` or `<source> <name>` per line.
 * Blank lines, `#` comments, code fences and GitHub's "_No response_" are ignored.
 */
export function parseSuggestionLines(text: string): Suggestion[] {
  const out: Suggestion[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line === "_No response_") continue;
    const match = /^(\S+)(?:\s+(.+))?$/.exec(line)!;
    const name = match[2]?.trim();
    out.push(name ? { source: match[1]!, name } : { source: match[1]! });
  }
  return out;
}

/** The `### Addons` section of an issue form body, or the whole body when it has none. */
export function addonsSection(body: string): string {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s+addons\s*$/i.test(l.trim()));
  if (start === -1) return body;
  const rest = lines.slice(start + 1);
  // A "#" line inside the fenced field is a comment, not the next heading.
  let fenced = false;
  const end = rest.findIndex((l) => {
    if (l.trim().startsWith("```")) fenced = !fenced;
    return !fenced && /^#{1,6}\s/.test(l.trim());
  });
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

export interface Added {
  name: string;
  source: string;
  flavors: string[];
  folders: string[];
}

export interface SuggestOutcome {
  /** The registry text with the accepted entries appended. */
  text: string;
  added: Added[];
  rejected: { source: string; name?: string; reason: string }[];
  rateLimited: boolean;
}

export function entryText(entry: Added): string {
  return [
    "[[addon]]",
    `name = ${JSON.stringify(entry.name)}`,
    `source = ${JSON.stringify(entry.source)}`,
    `flavors = ${tomlList(entry.flavors)}`,
    `folders = ${tomlList(entry.folders)}`,
  ].join("\n");
}

/**
 * Appends `block` after `text` with a blank line between. `text` stays a prefix of the result,
 * which the suggestion workflow checks before it publishes.
 */
function append(text: string, block: string): string {
  return `${text}${text.endsWith("\n") ? "" : "\n"}\n${block}\n`;
}

/** Why a check found no flavor to install on, with flavors that failed the same way grouped. */
function noFlavorReason(report: EntryReport): string {
  const byReason = new Map<string, string[]>();
  for (const r of report.results) {
    const reason = r.reason ?? "installs";
    byReason.set(reason, [...(byReason.get(reason) ?? []), r.flavor]);
  }
  const reasons = [...byReason].map(([reason, flavors]) => `${flavors.join(", ")}: ${reason}`);
  return `installs on no flavor (${reasons.join("; ")})`;
}

/**
 * Checks each suggestion in an issue body on every flavor and appends those that install
 * somewhere to `registryText`, rejecting invalid, listed, repeated and uninstallable ones.
 */
export async function suggestEntries(registryText: string, body: string, deps: CheckDeps): Promise<SuggestOutcome> {
  const { entries, problems } = parseRegistryText(registryText, { strict: true });
  if (problems.length) throw new Error(`the registry is invalid before any change:\n${problems.join("\n")}`);
  const listed = new Map(entries.map((e) => [sourceKey(e.source), e.name]));

  const rejected: SuggestOutcome["rejected"] = [];
  const reject = (s: Suggestion, reason: string) => rejected.push({ ...s, reason });
  const all = parseSuggestionLines(addonsSection(body));
  for (const s of all.slice(MAX_SUGGESTIONS)) {
    reject(s, `skipped: an issue is checked for at most ${MAX_SUGGESTIONS} addons`);
  }

  const seen = new Set<string>();
  const candidates: Suggestion[] = [];
  for (const s of all.slice(0, MAX_SUGGESTIONS)) {
    let kind: string;
    try {
      kind = parseSource(s.source).kind;
    } catch (err) {
      reject(s, err instanceof Error ? err.message : String(err));
      continue;
    }
    const key = sourceKey(s.source);
    if (s.name && s.name.length > MAX_NAME_LENGTH) reject(s, `the name is longer than ${MAX_NAME_LENGTH} characters`);
    else if (kind === "url") reject(s, "url: sources are not allowed in the registry");
    else if (listed.has(key)) reject(s, `already in the registry as ${listed.get(key)}`);
    else if (seen.has(key)) reject(s, "listed twice in the issue");
    else candidates.push(s);
    seen.add(key);
  }

  let rateLimited = false;
  const checked = await mapLimited(candidates, 4, async (s) => {
    const provisional = s.name ?? defaultAddonName(parseSource(s.source));
    try {
      const report = await checkEntry(
        { name: provisional, source: s.source, flavors: [], folders: [], aliases: [] },
        deps,
      );
      return { s, report, name: s.name ?? report.defaultName ?? provisional };
    } catch (err) {
      if (err instanceof WowgetError && err.code === "rate_limited") rateLimited = true;
      return { s, error: err instanceof Error ? err.message : String(err) };
    }
  });

  let text = registryText;
  const added: Added[] = [];
  for (const c of checked) {
    if ("error" in c) {
      reject(c.s, `could not be checked: ${c.error}`);
      continue;
    }
    if (!c.report.supported.length) {
      reject(c.s, noFlavorReason(c.report));
      continue;
    }
    const entry: Added = { name: c.name, source: c.s.source, flavors: c.report.supported, folders: c.report.folders };
    const next = append(text, entryText(entry));
    // Strict parsing catches name and alias clashes with existing and earlier entries.
    const after = parseRegistryText(next, { strict: true }).problems;
    if (after.length) {
      reject(c.s, after.map((p) => p.replace(/^addon #\d+ (\(.*?\): )?/, "")).join("; "));
      continue;
    }
    text = next;
    added.push(entry);
  }
  return { text, added, rejected, rateLimited };
}

/**
 * Issue text for a Markdown report: no backticks that could close a code span, no @mentions
 * that would notify someone, and a bounded length.
 */
function safe(text: string): string {
  const clipped = text.length > 300 ? `${text.slice(0, 300)}...` : text;
  return clipped.replace(/`/g, "'").replace(/@/g, "@​");
}

export function reportMarkdown(outcome: SuggestOutcome): string {
  const sections: string[] = [];
  if (outcome.added.length) {
    const rows = outcome.added.map(
      (a) => `- **${safe(a.name)}** (\`${a.source}\`): ${a.flavors.join(", ")}; folders ${safe(a.folders.join(", "))}`,
    );
    sections.push(`### Added\n\n${rows.join("\n")}`);
  }
  if (outcome.rejected.length) {
    const rows = outcome.rejected.map(
      (r) => `- \`${safe(r.source)}\`${r.name ? ` (${safe(r.name)})` : ""}: ${safe(r.reason)}`,
    );
    sections.push(`### Not added\n\n${rows.join("\n")}`);
  }
  return `${sections.join("\n\n") || "The issue lists no addons. Put one `<source> [name]` per line in the Addons field."}\n`;
}
