// One JSON document that outlives the page and is shared by every context that opens it: tabs, and a service worker
// that may wake with no page at all. Every edit is a function of the document as stored at that moment, run under
// the store's lock, so contexts acting at once lose nothing of each other's. Nothing here knows what the document
// means, who else should hear of it, or who decides: that's the app's

import { r, batch, own, untrack, getScope, runIn, type Read, type Stop } from "../reactive/index.mts"

/** Where a document is stored: four plain functions, as `inCache` gives, or an app's own (IndexedDB, a test's fake) */
export type Store = {
  /** Runs `f` while no other context writes the store ("shared"), or while none reads or writes it ("exclusive") */
  lock<T>(mode: LockMode, f: () => Promise<T>): Promise<T>
  /** What's stored, as JSON, or undefined for nothing */
  read(): Promise<unknown>
  write(stored: unknown): Promise<void>
  /** Calls `f` after each write by another context, until stopped */
  changed(f: () => void): Stop
}

export type Kept<D> = {
  /**
   * The document as this context last read or edited it, read again after every other context's commit. Undefined
   * until it's been read, which the first use of `value` or `error` starts
   */
  value: Read<D | undefined>
  /**
   * Why the store couldn't last be read or written, if it couldn't. Strict, the document is then as it was last
   * stored. Relaxed, it's only as durable as this context: edits still change `value`, and are stored by the next
   * edit or read that can be, unless the store holds what this context hasn't read (another's since, or anything at
   * all where it never could read), which stands instead
   */
  error: Read<unknown>
  /**
   * The document as stored now. Rejects over a newer version's, and, strict, where the store can't be read or
   * can't take the first document
   */
  read(): Promise<D>
  /**
   * Stores `f` of the document as stored now, and gives it back. `f` returning what it was given stores nothing,
   * and one that throws rejects with what it threw, with nothing changed. Rejects, too, over a newer version's, and,
   * strict, where the store can't take it, with nothing changed
   */
  edit(f: (document: D) => D): Promise<D>
}

/**
 * A document in a store. Nothing is read until first use. Where nothing is stored, the document is `initial()`,
 * and where what's stored isn't this `version`'s it's `migrate`'s reading of it (or `initial()` if that's
 * undefined), either way run under the lock and written before any context sees it, so two tabs starting at once
 * agree. What a newer version stored is never read as nothing nor written over: `read` and `edit` reject with a
 * "VersionError" DOMException, as IndexedDB does, for the page to reload into the newer app. `value` follows
 * other contexts' commits until the current scope, if any, is disposed.
 *
 * `durability` is what an edit the store can't take, as in private browsing or when full, comes to. Strict, the
 * default, it rejects and nothing changes: an edit that resolved is stored, as anything minted, numbered or
 * decided must be, or two contexts could each mint their own, or an outcome be shown that the next page never
 * hears of. Relaxed, it's made in this context's memory all the same and `error` says so: for data that merges,
 * which loses nothing by having been apart a while
 */
export const kept = <D,>(store: Store, { version, initial, migrate, durability = "strict" }: {
  version:     number
  initial:     () => D | Promise<D>
  /** What to make of something stored that isn't this version's envelope, as an older version kept it */
  migrate?:    (stored: unknown) => D | undefined
  durability?: "strict" | "relaxed"
}): Kept<D> => {
  const value = r<D>()
  const error = r<unknown>()
  // The revision of what's stored that `value` was made from (0 where nothing of this version is), and whether
  // `value` has edits the store hasn't taken
  let revision = -1
  let isUnsaved = false

  const settle = (document: D, at: number, failure?: { reason: unknown }) => {
    revision = at
    isUnsaved = failure !== undefined
    batch(() => {
      value.value = document
      error.value = failure?.reason
    })
    return document
  }

  /** What's stored: its revision, if it's this version's, and the document or whatever else is there */
  const look = async () => {
    const stored = await store.read()
    const found = Object(stored) as { version?: unknown, revision?: unknown, document?: D }
    if (typeof found.version === "number" && found.version > version)
      throw new DOMException(`The stored document's version (${found.version}) is newer than this one (${version})`, "VersionError")
    return { stored, at: found.version === version && typeof found.revision === "number" ? found.revision : 0, document: found.document as D }
  }

  const refuse = (reason: unknown): never => {
    error.value = reason
    throw reason
  }

  const edit = async (f: (document: D) => D) => store.lock("exclusive", async () => {
    const found = await look().catch((reason: unknown) => (reason as DOMException | undefined)?.name === "VersionError" ? refuse(reason) : { reason })
    // A store that can't be read isn't written either, so nothing unseen is written over
    if ("reason" in found)
      return durability === "strict" ? refuse(found.reason) : settle(f(value.peek() ?? await initial()), revision, found)
    const { stored, at } = found
    // What couldn't be stored is still the document, unless another context has stored something since; made
    // before the store was ever read, unless anything is stored at all
    const isAhead = isUnsaved && (at === revision || revision < 0 && stored === undefined)
    const base =
      isAhead ? value.peek() as D :
      at      ? found.document :
                (stored === undefined ? undefined : migrate?.(stored)) ?? await initial()
    const next = f(base)
    if (at && next === base && !isAhead)
      return settle(next, at)
    try {
      await store.write({ version, revision: at + 1, document: next })
      return settle(next, at + 1)
    }
    catch (reason) {
      return durability === "strict" ? refuse(reason) : settle(next, at, { reason })
    }
  })

  // Only what's stored as it is can be had without writing; the rest is an edit that changes nothing
  const read = async () =>
    await store.lock("shared", async () => {
      const found = await look().catch(() => undefined)
      return found?.at && !isUnsaved ? { document: settle(found.document, found.at) } : undefined
    }).then(had => had ? had.document : edit(document => document))

  let isFollowing = false
  const follow = () => {
    if (isFollowing)
      return
    isFollowing = true
    const again = () => void read().catch(() => {})
    own(store.changed(again))
    again()
  }
  const scope = getScope()
  const following = <V,>(of: Read<V>) =>
    r(() => {
      runIn(scope, () => untrack(follow))
      return of.value
    })

  return { value: following(value), error: following(error), read, edit }
}

/**
 * A store in Cache Storage, which pages and service workers share (and localStorage isn't): one JSON entry of the
 * cache named, at `key` (a path, like "/prefs.json"), under a Web Lock, with a notice on a BroadcastChannel after
 * each write. The lock is the entry's own unless one is named, as one that earlier versions of an app took
 */
export const inCache = ({ cache, key, lock = `${cache}${key}` }: { cache: string, key: string, lock?: string }): Store => {
  let channel: BroadcastChannel | undefined
  const notices = () => channel ??= new BroadcastChannel(`${cache}${key}`)
  return {
    lock: (mode, f) => navigator.locks.request(lock, { mode }, f) as ReturnType<typeof f>,
    // Opening a cache makes it, so a context that only looks leaves none behind
    read: async () =>
      await caches.has(cache) ? (await (await caches.open(cache)).match(key))?.json() as unknown : undefined,
    write: async stored => {
      await (await caches.open(cache)).put(key, new Response(JSON.stringify(stored), { headers: { "content-type": "application/json" } }))
      notices().postMessage(null)
    },
    changed: f => {
      notices().addEventListener("message", f)
      return () => notices().removeEventListener("message", f)
    }
  }
}
