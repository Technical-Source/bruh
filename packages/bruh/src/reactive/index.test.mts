import { expect, vi, afterEach, test as vitestTest } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { r, watch, flush, batch, untrack, errorOf, isReactive, Scope, runIn, getScope, type Read } from "./index.mts"

afterEach(() => {
  flush()
  vi.restoreAllMocks()
})

const integer = fc.integer({ min: -20, max: 20 })
const writes = fc.array(integer, { maxLength: 40 })

const same = (a: number, b: number) =>
  a === b || Number.isNaN(a) && Number.isNaN(b)

// Runs a test in a scope of its own, so that nothing it makes outlives it
const owned = (f: () => void) => {
  const scope = new Scope(null)
  try {
    runIn(scope, f)
  }
  finally {
    scope.dispose()
    flush()
  }
}

// Captures reports (of effect and cleanup errors) instead of failing the test
const reports = () =>
  typeof reportError === "function"
    ? vi.spyOn(globalThis, "reportError").mockImplementation(() => {})
    : vi.spyOn(console, "error").mockImplementation(() => {})

// A generated DAG has shared inputs (diamonds) and conditional edges.
// The oracle evaluates plain numbers in topological order, independently of reactive reads
const graph = fc.array(fc.record({ a: fc.nat(), b: fc.nat(), select: fc.boolean() }), { minLength: 1, maxLength: 25 })
const commands = fc.array(fc.record({
  kind: fc.constantFrom("write", "batch", "read", "watch", "stop", "flush"),
  index: fc.integer({ min: 0, max: 2 }),
  value: integer
}), { maxLength: 80 })

test.prop([graph, commands])("dynamic DAGs agree with a pure oracle through writes, batches, pulls and observer lifetimes", (specs, commands) => owned(() => {
  const sources = [r(0), r(0), r(0)]
  const state = [0, 0, 0]
  const nodes: Read<number>[] = [...sources]
  for (const spec of specs) {
    const a = nodes[spec.a % nodes.length]!
    const b = nodes[spec.b % nodes.length]!
    nodes.push(r(() =>
      spec.select
        ? (sources[0]!.value % 2 ? a.value : b.value)
        : (a.value + b.value) % 100
    ))
  }
  const expected = () => {
    const values = [...state]
    for (const spec of specs) {
      const a = values[spec.a % values.length]!
      const b = values[spec.b % values.length]!
      values.push(spec.select ? (state[0]! % 2 ? a : b) : (a + b) % 100)
    }
    return values.at(-1)!
  }

  const output = nodes.at(-1)!
  let stop: (() => void) | undefined
  let seen: number | undefined
  for (const command of commands) {
    switch (command.kind) {
      case "write":
        sources[command.index]!.value = state[command.index] = command.value
        break
      case "batch":
        batch(() => {
          sources[command.index]!.value = state[command.index] = command.value
          const before = seen
          flush()
          sources[0]!.value = state[0] = command.value + 1
          // Nothing runs until the batch ends
          expect(seen).toBe(before)
        })
        break
      case "watch":
        stop ??= watch(() => {
          seen = output.value
        })
        break
      case "stop":
        stop?.()
        stop = undefined
        break
      case "read":
        expect(same(output.peek(), expected())).toBe(true)
        break
    }

    if (command.kind === "flush" || command.kind === "batch") {
      flush()
      expect(same(output.peek(), expected())).toBe(true)
      if (stop)
        expect(same(seen!, expected())).toBe(true)
    }
  }
}))

test.prop([integer])("skipFirst still observes a derived change before the first flush", value => owned(() => {
  const source = r(0)
  const doubled = r(() => source.value * 2)
  const seen: number[] = []
  watch([doubled], () => {
    seen.push(doubled.peek())
  }, { skipFirst: true })

  source.value = value
  flush()
  expect(seen).toEqual(value === 0 ? [] : [value * 2])
}))

test.prop([fc.array(fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 15 }), { maxLength: 30 })])(
  "reordered and repeated reads detach unused inputs without recomputation", orders => owned(() => {
    const sources = Array.from({ length: 6 }, () => r(0))
    const order = r<number[]>([])
    let evaluations = 0
    let seen = 0
    const sum = r(() => {
      evaluations++
      return order.value.reduce((n, i) => n + sources[i]!.value, 0)
    })
    const stop = watch(() => {
      seen = sum.value
    })
    flush()

    for (const indices of orders) {
      order.value = indices
      flush()
      for (let i = 0; i < sources.length; i++) {
        const before = evaluations
        sources[i]!.value++
        flush()
        // Only a source that's read now causes a computation
        expect(evaluations - before).toBe(indices.includes(i) ? 1 : 0)
        expect(seen).toBe(indices.reduce((n, i) => n + sources[i]!.peek(), 0))
      }
    }
    stop()
  })
)

