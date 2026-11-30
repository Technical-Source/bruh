// Server functions by hand, with no Vite: a module of plain async functions, served by a fetch handler mounted as a
// server would, and called through `remote` with the handler as its fetch

import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { Refused, context, remote, serve, withOptions } from "./index.mts"

type Env = { greeting: string }

/** A server module's functions, as `import * as functions from "./api.server.mts"` gives them */
const functions = {
  echo:     async (...args: unknown[]) => args,
  greet:    async (name: string) => {
    const { request, env } = context<{ env: Env }>()
    return `${env.greeting}, ${name}, from ${new URL(request.url).pathname}`
  },
  nothing:  async () => {},
  plain:    (n: number) => n + 1,
  // A function that can refuse says so in what it returns
  setBio:   async (bio: string) => bio.length > 10 ? { refused: "Too long" } : { bio },
  malformed: async () => {
    throw new Response("Not a bio", { status: 400 })
  },
  broken:   async () => {
    throw new Error("Broken")
  },
  response: async () => new Response("as it is", { status: 201, headers: { "set-cookie": "a=1" } }),
  stream:   async () => new ReadableStream({ start: controller => (controller.enqueue(new TextEncoder().encode("streamed")), controller.close()) }),
  late:     async () => {
    await null
    return context()
  },
  // Each call reads its context before it awaits, whatever runs meanwhile
  slow:     async (ms: number) => {
    const { request } = context()
    await new Promise(resolve => setTimeout(resolve, ms))
    return request.headers.get("x-who")
  },
  outer:    async () => {
    const inner = functions.inner()
    const { request } = context()
    return [await inner, new URL(request.url).pathname]
  },
  inner:    async () => context<{ env: Env }>().env.greeting
}

const env: Env = { greeting: "Hi" }

/** The handler mounted as the whole server, the way a Worker's `fetch` is */
const rpc = serve<{ env: Env }>(functions, { base: "/api" })
const client = (options = {}) =>
  remote<typeof functions>("https://example.com/api", { fetch: async (input, init) => rpc(new Request(input, init), { env }), ...options })

/** As fetch does, a call whose signal is aborted is aborted */
const aborting = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
  init?.signal?.throwIfAborted()
  return fetch(input, init)
}

test.prop([fc.array(fc.jsonValue(), { maxLength: 4 })])("arguments and the result go as JSON, so what's sent is what comes back", async args => {
  expect(await client().echo(...args)).toEqual(JSON.parse(JSON.stringify(args)))
})

test("a function reads its request and the app's context through context(), and one that returns nothing answers nothing", async () => {
  expect(await client().greet("Ada")).toBe("Hi, Ada, from /api/greet")
  expect(await client().nothing()).toBeUndefined()
  expect(await client().plain(1)).toBe(2)
})

test("a refusal a function expects is a value of its own type, not an error", async () => {
  expect(await client().setBio("much too long a bio")).toEqual({ refused: "Too long" })
  expect(await client().setBio("short")).toEqual({ bio: "short" })
})

test("a thrown Response is the answer, so a 4xx refuses the call, and anything else thrown is the app's to answer", async () => {
  await expect(client().malformed()).rejects.toEqual(new Refused("Not a bio", 400))
  await expect(rpc(new Request("https://example.com/api/broken", { method: "POST", headers: { "content-type": "application/json" }, body: "[]" }))).rejects.toThrow("Broken")
})

test.prop([fc.integer({ min: 400, max: 599 })])("a 4xx but 408 and 429 rejects with a Refused, as the call surely didn't happen; anything else with an Error, as it may have", async status => {
  const failing = remote<typeof functions>("/api", { fetch: async () => new Response("Why", { status }) })
  const failure = await failing.nothing().catch(error => error)
  expect(failure instanceof Refused).toBe(status < 500 && status !== 408 && status !== 429)
  expect(failure).toBeInstanceOf(Error)
})

test("a returned Response comes back as itself, and a ReadableStream as the body", async () => {
  const response = await client().response()
  expect(response.status).toBe(201)
  expect(response.headers.get("set-cookie")).toBe("a=1")
  expect(await response.text()).toBe("as it is")
  expect(await new Response(await client().stream()).text()).toBe("streamed")
})

test("context() is there only before the function's first await, and says so after it", async () => {
  await expect(client().late()).rejects.toThrow()
  await expect(rpc(new Request("https://example.com/api/late", { method: "POST", headers: { "content-type": "application/json" }, body: "[]" })))
    .rejects.toThrow("context() is only there before a server function's first await, so read it first")
  expect(() => context()).toThrow()
})

