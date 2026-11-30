/**
 * Checks registry/addons.toml against the sources: every entry must install on exactly the
 * flavors it lists and produce exactly the folders it lists. A disabled entry must install on
 * no flavor.
 *
 *   node scripts/check-registry.ts [--only <name>]... [--file <path>] [--base <path>] [--write] [--report <path>]
 *
 * --file defaults to ../registry/addons.toml. GITHUB_TOKEN raises the GitHub API rate limit.
 * --write puts the flavors and folders found into the file for entries that differ, disables
 * entries that install on no flavor and re-enables disabled entries that install again.
 * --base names the registry the change started from: mismatches in entries it has unchanged
 * are warnings, since upstream changes to those are the scheduled update's job.
 * --report writes a Markdown summary of the changes and problems (for the update PR).
 * Exits 1 on mismatches it did not write, invalid entries or a GitHub rate limit. Other errors
 * reaching a source (a failed download, a checksum the source lists wrongly) are reported but
 * do not fail the run: they say the source is broken, not that the entry is wrong.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { WowgetError } from "../src/errors.ts";
import { CachedHttp } from "../src/http.ts";
import { normaliseName, type RegistryEntry } from "../src/registry.ts";
import {
  checkEntry,
  disabledReason,
  mapLimited,
  parseRegistryText,
  rewriteEntry,
  tomlList,
  unchangedEntries,
  type EntryReport,
} from "../src/registry-check/check.ts";

interface Outcome {
  entry: RegistryEntry;
  report?: EntryReport;
  error?: WowgetError | Error;
}

/** A GitHub Actions annotation, so a warning shows on the pull request; plain text elsewhere. */
function warn(title: string, message: string): void {
  if (process.env.GITHUB_ACTIONS === "true") {
    const escape = (v: string) => v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    console.log(`::warning title=${escape(title).replace(/[:,]/g, " ")}::${escape(message)}`);
  } else {
    console.log(`  warning: ${message}`);
  }
}

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      only: { type: "string", multiple: true },
      file: { type: "string" },
      base: { type: "string" },
      write: { type: "boolean" },
      report: { type: "string" },
    },
  });
  const file = values.file ?? join(import.meta.dirname, "..", "..", "registry", "addons.toml");
  let text = await readFile(file, "utf8");
  const { entries, problems } = parseRegistryText(text, { strict: true });
  for (const problem of problems) console.error(`invalid  ${problem}`);
  if (problems.length) return 1;

  const only = new Set((values.only ?? []).map(normaliseName));
  const selected = only.size ? entries.filter((e) => only.has(normaliseName(e.name))) : entries;
  if (only.size && selected.length !== only.size) {
    console.error(`--only matched ${selected.length} of ${only.size} names`);
    return 1;
  }
  let unchanged = new Set<string>();
  if (values.base) {
    try {
      unchanged = unchangedEntries(entries, await readFile(values.base, "utf8"));
    } catch (err) {
      console.error(
        `--base ${values.base} could not be read, so every entry counts as changed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // One run is short, so every API answer is reused for its whole length.
  const http = new CachedHttp({ fetch: globalThis.fetch, githubToken: process.env.GITHUB_TOKEN, maxAgeMs: Infinity });
  const outcomes = await mapLimited(selected, 4, async (entry): Promise<Outcome> => {
    try {
      return { entry, report: await checkEntry(entry, { http }) };
    } catch (err) {
      return { entry, error: err instanceof Error ? err : new Error(String(err)) };
    }
  });

  const today = new Date().toISOString().slice(0, 10);
  const updated: string[] = [];
  const disabled: string[] = [];
  const reenabled: string[] = [];
  const unfixed: string[] = [];
  const drifted: string[] = [];
  const errors: string[] = [];
  let rateLimited = false;
  for (const { entry, report, error } of outcomes) {
    const label = `- **${entry.name}** (\`${entry.source}\`)`;
    if (error) {
      let message = error.message;
      if (error instanceof WowgetError && error.code === "rate_limited") {
        rateLimited = true;
        // The source's message is worded for the service; here the token is this run's.
        if (!process.env.GITHUB_TOKEN) message += " Set GITHUB_TOKEN to raise the limit.";
      }
      console.log(`error    ${entry.name} (${entry.source}): ${message}`);
      errors.push(`${label}: ${message}`);
      continue;
    }
    if (report!.mismatches.length === 0) {
      console.log(
        `ok       ${entry.name} (${entry.disabled !== undefined ? "disabled" : report!.supported.join(", ")})`,
      );
      continue;
    }
    console.log(`mismatch ${entry.name} (${entry.source})`);
    for (const m of report!.mismatches) console.log(`  ${m}`);
    const details = report!.mismatches.map((m) => `  - ${m}`).join("\n");
    if (report!.supported.length) {
      console.log(`  found: flavors = ${tomlList(report!.supported)}`);
      console.log(`         folders = ${tomlList(report!.folders)}`);
    }
    if (!values.write) {
      if (unchanged.has(entry.name)) {
        for (const m of report!.mismatches) warn(`${entry.name} changed upstream`, `${entry.name}: ${m}`);
        drifted.push(`${label}\n${details}`);
      } else {
        unfixed.push(`${label}\n${details}`);
      }
      continue;
    }
    try {
      if (!report!.supported.length) {
        const reason = disabledReason(report!, today);
        text = rewriteEntry(text, entry.name, { disabled: reason });
        console.log(`  disabled: ${reason}`);
        disabled.push(`${label}: ${reason}\n${details}`);
      } else {
        const wasDisabled = entry.disabled !== undefined;
        text = rewriteEntry(text, entry.name, {
          flavors: report!.supported,
          folders: report!.folders,
          ...(wasDisabled ? { disabled: null } : {}),
        });
        (wasDisabled ? reenabled : updated).push(`${label}\n${details}`);
      }
    } catch (err) {
      unfixed.push(`${label}: ${err instanceof Error ? err.message : String(err)}\n${details}`);
    }
  }
  const written = updated.length + disabled.length + reenabled.length;
  if (written) await writeFile(file, text);

  const ok = outcomes.length - written - unfixed.length - drifted.length - errors.length;
  console.log(
    `\n${ok} of ${outcomes.length} entries match` +
      (updated.length ? `, ${updated.length} updated` : "") +
      (reenabled.length ? `, ${reenabled.length} re-enabled` : "") +
      (disabled.length ? `, ${disabled.length} disabled` : "") +
      (unfixed.length ? `, ${unfixed.length} mismatched` : "") +
      (drifted.length ? `, ${drifted.length} changed upstream but not by this change (warnings)` : "") +
      (errors.length ? `, ${errors.length} could not be checked` : "") +
      ".",
  );
  if (values.report) {
    const sections: string[] = [];
    if (updated.length) sections.push(`### Updated from what installs today\n\n${updated.join("\n")}`);
    if (reenabled.length) sections.push(`### Re-enabled, they install again\n\n${reenabled.join("\n")}`);
    if (disabled.length) sections.push(`### Disabled, they install on no flavor\n\n${disabled.join("\n")}`);
    if (unfixed.length) sections.push(`### Needs a person\n\n${unfixed.join("\n")}`);
    if (drifted.length) sections.push(`### Changed upstream, left for the scheduled update\n\n${drifted.join("\n")}`);
    if (errors.length) sections.push(`### Could not be checked (source problems, not changed)\n\n${errors.join("\n")}`);
    await writeFile(values.report, `${sections.join("\n\n") || "Every entry matches."}\n`);
  }
  return unfixed.length || rateLimited ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
