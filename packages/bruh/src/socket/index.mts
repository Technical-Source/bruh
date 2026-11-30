// A WebSocket kept open: the open socket, or undefined while there's none. It's reactive because the socket itself
// changes every time it reconnects

import { r, own, runIn, untrack, Scope, type Read, type Stop } from "../reactive/index.mts"
import { backoff, type Cadence } from "../time/index.mts"

/** A URL as a page means it: relative to the page, and ws: or wss: to match it, without a fragment */
export const webSocketURL = (url: string | URL) => {
  const resolved = new URL(url, globalThis.location?.href)
  if (resolved.protocol !== "ws:" && resolved.protocol !== "wss:")
    resolved.protocol = resolved.protocol === "http:" || !globalThis.isSecureContext ? "ws:" : "wss:"
  resolved.hash = ""
  return resolved
}

export type ConnectOptions = {
  protocols?: string | string[]
  /**
   * Makes each socket, as for a credential or a hello the app waits for first: `new WebSocket(url, protocols)` by
   * default
   */
  open?:      (url: URL, signal: AbortSignal) => WebSocket | Promise<WebSocket>
  /** When to try again after a socket is lost: from ¼ s, doubling up to 16 s, by default */
  retry?:     Cadence
  /**
   * What the other end answers, with anything, within `within` ms, sent every `every` ms: "ping" every 20 s, answered
   * within 10 s, by default, as a Durable Object's `setWebSocketAutoResponse` does without waking. `false` for none
   */
  alive?:     { send: string, every: number, within: number } | false
}

/**
 * A socket to `url`, kept open: tried again on `retry` whenever it's lost. It's lost when it closes, and when it goes
 * quiet, as a phone that changed networks keeps a dead socket open until it notices, if it ever does. One that isn't
 * open within `every + within` ms (30 s by default) is given up on too. Nothing opens until the value is first read,
 * and the socket closes with the current scope
 */
export const connected = (url: string | URL, {
  protocols,
  open = (url: URL) => new WebSocket(url, protocols),
  retry = backoff([250, 500, 1_000, 2_000, 4_000, 8_000, 16_000]),
  alive = { send: "ping", every: 20_000, within: 10_000 }
}: ConnectOptions = {}): Read<WebSocket | undefined> => {
  const scope = new Scope()
  const socket = r<WebSocket>()
  const deadline = alive ? alive.every + alive.within : 30_000
  let isStarted = false
  let stopRetry: Stop | undefined
  // What the socket open or opening now belongs to, so one given up on is deaf from then on
  let current: AbortController | undefined

  const lost = (from: AbortController) => {
    if (current !== from)
      return
    current = undefined
    from.abort()
    socket.value = undefined
    if (!scope.isDisposed)
      stopRetry ??= retry(() => void connect())
  }

  // Every attempt makes a new socket
  const connect = async () => {
    if (current || scope.isDisposed)
      return
    const attempt = current = new AbortController()
    const { signal } = attempt
    const giveUp = setTimeout(() => lost(attempt), deadline)
    signal.addEventListener("abort", () => clearTimeout(giveUp), { once: true })

    let made: WebSocket
    try {
      made = await open(webSocketURL(url), signal)
    }
    catch {
      return lost(attempt)
    }
    if (signal.aborted)
      return made.close()
    signal.addEventListener("abort", () => made.close(), { once: true })
    // Whether it fails to connect or the connection is lost later
    made.addEventListener("close", () => lost(attempt), { signal })
    if (made.readyState === made.CONNECTING)
      await new Promise(resolve => made.addEventListener("open", resolve, { signal, once: true }))
    if (signal.aborted)
      return
    if (made.readyState !== made.OPEN)
      return lost(attempt)

    // Open, so the delay starts over next time
    clearTimeout(giveUp)
    stopRetry?.()
    stopRetry = undefined
    if (alive) {
      // Anything heard means it's alive
      let quiet: ReturnType<typeof setTimeout> | undefined
      made.addEventListener("message", () => {
        clearTimeout(quiet)
        quiet = undefined
      }, { signal })
      const pinging = setInterval(() => {
        try {
          made.send(alive.send)
        }
        catch {}
        quiet ??= setTimeout(() => lost(attempt), alive.within)
      }, alive.every)
      signal.addEventListener("abort", () => {
        clearInterval(pinging)
        clearTimeout(quiet)
      }, { once: true })
    }
    socket.value = made
  }

  runIn(scope, () => own(() => {
    stopRetry?.()
    stopRetry = undefined
    current?.abort()
    current = undefined
    socket.value = undefined
  }))

  return r(() => {
    if (!isStarted && !scope.isDisposed) {
      isStarted = true
      untrack(() => void connect())
    }
    return socket.value
  })
}
