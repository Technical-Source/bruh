import { expect, afterEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { flush, isReactive, Scope, runIn } from "../reactive/index.mts"
import { type Store, kept } from "./index.mts"

afterEach(flush)

/** Lets what's queued run, as the notices between contexts arrive a task later */
const idle = async () => {
  for (let i = 0; i < 4; i++)
    await new Promise(resolve => setTimeout(resolve))
  flush()
}

/**
 * One stored entry that any number of contexts share, as tabs and a service worker share a cache: each `context()`
 * is a store of its own over it, told of the others' writes a task later. Reading and writing can be made to fail
 */
const shared = () => {
  let text: string | undefined
  // A lock as Web Locks has it: shared holders together, an exclusive one alone, each in the order asked
  let exclusive: Promise<unknown> = Promise.resolve()
  let readers: Promise<unknown>[] = []
  const listeners = new Map<() => void, object>()
  const state = {
    failing: { read: false, write: false },
    writes:  0,
    get stored() {
      return text === undefined ? undefined : JSON.parse(text) as { version: number, revision: number, document: any }
    },
    put: (stored: unknown) => void (text = JSON.stringify(stored)),
    context: (): Store => {
      const self = {}
      return {
        lock: (mode, f) => {
          if (mode === "shared") {
            const run = exclusive.then(f)
            readers.push(run.catch(() => {}))
            return run
          }
          const run = Promise.all([exclusive, ...readers]).then(f)
          readers = []
          exclusive = run.catch(() => {})
          return run
        },
        read: async () => {
          await null
          if (state.failing.read)
            throw new DOMException("The cache can't be read", "InvalidStateError")
          return state.stored
        },
        write: async stored => {
          await null
          if (state.failing.write)
            throw new DOMException("The quota has been exceeded", "QuotaExceededError")
          text = JSON.stringify(stored)
          state.writes++
          for (const [listener, owner] of listeners)
            if (owner !== self)
              setTimeout(listener)
        },
        changed: f => {
          listeners.set(f, self)
          return () => listeners.delete(f)
        }
      }
    }
  }
  return state
}

type Log = { by: string, log: string[] }
const added = (token: string) => (doc: Log): Log => ({ ...doc, log: [...doc.log, token] })

const act = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("add" as const), context: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("throw" as const), context: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("same" as const), context: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("read" as const), context: fc.nat(2) }) }
)

test.prop([fc.array(fc.array(act, { minLength: 1, maxLength: 5 }), { maxLength: 8 })])(
  "whatever contexts do at once, every edit is of the document as the one before left it, so nothing of another's is lost; each context's own stay in order; an edit that throws or changes nothing stores nothing; and every context's value comes to be what's stored",
  async batches => {
    const store = shared()
    const scope = new Scope(null)
    let minted = 0
    const contexts = [0, 1, 2].map(i => runIn(scope, () => kept<Log>(store.context(), { version: 1, initial: () => ({ by: `minted-${i}-${++minted}`, log: [] }) })))
    // Each one's value, undefined until it's first read, starts it following
    expect(contexts.map(({ value }) => value.peek())).toEqual([undefined, undefined, undefined])
    expect(isReactive(contexts[0].value) && isReactive(contexts[0].error)).toBe(true)

    const expected: string[] = []
    let token = 0
    for (const batch of batches) {
      const before = store.writes
      const adds = batch.filter(({ kind }) => kind === "add").length
      await Promise.all(batch.map(async ({ kind, context }) => {
        const doc = contexts[context]
        if (kind === "add") {
          const mine = `${context}:${++token}`
          expected.push(mine)
          expect((await doc.edit(added(mine))).log).toContain(mine)
        }
        else if (kind === "throw")
          await expect(doc.edit(() => { throw new Error("no") })).rejects.toThrow("no")
        else if (kind === "same")
          await doc.edit(same => same)
        else
          await doc.read()
      }))
      // All of it, once each, in the order the lock took them, which is the order they asked in; nothing stored yet
      // where only edits that throw have come, before the first read's document
      expect(store.stored?.document.log ?? []).toEqual(expected)
      // One write an edit that changed something, and at most one more for the first document ever, where a read came first
      expect(store.writes - before).toBeGreaterThanOrEqual(adds)
      expect(store.writes - before).toBeLessThanOrEqual(adds + (before === 0 ? 1 : 0))
      expect(store.stored?.revision ?? 0).toBe(store.writes)
    }
    await idle()
    for (const { value, error } of contexts) {
      expect(value.peek()).toEqual(store.stored?.document)
      expect(error.peek()).toBeUndefined()
    }
    // Whoever made the first document, every other took it
    expect(new Set(contexts.map(({ value }) => value.peek()?.by)).size).toBe(1)
    scope.dispose()
  }
)

