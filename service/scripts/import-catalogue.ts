/**
 * Imports the WoWInterface catalogue into the DB binding's D1 database through the cf CLI, for
 * local development. The deployed service imports on a schedule with the CatalogueImport Workflow.
 *
 *   node scripts/import-catalogue.ts (--local | --remote) [--input <filelist.json>] [--dry-run]
 *
 * Downloads filelist.json (or reads --input), compares it with the live catalogue and stages
 * only changed rows and removed ids; one statement then applies them.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  activeImportSql,
  applySql,
  checkNotBusy,
  checkSize,
  diffCatalogue,
  downloadCatalogue,
  liveCatalogue,
  STATEMENTS_PER_BATCH,
  stagingStatements,
  uniqueById,
} from "../src/catalogue/import.ts";
import { projectCatalog } from "../src/search/wowi-catalog.ts";
import { cf, databaseId } from "./lib/cf.ts";

const { values } = parseArgs({
  options: {
    local: { type: "boolean", default: false },
    remote: { type: "boolean", default: false },
    input: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
if (values.local === values.remote) {
  console.error("Pass exactly one of --local and --remote.");
  process.exit(2);
}
const target = values.local ? ["--local"] : [];

interface RawResult {
  results: { columns: string[]; rows: unknown[][] };
}

/** Runs statements as one batch and returns the last one's rows as objects. */
function run(args: string[]): Record<string, unknown>[] {
  const parsed = JSON.parse(cf(["d1", "raw", databaseId, ...target, ...args])) as RawResult[];
  const last = parsed.at(-1)?.results;
  if (!last) return [];
  return last.rows.map((row) => Object.fromEntries(last.columns.map((c, i) => [c, row[i]])));
}

const query = (sql: string) => run(["--sql", sql]);

const started = performance.now();
const importId = new Date().toISOString();
checkNotBusy(query(activeImportSql(importId, importId)));
const entries = values.input
  ? uniqueById(projectCatalog(JSON.parse(await readFile(values.input, "utf8"))))
  : await downloadCatalogue((input, init) => fetch(input, init));
console.log(`Projected ${entries.length} catalogue entries.`);

const live = await liveCatalogue(async (sql) => query(sql));
checkSize(live.size, entries.length);
const diff = diffCatalogue(live, entries);
console.log(`Changes: ${diff.changed.length} rows to write, ${diff.removed.length} to remove.`);

if (!values["dry-run"] && (diff.changed.length || diff.removed.length)) {
  const dir = await mkdtemp(join(tmpdir(), "wowget-catalogue-"));
  try {
    // The staged rows are megabytes of SQL: too long for a command line, and sent in batches
    // of the size the Workflow uses so that no single request to D1 carries all of them.
    const file = join(dir, "staging.json");
    const statements = stagingStatements(importId, diff, entries.length, importId);
    for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
      await writeFile(file, JSON.stringify(statements.slice(i, i + STATEMENTS_PER_BATCH).map((sql) => ({ sql }))));
      run(["--batch", `@${file}`]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  query(applySql(importId, new Date().toISOString()));
  const status = query(`SELECT status FROM catalogue_imports WHERE id = '${importId}'`)[0]?.status as
    | string
    | undefined;
  if (status !== "applied") {
    console.error(`Import ${importId} was not applied (status: ${status ?? "missing"}).`);
    process.exit(1);
  }
  const count = query("SELECT COUNT(*) AS n FROM catalogue")[0]?.n as number;
  console.log(`Applied import ${importId}; the catalogue has ${count} entries.`);
}
console.log(`Done in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
