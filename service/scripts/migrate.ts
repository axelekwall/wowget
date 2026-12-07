/**
 * Applies migrations/ to the DB binding's D1 database.
 *
 *   node scripts/migrate.ts (--local | --remote)
 */
import { parseArgs } from "node:util"

import { cf, databaseId } from "./lib/cf.ts"

const { values } = parseArgs({
  options: {
    local: { type: "boolean", default: false },
    remote: { type: "boolean", default: false },
  },
})
if (values.local === values.remote) {
  console.error("Pass exactly one of --local and --remote.")
  process.exit(2)
}
process.stdout.write(
  cf(["d1", "migrations", "apply", databaseId, ...(values.local ? ["--local"] : [])]),
)