test.prop([writes, fc.constantFrom("same", "always", "never", "bucket")])(
  "source equality filters writes and derived equality filters downstream work", (writes, mode) => owned(() => {
    const equal = (a: number, b: number) =>
      mode === "always" ||
      mode === "same" && same(a, b) ||
      mode === "bucket" && Math.floor(a / 3) === Math.floor(b / 3)
    const source = r(0, { isEqual: equal })
    const sign = r(() => ({ sign: Math.sign(source.value) }), { isEqual: (a, b) => a.sign === b.sign })
    const seen: number[] = []
    const expected = [0]
    watch(() => {
      seen.push(sign.value.sign)
    })
    flush()

    let accepted = 0
    for (const value of writes) {
      if (!equal(accepted, value))
        accepted = value
      source.value = value
      flush()

      const next = Math.sign(accepted)
      if (next !== expected.at(-1))
        expected.push(next)
      expect(source.peek()).toBe(accepted)
      expect(seen).toEqual(expected)
    }
  })
)

test.prop([fc.array(fc.constantFrom(NaN, -0, 0, 1, -1), { maxLength: 30 })])(
  "default equality is SameValueZero, and a first computation is kept without comparing, when first read", values => owned(() => {
    const source = r(NaN)
    let computes = 0
    const kept = r(() => {
      computes++
      return source.value
    }, { isEqual: () => true })
    expect(computes).toBe(0)
    expect(kept.value).toBeNaN()

    let runs = 0
    let expectedRuns = 1
    let previous = NaN
    watch(() => {
      source.value
      runs++
    })
    flush()
    for (const value of values) {
      if (!same(value, previous)) {
        expectedRuns++
        previous = value
      }
      source.value = value
      flush()
      expect(runs).toBe(expectedRuns)
    }
  })
)

test.prop([writes, fc.boolean(), fc.boolean()])(
  "explicit inputs, peek and untrack ignore callback reads; skipFirst subscribes at creation", (values, skipFirst, getterInputs) => owned(() => {
    const source = r(0)
    const hidden = r(100)
    const dependencies = getterInputs
      ? () => {
        hidden.value
        return [source]
      }
      : [source]
    const derived = r(dependencies, () => source.value + hidden.value)
    let calls = 0
    watch(dependencies, () => {
      hidden.value
      calls++
    }, { skipFirst })
    const isolated = r(() => source.value + hidden.peek() + untrack(() => hidden.value))
    derived.value
    isolated.value

    let expectedCalls = skipFirst ? 0 : 1
    let previous = 0
    // Writing before the initial microtask too, which skipFirst must still see
    for (const value of values) {
      hidden.value++
      const before = derived.peek()
      flush()
      source.value = value
      if (value !== previous)
        expectedCalls++
      // The queued first run and a change before it run once together
      if (!skipFirst && calls === 0 && value !== previous)
        expectedCalls--
      flush()
      expect(calls).toBe(expectedCalls)
      expect(derived.value).toBe(value === previous ? before : value + hidden.peek())
      previous = value
    }
  })
)

test.prop([writes])("errors are cached through chains, observable without throwing, and recover", values => owned(() => {
  const source = r(0)
  const error = Error("negative")
  let evaluations = 0
  let seen: unknown
  const checked = r(() => {
    evaluations++
    if (source.value < 0)
      throw error
    return source.value
  })
  const doubled = r(() => checked.value * 2)
  let changes = 0
  let previous = 0
  watch([doubled], () => {
    changes++
  })
  watch(() => {
    try {
      seen = doubled.value
    }
    catch (caught) {
      seen = caught
    }
  })
  flush()
  changes = 0

  for (const value of values) {
    source.value = value
    flush()
    // An error is a change too
    expect(changes).toBe(previous === value ? 0 : 1)
    changes = 0
    previous = value

    const before = evaluations
    if (value < 0) {
      expect(() => doubled.value).toThrow(error)
      expect(() => doubled.peek()).toThrow(error)
      expect(errorOf(doubled)).toBe(error)
      expect(seen).toBe(error)
    }
    else {
      expect(seen).toBe(value * 2)
      expect(errorOf(doubled)).toBeUndefined()
    }
    // Reading again doesn't compute again
    expect(evaluations).toBe(before)
  }
}))

