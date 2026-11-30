import { expect, vi, afterEach, beforeEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { r, flush, isReactive, watch, Scope, runIn } from "../reactive/index.mts"
import { type Cadence, backoff, every, poll, resource, sampled, whileOnline } from "./index.mts"

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})

afterEach(() => {
  flush()
  vi.useRealTimers()
})

/** A cadence pulsed by hand, which says whether it's running */
const manual = () => {
  const pulses = new Set<() => void>()
  const cadence: Cadence = pulse => {
    pulses.add(pulse)
    return () => pulses.delete(pulse)
  }
  return Object.defineProperties(cadence as Cadence & { pulse(): void, readonly running: number }, {
    pulse:   { value: () => [...pulses].forEach(pulse => pulse()) },
    running: { get: () => pulses.size }
  })
}

/** Lets promises settle, with no time passing */
const settle = () => vi.advanceTimersByTimeAsync(0)

test("every pulses each interval until stopped, and backoff after each delay in turn, the last one over and over, from the first each time it's started", () => {
  const pulses: number[] = []
  const stop = every(100)(() => pulses.push(Date.now() - 1_000_000))
  vi.advanceTimersByTime(350)
  stop()
  vi.advanceTimersByTime(500)
  expect(pulses).toEqual([100, 200, 300])

  const waits: number[] = []
  const start = Date.now()
  const cadence = backoff([10, 30, 100])
  const stopBackoff = cadence(() => waits.push(Date.now() - start))
  vi.advanceTimersByTime(345)
  stopBackoff()
  vi.advanceTimersByTime(1_000)
  expect(waits).toEqual([10, 40, 140, 240, 340])
  const again: number[] = []
  const restart = Date.now()
  const stopAgain = cadence(() => again.push(Date.now() - restart))
  vi.advanceTimersByTime(45)
  stopAgain()
  expect(again).toEqual([10, 40])
})

test("whileOnline runs its cadence only while the browser is online, pulsing and starting over once it's back, and always where it can't tell", () => {
  const events = new EventTarget()
  vi.stubGlobal("navigator", { onLine: false })
  vi.stubGlobal("addEventListener", events.addEventListener.bind(events))
  vi.stubGlobal("removeEventListener", events.removeEventListener.bind(events))
  try {
    const pulses: number[] = []
    const start = Date.now()
    const stop = whileOnline(backoff([10, 100]))(() => pulses.push(Date.now() - start))
    // Offline from the start: nothing, however long
    vi.advanceTimersByTime(1_000)
    expect(pulses).toEqual([])
    // Back online: a pulse at once, then the backoff from its first delay
    events.dispatchEvent(new Event("online"))
    vi.advanceTimersByTime(115)
    expect(pulses).toEqual([1_000, 1_010, 1_110])
    // Offline again: it stops
    events.dispatchEvent(new Event("offline"))
    vi.advanceTimersByTime(1_000)
    expect(pulses).toHaveLength(3)
    stop()
    // Stopped, coming back online does nothing
    events.dispatchEvent(new Event("online"))
    expect(pulses).toHaveLength(3)
  }
  finally {
    vi.unstubAllGlobals()
  }

  // With no navigator.onLine to go by, it's the cadence itself
  vi.stubGlobal("navigator", {})
  try {
    const pulses: number[] = []
    const stop = whileOnline(every(100))(() => pulses.push(1))
    vi.advanceTimersByTime(250)
    stop()
    expect(pulses).toHaveLength(2)
  }
  finally {
    vi.unstubAllGlobals()
  }
})

test.prop([fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 20 })])(
  "a sampled value is f() at once and again on each pulse, reaches what reads it only when it changes, and stops with its scope",
  values => {
    const cadence = manual()
    const scope = new Scope(null)
    let source = -1
    const value = runIn(scope, () => sampled(() => source, cadence))
    expect(isReactive(value)).toBe(true)
    const seen: number[] = []
    const stop = watch(() => void seen.push(value.value))
    flush()
    const expected = [-1]
    for (const next of values) {
      source = next
      // Not yet: only a pulse samples
      expect(value.peek()).toBe(expected.at(-1))
      cadence.pulse()
      flush()
      if (next !== expected.at(-1))
        expected.push(next)
    }
    expect(seen).toEqual(expected)
    scope.dispose()
    expect(cadence.running).toBe(0)
    stop()
  }
)

