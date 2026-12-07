import { WowgetError } from "../errors.ts"

export type SourceSpec =
  | { kind: "github"; raw: string; owner: string; repo: string }
  | { kind: "wowi"; raw: string; id: string }
  | { kind: "url"; raw: string; url: string }

const SUPPORTED = 'supported forms are "github:owner/repo", "wowi:<id>" and "url:https://..."'

export function parseSource(raw: string): SourceSpec {
  const colon = raw.indexOf(":")
  const kind = colon === -1 ? "" : raw.slice(0, colon)
  const rest = colon === -1 ? "" : raw.slice(colon + 1)

  if (kind === "github") {
    const match = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/.exec(rest)
    if (!match || match[2] === "." || match[2] === "..") {
      throw new WowgetError(
        "source",
        `Invalid GitHub source "${raw}"; expected "github:owner/repo".`,
      )
    }
    return { kind: "github", raw, owner: match[1]!, repo: match[2]! }
  }

  if (kind === "wowi") {
    if (!/^[1-9][0-9]*$/.test(rest)) {
      throw new WowgetError(
        "source",
        `Invalid WoWInterface source "${raw}"; expected "wowi:<id>" with a numeric id.`,
      )
    }
    return { kind: "wowi", raw, id: rest }
  }

  if (kind === "url") {
    let url: URL
    try {
      url = new URL(rest)
    } catch {
      throw new WowgetError("source", `Invalid URL source "${raw}"; expected "url:https://...".`)
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new WowgetError(
        "source",
        `Invalid URL source "${raw}"; only http and https URLs are supported.`,
      )
    }
    return { kind: "url", raw, url: url.href }
  }

  throw new WowgetError("source", `Unknown source "${raw}"; ${SUPPORTED}.`)
}

/** Decodes a URL path segment, keeping it as is when it has a malformed escape. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** The client's name on `add` when none is given: the repo name, or the URL's last path segment without ".zip". */
export function defaultAddonName(spec: SourceSpec): string {
  if (spec.kind === "github") return spec.repo
  if (spec.kind === "wowi") return `wowi-${spec.id}`
  const url = new URL(spec.url)
  const segments = url.pathname.split("/").filter(Boolean)
  const last = segments.length ? decodeSegment(segments[segments.length - 1]!) : ""
  const name = last.replace(/\.zip$/i, "")
  return name || url.hostname
}
