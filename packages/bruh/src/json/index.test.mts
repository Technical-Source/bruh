import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { r, flush, isReactive, watch, Scope, runIn } from "../reactive/index.mts"
import { resource } from "../time/index.mts"
import { type EntriesWriter, type Json, type Parsed, type TextWriter, isComplete, parsed, stringified } from "./index.mts"

/** Text that JSON escapes, or that's awkward to cut, beside any other */
const text = fc.oneof(
  fc.string({ unit: "binary" }),
  fc.string({ unit: fc.constantFrom('"', "\\", "/", "u", "\n", "\u0000", "\u001f", " ", "😀", "\ud83d", " ") })
)

const json: fc.Arbitrary<Json> = fc.letrec(tie => ({
  value: fc.oneof(
    { maxDepth: 3 },
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.double({ noNaN: true, noDefaultInfinity: true }),
    text,
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(text, tie("value"), { maxKeys: 4 })
  )
})).value as fc.Arbitrary<Json>

/** A value's text, as JSON.stringify writes it with or without whitespace, cut anywhere, as strings or UTF-8 bytes */
const chunkedOf = (value: fc.Arbitrary<Json>) =>
  fc.tuple(value, fc.constantFrom(undefined, 1, "\t\r\n "), fc.boolean()).chain(([value, space, isBytes]) => {
    const whole = JSON.stringify(value, null, space)
    const text = isBytes ? new TextEncoder().encode(whole) : whole
    return fc.uniqueArray(fc.nat(text.length), { maxLength: 12 }).map(cuts => {
      const at = [0, ...cuts.sort((a, b) => a - b), text.length]
      return { whole, chunks: at.slice(1).map((end, i) => text.slice(at[i], end)) }
    })
  })

const chunked = chunkedOf(json)

/** A document whose value is known from its first character, as a model's answer is */
const document = fc.record({ text, rest: json })

async function* streamed<T>(chunks: T[]) {
  yield* chunks
}

/** Lets what's already arrived be read */
const settle = () => new Promise(resolve => setTimeout(resolve))

/** The value of all of a text, read to its end */
const readAll = async (text: Parameters<typeof parsed>[0]) => {
  let value: Parsed | undefined
  for await (value of parsed(text));
  return value!
}

/** A stream sent to by hand, which says whether, and why, it was cancelled */
const sent = <T,>() => {
  let send!: ReadableStreamDefaultController<T>
  const cancelled: { reason: unknown }[] = []
  const stream = new ReadableStream<T>({
    start:  controller => void (send = controller),
    cancel: reason => void cancelled.push({ reason })
  })
  return { stream, send, cancelled }
}

/** The value a parsed one is, as far as it's arrived */
const plain = (value: Parsed): Json => {
  if (!isReactive(value))
    return value
  const inner = value.peek()
  return typeof inner === "string" ? inner
    : Array.isArray(inner) ? inner.map(plain)
    : Object.fromEntries(Object.entries(inner).map(([key, value]) => [key, plain(value as Parsed)]))
}

/** Each string, array and object in a parsed value, by its path */
const nodes = (value: Parsed, path = "", found = new Map<string, Parsed>()) => {
  if (!isReactive(value))
    return found
  found.set(path, value)
  const inner = value.peek()
  if (typeof inner === "object")
    for (const [key, child] of Object.entries(inner))
      nodes(child as Parsed, `${path}/${JSON.stringify(key)}`, found)
  return found
}

/** Whether a value is complete, or why it never will be */
const stateOf = (value: Parsed) => {
  try {
    return isComplete(value)
  }
  catch (error) {
    return { error }
  }
}

/** Whether `part` is what's arrived of `whole`: a string a prefix, an array's or object's entries so far, the last perhaps partly */
const isPartOf = (part: Json, whole: Json): boolean =>
  typeof part === "string" && typeof whole === "string" ? whole.startsWith(part)
    : Array.isArray(part) && Array.isArray(whole) ? part.length <= whole.length && part.every((item, i) => isPartOf(item, whole[i]))
    : part && whole && typeof part === "object" && typeof whole === "object" && !Array.isArray(part) && !Array.isArray(whole)
      ? Object.entries(part).every(([key, item]) => Object.hasOwn(whole, key) && isPartOf(item, (whole as { [key: string]: Json })[key]))
      : Object.is(part, whole)

