import { expect, afterEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { Scope, flush, runIn } from "../reactive/index.mts"
import type { Cadence } from "../time/index.mts"
import { type Store, kept } from "../kept/index.mts"
import { type Decided, type Decision, type Queue, type Sent, decide, propose, proposing } from "../propose/index.mts"
import { type Device, type Entries, absorbed, merging, written } from "../merge/index.mts"
import { type Outcome, replica } from "./index.mts"

afterEach(flush)

/** Lets what's waiting on promises run, as an in-memory replica's exchanges do */
const settle = async () => {
  for (let i = 0; i < 20; i++)
    await null
  flush()
}

/** Lets what's queued run, timers included, as a kept document's notices are */
const idle = async () => {
  for (let i = 0; i < 6; i++)
    await new Promise(resolve => setTimeout(resolve))
  flush()
}

/** A cadence pulsed by hand */
const manual = () => {
  const pulses = new Set<() => void>()
  const cadence: Cadence = pulse => {
    pulses.add(pulse)
    return () => pulses.delete(pulse)
  }
  return Object.assign(cadence, { pulse: () => [...pulses].forEach(pulse => pulse()), running: () => pulses.size })
}

/** Sends answered by hand: each waits until the test answers it, fails it, or loses it */
const exchanges = <M, A>(answer: (message: M) => A) => {
  const waiting: { message: M, resolve: (answer: A) => void, reject: (reason: unknown) => void }[] = []
  let inFlight = 0
  let most = 0
  const send = (message: M) => {
    most = Math.max(most, ++inFlight)
    const { promise, resolve, reject } = Promise.withResolvers<A>()
    waiting.push({ message: structuredClone(message), resolve, reject })
    return promise.finally(() => inFlight--)
  }
  return {
    send,
    waiting,
    get most() {
      return most
    },
    /** Answers the one sent `which`th of those waiting, with what the other end says now */
    answer: (which = 0) => {
      const [sent] = waiting.splice(which % waiting.length, 1)
      sent?.resolve(structuredClone(answer(sent.message)))
    },
    fail: (which = 0) => waiting.splice(which % waiting.length, 1)[0]?.reject(new Error("Offline"))
  }
}

//#region Counters anyone may add to, up to a bound, decided by one party

type Counters = Record<string, number>
type Add = { id: number, counter: string, amount: number }
const BOUND = 10

const bounded = (state: Counters, { counter, amount }: Add): Decision<Counters> => {
  const next = (state[counter] ?? 0) + amount
  return next > BOUND ? { refused: "Past the bound" } : { state: { ...state, [counter]: next } }
}

const EMPTY: Queue<Counters, Add> = { state: {}, v: 0, as: "me", n: 0, pending: {}, refused: {} }

/** One decider of counters, answering what's sent to it */
const decider = (transition: (state: Counters, command: Add) => Decision<Counters> = bounded) => {
  let decided: Decided<Counters> = { state: {}, v: 1 }
  return {
    answer: (sent: Sent<Add>) => {
      const decision = decide(decided, "me", sent, transition, { pending: 8, bytes: 256 })
      decided = decision.decided
      return decision.answer
    },
    decided: () => decided
  }
}

/** One decider, its log of what it did with each command, and a replica of it that only this test answers */
const counters = (options: { retry?: Cadence, timeout?: number } = {}) => {
  const log = new Map<number, "accepted" | "refused">()
  const { answer, decided } = decider((state, command) => {
    const made = bounded(state, command)
    log.set(command.id, "state" in made ? "accepted" : "refused")
    return made
  })
  const wire = exchanges(answer)
  const room = replica(proposing(bounded), { initial: EMPTY, send: wire.send, retry: options.retry ?? manual(), timeout: options.timeout })
  return { room, wire, log, decided }
}

//#endregion

test.prop([fc.array(fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("edit" as const), key: fc.constantFrom("a", "b", "c"), counter: fc.constantFrom("x", "y"), amount: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("answer" as const), which: fc.nat(3) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("fail" as const), which: fc.nat(3) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("retry" as const) }) }
), { maxLength: 30 })])(
  "each edit hears its outcome once, as the decider decided it unless a newer one replaced it first, nothing rejects, at most one exchange is in flight, and once quiet the replica shows the decider's state",
  async steps => {
    const retry = manual()
    const { room, wire, log, decided } = counters({ retry })
    const heard = new Map<number, Outcome>()
    const edits: Promise<unknown>[] = []
    let id = 0
    for (const step of steps) {
      if (step.kind === "edit") {
        const add = { id: id++, counter: step.counter, amount: step.amount }
        edits.push(room.edit(queue => propose(queue, step.key, add)).then(outcome => {
          expect(heard.has(add.id)).toBe(false)
          heard.set(add.id, outcome)
        }))
      }
      else if (step.kind === "answer")
        wire.answer(step.which)
      else if (step.kind === "fail")
        wire.fail(step.which)
      else
        retry.pulse()
      await settle()
    }
    // Nothing more is lost
    for (let round = 0; round < 12 && (wire.waiting.length || room.pending.peek()); round++) {
      while (wire.waiting.length)
        wire.answer()
      room.sync()
      await settle()
    }
    await Promise.all(edits)

    expect(wire.most).toBeLessThanOrEqual(1)
    expect(room.pending.peek()).toBe(false)
    expect(room.value.peek()).toEqual(decided().state)
    for (const [made, outcome] of heard) {
      const fate = log.get(made)
      // One replaced may have reached the decider first, as the newer says all it said either way
      if (outcome.kind !== "replaced")
        expect(outcome.kind).toBe(fate)
    }
    expect(heard.size).toBe(id)
  }
)

