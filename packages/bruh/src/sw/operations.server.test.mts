// The shell's operations called on their own, as an app composing its own worker would, with no listener anywhere

import { test, expect, vi, beforeEach, afterEach } from "vitest"
import fc from "fast-check"
import { type Build, shell } from "./index.mts"
import { type Network, type Window, CACHE, RELEASE, file, page, settled, worker } from "./world.test.helper.mts"

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})

afterEach(() => {
  vi.useRealTimers()
})

/** A shell of the test's own over a world, where every page is its own, and nothing is surrendered */
const shellIn = (network: Network, windows: Window[] = []) => {
  const world = worker(network, windows)
  const { caches, fetch, clients, location: { origin } } = world.scope
  const open = () => caches.open(CACHE)
  return { world, open, ...shell({ cache: open, fetch, clients, origin, deadline: 60_000 }, { pageOf: pathname => pathname, isPage: pathname => pathname.endsWith("/") }) }
}

const build = (code: string[], data: Record<string, string> = {}): Build =>
  ({ release: RELEASE, code, data })

test("making a shell touches nothing it was given", () => {
  const touched: string[] = []
  const touch = (name: string) => () => {
    touched.push(name)
    throw new Error(`${name} was used`)
  }
  shell(
    { cache: touch("cache"), fetch: touch("fetch"), clients: { get: touch("clients"), matchAll: touch("clients") }, origin: "https://example.com", deadline: 60_000 },
    { pageOf: touch("pageOf"), isPage: touch("isPage"), isBrand: touch("isBrand"), surrender: [touch("surrender")] }
  ).fetchHandler({ classify: touch("classify") })
  expect(touched).toEqual([])
})

test("a build staged on its own is whole by the time it's promoted, with what its data requires, and safe from any pruning until that's done, when what nothing names is let go", async () => {
  const required = "/data/map/SSSSSSSSSSSSSSSS/style.json"
  const staged = build(["/assets/app-AAAAAAAA.js", "/assets/app-AAAAAAAA.css"], { style: "/assets/style-AAAAAAAA.json" })
  const all = [...staged.code, "/assets/style-AAAAAAAA.json", required]
  const { world, open, serially, stage, prune } = shellIn(async path => path.endsWith("style-AAAAAAAA.json") ? Response.json({ required: [required] }) : file(path))
  await settled(serially(async () => {
    const cache = await open()
    await stage(cache, staged, async () => {
      expect(all.map(world.has)).toEqual(all.map(() => true))
      await prune(cache)
      expect(all.map(world.has)).toEqual(all.map(() => true))
    })
    await prune(cache)
  }))
  expect(world.paths()).toEqual([])
})

test("a build with a file that can't be had, or that answers as something else, is never promoted", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("gone", "offline", "sign-in", "full"), async failure => {
    const bad = "/assets/app-AAAAAAAA.js"
    const world = worker(async path =>
      path !== bad          ? file(path) :
      failure === "gone"    ? new Response("gone", { status: 404 }) :
      failure === "sign-in" ? new Response("<form>Sign in</form>", { headers: { "content-type": "text/html" } }) :
      failure === "offline" ? Promise.reject(new TypeError("Load failed")) :
                              file(path),
      [], { isFull: key => failure === "full" && key === bad }
    )
    const { caches, fetch, clients, location: { origin } } = world.scope
    const { serially, stage } = shell({ cache: () => caches.open(CACHE), fetch, clients, origin, deadline: 60_000 }, { pageOf: pathname => pathname, isPage: pathname => pathname.endsWith("/") })
    const promote = vi.fn(async () => {})
    const staging = serially(async () => stage(await caches.open(CACHE), build(["/assets/shared-AAAAAAAA.js", bad]), promote))
    await expect(settled(staging)).rejects.toThrow()
    expect(promote).not.toHaveBeenCalled()
    expect(world.has(bad)).toBe(false)
  }))
})

test("downloads of one file still on its way are one fetch, each with a body of its own, and the next after it has all come is another", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async askers => {
    const url = "https://example.com/assets/app-AAAAAAAA.js"
    let arrive!: () => void
    const { world, download } = shellIn(path => new Promise(resolve => arrive = () => resolve(file(path, "whole"))))
    const downloads = Array.from({ length: askers }, () => download(url))
    await vi.advanceTimersByTimeAsync(0)
    arrive()
    expect(await Promise.all(downloads.map(async response => (await response).text()))).toEqual(downloads.map(() => "whole"))
    expect(world.fetched).toEqual(["/assets/app-AAAAAAAA.js"])
    await vi.advanceTimersByTimeAsync(0)
    const again = download(url)
    await vi.advanceTimersByTimeAsync(0)
    arrive()
    expect(await (await again).text()).toBe("whole")
    expect(world.fetched.length).toBe(2)
  }), { numRuns: 10 })
})

