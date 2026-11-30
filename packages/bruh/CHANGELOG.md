# bruh

## 2.0.0-beta.6

### Patch Changes

- 8430722: Own what's rendered, and add small layers for values that arrive, documents that outlive the page, and shared state
  
  - Reactivity is one module of values, tracking, and ownership. `Read<T>` and `Write<T>` are the value types, with `isReactive` and `errorOf`. Derivations are lazy, stop subscribing upstream once unwatched, and cache a getter's error until an input changes. `memoKey`, `Reactive.context`, `reactiveDo`, `getValue`, and `flat` are removed
  - A `Scope` owns effects, renderings, and cleanups (`own`), and has a `signal` and `Symbol.dispose`. Each `watch` run gets one, disposed before the next run or when stopped. Effects run in creation order, `skipFirst` subscribes immediately, and `batch` defers flushes to its outermost call
  - `mount(container, () => <App />)` renders in a scope of its own, and returns a function that stops it. A reactive or function child renders each value in a scope disposed once the next is rendered, and outside of any scope, bindings hold their node weakly. Reactive attributes, classes, and styles are applied right away, and `ownedReactivesSymbol` is removed
  - Reactive lists move their nodes instead of rendering them again, so focus, open `<details>`, and custom elements are kept (with `moveBefore()` where supported). `MemoMap` renders each key once, for as long as it stays, and loses its `scope` prop
  - JSX follows html-info 0.1.0: SVG and MathML elements infer their namespace, `<input>`'s attributes depend on its `type`, `true` is only for attributes where empty means on, `style` takes custom properties, and `bruh={{ ref }}` gets the finished element. The server renders a function child as its result, and escapes a `<script>`'s text so JSON in it still parses
  - `jsx()` has one signature for any name, which typechecks a name only known as a string several times faster, so `HTMLTagToBruhProps`, `SVGTagToBruhProps`, and `MathMLTagToBruhProps` are removed for `TagToBruhProps[Name]`, the props JSX checks a tag against, or `BruhProps<Name, NS>` in a given namespace. A server element's `attributes` is a plain record
  - Components: `<bruh-relative-time>` is new, `<bruh-plural>` shows a `slot="=0"` child first and falls back straight to `other`, `<bruh-aside-toc>` follows its headings, and the Intl elements no longer miss early attributes and rebuild their formatters only when the user's locales change. Custom elements run `mountedCallback()` in the scope they were made in, and `bruhChildrenToNodes` takes any child
  - `bruh/time`: `resource` and `poll` keep the last result apart from `pending` and `error`, abort what's superseded, and take `retry`, `retries`, `timeout`, and `release`, with an async generator's results partial until it returns. `sampled` reads a value again on each pulse of a cadence, and the cadences are `every`, `frame`, `backoff`, and `whileOnline`, which pauses another while the browser is offline
  - `bruh/json`: one JSON value while its text arrives. `parsed(text, { signal })` yields it once, as reactive values that grow with the text, returns once it's whole, and throws if it's cut off, so under `resource` it's pending until then and a late failure is its `error`. Leaving it early or aborting cancels the text. `isComplete` says whether each part has arrived. `stringified()` writes one a piece at a time, with `ready` to wait for its reader, which a reader's cancellation rejects, and `abort(reason)` to fail it
  - `bruh/kept`: a JSON document shared by tabs and a service worker, edited under a lock, and kept in Cache Storage by `inCache`
  - `bruh/replica`: state an authority owns, as this context has it, with what's proposed here laid over it. `edit` gives each edit's outcome as a value: accepted, refused with a reason, replaced, or unknown. An exchange that fails leaves everything pending and is retried while the browser is online, and `pending` and `error` are its status. The document is in memory or `kept`, sending is a function, and a policy says how a kind of data works
  - `bruh/merge` and `bruh/propose`: the policies for last-write-wins data (`merging`) and for commands one party decides (`proposing`), with the plain functions under them, `absorbed` and `decide` for the other side. A transition returns `{ state }` or `{ refused }` instead of throwing
  - `bruh/rpc`: server functions, plain async functions served by `serve(functions, { base })`, a fetch handler to mount on Workers, Hono, Bun, Deno, or Node. They read their request and the app's context with `context()` before their first await, and are called by `remote` and `withOptions`. A thrown `Response` answers the call, and a 4xx reaches the caller as a `Refused`
  - `bruh/socket` and `bruh/sw`: `connected(url)`, a WebSocket kept open and alive, ws or wss as the page is, with backoff and a ping keepalive by default; and an offline-first service worker shell, with pages' heads as release manifests (`bruh/sw/manifest`)
  - `bruh/reactive/sync/transport/websocket/browser` is removed for `bruh/socket`'s `connected`, which resolves a URL as `resolveWebSocketURL` did (`webSocketURL`), reconnects with backoff, and also closes a socket that goes quiet
  - Polyfills for `AbortSignal.any` and `Promise.withResolvers`
  - The types of `bruh/components/intl/*` and `bruh/components/aside-toc` resolve, and the modules that define custom elements are side effects. `bruh/media/images` uses sharp 0.35, and `bruh/cli` cac 7

## 2.0.0-beta.5

### Patch Changes

- Overhaul reactivity to be dynamic

## 2.0.0-beta.4

### Patch Changes

- e225949: Support nested reactives and custom equality checks

## 2.0.0-beta.3

### Patch Changes

- 46105d5: Fix WeakRef chain

## 2.0.0-beta.2

### Patch Changes

- 7fd4a7c: Fix browser dom iterable element handling

## 2.0.0-beta.1

### Patch Changes

- v2 beta 0
