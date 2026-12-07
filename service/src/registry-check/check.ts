import { WowgetError } from "../errors.ts"
import { FLAVORS, type Flavor } from "../flavor.ts"
import type { FetchFn, Http } from "../http.ts"
import type { RegistryEntry } from "../registry.ts"
import { githubSource } from "../sources/github.ts"
import { parseSource } from "../sources/parse.ts"
import type { Resolved, Source } from "../sources/types.ts"
import { wowiSource } from "../sources/wowi.ts"
import { extractAddons, folderSupportsFlavor, type AddonFolder } from "./addons.ts"
import { downloadZip } from "./download.ts"

export interface FlavorResult {
  flavor: Flavor
  /** Folder names when `add` would install on this flavor; undefined when it would not. */
  folders?: string[]
  reason?: string
}

export interface EntryReport {
  name: string
  results: FlavorResult[]
  supported: Flavor[]
  folders: string[]
  mismatches: string[]
  /** The name the source suggests on `add`, from the first flavor that resolved. */
  defaultName?: string
}

export interface CheckDeps {
  /** For the source metadata. */
  http: Http
  /** For the zip downloads; defaults to the global fetch. */
  fetch?: FetchFn
}

function sourceFor(raw: string): Source {
  const spec = parseSource(raw)
  if (spec.kind === "github") return githubSource(spec)
  if (spec.kind === "wowi") return wowiSource(spec)
  throw new WowgetError("source", "url: sources are not allowed in the registry")
}

function sameSet(a: string[], b: string[]): boolean {
  const left = new Set(a.map((s) => s.toLowerCase()))
  const right = new Set(b.map((s) => s.toLowerCase()))
  return left.size === right.size && [...left].every((s) => right.has(s))
}

/** Resolves and inspects `entry` on every flavor the way the client's `add` would install it. */
export async function checkEntry(entry: RegistryEntry, deps: CheckDeps): Promise<EntryReport> {
  const source = sourceFor(entry.source)
  // Several flavors often resolve to the same zip; download and read each one once.
  const extracted = new Map<string, Promise<AddonFolder[]>>()
  const extract = (resolved: Resolved) => {
    let pending = extracted.get(resolved.downloadUrl)
    if (!pending) {
      pending = downloadZip(resolved, deps.fetch).then(extractAddons)
      extracted.set(resolved.downloadUrl, pending)
    }
    return pending
  }

  const results: FlavorResult[] = []
  let defaultName: string | undefined
  for (const flavor of FLAVORS) {
    let resolved: Resolved
    let folders: AddonFolder[]
    try {
      resolved = await source.resolve({ flavor, prerelease: false, http: deps.http })
      defaultName ??= resolved.defaultName
      folders = await extract(resolved)
    } catch (err) {
      if (
        err instanceof WowgetError &&
        (err.code === "flavor" || err.code === "source" || err.code === "zip")
      ) {
        results.push({ flavor, reason: err.message })
        continue
      }
      throw err
    }
    // Same rule as the client's installer without --force: every folder must clearly support the flavor.
    let reason: string | undefined
    if (!resolved.flavorVerified) {
      for (const folder of folders) {
        const support = folderSupportsFlavor(folder, flavor)
        if (support !== "yes") {
          reason = `${folder.name}: TOC support is "${support}"`
          break
        }
      }
    }
    results.push(reason ? { flavor, reason } : { flavor, folders: folders.map((f) => f.name) })
  }

  const supported = results.filter((r) => r.folders).map((r) => r.flavor)
  const folders = [...new Set(results.flatMap((r) => r.folders ?? []))].sort((a, b) =>
    a.localeCompare(b),
  )
  const mismatches: string[] = []
  const report = {
    name: entry.name,
    results,
    supported,
    folders,
    mismatches,
    ...(defaultName ? { defaultName } : {}),
  }
  if (entry.disabled !== undefined) {
    if (supported.length) mismatches.push(`is disabled, but installs on ${supported.join(", ")}`)
    return report
  }
  if (supported.length === 0) mismatches.push("installs on no flavor")
  for (const flavor of entry.flavors) {
    const result = results.find((r) => r.flavor === flavor)!
    if (!result.folders)
      mismatches.push(`lists ${flavor}, which does not install: ${result.reason}`)
  }
  for (const flavor of supported) {
    if (!entry.flavors.includes(flavor))
      mismatches.push(`installs on ${flavor}, which is not listed`)
  }
  if (supported.length && !sameSet(entry.folders, folders)) {
    mismatches.push(
      `lists folders ${JSON.stringify(entry.folders)}, installs ${JSON.stringify(folders)}`,
    )
  }
  return report
}

/** The `disabled` value for an entry that installs on no flavor: the date and the first reason. */
export function disabledReason(report: EntryReport, date: string): string {
  const first = report.results.find((r) => r.reason)?.reason ?? ""
  const reason = first.replace(/\s+/g, " ").trim()
  return `installs on no flavor (checked ${date})${reason ? `: ${reason.length > 160 ? `${reason.slice(0, 159)}…` : reason}` : ""}`
}

/** Runs `fn` over `items` with at most `limit` calls in flight, keeping the input order. */
export async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = Array.from({ length: items.length })
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  })
  await Promise.all(workers)
  return out
}
