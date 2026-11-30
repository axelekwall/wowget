/**
 * Turns a registry suggestion issue into registry entries: checks each suggested source on every
 * flavor the way check-registry.ts does and appends the ones that install somewhere.
 *
 *   node scripts/suggest-registry.ts --body <file> [--file <path>] [--report <path>]
 *
 * The body is the issue body; its "### Addons" section holds one `<source> [name]` per line.
 * --file defaults to ../registry/addons.toml. GITHUB_TOKEN raises the GitHub API rate limit.
 * Exits 1 on a usage error or a GitHub rate limit. Rejected suggestions are reported, not failures.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CachedHttp } from "../src/http.ts";
import { reportMarkdown, suggestEntries } from "../src/registry-check/suggest.ts";

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      body: { type: "string" },
      file: { type: "string" },
      report: { type: "string" },
    },
  });
  if (!values.body) {
    console.error("--body <file> is required");
    return 1;
  }
  const file = values.file ?? join(import.meta.dirname, "..", "..", "registry", "addons.toml");
  const http = new CachedHttp({ fetch: globalThis.fetch, githubToken: process.env.GITHUB_TOKEN, maxAgeMs: Infinity });
  const outcome = await suggestEntries(await readFile(file, "utf8"), await readFile(values.body, "utf8"), { http });
  if (outcome.added.length) await writeFile(file, outcome.text);
  const report = reportMarkdown(outcome);
  console.log(report);
  if (values.report) await writeFile(values.report, report);
  return outcome.rateLimited ? 1 : 0;
}

process.exitCode = await main(process.argv.slice(2));
