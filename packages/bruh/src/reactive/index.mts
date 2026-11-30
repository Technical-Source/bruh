// Reactive values, their dependencies, and the lifetimes of effects.

/** A reactive value to read: tracked by `.value`, untracked by `.peek()` */
export interface Read<T> {
  readonly value: T
  peek(): T
}

/** A reactive value to read and write */
export interface Write<T> extends Read<T> {
  value: T
}

export type IsEqual<T> = {
  bivarianceHack(a: T, b: T): boolean
}["bivarianceHack"]

export type Stop = () => void

export type Cleanup = () => void

type State = "fresh" | "stale" | "dirty" | "running" | "unchecked"

//#region Reactive values

// A computation's read of a source: in the computation's inputs in read order, and in the source's users while it's watched
type Edge = {
  source: Source<any> | Derived<any>
  target: Derived<any> | Effect
  // The source's revision when it was read
  seen: number
  next?: Edge
  prevUser?: Edge
  nextUser?: Edge
}

// Counts writes, so a derived value nothing watches knows it's up to date if nothing was written since it checked
let version = 0
let batchDepth = 0
// The computation collecting inputs now
let observer: Derived<any> | Effect | undefined
let queue: Effect[] = []
let isFlushScheduled = false
let isFlushing = false
let isFlushDeferred = false
let effectCount = 0

const isSameValueZero = (a: unknown, b: unknown) =>
  a === b || (a !== a && b !== b)

class Source<T> implements Write<T> {
  cached: T
  equal: IsEqual<T>
  // Counts changes, so a reader can tell if this changed since it read it
  revision = 0
  users?: Edge

  constructor(value: T, equal: IsEqual<T> = isSameValueZero) {
    this.cached = value
    this.equal = equal
  }

  peek() {
    return this.cached
  }

  get value() {
    if (observer)
      connect(this, observer)
    return this.cached
  }

  set value(value: T) {
    if (this.equal(this.cached, value))
      return
    this.cached = value
    this.revision++
    version++
    invalidate(this)
  }
}

class Derived<T> implements Read<T> {
  // The value, or the error its compute threw
  cached: T = undefined as T
  thrown = false
  equal: IsEqual<T>
  compute: () => T
  revision = 0
  users?: Edge
  state: State = "dirty"
  verified = -1
  inputs?: Edge
  cursor?: Edge

  constructor(compute: () => T, equal: IsEqual<T> = isSameValueZero) {
    this.compute = compute
    this.equal = equal
  }

  peek() {
    this.update()
    if (this.thrown)
      throw this.cached
    return this.cached
  }

  get value() {
    // Checked here too, so an up to date value is read without a call
    if (this.verified !== version)
      this.update()
    if (observer)
      connect(this, observer)
    if (this.thrown)
      throw this.cached
    return this.cached
  }

  // Validate inputs before computing; equal results leave readers unchanged.
  update() {
    if (this.verified === version)
      return
    if (this.state === "running")
      throw new Error("Cycle detected while computing a derived value")

    // Writes while computing might not be reflected, so it checks again after one
    const verified = version
    // A watched value is up to date unless stale, and an unwatched one always checks its inputs
    const mightHaveChanged = !this.users || this.state === "stale" || this.state === "unchecked"
    if (this.state !== "dirty" && !(mightHaveChanged && inputChanged(this))) {
      this.state = "fresh"
      this.verified = verified
      return
    }

    const previousObserver = observer
    observer = this
    this.cursor = undefined
    this.state = "running"
    try {
      const value = this.compute()
      // The first value is kept without comparing, as is one replacing an error
      if (!this.revision || this.thrown || !this.equal(this.cached, value)) {
        this.cached = value
        this.thrown = false
        this.revision++
      }
    }
    // An error is a change too, rethrown to readers until an input changes and it computes again
    catch (error) {
      this.cached = error as T
      this.thrown = true
      this.revision++
    }
    finally {
      disconnectUnread(this)
      observer = previousObserver
      // A write while computing might have been to something it read, so then it checks its inputs again when next read
      // Unlike an invalidated (stale) value, an unchecked one must still pass future invalidations to its readers.
      this.state = version === verified ? "fresh" : "unchecked"
      this.verified = verified
    }
  }
}

class Effect {
  callback: () => void | Cleanup
  cleanup?: Cleanup
  state: State = "dirty"
  isStopped = false
  order = ++effectCount
  inputs?: Edge
  cursor?: Edge

  constructor(run: () => void | Cleanup) {
    this.callback = run
  }

