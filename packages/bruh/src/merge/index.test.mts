import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import type { Outcome } from "../replica/index.mts"
import { type Device, type Entries, absorbed, merged, merging, taken, toSend, written } from "./index.mts"

// Any string is a key, those an object has of its own accord included
const key = fc.constantFrom("tags", "city", "units", "constructor", "__proto__")
const by = fc.constantFrom("a", "b", "c")
// Equal stamps mean one write, so one value: the value is made of the key and stamp
const entries: fc.Arbitrary<Entries> = fc.dictionary(key, fc.record({ at: fc.nat(5), by }), { noNullPrototype: true })
  .map(stamps => Object.fromEntries(Object.entries(stamps).map(([key, stamp]) => [key, { ...stamp, value: `${key}${stamp.at}${stamp.by}` }])))

test.prop([entries, entries, entries])("merging is commutative, associative and idempotent, so copies merged in any order and any number of times agree", (a, b, c) => {
  expect(merged(a, b)).toEqual(merged(b, a))
  expect(merged(merged(a, b), c)).toEqual(merged(a, merged(b, c)))
  expect(merged(a, a)).toEqual(a)
  expect(merged(merged(a, b), b)).toEqual(merged(a, b))
})

/** A world of devices, each with a clock off by its skew, and a hub with the real time */
const world = (skews: number[]) => {
  const state = {
    devices: skews.map((_, i): Device => ({ by: "abc"[i], entries: {}, unsent: [] })),
    hub:     {} as Entries,
    real:    1_000_000,
    write(i: number, key: string, value: unknown) {
      state.devices[i] = written(state.devices[i], key, value, state.real + skews[i])
    },
    /** One exchange, whose answer may be lost on the way back, after the hub took what was sent and when the device sent it */
    exchange(i: number, isAnswerLost = false) {
      const sent = toSend(state.devices[i])
      state.hub = absorbed(state.hub, sent, state.real, state.real + skews[i])
      if (!isAnswerLost)
        state.devices[i] = taken(state.devices[i], sent, state.hub)
    },
    /** Everyone exchanges twice: once to send, once to take what the others sent */
    quiesce() {
      for (let round = 0; round < 2; round++)
        for (const i of skews.keys()) {
          state.real++
          state.exchange(i)
        }
    }
  }
  return state
}

const skew = fc.constantFrom(0, -10_000, 5_000, 60_000, 3_600_000, -3_600_000)
const step = fc.oneof(
  fc.record({ kind: fc.constant("write" as const), device: fc.nat(2), key, passed: fc.constantFrom(0, 0, 1, 1_000) }),
  fc.record({ kind: fc.constant("exchange" as const), device: fc.nat(2), isAnswerLost: fc.boolean(), passed: fc.constantFrom(0, 0, 1, 1_000) })
)

test.prop([fc.tuple(skew, skew, skew), fc.array(step, { maxLength: 40 })])(
  "whatever the devices' clocks, the order of writes and exchanges, and the answers lost, every device and the hub end with the same entries and nothing to send; a device never has more to send than it has keys; and no stamp the hub keeps is earlier than the one it replaced, nor later than its clock but by the one millisecond that keeps a device's quick rewrite after its write",
  (skews, steps) => {
    const w = world(skews)
    for (const [n, step] of steps.entries()) {
      w.real += step.passed
      const before = w.hub
      if (step.kind === "write")
        w.write(step.device, step.key, n)
      else
        w.exchange(step.device, step.isAnswerLost)
      for (const device of w.devices) {
        expect(new Set(device.unsent).size).toBe(device.unsent.length)
        expect(device.unsent.every(key => Object.hasOwn(device.entries, key))).toBe(true)
        expect(Object.keys(toSend(device))).toHaveLength(device.unsent.length)
      }
      for (const [key, entry] of Object.entries(w.hub)) {
        const was = Object.hasOwn(before, key) ? before[key].at : 0
        expect(entry.at).toBeLessThanOrEqual(Math.max(w.real, was + 1))
        expect(entry.at).toBeGreaterThanOrEqual(was)
      }
    }
    w.quiesce()
    for (const device of w.devices) {
      expect(device.entries).toEqual(w.hub)
      expect(device.unsent).toEqual([])
    }
  }
)

