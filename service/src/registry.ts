import { asc, inArray } from "drizzle-orm"

import { type Database, schema } from "./db/index.ts"
import { FLAVORS, isFlavor, type Flavor } from "./flavor.ts"
import { parseSource } from "./sources/parse.ts"

/** One curated addon of the registry. */
export interface RegistryEntry {
  name: string
  source: string
  flavors: Flavor[]
  folders: string[]
  aliases: string[]
  description?: string
  /** Why the entry is switched off: its source installs on no flavor. */
  disabled?: string
}

export interface ParsedRegistry {
  entries: RegistryEntry[]
  /** Why entries were rejected or keys were unknown; only collected in strict mode. */
  problems: string[]
}

const ENTRY_KEYS = ["name", "source", "flavors", "folders", "aliases", "description", "disabled"]

/** Lower-cased with everything but letters and digits removed, for comparing names and queries. */
export function normaliseName(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
}

function addonNameProblem(name: string): string | undefined {
  if (name.trim() === "") return "must not be blank"
  if (name.trim() === "." || name.trim() === "..") return 'must not be "." or ".."'
  return undefined
}

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  )
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === ""))
    return undefined
  return value as string[]
}

/** Validates one `[[addon]]` table, returning the entry or what is wrong with it. */
function parseEntry(raw: unknown, strict: boolean): RegistryEntry | string[] {
  if (!isTable(raw)) return ["must be a table"]
  const problems: string[] = []
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!ENTRY_KEYS.includes(key)) problems.push(`unknown key "${key}"`)
    }
  }

  const name = raw.name
  if (typeof name !== "string" || name === "") problems.push("name must be a non-empty string")
  else {
    const nameProblem = addonNameProblem(name)
    if (nameProblem) problems.push(`name "${name}" ${nameProblem}`)
    if (normaliseName(name) === "") problems.push(`name "${name}" has no letters or digits`)
  }

  const source = raw.source
  if (typeof source !== "string" || source === "")
    problems.push("source must be a non-empty string")
  else {
    try {
      if (parseSource(source).kind === "url")
        problems.push("url: sources are not allowed in the registry")
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err))
    }
  }

  const flavors = stringList(raw.flavors)
  if (!flavors || flavors.length === 0)
    problems.push("flavors must be a non-empty array of flavor names")
  else {
    for (const f of flavors) {
      if (!isFlavor(f)) problems.push(`flavor "${f}" is not one of ${FLAVORS.join(", ")}`)
    }
    if (new Set(flavors).size !== flavors.length) problems.push("flavors lists a flavor twice")
  }

  const folders = stringList(raw.folders)
  if (!folders || folders.length === 0)
    problems.push("folders must be a non-empty array of folder names")

  const aliases = raw.aliases === undefined ? [] : stringList(raw.aliases)
  if (!aliases) problems.push("aliases must be an array of non-empty strings")
  else if (aliases.some((a) => normaliseName(a) === ""))
    problems.push("every alias needs a letter or digit")

  if (
    raw.description !== undefined &&
    (typeof raw.description !== "string" || raw.description.includes("\n"))
  ) {
    problems.push("description must be a one-line string")
  }
  if (
    raw.disabled !== undefined &&
    (typeof raw.disabled !== "string" || raw.disabled === "" || raw.disabled.includes("\n"))
  ) {
    problems.push("disabled must be a non-empty one-line string")
  }

  if (problems.length) return problems
  const entry: RegistryEntry = {
    name: name as string,
    source: source as string,
    flavors: flavors as Flavor[],
    folders: folders!,
    aliases: aliases!,
  }
  if (typeof raw.description === "string" && raw.description !== "")
    entry.description = raw.description
  if (typeof raw.disabled === "string") entry.disabled = raw.disabled
  return entry
}

/**
 * Validates registry data shaped as `{ addon: [ ... ] }`. Strict mode reports every problem;
 * otherwise invalid entries are dropped and unknown keys ignored.
 */
export function parseRegistry(data: unknown, options: { strict?: boolean } = {}): ParsedRegistry {
  const strict = options.strict ?? false
  if (!isTable(data) || !Array.isArray(data.addon ?? [])) {
    throw new Error("The addon registry must be a list of [[addon]] tables.")
  }

  const problems: string[] = []
  if (strict) {
    for (const key of Object.keys(data)) {
      if (key !== "addon") problems.push(`unknown top-level key "${key}"`)
    }
  }
  const entries: RegistryEntry[] = []
  const owners = new Map<string, string>()
  ;((data.addon ?? []) as unknown[]).forEach((raw, i) => {
    const label =
      isTable(raw) && typeof raw.name === "string"
        ? `addon #${i + 1} (${raw.name})`
        : `addon #${i + 1}`
    const parsed = parseEntry(raw, strict)
    if (Array.isArray(parsed)) {
      if (strict) problems.push(...parsed.map((p) => `${label}: ${p}`))
      return
    }
    // Names and aliases share one namespace, since bare-name add looks up both.
    const keys = [...new Set([parsed.name, ...parsed.aliases].map(normaliseName))]
    const clash = keys.find((k) => owners.has(k))
    if (clash) {
      if (strict) problems.push(`${label}: "${clash}" is already used by ${owners.get(clash)}`)
      return
    }
    for (const k of keys) owners.set(k, parsed.name)
    entries.push(parsed)
  })
  return { entries, problems }
}

/** The JSON `/v1/registry` serves; absent fields as null or []. */
export interface RegistryDocument {
  version: number
  updatedAt: string | null
  addons: {
    name: string
    aliases: string[]
    source: string
    flavors: Flavor[]
    folders: string[]
    description: string | null
    disabled: string | null
  }[]
}

/** The registry as D1 holds it: entries in rank order, and its version. */
export interface Registry {
  version: number
  updatedAt: string | null
  entries: RegistryEntry[]
}

export async function loadRegistry(db: Database): Promise<Registry> {
  const { registryAddons, registryMeta } = schema
  const [rows, meta] = await db.batch([
    db
      .select({
        name: registryAddons.name,
        source: registryAddons.source,
        aliases: registryAddons.aliases,
        flavors: registryAddons.flavors,
        folders: registryAddons.folders,
        description: registryAddons.description,
        disabled: registryAddons.disabled,
      })
      .from(registryAddons)
      .orderBy(asc(registryAddons.rank), asc(registryAddons.id)),
    db
      .select({ key: registryMeta.key, value: registryMeta.value })
      .from(registryMeta)
      .where(inArray(registryMeta.key, ["version", "updated_at"])),
  ])
  const values = new Map(meta.map((r) => [r.key, r.value]))
  const entries = rows.map((r) => {
    const entry: RegistryEntry = {
      name: r.name,
      source: r.source,
      flavors: JSON.parse(r.flavors) as Flavor[],
      folders: JSON.parse(r.folders) as string[],
      aliases: JSON.parse(r.aliases) as string[],
    }
    if (r.description) entry.description = r.description
    if (r.disabled !== null) entry.disabled = r.disabled
    return entry
  })
  return {
    version: Number(values.get("version") ?? 0),
    updatedAt: values.get("updated_at") ?? null,
    entries,
  }
}

export function registryDocument(registry: Registry): RegistryDocument {
  return {
    version: registry.version,
    updatedAt: registry.updatedAt,
    addons: registry.entries.map((e) => ({
      name: e.name,
      aliases: e.aliases,
      source: e.source,
      flavors: e.flavors,
      folders: e.folders,
      description: e.description ?? null,
      disabled: e.disabled ?? null,
    })),
  }
}

/** The ETag of a registry version. */
export function registryEtag(version: number): string {
  return `"${version}"`
}