test.prop([fc.integer({ min: 0, max: 12 }), fc.boolean()])(
  "effects that write and re-read converge; cleanup is untracked and precedes every rerun", (limit, explicit) => owned(() => {
    const source = r(0)
    const hidden = r(0)
    const log: string[] = []
    const f = () => {
      const value = source.value
      log.push(`run ${value}`)
      if (value < limit)
        source.value++
      hidden.peek()
      source.value
      flush()
      return () => {
        hidden.value
        log.push(`stop ${value}`)
      }
    }
    const stop = explicit ? watch([source], f) : watch(f)
    flush()
    hidden.value++
    flush()
    stop()
    stop()

    expect(log).toEqual(Array.from({ length: limit + 1 }, (_, i) => [`run ${i}`, `stop ${i}`]).flat())
  })
)

test.prop([fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 25 })])(
  "nested effects are replaced with their run and all cleanups run exactly once", sizes => {
    const scope = new Scope(null)
    const size = r(0)
    const source = r(0)
    let runs = 0
    let made = 0
    let cleaned = 0
    runIn(scope, () => watch(() => {
      for (let i = 0; i < size.value; i++)
        watch(() => {
          source.value
          runs++
          made++
          return () => {
            cleaned++
          }
        })
    }))

    try {
      for (const n of sizes) {
        size.value = n
        flush()
        const before = runs
        source.value++
        flush()
        expect(runs - before).toBe(n)
        expect(made - cleaned).toBe(n)
      }
    }
    finally {
      scope.dispose()
      scope.dispose()
    }
    expect(cleaned).toBe(made)

    const before = runs
    source.value++
    flush()
    expect(runs).toBe(before)
  }
)

test.prop([writes])("batches defer explicit flush and preserve consistent derived results", values => owned(() => {
  const a = r(0)
  const b = r(0)
  const sign = r(() => Math.sign(a.value))
  const isPositive = r(() => sign.value > 0)
  let seen = 0
  watch(() => {
    a.value
    b.value
    seen++
  })
  flush()

  for (const value of values) {
    const before = seen
    batch(() => {
      a.value = value
      batch(() => {
        b.value++
        flush()
      })
      expect(seen).toBe(before)
    })
    expect(seen).toBe(before + 1)
    expect(sign.value).toBe(Math.sign(value))
    // A derived value is as of what it read, whether or not its value changed, and so is one reading it that didn't recompute
    expect(isPositive.value).toBe(value > 0)
  }
}))

test.prop([writes])("a derived value with a derived key as its only dependency keeps its value until the key changes", values => owned(() => {
  const source = r(1)
  const key = r(() => Math.floor(source.value / 3))
  const derived = r([key], () => source.value)
  let accepted = 1
  let lastKey = 0
  const stop = watch(() => {
    derived.value
  })
  flush()

  for (const value of values) {
    source.value = value
    const nextKey = Math.floor(value / 3)
    if (nextKey !== lastKey) {
      lastKey = nextKey
      accepted = value
    }
    expect(derived.value).toBe(accepted)
    flush()
  }
  stop()

  const nan = r([r(() => NaN)], () => source.value)
  const before = nan.value
  source.value++
  expect(nan.value).toBe(before)
}))

test("a diamond is glitch-free: effects and derived values only see consistent inputs", () => owned(() => {
  const source = r(1)
  const doubled = r(() => source.value * 2)
  const plusOne = r(() => source.value + 1)
  const sum = r(() => doubled.value + plusOne.value)
  const seen: number[] = []
  watch(() => {
    seen.push(sum.value)
    expect(doubled.value).toBe(plusOne.value * 2 - 2)
  })
  flush()

  source.value = 2
  flush()
  source.value = 3
  flush()
  expect(seen).toEqual([4, 7, 10])
}))