test("what's shown is the decider's state with what's pending over it, at once, and a refusal is gone once it's heard", async () => {
  const { room, wire } = counters()
  const accepted = room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 6 }))
  const refused = room.edit(queue => propose(queue, "b", { id: 1, counter: "x", amount: 6 }))
  // Shown as though it were taken, though the second would pass the bound and shows nothing
  expect(room.value.peek()).toEqual({ x: 6 })
  expect(room.pending.peek()).toBe(true)
  await idle()
  wire.answer()
  await idle()
  wire.answer()
  expect(await accepted).toEqual({ kind: "accepted" })
  expect(await refused).toEqual({ kind: "refused", reason: "Past the bound" })
  expect(room.value.peek()).toEqual({ x: 6 })
  expect(room.pending.peek()).toBe(false)
})

test("a failed exchange keeps everything pending and says why, rejects nothing, and is sent again on the cadence until it's answered", async () => {
  const retry = manual()
  const { room, wire } = counters({ retry })
  const outcome = room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await idle()
  wire.fail()
  await idle()
  expect(room.error.peek()).toEqual(new Error("Offline"))
  expect(room.pending.peek()).toBe(true)
  expect(room.value.peek()).toEqual({ x: 1 })
  expect(retry.running()).toBe(1)
  retry.pulse()
  await idle()
  wire.answer()
  expect(await outcome).toEqual({ kind: "accepted" })
  expect(room.error.peek()).toBeUndefined()
  expect(retry.running()).toBe(0)
})

test("an exchange that takes too long is aborted and has failed, and is tried again", async () => {
  const retry = manual()
  const { room, wire } = counters({ retry, timeout: 5 })
  void room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(room.error.peek()).toMatchObject({ name: "TimeoutError" })
  expect(retry.running()).toBe(1)
  // Its late answer, if it comes, goes nowhere
  wire.answer()
  await idle()
  expect(room.pending.peek()).toBe(true)
})

test("edits made while an exchange is in flight go together in the next, and the same message isn't sent again unless asked", async () => {
  const { room, wire } = counters()
  void room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await idle()
  void room.edit(queue => propose(queue, "b", { id: 1, counter: "x", amount: 1 }))
  void room.edit(queue => propose(queue, "c", { id: 2, counter: "x", amount: 1 }))
  await idle()
  expect(wire.waiting.length).toBe(1)
  wire.answer()
  await idle()
  expect(wire.waiting.map(({ message }) => message.proposals.length)).toEqual([2])
  wire.answer()
  await idle()
  expect(wire.waiting.length).toBe(0)
  room.sync()
  await idle()
  expect(wire.waiting.length).toBe(1)
})

test("each sync waits for an exchange begun after it's asked, and resolves with that one's failure, or undefined: never one already under way", async () => {
  const { room, wire } = counters()
  void room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await idle()
  // Asked while the edit's exchange is in flight, so it's the next one, and two asked at once share it
  const first = room.sync()
  const second = room.sync()
  wire.fail()
  await idle()
  expect(wire.waiting.length).toBe(1)
  wire.answer()
  expect(await first).toBeUndefined()
  expect(await second).toBeUndefined()
  // Asked as an exchange ends, it's sent anew, and its own failure is its answer
  const third = room.sync()
  await idle()
  const fourth = room.sync()
  wire.fail()
  await idle()
  wire.answer()
  expect(await third).toEqual(new Error("Offline"))
  expect(await fourth).toBeUndefined()
  expect(room.error.peek()).toBeUndefined()
})

