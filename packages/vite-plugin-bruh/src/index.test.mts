import { describe, test, expect, beforeAll, afterAll, vi } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build, createServer, createServerModuleRunner, type ViteDevServer } from "vite"
import { bruhBuild, bruhDev, bruhManifest, bruhRPC } from "./index.mts"
import { buildOf } from "../../bruh/src/sw/manifest.mts"

describe("bruhDev", () => {
  let server: ViteDevServer
  let origin: string

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vite-plugin-bruh-"))
    await fs.mkdir(path.join(root, "about"))
    await fs.writeFile(path.join(root, "index.html.mjs"), `export default () => "<p>home</p>"`)
    await fs.writeFile(path.join(root, "about", "index.html.mjs"), `export default () => "<p>about</p>"`)

    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      server: { port: 0 },
      plugins: [bruhDev({ htmlRenderFileExtention: /\.html\.mjs$/ })]
    })
    await server.listen()
    origin = server.resolvedUrls!.local[0]!.replace(/\/$/, "")
  })

  afterAll(async () => {
    await server?.close()
  })

  test.each([
    ["/", "home"],
    ["/?to=x", "home"],
    ["/about/", "about"],
    ["/about/?q=1&r=2", "about"],
    ["/about?q=1", "about"]
  ])("renders the page for %s", async (url, page) => {
    const response = await fetch(origin + url)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain(`<p>${page}</p>`)
  })

  test("leaves malformed paths to the rest of the server", async () => {
    const response = await fetch(origin + "/%E0%A4%A")
    expect(response.status).not.toBe(500)
  })
})

describe("bruhManifest", () => {
  const page = (head: string) =>
    `export default () => \`<!doctype html><html><head><title>t</title>${head}</head><body></body></html>\``

  /** Builds a site of one page, and gives back its HTML and the files built beside it */
  const built = async (head: string, manifest = { release: "2026-11-05T08:00:00.000Z" } as Parameters<typeof bruhManifest>[0]) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "vite-plugin-bruh-"))
    await fs.mkdir(path.join(root, "src"))
    await fs.writeFile(path.join(root, "index.html.mjs"), page(head))
    await fs.writeFile(path.join(root, "src", "main.js"), `import "./main.css"\nimport { now } from "./shared.js"\nnew Worker(new URL("./search.js", import.meta.url), { type: "module" })\ndocument.title = now\nimport("./later.js")`)
    await fs.writeFile(path.join(root, "src", "shared.js"), `export const now = "now"`)
    await fs.writeFile(path.join(root, "src", "later.js"), `import "./later.css"\nimport { now } from "./shared.js"\nconsole.log("later", now)`)
    await fs.writeFile(path.join(root, "src", "search.js"), `onmessage = () => postMessage("found")`)
    await fs.writeFile(path.join(root, "src", "main.css"), `body { color: red }`)
    await fs.writeFile(path.join(root, "src", "later.css"), `p { color: blue }`)
    await fs.writeFile(path.join(root, "src", "stops.json"), JSON.stringify({ stops: ["a", "b"], more: "x".repeat(5000) }))
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      build: { assetsInlineLimit: 0 },
      plugins: [bruhBuild({ htmlRenderFileExtention: /\.html\.mjs$/ }), bruhManifest(manifest)]
    })
    const html = await fs.readFile(path.join(root, "dist", "index.html"), "utf8")
    const files = (await fs.readdir(path.join(root, "dist", "assets"))).map(name => `/assets/${name}`)
    return { html, files }
  }

  const HEAD = `<script type="module" src="/src/main.js"></script><link rel="data" href="/src/stops.json" data-name="stops">`

  test("a built page's head names its release, every file of code it can come to run, and its data by name", async () => {
    const { html, files } = await built(HEAD)
    const manifest = buildOf(html)
    expect(manifest.release).toBe("2026-11-05T08:00:00.000Z")
    expect(manifest.published).toBeUndefined()
    expect(manifest.data).toEqual({ stops: files.find(file => file.endsWith(".json")) })
    // The code it starts with, what it imports later with its stylesheet, and its worker's script: everything built but the data
    expect(manifest.code.toSorted()).toEqual(files.filter(file => !file.endsWith(".json")).toSorted())
    // What it doesn't start with is named without being fetched
    const later = files.find(file => /\/later-[\w-]+\.js$/.test(file))!
    expect(html).toContain(`<link rel="later" href="${later}">`)
    expect(html).not.toContain(`rel="prefetch"`)
    expect(html).not.toContain(`rel="modulepreload" crossorigin href="${later}"`)
  }, 30_000)

  test("a page that says its own release keeps it, and a republished build says when", async () => {
    const { html } = await built(`<meta name="release" content="2026-01-01T00:00:00.000Z">${HEAD}`, { release: "2026-11-05T08:00:00.000Z", published: "2026-11-06T09:00:00.000Z", rel: "keep" })
    expect(buildOf(html)).toMatchObject({ release: "2026-01-01T00:00:00.000Z", published: "2026-11-06T09:00:00.000Z" })
    expect(html).toContain(`<link rel="keep" href="/assets/later-`)
  }, 30_000)

  test("a page naming data that isn't a built asset fails the build, as it could never load it", async () => {
    await expect(built(`<link rel="data" href="https://example.com/stops.json" data-name="stops">`)).rejects.toThrow("stops")
  }, 30_000)
})