  update(rethrow = false) {
    if (this.isStopped)
      return
    const isDirty = this.state === "dirty" || inputChanged(this)
    this.state = "fresh"
    if (!isDirty)
      return

    this.cleanUp()
    // Its cleanup might have stopped it
    if (this.isStopped)
      return

    const previousObserver = observer
    observer = this
    this.cursor = undefined
    try {
      const cleanup = this.callback()
      if (typeof cleanup === "function")
        this.cleanup = cleanup
    }
    catch (error) {
      if (rethrow)
        throw error
      report(error)
    }
    finally {
      observer = previousObserver
      // It might have stopped itself while running, even from inside a derived value it read, after which it read more
      if (this.isStopped)
        this.disconnect()
      else
        disconnectUnread(this)
    }
  }

  cleanUp() {
    const { cleanup } = this
    this.cleanup = undefined
    if (cleanup)
      try {
        untrack(cleanup)
      }
      catch (error) {
        report(error)
      }
  }

  stop() {
    if (this.isStopped)
      return
    this.isStopped = true
    // Reads for the rest of a run that stopped itself aren't tracked
    if (observer === this)
      observer = undefined
    this.disconnect()
  }

  disconnect() {
    for (let edge = this.inputs; edge; edge = edge.next)
      unsubscribe(edge)
    this.inputs = this.cursor = undefined
    this.cleanUp()
  }

  schedule() {
    queue.push(this)
    if (!isFlushScheduled && !isFlushing) {
      isFlushScheduled = true
      queueMicrotask(flush)
    }
  }
}

//#endregion

//#region Dependency tracking

// Records the observer's read of a source, reusing last run's edge when it's the same read in the same order
const connect = (source: Source<any> | Derived<any>, target: Derived<any> | Effect) => {
  const previous = target.cursor
  if (previous?.source === source)
    return

  let edge = previous ? previous.next : target.inputs
  if (edge?.source !== source) {
    edge = { source, target, seen: source.revision, next: edge }
    if (previous)
      previous.next = edge
    else
      target.inputs = edge
    if (isWatched(target))
      subscribe(edge)
  }
  edge.seen = source.revision
  target.cursor = edge
}

// Drops the inputs after the cursor, which weren't read this run
const disconnectUnread = (target: Derived<any> | Effect) => {
  const { cursor } = target
  let unused = cursor ? cursor.next : target.inputs
  if (cursor)
    cursor.next = undefined
  else
    target.inputs = undefined
  if (isWatched(target))
    for (; unused; unused = unused.next)
      unsubscribe(unused)
}


// Effects, and derived values something watches, subscribe to their inputs; the rest check them when read
const isWatched = (target: Derived<any> | Effect) =>
  target instanceof Effect || target.users !== undefined

const subscribe = (edge: Edge) => {
  const { source } = edge
  // A derived value watched for the first time subscribes to its own inputs
  if (!source.users && source instanceof Derived)
    for (let input = source.inputs; input; input = input.next)
      subscribe(input)
  edge.nextUser = source.users
  if (source.users)
    source.users.prevUser = edge
  source.users = edge
}

const unsubscribe = (edge: Edge) => {
  const { source } = edge
  if (edge.prevUser)
    edge.prevUser.nextUser = edge.nextUser
  else
    source.users = edge.nextUser
  if (edge.nextUser)
    edge.nextUser.prevUser = edge.prevUser
  edge.prevUser = edge.nextUser = undefined
  // Once nothing watches a derived value, it stops watching its inputs, and checks them when read instead
  if (!source.users && source instanceof Derived)
    for (let input = source.inputs; input; input = input.next)
      unsubscribe(input)
}

// Marks everything reading a written source stale, down to the effects, which are queued
const invalidate = (source: Source<any> | Derived<any>) => {
  const stack: (Source<any> | Derived<any>)[] = [source]
  let node: Source<any> | Derived<any> | undefined
  while ((node = stack.pop()))
    for (let edge = node.users; edge; edge = edge.nextUser) {
      const { target } = edge
      if (target.state === "stale" || target.state === "dirty")
        continue
      // One that's computing now read this before the write: it marks itself stale once done (so a read of itself
      // while computing is still a cycle), and what reads it is marked now
      if (target.state !== "running")
        target.state = "stale"
      if (target instanceof Effect)
        target.schedule()
      else
        stack.push(target)
    }
}

// Checks inputs in read order, bringing derived ones up to date before comparing revisions
const inputChanged = (target: Derived<any> | Effect) => {
  for (let edge = target.inputs; edge; edge = edge.next) {
    const { source } = edge
    if (source instanceof Derived)
      source.update()
    if (source.revision !== edge.seen)
      return true
  }
  return false
}

//#endregion

//#region Scheduling and subscriptions

// Errors aren't swallowed, but reported like uncaught ones, once each (a derived value's error is rethrown to every reader)
const reportedErrors = new WeakSet<object>()

const report = (error: unknown) => {
  if (typeof error === "object" && error !== null) {
    if (reportedErrors.has(error))
      return
    reportedErrors.add(error)
  }
  if (typeof reportError === "function")
    reportError(error)
  else
    console.error(error)
}