test("a sync waits too for the exchanges its answer leads to, as when the decider first says who the queue is", async () => {
  const wire = exchanges(decider().answer)
  const initial = propose<Counters, Add>({ state: {} }, "a", { id: 0, counter: "x", amount: 1 })
  const room = replica(proposing(bounded), { initial, send: wire.send, retry: manual() })
  let isSynced = false
  const synced = room.sync().then(failure => (isSynced = true, failure))
  await idle()
  wire.answer()
  await idle()
  expect(isSynced).toBe(false)
  expect(wire.waiting.length).toBe(1)
  wire.answer()
  expect(await synced).toBeUndefined()
  expect(room.value.peek()).toEqual({ x: 1 })
})

test("with `wait`, edits made in a row are sent together once the last has waited", async () => {
  const wire = exchanges(decider().answer)
  const room = replica(proposing(bounded), { initial: EMPTY, send: wire.send, retry: manual(), wait: 10 })
  for (const key of ["a", "b", "c"]) {
    void room.edit(queue => propose(queue, key, { id: 0, counter: "x", amount: 1 }))
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  expect(wire.waiting.length).toBe(0)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(wire.waiting.map(({ message }) => message.proposals.length)).toEqual([3])
})

test("an answer heard without asking, as the room told everyone, shows the new state and settles nothing of this proposer's", async () => {
  const { room } = counters()
  const outcome = room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await room.take({ state: { y: 3 }, v: 2 })
  expect(room.value.peek()).toEqual({ y: 3, x: 1 })
  expect(room.pending.peek()).toBe(true)
  await room.take({ state: { y: 3, x: 1 }, v: 3, as: "me", through: 1 })
  expect(await outcome).toEqual({ kind: "accepted" })
})

test("waiting for an outcome can be stopped with a signal, which leaves the edit pending and sent all the same", async () => {
  const { room, wire } = counters()
  const outcome = room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }), { signal: AbortSignal.timeout(5) })
  await expect(outcome).rejects.toMatchObject({ name: "TimeoutError" })
  expect(room.pending.peek()).toBe(true)
  wire.answer()
  await idle()
  expect(room.pending.peek()).toBe(false)
})

test("an edit that changes nothing is accepted at once and sends nothing", async () => {
  const { room, wire } = counters()
  expect(await room.edit(queue => queue)).toEqual({ kind: "accepted" })
  await idle()
  expect(wire.waiting.length).toBe(0)
})

test("a command proposed as someone the decider no longer knows has an unknown outcome, and isn't sent as anyone else", async () => {
  const { room, wire } = counters()
  const outcome = room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  // A new connection is someone new, as ccall's rooms have it
  await room.take({ state: {}, v: 1, as: "someone else", through: 0 })
  expect(await outcome).toEqual({ kind: "unknown" })
  await idle()
  expect(wire.waiting.every(({ message }) => message.proposals.length === 0 || message.as === "someone else")).toBe(true)
})

test("disposing the replica's scope stops its retries and its exchange in flight", async () => {
  const retry = manual()
  const scope = new Scope()
  const { room, wire } = runIn(scope, () => counters({ retry }))
  void room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))
  await idle()
  wire.fail()
  await idle()
  expect(retry.running()).toBe(1)
  scope.dispose()
  expect(retry.running()).toBe(0)
})

//#region Kept, and shared by contexts

/** One stored entry that contexts share, as tabs and a service worker share a cache, each told of the others' writes */
const shared = () => {
  let text: string | undefined
  let lock = Promise.resolve() as Promise<unknown>
  const listeners = new Set<() => void>()
  return (): Store => ({
    lock: (_, f) => {
      const run = lock.then(f)
      lock = run.catch(() => {})
      return run
    },
    read: async () => text === undefined ? undefined : JSON.parse(text),
    write: async stored => {
      text = JSON.stringify(stored)
      for (const listener of listeners)
        setTimeout(listener)
    },
    changed: f => {
      listeners.add(f)
      return () => listeners.delete(f)
    }
  })
}

