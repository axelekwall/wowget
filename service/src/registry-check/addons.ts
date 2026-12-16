import { Inflate, Unzip, UnzipInflate, type UnzipFile } from "fflate"

import { WowgetError } from "../errors.ts"
import {
  FAMILY_SUFFIXES,
  interfaceMatchesFlavor,
  OWN_SUFFIXES,
  parseInterfaceList,
  parseToc,
  tocSuffixFor,
  type Flavor,
  type Support,
} from "../flavor.ts"

/**
 * An addon folder found in a zip, with the files directly inside it by name. A .toc file maps to
 * its `## Interface` lines, the only ones the check reads; other files map to undefined.
 */
export interface AddonFolder {
  name: string
  files: Map<string, Uint8Array | undefined>
}

/** A zip's entry names, mapped to the `## Interface` lines of .toc files and to undefined for the rest. */
export type ZipFiles = Map<string, Uint8Array | undefined>

/** Splits a zip entry name into safe path segments, or throws on absolute paths and "..". */
function entrySegments(name: string): string[] {
  const normalised = name.replace(/\\/g, "/")
  if (normalised.startsWith("/") || /^[A-Za-z]:/.test(normalised)) {
    throw new WowgetError("zip", `Refusing zip entry with an absolute path: ${name}`)
  }
  const segments = normalised.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.includes("..")) {
    throw new WowgetError("zip", `Refusing zip entry that escapes the target directory: ${name}`)
  }
  return segments
}

/** Limits on what an archive may unpack to; the entry count and unpacked size match the client's. */
export interface ZipLimits {
  maxEntries: number
  maxUnpackedBytes: number
  /** The `## Interface` lines of .toc files are all the contents kept in memory. */
  maxTocBytes: number
  /** The last bytes of the archive are kept to read the central directory from; it must fit in them. */
  maxDirectoryBytes: number
}

export const ZIP_LIMITS: ZipLimits = {
  maxEntries: 50_000,
  maxUnpackedBytes: 1024 * 1024 * 1024,
  maxTocBytes: 1024 * 1024,
  maxDirectoryBytes: 16 * 1024 * 1024,
}

const isToc = (name: string) => name.toLowerCase().endsWith(".toc")

export const formatBytes = (n: number) =>
  n >= 1024 * 1024 && n % (1024 * 1024) === 0
    ? `${n / (1024 * 1024)} MiB`
    : n >= 1024 && n % 1024 === 0
      ? `${n / 1024} KiB`
      : `${n} bytes`

const zipError = (message: string) => new WowgetError("zip", message)
const unreadable = (why: string) => zipError(`Could not read zip: ${why}.`)
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * The error for an entry that puts its sizes in a data descriptor after its data. A streaming
 * reader can only find the end of such an entry by the next signature in the data, so a stored or
 * deflated file that happens to contain one is cut short. The reader then reads the rest of the
 * archive from the bytes it kept for the central directory; this error is for an entry that starts
 * before them. The client reads the central directory and is not affected, so this is a "network"
 * error: the check retries and keeps the entry's last values instead of disabling an addon the
 * client may install.
 */
const descriptorError = (name: string, why: string) =>
  new WowgetError(
    "network",
    `Could not check ${name}: it puts its sizes after its data, and the streaming check could not find where that data ends (${why}).`,
  )

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8)
const u32 = (b: Uint8Array, o: number) =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 2 ** 32

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const directoryError = (limits: ZipLimits) =>
  zipError(
    `Refusing zip: its central directory is larger than the limit of ${formatBytes(limits.maxDirectoryBytes)}.`,
  )

interface DirectoryEntry {
  name: string
  compression: number
  size: number
  originalSize: number
  /** The offset of the entry's local header in the archive. */
  local: number
  nameLength: number
  descriptor: boolean
}

/**
 * The entries of the central directory, read from `tail`, the last bytes of an archive in which
 * `tail` starts at offset `tailStart`. The directory and the end records must fit in the last
 * `limits.maxDirectoryBytes` bytes.
 */
