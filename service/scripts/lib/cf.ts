import { spawnSync } from "node:child_process";
import { join } from "node:path";
import config from "../../cloudflare.config.ts";

const root = join(import.meta.dirname, "..", "..");
// The package's Node entry point, run with this Node: Windows cannot spawn the .cmd shim without a shell.
const cfBin = join(root, "node_modules", "cf", "bin", "cf");

const id = config.worker.env.DB.id;
if (!id) throw new Error("cloudflare.config.ts sets no id for the DB binding's database.");
/** The id of the DB binding's D1 database; `cf d1` commands take the id, not a name. */
export const databaseId: string = id;

/** Runs the project's cf CLI and returns its standard output, throwing on failure. */
export function cf(args: string[]): string {
  const result = spawnSync(process.execPath, [cfBin, ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CF_SEND_TELEMETRY: "false" },
  });
  if (result.status !== 0) {
    throw new Error(
      `cf ${args.slice(0, 2).join(" ")} failed (exit ${result.status}):\n${result.error?.message ?? (result.stderr || result.stdout)}`,
    );
  }
  return result.stdout;
}
