// One JSON value while its text arrives: read as reactive values that grow with it, and written a piece at a time.
// A sequence of values is an array arriving an element at a time

import { r, isReactive, type Read, type Write } from "../reactive/index.mts"

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

//#region Reading

/**
 * A JSON value as its text arrives: a string, array or object is a reactive value that grows with it, and the rest
 * arrive whole. An object gains its properties one at a time, so each is missing until its value starts, and a
 * string is only as much of itself as has arrived, so it's any string (as `"tool"` is on its way to `"tool-result"`)
 * until it's complete or checked
 */
export type Parsed<T extends Json = Json> =
  T extends string ? Read<string> :
  T extends readonly Json[] ? Read<readonly Parsed<T[number]>[]> :
  T extends { readonly [key: string]: Json } ? Read<{ readonly [K in keyof T]?: Parsed<T[K]> }> :
  T

/**
 * Each string, array and object read so far: arriving or left as it was (undefined), complete, or cut off by its
 * text's failure
 */
const states = new WeakMap<object, Write<true | { error: unknown } | undefined>>()

/**
 * Whether a value has all arrived, which a number, boolean or null always has. It's tracked as a reactive value's
 * read is, and throws why the text failed, if it did before then
 */
export const isComplete = (value: Parsed): boolean => {
  const state = typeof value === "object" && value !== null ? states.get(value)?.value : true
  if (typeof state === "object")
    throw state.error
  return state === true
}

/**
 * Text's chunks, read one at a time from a stream's reader, as not every browser's stream is iterable, or from an
 * iterable. Cancelling ends a stream's read in flight, and releases it
 */
const sourceOf = <T,>(text: ReadableStream<T> | AsyncIterable<T>) => {
  if ("getReader" in text) {
    const reader = text.getReader()
    return {
      read:   () => reader.read(),
      cancel: (reason: unknown) => {
        reader.cancel(reason).catch(() => {})
        reader.releaseLock()
      }
    }
  }
  const iterator = text[Symbol.asyncIterator]()
  return {
    read:   () => iterator.next(),
    // A generator's return waits for the next it's running to finish, which isn't waited for here
    cancel: () => void iterator.return?.().catch(() => {})
  }
}

const isWhitespace = (char: string) =>
  char === " " || char === "\t" || char === "\n" || char === "\r"

// A number, true, false or null, whose characters are these, and whose text JSON.parse checks once it's all there
const isAtomic = (char: string) =>
  /[\w.+-]/.test(char)

const unexpected = (char: string) =>
  new SyntaxError(`Unexpected ${JSON.stringify(char)} in JSON`)

// A string's text between its quotes, checked and unescaped by JSON.parse
const unescaped = (raw: string): string =>
  JSON.parse(`"${raw}"`)

/**
 * One JSON value from its text as it arrives, as strings or UTF-8 bytes (like a response's body), yielded once its
 * type is known, and filled in as the rest arrives. It returns once the text has ended with nothing after the value,
 * and throws if the text fails or isn't JSON, which what's incomplete then throws from `isComplete` too. Leaving it
 * early, or `signal` aborting (even while it's waiting for more), cancels the text and leaves what's incomplete as it
 * is. Under `resource`, it's partial until it returns
 */
