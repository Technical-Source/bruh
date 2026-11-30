// Under node alone, as a browser's page can't be given another location without leaving it

import { expect, test } from "vitest"
import { webSocketURL } from "./index.mts"

test("a URL is the page's: relative to it, ws: or wss: to match it, and without a fragment", () => {
  const page = { location: globalThis.location, isSecureContext: globalThis.isSecureContext }
  try {
    Object.assign(globalThis, { location: { href: "https://example.com/c/abc" }, isSecureContext: true })
    expect(webSocketURL("/c/abc/sync#here").href).toBe("wss://example.com/c/abc/sync")
    expect(webSocketURL("ws://other.example/x").href).toBe("ws://other.example/x")
    Object.assign(globalThis, { location: { href: "http://localhost:5173/c/abc" }, isSecureContext: true })
    expect(webSocketURL("sync").href).toBe("ws://localhost:5173/c/sync")
  }
  finally {
    Object.assign(globalThis, page)
  }
})
