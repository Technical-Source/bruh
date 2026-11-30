import { expect, afterEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { abortSignalAnyPolyfill } from "./abort-signal-any.mts"
import { promiseWithResolversPolyfill } from "./promise-with-resolvers.mts"

const native = { any: AbortSignal.any, withResolvers: Promise.withResolvers }

/** Each polyfill as installed where the platform lacks what it fills */
const polyfilled = () => {
  delete (AbortSignal as { any?: unknown }).any
  delete (Promise as { withResolvers?: unknown }).withResolvers
  abortSignalAnyPolyfill()
  promiseWithResolversPolyfill()
  const filled = { any: AbortSignal.any, withResolvers: Promise.withResolvers }
  Object.assign(AbortSignal, { any: native.any })
  Object.assign(Promise, { withResolvers: native.withResolvers })
  return filled
}

afterEach(() => {
  Object.assign(AbortSignal, { any: native.any })
  Object.assign(Promise, { withResolvers: native.withResolvers })
})

test("each leaves the platform's own alone", () => {
  abortSignalAnyPolyfill()
  promiseWithResolversPolyfill()
  expect(AbortSignal.any).toBe(native.any)
  expect(Promise.withResolvers).toBe(native.withResolvers)
})

test.prop([
  fc.integer({ min: 0, max: 4 }),
  fc.array(fc.nat(3)),
  fc.array(fc.nat(3), { maxLength: 6 })
])("a combined signal aborts as the platform's does: when the first of its signals does, with that one's reason, and once", (count, already, later) => {
  const { any } = polyfilled()
  const run = (combine: typeof AbortSignal.any) => {
    const controllers = Array.from({ length: count }, () => new AbortController())
    for (const i of already)
      controllers[i]?.abort(`before ${i}`)
    const combined = combine(controllers.map(({ signal }) => signal))
    const seen: unknown[] = []
    combined.addEventListener("abort", () => seen.push(combined.reason))
    for (const i of later)
      controllers[i]?.abort(`after ${i}`)
    return { aborted: combined.aborted, reason: combined.reason, seen }
  }
  expect(run(any)).toEqual(run(native.any))
})

test.prop([fc.boolean(), fc.anything()])("a promise with its resolvers settles as the platform's does", async (resolves, value) => {
  const { withResolvers } = polyfilled()
  const settle = async (make: typeof Promise.withResolvers) => {
    const { promise, resolve, reject } = make.call(Promise) as PromiseWithResolvers<unknown>
    if (resolves)
      resolve(value)
    else
      reject(value)
    return promise.then(value => ({ value }), reason => ({ reason }))
  }
  expect(await settle(withResolvers)).toEqual(await settle(native.withResolvers))
})
