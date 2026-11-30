import { test, expect } from "vitest"
import fc from "fast-check"
import { type Build, buildOf, closureOf, isOlder, isRetained, isSameBuild, isSameCode, mergedRetain, retainOf } from "./manifest.mts"
import { RELEASE, headOf, republished } from "./world.test.helper.mts"

const hash = fc.stringMatching(/^[A-Za-z0-9_-]{8}$/)
const names = fc.uniqueArray(fc.constantFrom("stops", "model", "walk", "gazetteer", "tiles", "menus", "usual"), { maxLength: 7 })
const dataOf = (names: string[], hashes: string[]) =>
  Object.fromEntries(names.map((name, i) => [name, `/assets/${name}-${hashes[i % hashes.length]}.json`]))
const code = fc.uniqueArray(hash.map(hash => `/assets/index-${hash}.js`), { minLength: 1, maxLength: 4 })
const instant = fc.date({ min: new Date("2026-01-01T00:00:00.000Z"), max: new Date("2027-01-01T00:00:00.000Z"), noInvalidDate: true })
const build = fc.record({ release: instant.map(at => at.toISOString()), code, data: fc.tuple(names, fc.array(hash, { minLength: 1 })).map(([names, hashes]) => dataOf(names, hashes)) })

/** A script in a head with no src, as one that starts the page's data loading */
const INLINE = `for (const link of document.querySelectorAll("link[data-name]")) (link.response = fetch(link.href)).catch(() => {})`

test("a page's head says which release it's from, which code it runs, and which data it loads, by name", () =>
  fc.assert(fc.property(names, fc.array(hash, { minLength: 1 }), code, (names, hashes, scripts) => {
    const data = dataOf(names, hashes)
    expect(buildOf(headOf(data, scripts))).toEqual({ release: RELEASE, code: scripts, data })
  }))
)

test("a page's build is read from the origin's own code in its head, whatever else the host, an extension, or its body adds", () => {
  const data = { stops: "/assets/stops-AAAAAAAA.json" }
  const served =
    `<!doctype html><html lang="en-US"><head><meta charset="UTF-8"><meta name="release" content="${RELEASE}"><link rel="manifest" href="/manifest.webmanifest">` +
    `<link rel="data" href="/assets/stops-AAAAAAAA.json" data-name="stops"><script>${INLINE}</script>` +
    `<script type="module" crossorigin src="/assets/map/index-AAAAAAAA.js"></script>` +
    `<link rel="modulepreload" crossorigin href="/assets/bruh-AAAAAAAA.js"><link rel="stylesheet" crossorigin href="/assets/index-AAAAAAAA.css">` +
    `<link rel="prefetch" href="/assets/map-worker-AAAAAAAA.js">` +
    `<link rel="canonical" href="https://example.com/map/"><meta property="og:image" content="https://example.com/og.png">` +
    `<script src="chrome-extension://abcdef/content.js"></script><script nonce="x"></script></head>` +
    `<body><div id="app"></div><script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script><script src="/assets/body-AAAAAAAA.js"></script></body></html>`
  const head =
    `<head><meta charset="UTF-8"><meta name="release" content="${RELEASE}"><link rel="manifest" href="/manifest.webmanifest">` +
    `<link rel="data" href="/assets/stops-AAAAAAAA.json" data-name="stops"><script>${INLINE}</script>` +
    `<script type="module" crossorigin="" src="/assets/map/index-AAAAAAAA.js"></script>` +
    `<link rel="modulepreload" crossorigin="" href="/assets/bruh-AAAAAAAA.js"><link rel="stylesheet" crossorigin="" href="/assets/index-AAAAAAAA.css">` +
    `<link rel="prefetch" href="/assets/map-worker-AAAAAAAA.js"></head>`
  expect(buildOf(served)).toEqual(buildOf(head))
  expect(buildOf(served)).toEqual({
    release: RELEASE,
    code: ["/manifest.webmanifest", "/assets/map/index-AAAAAAAA.js", "/assets/bruh-AAAAAAAA.js", "/assets/index-AAAAAAAA.css", "/assets/map-worker-AAAAAAAA.js"],
    data
  })
  expect(buildOf("<form>Sign in to Guest Wi-Fi</form>").release).toBe("")
})

