<header>
  <h1 align="center">
    <a href="https://bruhjs.com">Bruh</a>
  </h1>
  <p align="center">The thinnest possible layer between development and production for the modern web.</p>
  <p align="center">
    <a href="https://github.com/Technical-Source/bruh/blob/main/LICENSE">
      <img
        alt="MIT License"
        src="https://img.shields.io/badge/license-MIT-blue"
      >
    </a>
    <a href="https://www.npmjs.com/package/bruh">
      <img
        alt="NPM Version"
        src="https://img.shields.io/npm/v/bruh"
      >
    </a>
    <a href="https://www.npmjs.com/package/bruh">
      <img
        alt="Distributed download size for the entire library"
        src="https://img.shields.io/bundlephobia/minzip/bruh"
      >
    </a>
    <a href="https://github.com/Technical-Source/bruh/discussions">
      <img
        alt="Github Discussions"
        src="https://img.shields.io/badge/Discussion-Welcome-blue"
      >
    </a>
  </p>
</header>

<hr>

# What's This?

A js library for the web that places your control on a pedestal.
It packs flexible SSR (Server-Side HTML Rendering),
an awesome DOM interface,
and elegant functional reactivity in a tiny code size.

Along with modern build tooling integration ([vite](https://vitejs.dev)), you're one step away from:
- JSX and MDX (markdown with JSX instead of HTML) for both HTML rendering and DOM element creation
- Instant HMR (Hot Module Reloading) for both server rendered HTML and client CSS/JS/TS
- [Everything else vite provides](https://vitejs.dev/guide/features.html) - CSS modules, PostCSS, production builds, nearly 0 config, _&c_.

<br>

<p>
  It looks like this, which is pretty epic:

  <a href="https://codepen.io/pen/?template=dyzRvZY&editors=0010">
    <img
      alt="Open in CodePen"
      align="right"
      src="https://img.shields.io/badge/Open_in_CodePen-blue?logo=codepen"
    >
  </a>
</p><br>

```jsx
const Counter = () => {
  // A reactive value
  const count = r(0)
  const increment = () => count.value++

  // Declarative UI without vdom! (and build tools are completely optional)
  const counter =
    <button class="counter" onclick={ increment }>
      Click to increment: { count }
    </button>

  return counter
}

// Yes, all of these are vanilla DOM nodes!
document.body.append(
  <main>
    <h1>Bruh</h1>
    <Counter />
  </main>
)
```

## A run owns what it makes

`r(value)` is a value to write, `r(() => …)` one derived from what it reads, and `watch(f)` runs `f` again whenever what it read changes. What a run makes (a `watch`, a resource, a view, an `own(stop)`, a signal) lasts until the next run, or until the watch stops:

```ts
watch(() => {
  // Aborted when this run is superseded or stopped
  const { signal } = getScope()!
  fetch(url.value, { signal }).then(show, () => {})
})
```

What should outlast a run is made in a `Scope` of its own:

```ts
const scope = new Scope()
runIn(scope, () => watch(() => console.log(count.value)))
scope.signal  // aborted once the scope is disposed
scope.dispose()

{
  using scope = new Scope() // disposed at the end of the block
}
```

# The layers

Each is its own entry point, and works without the others:

| Import | For | What's in it |
|---|---|---|
| `bruh/time` | values that arrive | `resource`, `poll`, `sampled`, `every`, `frame`, `backoff`, `whileOnline` |
| `bruh/json` | JSON that arrives | `parsed`, `isComplete`, `stringified` |
| `bruh/kept` | what outlives the page | `kept`, `inCache` |
| `bruh/replica` | state an authority owns, edited here | `replica` |
| `bruh/merge` | data nobody has to decide | `merging`, `written`, `absorbed`, `merged` |
| `bruh/propose` | data one party decides | `proposing`, `propose`, `decide` |
| `bruh/rpc` | server functions | `serve`, `context`, `remote`, `withOptions`, `Refused` |
| `bruh/socket` | a socket kept open | `connected`, `webSocketURL` |
| `bruh/sw` | offline | `shell`, and the manifest functions |

## `bruh/time`

```ts
import { resource, poll, sampled, every, backoff } from "bruh/time"

const found = resource(query, (query, signal) => search(query, signal))
found.last.value    // { value, received } | undefined, kept through later failures
found.pending.value // whether a result is still coming
found.error.value   // what the last attempt failed with

const buses = poll(route, fetchBuses, { active: isVisible, every: 5_000, retry: backoff([5_000, 15_000, 60_000]) })
const now = sampled(() => Date.now(), every(15_000))
```

A resource asks again whenever its input changes, aborting the request in flight, and asks nothing until `last`, `pending`, or `error` is first read (or `start()` is called). A poll also asks every so often while `active`, skipping a pulse while it's still asking. An evaluation may be an async generator, whose values arrive as `partial` results, pending until it returns, with what it throws as its `error`. Its `signal` is what stops it when it's superseded, so pass it on. `timeout`, `retries`, and `release` (for a result holding something, like a camera's track) are options. A cadence is a plain function, `(pulse) => stop`, so a test can pulse one by hand.

## `bruh/json`

One JSON value while its text arrives, like a model's answer, as reactive values that grow with it:

```ts
import { parsed, isComplete, stringified } from "bruh/json"

type Reply = { steps: { text: string }[] }
const reply = resource(question, async function* (question, signal) {
  const response = await fetch(`/ask?q=${question}`, { signal })
  yield* parsed<Reply>(response.body!) // once it's known to be an object, and it's pending until it's all there
})
const steps = reply.last.value?.value.value.steps?.value ?? [] // the steps so far, each a value that grows
isComplete(steps[0])                                          // tracked, and true once all of it has arrived

// or on its own, until it's all arrived, failed, or `signal` stops it
for await (const reply of parsed<Reply>(response.body!, { signal }))
  render(reply)

// the server
const json = stringified()
const text = json.object().array("steps").object().string("text")
for await (const delta of model) {
  text.write(delta) // closed by what's written next, or by json.close()
  await json.ready  // while the reader is behind, and rejects once it's left
}
json.close()        // or json.abort(error), which fails it for the reader
return new Response(json.stream, { headers: { "content-type": "application/json" } })
```

`parsed` yields its value once, and leaving it early cancels the text. A string that's still arriving is any string, as `"tool"` is on its way to `"tool-result"`, so check it's complete (or one you expect) before narrowing it. A part cut off by a failure throws it from `isComplete`, and one left by an abort is just incomplete. A sequence is an array that arrives an element at a time.

## `bruh/kept`

One JSON document in a store every tab and the service worker share, with every edit a function of what's stored at that moment, run under the store's lock:

```ts
import { kept, inCache } from "bruh/kept"

const notes = kept<Notes>(inCache({ cache: "notes", key: "/notes.json" }), { version: 1, initial: () => ({ notes: {} }) })
notes.value.value // Read<Notes | undefined>, following every context's edits
await notes.edit(doc => ({ ...doc, notes: { ...doc.notes, [id]: note } }))
```

So compute a change inside the edit, never from `value.peek()`. A version newer than this one's is never read as nothing nor written over, and `migrate` reads an older one. With `durability: "relaxed"`, an edit the store can't take (as in private browsing) still changes `value`, and is stored once the store can take it, unless another context has stored something since.

## `bruh/replica`

State an authority owns, as this context has it: what the authority last said, with what's proposed here and not yet answered laid over it. The policy says how a kind of data does that, the document is in memory or `kept`, and sending is a function you pass, so `fetch`, a server function, or a socket all fit:

```ts
import { replica } from "bruh/replica"
import { proposing, propose } from "bruh/propose"

const room = replica(proposing(transition), {
  initial: { state: { peers: {} }, v: 0, n: 0, pending: {}, refused: {} },
  send: sent => socket.peek()?.send(JSON.stringify(sent)) // or (sent, signal) => a promise of the answer
})
room.value.value   // the room, with what's pending here over it
room.pending.value // whether anything is still to be answered
room.error.value   // why the last exchange failed, until one doesn't
const outcome = await room.edit(queue => propose(queue, "rename", { kind: "rename", name }))
if (outcome.kind === "refused") show(outcome.reason) // or "accepted", "replaced", or "unknown"
socket.addEventListener("message", ({ data }) => room.take(JSON.parse(data))) // an answer heard without asking
```

A refusal is an outcome, not an error, and an exchange that fails leaves everything pending, says why in `error`, and is sent again on `retry`, by default a backoff that waits while the browser is offline. Exchanges go one at a time, and edits made meanwhile go in the next, or together after `wait` ms. `sync()` exchanges now, as on load, coming online, or a new socket, and resolves with why that exchange failed, or undefined. A policy is six plain functions (`view`, `isPending`, `toSend`, `sent`, `taken`, and `outcome`), so Automerge's sync protocol is one too.

## `bruh/merge` and `bruh/propose`

The two policies, and the plain functions under them, with no clock, storage, or transport of their own. `merge` is last-write-wins registers, for data nobody has to decide, like settings changed on two devices: any two copies merge to the same thing in any order, and the hub (`absorbed`) clamps devices' clocks to its own. `propose` is for data one party decides, like a room's members: the proposer numbers its commands, one pending a key, and the decider keeps the highest number it decided of each proposer, so a command sent twice takes effect once, and a refusal is matched to its command.

```ts
// A transition says what a command makes of the state, or why not
const transition = (state, command, by) => isIn(state, by) ? { state: renamed(state, by, command) } : { refused: "Join first" }

// The decider, inside its transaction
const { decided, answer, accepted } = decide(stored, by, sent, transition, { pending: 32, bytes: 1024 })
```

## `bruh/rpc`

Server functions are plain async functions, with the same signature on the server and the client. `serve` answers them as a fetch handler, so mounting is a line wherever a server takes one:

```ts
// profile.server.mts
import { context } from "bruh/rpc"
export const setBio = async (bio: string) => {
  const { request, env } = context<{ env: Env }>() // before the first await
  if (bio.length > 160) return { refused: "Too long" } // a refusal it expects is its value
  …
}

// the server
import { serve } from "bruh/rpc"
import * as profile from "./profile.server.mts"
const rpc = serve(profile, { base: "/rpc" })
export default { fetch: (request, env) => rpc(request, { env }) } // Workers, or { fallback } for the rest of the app
app.post("/rpc/*", c => rpc(c.req.raw, { c }))                    // Hono
Bun.serve({ fetch: rpc }); Deno.serve(rpc)                        // Node: @hono/node-server's or srvx's serve({ fetch: rpc })

// the client, by hand
import { remote, withOptions } from "bruh/rpc"
const { setBio } = remote<typeof profile>("/rpc", { fetch, headers })
await withOptions(setBio, { signal })("Hi")
```

With vite-plugin-bruh, `import { setBio } from "./profile.server.mts"` in the page is that stub, and `virtual:bruh/rpc` exports the functions the app's other modules import from server modules, so one nothing imports isn't served. `POST <base>/<name>` with a JSON array of arguments gets JSON back, `204` for nothing, a returned `ReadableStream` as the body, and a returned `Response` as itself. A function that throws a `Response` is answered with it. A 4xx other than 408 and 429 reaches the caller as a `Refused`, as the call surely didn't happen, and anything else as another error, as it may have. `context()` is there until the function's first `await`, as `getScope()` is, until AsyncContext can carry it further.

## `bruh/socket`

```ts
const socket = connected("/c/abc/sync") // ws: or wss: as the page is, kept open, and closed with the scope
watch(() => socket.value?.send("hello")) // the open WebSocket, or undefined
```

It backs off from a quarter second to 16 s, and sends `"ping"` every 20 s, taking a socket that hears nothing within 10 s as dead, as a phone that changed networks may keep one open. A Durable Object answers that with `setWebSocketAutoResponse`, without waking. `protocols`, `open` (for a credential or a hello), `retry`, and `alive` (or `false`) are options.

## `bruh/sw`

`shell(capabilities, policy)` is an offline-first service worker over the cache, fetch, and clients it's given: pages answered from the cache and checked behind, a release kept only once everything it names is, and what no open window needs pruned. `shell(…).fetchHandler({ classify })` is the listener most apps add. A page's head is its release manifest, read by `bruh/sw/manifest` (and written by vite-plugin-bruh's `manifest` option).

# How do I Get It?

`npm init bruh` and pick [the "vite" template](https://github.com/Technical-Source/bruh/tree/main/packages/create-bruh/vite)

<p>
  Think that's too hard? 👉

  <a href="https://codesandbox.io/s/github/Technical-Source/bruh/tree/main/packages/create-bruh/vite">
    <img
      alt="Open in CodeSandbox"
      valign="middle"
      src="https://img.shields.io/badge/Preview_the_template_in_CodeSandbox-blue?logo=codesandbox"
    >
  </a>
</p><br>

# Where is the documentation?

[Right here](https://bruhjs.com).
The best way to use this project is to just read the code, it's pretty short.
If you have any questions, even without reading the code first, feel free to [ask all of them in the discussions](https://github.com/Technical-Source/bruh/discussions).