//#region resource and poll

/** An evaluation whose every call waits to be answered by hand */
const deferred = <I, T>() => {
  const calls: { input: I, signal: AbortSignal, resolve(value: T): void, reject(error: unknown): void }[] = []
  const evaluate = (input: I, signal: AbortSignal) =>
    new Promise<T>((resolve, reject) => void calls.push({ input, signal, resolve, reject }))
  return { calls, evaluate }
}

test("a resource evaluates nothing until its last is read, then follows its input, aborting the evaluation in flight for each new one and ignoring what an abandoned one answers", async () => {
  const query = r("a")
  const { calls, evaluate } = deferred<string, string>()
  const found = resource(query, evaluate)
  expect(isReactive(found.last) && isReactive(found.pending) && isReactive(found.error)).toBe(true)
  await settle()
  expect(calls).toHaveLength(0)

  expect(found.last.value).toBeUndefined()
  expect(calls.map(({ input }) => input)).toEqual(["a"])
  expect(found.pending.peek()).toBe(true)
  query.value = "ab"
  await settle()
  expect(calls.map(({ input }) => input)).toEqual(["a", "ab"])
  expect(calls[0].signal.aborted).toBe(true)
  calls[0].resolve("stale")
  await settle()
  expect(found.last.peek()).toBeUndefined()
  calls[1].resolve("fresh")
  await settle()
  expect(found.last.peek()).toEqual({ value: "fresh", received: Date.now() })
  expect(found.pending.peek()).toBe(false)

  // A failure is apart from the last success, which stays
  query.value = "abc"
  await settle()
  calls[2].reject(new Error("offline"))
  await settle()
  expect(found.error.peek()).toEqual(new Error("offline"))
  expect(found.last.peek()?.value).toBe("fresh")

  found.stop()
  query.value = "abcd"
  await settle()
  expect(calls).toHaveLength(3)
})

test("a resource that fails is retried on its cadence until it succeeds, and a retry never aborts the one before it", async () => {
  const cadence = manual()
  const { calls, evaluate } = deferred<string, string>()
  const file = resource(r("/data.json"), evaluate, { retry: cadence })
  file.last.peek()
  expect(cadence.running).toBe(0)
  calls[0].reject(new Error("offline"))
  await settle()
  expect(cadence.running).toBe(1)
  cadence.pulse()
  cadence.pulse()
  expect(calls).toHaveLength(2)
  expect(calls[1].signal.aborted).toBe(false)
  calls[1].reject(new Error("still offline"))
  await settle()
  expect(cadence.running).toBe(1)
  cadence.pulse()
  calls[2].resolve("loaded")
  await settle()
  expect(file.last.peek()?.value).toBe("loaded")
  expect(file.error.peek()).toBeUndefined()
  expect(cadence.running).toBe(0)
  file.stop()
})

