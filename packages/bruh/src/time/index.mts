// Values that follow time: cadences, values sampled on one, and values observed by asking for them

import { r, watch, untrack, own, runIn, Scope, type Read, type Stop, type IsEqual } from "../reactive/index.mts"

//#region Cadences

/** Starts calling `pulse` on some schedule, until stopped. A test passes one it pulses by hand */
export type Cadence = (pulse: () => void) => Stop

/** A pulse every `ms` */
export const every = (ms: number): Cadence => pulse => {
  const id = setInterval(pulse, ms)
  return () => clearInterval(id)
}

/** A pulse before every repaint */
export const frame = (): Cadence => pulse => {
  let id = requestAnimationFrame(function tick() {
    id = requestAnimationFrame(tick)
    pulse()
  })
  return () => cancelAnimationFrame(id)
}

/** A pulse after each delay in turn, from the first each time it's started, and after the last one over and over */
export const backoff = (delays: number[]): Cadence => pulse => {
  let i = 0
  let id: ReturnType<typeof setTimeout>
  const wait = () => {
    id = setTimeout(() => {
      wait()
      pulse()
    }, delays[Math.min(i++, delays.length - 1)])
  }
  wait()
  return () => clearTimeout(id)
}

/**
 * A cadence that only runs while the browser is online: it stops when the browser goes offline, and pulses once it's
 * back, starting over. Where there's no way to tell, as on a server, it always runs
 */
export const whileOnline = (cadence: Cadence): Cadence => pulse => {
  if (typeof globalThis.navigator?.onLine !== "boolean" || typeof globalThis.addEventListener !== "function")
    return cadence(pulse)

  let stop = navigator.onLine ? cadence(pulse) : undefined
  const online = () => {
    stop ??= cadence(pulse)
    pulse()
  }
  const offline = () => {
    stop?.()
    stop = undefined
  }
  addEventListener("online", online)
  addEventListener("offline", offline)
  return () => {
    removeEventListener("online", online)
    removeEventListener("offline", offline)
    stop?.()
  }
}

//#endregion

//#region Sampling

/**
 * `f()` now, and again on each pulse, until the current scope is disposed. `f` isn't tracked: what it reads is read
 * again on the next pulse, not when it changes
 */
export const sampled = <T,>(f: () => T, cadence: Cadence, { isEqual }: { isEqual?: IsEqual<T> } = {}): Read<T> => {
  const value = r(untrack(f), { isEqual })
  own(cadence(() => {
    value.value = untrack(f)
  }))
  return value
}

//#endregion

//#region Observing

/**
 * Evaluates an input to its result, a promise of it, or an async iterable of results (as an async generator's), each
 * replacing the one before as it comes, and the last standing once it ends, so it's pending until then. An async
 * iterable is always read this way, so one that's itself the result has to be returned inside something else. The
 * signal aborts once the evaluation is superseded, timed out or stopped, which is what stops one that's waiting, as
 * `fetch` or `bruh/json`'s `parsed` do when given it
 */
export type Evaluate<I, T> = (input: I, signal: AbortSignal) => T | PromiseLike<T> | AsyncIterable<T>

/** An observed value: the last result apart from whether one is still coming and whether asking last failed */
export type Observed<T> = {
  /** The last result and when it came. One an evaluation yielded on its way to its last is `partial` until it ends */
  last:    Read<{ value: T, received: number, partial?: true } | undefined>
  /** Whether a result is still coming: an evaluation is in flight, or a failed one is to be tried again */
  pending: Read<boolean>
  /** Why the latest evaluation to end failed, if it did. With nothing pending, it's been given up on */
  error:   Read<unknown>
  /** Starts asking, if it hasn't: what first reading `last`, `pending` or `error` does, for a caller that reads none yet */
  start(): void
  stop():  void
}