export async function* parsed<T extends Json = Json>(
  text: ReadableStream<string | Uint8Array> | AsyncIterable<string | Uint8Array>,
  { signal }: { signal?: AbortSignal } = {}
): AsyncGenerator<Parsed<T>, void, undefined> {
  // The arrays and objects still open, innermost last
  const open: ({ isArray: true, node: Write<readonly Parsed[]> } | { isArray: false, node: Write<{ readonly [key: string]: Parsed }> })[] = []
  // The key of the entry the innermost object is reading
  let key = ""
  // A string being read, which is a value's or else a key's, with an escape still to finish: its letter (-1) or hex
  let string: { node?: Write<string>, raw: string, escape: number } | undefined
  let atom: string | undefined
  // The value read, once its type is known, which is complete only once the text has ended with nothing after it
  let root: { value: Parsed, isYielded?: true } | undefined
  // What comes next, but for whitespace
  let next: "value" | "value or ]" | "key" | "key or }" | ":" | ", or end" = "value"

  const made = <V,>(value: V) => {
    const node = r(value)
    states.set(node, r())
    return node
  }

  // A value whose type is known, now in what holds it
  const place = (value: Parsed) => {
    const parent = open.at(-1)
    if (!parent)
      root = { value }
    else if (parent.isArray)
      parent.node.value = [...parent.node.peek(), value]
    else
      parent.node.value = { ...parent.node.peek(), [key]: value }
  }

  const complete = (node: Write<unknown>) => {
    if (node !== root?.value)
      states.get(node)!.value = true
    next = ", or end"
  }

  const start = (char: string) => {
    if (char === '"') {
      const node = made("")
      string = { node, raw: "", escape: 0 }
      place(node)
    }
    else if (char === "[") {
      const node = made<readonly Parsed[]>([])
      place(node)
      open.push({ isArray: true, node })
      next = "value or ]"
    }
    else if (char === "{") {
      const node = made<{ readonly [key: string]: Parsed }>({})
      place(node)
      open.push({ isArray: false, node })
      next = "key or }"
    }
    else if (isAtomic(char))
      atom = char
    else
      throw unexpected(char)
  }

  const endAtom = () => {
    if (atom === undefined)
      return
    place(JSON.parse(atom))
    atom = undefined
    next = ", or end"
  }

  const read = (char: string) => {
    if (string) {
      if (char === '"' && !string.escape) {
        const value = unescaped(string.raw)
        const { node } = string
        string = undefined
        if (node) {
          node.value += value
          return complete(node)
        }
        key = value
        next = ":"
        return
      }
      string.raw += char
      string.escape =
        string.escape === -1 ? char === "u" ? 4 : 0 :
        string.escape        ? string.escape - 1 :
        char === "\\"        ? -1 :
                               0
      return
    }
    if (atom !== undefined && isAtomic(char)) {
      atom += char
      return
    }
    endAtom()
    if (isWhitespace(char))
      return
    const parent = open.at(-1)
    const isEnd = parent && char === (parent.isArray ? "]" : "}")
    if (next === ", or end" && parent && char === ",")
      next = parent.isArray ? "value" : "key"
    else if (isEnd && (next === ", or end" || next === "value or ]" || next === "key or }"))
      complete(open.pop()!.node)
    else if (next === "value" || next === "value or ]")
      start(char)
    else if ((next === "key" || next === "key or }") && char === '"')
      string = { raw: "", escape: 0 }
    else if (next === ":" && char === ":")
      next = "value"
    else
      throw unexpected(char)
  }

  // What's arrived of a string so far, but for an escape that's still arriving
  const grown = () => {
    if (!string?.node)
      return
    const end = string.escape ? string.raw.lastIndexOf("\\") : string.raw.length
    if (end)
      string.node.value += unescaped(string.raw.slice(0, end))
    string.raw = string.raw.slice(end)
  }

  const source = sourceOf(text)
  // Aborting cancels the text, which ends a stream's read in flight at once
  const cancel = () => source.cancel(signal!.reason)
  signal?.addEventListener("abort", cancel)
  const nextChunk = async () => {
    signal?.throwIfAborted()
    const chunk = await source.read()
    signal?.throwIfAborted()
    return chunk
  }
  // Why the read ended early, if it did, which the text is cancelled with
  let reason: unknown
  try {
    const decoder = new TextDecoder()
    for (let chunk = await nextChunk(); !chunk.done; chunk = await nextChunk()) {
      for (const char of typeof chunk.value === "string" ? chunk.value : decoder.decode(chunk.value, { stream: true }))
        read(char)
      grown()
      if (root && !root.isYielded && isReactive(root.value)) {
        root.isYielded = true
        yield root.value as Parsed<T>
      }
    }
    for (const char of decoder.decode())
      read(char)
    endAtom()
    if (string || open.length || !root)
      throw new SyntaxError("Unexpected end of JSON input")
    if (isReactive(root.value))
      states.get(root.value)!.value = true
    // As a number, true, false or null at the root is known only now
    if (!root.isYielded)
      yield root.value as Parsed<T>
  }
  catch (error) {
    reason = error
    // Aborted, it was left rather than cut off
    if (!signal?.aborted)
      for (const node of [string?.node, ...open.map(({ node }) => node), root?.value])
        if (isReactive(node))
          states.get(node)!.value = { error }
    throw error
  }
  finally {
    signal?.removeEventListener("abort", cancel)
    source.cancel(reason)
  }
}

