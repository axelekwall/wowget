/**
 * app-kit's database contract on the service's own D1 binding, through `database`: the
 * behaviour the service's queries rely on (batches, constraint errors, the guards, the
 * bound-parameter limit), in workerd. The suite uses its own tables beside the service's.
 */
import { CONTRACT_TEARDOWN, describeDatabaseContract } from "@axelekwall/app-kit/sqlite/testing"
import { env } from "cloudflare:workers"

import { database } from "../src/db/index.ts"

async function exec(statements: readonly string[]) {
  await env.DB.batch(statements.map((statement) => env.DB.prepare(statement)))
}

describeDatabaseContract("D1", async () => {
  await exec(CONTRACT_TEARDOWN)
  return {
    db: database(env.DB),
    exec,
    limitsBoundParameters: true,
    dispose: () => exec(CONTRACT_TEARDOWN),
  }
})
