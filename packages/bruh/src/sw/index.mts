// An offline-first shell for a site whose pages are their own release manifests (manifest.mts). Every page, its
// code, and its data are answered from the cache at once, and the network is checked behind them. A newer copy of a
// page is kept only once everything it names is confirmed kept, so any kept page opens whole offline. The page's
// windows are then told, so they can swap in its data or reload for its code. Hashed files never change, so they're
// kept until no generation needs them. A generation is in use if it is a kept page's current or previous copy, or if
// an open window says it runs it. A data file can ask for more than itself through the Retain shape (manifest.mts),
// so the shell knows nothing of any file's contents beyond that.
//
// shell() makes the operations over the state they share: the queue every write takes its turn on, the generations
// being staged, the downloads on their way, the writes superseded, and the quota's storm. Making one does nothing,
// and it listens to nothing. The app's own listeners on its own scope call the operations, so which cache, which
// requests are pages, files, or live, and when to install, activate, and revalidate are the app's to say.
// fetchHandler() is the one composition most apps register, written from the operations returned beside it alone.
//
// Two contracts, kept apart:
// - Answering a request is best effort about the cache. A failed put, a full quota, or a cache that won't open
//   never fails a response.
// - Staging a release is strict. A file that can't be kept, that answers as something other than what its name
//   says, or that doesn't arrive in time keeps the release from being promoted.
// Neither holds up the other's writes for long: whatever stalls is given up on at the deadline.
//
// A window hears two things from the shell, as messages from its service worker. { census: true } comes with a port,
// on which the window answers the Generation it runs. { page: html } is a newer copy of its page, kept whole

import { type Build, type Generation, buildOf, closureOf, isOlder, isRetained, isSameBuild, mergedRetain, retainOf } from "./manifest.mts"

export * from "./manifest.mts"

//#region What the shell is given

/** The part of a Cache the shell uses, which tests stand in for */
export type CacheLike = Pick<Cache, "keys" | "match" | "put" | "delete">

/** The part of a window's client the shell uses. One that can't navigate, as a worker's, is never reloaded */
export type ClientLike = {
  id:  string,
  url: string,
  postMessage(message: unknown, transfer?: Transferable[]): void,
  navigate?(url: string): Promise<unknown>
}

/** The part of a fetch event the shell uses */
export type FetchLike = {
  request:   Request,
  clientId?: string,
  respondWith(response: Promise<Response>): void,
  waitUntil(promise: Promise<unknown>): void
}

/** What the shell works through, all of it the app's to choose, and none of it touched until an operation is called */
export type Capabilities = {
  /** Opens the cache everything is kept in, each time it's used. Its name is the app's, to rename when what's kept changes meaning */
  cache:    () => Promise<CacheLike>,
  fetch:    (input: Request | string, init?: RequestInit) => Promise<Response>,
  clients:  { get(id: string): Promise<ClientLike | undefined>, matchAll(options: { type: "window" }): Promise<readonly ClientLike[]> },
  /** The origin a build's paths are fetched from */
  origin:   string,
  /** How many milliseconds a page fetch, a staging, or a put behind an answer may take, bodies included */
  deadline: number
}

/** What the shell keeps, which the cache alone can't say */
export type Policy = {
  /** The page a path is served by, where several addresses open one page; a page's own path is itself */
  pageOf:     (pathname: string) => string,
  /** Whether a kept path is a page's copy, whose head names a generation to keep. No pruning deletes one */
  isPage:     (pathname: string) => boolean,
  /** Whether a kept path is a file of a fixed name, as an icon or the web manifest is, which no pruning deletes either */
  isBrand?:   (pathname: string) => boolean,
  /**
   * What can be deleted when the origin's quota is hit, beyond what no generation needs, which goes first: each a
   * whole class of files by path, cheapest to refill first, so no record of use is needed. Pages and what they name
   * should be in none
   */
  surrender?: ((pathname: string) => boolean)[]
}

/** How a request is answered: a page, a file of a fixed name, a hashed file that never changes, or live, left alone */
export type Kind = "page" | "brand" | "hashed" | "live"

export type Routes = {
  classify: (request: Request) => Kind,
  /** The page shown offline in place of one not kept, if any */
  home?:    string
}

/**
 * The network's copy of a page. If it's one of the site's, reached at its own path, it comes with its HTML, its
 * build, and a copy to keep. A foreign one is an HTML page without a release: a captive portal's sign-in or the like
 */
