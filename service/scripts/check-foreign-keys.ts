/**
 * app-kit's `check-foreign-keys` on the DB binding's D1 database: fails on any broken reference
 * the migrations left. The database id comes from cloudflare.config.ts, which reads it from the
 * deploy target.
 *
 *   node scripts/check-foreign-keys.ts
 */
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { databaseId } from "./lib/cf.ts"

const kit = dirname(fileURLToPath(import.meta.resolve("@axelekwall/app-kit/package.json")))
// The command's Node entry point, run with this Node: Windows cannot spawn the .cmd shim without a shell.
const result = spawnSync(
  process.execPath,
  [join(kit, "dist", "cli", "main.mjs"), "check-foreign-keys", databaseId],
  { stdio: "inherit", env: { ...process.env, CF_SEND_TELEMETRY: "false" } },
)
if (result.error !== undefined) throw result.error
process.exit(result.status ?? 1)
