/**
 * Imports the WoWInterface catalogue into a D1 database through Wrangler, for local
 * development. The deployed service imports on a schedule with the CatalogueImport Workflow.
 *
 *   node scripts/import-catalogue.ts (--local | --remote) [--input <filelist.json>] [--database <name>] [--dry-run]
 *
 * Downloads filelist.json (or reads --input), compares it with the live catalogue and stages
 * only changed rows and removed ids; one statement then applies them.
 */
import { spawnSync } from "node:child_process";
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
  stagingStatements,
  uniqueById,
} from "../src/catalogue/import.ts";
import { projectCatalog } from "../src/search/wowi-catalog.ts";

const root = join(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    local: { type: "boolean", default: false },
    remote: { type: "boolean", default: false },
    input: { type: "string" },
    database: { type: "string", default: "DB" },
    "dry-run": { type: "boolean", default: false },
  },
});
if (values.local === values.remote) {
  console.error("Pass exactly one of --local and --remote.");
  process.exit(2);
}
const target = values.local ? "--local" : "--remote";
const wranglerBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");

function wrangler(args: string[]): string {
  const result = spawnSync(wranglerBin, ["d1", "execute", values.database!, target, "--yes", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`wrangler d1 execute failed (exit ${result.status}):\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function query(sql: string): Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(wrangler(["--json", "--command", sql]));
  const first = Array.isArray(parsed) ? parsed[0] : undefined;
  return (first?.results ?? []) as Record<string, unknown>[];
}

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
    const file = join(dir, "staging.sql");
    await writeFile(file, `${stagingStatements(importId, diff, entries.length, importId).join(";\n")};\n`);
    wrangler(["--file", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  wrangler(["--command", applySql(importId, new Date().toISOString())]);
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