describe("bruhRPC", () => {
  let root: string
  let server: ViteDevServer

  beforeAll(async () => {
    // Inside the repository, so the stubs' import of bruh/rpc resolves
    root = await fs.mkdtemp(path.join(import.meta.dirname, ".rpc-"))
    await fs.writeFile(path.join(root, "profile.server.mts"), [
      `import { context } from "bruh/rpc"`,
      `const SECRET = "only on the server"`,
      `export type Bio = { bio: string }`,
      `export const setBio = async (bio: string) => bio.length > 10 ? { refused: "Too long" } : { bio, by: context<{ who: string }>().who }`,
      `export async function secret() { return SECRET }`
    ].join("\n"))
    await fs.mkdir(path.join(root, "more"))
    await fs.writeFile(path.join(root, "more", "rooms.server.mts"), `export const rooms = async () => ["a", "b"]`)
    await fs.writeFile(path.join(root, "more", "rooms.server.test.mts"), `export const setBio = 1`)
    // Pages: one imports a function by name, another a whole module when it's needed, and a type, which is no function
    await fs.writeFile(path.join(root, "profile.tsx"), `import { setBio, type Bio } from "./profile.server.mts"\nexport const save = (bio: Bio) => setBio(bio.bio)`)
    await fs.writeFile(path.join(root, "more", "list.mts"), `import { Bio } from "../profile.server.mts"\nexport const list = async (_: Bio) => (await import("./rooms.server.mts")).rooms()`)
    // Imported by nothing but another server module, so it's only the server calling itself
    await fs.writeFile(path.join(root, "more", "admin.server.mts"), `import { secret } from "../profile.server.mts"\nexport const reset = async () => secret()`)
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true },
      plugins: [bruhRPC({ base: "/api" })]
    })
  })

  afterAll(async () => {
    await server?.close()
    await fs.rm(root, { recursive: true, force: true })
  })

  test("in the browser, a server module is only stubs that call `remote`, with none of its code", async () => {
    const { code } = (await server.environments.client.transformRequest("/profile.server.mts"))!
    expect(code).toContain(`remote("/api")`)
    expect(code).toMatch(/export const setBio = functions\.setBio/)
    expect(code).toMatch(/export const secret = functions\.secret/)
    expect(code).not.toContain("only on the server")
    expect(code).not.toMatch(/\bBio\b/)
  })

  test("on the server, virtual:bruh/rpc is the functions pages import from server modules, to serve under the base", async () => {
    const { functions, base } = await server.ssrLoadModule("virtual:bruh/rpc")
    // `secret` and `reset` are exported, but no page imports them
    expect(Object.keys(functions).sort()).toEqual(["rooms", "setBio"])
    expect(base).toBe("/api")
    const { serve, remote } = await server.ssrLoadModule("bruh/rpc")
    const rpc = serve(functions, { base })
    const api = remote("https://example.com/api", { fetch: async (input: string, init: RequestInit) => rpc(new Request(input, init), { who: "me" }) })
    expect(await api.setBio("hi")).toEqual({ bio: "hi", by: "me" })
    expect(await api.setBio("far too long")).toEqual({ refused: "Too long" })
    expect(await api.rooms()).toEqual(["a", "b"])
  })

  test("a name imported from two server modules, or a module re-exporting everything, fails rather than shadow one", async () => {
    await fs.writeFile(path.join(root, "more", "clash.server.mts"), `export const rooms = async () => []`)
    await fs.writeFile(path.join(root, "star.server.mts"), `export * from "./profile.server.mts"`)
    await fs.writeFile(path.join(root, "clash.mts"), `export { rooms } from "./more/clash.server.mts"`)
    const again = await createServer({ root, configFile: false, logLevel: "silent", server: { middlewareMode: true }, plugins: [bruhRPC()] })
    try {
      await expect(again.ssrLoadModule("virtual:bruh/rpc")).rejects.toThrow(/rooms is a server function of both/)
      await expect(again.environments.client.transformRequest("/star.server.mts")).rejects.toThrow(/re-exports everything/)
    }
    finally {
      await again.close()
      await fs.rm(path.join(root, "more", "clash.server.mts"))
      await fs.rm(path.join(root, "star.server.mts"))
      await fs.rm(path.join(root, "clash.mts"))
    }
  })
})