// An effect runs before the ones made after it, like the ones its own earlier runs made
const byCreation = (a: Effect, b: Effect) => a.order - b.order

/**
 * Runs pending effects now, rather than in a microtask (or once the outermost batch ends, inside of one)
 */
export const flush = () => {
  if (batchDepth) {
    isFlushDeferred = true
    return
  }
  if (isFlushing)
    return

  isFlushing = true
  isFlushScheduled = false
  try {
    while (queue.length) {
      const wave = queue.sort(byCreation)
      queue = []
      for (const effect of wave)
        effect.update()
    }
  }
  finally {
    isFlushing = false
  }
}

/**
 * Runs `f`, deferring explicit flushes until the outermost batch ends
 */
export const batch = <T,>(f: () => T): T => {
  batchDepth++
  try {
    return f()
  }
  finally {
    if (!--batchDepth && isFlushDeferred) {
      isFlushDeferred = false
      flush()
    }
  }
}

/**
 * Runs `f` without tracking what it reads
 */
export const untrack = <T,>(f: () => T): T => {
  const previous = observer
  observer = undefined
  try {
    return f()
  }
  finally {
    observer = previous
  }
}

/**
 * Runs `run` in a microtask, and again whenever what it read changes, until stopped. It can return a cleanup,
 * run before its next run and when it stops. Errors they throw are reported
 */
const effect = (run: () => void | Cleanup): Stop => {
  const made = new Effect(run)
  made.schedule()
  return () => made.stop()
}

/**
 * Like `effect`, but run now, so what it makes is there right away (an error it throws now is thrown, and stops it)
 */
export const effectNow = (run: () => void | Cleanup): Stop => {
  const made = new Effect(run)
  try {
    made.update(true)
  }
  catch (error) {
    made.stop()
    throw error
  }
  return () => made.stop()
}

/**
 * Like `effect`, but subscribed to `sources` now, so it only runs once one of them changes after this call
 */
export const effectOnChange = (sources: Iterable<Read<unknown>>, run: () => void | Cleanup): Stop => {
  const made = new Effect(run)
  made.state = "fresh"
  const previous = observer
  observer = made
  try {
    for (const source of sources)
      touch(source as Source<unknown> | Derived<unknown>)
  }
  finally {
    observer = previous
  }
  return () => made.stop()
}

// A tracked read that doesn't throw
const touch = (source: Read<unknown>) => {
  if (source instanceof Derived)
    source.update()
  if (observer)
    connect(source as Source<unknown> | Derived<unknown>, observer)
}

export const isReactive = (x: unknown): x is Read<unknown> =>
  x instanceof Source || x instanceof Derived

/**
 * The error a derived value's compute threw, which `.value` and `.peek()` rethrow until it computes again, without tracking
 */
export const errorOf = (x: Read<unknown>): unknown => {
  if (!(x instanceof Derived))
    return undefined
  x.update()
  return x.thrown ? x.cached : undefined
}

//#endregion

//#region Ownership

// Scopes own resources independently of the dependency graph, and dispose them newest first.

// Stands for the scope of an effect's run until something asks for it, so a run that makes nothing pays nothing
const unmade = Symbol("unmade scope")

// The current scope, if any
let current: Scope | typeof unmade | undefined

/**
 * Owns what's made while it's current (effects from `watch`, child scopes, and anything given to `own`), to stop
 * it all at once. Child scopes can end earlier without ending their parent
 */
export class Scope {
  #owned?: Set<Stop>
  #release?: Stop
  #isDisposed = false
  #controller?: AbortController

  /**
   * @param parent the scope this one is disposed with: the current one by default, and none for `null`
   */
  constructor(parent: Scope | null | undefined = getScope()) {
    if (parent)
      this.#release = parent.own(() => this.dispose())
  }

  get isDisposed() {
    return this.#isDisposed
  }

