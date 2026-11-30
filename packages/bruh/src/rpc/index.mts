// Server functions: plain async functions on the server, called from the client as though they were here. Each
// call is a POST of its arguments, as a JSON array, to `<base>/<name>`, answered with what the function returned.
// `serve` answers them as a fetch handler, to mount anywhere, and `remote` calls them; vite-plugin-bruh writes both
// for you from server modules

/**
 * The server's word that it won't do what was asked: a 4xx other than a timeout (408) or too many requests (429),
 * which, like a 5xx, say nothing of whether the call took effect. A call that rejects with anything else may have
 */
export class Refused extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "Refused"
    this.status = status
  }
}

/** What a call is made with beside its arguments */
export type CallOptions = {
  /** Sent with each call, or made for each, as a credential kept in storage is */
  headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>)
  /** Aborts the call */
  signal?:  AbortSignal
}

/** Server functions as their client calls them, each giving a promise of what it returns */
export type Remote<F> = {
  [K in keyof F]: F[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never
}

const isRefusal = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429

// How to make a stub or a remote again with more options, by what it is
const rebinds = new WeakMap<object, (options: CallOptions) => object>()

/**
 * Server functions under `base`, a path or another origin's URL, called through `fetch`, which a test or a service
 * binding replaces. A result comes back as JSON gave it, a stream as a stream, and a Response as itself. Arguments
 * are JSON, but for any `undefined` at the end, which the function then gets as `undefined` too. The wire is plain
 * enough for any server to answer: JSON back, or 204 for nothing
 */
export const remote = <F,>(base: string | URL, { fetch: request = fetch, ...options }: CallOptions & { fetch?: typeof fetch } = {}): Remote<F> => {
  const at = String(base).replace(/\/$/, "")

  const call = async (layers: CallOptions[], name: string, args: unknown[]) => {
    const given = args.slice(0, args.findLastIndex(arg => arg !== undefined) + 1)
    const headers = new Headers()
    for (const { headers: more } of layers)
      new Headers(typeof more === "function" ? await more() : more).forEach((value, key) => headers.set(key, value))
    headers.set("content-type", "application/json")
    const signals = layers.flatMap(({ signal }) => signal ? [signal] : [])

    const response = await request(`${at}/${encodeURIComponent(name)}`, {
      method: "POST",
      headers,
      body:   JSON.stringify(given),
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      throw isRefusal(response.status)
        ? new Refused(text || response.statusText, response.status)
        : new Error(`${name} answered ${response.status}${text && `: ${text}`}`)
    }
    // A function's own Response is marked by `serve`, so JSON is any server's, and anything else is a stream
    return response.status === 204                                       ? undefined
      : response.headers.get("bruh-rpc") === "response"                  ? response
      : /^application\/json\s*(;|$)/i.test(response.headers.get("content-type") ?? "") ? response.json()
      :                                                                    response.body
  }

  const stub = (layers: CallOptions[], name: string) => {
    const f = (...args: unknown[]) => call(layers, name, args)
    rebinds.set(f, more => stub([...layers, more], name))
    return f
  }

  const functions = (layers: CallOptions[]): object => {
    const made = new Map<string, Function>()
    const proxy = new Proxy({}, {
      // Not "then", so a remote isn't taken for a promise
      get: (_, name) => typeof name === "string" && name !== "then"
        ? made.get(name) ?? made.set(name, stub(layers, name)).get(name)
        : undefined
    })
    rebinds.set(proxy, more => functions([...layers, more]))
    return proxy
  }

  return functions([options]) as Remote<F>
}

/**
 * The same server function, or object of them, its calls made with more: a signal, which aborts them, and headers
 * over what they had. Anything else, as a server function imported where it runs, is given back as it is
 */
export const withOptions = <T,>(target: T, options: CallOptions): T => {
  const rebind = rebinds.get(target as object)
  if (rebind)
    return rebind(options) as T
  if (typeof target !== "object" || target === null)
    return target
  return Object.fromEntries(Object.entries(target).map(([name, f]) => [name, withOptions(f, options)])) as T
}

//#region The server's side

type Called = { request: Request }

// The context of the call starting now, set only while a function's first synchronous part runs
let current: Called | undefined

/**
 * The context of the server function running now: its request, and whatever the app passed `serve`'s handler beside
 * it. Only until the function's first `await`, so read it first and keep what you need. That's the same rule as
 * bruh's `getScope()`, and once AsyncContext is in JavaScript, this can follow the call through awaits with no
 * change to how it's read
 */
export const context = <C extends object = {}>(): Called & C => {
  if (!current)
    throw new Error("context() is only there before a server function's first await, so read it first")
  return current as Called & C
}

/**
 * A fetch handler for server functions, as an object of them or a module's namespace: `(request, context?) =>
 * Promise<Response>`. It answers POSTs under `base` and gives anything else to `fallback`, or a 404. A result is
 * sent as JSON, a ReadableStream as the body, and a Response as it is. A function that throws a Response is answered
 * with it, as to refuse a malformed call; anything else thrown is the app's to answer, as a 500 or otherwise
 */
export const serve = <C extends object = {}>(
  functions: object,
  { base = "/rpc", crossSite = false, fallback }: {
    /** The path the functions are under */
    base?:      string
    /** Whether a request another site's page made is answered: not unless the app says so */
    crossSite?: boolean
    /** What answers a request outside `base`, as the rest of the app */
    fallback?:  (request: Request, context?: C) => Response | Promise<Response>
  } = {}
) => async (request: Request, given?: C): Promise<Response> => {
  const { pathname } = new URL(request.url)
  const under = `${base.replace(/\/$/, "")}/`
  if (!pathname.startsWith(under))
    return fallback ? fallback(request, given) : new Response("Not found", { status: 404 })

  let name = ""
  try {
    name = decodeURIComponent(pathname.slice(under.length))
  }
  // A malformed escape names nothing
  catch {}
  const f = Object.hasOwn(functions, name) ? (functions as Record<string, unknown>)[name] : undefined
  if (typeof f !== "function")
    return new Response("No such function", { status: 404 })
  if (request.method !== "POST")
    return new Response("Server functions are called by POST", { status: 405, headers: { allow: "POST" } })
  if (!crossSite && request.headers.get("sec-fetch-site") === "cross-site")
    return new Response("Not from another site", { status: 403 })
  // A form another site's page posts can't say it's JSON without a preflight
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    return new Response("The body is JSON", { status: 415 })
  const args = await request.json().catch(() => undefined)
  if (!Array.isArray(args))
    return new Response("The body is a JSON array of arguments", { status: 400 })

  let result: unknown
  try {
    // The context is there for the function's synchronous start, and put back as it was, as a call may make another
    const previous = current
    current = { ...given, request }
    try {
      result = f(...args)
    }
    finally {
      current = previous
    }
    result = await result
  }
  catch (thrown) {
    if (thrown instanceof Response)
      return thrown
    throw thrown
  }
  return result instanceof Response    ? marked(result)
    : result instanceof ReadableStream ? new Response(result, { headers: { "content-type": "application/octet-stream" } })
    : result === undefined             ? new Response(null, { status: 204 })
    :                                    Response.json(result)
}

// A function's own Response, marked so its caller gets it as it is, with headers that can be added to
const marked = (response: Response) => {
  const made = new Response(response.body, response)
  made.headers.set("bruh-rpc", "response")
  return made
}

//#endregion