test("the census is what each window that answers within a second says it runs, read by the shapes alone", async () => {
  const generation = { build: build(["/assets/map-AAAAAAAA.js"], { tiles: "/assets/tiles-AAAAAAAA.json" }), retain: { required: [], files: [], folders: ["/data/map/tiles/2026-10-17/"] } }
  const { census } = shellIn(async path => file(path), [
    { path: "/map/", generation },
    { path: "/frozen/", generation, isSilent: true },
    { path: "/loose/", generation: { build: { code: ["/assets/a.js"] }, retain: { files: "none", folders: ["/data/x/", 7] } } as never },
    { path: "/old/", generation: "not a generation" as never }
  ])
  const counted = census()
  let isDone = false
  counted.then(() => isDone = true)
  await vi.advanceTimersByTimeAsync(999)
  expect(isDone).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await counted).toEqual([
    generation,
    { build: { release: "", code: ["/assets/a.js"], data: {} }, retain: { required: [], files: [], folders: ["/data/x/"] } }
  ])
})

test("turns are taken one at a time in the order asked for, whatever came of the ones before, each resolving to its own outcome", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ ms: fc.nat(50), fails: fc.boolean() }), { maxLength: 8 }), async tasks => {
    const { serially } = shellIn(async path => file(path))
    const log: string[] = []
    const turns = tasks.map(({ ms, fails }, i) => serially(async () => {
      log.push(`start ${i}`)
      await new Promise(resolve => setTimeout(resolve, ms))
      log.push(`end ${i}`)
      if (fails)
        throw new Error(`${i}`)
      return i
    }))
    const outcomes = Promise.allSettled(turns)
    await vi.advanceTimersByTimeAsync(tasks.length * 50)
    expect((await outcomes).map(outcome => outcome.status === "fulfilled" ? outcome.value : `${outcome.reason.message} failed`)).toEqual(tasks.map(({ fails }, i) => fails ? `${i} failed` : i))
    expect(log).toEqual(tasks.flatMap((_, i) => [`start ${i}`, `end ${i}`]))
  }))
})

test("a response is stored behind its answer only if it passes for the file its name says, and only while it's still wanted", async () => {
  const { world, store } = shellIn(async path => file(path))
  const request = (path: string) => ({ url: `https://example.com${path}` }) as Request
  await store(request("/assets/a-AAAAAAAA.js"), file("/assets/a-AAAAAAAA.js"))
  await store(request("/assets/b-AAAAAAAA.js"), page([]))
  await store(request("/assets/c-AAAAAAAA.json"), file("/assets/c-AAAAAAAA.js"))
  await store(request("/assets/d-AAAAAAAA.js"), new Response("gone", { status: 404, headers: { "content-type": "text/javascript" } }))
  await store(request("/assets/e-AAAAAAAA.js"), file("/assets/e-AAAAAAAA.js"), () => false)
  await store(request("/data/tiles/1.pbf"), file("/data/tiles/1.pbf"))
  expect(world.paths()).toEqual(["/assets/a-AAAAAAAA.js", "/data/tiles/1.pbf"])
})

test("revalidating a page on its own fetches it at once and takes it in when its turn comes, rejecting if it couldn't be kept whole", async () => {
  let isServed = false
  const { world, serially, revalidate } = shellIn(async path =>
    path === "/"   ? page(["/assets/home-AAAAAAAA.js"]) :
    isServed       ? file(path) :
                     new Response("gone", { status: 404 }))
  let finish!: () => void
  const before = serially(() => new Promise<void>(resolve => finish = resolve))
  const failed = revalidate("/")
  await vi.advanceTimersByTimeAsync(0)
  expect(world.fetched).toEqual(["/"])
  finish()
  await before
  await expect(settled(failed)).rejects.toThrow("404")
  expect(world.paths()).toEqual([])
  isServed = true
  await settled(revalidate("/"))
  expect(world.paths()).toEqual(["/", "/assets/home-AAAAAAAA.js"])
})

test("with no home said, a page that isn't kept is the network's or nothing, never another page", async () => {
  const { world, fetchHandler } = shellIn(() => Promise.reject(new TypeError("Load failed")))
  world.entries.set("/", page(["/assets/home-AAAAAAAA.js"]))
  let answer!: Promise<Response>
  const waits: Promise<unknown>[] = []
  fetchHandler({ classify: () => "page" })({
    request: { url: "https://example.com/map/" } as Request,
    respondWith: response => answer = response,
    waitUntil: wait => void waits.push(wait)
  })
  await expect(answer).rejects.toThrow("Load failed")
  await settled(Promise.all(waits))
  expect(world.paths()).toEqual(["/"])
})
