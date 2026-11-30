import { expect, vi, afterEach, beforeEach } from "vitest"
import { test, fc } from "@fast-check/vitest"
import { Scope, flush, runIn, watch } from "../reactive/index.mts"
import type { Cadence } from "../time/index.mts"
import { connected } from "./index.mts"

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** The browser's end of a socket, opened, answered and closed by hand */
class FakeSocket extends EventTarget {
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSED = 3
  readyState = 0
  sent: string[] = []
  send(text: string) {
    this.sent.push(text)
  }
  /** The other end's doing */
  opened() {
    this.readyState = 1
    this.dispatchEvent(new Event("open"))
  }
  hear(data: string) {
    this.dispatchEvent(new MessageEvent("message", { data }))
  }
  close() {
    if (this.readyState === 3)
      return
    this.readyState = 3
    this.dispatchEvent(new Event("close"))
  }
}

/** A cadence pulsed by hand */
const manual = () => {
  const pulses = new Set<() => void>()
  const cadence: Cadence = pulse => {
    pulses.add(pulse)
    return () => pulses.delete(pulse)
  }
  return Object.assign(cadence, { pulse: () => [...pulses].forEach(pulse => pulse()), running: () => pulses.size })
}

/** Opens a fake socket each time, keeping it in `sockets` */
const opening = (sockets: FakeSocket[]) => () => {
  sockets.push(new FakeSocket())
  return sockets.at(-1) as unknown as WebSocket
}

const url = "wss://example.com/sync"
const settle = () => vi.advanceTimersByTimeAsync(0)
const alive = { send: "ping", every: 1_000, within: 300 }

type Step = "open" | "close" | "refuse" | "retry" | "quiet" | "answered"

test.prop([fc.array(fc.constantFrom<Step>("open", "close", "refuse", "retry", "quiet", "answered"), { maxLength: 40 })])(
  "the value is the one open socket or undefined, never one that closed or went quiet; a lost one is retried on the cadence until one opens; at most one socket is ever open or opening; and all of it ends with the scope",
  async steps => {
    const sockets: FakeSocket[] = []
    const retry = manual()
    let refuses = false
    const scope = new Scope(null)
    const socket = runIn(scope, () => connected(url, { open: () => {
      if (refuses)
        throw new Error("refused")
      sockets.push(new FakeSocket())
      return sockets.at(-1) as unknown as WebSocket
    }, retry, alive }))
    void socket.value
    await settle()

    /** The socket the model expects to be the value, and the one still opening */
    let open: FakeSocket | undefined
    let opening = sockets.at(-1)
    for (const step of steps) {
      if (step === "open" && opening) {
        opening.opened()
        open = opening
        opening = undefined
      }
      else if (step === "close" && (open ?? opening)) {
        (open ?? opening)!.close()
        open = opening = undefined
      }
      else if (step === "refuse")
        refuses = !refuses
      else if (step === "retry") {
        const before = sockets.length
        retry.pulse()
        await settle()
        if (!open && !opening && !refuses) {
          expect(sockets.length).toBe(before + 1)
          opening = sockets.at(-1)
        }
        else
          expect(sockets.length).toBe(before)
      }
      else if (step === "quiet" && open) {
        // A ping, and no answer within the deadline
        await vi.advanceTimersByTimeAsync(alive.every + alive.within)
        expect(open.sent.at(-1)).toBe("ping")
        expect(open.readyState).toBe(3)
        open = undefined
      }
      else if (step === "answered" && open) {
        // A ping, answered at once, so the socket's pings stay a whole interval apart from here
        await vi.advanceTimersByTimeAsync(alive.every)
        open.hear("pong")
      }
      await settle()
      expect(socket.peek()).toBe(open)
      if (open)
        expect(retry.running()).toBe(0)
      else if (!opening)
        expect(retry.running()).toBe(1)
      expect(sockets.filter(socket => socket.readyState !== 3).length).toBeLessThanOrEqual(1)
    }

    scope.dispose()
    expect(socket.peek()).toBeUndefined()
    expect(retry.running()).toBe(0)
    expect(sockets.every(socket => socket.readyState === 3)).toBe(true)
  }
)

test("nothing is opened until it's read, and what reads the socket is told of each new one", async () => {
  const sockets: FakeSocket[] = []
  const retry = manual()
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: opening(sockets), retry, alive }))
  await settle()
  expect(sockets.length).toBe(0)
  const seen: unknown[] = []
  runIn(scope, () => watch(() => void seen.push(socket.value)))
  flush()
  await settle()
  sockets[0].opened()
  await settle()
  sockets[0].close()
  await settle()
  retry.pulse()
  await settle()
  sockets[1].opened()
  await settle()
  expect(seen).toEqual([undefined, sockets[0], undefined, sockets[1]])
  scope.dispose()
})