function centralDirectory(
  tail: Uint8Array,
  tailStart: number,
  limits: ZipLimits,
): DirectoryEntry[] {
  let end = tail.length - 22
  while (end >= 0 && u32(tail, end) !== 0x06054b50) {
    if (tail.length - end > 65557) break
    end--
  }
  if (end < 0 || u32(tail, end) !== 0x06054b50) throw unreadable("no end of central directory")
  let count = u16(tail, end + 10)
  let offset = u32(tail, end + 16)
  if (end >= 20 && u32(tail, end - 20) === 0x07064b50) {
    const zip64 = u64(tail, end - 12) - tailStart
    if (zip64 >= 0 && zip64 + 56 <= tail.length && u32(tail, zip64) === 0x06064b50) {
      count = u64(tail, zip64 + 32)
      offset = u64(tail, zip64 + 48)
    }
  }
  if (count > limits.maxEntries) {
    throw zipError(`Refusing zip: it has more than the limit of ${limits.maxEntries} entries.`)
  }
  if (tailStart + tail.length - offset > limits.maxDirectoryBytes || offset < tailStart) {
    throw directoryError(limits)
  }
  offset -= tailStart
  const entries: DirectoryEntry[] = []
  for (let i = 0; i < count; i++) {
    if (offset + 46 > tail.length || u32(tail, offset) !== 0x02014b50)
      throw unreadable("bad central directory")
    const flags = u16(tail, offset + 8)
    const nameLength = u16(tail, offset + 28)
    const extraLength = u16(tail, offset + 30)
    const nameBytes = tail.subarray(offset + 46, offset + 46 + nameLength)
    const name =
      flags & 0x800 ? new TextDecoder().decode(nameBytes) : String.fromCharCode(...nameBytes)
    let size = u32(tail, offset + 20)
    let originalSize = u32(tail, offset + 24)
    let local = u32(tail, offset + 42)
    // Sizes and offsets that do not fit in 32 bits are in the zip64 extra field, in this order.
    const extra = tail.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength)
    for (let e = 0; e + 4 <= extra.length; e += 4 + u16(extra, e + 2)) {
      if (u16(extra, e) !== 1) continue
      let field = e + 4
      const next = () => {
        const value = u64(extra, field)
        field += 8
        return value
      }
      if (originalSize === 0xffffffff) originalSize = next()
      if (size === 0xffffffff) size = next()
      if (local === 0xffffffff) local = next()
      break
    }
    const descriptor = (flags & 8) !== 0
    entries.push({
      name,
      compression: u16(tail, offset + 10),
      size,
      originalSize,
      local,
      nameLength,
      descriptor,
    })
    offset += 46 + nameLength + extraLength + u16(tail, offset + 32)
  }
  return entries
}

const INTERFACE = [...new TextEncoder().encode("interface")]
const isSpace = (b: number) => b === 0x20 || (b >= 0x09 && b <= 0x0d)

/**
 * Whether a line starting with `bytes` can hold an `## Interface` field, or undefined while its
 * start does not show it yet. Decided on the raw bytes, without decoding, since a .toc can have
 * millions of lines.
 */
function interfaceLine(bytes: Uint8Array, length: number, first: boolean): boolean | undefined {
  let i = 0
  if (first && bytes[0] === 0xef) {
    for (const b of [0xef, 0xbb, 0xbf]) {
      if (i >= length) return undefined
      if (bytes[i++] !== b) return false
    }
  }
  for (let hashes = 0; hashes < 2; hashes++) {
    if (i >= length) return undefined
    if (bytes[i++] !== 0x23) return false
  }
  while (i < length && isSpace(bytes[i]!)) i++
  if (i >= length) return length > 64 ? false : undefined
  for (const b of INTERFACE) {
    if (i >= length) return undefined
    if ((bytes[i++]! | 0x20) !== b) return false
  }
  return true
}

/**
 * Collects the lines of a .toc file that can hold an `## Interface` field, as its data streams
 * past. Some addons keep megabytes of data in other metadata lines, so the rest is dropped.
 */
class TocLines {
  private readonly lines: Uint8Array[] = []
  /** The start of the current line, until it shows whether the line is kept; never past 80 bytes. */
  private readonly pending = new Uint8Array(128)
  private pendingLength = 0
  private state: "start" | "keep" | "drop" = "start"
  private first = true
  kept = 0