test.prop([fc.array(fc.nat(20), { minLength: 2, maxLength: 6 })])("calls served at once each see their own context, however they interleave", async delays => {
  const answers = await Promise.all(delays.map((ms, i) => client({ headers: { "x-who": `${i}` } }).slow(ms)))
  expect(answers).toEqual(delays.map((_, i) => `${i}`))
})

test("a function calling another before it awaits shares its context", async () => {
  expect(await client().outer()).toEqual(["Hi", "/api/outer"])
})

test("only the module's own functions are called, by POST, with a JSON array that says it's JSON, and not from another site unless the app says so", async () => {
  const ask = (path: string, init: RequestInit = {}) =>
    rpc(new Request(`https://example.com${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "[]", ...init }))
  expect((await ask("/api/toString")).status).toBe(404)
  expect((await ask("/api/__proto__")).status).toBe(404)
  expect((await ask("/api/%E0%A4%A")).status).toBe(404)
  expect((await ask("/elsewhere/echo")).status).toBe(404)
  expect((await ask("/api/echo", { method: "GET", body: undefined })).status).toBe(405)
  expect((await ask("/api/echo", { headers: { "content-type": "text/plain" } })).status).toBe(415)
  expect((await ask("/api/echo", { body: "{}" })).status).toBe(400)
  expect((await ask("/api/echo", { headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" } })).status).toBe(403)
  const open = serve(functions, { base: "/api", crossSite: true })
  expect((await open(new Request("https://example.com/api/echo", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: "[1]" }))).status).toBe(200)
})

test("mounted as a Worker's whole fetch, it answers its own base and gives everything else to the app", async () => {
  const worker = {
    fetch: serve<{ env: Env }>(functions, { base: "/api", fallback: async request => new Response(`page ${new URL(request.url).pathname}`) })
  }
  const asWorker = remote<typeof functions>("https://example.com/api", { fetch: async (input, init) => worker.fetch(new Request(input, init), { env }) })
  expect(await asWorker.greet("Bo")).toBe("Hi, Bo, from /api/greet")
  expect(await (await worker.fetch(new Request("https://example.com/about"))).text()).toBe("page /about")
})

test("a module namespace serves as well as an object, and a stub of a function alone carries its options", async () => {
  const namespace = Object.freeze(Object.assign(Object.create(null), functions)) as typeof functions
  const handler = serve<{ env: Env }>(namespace, { base: "/rpc" })
  const { greet } = remote<typeof functions>("/rpc", { fetch: async (input, init) => handler(new Request(new URL(String(input), "https://example.com"), init), { env }) })
  expect(await greet("Cy")).toBe("Hi, Cy, from /rpc/greet")
})

test("headers go with every call, made afresh for each when they're a function", async () => {
  let n = 0
  const counted = client({ headers: () => ({ "x-who": `${n++}` }) })
  expect(await counted.slow(0)).toBe("0")
  expect(await counted.slow(0)).toBe("1")
})

test("undefined at the end of a call's arguments isn't sent, so optional parameters get undefined, and one in the middle is null", async () => {
  expect(await client().echo(1, undefined, 2, undefined)).toEqual([1, null, 2])
})

test("withOptions gives the same function, or object of them, with a signal and headers of its own, and gives back what isn't a stub", async () => {
  const api = remote<typeof functions>("https://example.com/api", { fetch: aborting(async (input, init) => rpc(new Request(input, init), { env })) })
  const controller = new AbortController()
  const { slow } = withOptions({ slow: api.slow }, { headers: { "x-who": "me" } })
  expect(await slow(0)).toBe("me")
  expect(await withOptions(api, { headers: { "x-who": "you" } }).slow(0)).toBe("you")
  const aborted = withOptions(api.slow, { signal: controller.signal })
  controller.abort()
  await expect(aborted(0)).rejects.toMatchObject({ name: "AbortError" })
  // A function imported where it runs is called as it is
  expect(withOptions(functions.plain, { signal: controller.signal })).toBe(functions.plain)
})

test("the wire is plain enough for any server: JSON back is the result, 204 is nothing, and other content is the body", async () => {
  const answers = [Response.json({ a: 1 }), new Response(null, { status: 204 }), new Response("text")]
  const other = remote<{ f: () => Promise<unknown> }>("/api", { fetch: async () => answers.shift()! })
  expect(await other.f()).toEqual({ a: 1 })
  expect(await other.f()).toBeUndefined()
  expect(await new Response(await other.f() as ReadableStream).text()).toBe("text")
})