export type ResourceOptions<T> = {
  /** Pulses after a failure, until a success, a new input, or going inactive */
  retry?:   Cadence
  /** How many times in a row `retry` may try again before the failure stands (any number of times by default) */
  retries?: number
  /** ms an evaluation may take before it's aborted, and has failed, whether or not it heeds the abort */
  timeout?: number
  /** Whether a result is the same as the last, whose identity is then kept (while `received` moves on) */
  isEqual?: IsEqual<T>
  /**
   * Called with each result once it's no longer the last: replaced by a newer one, arrived from an evaluation that's
   * been superseded, or the last when this stops (which leaves none). Every result is the last or released, never
   * both, and released once
   */
  release?: (value: T) => void
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.asyncIterator in value

/**
 * What a resource and a poll are: an input evaluated when it changes, superseding the evaluation in flight, and on
 * each `ask()` but while one is in flight. A poll asks every `ms` while active, and inactive it asks nothing and
 * aborts what's in flight. It all starts the first time a value is read, in a scope of its own, a child of the current
 * one, rather than whatever happened to read first
 */
const observe = <I, T>(
  input: Read<I>,
  evaluate: Evaluate<I, T>,
  { retry, retries = Infinity, timeout, isEqual = Object.is, release, every: ms, active }:
    ResourceOptions<T> & { every?: number, active?: Read<boolean> }
): Observed<T> & { refresh(): void } => {
  const scope = new Scope()
  const last = r<{ value: T, received: number, partial?: true }>()
  const pending = r(false)
  const error = r<unknown>()
  // The evaluation in flight, the only one whose results are taken
  let running: AbortController | undefined
  let stopRetry: Stop | undefined
  let stopPolling: Stop | undefined
  let failures = 0
  let isStarted = false

  const isActive = () => !scope.isDisposed && (active?.peek() ?? true)

  const settle = () => {
    pending.value = running !== undefined || stopRetry !== undefined
  }

  const cancel = () => {
    const controller = running
    running = undefined
    controller?.abort()
  }

  const stopRetrying = () => {
    stopRetry?.()
    stopRetry = undefined
    failures = 0
  }

  // Every result is taken here or released, which is what keeps `release`'s promise
  const take = (value: T, partial: boolean) => {
    const previous = last.peek()
    const kept = previous && isEqual(previous.value, value) ? previous.value : value
    last.value = { value: kept, received: Date.now(), ...partial && { partial: true as const } }
    if (previous && !Object.is(previous.value, kept))
      release?.(previous.value)
    if (!Object.is(value, kept))
      release?.(value)
  }

  const run = () => {
    cancel()
    const controller = running = new AbortController()
    // A timer's deadline rather than AbortSignal.timeout's, so it keeps the page's clock, as a test moves it
    const deadline = new AbortController()
    const timer = timeout === undefined ? undefined : setTimeout(() => deadline.abort(new DOMException("The evaluation took too long", "TimeoutError")), timeout)
    const signal = timeout === undefined ? controller.signal : AbortSignal.any([controller.signal, deadline.signal])
    const isCurrent = () => running === controller

    const ended = (failure?: { reason: unknown }) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", aborted)
      if (!isCurrent())
        return
      running = undefined
      error.value = failure?.reason
      if (failure && retry && failures++ < retries)
        stopRetry ??= retry(ask)
      else
        stopRetrying()
      settle()
    }
    const aborted = () => ended({ reason: signal.reason })
    signal.addEventListener("abort", aborted, { once: true })

    const evaluated = async () => {
      const result = await evaluate(input.peek(), signal)
      if (!isAsyncIterable(result))
        return isCurrent() ? take(result, false) : release?.(result)
      let yielded = false
      // Leaving the loop early ends the iterable, as a generator's `finally` expects
      for await (const value of result as AsyncIterable<T>) {
        if (!isCurrent())
          return release?.(value)
        take(value, yielded = true)
      }
      const got = last.peek()
      if (yielded && isCurrent() && got)
        last.value = { value: got.value, received: Date.now() }
    }
    evaluated().then(() => ended(), reason => ended({ reason }))
    settle()
  }

  const ask = () => {
    if (!running && isActive())
      run()
  }

  const changed = () => {
    stopRetrying()
    if (isActive())
      run()
    settle()
  }

  const activated = (isNow: boolean) => {
    stopPolling?.()
    stopPolling = isNow && ms !== undefined ? every(ms)(ask) : undefined
    if (isNow)
      return ask()
    cancel()
    stopRetrying()
    settle()
  }

  runIn(scope, () => own(() => {
    stopPolling?.()
    cancel()
    stopRetrying()
    settle()
    // A released result is no longer anyone's to read
    const got = last.peek()
    last.value = undefined
    if (got)
      release?.(got.value)
  }))

  const start = () => {
    if (isStarted || scope.isDisposed)
      return
    isStarted = true
    runIn(scope, () => untrack(() => {
      changed()
      watch([input], changed, { skipFirst: true })
      activated(isActive())
      if (active)
        watch([active], () => activated(active.peek()), { skipFirst: true })
    }))
  }

  // Derived values over these, so reading one is what's noticed, and it's still a value like any other
  const starting = <V,>(value: Read<V>) =>
    r(() => {
      start()
      return value.value
    })

  return {
    last:    starting(last),
    pending: starting(pending),
    error:   starting(error),
    start,
    stop:    () => scope.dispose(),
    refresh: () => {
      start()
      ask()
    }
  }
}

/**
 * The result of evaluating an input, asked for again whenever the input changes, which aborts the evaluation in
 * flight. Nothing is evaluated until `last`, `pending` or `error` is first read, or `start()` is called
 */
export const resource = <I, T>(input: Read<I>, evaluate: Evaluate<I, T>, options: ResourceOptions<T> = {}): Observed<T> =>
  observe(input, evaluate, options)

/**
 * The result of evaluating an input, asked for again every `every` ms while active, and whenever the input changes.
 * A pulse while an evaluation is in flight is skipped. While inactive nothing is scheduled and the evaluation in
 * flight is aborted, and becoming active asks at once. Nothing is evaluated until `last`, `pending` or `error` is
 * first read, or `start()` or `refresh()` is called
 */
export const poll = <I, T>(
  input: Read<I>,
  evaluate: Evaluate<I, T>,
  options: ResourceOptions<T> & { every: number, active?: Read<boolean> }
): Observed<T> & { refresh(): void } =>
  observe(input, evaluate, options)

//#endregion