  push(data: Uint8Array) {
    let i = 0
    while (i < data.length) {
      if (this.state === "start") {
        const b = data[i++]!
        // Most lines are decided by their first byte.
        if (this.pendingLength === 0 && b !== 0x23 && !(this.first && b === 0xef)) {
          if (b === 10) this.newLine()
          else this.state = "drop"
          continue
        }
        this.pending[this.pendingLength++] = b
        const keep =
          interfaceLine(this.pending, this.pendingLength, this.first) ??
          (b === 10 ? false : undefined)
        if (keep === undefined) continue
        if (keep) this.keep(this.pending.slice(0, this.pendingLength))
        this.pendingLength = 0
        this.state = keep ? "keep" : "drop"
        if (b === 10) this.newLine()
        continue
      }
      const newline = data.indexOf(10, i)
      const end = newline < 0 ? data.length : newline + 1
      if (this.state === "keep") this.keep(data.slice(i, end))
      i = end
      if (newline >= 0) this.newLine()
    }
  }

  end(): Uint8Array {
    if (this.state === "start" && interfaceLine(this.pending, this.pendingLength, this.first)) {
      this.keep(this.pending.slice(0, this.pendingLength))
    }
    return concat(this.lines.length ? this.lines : [new Uint8Array(0)])
  }

  private keep(bytes: Uint8Array) {
    this.lines.push(bytes)
    this.kept += bytes.length
  }

  private newLine() {
    this.state = "start"
    this.first = false
  }
}

/** An entry as the stream of local headers shows it. */
interface StreamEntry {
  name: string
  compression: number
  /** From the local header; undefined when the sizes are in a data descriptor. */
  size?: number
  originalSize?: number
  /** The bytes it unpacked to. */
  length: number
  done: boolean
  /** For a .toc file, its `## Interface` lines once it is done. */
  toc?: Uint8Array
}

/** Where the stream lost track of the entries: the entry whose end it guessed, and why it failed. */
interface Lost {
  index: number
  name: string
  why: string
  /** How far into the archive the stream had read when it failed; the entry starts before. */
  position: number
}

/**
 * Follows the local headers through the raw archive to record where each entry starts, so the
 * central directory's offsets can be checked against them. It stops at the first entry whose
 * compressed size it cannot read from its header (a data descriptor or zip64 sizes), or at
 * anything that is not a local header.
 */
class LocalOffsets {
  readonly offsets: number[] = []
  private readonly header = new Uint8Array(30)
  private headerLength = 0
  /** Where the next local header is expected. */
  private next = 0
  private position = 0
  private stopped = false

  push(chunk: Uint8Array) {
    let i = 0
    while (!this.stopped && i < chunk.length) {
      if (this.position + i < this.next) {
        i = Math.min(chunk.length, this.next - this.position)
        continue
      }
      const take = Math.min(30 - this.headerLength, chunk.length - i)
      this.header.set(chunk.subarray(i, i + take), this.headerLength)
      this.headerLength += take
      i += take
      if (this.headerLength < 30) break
      this.headerLength = 0
      const h = this.header
      if (u32(h, 0) !== 0x04034b50) {
        this.stopped = true
        break
      }
      this.offsets.push(this.next)
      const size = u32(h, 18)
      if (u16(h, 6) & 8 || size === 0xffffffff) this.stopped = true
      this.next += 30 + u16(h, 26) + u16(h, 28) + size
    }
    this.position += chunk.length
  }
}

/** The input is fed to the unzipper in pieces this large, so one piece inflates to about a megabyte at most. */
const PIECE = 1024

/**
 * Reads a zip as a stream of chunks, holding only the `## Interface` lines of .toc files and the
 * last bytes of the archive, so its memory does not grow with the archive. Every entry is inflated,
 * to check that it can be read. Once the stream ends, the entries are compared with the central
 * directory, which the client reads, so both see the same files.
 *
 * The stream finds the end of an entry with a data descriptor by the next signature, which its data
 * can contain. When it loses track that way, it stops, and the entries from the one whose end it
 * guessed onward are read from the kept last bytes, at the offsets and sizes the central directory
 * gives, as the client reads them.
 *
 * Throws a "zip" error when the archive cannot be read, has more entries or unpacks to more than
 * `limits`, an entry unpacks to more or less than it declares, or the local headers and the central
 * directory disagree.
 */