test("a socket that says nothing however long it's open, as one a phone kept across a change of network, is given up on within a ping and its deadline", async () => {
  const sockets: FakeSocket[] = []
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: opening(sockets), retry: manual(), alive }))
  void socket.value
  await settle()
  sockets[0].opened()
  await settle()
  expect(socket.peek()).toBe(sockets[0])
  await vi.advanceTimersByTimeAsync(alive.every + alive.within - 1)
  expect(socket.peek()).toBe(sockets[0])
  await vi.advanceTimersByTimeAsync(1)
  expect(socket.peek()).toBeUndefined()
  expect(sockets[0].readyState).toBe(3)
  scope.dispose()
})

test("an open that never settles, as a socket whose upgrade went through and whose network then died, is given up on within a ping and its deadline, and tried again", async () => {
  let opens = 0
  const retry = manual()
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: (_, signal) => {
    opens++
    return new Promise<WebSocket>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
  }, retry, alive }))
  void socket.value
  await settle()
  expect(retry.running()).toBe(0)
  await vi.advanceTimersByTimeAsync(alive.every + alive.within)
  expect(retry.running()).toBe(1)
  retry.pulse()
  await settle()
  expect(opens).toBe(2)
  scope.dispose()
})

test("a socket that finishes opening after its scope is disposed, or after it was given up on, is closed and never the value", async () => {
  const sockets: FakeSocket[] = []
  let finish!: () => void
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, {
    open: () => new Promise<WebSocket>(resolve => finish = () => resolve(opening(sockets)())),
    retry: manual(),
    alive
  }))
  void socket.value
  await settle()
  scope.dispose()
  finish()
  await settle()
  expect(sockets[0].readyState).toBe(3)
  expect(socket.peek()).toBeUndefined()
})

test("an open given up on that fails late leaves the socket opened since as it is", async () => {
  const sockets: FakeSocket[] = []
  const fails: (() => void)[] = []
  const retry = manual()
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, {
    open: () => sockets.length || fails.length
      ? opening(sockets)()
      : new Promise<WebSocket>((_, reject) => void fails.push(() => reject(new Error("late")))),
    retry,
    alive
  }))
  void socket.value
  await settle()
  await vi.advanceTimersByTimeAsync(alive.every + alive.within)
  retry.pulse()
  await settle()
  sockets[0].opened()
  await settle()
  expect(socket.peek()).toBe(sockets[0])
  fails[0]()
  await settle()
  expect(socket.peek()).toBe(sockets[0])
  expect(retry.running()).toBe(0)
  scope.dispose()
})

test("a socket's deadline is from the first ping it hasn't answered, not the last, however its pings and deadline compare", async () => {
  const sockets: FakeSocket[] = []
  const slow = { send: "ping", every: 100, within: 350 }
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: opening(sockets), retry: manual(), alive: slow }))
  void socket.value
  await settle()
  sockets[0].opened()
  await settle()
  await vi.advanceTimersByTimeAsync(slow.every + slow.within)
  expect(socket.peek()).toBeUndefined()
  scope.dispose()
})

test("by default, it backs off from a quarter second, pings every 20 s, and takes one unanswered for 10 s as lost", async () => {
  const sockets: FakeSocket[] = []
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: opening(sockets) }))
  void socket.value
  await settle()
  sockets[0].opened()
  await settle()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(sockets[0].sent).toEqual(["ping"])
  sockets[0].hear("pong")
  await vi.advanceTimersByTimeAsync(20_000)
  expect(socket.peek()).toBe(sockets[0])
  await vi.advanceTimersByTimeAsync(10_000)
  expect(socket.peek()).toBeUndefined()
  await vi.advanceTimersByTimeAsync(250)
  expect(sockets.length).toBe(2)
  scope.dispose()
})

test("without a keepalive, a quiet socket stays open", async () => {
  const sockets: FakeSocket[] = []
  const scope = new Scope(null)
  const socket = runIn(scope, () => connected(url, { open: opening(sockets), alive: false }))
  void socket.value
  await settle()
  sockets[0].opened()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(sockets[0].sent).toEqual([])
  expect(socket.peek()).toBe(sockets[0])
  scope.dispose()
})
