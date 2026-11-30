import { describe, test, expect, beforeAll, afterAll } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createServer, type ViteDevServer } from "vite"
import { bruhDev } from "./index.mts"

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