test.prop([chunked])(
  "any JSON's text, cut anywhere, as strings or bytes, is read as what JSON.parse reads, and all of it is complete once it's arrived",
  async ({ whole, chunks }) => {
    const value = await readAll(streamed(chunks))
    expect(plain(value)).toEqual(JSON.parse(whole))
    for (const node of nodes(value).values())
      expect(isComplete(node)).toBe(true)
  }
)

test.prop([chunked])(
  "as it arrives, the value is yielded once, each part of it is part of what it'll be, keeps its identity, and once it's complete stays as it is",
  async ({ whole, chunks }) => {
    const { stream, send } = sent<string | Uint8Array>()
    let value: Parsed | undefined
    let yields = 0
    const reading = (async () => {
      for await (value of parsed(stream))
        yields++
    })()
    const seen = new Map<string, Parsed>()
    const completed = new Map<Parsed, Json>()
    for (const chunk of [...chunks, undefined]) {
      if (chunk === undefined)
        send.close()
      else
        send.enqueue(chunk)
      await settle()
      if (value === undefined)
        continue
      expect(isPartOf(plain(value), JSON.parse(whole))).toBe(true)
      for (const [path, node] of nodes(value)) {
        expect(seen.get(path) ?? node).toBe(node)
        seen.set(path, node)
        if (completed.has(node))
          expect(plain(node)).toEqual(completed.get(node))
        else if (isComplete(node))
          completed.set(node, plain(node))
      }
    }
    await reading
    expect(yields).toBe(1)
    expect(plain(value!)).toEqual(JSON.parse(whole))
  }
)

const structural = fc.constantFrom("", ",", ":", "]", "}", "[", "{", '"', "\\")

/**
 * Text that's JSON but for a character taken out, put in, or changed, anywhere or for one of its structure's, or
 * that's anything at all
 */
const broken = fc.oneof(
  fc.tuple(json, fc.nat(), fc.oneof(structural, fc.constantFrom("x", "0", "-", ".", "e", " ", "\n")), fc.boolean())
    .map(([value, at, char, replaces]) => {
      const whole = JSON.stringify(value)
      const i = at % (whole.length + 1)
      return whole.slice(0, i) + char + whole.slice(replaces ? i + 1 : i)
    }),
  fc.tuple(json, fc.nat(), structural).map(([value, at, char]) => {
    const whole = JSON.stringify(value)
    const found = [...whole.matchAll(/[,:[\]{}]/g)]
    const i = found.length ? found[at % found.length].index : 0
    return whole.slice(0, i) + char + whole.slice(i + 1)
  }),
  fc.string({ unit: fc.constantFrom("[", "]", "{", "}", ",", ":", '"', "\\", "1", "-", "t", "n", " ", "a") })
)

test.prop([broken, fc.nat(8)], { numRuns: 500 })(
  "text is read as JSON exactly when JSON.parse reads it, and otherwise the read throws, before its value is known or after",
  async (whole, cut) => {
    const expected = (() => {
      try {
        return { value: JSON.parse(whole) as Json }
      }
      catch {
        return undefined
      }
    })()
    const read = await readAll(streamed([whole.slice(0, cut), whole.slice(cut)])).then(value => ({ value: plain(value) }), () => undefined)
    expect(read).toEqual(expected)
  }
)

test("what's incomplete when the text fails throws why from isComplete, as the read does, and what's complete is so still", async () => {
  const { stream, send } = sent<string>()
  const reading = parsed<{ a: string, b: number[] }>(stream)
  send.enqueue('{"a":"x","b":[1')
  const value = (await reading.next()).value!
  const rest = reading.next()
  const cut = new Error("Cut off")
  send.error(cut)
  await expect(rest).rejects.toBe(cut)
  const { a, b } = value.peek()
  expect(isComplete(a!)).toBe(true)
  expect(() => isComplete(b!)).toThrow(cut)
  expect(() => isComplete(value)).toThrow(cut)

  const cutShort = parsed(streamed(['{"a":']))
  const short = (await cutShort.next()).value!
  await expect(cutShort.next()).rejects.toThrow(SyntaxError)
  expect(() => isComplete(short)).toThrow(SyntaxError)
  await expect(readAll(streamed(["  "]))).rejects.toThrow(SyntaxError)
})

test("whether a value is complete is tracked, so what reads it hears its end even when nothing more of it arrives", async () => {
  const { stream, send } = sent<string>()
  const reading = parsed<string[]>(stream)
  send.enqueue('["a"')
  const list = (await reading.next()).value!
  const rest = reading.next()
  const seen: boolean[] = []
  const stop = watch(() => void seen.push(isComplete(list)))
  flush()
  send.enqueue("]")
  send.close()
  await rest
  flush()
  expect(seen).toEqual([false, true])
  stop()
})