test("a file named as a polyfill for a global is code only where the engine has no such global, so one with its own never fetches or keeps it", () =>
  fc.assert(fc.property(code, hash, fc.constantFrom("Array", "Intl", "Promise"), fc.stringMatching(/^NoSuch[A-Z][a-z]{1,8}$/), (scripts, polyfill, has, lacks) => {
    const named = (global: string) => headOf({}, scripts).replace("</head>", `<link rel="polyfill" href="/assets/polyfill-${polyfill}.js" data-for="${global}"></head>`)
    expect(buildOf(named(has)).code).toEqual(scripts)
    expect(buildOf(named(lacks)).code).toEqual([...scripts, `/assets/polyfill-${polyfill}.js`])
  }))
)

test("a data file keeps what it names, by its shape, and anything else keeps nothing", () => {
  fc.assert(fc.property(fc.anything(), value => {
    const retain = retainOf(value)
    for (const key of ["required", "files", "folders"] as const) {
      const named: unknown = Object(value)[key]
      expect(retain[key]).toEqual(Array.isArray(named) ? named.filter(item => typeof item === "string") : [])
    }
  }))
  const keep = isRetained([
    { build: { release: RELEASE, code: ["/assets/a.js"], data: { tiles: "/assets/tiles.json" } }, retain: { required: ["/data/map/s/style.json"], files: ["/data/menu/x.json"], folders: ["/data/map/tiles/2026-10-17/"] } }
  ])
  expect(["/assets/a.js", "/assets/tiles.json", "/data/map/s/style.json", "/data/menu/x.json", "/data/map/tiles/2026-10-17/streets/16/1/1.pbf"].map(keep)).toEqual([true, true, true, true, true])
  expect(["/assets/b.js", "/data/menu/y.json", "/data/map/tiles/2026-10-10/streets/16/1/1.pbf", "/data/map/tiles/2026-10-17"].map(keep)).toEqual([false, false, false, false])
})

const retain = fc.record({ required: fc.array(fc.webPath()), files: fc.array(fc.webPath()), folders: fc.array(fc.webPath()) })

test("what's retained is each generation's closure and what its data names, file by file and folder by folder, and no more", () =>
  fc.assert(fc.property(fc.array(fc.record({ build, retain }), { maxLength: 4 }), fc.webPath(), (generations, other) => {
    const keep = isRetained(generations)
    const merged = mergedRetain(generations.map(({ retain }) => retain))
    const files = [...generations.flatMap(({ build }) => closureOf(build)), ...merged.required, ...merged.files]
    for (const path of files)
      expect(keep(path)).toBe(true)
    for (const folder of merged.folders)
      expect(keep(`${folder}anything`)).toBe(true)
    expect(keep(other)).toBe(files.includes(other) || merged.folders.some(folder => other.startsWith(folder)))
  }))
)

test("copies are ordered by when they were last published, so a build published again, as a rollback is, is newer than any built before then, whenever it was built", () =>
  fc.assert(fc.property(build, build, instant, (a, b, at) => {
    expect(isOlder(a, b)).toBe(Date.parse(a.release) < Date.parse(b.release))
    expect(isOlder(a, a)).toBe(false)
    // As served: the same build, read back from a page stamped as published again
    const again = buildOf(republished(headOf(a.data, a.code, a.release), at))
    expect(again).toEqual({ ...a, published: at.toISOString() })
    expect(isSameBuild(again, a)).toBe(true)
    expect(isOlder(b, again)).toBe(Date.parse(b.release) < at.getTime())
    expect(isOlder(again, b)).toBe(at.getTime() < Date.parse(b.release))
  }))
)

test("a build is the same as another when it names the same code in the same order and the same data by name, whenever either was released", () =>
  fc.assert(fc.property(build, build, fc.func(fc.integer()), (a, b, order) => {
    const shuffled: Build = { ...a, release: b.release, data: Object.fromEntries(Object.entries(a.data).sort(([x], [y]) => order(x) - order(y))) }
    expect(isSameBuild(a, shuffled)).toBe(true)
    expect(isSameCode(a, b)).toBe(JSON.stringify(a.code) === JSON.stringify(b.code))
    expect(isSameBuild(a, b)).toBe(isSameCode(a, b) && Object.keys({ ...a.data, ...b.data }).every(name => a.data[name] === b.data[name]))
    expect(closureOf(a)).toEqual([...a.code, ...Object.values(a.data)])
  }))
)