describe("bruhRPC's imports", () => {
  let root: string
  let server: ViteDevServer
  const write = (file: string, code: string) => fs.writeFile(path.join(root, file), code)
  const served = async () => Object.keys((await server.ssrLoadModule("virtual:bruh/rpc")).functions).sort()

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(import.meta.dirname, ".rpc-"))
    await fs.mkdir(path.join(root, "server"))
    await write("server/profile.server.mts", `export const setBio = async (bio: string) => bio\nexport const getBio = async () => ""`)
    await write("server/billing.server.mts", `export const charge = async () => 0\nexport const refund = async () => 0`)
    await write("server/admin.server.mts", `export const reset = async () => {}`)
    await write("package.json", JSON.stringify({ type: "module", imports: { "#billing": "./server/billing.server.mts" } }))
    // Through an alias, an `imports` map, and from an MDX page, whose code block only shows an import
    await write("profile.mts", `import { setBio } from "@/profile.server.mts"\nexport const save = setBio`)
    await write("billing.mts", `import { charge } from "#billing"\nexport const pay = charge`)
    await write("page.html.mdx", [
      `import { getBio } from "./server/profile.server.mts"`,
      ``,
      `# Bio`,
      ``,
      "```ts",
      `import { reset } from "./server/admin.server.mts"`,
      "```",
      ``,
      `{await getBio()}`
    ].join("\n"))
    await write("named.mts", `export { named } from "./server/types.server.mts"`)
    await write("types.d.mts", `export { reset } from "./server/admin.server.mts"`)
    await write("admin.spec.mts", `import { reset } from "./server/admin.server.mts"`)
    await write("asset.mts", `import source from "./server/admin.server.mts?url"`)
    await write("later.mts", `export const later = () => import("./server/" + "admin.server.mts")`)
    await write("server/types.server.mts", `export type * from "./admin.server.mts"\nexport const named = async () => 1`)
    await write("unused-default.mts", `import missing from "./server/admin.server.mts"`)
    await write("plain.mts", `export const plain = 1`)
    server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      resolve: { alias: { "@": path.join(root, "server") } },
      server: { middlewareMode: true },
      plugins: [bruhRPC()]
    })
  })

  afterAll(async () => {
    await server?.close()
    await fs.rm(root, { recursive: true, force: true })
  })

  test("are followed as Vite resolves them, through an alias and an imports map, and from MDX pages' imports alone", async () => {
    expect(await served()).toEqual(["charge", "getBio", "named", "setBio"])
  })

  test("in dev, a change to what's imported makes virtual:bruh/rpc again, and any other change leaves it be", async () => {
    const { functions } = await server.ssrLoadModule("virtual:bruh/rpc")
    await write("plain.mts", `export const plain = 2`)
    await write("billing.mts", `import { charge } from "#billing"\nexport const pay = charge\n// the same imports`)
    await new Promise(resolve => setTimeout(resolve, 500))
    expect((await server.ssrLoadModule("virtual:bruh/rpc")).functions).toBe(functions)
    // A new import, in a page that didn't import anything before
    await write("plain.mts", `export { refund } from "#billing"`)
    await vi.waitFor(async () => expect(await served()).toEqual(["charge", "getBio", "named", "refund", "setBio"]), { timeout: 5_000 })
    // A new page, and one gone
    await write("admin.mts", `export { reset } from "./server/admin.server.mts"`)
    await fs.rm(path.join(root, "billing.mts"))
    await vi.waitFor(async () => expect(await served()).toEqual(["getBio", "named", "refund", "reset", "setBio"]), { timeout: 5_000 })
  })

  test("a running Vite module runner hears a registry change from a separate importer", async () => {
    const runner = createServerModuleRunner(server.environments.ssr)
    const file = "runner-page.mts"
    try {
      await write("server/runner.server.mts", `export const runnerValue = async () => 1`)
      const names = async () => Object.keys((await runner.import("virtual:bruh/rpc")).functions)
      expect(await names()).not.toContain("runnerValue")
      await write(file, `export { runnerValue } from "./server/runner.server.mts"`)
      await vi.waitFor(async () => expect(await names()).toContain("runnerValue"), { timeout: 4_000 })
      await fs.unlink(path.join(root, file))
      await vi.waitFor(async () => expect(await names()).not.toContain("runnerValue"), { timeout: 4_000 })
    }
    finally {
      await runner.close()
    }
  })
})