export class ZipReader {
  readonly files: ZipFiles = new Map()
  private readonly entries: StreamEntry[] = []
  private readonly unzip: Unzip
  private readonly tail: Uint8Array[] = []
  private readonly locals = new LocalOffsets()
  private tailLength = 0
  private total = 0
  private unpacked = 0
  private declaredUnpacked = 0
  private tocBytes = 0
  /** What the entries' names would take in a central directory, which must fit the limit too. */
  private directoryBytes = 0
  private error: unknown
  /** The index of the last entry with a data descriptor the stream has started. */
  private lastDescriptor: number | undefined
  private lost: Lost | undefined
  private readonly countedErrors = new WeakSet<object>()

  private readonly limits: ZipLimits

  constructor(limits: ZipLimits = ZIP_LIMITS) {
    this.limits = limits
    this.unzip = new Unzip((file) => this.onFile(file))
    this.unzip.register(UnzipInflate)
  }

  /** Reads the next chunk of the archive. Throws as soon as the archive breaks a limit. */
  push(chunk: Uint8Array): void {
    this.total += chunk.length
    this.locals.push(chunk)
    this.tail.push(chunk)
    this.tailLength += chunk.length
    while (this.tailLength - this.tail[0]!.length >= this.limits.maxDirectoryBytes) {
      this.tailLength -= this.tail.shift()!.length
    }
    // Once the entry the stream lost track at is out of the kept bytes, it can no longer be read.
    if (this.lost && this.total - this.tailLength > this.lost.position) throw this.lostError()
    for (let i = 0; i < chunk.length; i += PIECE) this.feed(chunk.subarray(i, i + PIECE), false)
  }

  /** Ends the archive and returns its entry names, mapped to the `## Interface` lines for .toc files. */
  end(): ZipFiles {
    this.feed(new Uint8Array(0), true)
    const tail = concat(this.tail)
    this.tail.length = 0
    const tailStart = this.total - tail.length
    const directory = centralDirectory(tail, tailStart, this.limits).sort(
      (a, b) => a.local - b.local,
    )
    const compared = this.lost?.index ?? Math.max(directory.length, this.entries.length)
    for (let i = 0; i < compared; i++) {
      const listed = directory[i]
      const read = this.entries[i]
      const previous = directory[i - 1]
      // The client follows the directory's offsets; one pointing anywhere but at the local header
      // the stream read could show it a header hidden in another entry's data or extra field.
      const offset = this.locals.offsets[i]
      if (listed && offset !== undefined && listed.local !== offset) {
        throw zipError(
          `Refusing zip: its central directory points ${listed.name} at another place than its local header.`,
        )
      }
      // Past where the local headers could be followed, entries must at least not overlap.
      if (listed && previous && offset === undefined) {
        const previousEnd =
          previous.local + 30 + previous.nameLength + previous.size + (previous.descriptor ? 12 : 0)
        if (listed.local < previousEnd) {
          throw zipError(
            `Refusing zip: ${listed.name} overlaps ${previous.name} in its central directory.`,
          )
        }
      }
      const agree =
        listed &&
        read &&
        read.done &&
        listed.name === read.name &&
        listed.compression === read.compression &&
        listed.originalSize === read.length &&
        (read.size === undefined ||
          (read.size === listed.size && read.originalSize === listed.originalSize))
      if (agree) continue
      const name = (listed ?? read)!.name
      if (listed?.descriptor || (read && read.size === undefined)) {
        // A stored entry the stream cut short at a signature in its data ends without an error.
        this.lost = {
          index: i,
          name,
          why: "its local entry and central directory disagree",
          position: this.total,
        }
        break
      }
      throw zipError(
        `Refusing zip: its local headers and central directory disagree about ${name}.`,
      )
    }
    if (this.lost) this.readFromTail(directory, tail, tailStart)
    return this.files
  }