test.prop([skew, fc.array(fc.oneof(
  fc.record({ kind: fc.constant("write" as const), passed: fc.constantFrom(0, 0, 1, 1_000) }),
  fc.record({ kind: fc.constant("exchange" as const), isAnswerLost: fc.boolean(), passed: fc.constantFrom(0, 0, 1, 1_000) })
), { maxLength: 30 })], { numRuns: 1_000 })(
  "a key only one device writes ends as that device's last write, however far its clock is off and however quickly it writes: the later of two writes is never lost to the earlier",
  (skew, steps) => {
    const w = world([skew])
    let last: number | undefined
    for (const [n, step] of steps.entries()) {
      w.real += step.passed
      if (step.kind === "write")
        w.write(0, "tags", last = n)
      else
        w.exchange(0, step.isAnswerLost)
    }
    w.quiesce()
    expect(w.hub.tags?.value).toBe(last)
    expect(w.devices[0].entries.tags?.value).toBe(last)
  }
)

test.prop([entries, entries, fc.nat(10), fc.nat(10)])(
  "what's sent again, as when its answer was lost, changes no entry the hub already keeps of it, and nothing kept goes back",
  (kept, sent, now, later) => {
    const once = absorbed(kept, sent, now)
    const twice = absorbed(once, sent, now + later)
    for (const [key, entry] of Object.entries(once)) {
      if (Object.hasOwn(sent, key) && entry.by === sent[key].by && entry.value === sent[key].value)
        expect(twice[key]).toEqual(entry)
      expect(twice[key].at).toBeGreaterThanOrEqual(entry.at)
    }
    expect(Object.keys(twice)).toEqual(Object.keys(once))
  }
)

test.prop([fc.array(fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), keys: fc.uniqueArray(key, { minLength: 1, maxLength: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("send" as const, "answer" as const, "lose" as const) }) }
), { maxLength: 30 })])(
  "an edit is replaced exactly when every key it wrote is written again here before the hub takes it, and otherwise accepted once the hub has taken the rest, whatever order that happens in",
  steps => {
    const w = world([0])
    // Each edit, what became of each key it wrote as far as the hub and this device know, and what its outcome says
    const edits: { at: Entries, keys: Map<string, "waiting" | "written again" | "taken">, outcomeOf: (now: Device) => Outcome | undefined, heard?: Outcome }[] = []
    // What was sent and not yet answered, oldest first
    const flight: Entries[] = []
    const run = (step: (typeof steps)[number]) => {
      w.real++
      if (step.kind === "edit") {
        const before = w.devices[0]
        for (const key of step.keys)
          w.write(0, key, w.real)
        for (const { keys } of edits)
          for (const key of step.keys)
            if (keys.get(key) === "waiting")
              keys.set(key, "written again")
        edits.push({ at: w.devices[0].entries, keys: new Map(step.keys.map(key => [key, "waiting"])), outcomeOf: merging.outcome(before, w.devices[0]) })
      }
      else if (step.kind === "send") {
        const sent = toSend(w.devices[0])
        w.hub = absorbed(w.hub, sent, w.real)
        flight.push(sent)
      }
      else if (flight.length) {
        const sent = flight.shift()!
        if (step.kind === "answer") {
          w.devices[0] = taken(w.devices[0], sent, w.hub)
          for (const { at, keys } of edits)
            for (const [key, fate] of keys)
              if (fate === "waiting" && sent[key]?.at === at[key].at)
                keys.set(key, "taken")
        }
      }
      for (const edit of edits.filter(edit => !edit.heard)) {
        const fates = [...edit.keys.values()]
        const expected = fates.includes("waiting") ? undefined : { kind: fates.every(fate => fate === "written again") ? "replaced" : "accepted" }
        edit.heard = edit.outcomeOf(w.devices[0])
        expect(edit.heard).toEqual(expected)
      }
    }
    steps.forEach(run)
    flight.length = 0
    while (w.devices[0].unsent.length) {
      run({ kind: "send" })
      run({ kind: "answer" })
    }
    expect(edits.every(edit => edit.heard)).toBe(true)
  }
)

test("a device that writes while an exchange is in flight keeps that write, and sends it next", () => {
  const w = world([0])
  w.write(0, "city", "Oslo")
  const sent = toSend(w.devices[0])
  w.hub = absorbed(w.hub, sent, w.real)
  w.write(0, "city", "Lima")
  w.devices[0] = taken(w.devices[0], sent, w.hub)
  expect(w.devices[0].entries.city.value).toBe("Lima")
  expect(w.devices[0].unsent).toEqual(["city"])
  w.quiesce()
  expect(w.hub.city.value).toBe("Lima")
})

test("a device whose clock runs behind converges, though on another's earlier write: only the hub's clock is trusted", () => {
  const w = world([0, -3_600_000])
  w.write(0, "city", "Oslo")
  w.exchange(0)
  w.real += 500
  w.write(1, "city", "Lima")
  w.exchange(1)
  expect(w.hub.city.value).toBe("Oslo")
  expect(w.devices[1].entries.city.value).toBe("Oslo")
})