test("derived values own nothing; an effect's run makes a scope of its own, disposed before the next run, and a scope made in a disposed one is disposed", () => {
  const source = r(0)
  const inDerived = r(() => {
    source.value
    return getScope()
  })
  // What a derived value's getter makes belongs to whoever reads it
  expect(inDerived.value).toBeUndefined()
  const scope = new Scope(null)
  runIn(scope, () => {
    const again = r(() => getScope())
    expect(again.value).toBe(scope)
  })

  const scopes: Scope[] = []
  const stop = watch(() => {
    source.value
    scopes.push(getScope()!)
  })
  flush()
  source.value++
  flush()
  expect(scopes.length).toBe(2)
  expect(scopes[0]).not.toBe(scopes[1])
  expect(scopes[0]!.isDisposed).toBe(true)
  expect(scopes[1]!.isDisposed).toBe(false)
  stop()
  expect(scopes[1]!.isDisposed).toBe(true)

  // A run that throws has no cleanup, so what it made is disposed right away
  const spy = reports()
  let failed: Scope | undefined
  const stopFailing = watch(() => {
    failed = getScope()
    throw Error("run")
  })
  flush()
  expect(failed!.isDisposed).toBe(true)
  expect(spy).toHaveBeenCalledOnce()
  stopFailing()
  spy.mockRestore()

  scope.dispose()
  expect(new Scope(scope).isDisposed).toBe(true)
  let runs = 0
  runIn(scope, () => watch(() => {
    runs++
  }))
  runIn(scope, () => watch([source], () => { runs++ }, { skipFirst: true }))
  source.value++
  flush()
  expect(runs).toBe(0)
})

test("a write while a watched derived value computes, to something it read before, isn't lost", () => owned(() => {
  const a = r(0)
  const log = r(0)
  const sum = r(() => {
    const seen = log.value
    const value = a.value
    if (value === 1)
      log.value = 5
    return value + seen
  })
  let sink = -1
  watch(() => { sink = sum.value })
  flush()
  expect(sink).toBe(0)
  a.value = 1
  flush()
  expect(log.peek()).toBe(5)
  expect(sum.peek()).toBe(6)
  expect(sink).toBe(6)
}))

test("a write while a watched derived value computes doesn't hide a cycle through itself", () => owned(() => {
  const spy = reports()
  const a = r(0)
  const isOn = r(false)
  const self: Read<number> = r(() => {
    const seen = a.value
    if (!isOn.value)
      return seen
    if (seen === 0)
      a.value = 1
    return self.value
  })
  watch(() => {
    self.value
  })
  flush()
  isOn.value = true
  flush()
  expect(a.peek()).toBe(1)
  expect(errorOf(self)).toEqual(Error("Cycle detected while computing a derived value"))
  expect(spy).toHaveBeenCalledOnce()
}))

test("an effect stopped from inside a derived value stays stopped after subsequent reads", () => {
  const a = r(0), b = r(0)
  let runs = 0
  const stop = watch(() => {
    runs++
    if (a.value === 1) r(() => stop()).value
    b.value
  })
  flush(); a.value = 1; flush()
  b.value = 1; a.value = 2; flush()
  expect(runs).toBe(2)
})

test("cycles fail and recover; sources and derived values are told apart", () => {
  const enabled = r(false)
  const self: Read<number> = r(() => enabled.value ? self.value : 1)
  expect(self.value).toBe(1)

  enabled.value = true
  expect(() => self.value).toThrow(/Cycle/)
  enabled.value = false
  expect(self.value).toBe(1)

  expect(isReactive(self)).toBe(true)
  expect(isReactive(enabled)).toBe(true)
  expect(isReactive({ value: 1, peek: () => 1 })).toBe(false)
  expect(errorOf(enabled)).toBeUndefined()
})

test("reports isolate effect/cleanup failures and deduplicate a shared error", () => owned(() => {
  const spy = reports()
  const source = r(0)
  const error = Error("shared")
  const cleanupError = Error("cleanup")
  const bad = r(() => {
    source.value
    throw error
  })
  watch(() => {
    bad.value
  })
  watch(() => {
    bad.value
  })
  let seen = -1
  let disposed = 0
  const stop = watch(() => {
    getScope()!.own(() => { disposed++ })
    seen = source.value
    return () => {
      throw cleanupError
    }
  })
  flush()
  source.value++
  flush()
  stop()

  expect(seen).toBe(1)
  expect(disposed).toBe(2)
  expect(spy.mock.calls.map(([e]) => e)).toEqual([error, cleanupError])
}))

test("stop during body or cleanup stops subsequent work and cleans up once", () => owned(() => {
  for (const duringBody of [true, false]) {
    const source = r(0)
    let runs = 0
    let cleanups = 0
    const stop = watch(() => {
      runs++
      if (duringBody)
        stop()
      source.value
      return () => {
        cleanups++
        stop()
      }
    })
    flush()
    source.value++
    flush()
    stop()
    expect([runs, cleanups]).toEqual([1, 1])
  }
}))

test("effects run in creation order even when dependency order changes", () => owned(() => {
  const gate = r(false)
  const source = r(0)
  const seen: string[] = []
  watch(() => {
    if (gate.value)
      source.value
    seen.push("a")
  })
  watch(() => {
    source.value
    seen.push("b")
  })
  flush()
  gate.value = true
  flush()
  seen.length = 0

  source.value++
  flush()
  expect(seen).toEqual(["a", "b"])
}))