export type Fresh =
  | { response: Response, isForeign?: boolean, copy?: undefined, html?: undefined, build?: undefined }
  | { response: Response, isForeign?: undefined, copy: Response, html: string, build: Build }

export type Shell = {
  /** What each open window runs, from those that answer in time */
  census(): Promise<Generation[]>,
  /** Reloads a window whose hashed file is gone, once, if it can't answer the census for itself */
  recover(clientId?: string): Promise<void>,
  /** Runs a task when every one before it is done, whatever came of them. Every write and every pruning is run in such a turn */
  serially<T>(task: () => Promise<T>): Promise<T>,
  /** Within a turn: puts a response, making room on QuotaExceededError; resolves to whether it was kept */
  keep(cache: CacheLike, request: Request | string, response: Response): Promise<boolean>,
  /** Takes a turn to keep a response behind its answer, if it's keepable and still wanted; never rejects */
  store(request: Request, response: Response, wanted?: () => boolean): Promise<unknown>,
  /** A hashed file from the network by the deadline, sharing any download of it already on its way */
  download(url: string): Promise<Response>,
  /** A hashed file's answer: the kept copy, else the network's, kept behind the answer */
  cachedFirst(event: Pick<FetchLike, "request" | "waitUntil">): Promise<Response>,
  /**
   * Within a turn: keeps everything a build names and its data requires, then runs `promote`, with all of it safe
   * from any pruning until that's done. Rejects, having run no `promote`, if anything can't be kept by the deadline
   */
  stage(cache: CacheLike, build: Build, promote?: () => Promise<unknown>): Promise<void>,
  /** The network's copy of a page, past the HTTP cache, whole by the deadline */
  fetchPage(url: string): Promise<Fresh>,
  /** Takes a turn to take in the network's copy of a page, fetched at once unless given; rejects if it couldn't be */
  revalidate(page: string, fresh?: Promise<Fresh>): Promise<void>,
  /** Within a turn: deletes every file no generation needs */
  prune(cache: CacheLike): Promise<void>,
  /** The listener for an app's fetch events, answering each as `classify` says, composed of the operations above */
  fetchHandler(routes: Routes): (event: FetchLike) => void
}

//#endregion

//#region What's kept

// Files are the same whoever asks. A server may still say they vary by Origin, which a module script's request
// carries and the worker's own fetches don't, so matches ignore Vary
const ANY = { ignoreVary: true }

/** Where a page's previous generation is kept, beside its current one, for windows that can't say they run it */
const PREVIOUS = "?gen=prev"

/**
 * How long windows get to answer the census. One that can't, being frozen or in the back-forward cache, is covered
 * by its page's previous generation
 */
const CENSUS_MS = 1000

/**
 * The content type a file's extension requires. Whatever answers in a file's place with a 200, like a captive
 * portal's sign-in page or a host's error page, fails it. A file with no entry here only mustn't be HTML
 */
const TYPE_OF: [name: RegExp, type: RegExp][] = [[/\.m?js$/, /javascript/], [/\.css$/, /css/], [/\.json$/, /json/]]

/**
 * Whether a response passes for the file its name says, by status and content type, so it can be kept at a URL that
 * never changes. This guards against something else answering in the file's place; it doesn't verify the bytes
 */
export const isKeepable = (pathname: string, response: Response) => {
  if (!response.ok)
    return false
  const type = response.headers.get("content-type") ?? ""
  const expected = TYPE_OF.find(([name]) => name.test(pathname))?.[1]
  return expected ? expected.test(type) : !/^text\/html/.test(type)
}

const pathOf = (request: Request) =>
  new URL(request.url).pathname

/** A build's generation: the build, plus what its data files (as cached) ask the cache to retain */
export const generationOf = async (cache: CacheLike, build: Build): Promise<Generation> => {
  const retains = await Promise.all(Object.values(build.data).map(async url =>
    retainOf(await (await cache.match(url, ANY))?.json().catch(() => undefined))
  ))
  return { build, retain: mergedRetain(retains) }
}

/** Deletes every file whose path passes a test */
export const deleteWhere = async (cache: CacheLike, test: (pathname: string) => boolean) => {
  for (const request of await cache.keys())
    if (test(pathOf(request)))
      await cache.delete(request)
}

//#endregion

//#region The shell