test.prop([fc.integer({ min: 1, max: 3_600_000 }), fc.boolean()])(
  "a phone whose clock runs ahead keeps the later of two quick writes of one key, sent together or one exchange each within one instant of the hub's clock",
  (ahead, together) => {
    const w = world([ahead])
    w.write(0, "tags", ["red"])
    if (!together)
      w.exchange(0)
    w.write(0, "tags", ["red", "blue"])
    w.exchange(0)
    expect(w.hub.tags.value).toEqual(["red", "blue"])
    expect(w.devices[0]).toMatchObject({ entries: w.hub, unsent: [] })
  }
)

test.prop([fc.constantFrom(0, -10_000, -3_600_000), fc.array(fc.oneof(
  fc.record({ kind: fc.constant("write" as const), passed: fc.constantFrom(0, 1, 1_000) }),
  fc.record({ kind: fc.constant("exchange" as const), isAnswerLost: fc.boolean(), passed: fc.constantFrom(0, 1, 1_000) }),
  // Something sent before reaches the hub only now, as a request overtaken by a later one
  fc.record({ kind: fc.constant("late" as const), which: fc.nat(30), passed: fc.constantFrom(0, 1, 1_000) })
), { maxLength: 30 })], { numRuns: 500 })(
  "a device whose clock isn't ahead may have what it sent reach the hub in any order, late and more than once: its key still ends as its last write",
  (skew, steps) => {
    const w = world([skew])
    const everSent: Entries[] = []
    let last: number | undefined
    for (const [n, step] of steps.entries()) {
      w.real += step.passed
      if (step.kind === "write")
        w.write(0, "tags", last = n)
      else if (step.kind === "exchange") {
        everSent.push(toSend(w.devices[0]))
        w.exchange(0, step.isAnswerLost)
      }
      else if (everSent.length)
        w.hub = absorbed(w.hub, everSent[step.which % everSent.length], w.real)
    }
    w.quiesce()
    expect(w.hub.tags?.value).toBe(last)
    expect(w.devices[0].entries.tags?.value).toBe(last)
  }
)

test.prop([fc.integer({ min: 1, max: 1_000 }), fc.integer({ min: 1, max: 1_000 })])(
  "two requests of one device that reach the hub out of order leave its later write, as its stamps weren't clamped",
  (gap, late) => {
    const now = 1_000_000
    let device: Device = { by: "phone", entries: {}, unsent: [] }
    device = written(device, "city", "first", now - gap - late)
    const first = toSend(device)
    device = written(device, "city", "second", now - late)
    const second = toSend(device)
    const empty: Entries = {}
    const hub = absorbed(absorbed(empty, second, now), first, now)
    expect(hub.city.value).toBe("second")
    expect(absorbed(absorbed(empty, first, now), second, now)).toEqual(hub)
  }
)

test("an earlier write of a device that reaches the hub late loses to its later one, even where the hub's clock reads a moment earlier than when it took the later, as two of a Worker's machines may", () => {
  let device: Device = { by: "phone", entries: {}, unsent: [] }
  device = written(device, "city", "Oslo", 1_000)
  const first = toSend(device)
  let hub: Entries = absorbed({}, first, 1_000)
  // Written again within the millisecond, so stamped one later than the first, which the hub keeps as sent
  device = written(device, "city", "Lima", 1_000)
  hub = absorbed(hub, toSend(device), 1_001)
  // The first again, as a retry, now changes nothing and the same stamp; an older value with it is older
  hub = absorbed(hub, { city: { ...first.city, value: "Pune" } }, 999)
  expect(hub.city).toEqual({ at: 1_001, by: "phone", value: "Lima", wrote: 1_001 })
})