test("a document's value follows other contexts' commits until its scope is disposed, and one never read follows nothing", async () => {
  const store = shared()
  const scope = new Scope(null)
  const [a, b, c] = [0, 1, 2].map(() => runIn(scope, () => kept<Log>(store.context(), { version: 1, initial: () => ({ by: "x", log: [] }) })))
  a.value.peek()
  await idle()
  expect(a.value.peek()).toEqual({ by: "x", log: [] })
  await b.edit(added("b1"))
  await idle()
  expect(a.value.peek()?.log).toEqual(["b1"])
  // A context that only reads and edits, as a push handler does, has what it was given and no more
  expect((await c.read()).log).toEqual(["b1"])
  await b.edit(added("b2"))
  await idle()
  scope.dispose()
  await b.edit(added("b3"))
  await idle()
  expect(a.value.peek()?.log).toEqual(["b1", "b2"])
})

test("what an older version stored is migrated, or begun afresh where migrate makes nothing of it, and written as this version's before anyone has it", async () => {
  const store = shared()
  store.put({ version: 3, notes: ["n1"] })
  const options = {
    version: 4,
    initial: (): Log => ({ by: "fresh", log: [] }),
    migrate: (stored: unknown): Log | undefined => (stored as { version?: number }).version === 3 ? { by: "migrated", log: (stored as { notes: string[] }).notes } : undefined
  }
  const [a, b] = [kept(store.context(), options), kept(store.context(), options)]
  expect(await Promise.all([a.read(), b.read()])).toEqual([{ by: "migrated", log: ["n1"] }, { by: "migrated", log: ["n1"] }])
  expect(store.stored).toEqual({ version: 4, revision: 1, document: { by: "migrated", log: ["n1"] } })
  expect(store.writes).toBe(1)

  store.put("something else entirely")
  expect(await a.read()).toEqual({ by: "fresh", log: [] })
})

test.prop([fc.constantFrom("read" as const, "edit" as const, "value" as const)])(
  "what a newer version of the app stored is left exactly as it is: reading and editing reject with a VersionError, which the document's error holds",
  async how => {
    const store = shared()
    const newer = { version: 5, revision: 7, document: { by: "newer", log: ["kept"], more: true } }
    store.put(newer)
    const doc = kept<Log>(store.context(), { version: 4, initial: () => ({ by: "older", log: [] }), migrate: () => ({ by: "wrong", log: [] }) })
    if (how === "value")
      doc.value.peek()
    else
      await expect(how === "read" ? doc.read() : doc.edit(added("lost"))).rejects.toMatchObject({ name: "VersionError" })
    await idle()
    expect(store.stored).toEqual(newer)
    expect(store.writes).toBe(0)
    expect(doc.value.peek()).toBeUndefined()
    expect(doc.error.peek()).toMatchObject({ name: "VersionError" })
  }
)

const failing = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("add" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("read" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("failing" as const), read: fc.boolean(), write: fc.boolean() }) }
)

test.prop([fc.array(failing, { maxLength: 30 })])(
  "strict, a store that stops taking writes, or being readable, rejects each edit and read it can't take with nothing changed: what resolved is what's stored, the value is never anything else, and the error says why until the store works again",
  async steps => {
    const store = shared()
    const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: "x", log: [] }) })
    const expected: Log = structuredClone(await doc.read())
    for (const [i, step] of steps.entries()) {
      if (step.kind === "failing") {
        store.failing = step
        continue
      }
      const isTaken = !store.failing.read && !store.failing.write
      const done = step.kind === "add" ? doc.edit(added(`${i}`)) : doc.read()
      if (step.kind === "add" && isTaken)
        expected.log.push(`${i}`)
      // A read needs no write once there's a document, so only a store that can't be read refuses one
      if (isTaken || (step.kind === "read" && !store.failing.read))
        expect(await done).toEqual(expected)
      else
        await expect(done).rejects.toBeInstanceOf(DOMException)
      expect(store.stored!.document).toEqual(expected)
      expect(doc.value.peek()).toEqual(expected)
      expect(doc.error.peek() === undefined).toBe(isTaken || (step.kind === "read" && !store.failing.read))
    }
  }
)

test("strict, a context that can't read the store from the start has no document, rather than one of its own: reading and editing reject, nothing is minted or written, and once readable, what's stored is had", async () => {
  const store = shared()
  store.failing.read = true
  let minted = 0
  const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: `minted-${++minted}`, log: [] }) })
  await expect(doc.read()).rejects.toBeInstanceOf(DOMException)
  await expect(doc.edit(added("a"))).rejects.toBeInstanceOf(DOMException)
  expect(doc.value.peek()).toBeUndefined()
  expect(doc.error.peek()).toBeInstanceOf(DOMException)
  expect(minted).toBe(0)
  expect(store.writes).toBe(0)
  store.failing.read = false
  expect(await doc.read()).toEqual({ by: "minted-1", log: [] })
  expect(doc.error.peek()).toBeUndefined()
})