  /**
   * Reads the entries from the one the stream lost track at onward out of the kept last bytes,
   * where the central directory says they are, and puts them in place of what the stream found.
   */
  private readFromTail(directory: DirectoryEntry[], tail: Uint8Array, tailStart: number) {
    const { index } = this.lost!
    if (!directory[index] || directory[index].local < tailStart) throw this.lostError()
    const kept = this.entries.slice(0, index)
    this.files.clear()
    this.unpacked = 0
    this.tocBytes = 0
    for (const entry of kept) {
      this.files.set(entry.name, entry.toc)
      this.unpacked += entry.length
      this.tocBytes += entry.toc?.length ?? 0
    }
    let previous: { name: string; end: number } | undefined
    for (const listed of directory.slice(index)) {
      const { name } = listed
      if (previous && listed.local < previous.end) {
        throw zipError(`Refusing zip: ${name} overlaps ${previous.name} in its central directory.`)
      }
      const at = listed.local - tailStart
      if (at + 30 > tail.length || u32(tail, at) !== 0x04034b50) {
        throw unreadable(`the central directory points ${name} at no local header`)
      }
      const start = at + 30 + u16(tail, at + 26) + u16(tail, at + 28)
      const end = start + listed.size
      if (end > tail.length) throw unreadable(`${name} runs past the end of the archive`)
      if (listed.compression !== 0 && listed.compression !== 8) {
        throw unreadable(`${name} uses unsupported compression ${listed.compression}`)
      }
      this.files.set(name, this.inflateEntry(listed, tail.subarray(start, end)))
      previous = { name, end: tailStart + end + (listed.descriptor ? 12 : 0) }
    }
  }

  /** Inflates one entry the central directory delimits; returns its `## Interface` lines for a .toc file. */
  private inflateEntry(listed: DirectoryEntry, data: Uint8Array): Uint8Array | undefined {
    const { name, originalSize } = listed
    const lines = isToc(name) ? new TocLines() : undefined
    let length = 0
    const take = (chunk: Uint8Array) => {
      length += chunk.length
      if (length > originalSize) {
        throw zipError(
          `Refusing zip: ${name} unpacks to more than the ${originalSize} bytes it declares.`,
        )
      }
      this.unpacked += chunk.length
      if (this.unpacked > this.limits.maxUnpackedBytes) throw this.unpackedError()
      if (lines) this.keepToc(lines, () => lines.push(chunk))
    }
    try {
      const inflater = listed.compression === 8 ? new Inflate((chunk) => take(chunk)) : undefined
      for (let i = 0; i < data.length; i += PIECE) {
        const piece = data.subarray(i, i + PIECE)
        if (inflater) inflater.push(piece, i + PIECE >= data.length)
        else take(piece)
      }
    } catch (err) {
      if (err instanceof WowgetError) throw err
      throw unreadable(`${name}: ${messageOf(err)}`)
    }
    if (length < originalSize) {
      throw zipError(
        `Refusing zip: ${name} unpacks to less than the ${originalSize} bytes it declares.`,
      )
    }
    if (!lines) return undefined
    let toc: Uint8Array | undefined
    this.keepToc(lines, () => (toc = lines.end()))
    return toc
  }

  /** Runs `step` on a .toc file's lines and counts what it kept against the limit. */
  private keepToc(lines: TocLines, step: () => void) {
    const before = lines.kept
    step()
    this.tocBytes += lines.kept - before
    if (this.tocBytes > this.limits.maxTocBytes) throw this.counted(this.tocError())
  }

  /**
   * Marks a limit on what the stream really read: entries, names, and bytes inflated. A wrong guess
   * at where an entry ends adds at most one entry, so going over these limits stands.
   */
  private counted(err: WowgetError) {
    this.countedErrors.add(err)
    return err
  }

  private feed(piece: Uint8Array, final: boolean) {
    if (this.lost) return
    try {
      this.unzip.push(piece, final)
    } catch (err) {
      this.fail(this.entries.at(-1), err)
    }
    if (this.error) throw this.error
  }