export const shell = (capabilities: Capabilities, policy: Policy): Shell => {
  const { cache: open, fetch, clients, origin, deadline } = capabilities
  const { pageOf, isPage, isBrand = () => false, surrender = [] } = policy
  const windows = () => clients.matchAll({ type: "window" })

  /** A controller that aborts at the deadline, if nothing aborts it first */
  const timed = () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("It took too long", "TimeoutError")), deadline)
    return controller
  }

  /** What a window runs, if it answers in time */
  const generationIn = (client: ClientLike) => new Promise<Generation | undefined>(resolve => {
    const { port1, port2 } = new MessageChannel()
    const answer = (generation?: Generation) => {
      port1.close()
      resolve(generation)
    }
    port1.onmessage = ({ data }) => {
      const { build, retain } = Object(data) as { build?: Partial<Build>, retain?: unknown }
      answer(build && { build: { release: build.release ?? "", code: build.code ?? [], data: build.data ?? {} }, retain: retainOf(retain) })
    }
    setTimeout(answer, CENSUS_MS)
    client.postMessage({ census: true }, [port2])
  })

  const census = async (): Promise<Generation[]> =>
    (await Promise.all((await windows()).map(generationIn))).filter(generation => generation !== undefined)

  // Windows already reloaded by recover, so one whose page fails again isn't reloaded in a loop
  const reloaded = new Set<string>()
  /**
   * Reloads a window whose hashed file is gone, if its page can't answer the census: one from before the site's
   * pages did, whose code can't recover on its own. A page that answers is left to retry its own loads
   */
  const recover = async (clientId?: string) => {
    if (!clientId || reloaded.has(clientId))
      return
    const client = await clients.get(clientId)
    if (!client || await generationIn(client))
      return
    reloaded.add(clientId)
    await client.navigate?.(client.url)
  }

  // Generations being staged, whose files survive any pruning that runs meanwhile
  const incoming = new Set<Generation>()
  const live = async () => [...incoming, ...await census()]

  /** Deletes every file no generation needs, counting the kept pages' and those the live windows report running */
  const prune = async (cache: CacheLike) => {
    const requests = await cache.keys()
    const cached = await Promise.all(requests.filter(request => isPage(pathOf(request))).map(async request =>
      generationOf(cache, buildOf(await (await cache.match(request))!.text()))
    ))
    const isNeeded = isRetained([...cached, ...await live()])
    await deleteWhere(cache, pathname => !isPage(pathname) && !isBrand(pathname) && !isNeeded(pathname))
  }

  // What's deleted when the origin's quota is hit, a rung at a time: what no generation needs, then each class of
  // files the policy surrenders. Pages always stay, and what they name does unless the policy surrenders it
  const rungs = [prune, ...surrender.map(test => (cache: CacheLike) => deleteWhere(cache, test))]
  // The rungs surrendered in the current storm of quota failures. A storm lasts until a put succeeds or the next page
  // is taken in. Every put failing during it shares each rung's surrender, pending or done, rather than climbing the
  // ladder again on its own
  let storm: Promise<void>[] = []

  const keep = async (cache: CacheLike, request: Request | string, response: Response) => {
    const surrendered = storm
    for (let rung = 0; ; ) {
      for (; rung < surrendered.length; rung++)
        await surrendered[rung]
      try {
        await cache.put(request, response.clone())
        if (storm === surrendered)
          storm = []
        return true
      }
      catch (error) {
        if ((error as Error | undefined)?.name !== "QuotaExceededError" || rung === rungs.length)
          return false
        surrendered[rung] ??= rungs[rung](cache).catch(() => {})
      }
    }
  }

  // Every cache write and every pruning runs one at a time on this queue. Only one page is taken in at a time, so
  // another's pruning never mistakes what it brings in for leftovers, and nothing is put while a pruning runs. Reads,
  // which answer requests, don't wait for it
  let queue: Promise<unknown> = Promise.resolve()
  const serially = <T,>(task: () => Promise<T>) => {
    const turn = queue.then(task, task)
    queue = turn
    return turn
  }

  /**
   * Keeps a response behind the answer if it's keepable and the cache allows; never fails the answer. A stalled body
   * holds the queue only until the deadline. A put that lands later only adds an immutable file, which pruning
   * deletes if nothing needs it
   */
  const store = (request: Request, response: Response, wanted = () => true) =>
    isKeepable(pathOf(request), response)
      ? serially(() => wanted() ? open().then(cache => Promise.race([
        keep(cache, request, response),
        new Promise(resolve => setTimeout(resolve, deadline))
      ])) : Promise.resolve()).catch(() => {})
      : Promise.resolve()

  // Hashed files on their way from the network, by URL, until all of each has come, so a page asking for one being
  // staged, or the other way around, shares the one download. After that the HTTP cache has it, if the origin serves
  // hashed files as immutable. Before then Safari's doesn't join requests still on their way, so each would download
  // it again
  const downloading = new Map<string, Promise<Response>>()

  const download = (url: string) => {
    let response = downloading.get(url)
    if (!response) {
      downloading.set(url, response = fetch(url, { signal: timed().signal }))
      response.then(response => response.clone().arrayBuffer()).catch(() => {}).finally(() => downloading.delete(url))
    }
    return response.then(response => response.clone())
  }

  // A newer network request, especially a reload, supersedes any older answer still waiting to be stored.
  const writes = new Map<string, object>()

  /**
   * A hashed file: the cached copy, unless the request says cache: "reload", as a page's retry of a failed load
   * does. Otherwise the network's, kept behind the answer, falling back to the cached copy offline
   */
  const cachedFirst = async (event: Pick<FetchLike, "request" | "waitUntil">) => {
    const { request } = event
    const copy = await open().then(cache => cache.match(request, ANY)).catch(() => undefined)
    if (copy && request.cache !== "reload")
      return copy
    // One that asks past the HTTP cache gets a download of its own
    const write = {}
    writes.set(request.url, write)
    const current = () => writes.get(request.url) === write
    const finished = () => { if (current()) writes.delete(request.url) }
    try {
      const response = await (request.cache === "default" ? download(request.url) : fetch(request)).catch(error => copy ?? Promise.reject(error))
      if (response !== copy)
        event.waitUntil(store(request, response.clone(), current).finally(finished))
      else
        finished()
      return response
    }
    catch (error) {
      finished()
      throw error
    }
  }

  /**
   * Waits for every task, aborting the rest at the first failure. The failure is thrown only once all have settled,
   * so nothing of a failed staging outlives it
   */
  const all = async (tasks: Promise<unknown>[], controller: AbortController) => {
    await Promise.allSettled(tasks.map(task => task.catch(error => controller.abort(error))))
    if (controller.signal.aborted)
      throw controller.signal.reason
  }

  /**
   * Makes sure a file is cached, fetching and keeping it if it isn't. Fails if it can't be kept, isn't what its name
   * says, or is aborted first
   */
  const ensure = async (cache: CacheLike, asset: string, signal: AbortSignal) => {
    if (await cache.match(asset, ANY))
      return
    const response = await Promise.race([download(new URL(asset, origin).href), new Promise<never>((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })])
    if (!isKeepable(asset, response))
      throw new Error(`${response.status} ${response.headers.get("content-type")} from ${asset}`)
    if (!await keep(cache, asset, response))
      throw new Error(`Couldn't keep ${asset}`)
  }

  /**
   * Caches everything a build needs by the deadline: its code and data, then what those data files say they
   * require. Its generation's retain is filled in as it goes, so no pruning meanwhile deletes any of it, nor any
   * that making room for what `promote` keeps sets off
   */
  const stage = async (cache: CacheLike, build: Build, promote: () => Promise<unknown> = async () => {}) => {
    const generation = { build, retain: retainOf(undefined) }
    incoming.add(generation)
    try {
      const controller = timed()
      const ensureAll = (assets: string[]) => all(assets.map(asset => ensure(cache, asset, controller.signal)), controller)
      await ensureAll(closureOf(build))
      generation.retain = (await generationOf(cache, build)).retain
      await ensureAll(generation.retain.required)
      await promote()
    }
    finally {
      incoming.delete(generation)
    }
  }

  /**
   * The network's copy of a page, revalidated past the browser's cache, with its HTML and build if it's one of the
   * site's. A response that isn't an HTML page, like an error, passes through without a build. So does one of the
   * site's reached by a redirect, as a path without its trailing slash is, which gets kept under its own path when
   * that's visited. An HTML page without a release meta is foreign: a captive portal's sign-in or the like. A page
   * not whole by the deadline fails
   */
  const fetchPage = async (url: string): Promise<Fresh> => {
    const response = await fetch(url, { cache: "no-cache", signal: timed().signal })
    if (!response.ok || !/^text\/html/.test(response.headers.get("content-type") ?? ""))
      return { response }
    const html = await response.clone().text()
    const build = buildOf(html)
    if (!build.release)
      return { response, isForeign: true }
    return response.redirected ? { response } : { response, copy: response.clone(), html, build }
  }

  /**
   * Takes in the network's copy of a page, fetched behind the one served, when the queue reaches it:
   * - One published before the kept copy, as from an edge not yet caught up, is ignored.
   * - The same build again changes nothing, though a republished copy replaces the page itself.
   * - A newer build is staged, and kept only once everything it needs is confirmed kept, with the copy before it
   *   kept as the page's previous generation. Then it's posted to the page's open windows, which swap in its data or
   *   reload for its code once out of view, and whatever no generation needs any more is pruned
   */
  const revalidate = (page: string, fresh = fetchPage(page)) => {
    // Its failure is this turn's, however long it waits in the queue
    fresh.catch(() => {})
    return serially(async () => {
      const { copy, html, build } = await fresh
      if (!build)
        return
      const cache = await open()
      const cached = await cache.match(page)
      const current = cached && buildOf(await cached.clone().text())
      if (current && isOlder(build, current))
        return
      // Each page taken in starts a fresh storm, whatever an earlier one gave up on
      storm = []
      if (current && isSameBuild(current, build)) {
        if (isOlder(current, build))
          await keep(cache, page, copy)
        return
      }
      await stage(cache, build, async () => {
        if (cached && !await keep(cache, page + PREVIOUS, cached))
          throw new Error(`Couldn't keep the previous ${page}`)
        if (!await keep(cache, page, copy))
          throw new Error(`Couldn't keep ${page}`)
      })
      for (const client of await windows())
        if (pageOf(new URL(client.url).pathname) === page)
          client.postMessage({ page: html })
      await prune(cache)
    })
  }

  const operations = { census, recover, serially, keep, store, download, cachedFirst, stage, fetchPage, revalidate, prune }
  return { ...operations, fetchHandler: routes => handlerOf(capabilities, policy, operations, routes) }
}