// The two tabs of one phone share its document, but not a lock around their exchanges: each sends what's unsent as
// it starts, and the hub and the phone take requests and answers in whatever order they come
test.prop([fc.constantFrom(0, 5_000, 3_600_000, 3_600_000, -3_600_000), fc.array(fc.oneof(
  fc.record({ kind: fc.constant("write" as const), passed: fc.constantFrom(0, 0, 1, 100) }),
  fc.record({ kind: fc.constant("send" as const), passed: fc.constantFrom(0, 0, 1, 100) }),
  fc.record({ kind: fc.constant("arrive" as const), which: fc.nat(3), passed: fc.constantFrom(0, 0, 1, 100) }),
  fc.record({ kind: fc.constant("answer" as const), which: fc.nat(3), passed: fc.constantFrom(0, 0, 1, 100) })
), { maxLength: 12 })], { numRuns: 40_000 })(
  "tabs of a device that exchange at once, with no lock between them, their requests reaching the hub and their answers taken in any order, keep the device's last write, on the hub and the device alike, however far its clock is off",
  (skew, steps) => {
    const w = world([skew])
    const sending: Entries[] = []
    const answering: { sent: Entries, answer: Entries }[] = []
    let last: number | undefined
    for (const [n, step] of steps.entries()) {
      w.real += step.passed
      if (step.kind === "write")
        w.write(0, "tags", last = n)
      else if (step.kind === "send")
        sending.push(toSend(w.devices[0]))
      else if (step.kind === "arrive" && sending.length) {
        const [sent] = sending.splice(step.which % sending.length, 1)
        w.hub = absorbed(w.hub, sent, w.real)
        answering.push({ sent, answer: w.hub })
      }
      else if (step.kind === "answer" && answering.length) {
        const [{ sent, answer }] = answering.splice(step.which % answering.length, 1)
        w.devices[0] = taken(w.devices[0], sent, answer)
      }
    }
    w.quiesce()
    expect(w.hub.tags?.value).toBe(last)
    expect(w.devices[0].entries.tags?.value).toBe(last)
  }
)

test("two tabs of a phone whose clock runs an hour ahead, the later tab's request reaching the hub first and its answer taken first, keep the later write", () => {
  const T = 1_000_000_000
  const AHEAD = 3_600_000
  let hub: Entries = { k: { value: "old", at: T - 5_000, by: "phone" } }
  let device: Device = { by: "phone", entries: { k: hub.k }, unsent: [] }
  device = written(device, "k", "x", T + AHEAD)
  const a = toSend(device)
  device = written(device, "k", "y", T + AHEAD + 100)
  const b = toSend(device)
  hub = absorbed(hub, b, T + 50)
  const answerB = hub
  hub = absorbed(hub, a, T + 60)
  const answerA = hub
  for (const [first, second] of [[[b, answerB], [a, answerA]], [[a, answerA], [b, answerB]]] as const) {
    const after = taken(taken(device, ...first), ...second)
    expect(hub.k.value).toBe("y")
    expect(after.entries.k.value).toBe("y")
    expect(after.unsent).toEqual([])
  }
})

test.prop([fc.tuple(fc.constantFrom(0, 1, 5_000, 3_600_000), fc.constantFrom(0, 1, 5_000, 3_600_000), fc.constantFrom(0, 1, 5_000, 3_600_000)), fc.array(fc.oneof(
  fc.record({ kind: fc.constant("write" as const), device: fc.nat(2) }),
  fc.record({ kind: fc.constant("exchange" as const), device: fc.nat(2), isAnswerLost: fc.boolean() })
), { maxLength: 30 })], { numRuns: 2_000 })(
  "where no device's clock runs behind, a key ends as its last write in real time, whichever device made it and however late a lost answer's retry reaches the hub: a device whose clock runs ahead says so as it asks, and its stamps are taken back by that much",
  (skews, steps) => {
    const w = world(skews)
    let last: number | undefined
    for (const [n, step] of steps.entries()) {
      // Writes a millisecond apart at least, so which is later in real time is never a tie
      w.real += 1
      if (step.kind === "write")
        w.write(step.device, "tags", last = n)
      else
        w.exchange(step.device, step.isAnswerLost)
    }
    w.quiesce()
    expect(w.hub.tags?.value).toBe(last)
  }
)

test("a phone whose clock runs an hour ahead, its answer lost, retries a write later than another device's newer one, which still stands", () => {
  const T = 1_000_000_000
  const AHEAD = 3_600_000
  let phone: Device = { by: "phone", entries: {}, unsent: [] }
  let laptop: Device = { by: "laptop", entries: {}, unsent: [] }
  phone = written(phone, "city", "Oslo", T + AHEAD)
  let hub: Entries = absorbed({}, toSend(phone), T, T + AHEAD)
  laptop = written(laptop, "city", "Lima", T + 1_000)
  hub = absorbed(hub, toSend(laptop), T + 1_000, T + 1_000)
  // The phone never heard, so it sends Oslo again
  hub = absorbed(hub, toSend(phone), T + 2_000, T + 2_000 + AHEAD)
  expect(hub.city.value).toBe("Lima")
})

test("rewriting an already answered key leaves its part of the edit accepted", () => {
  const before: Device = { by: "me", entries: {}, unsent: [] }
  const both = written(written(before, "a", 0, 1), "b", 0, 1)
  const outcome = merging.outcome(before, both)
  const partial = taken(both, { a: both.entries.a }, { a: both.entries.a })
  expect(outcome(partial)).toBeUndefined()
  expect(outcome(written(written(partial, "a", 1, 2), "b", 1, 2))).toEqual({ kind: "accepted" })
})