test.prop([chunked, fc.nat()])(
  "aborting the read, even while it waits for more text, throws the reason, cancels the text with it and releases it, and leaves what's arrived as it is",
  async ({ whole, chunks }, at) => {
    const { stream, send, cancelled } = sent<string | Uint8Array>()
    const controller = new AbortController()
    let value: Parsed | undefined
    const reading = (async () => {
      for await (value of parsed(stream, { signal: controller.signal }));
    })()
    for (const chunk of chunks.slice(0, at % (chunks.length + 1)))
      send.enqueue(chunk)
    await settle()
    const reason = new Error("Stopped")
    controller.abort(reason)
    await expect(reading).rejects.toBe(reason)
    expect(stream.locked).toBe(false)
    expect(cancelled).toEqual([{ reason }])
    if (value === undefined)
      return
    expect(isPartOf(plain(value), JSON.parse(whole))).toBe(true)
    for (const node of nodes(value).values())
      expect(() => isComplete(node)).not.toThrow()
    expect(isComplete(value)).toBe(false)
  }
)

test("leaving the read once its value is known cancels the text and releases it, and leaves what's arrived as it is", async () => {
  const { stream, send, cancelled } = sent<string>()
  send.enqueue('{"text":"h')
  let value: Parsed<{ text: string }> | undefined
  for await (value of parsed<{ text: string }>(stream))
    break
  expect(stream.locked).toBe(false)
  expect(cancelled).toHaveLength(1)
  const { text } = value!.peek()
  expect(text!.peek()).toBe("h")
  expect(isComplete(text!)).toBe(false)
})

//#region Under resource

test("a body that sends the start of a text field and then fails, read under resource, is pending until it fails, then has failed, with what arrived still read and the body released", async () => {
  const { stream, send } = sent<Uint8Array>()
  send.enqueue(new TextEncoder().encode('{"text":"h'))
  const response = resource(r(1), () => parsed<{ text: string }>(stream))
  response.start()
  await settle()
  const root = response.last.peek()!.value
  expect(root.peek().text!.peek()).toBe("h")
  expect(response.pending.peek()).toBe(true)
  expect(isComplete(root)).toBe(false)
  const lost = new Error("Connection lost")
  send.error(lost)
  await settle()
  expect(response.pending.peek()).toBe(false)
  expect(response.error.peek()).toBe(lost)
  expect(() => isComplete(root)).toThrow(lost)
  expect(root.peek().text!.peek()).toBe("h")
  expect(stream.locked).toBe(false)
  response.stop()
})

test.prop([chunkedOf(document), fc.nat(), fc.boolean()])(
  "under resource, the value is last as soon as it's known, partial and pending until its text ends, and a failure after that is the resource's error, with what's complete still read and the text released",
  async ({ whole, chunks }, at, fails) => {
    const { stream, send } = sent<string | Uint8Array>()
    const response = resource(r(1), () => parsed(stream))
    response.start()
    // A failure may come at any point, and the end only once everything has arrived
    const arrived = fails ? chunks.slice(0, at % (chunks.length + 1)) : chunks
    for (const chunk of arrived) {
      send.enqueue(chunk)
      await settle()
      expect(response.pending.peek()).toBe(true)
      const last = response.last.peek()
      if (last) {
        expect(last.partial).toBe(true)
        expect(isPartOf(plain(last.value), JSON.parse(whole))).toBe(true)
      }
    }
    const root = response.last.peek()?.value
    const failure = new Error("Connection lost")
    if (fails)
      send.error(failure)
    else
      send.close()
    await settle()
    expect(response.pending.peek()).toBe(false)
    expect(stream.locked).toBe(false)
    if (!fails) {
      expect(response.last.peek()).toEqual({ value: root, received: expect.any(Number) })
      expect(plain(root!)).toEqual(JSON.parse(whole))
      expect(response.error.peek()).toBeUndefined()
    }
    else {
      expect(response.error.peek()).toBe(failure)
      if (root !== undefined) {
        expect(response.last.peek()).toEqual({ value: root, received: expect.any(Number), partial: true })
        expect(isPartOf(plain(root), JSON.parse(whole))).toBe(true)
        expect(() => isComplete(root)).toThrow(failure)
        for (const node of nodes(root).values())
          expect([true, { error: failure }]).toContainEqual(stateOf(node))
      }
    }
    response.stop()
  }
)