//#endregion

//#region The fetch handler

// Outside the shell, so it can reach none of the shell's state: only what the app gave and the operations it got
// back, as an app's own listener would
const handlerOf = (
  { cache: open, fetch }: Capabilities,
  { pageOf }: Policy,
  { fetchPage, revalidate, store, cachedFirst, recover }: Omit<Shell, "fetchHandler">,
  { classify, home }: Routes
) => (event: FetchLike) => {
  const { request } = event
  const kind = classify(request)

  // Pages: the cached copy right away, revalidated behind it. Without one, or without a cache that opens, the
  // network's. A captive portal's page is skipped for the cached home page when there is one. The network's is the
  // page itself, as a revalidation asks for it, never the address opened, which a server may answer with more in its
  // head than the page to keep has, as a preview of what that address links to
  if (kind === "page") {
    const url = new URL(request.url)
    const page = pageOf(url.pathname)
    const fresh = fetchPage(new URL(page, url).href)
    event.waitUntil(revalidate(page, fresh).catch(() => {}))
    event.respondWith(
      open()
        .catch(() => undefined)
        .then(async cache =>
          await cache?.match(page) ??
          await fresh.then(({ response, isForeign }) => isForeign ? undefined : response, () => undefined) ??
          (home === undefined ? undefined : await cache?.match(home)) ??
          (await fresh).response
        )
    )
  }
  // Files of a fixed name: fresh when online, cached when not
  else if (kind === "brand")
    event.respondWith(
      fetch(request, { cache: "no-cache" })
        .then(response => {
          event.waitUntil(store(request, response.clone()))
          return response
        })
        .catch(async () => (await (await open()).match(request, ANY))!)
    )
  // Hashed files: cache first, filled on first use. A window whose file is gone, and that can't recover on its own,
  // is sent to its page afresh. Nothing else is kept, so the cache stays bounded by what's published
  else if (kind === "hashed") {
    const answer = cachedFirst(event)
    event.respondWith(answer)
    event.waitUntil(answer.then(
      response => response.status === 404 || response.status === 410 ? recover(event.clientId) : undefined,
      () => recover(event.clientId)
    ).catch(() => {}))
  }
}

//#endregion
