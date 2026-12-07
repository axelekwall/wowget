/**
 * Applies migrations/ to the DB binding's D1 database: each migration is a folder holding
 * migration.sql, recorded in d1_migrations by its path below migrations/.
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
  cf([
    "d1",
    "migrations",
    "apply",
    databaseId,
    // Without --pattern, cf reads only migrations/*.sql, finds none, and exits 0 having applied
    // nothing.
    "--dir",
    "migrations",
    "--pattern",
    "migrations/*/migration.sql",
    ...(values.local ? ["--local"] : []),
  ]),
)
