import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { NonRetryableError } from "cloudflare:workflows"

import { database } from "../db/index.ts"
import type { Env } from "../env.ts"
import type { FetchFn } from "../http.ts"
import {
  applyImport,
  CatalogueTooSmallError,
  ImportNotStagedError,
  stageImport,
  type StagedImport,
} from "./import.ts"

const upstreamFetch: FetchFn = (input, init) => fetch(input, init)

/**
 * Loads the WoWInterface catalogue into D1 on the schedule in cloudflare.config.ts. Staging writes
 * only the rows that differ from the live catalogue; applying is one statement, so search sees
 * either the old catalogue or the new one.
 */
export class CatalogueImport extends WorkflowEntrypoint<Env> {
  override async run(
    event: Readonly<WorkflowEvent<unknown>>,
    step: WorkflowStep,
  ): Promise<StagedImport | null> {
    const importId = event.instanceId
    const staged = await step.do(
      "stage changes",
      { retries: { limit: 3, delay: "5 minutes", backoff: "exponential" }, timeout: "10 minutes" },
      async () => {
        try {
          return await stageImport(
            database(this.env.DB),
            upstreamFetch,
            importId,
            event.timestamp.toISOString(),
          )
        } catch (err) {
          if (err instanceof CatalogueTooSmallError) throw new NonRetryableError(err.message)
          throw err
        }
      },
    )
    if (!staged) return null
    await step.do("apply", { retries: { limit: 3, delay: "30 seconds" } }, async () => {
      try {
        await applyImport(database(this.env.DB), importId, new Date().toISOString())
      } catch (err) {
        if (err instanceof ImportNotStagedError) throw new NonRetryableError(err.message)
        throw err
      }
    })
    console.log(JSON.stringify({ event: "catalogue-import", ...staged }))
    return staged
  }
}