test("an evaluation past its timeout is aborted and has failed, by the page's own clock, which a test moves, whether or not it heeds the abort, and what it answers after is ignored", async () => {
  const { calls, evaluate } = deferred<string, string>()
  const file = resource(r("/data.json"), evaluate, { timeout: 20 })
  file.start()
  await vi.advanceTimersByTimeAsync(19)
  expect(calls[0].signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(calls[0].signal.aborted).toBe(true)
  expect((file.error.peek() as Error).name).toBe("TimeoutError")
  expect(file.pending.peek()).toBe(false)
  calls[0].resolve("late")
  await settle()
  expect(file.last.peek()).toBeUndefined()
  expect((file.error.peek() as Error).name).toBe("TimeoutError")
  file.stop()
})

test("a result equal to the last keeps the last's identity while its time moves on, so what reads only the value isn't told", async () => {
  const { calls, evaluate } = deferred<string, number[]>()
  const buses = poll(r("route"), evaluate, { every: 100, isEqual: (a, b) => a.join() === b.join() })
  const value = r(() => buses.last.value?.value)
  const seen: (number[] | undefined)[] = []
  watch(() => void seen.push(value.value))
  flush()
  calls[0].resolve([1, 2])
  await settle()
  const first = buses.last.peek()!
  await vi.advanceTimersByTimeAsync(100)
  calls[1].resolve([1, 2])
  await settle()
  expect(buses.last.peek()!.value).toBe(first.value)
  expect(buses.last.peek()!.received).toBe(first.received + 100)
  await vi.advanceTimersByTimeAsync(100)
  calls[2].resolve([1, 3])
  await settle()
  flush()
  expect(seen).toEqual([undefined, [1, 2], [1, 3]])
  buses.stop()
})

test("a poll asks every so often while active, one at a time, skipping a pulse while busy; inactive it schedules nothing and aborts what's in flight, and asks at once on resuming", async () => {
  const isVisible = r(true)
  const { calls, evaluate } = deferred<string, number>()
  const live = poll(r("route"), evaluate, { active: isVisible, every: 100 })
  await vi.advanceTimersByTimeAsync(500)
  expect(calls).toHaveLength(0)

  live.last.peek()
  expect(calls).toHaveLength(1)
  // Busy for three intervals: no second request
  await vi.advanceTimersByTimeAsync(300)
  expect(calls).toHaveLength(1)
  calls[0].resolve(1)
  await vi.advanceTimersByTimeAsync(100)
  expect(calls).toHaveLength(2)

  isVisible.value = false
  await settle()
  expect(calls[1].signal.aborted).toBe(true)
  expect(live.pending.peek()).toBe(false)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(calls).toHaveLength(2)
  isVisible.value = true
  await settle()
  expect(calls).toHaveLength(3)
  calls[2].resolve(3)
  await settle()
  expect(live.last.peek()?.value).toBe(3)

  // Asked to refresh, it asks now, unless it's asking already
  live.refresh()
  live.refresh()
  expect(calls).toHaveLength(4)
  live.stop()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(calls).toHaveLength(4)
  expect(calls[3].signal.aborted).toBe(true)
})

test.each(["pending", "error"] as const)("a resource is started by the first read of its %s too, as a view that shows a spinner or a failure before any result reads", async which => {
  const { calls, evaluate } = deferred<string, string>()
  const found = resource(r("a"), evaluate)
  await settle()
  expect(calls).toHaveLength(0)
  found[which].peek()
  expect(calls).toHaveLength(1)
  expect(found.pending.peek()).toBe(true)
  found.stop()
})

test.each(["resource", "poll"] as const)("a %s nothing reads is started by start(), once, and stops with the scope it was made in", async kind => {
  const { calls, evaluate } = deferred<string, string>()
  const scope = new Scope(null)
  const found = runIn(scope, () => kind === "resource" ? resource(r("a"), evaluate) : poll(r("a"), evaluate, { every: 1_000 }))
  await settle()
  expect(calls).toHaveLength(0)
  found.start()
  found.start()
  expect(calls).toHaveLength(1)
  calls[0].resolve("A")
  await settle()
  expect(found.last.peek()?.value).toBe("A")
  scope.dispose()
  expect(found.last.peek()).toBeUndefined()
  found.start()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(calls).toHaveLength(1)
})

/** An async iterable fed by hand, which says what it handed over, and whether it was ended early */
const fed = <T,>() => {
  const queue: ({ value: T } | { error: unknown } | "end")[] = []
  let wake = () => {}
  const state = { handed: [] as T[], isReturned: false }
  const push = (item: (typeof queue)[number]) => {
    queue.push(item)
    wake()
  }
  async function* iterate() {
    try {
      for (;;) {
        while (!queue.length)
          await new Promise<void>(resolve => wake = resolve)
        const next = queue.shift()!
        if (next === "end")
          return
        if ("error" in next)
          throw next.error
        state.handed.push(next.value)
        yield next.value
      }
    }
    finally {
      state.isReturned = true
    }
  }
  return Object.assign(state, { iterate, yield: (value: T) => push({ value }), end: () => push("end"), fail: (error: unknown) => push({ error }) })
}

test("an evaluation that's an async generator publishes each value it yields as partial, the last one standing once it returns; one that fails keeps what it had, as partial, beside the error; and one superseded is ended", async () => {
  const runs: ReturnType<typeof fed<string>>[] = []
  const query = r("a")
  const text = resource(query, () => {
    runs.push(fed())
    return runs.at(-1)!.iterate()
  })
  expect(text.last.value).toBeUndefined()
  await settle()
  runs[0].yield("h")
  await settle()
  expect(text.last.peek()).toEqual({ value: "h", received: Date.now(), partial: true })
  expect(text.pending.peek()).toBe(true)
  vi.setSystemTime(Date.now() + 10)
  runs[0].yield("hello")
  runs[0].end()
  await settle()
  expect(text.last.peek()).toEqual({ value: "hello", received: Date.now() })
  expect(text.last.peek()).not.toHaveProperty("partial")
  expect(text.pending.peek()).toBe(false)

  query.value = "b"
  await settle()
  runs[1].yield("w")
  await settle()
  runs[1].fail(new Error("cut off"))
  await settle()
  expect(text.last.peek()).toEqual({ value: "w", received: Date.now(), partial: true })
  expect(text.error.peek()).toEqual(new Error("cut off"))

  // Superseded while waiting: what it yields next is dropped, and its `finally` runs
  query.value = "c"
  await settle()
  query.value = "d"
  await settle()
  runs[2].yield("stale")
  await settle()
  expect(runs[2].isReturned).toBe(true)
  expect(text.last.peek()?.value).toBe("w")
  // One that returns having yielded nothing leaves the last as it was
  runs[3].end()
  await settle()
  expect(text.last.peek()).toEqual({ value: "w", received: Date.now(), partial: true })
  expect(text.error.peek()).toBeUndefined()
  text.stop()
})

test.prop([fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 8 })])(
  "retries bound how often a failure is tried again in a row: pending the whole while, and with the failure left standing once they're spent, until a new input starts over",
  async (retries, failures) => {
    const cadence = manual()
    const { calls, evaluate } = deferred<string, string>()
    const input = r("a")
    const file = resource(input, evaluate, { retry: cadence, retries })
    file.last.peek()
    for (let i = 0; i < failures; i++) {
      // Given up on: nothing asks again
      if (i > retries) {
        cadence.pulse()
        expect(calls).toHaveLength(retries + 1)
        continue
      }
      if (i > 0)
        cadence.pulse()
      expect(calls).toHaveLength(i + 1)
      calls[i].reject(new Error(`failure ${i}`))
      await settle()
      expect(file.error.peek()).toEqual(new Error(`failure ${i}`))
      expect(file.pending.peek()).toBe(i < retries)
      expect(cadence.running).toBe(i < retries ? 1 : 0)
    }
    const asked = calls.length
    input.value = "b"
    await settle()
    expect(calls).toHaveLength(asked + 1)
    calls[asked].reject(new Error("again"))
    await settle()
    expect(file.pending.peek()).toBe(retries > 0)
    file.stop()
    expect(file.pending.peek()).toBe(false)
    expect(cadence.running).toBe(0)
  }
)

