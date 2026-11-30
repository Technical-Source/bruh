// State an authority owns, as this context has it: what the authority last said, with what's proposed here and not
// yet answered laid over it. Once answered, an edit's proposal gives way to what the authority says, and once
// refused, it's gone. A policy says how a kind of data does that. The document (in memory, or kept by bruh/kept) and
// how a message gets there are the app's. What's here is what every app wrote by hand: the overlay as a value, the
// exchange, and the status

import { r, watch, own, runIn, untrack, Scope, type Read, type Stop } from "../reactive/index.mts"
import { backoff, whileOnline, type Cadence } from "../time/index.mts"
import type { Kept } from "../kept/index.mts"

/** How an edit turned out */
export type Outcome =
  | { kind: "accepted" }
  | { kind: "refused", reason: string }
  /** Newer edits took the place of all it did before it was answered, and say what happens instead */
  | { kind: "replaced" }
  /** It was proposed as someone the authority no longer knows, so whether it took effect can't be known */
  | { kind: "unknown" }

/** How a kind of shared data works, over the app's document `D`, shown as `V`, sending `M` and answered with `A` */
export type Policy<D, V, M, A> = {
  /** What's shown: what the authority last said, with what's pending over it */
  view(doc: D): V
  /** Whether anything is still to be answered */
  isPending(doc: D): boolean
  /** What to send now, or undefined for nothing at all */
  toSend(doc: D): M | undefined
  /** The document once `message` is sent, for a protocol that keeps track of what it sent */
  sent?(doc: D, message: M): D
  /** An answer taken in: one to `sent`, or one heard without asking (`sent` undefined), as a socket hears a room */
  taken(doc: D, answer: A, sent: M | undefined): D
  /** How the edit from `before` to `after` turned out, as of `now`, or undefined while it's pending */
  outcome(before: D, after: D): (now: D) => Outcome | undefined
}

/** A replica, whose value and document are `U` (undefined) while a kept one hasn't been read */
export type Replica<D, V, A, U = never> = {
  /** What's shown */
  value:   Read<V | U>
  /** The document itself */
  doc:     Read<D | U>
  /** Whether anything is still to be answered */
  pending: Read<boolean>
  /** Why the last exchange failed, until one doesn't */
  error:   Read<unknown>
  /**
   * Edits the document, and sends what that proposes. Resolves once the edit's outcome is known, however long that
   * takes offline. Aborting `signal` stops the wait, rejecting with its reason, and the edit stays pending all the same
   */
  edit(f: (doc: D) => D, options?: { signal?: AbortSignal }): Promise<Outcome>
  /** Takes in an answer heard without asking, as from a socket */
  take(answer: A): Promise<void>
  /**
   * Exchanges now, whether or not anything is pending, as on load, coming online, or a new socket. Resolves once that
   * exchange, begun after it's asked, and those it leads to while the authority answers something new, are done: with
   * why the last failed, or undefined. It never rejects
   */
  sync(): Promise<unknown>
}

export type ReplicaOptions<M, A> = {
  /**
   * Sends a message, giving the answer, or nothing where answers come by `take`. A rejection leaves it all pending,
   * to be sent again on `retry`
   */
  send:     (message: M, signal: AbortSignal) => PromiseLike<A> | void
  /**
   * Pulses after a failed exchange, until one works. By default, a backoff from 1 s to a minute, paused while the
   * browser is offline
   */
  retry?:   Cadence
  /** How many times in a row `retry` tries again (any number by default) */
  retries?: number
  /** ms an exchange may take before it's given up on */
  timeout?: number
  /** ms an edit waits before it's sent, so edits made in a row go together: none by default */
  wait?:    number
}

const accepted: Outcome = { kind: "accepted" }

/** An exchange asked for: whether it's forced, and who waits on it */
type Asked = { force: boolean, callers: ((failure: unknown) => void)[] }

/** A document in memory, shaped as a kept one is */
const inMemory = <D,>(initial: D) => {
  const value = r(initial)
  return {
    value: value as Read<D | undefined>,
    read:  async () => value.peek(),
    edit:  async (f: (doc: D) => D) => value.value = f(value.peek())
  }
}

