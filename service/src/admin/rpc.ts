import { WorkerEntrypoint } from "cloudflare:workers"
import * as z from "zod"

import { database } from "../db/index.ts"
import type { Env } from "../env.ts"
import {
  describeIssue,
  EntryInputSchema,
  entryView,
  publishVersion,
  recheckEntry,
  registryView,
} from "./operations.ts"
import { applyChange, listAudit, type Change, type Failure } from "./store.ts"

const Actor = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^\P{Cc}*$/u, "Must not contain control characters")
const Reason = z.string().max(500)
// The size limit the admin pages put on a request body.
const MAX_DOCUMENT_BYTES = 64 * 1024
const Id = z.int().positive()
const AuditLimit = z.int().min(1).max(1000).catch(200)

function invalid(error: z.ZodError): Failure {
  return { ok: false, code: "invalid", problems: error.issues.map(describeIssue) }
}

/** Checks a call's arguments as one object, so a problem names the argument it is in. */
function args<T extends z.ZodRawShape>(shape: T, values: { [K in keyof T]: unknown }) {
  return z.object(shape).safeParse(values)
}

/**
 * The admin operations, for the admin Worker through a service binding; it has no route of its
 * own. Every change takes the actor it is audited under. A change that does not happen, invalid
 * arguments included, comes back as `{ ok: false, code, problems }`: thrown errors lose their
 * shape over RPC. Reads never throw on their arguments: an invalid id finds nothing, and an
 * invalid limit is the default.
 */
export class AdminRpc extends WorkerEntrypoint<Env> {
  /** Every registry entry in rank order with its latest check, and the registry version. */
  async listEntries() {
    return registryView(database(this.env.DB))
  }

  /** One entry with its latest check, or null. */
  async getEntry(id: number) {
    const parsed = Id.safeParse(id)
    return (parsed.success && (await entryView(database(this.env.DB), parsed.data))) || null
  }

  async createEntry(actor: string, input: unknown) {
    const parsed = args({ actor: Actor, input: EntryInputSchema }, { actor, input })
    if (!parsed.success) return invalid(parsed.error)
    return this.#change({ action: "add", input: parsed.data.input }, parsed.data.actor)
  }

  async updateEntry(actor: string, id: number, input: unknown) {
    const parsed = args({ actor: Actor, id: Id, input: EntryInputSchema }, { actor, id, input })
    if (!parsed.success) return invalid(parsed.error)
    return this.#change(
      { action: "edit", id: parsed.data.id, input: parsed.data.input },
      parsed.data.actor,
    )
  }

  async disableEntry(actor: string, id: number, reason: string) {
    const parsed = args({ actor: Actor, id: Id, reason: Reason }, { actor, id, reason })
    if (!parsed.success) return invalid(parsed.error)
    return this.#change(
      { action: "disable", id: parsed.data.id, reason: parsed.data.reason },
      parsed.data.actor,
    )
  }

  async enableEntry(actor: string, id: number) {
    const parsed = args({ actor: Actor, id: Id }, { actor, id })
    if (!parsed.success) return invalid(parsed.error)
    return this.#change({ action: "enable", id: parsed.data.id }, parsed.data.actor)
  }

  async deleteEntry(actor: string, id: number) {
    const parsed = args({ actor: Actor, id: Id }, { actor, id })
    if (!parsed.success) return invalid(parsed.error)
    return this.#change({ action: "delete", id: parsed.data.id }, parsed.data.actor)
  }

  /** Starts a registry check of one entry; its result is recorded by the check, not audited. */
  async recheckEntry(id: number) {
    const parsed = args({ id: Id }, { id })
    if (!parsed.success) return invalid(parsed.error)
    return recheckEntry(this.env, parsed.data.id, Date.now())
  }

  /** The latest audit rows, newest first. */
  async auditLog(limit = 200) {
    return listAudit(database(this.env.DB), AuditLimit.parse(limit))
  }

  /** Stores the `/v1/version` document. */
  async publishVersion(actor: string, document: unknown) {
    const parsed = args({ actor: Actor }, { actor })
    if (!parsed.success) return invalid(parsed.error)
    let json: string | undefined
    try {
      json = JSON.stringify(document)
    } catch {
      // RPC also carries what JSON cannot hold, such as a bigint or a cycle.
      return { ok: false, code: "invalid", problems: ["The document is not JSON."] }
    }
    if (new TextEncoder().encode(json ?? "").length > MAX_DOCUMENT_BYTES) {
      return {
        ok: false,
        code: "invalid",
        problems: [`The document is larger than ${MAX_DOCUMENT_BYTES} bytes.`],
      }
    }
    return publishVersion(database(this.env.DB), document, parsed.data.actor, new Date())
  }

  #change(change: Change, actor: string) {
    return applyChange(database(this.env.DB), change, actor, new Date())
  }
}