test.prop([chunkedOf(document), fc.nat(), fc.constantFrom("input", "dispose")])(
  "under resource, a new input or the scope's disposal cancels the read, even while it waits for more text, releasing the text and leaving what arrived as it is",
  async ({ chunks }, at, how) => {
    const bodies: ReturnType<typeof sent<string | Uint8Array>>[] = []
    const input = r(1)
    const scope = new Scope(null)
    const response = runIn(scope, () => resource(input, (_, signal) => {
      bodies.push(sent())
      return parsed(bodies.at(-1)!.stream, { signal })
    }))
    response.start()
    for (const chunk of chunks.slice(0, at % (chunks.length + 1)))
      bodies[0].send.enqueue(chunk)
    await settle()
    const root = response.last.peek()?.value
    if (how === "input")
      input.value++
    else
      scope.dispose()
    await settle()
    const [{ stream, cancelled }] = bodies
    expect(stream.locked).toBe(false)
    expect(cancelled).toEqual([{ reason: expect.objectContaining({ name: "AbortError" }) }])
    expect(response.error.peek()).toBeUndefined()
    if (root !== undefined)
      for (const node of nodes(root).values())
        expect(() => isComplete(node)).not.toThrow()
    if (how === "input") {
      expect(bodies).toHaveLength(2)
      expect(response.pending.peek()).toBe(true)
      expect(response.last.peek()?.value).toBe(root)
    }
    else {
      expect(bodies).toHaveLength(1)
      expect(response.pending.peek()).toBe(false)
      expect(response.last.peek()).toBeUndefined()
    }
    scope.dispose()
  }
)

test("under resource, a read that takes too long is cancelled and has timed out, a retry reads again, and the value it replaces is released", async () => {
  const bodies: ReturnType<typeof sent<string>>[] = []
  const released: Parsed[] = []
  let pulse = () => {}
  const response = resource(r(1), (_, signal) => {
    bodies.push(sent())
    return parsed(bodies.at(-1)!.stream, { signal })
  }, {
    timeout: 50,
    retry:   next => (pulse = next, () => pulse = () => {}),
    release: value => void released.push(value)
  })
  response.start()
  bodies[0].send.enqueue('{"text":"h')
  await settle()
  const first = response.last.peek()!.value
  await new Promise(resolve => setTimeout(resolve, 60))
  expect((response.error.peek() as Error).name).toBe("TimeoutError")
  expect(bodies[0].stream.locked).toBe(false)
  expect(response.pending.peek()).toBe(true)
  pulse()
  bodies[1].send.enqueue('{"text":"hi"}')
  bodies[1].send.close()
  await settle()
  expect(plain(response.last.peek()!.value)).toEqual({ text: "hi" })
  expect(response.error.peek()).toBeUndefined()
  expect(response.pending.peek()).toBe(false)
  expect(released).toEqual([first])
  response.stop()
})

//#endregion

/** Where a value goes: an array's next entry, a document's one, or an object's at a key */
type Place = {
  add(value: unknown): void
  raw(): TextWriter
  string(): TextWriter
  array(): EntriesWriter<[]>
  object(): EntriesWriter<[key: string]>
}

const atKey = (entries: EntriesWriter<[key: string]>, key: string): Place => ({
  add:    value => entries.add(key, value),
  raw:    () => entries.raw(key),
  string: () => entries.string(key),
  array:  () => entries.array(key),
  object: () => entries.object(key)
})

/**
 * Writes a value in its place in parts as `draw` decides: whole, as JSON text cut in two, or a string piece by piece
 * and an array or object entry by entry, each closed or left for what comes next to close
 */
const write = (place: Place, value: Json, draw: <T>(arbitrary: fc.Arbitrary<T>) => T) => {
  const how = draw(fc.constantFrom("whole", "raw", "parts"))
  const leave = (writer: { close(): void }) => {
    if (draw(fc.boolean()))
      writer.close()
  }
  if (how === "whole")
    return place.add(value)
  if (how === "raw" || value === null || typeof value !== "object" && typeof value !== "string") {
    const json = JSON.stringify(value)
    const cut = draw(fc.nat(json.length))
    const writer = place.raw()
    writer.write(json.slice(0, cut))
    writer.write(json.slice(cut))
    return leave(writer)
  }
  if (typeof value === "string") {
    const writer = place.string()
    const cuts = draw(fc.uniqueArray(fc.nat(value.length), { maxLength: 4 })).sort((a, b) => a - b)
    for (const [i, end] of [...cuts, value.length].entries())
      writer.write(value.slice(cuts[i - 1] ?? 0, end))
    return leave(writer)
  }
  if (Array.isArray(value)) {
    const entries = place.array()
    for (const item of value)
      write(entries, item, draw)
    return leave(entries)
  }
  const entries = place.object()
  for (const [key, item] of Object.entries(value))
    write(atKey(entries, key), item, draw)
  leave(entries)
}