  /**
   * Records an error the stream raised. After an entry with a data descriptor, any other error may
   * come from a wrong guess at where that entry ends: the stream stops, and the end of the archive
   * decides.
   */
  private fail(entry: StreamEntry | undefined, err: unknown) {
    if (this.error || this.lost) return
    if (this.lastDescriptor !== undefined && !this.countedErrors.has(err as object)) {
      const index = this.lastDescriptor
      const { name } = this.entries[index]!
      const why = entry && entry.name !== name ? `${entry.name}: ${messageOf(err)}` : messageOf(err)
      this.lost = { index, name, why, position: this.total }
      return
    }
    this.error =
      err instanceof WowgetError
        ? err
        : unreadable(entry ? `${entry.name}: ${messageOf(err)}` : messageOf(err))
  }

  private lostError() {
    return descriptorError(this.lost!.name, this.lost!.why)
  }

  private onFile(file: UnzipFile) {
    if (this.error || this.lost) return
    const { name, compression } = file
    const entry: StreamEntry = { name, compression, length: 0, done: false }
    try {
      if (this.entries.length >= this.limits.maxEntries) {
        throw this.counted(
          zipError(
            `Refusing zip: it has more than the limit of ${this.limits.maxEntries} entries.`,
          ),
        )
      }
      if (compression !== 0 && compression !== 8) {
        throw unreadable(`${name} uses unsupported compression ${compression}`)
      }
      this.directoryBytes += 46 + name.length
      if (this.directoryBytes > this.limits.maxDirectoryBytes) {
        throw this.counted(directoryError(this.limits))
      }
      const toc = isToc(name)
      if (file.originalSize !== undefined) {
        entry.size = file.size
        entry.originalSize = file.originalSize
        // Declared sizes refuse an archive before its data is read; actual bytes are counted below.
        this.declaredUnpacked += file.originalSize
        if (this.declaredUnpacked > this.limits.maxUnpackedBytes) throw this.unpackedError()
      }
      this.entries.push(entry)
      if (entry.size === undefined) this.lastDescriptor = this.entries.length - 1
      this.files.set(name, undefined)
      const lines = toc ? new TocLines() : undefined
      file.ondata = (err, data, final) => {
        if (this.error || this.lost) return
        try {
          if (err) throw err
          entry.length += data.length
          if (entry.originalSize !== undefined && entry.length > entry.originalSize) {
            throw zipError(
              `Refusing zip: ${name} unpacks to more than the ${entry.originalSize} bytes it declares.`,
            )
          }
          this.unpacked += data.length
          if (this.unpacked > this.limits.maxUnpackedBytes) throw this.counted(this.unpackedError())
          if (lines) {
            this.keepToc(lines, () => {
              lines.push(data)
              if (final) entry.toc = lines.end()
            })
            if (final) this.files.set(name, entry.toc)
          }
          if (final) entry.done = true
        } catch (e) {
          this.fail(entry, e)
        }
      }
      file.start()
    } catch (err) {
      this.fail(entry, err)
    }
  }

  private unpackedError() {
    return zipError(
      `Refusing zip: it unpacks to more than the limit of ${formatBytes(this.limits.maxUnpackedBytes)}.`,
    )
  }

  private tocError() {
    return zipError(
      `Refusing zip: its .toc files unpack to more than the limit of ${formatBytes(this.limits.maxTocBytes)}.`,
    )
  }
}

/** Reads a zip held in memory; see {@link ZipReader}. */
export function readZip(bytes: Uint8Array, limits: ZipLimits = ZIP_LIMITS): ZipFiles {
  const reader = new ZipReader(limits)
  reader.push(bytes)
  return reader.end()
}

/** The zip as a directory tree: file contents (.toc files only) and directories by "/"-joined path. */
interface Tree {
  files: Map<string, Uint8Array | undefined>
  dirs: Set<string>
}