test.prop([fc.array(failing, { maxLength: 30 })])(
  "relaxed, a store that stops taking writes, or being readable, loses no edit of a context that has read it: each still changes the value, the error says it isn't stored, what is stored is never anything but an earlier state of it, and the first edit or read the store takes again stores all of it",
  async steps => {
    const store = shared()
    const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: "x", log: [] }), durability: "relaxed" })
    const expected: Log = structuredClone(await doc.read())
    for (const [i, step] of steps.entries()) {
      if (step.kind === "failing") {
        store.failing = step
        continue
      }
      if (step.kind === "add") {
        expected.log.push(`${i}`)
        expect(await doc.edit(added(`${i}`))).toEqual(expected)
      }
      else
        expect(await doc.read()).toEqual(expected)
      expect(doc.value.peek()).toEqual(expected)
      const stored = store.stored!.document as Log
      expect(expected.log.slice(0, stored.log.length)).toEqual(stored.log)
      if (store.failing.read || store.failing.write) {
        if (step.kind === "add" || stored.log.length < expected.log.length)
          expect(doc.error.peek()).toBeInstanceOf(DOMException)
      }
      else {
        expect(doc.error.peek()).toBeUndefined()
        expect(stored).toEqual(expected)
      }
    }
  }
)

test("relaxed, edits a store couldn't take give way to what another context has stored since: what's stored by anyone is never written over unseen", async () => {
  const store = shared()
  const options = { version: 1, initial: (): Log => ({ by: "x", log: [] }), durability: "relaxed" as const }
  const [phone, other] = [kept(store.context(), options), kept(store.context(), options)]
  await phone.edit(added("stored"))
  store.failing.write = true
  await phone.edit(added("unsaved"))
  expect(phone.value.peek()?.log).toEqual(["stored", "unsaved"])
  expect((phone.error.peek() as DOMException).name).toBe("QuotaExceededError")
  store.failing.write = false
  await other.edit(added("another's"))
  expect((await phone.edit(added("next"))).log).toEqual(["stored", "another's", "next"])
  expect(phone.error.peek()).toBeUndefined()
})

test("relaxed, a store that can't be read from the start is done without: the document begins as initial, in memory, changed by every edit, with nothing written; once readable, what's stored stands", async () => {
  const store = shared()
  store.put({ version: 1, revision: 3, document: { by: "stored", log: ["kept"] } })
  store.failing.read = true
  const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: "memory", log: [] }), durability: "relaxed" })
  expect(await doc.read()).toEqual({ by: "memory", log: [] })
  expect(await doc.edit(added("a"))).toEqual({ by: "memory", log: ["a"] })
  expect(doc.error.peek()).toBeInstanceOf(DOMException)
  expect(store.writes).toBe(0)
  store.failing.read = false
  expect(await doc.edit(added("b"))).toEqual({ by: "stored", log: ["kept", "b"] })
  expect(doc.error.peek()).toBeUndefined()
})

test("relaxed, an edit made while the store couldn't be read from the start is kept once it can be and turns out to hold nothing", async () => {
  const store = shared()
  store.failing.read = true
  const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: "memory", log: [] }), durability: "relaxed" })
  expect(await doc.edit(added("saved"))).toEqual({ by: "memory", log: ["saved"] })
  store.failing.read = false
  expect(await doc.read()).toEqual({ by: "memory", log: ["saved"] })
  expect(store.stored).toEqual({ version: 1, revision: 1, document: { by: "memory", log: ["saved"] } })
  expect(doc.error.peek()).toBeUndefined()
})

test.prop([fc.option(fc.array(fc.string({ maxLength: 2 }), { maxLength: 2 }), { nil: undefined }), fc.array(failing, { maxLength: 20 })])(
  "relaxed, a context that can't read the store from the start loses none of its edits where the store turns out to hold nothing, and gives way to what it does hold: either way, once read, every edit since is over it",
  async (before, steps) => {
    const store = shared()
    if (before)
      store.put({ version: 1, revision: 3, document: { by: "stored", log: before } })
    store.failing.read = true
    const doc = kept<Log>(store.context(), { version: 1, initial: () => ({ by: "memory", log: [] }), durability: "relaxed" })
    let expected: Log = { by: "memory", log: [] }
    let isRead = false
    for (const [i, step] of steps.entries()) {
      if (step.kind === "failing") {
        store.failing = step
        continue
      }
      // The first time the store can be read, what it holds stands, and where it holds nothing, what's here does
      if (!store.failing.read && !isRead) {
        isRead = true
        if (before)
          expected = { by: "stored", log: [...before] }
      }
      if (step.kind === "add") {
        expected.log.push(`${i}`)
        expect(await doc.edit(added(`${i}`))).toEqual(expected)
      }
      else
        expect(await doc.read()).toEqual(expected)
      expect(doc.value.peek()).toEqual(expected)
      if (!store.failing.read && !store.failing.write) {
        expect(store.stored?.document).toEqual(expected)
        expect(doc.error.peek()).toBeUndefined()
      }
    }
  }
)

test("a document is kept as JSON, so nothing read is what was written", async () => {
  const doc = kept<Log>(shared().context(), { version: 1, initial: () => ({ by: "x", log: [] }) })
  const first = await doc.edit(added("a"))
  const again = await doc.read()
  expect(again).toEqual(first)
  expect(again).not.toBe(first)
  expect((await doc.edit(added("b"))).log).toEqual(["a", "b"])
  expect(doc.value.peek()?.log).toEqual(["a", "b"])
})