test.prop([json, fc.gen()])(
  "a value written in any parts, closed by what comes next or explicitly, is that value's JSON, and its bytes read back as it",
  async (value, g) => {
    const document = stringified()
    write(document, value, arbitrary => g(() => arbitrary))
    document.close()
    const [bytes, read] = document.stream.tee()
    const whole = await new Response(bytes).text()
    expect(JSON.parse(whole)).toEqual(JSON.parse(JSON.stringify(value)))
    expect(plain(await readAll(read))).toEqual(JSON.parse(whole))
  }
)

test("closing an array or object closes what's open in it, which can't be written to after, and a document has one value", async () => {
  const document = stringified()
  const root = document.object()
  const steps = root.array("steps")
  const step = steps.object()
  step.add("type", "text")
  const content = step.string("content")
  content.write('say "hi"')
  steps.add({ type: "done" })
  expect(() => content.write("more")).toThrow(TypeError)
  expect(() => step.add("late", true)).toThrow(TypeError)
  const output = root.raw("output")
  output.write("[1,")
  output.write("2]")
  root.close()
  root.close()
  expect(() => document.add(1)).toThrow(TypeError)
  document.close()
  expect(await new Response(document.stream).text()).toBe('{"steps":[{"type":"text","content":"say \\"hi\\""},{"type":"done"}],"output":[1,2]}')
})

test.prop([json, fc.gen()])(
  "a document aborted part way fails its stream with the reason, and nothing can be written to it after, while closing it again does nothing",
  async (value, g) => {
    const document = stringified()
    const object = document.object()
    write(atKey(object, "value"), value, arbitrary => g(() => arbitrary))
    const reason = new Error("The model failed")
    document.abort(reason)
    expect(() => object.add("more", 1)).toThrow(TypeError)
    expect(() => document.add(1)).toThrow(TypeError)
    document.close()
    document.abort(new Error("Again"))
    await expect(document.ready).rejects.toBe(reason)
    await expect(readAll(document.stream)).rejects.toBe(reason)
  }
)

/** Bytes of UTF-8 */
const bytes = (text: string) => new TextEncoder().encode(text).length

test.prop([fc.array(text, { minLength: 1, maxLength: 20 })], { numRuns: 30 })(
  "a producer that awaits ready between writes keeps no more than about two writes queued for a reader that's behind",
  async deltas => {
    const document = stringified()
    const header = '{"text":"'
    let written = bytes(header)
    let read = 0
    let peak = 0
    const producing = (async () => {
      const content = document.object().string("text")
      for (const delta of deltas) {
        content.write(delta)
        written += bytes(JSON.stringify(delta).slice(1, -1))
        peak = Math.max(peak, written - read)
        await document.ready
      }
      document.close()
    })()
    const reader = document.stream.getReader()
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      read += chunk.value.byteLength
      await settle()
    }
    await producing
    expect(peak).toBeLessThanOrEqual(bytes(header) + 2 * Math.max(...deltas.map(delta => bytes(JSON.stringify(delta)))))
  }
)

test.prop([fc.array(text.filter(delta => delta !== ""), { minLength: 1, maxLength: 8 }), fc.nat(16)])(
  "a reader's cancellation reaches the producer, whose ready rejects with its reason, and what's written after goes nowhere",
  async (deltas, at) => {
    const document = stringified()
    const content = document.object().string("text")
    // A producer that would go on forever, but for its reader, writing something each time so it waits for it
    const producing = (async () => {
      for (let i = 0; ; i++) {
        content.write(deltas[i % deltas.length])
        await document.ready
      }
    })()
    const reader = document.stream.getReader()
    for (let i = 0; i < at; i++)
      await reader.read()
    const reason = new Error("Gone")
    await reader.cancel(reason)
    await expect(producing).rejects.toBe(reason)
    content.write("more")
    document.close()
  }
)