  /**
   * Aborted once this scope is disposed, for whatever takes a signal (a fetch, a listener, a lock). In a `watch`
   * run, `getScope()!.signal` is aborted when the run is superseded or stopped
   */
  get signal(): AbortSignal {
    if (!this.#controller) {
      this.#controller = new AbortController()
      if (this.#isDisposed)
        this.#controller.abort()
    }
    return this.#controller.signal
  }

  /**
   * Calls `stop` once this scope is disposed (or now, if it already is)
   * @returns a function that calls `stop` early instead, once
   */
  own(stop: Stop): Stop {
    if (this.#isDisposed) {
      untrack(stop)
      return () => {}
    }
    const once = () => {
      if (this.#owned?.delete(once))
        untrack(stop)
    }
    this.#owned ??= new Set()
    this.#owned.add(once)
    return once
  }

  /**
   * Stops everything this scope owns, newest first
   */
  dispose() {
    if (this.#isDisposed)
      return
    this.#isDisposed = true
    this.#release?.()
    this.#controller?.abort()
    // Each stop forgets itself as it runs
    for (const stop of [...this.#owned ?? []].reverse())
      try {
        stop()
      }
      catch (error) {
        report(error)
      }
  }

  /** `using scope = new Scope()` disposes it at the end of the block */
  [Symbol.dispose]() {
    this.dispose()
  }
}

/**
 * The scope that what's made now belongs to, if any
 */
export const getScope = (): Scope | undefined => {
  if (current === unmade)
    current = new Scope(null)
  return current
}

/**
 * Runs `f` with `scope` as the current one (or none)
 */
export const runIn = <T,>(scope: Scope | undefined, f: () => T): T => {
  const previous = current
  current = scope
  try {
    return f()
  }
  finally {
    current = previous
  }
}

/**
 * Runs an effect's `f` with a scope of its own, made once something asks for one, and returns its cleanup, which then
 * disposes that scope too
 */
const runOwning = (f: () => void | Cleanup): void | Cleanup => {
  const previous = current
  current = unmade
  try {
    const cleanup = f()
    const scope = madeByRun()
    if (!scope)
      return cleanup
    return () => {
      try {
        if (typeof cleanup === "function")
          cleanup()
      }
      finally {
        scope.dispose()
      }
    }
  }
  catch (error) {
    madeByRun()?.dispose()
    throw error
  }
  finally {
    current = previous
  }
}

// The scope the current run made, if it asked for one
const madeByRun = () =>
  current instanceof Scope ? current : undefined

/**
 * Gives `stop` to the current scope, if any, and returns it either way (as the early stop, in a scope)
 */
export const own = (stop: Stop): Stop =>
  getScope()?.own(stop) ?? stop

//#endregion

//#region Public helpers

export type NonReactive<T = unknown> = T extends Read<any> ? never : T

export type MaybeReactive<T> = Read<T> | NonReactive<T>

export type ReactiveOptions<T> = {
  /** Whether a new value is the same as the last, so that nothing changes (SameValueZero by default) */
  isEqual?: IsEqual<T>
}

type Dependencies = Iterable<Read<unknown>> | (() => Iterable<Read<unknown>>)

// Dependencies given by a function are found untracked
const getDependencies = (dependencies: Dependencies) =>
  typeof dependencies === "function" ? untrack(dependencies) : dependencies

// Reads only the dependencies, and runs `f` untracked
const explicit = <T,>(dependencies: Dependencies, f: () => T) => () => {
  for (const dependency of getDependencies(dependencies))
    touch(dependency)
  return untrack(f)
}

/** A derived value, computing `f` when read, tracking what it reads */
export function r<T>(f: () => T, options?: ReactiveOptions<T>): Read<T>
/** A derived value, tracking only the listed dependencies, and computing `f` untracked */
export function r<T>(dependencies: Dependencies, f: () => T, options?: ReactiveOptions<T>): Read<T>
/** An initially undefined source */
export function r<T>(): Write<T | undefined>
/** A source */
export function r<T>(value: T, options?: ReactiveOptions<T>): Write<T>
export function r<T>(
  value?: T | (() => T) | Dependencies,
  computeOrOptions?: ReactiveOptions<T> | (() => T),
  options?: ReactiveOptions<T>
): Read<T | undefined> {
  if (typeof computeOrOptions === "function")
    return new Derived(explicit(value as Dependencies, computeOrOptions), options?.isEqual)
  if (typeof value === "function")
    return new Derived(value as () => T, computeOrOptions?.isEqual)
  return new Source(value as T, computeOrOptions?.isEqual)
}

/**
 * Runs `f` in a microtask, and again whenever what it read changes, until stopped (or its scope is disposed).
 * `f` can return a cleanup, run before its next run and when it stops, along with what the run made in a scope of its own
 * (like what `getScope()` or a rendered view owned). Errors they throw are reported
 * @returns a function that stops it
 */
export function watch(f: () => void | Cleanup): Stop
/**
 * Like `watch(f)`, but only the listed dependencies are tracked, and `f` runs untracked.
 * With `skipFirst`, it's subscribed right away, and only runs once a dependency changes after this call
 */
export function watch(dependencies: Dependencies, f: () => void | Cleanup, options?: { skipFirst?: boolean }): Stop
export function watch(
  fOrDependencies: (() => void | Cleanup) | Dependencies,
  f?: () => void | Cleanup,
  options?: { skipFirst?: boolean }
): Stop {
  if (!f)
    return own(effect(() => runOwning(fOrDependencies as () => void | Cleanup)))

  const dependencies = fOrDependencies as Dependencies
  const run = explicit(dependencies, () => runOwning(f))
  return own(options?.skipFirst ? effectOnChange(getDependencies(dependencies), run) : effect(run))
}

//#endregion