/** State an authority owns, in this context's memory */
export function replica<D, V, M, A>(policy: Policy<D, V, M, A>, options: ReplicaOptions<M, A> & { initial: D }): Replica<D, V, A>
/** State an authority owns, kept, so the contexts sharing it share what's pending too. Undefined until it's read */
export function replica<D, V, M, A>(policy: Policy<D, V, M, A>, options: ReplicaOptions<M, A> & { kept: Kept<D> }): Replica<D, V, A, undefined>
export function replica<D, V, M, A>(
  policy: Policy<D, V, M, A>,
  { send, retry = whileOnline(backoff([1_000, 5_000, 15_000, 60_000])), retries = Infinity, timeout, wait, ...rest }:
    ReplicaOptions<M, A> & ({ initial: D } | { kept: Kept<D> })
): Replica<D, V, A, undefined> {
  const store: Pick<Kept<D>, "value" | "read" | "edit"> = "kept" in rest ? rest.kept : inMemory(rest.initial)
  const scope = new Scope()
  const error = r<unknown>()
  // Each edit still to hear its outcome
  const settling = new Set<(doc: D) => boolean>()
  let isStarted = false
  // The exchange in flight, and another asked for once it's done: whether it's forced, and those waiting on it
  let running: AbortController | undefined
  let again: Asked | undefined
  // What was last sent, as JSON, so the same message isn't sent twice unasked
  let last: string | undefined
  let stopRetry: Stop | undefined
  let failures = 0
  // Edits waiting to be sent together
  let waiting: ReturnType<typeof setTimeout> | undefined

  // Tells each edit still waiting of the document as it is now
  const tell = (doc: D | undefined) => {
    if (doc !== undefined)
      for (const isSettled of settling)
        if (isSettled(doc))
          settling.delete(isSettled)
    return doc
  }

  // And of each change another context makes, as a tab or the service worker sharing a kept document
  const start = () => {
    if (isStarted || scope.isDisposed)
      return
    isStarted = true
    runIn(scope, () => untrack(() => watch([store.value], () => void tell(store.value.peek()))))
  }

  const stopRetrying = () => {
    stopRetry?.()
    stopRetry = undefined
  }

  // One exchange: what's to send, sent, and its answer taken in. It never throws: a failure is `error`, a retry, and
  // what it gives
  const once = async (asked: Asked): Promise<unknown> => {
    const controller = running = new AbortController()
    try {
      const message = policy.toSend(await store.read())
      const json = message === undefined ? undefined : JSON.stringify(message)
      if (message === undefined || (!asked.force && json === last))
        return
      if (policy.sent)
        await store.edit(doc => policy.sent!(doc, message))
      if (controller.signal.aborted)
        return
      last = json
      // A timer rather than AbortSignal.timeout, so a test's fake clock moves it too
      const timer = timeout === undefined ? undefined : setTimeout(() => controller.abort(new DOMException("The exchange took too long", "TimeoutError")), timeout)
      try {
        const answering = send(message, controller.signal)
        if (answering) {
          const answer = await new Promise<A>((resolve, reject) => {
            controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true })
            Promise.resolve(answering).then(resolve, reject)
            if (controller.signal.aborted)
              reject(controller.signal.reason)
          })
          const doc = tell(await store.edit(doc => policy.taken(doc, answer, message)))!
          if (policy.isPending(doc) && waiting === undefined) {
            again ??= { force: false, callers: [] }
            for (const caller of asked.callers)
              again.callers.push(caller)
            asked.callers.length = 0
          }
        }
        // A socket can hand off its message successfully before the authority answers through take().
        error.value = undefined
        failures = 0
        stopRetrying()
      }
      finally {
        clearTimeout(timer)
      }
    }
    catch (reason) {
      if (scope.isDisposed)
        return
      // Unanswered, it may or may not have arrived, so it's all sent again
      last = undefined
      const failure = reason === undefined ? new Error("Exchange failed without a reason") : reason
      error.value = failure
      if (failures++ < retries)
        stopRetry ??= retry(() => void exchange(true))
      else
        stopRetrying()
      return failure
    }
    finally {
      running = undefined
    }
  }

  // Exchanges one at a time: asked for meanwhile, the next goes once this one is done, with whatever's pending then.
  // Each resolves once an exchange begun after it's asked is done, with that one's failure
  let isBusy = false
  const exchange = (force = false) =>
    new Promise<unknown>(resolve => {
      if (scope.isDisposed)
        return resolve(undefined)
      again ??= { force: false, callers: [] }
      again.force ||= force
      again.callers.push(resolve)
      if (isBusy)
        return
      isBusy = true
      void (async () => {
        try {
          // Calls in the same turn can share the first exchange too.
          await Promise.resolve()
          for (let next: Asked | undefined = again; next && !scope.isDisposed; next = again) {
            again = undefined
            const failure = await once(next)
            next.callers.forEach(resolve => resolve(failure))
          }
        }
        finally {
          isBusy = false
          again?.callers.forEach(resolve => resolve(undefined))
          again = undefined
        }
      })()
    })

  const edit = async (f: (doc: D) => D, { signal }: { signal?: AbortSignal } = {}) => {
    start()
    failures = 0
    let isSettled: ((now: D) => Outcome | undefined) | undefined
    const now = await store.edit(doc => {
      const next = f(doc)
      isSettled = next === doc ? () => accepted : policy.outcome(doc, next)
      return next
    })
    // An edit can settle another, as a newer command replaces an older
    tell(now)
    if (policy.isPending(now)) {
      clearTimeout(waiting)
      if (wait === undefined)
        void exchange()
      else
        waiting = setTimeout(() => {
          waiting = undefined
          void exchange()
        }, wait)
    }
    return await new Promise<Outcome>((resolve, reject) => {
      const hear = (doc: D) => {
        const outcome = isSettled!(doc)
        if (outcome)
          resolve(outcome)
        return outcome !== undefined
      }
      if (hear(now))
        return
      if (signal?.aborted)
        return reject(signal.reason)
      settling.add(hear)
      signal?.addEventListener("abort", () => {
        settling.delete(hear)
        reject(signal.reason)
      }, { once: true })
    })
  }

  const take = async (answer: A) => {
    start()
    const doc = tell(await store.edit(doc => policy.taken(doc, answer, undefined)))!
    if (policy.isPending(doc))
      void exchange()
  }

  runIn(scope, () => own(() => {
    stopRetrying()
    clearTimeout(waiting)
    running?.abort()
    settling.clear()
  }))

  // Derived values over these, so reading one is what starts it, and it's still a value like any other
  const starting = <T,>(f: () => T) =>
    r(() => {
      untrack(start)
      return f()
    })

  return {
    value:   starting(() => {
      const doc = store.value.value
      return doc === undefined ? undefined : policy.view(doc)
    }),
    doc:     starting(() => store.value.value),
    pending: starting(() => {
      const doc = store.value.value
      return doc !== undefined && policy.isPending(doc)
    }),
    error,
    edit,
    take,
    sync:    () => {
      start()
      failures = 0
      return exchange(true)
    }
  }
}