/** What happens next to a poll, pulsed by `refresh()`, or to one of the evaluations it started */
const step = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("input" as const), streams: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pulse" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("active" as const), value: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("value" as const), which: fc.nat(30) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("end" as const), which: fc.nat(30) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("fail" as const), which: fc.nat(30) }) }
)

/**
 * A poll whose evaluations are each answered by hand: once, with a value or a failure, or as a stream of values for
 * those started after an input that said to stream. Values are `{ n }`, numbered as they're made
 */
const driven = (options: { release?: (value: { n: number }) => void, isEqual?: (a: { n: number }, b: { n: number }) => boolean } = {}) => {
  type Run = { input: number, signal: AbortSignal, handed: { n: number }[], isOver?: true } & (
    | { stream: ReturnType<typeof fed<{ n: number }>> }
    | { resolve(value: { n: number }): void, reject(error: unknown): void }
  )
  const runs: Run[] = []
  const input = r(0)
  const active = r(true)
  let streams = false
  let made = 0
  const observed = poll(input, (input, signal) => {
    if (!streams)
      return new Promise<{ n: number }>((resolve, reject) => void runs.push({ input, signal, handed: [], resolve, reject }))
    const stream = fed<{ n: number }>()
    runs.push({ input, signal, handed: stream.handed, stream })
    return stream.iterate()
  }, { every: 1_000, active, ...options })
  observed.start()

  /** Hands over a value, or ends with a failure, or with the end of a stream (a promise has no end of its own) */
  const answer = (run: Run, kind: "value" | "end" | "fail") => {
    if ("stream" in run) {
      if (kind === "value")
        return run.stream.yield({ n: ++made })
      run.isOver = true
      return kind === "end" ? run.stream.end() : run.stream.fail(new Error("failed"))
    }
    if (kind === "end")
      return
    run.isOver = true
    if (kind === "fail")
      return run.reject(new Error("failed"))
    const value = { n: ++made }
    run.handed.push(value)
    run.resolve(value)
  }

  const take = async (next: typeof step extends fc.Arbitrary<infer S> ? S : never) => {
    const run = runs.length && "which" in next ? runs[next.which % runs.length] : undefined
    if (next.kind === "input") {
      streams = next.streams
      input.value++
    }
    else if (next.kind === "pulse")
      observed.refresh()
    else if (next.kind === "active")
      active.value = next.value
    else if (run && !run.isOver)
      answer(run, next.kind)
    await settle()
  }
  return { runs, input, active, observed, take }
}

