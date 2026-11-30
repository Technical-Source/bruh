// An app's whole service worker, written against the shell, for the tests to drive: the policy of a site with a map,
// a menu and rooms, and the four listeners that say when its operations run. Nothing here coordinates anything

import { type CacheLike, type Capabilities, type FetchLike, type Routes, shell } from "./index.mts"

type Extendable = { waitUntil(promise: Promise<unknown>): void }
type MessageLike = Extendable & { data: unknown }

/** What the worker uses of its global scope, so tests can hand it one of their own */
export type Scope = {
  addEventListener(type: "install" | "activate", listener: (event: Extendable) => void): void,
  addEventListener(type: "fetch", listener: (event: FetchLike) => void): void,
  addEventListener(type: "message", listener: (event: MessageLike) => void): void,
  skipWaiting(): Promise<void>,
  clients:  Capabilities["clients"] & { claim(): Promise<void> },
  caches:   { open(name: string): Promise<CacheLike>, keys(): Promise<string[]>, delete(name: string): Promise<boolean> },
  fetch:    Capabilities["fetch"],
  location: { origin: string }
}

/** The cache the worker keeps now, the one the worker before it kept, and one of the pages' own it leaves alone */
export const CACHE = "app-v2"
export const OLD_CACHE = "app-v1"
const NOTES = "notes-v1"

/** Each room's page is the rooms page, each pin's the pin page, and each of the map's pages the map */
const pageOf = (pathname: string) =>
  pathname.startsWith("/rooms/") ? "/rooms/" :
  pathname.startsWith("/p/")       ? "/p/" :
  pathname.startsWith("/map/")     ? "/map/" :
                                     pathname

const isPage = (pathname: string) =>
  pathname.endsWith("/")

const isBrand = (pathname: string) =>
  pathname === "/manifest.webmanifest" || /^\/icon(-\d+(-maskable)?)?\.(svg|png)$/.test(pathname)

/** Where the build puts files named by their content hash or their data version, so a URL's bytes never change */
const isHashed = (pathname: string) =>
  pathname.startsWith("/assets/") || pathname.startsWith("/data/")

// Under a full quota the map tiles go first, then the style's fonts and sprites. style.json itself always stays
const surrender = [
  (pathname: string) => pathname.startsWith("/data/map/tiles/"),
  (pathname: string) => pathname.startsWith("/data/map/") && !pathname.endsWith("/style.json")
]

export const start = (scope: Scope) => {
  const { origin } = scope.location
  const open = () => scope.caches.open(CACHE)
  const capabilities = { cache: open, fetch: scope.fetch, clients: scope.clients, origin, deadline: 60_000 }
  const sw = shell(capabilities, { pageOf, isPage, isBrand, surrender })

  // The home page is staged whole at install, to show offline in place of any page not visited yet
  scope.addEventListener("install", event => {
    event.waitUntil(sw.revalidate("/").then(() => scope.skipWaiting()))
  })

  // The cache is renamed whenever what's kept changes meaning, so activating deletes every older one
  scope.addEventListener("activate", event => {
    event.waitUntil(
      sw.serially(async () => {
        for (const name of (await scope.caches.keys()).filter(name => name !== CACHE && name !== NOTES))
          await scope.caches.delete(name)
        await scope.clients.claim()
        await sw.prune(await open())
      })
    )
  })

  // A page asks for its copy to be revalidated, as on coming back into view, since a window that never navigates
  // would otherwise never learn of a newer build
  scope.addEventListener("message", event => {
    const { revalidate: path } = Object(event.data) as { revalidate?: unknown }
    if (typeof path === "string")
      event.waitUntil(sw.revalidate(pageOf(new URL(path, origin).pathname)).catch(() => {}))
  })

  // The API is live, so it's never cached, and nothing else on the origin but pages and published files is answered
  const routes: Routes = {
    classify: request => {
      const url = new URL(request.url)
      return request.method !== "GET" || url.origin !== origin || url.pathname.startsWith("/api/") ? "live" :
             request.mode === "navigate"                                                           ? "page" :
             isBrand(url.pathname)                                                                 ? "brand" :
             isHashed(url.pathname)                                                                ? "hashed" :
                                                                                                     "live"
    },
    home: "/"
  }
  scope.addEventListener("fetch", sw.fetchHandler(routes))
}
