import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"

import { listEntries } from "../admin/store.ts"
import { database } from "../db/index.ts"
import type { Env } from "../env.ts"
import { CachedHttp, type FetchFn } from "../http.ts"
import { checkEntry, type EntryReport } from "./check.ts"
import { recordCheck, type CheckOutcome } from "./record.ts"

const upstreamFetch: FetchFn = (input, init) => fetch(input, init)

export interface RegistryCheckParams {
  /** Checks only these entries (the admin Re-check); every entry when absent. */
  entryIds?: number[]
}

/**
 * Checks registry entries against their sources on the schedule in cloudflare.config.ts, one step
 * per entry, and applies the flavors and folders that install. A step that still fails after its
 * retries leaves the entry as it was.
 */
export class RegistryCheck extends WorkflowEntrypoint<Env, RegistryCheckParams> {
  override async run(
    event: Readonly<WorkflowEvent<RegistryCheckParams>>,
    step: WorkflowStep,
  ): Promise<Record<string, CheckOutcome>> {
    const ids = await step.do("list entries", async () => {
      const all = (await listEntries(database(this.env.DB))).map((e) => e.id)
      const wanted = event.payload?.entryIds
      return wanted ? all.filter((id) => wanted.includes(id)) : all
    })
    const outcomes: Record<string, CheckOutcome> = {}
    for (const id of ids) {
      let found: { report: EntryReport; seen: string } | { error: string } | null
      try {
        found = await step.do(
          `check ${id}`,
          {
            retries: { limit: 2, delay: "1 minute", backoff: "exponential" },
            timeout: "5 minutes",
          },
          async () => {
            const entry = (await listEntries(database(this.env.DB))).find((e) => e.id === id)
            if (!entry) return null
            const http = new CachedHttp({
              fetch: upstreamFetch,
              githubToken: this.env.GITHUB_TOKEN || undefined,
              maxAgeMs: Infinity,
            })
            return {
              report: await checkEntry(entry, { http, fetch: upstreamFetch }),
              seen: entry.updatedAt,
            }
          },
        )
      } catch (err) {
        found = { error: err instanceof Error ? err.message : String(err) }
      }
      if (!found) continue
      const outcome = await step.do(
        `record ${id}`,
        { retries: { limit: 3, delay: "10 seconds" } },
        () => recordCheck(database(this.env.DB), id, found, new Date()),
      )
      if (outcome) outcomes[id] = outcome
    }
    console.log(JSON.stringify({ event: "registry-check", outcomes }))
    return outcomes
  }
}