test.prop([fc.array(step, { maxLength: 50 })])(
  "at most one evaluation is current, for the latest input: a new input or going inactive aborts the one in flight, a pulse while one is in flight is skipped, nothing is evaluated while inactive, and only the current one's results are taken, the last success outliving failures and new inputs",
  async steps => {
    const { runs, input, active, observed, take } = driven()
    const isLive = (run: (typeof runs)[number]) => !run.isOver && !run.signal.aborted
    let last: { n: number } | undefined
    let error: unknown
    for (const next of steps) {
      const current = runs.find(isLive)
      const started = runs.length
      const handed = current?.handed.length ?? 0
      const wasActive = active.peek()
      await take(next)

      const asks =
        next.kind === "input"  ? active.peek() :
        next.kind === "pulse"  ? active.peek() && !current :
        next.kind === "active" ? next.value && !wasActive :
                                 false
      expect(runs.length - started).toBe(asks ? 1 : 0)
      if (asks)
        expect(runs.at(-1)!.input).toBe(input.peek())
      if (next.kind === "input" && current)
        expect(current.signal.aborted).toBe(true)

      // Only what the evaluation current before this step handed over or ended with is taken
      if (current && !current.signal.aborted) {
        if (current.handed.length > handed)
          last = current.handed.at(-1)
        if (current.isOver)
          error = next.kind === "fail" ? new Error("failed") : undefined
      }
      expect(runs.filter(isLive).length).toBeLessThanOrEqual(1)
      if (!active.peek())
        expect(runs.filter(isLive)).toEqual([])
      expect(observed.last.peek()?.value).toBe(last)
      expect(observed.error.peek()).toEqual(error)
      expect(observed.pending.peek()).toBe(runs.some(isLive))
    }
    observed.stop()
  }
)

test.prop([fc.array(step, { maxLength: 40 }), fc.constantFrom(0, 1, 2)])(
  "every result an evaluation hands over is the last or released, never both, and released exactly once: when replaced, when it comes from an evaluation superseded or given up on, when it equals the last whose identity is kept, and when the poll stops",
  async (steps, modulus) => {
    const released: { n: number }[] = []
    const { runs, observed, take } = driven({
      release: value => void released.push(value),
      isEqual: modulus ? (a, b) => a.n % modulus === b.n % modulus : undefined
    })
    const handed = () => runs.flatMap(run => run.handed)
    const check = () => {
      expect(new Set(released).size).toBe(released.length)
      expect(new Set(released)).toEqual(new Set(handed().filter(value => value !== observed.last.peek()?.value)))
    }
    for (const next of steps) {
      await take(next)
      check()
    }
    observed.stop()
    await settle()
    check()
    // What an evaluation superseded hands over after the stop is released too
    for (const run of runs)
      if (!run.isOver)
        await take({ kind: "value", which: runs.indexOf(run) })
    expect(new Set(released)).toEqual(new Set(handed()))
    expect(new Set(released).size).toBe(released.length)
  }
)

//#endregion