/** Arranges the entries into a tree. Every entry is checked before any is used. */
function readTree(files: ZipFiles): Tree {
  const plan = [...files].map(([name, data]) => ({
    segments: entrySegments(name),
    isDir: name.endsWith("/") || name.endsWith("\\"),
    data,
  }))
  const tree: Tree = { files: new Map(), dirs: new Set() }
  for (const { segments, isDir, data } of plan) {
    if (segments.length === 0) continue
    for (let i = 1; i < segments.length; i++) tree.dirs.add(segments.slice(0, i).join("/"))
    if (isDir) tree.dirs.add(segments.join("/"))
    else tree.files.set(segments.join("/"), data)
  }
  return tree
}

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1)

function subdirectories(tree: Tree, dir: string): string[] {
  return [...tree.dirs]
    .filter((d) => parentOf(d) === dir)
    .map(baseOf)
    .filter((name) => name !== "__MACOSX" && !name.startsWith("."))
    .sort()
}

function filesIn(tree: Tree, dir: string): Map<string, Uint8Array | undefined> {
  const out = new Map<string, Uint8Array | undefined>()
  for (const [path, data] of tree.files) {
    if (parentOf(path) === dir && !tree.dirs.has(path)) out.set(baseOf(path), data)
  }
  return out
}

const hasOwnToc = (name: string, files: Map<string, Uint8Array | undefined>) =>
  [...files.keys()].some((file) => tocSuffixFor(file, name) !== undefined)

/**
 * Finds the addon folders in a zip: those at the top level, or, when the top level is a single
 * directory that is not an addon folder, those one level below it.
 */
export function extractAddons(zip: Uint8Array | ZipFiles, limits?: ZipLimits): AddonFolder[] {
  const tree = readTree(zip instanceof Uint8Array ? readZip(zip, limits) : zip)
  const collect = (dir: string) => {
    const found: AddonFolder[] = []
    for (const name of subdirectories(tree, dir)) {
      const files = filesIn(tree, dir ? `${dir}/${name}` : name)
      if (hasOwnToc(name, files)) found.push({ name, files })
    }
    return found
  }

  let folders = collect("")
  if (folders.length === 0) {
    const top = subdirectories(tree, "")
    if (top.length === 1) folders = collect(top[0]!)
  }
  if (folders.length === 0) {
    throw new WowgetError(
      "zip",
      "The zip contains no addon folder (a directory with a matching .toc file).",
    )
  }
  return folders
}

const sameSuffix = (list: string[], suffix: string) =>
  list.some((s) => s.toLowerCase() === suffix.toLowerCase())

/**
 * A TOC with the flavor's own suffix means yes. A family-suffixed or unsuffixed TOC, and each
 * `## Interface-<Suffix>:` line, counts by its interface list: yes when a number is in the
 * flavor's range, no when every list is entirely outside it, unknown otherwise.
 */
export function folderSupportsFlavor(folder: AddonFolder, flavor: Flavor): Support {
  const tocs = [...folder.files]
    .map(([file, data]) => ({ data, suffix: tocSuffixFor(file, folder.name) }))
    .filter(
      (t): t is { data: Uint8Array; suffix: string } =>
        t.suffix !== undefined && t.data !== undefined,
    )
  if (tocs.length === 0) return "unknown"
  const own = OWN_SUFFIXES[flavor]
  const family = FAMILY_SUFFIXES[flavor]
  if (tocs.some((t) => sameSuffix(own, t.suffix))) return "yes"

  const lists: number[][] = []
  for (const { data, suffix } of tocs) {
    if (suffix !== "" && !sameSuffix(family, suffix)) continue
    const toc = parseToc(new TextDecoder().decode(data))
    lists.push(toc.interface)
    for (const [key, value] of Object.entries(toc.fields)) {
      const typed = /^interface-(.+)$/i.exec(key)
      if (!typed) continue
      const parsed = parseInterfaceList(value)
      if (sameSuffix(own, typed[1]!) && parsed.length) return "yes"
      if (sameSuffix(family, typed[1]!)) lists.push(parsed)
    }
  }

  let result: Support = "no"
  for (const list of lists) {
    if (list.length === 0) {
      result = "unknown"
      continue
    }
    const matches = list.map((n) => interfaceMatchesFlavor(n, flavor))
    if (matches.includes("yes")) return "yes"
    if (matches.includes("unknown")) result = "unknown"
  }
  return result
}