test("scopes dispose in reverse order, detach early stops, and restore context after throws", () => {
  const parent = new Scope(null)
  const detached = new Scope(null)
  const seen: number[] = []
  const child = runIn(parent, () => new Scope())
  const early = child.own(() => {
    seen.push(1)
  })
  child.own(() => {
    seen.push(2)
  })
  early()
  early()

  expect(() => runIn(parent, () => {
    expect(getScope()).toBe(parent)
    throw Error("test")
  })).toThrow("test")
  expect(getScope()).toBeUndefined()

  parent.dispose()
  parent.dispose()
  expect(seen).toEqual([1, 2])
  expect(detached.isDisposed).toBe(false)
  detached.dispose()

  // Given to a disposed scope, a stop runs right away
  child.own(() => {
    seen.push(3)
  })
  expect(seen).toEqual([1, 2, 3])
})

test.prop([fc.array(fc.constantFrom("write" as const, "ask" as const), { maxLength: 30 }), fc.boolean()])(
  "a scope's signal aborts exactly when the scope is disposed, with its children's, whenever it's first asked for; a watch run's is aborted as the run is superseded or stopped, and never while the run is current",
  (steps, askChild) => {
    const parent = new Scope(null)
    const child = new Scope(parent)
    const early = askChild ? child.signal : undefined
    expect(parent.signal.aborted).toBe(false)
    expect(parent.signal).toBe(parent.signal)

    const source = r(0)
    const signals: AbortSignal[] = []
    runIn(parent, () => watch(() => {
      source.value
      signals.push(getScope()!.signal)
    }))
    flush()
    for (const step of steps) {
      if (step === "write")
        source.value++
      flush()
      // Every run but the latest is over, and its signal says so
      expect(signals.map(signal => signal.aborted)).toEqual(signals.map((_, i) => i < signals.length - 1))
    }
    expect(signals).toHaveLength(1 + steps.filter(step => step === "write").length)

    let heard = 0
    parent.signal.addEventListener("abort", () => heard++)
    parent.dispose()
    parent.dispose()
    expect(heard).toBe(1)
    expect(parent.signal.aborted).toBe(true)
    expect(signals.every(signal => signal.aborted)).toBe(true)
    // A signal first asked for after disposal is aborted already
    expect(child.signal.aborted).toBe(true)
    expect(early?.aborted ?? true).toBe(true)
  }
)

vitestTest("a scope is disposed at the end of the block that's using it", () => {
  let signal: AbortSignal
  {
    using scope = new Scope(null)
    signal = scope.signal
    expect(signal.aborted).toBe(false)
  }
  expect(signal.aborted).toBe(true)
})

test("effects start in a microtask and disposal cancels a queued first run", async () => {
  const source = r(0)
  let runs = 0
  const stop = watch(() => {
    source.value
    runs++
  })
  expect(runs).toBe(0)
  await Promise.resolve()
  expect(runs).toBe(1)

  source.value++
  source.value++
  await Promise.resolve()
  expect(runs).toBe(2)
  stop()

  const canceled = watch(() => {
    runs++
  })
  canceled()
  await Promise.resolve()
  expect(runs).toBe(2)
})

// vitest's own, as @fast-check/vitest 0.5 calls vitest 5's skipIf without the this it needs
vitestTest.skipIf(!globalThis.gc)("sources don't retain abandoned or formerly observed derivations", async () => {
  const source = r(0)
  const refs: WeakRef<object>[] = []
  ;(() => {
    for (let i = 0; i < 100; i++) {
      const derived = r(() => source.value + i)
      derived.value
      refs.push(new WeakRef(derived))
    }
    const watched = r(() => source.value * 2)
    refs.push(new WeakRef(watched))
    const stop = watch(() => {
      watched.value
    })
    flush()
    stop()
  })()

  source.value++
  await new Promise(resolve => setTimeout(resolve))
  globalThis.gc!()
  expect(refs.every(ref => !ref.deref())).toBe(true)
})


test.prop([writes])("writes during derivation don't swallow later notifications", values => owned(() => {
  const input = r(0)
  const other = r(0)
  const copy = r(() => {
    const value = input.value
    other.value = value
    return value
  })
  const positive = r(() => copy.value > 0)
  let observed: boolean | undefined
  watch(() => { observed = positive.value })
  flush()
  for (const value of [1, 2, 0, ...values]) {
    input.value = value
    flush()
    expect(observed).toBe(value > 0)
  }
}))