//#endregion

//#region Writing

/** Text written into a document as it comes: a string's, escaped, or JSON's own, as a model writes it */
export type TextWriter = {
  write(text: string): void
  close(): void
}

/**
 * The entries of an array, an object (whose entries take their key first), or a document (which has one), each
 * written whole, or opened to be written in parts, which the next entry or closing this closes
 */
export type EntriesWriter<Key extends [] | [key: string]> = {
  /** A value, as JSON.stringify writes it */
  add(...entry: [...key: Key, value: unknown]): void
  /** JSON text, written as it comes */
  raw(...key: Key): TextWriter
  /** A string, written as it comes */
  string(...key: Key): TextWriter
  array(...key: Key): EntriesWriter<[]>
  object(...key: Key): EntriesWriter<[key: string]>
  /** Closes the entry still open, then this */
  close(): void
}

/**
 * One JSON value written a piece at a time, as `stream`'s bytes. Closing it closes what's still open and ends the
 * stream, and aborting it fails the stream for its reader, which loses what it hasn't read yet. A producer that can
 * wait awaits `ready` between writes, which waits while the reader is behind and rejects once it's cancelled, as a
 * `WritableStream` writer's does; a write after that goes nowhere
 */
export const stringified = (): EntriesWriter<[]> & {
  stream: ReadableStream<Uint8Array>
  readonly ready: Promise<void>
  abort(reason?: unknown): void
} => {
  // One encoder for it all, as JSON text written as it comes may split a character between two writes
  const { readable, writable } = new TextEncoderStream()
  const writer = writable.getWriter()
  let isAborted = false
  // A write's failure is the reader's cancellation, which `ready` reports
  const write = (text: string) => {
    if (text && !isAborted)
      writer.write(text).catch(() => {})
  }

  // Something written until it's closed, which ends it once
  const closable = (end: () => void) => {
    let isClosed = false
    return {
      assertOpen: () => {
        if (isClosed)
          throw new TypeError("Written to after it was closed")
      },
      close: () => {
        if (!isClosed) {
          isClosed = true
          end()
        }
      }
    }
  }

  const text = (quote: string, escape: (text: string) => string): TextWriter => {
    write(quote)
    const { assertOpen, close } = closable(() => write(quote))
    return {
      write: text => {
        assertOpen()
        write(escape(text))
      },
      close
    }
  }

  // A document's are the ones without brackets, whose end is the stream's
  const entries = (brackets: "[]" | "{}" | ""): EntriesWriter<[]> & EntriesWriter<[key: string]> => {
    write(brackets.slice(0, 1))
    let count = 0
    let entry: { close(): void } | undefined
    const { assertOpen, close } = closable(() => {
      entry?.close()
      write(brackets.slice(1))
      if (!brackets && !isAborted)
        writer.close().catch(() => {})
    })
    // An entry's separator and key, once the one before is closed
    const begin = (key: string[]) => {
      assertOpen()
      if (!brackets && count)
        throw new TypeError("A document has one value")
      entry?.close()
      entry = undefined
      write(`${count++ ? "," : ""}${brackets === "{}" ? `${JSON.stringify(key[0])}:` : ""}`)
    }
    const opening = <W extends { close(): void }>(key: string[], make: () => W) => {
      begin(key)
      return entry = make()
    }
    return {
      add: (...keyAndValue: unknown[]) => {
        begin(keyAndValue.slice(0, -1) as string[])
        write(JSON.stringify(keyAndValue.at(-1)) ?? "null")
      },
      raw:    (...key: string[]) => opening(key, () => text("", raw => raw)),
      string: (...key: string[]) => opening(key, () => text('"', text => JSON.stringify(text).slice(1, -1))),
      array:  (...key: string[]) => opening(key, () => entries("[]")),
      object: (...key: string[]) => opening(key, () => entries("{}")),
      close
    }
  }

  const document = entries("")
  return {
    ...document,
    stream: readable,
    get ready() {
      return writer.ready
    },
    // What's open is closed, but written no further
    abort: reason => {
      if (isAborted)
        return
      isAborted = true
      document.close()
      writer.abort(reason).catch(() => {})
    }
  }
}

//#endregion