test("two contexts sharing a kept queue: one's edit is shown in the other, sent once by whichever exchanges, and its outcome heard by the one that made it", async () => {
  const store = shared()
  const { answer, decided } = decider()
  const tab = () => {
    const wire = exchanges(answer)
    const room = replica(proposing(bounded), { kept: kept(store(), { version: 1, initial: () => EMPTY }), send: wire.send, retry: manual() })
    return { room, wire }
  }
  const [a, b] = [tab(), tab()]
  void b.room.value.peek()
  const outcome = a.room.edit(queue => propose(queue, "k", { id: 0, counter: "x", amount: 2 }))
  await idle()
  expect(b.room.value.peek()).toEqual({ x: 2 })
  // b's own exchange answers it, as a service worker woken by a push might
  b.room.sync()
  await idle()
  a.wire.waiting.splice(0)
  b.wire.answer()
  expect(await outcome).toEqual({ kind: "accepted" })
  expect(decided().state).toEqual({ x: 2 })
  await idle()
  expect(a.room.pending.peek()).toBe(false)
})

test("an edit a strict kept store can't take rejects, the one case where an edit does", async () => {
  const store = shared()()
  const failing: Store = { ...store, write: async () => { throw new DOMException("Full", "QuotaExceededError") } }
  const room = replica(proposing(bounded), { kept: kept(failing, { version: 1, initial: () => EMPTY }), send: () => {} })
  await expect(room.edit(queue => propose(queue, "a", { id: 0, counter: "x", amount: 1 }))).rejects.toThrow("Full")
})

//#endregion

//#region Last write wins

test.prop([fc.array(fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("write" as const), key: fc.constantFrom("a", "b"), value: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("answer" as const), which: fc.nat(2) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("fail" as const), which: fc.nat(2) }) }
), { maxLength: 20 })])(
  "merged: a write is accepted once the hub took it, or replaced where it's written again here first, and once quiet the device and the hub agree",
  async steps => {
    let hub: Entries = {}
    let now = 1_000
    const wire = exchanges((sent: Entries) => hub = absorbed(hub, sent, now))
    const things = replica(merging, { initial: { by: "me", entries: {}, unsent: [] } as Device, send: wire.send, retry: manual() })
    const heard: Outcome[] = []
    const writes: Promise<unknown>[] = []
    let last: Record<string, Promise<Outcome>> = {}
    for (const step of steps) {
      now++
      if (step.kind === "write")
        writes.push(last[step.key] = things.edit(device => written(device, step.key, step.value, now)).then(outcome => (heard.push(outcome), outcome)))
      else if (step.kind === "answer")
        wire.answer(step.which)
      else
        wire.fail(step.which)
      await settle()
    }
    for (let round = 0; round < 8 && (wire.waiting.length || things.pending.peek()); round++) {
      while (wire.waiting.length)
        wire.answer()
      things.sync()
      await settle()
    }
    await Promise.all(writes)
    for (const outcome of await Promise.all(Object.values(last)))
      expect(outcome.kind).toBe("accepted")
    expect(heard.every(({ kind }) => kind === "accepted" || kind === "replaced")).toBe(true)
    expect(Object.fromEntries(Object.entries(things.value.peek()).map(([key, { value }]) => [key, value])))
      .toEqual(Object.fromEntries(Object.entries(hub).map(([key, { value }]) => [key, value])))
  }
)

//#endregion

test("an exchange rejected without a reason still reports its failure to its caller", async () => {
  const room = replica(proposing(bounded), { initial: EMPTY, send: () => Promise.reject(), retries: 0 })
  const failure = await room.sync()
  expect(failure).toBeInstanceOf(Error)
  expect(room.error.peek()).toBe(failure)
})

test("a successful socket handoff stops retrying while the command still awaits its answer", async () => {
  const retry = manual()
  let open = false
  const initial = propose(EMPTY, "a", { id: 1, counter: "x", amount: 1 })
  const room = replica(proposing(bounded), { initial, retry, send() {
    if (!open) throw new Error("Closed")
  } })
  expect(await room.sync()).toBeInstanceOf(Error)
  expect(retry.running()).toBe(1)
  open = true
  expect(await room.sync()).toBeUndefined()
  expect(retry.running()).toBe(0)
  expect(room.error.peek()).toBeUndefined()
  expect(room.pending.peek()).toBe(true)
})

test("synchronous calls on an idle replica share one exchange", async () => {
  let sends = 0
  const room = replica(proposing(bounded), { initial: EMPTY, send: () => { sends++ } })
  await Promise.all([room.sync(), room.sync(), room.sync()])
  expect(sends).toBe(1)
})
