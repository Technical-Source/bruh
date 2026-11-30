// Automerge as a replica's policy, where nobody decides: under node alone, as Automerge's WebAssembly needs a bundler
// plugin to load in a browser

import { expect } from "vitest"
import { test, fc } from "@fast-check/vitest"
import * as Automerge from "@automerge/automerge"
import { flush } from "../reactive/index.mts"
import type { Cadence } from "../time/index.mts"
import { type Policy, type Replica, replica } from "./index.mts"

const idle = async () => {
  for (let i = 0; i < 6; i++)
    await new Promise(resolve => setTimeout(resolve))
  flush()
}

const never: Cadence = () => () => {}

type Count = { count: number }
type Synced = { doc: Automerge.Doc<Count>, sync: Automerge.SyncState }

const peerHas = ({ doc, sync }: Synced) =>
  Automerge.generateSyncMessage(doc, sync)[1] === null

/** Automerge's sync protocol as a policy: a change applies here at once, and is accepted once the peer has it */
const automerge: Policy<Synced, Count, Uint8Array, Uint8Array> = {
  view:      ({ doc }) => doc,
  isPending: synced => !peerHas(synced),
  toSend:    ({ doc, sync }) => Automerge.generateSyncMessage(doc, sync)[1] ?? undefined,
  sent:      ({ doc, sync }) => ({ doc, sync: Automerge.generateSyncMessage(doc, sync)[0] }),
  taken:     ({ doc, sync }, message) => {
    const [next, after] = Automerge.receiveSyncMessage(doc, sync, message)
    return { doc: next, sync: after }
  },
  outcome:   () => now => peerHas(now) ? { kind: "accepted" } : undefined
}

test.prop([fc.array(fc.record({ who: fc.nat(1), by: fc.integer({ min: 1, max: 5 }) }), { minLength: 1, maxLength: 12 })])(
  "Automerge fits: two peers edit at once with no one deciding, each edit is accepted once the other has it, and both end the same",
  async edits => {
    const start = Automerge.from<Count>({ count: 0 })
    const peers: Replica<Synced, Count, Uint8Array>[] = []
    // Each peer's messages reach the other a task later, and the other answers by taking them in
    const to = (i: number) => (message: Uint8Array) => void setTimeout(() => void peers[1 - i].take(message))
    for (const i of [0, 1])
      peers.push(replica(automerge, { initial: { doc: Automerge.clone(start), sync: Automerge.initSyncState() }, send: to(i), retry: never }))
    const outcomes = edits.map(({ who, by }) =>
      peers[who].edit(({ doc, sync }) => ({ doc: Automerge.change(doc, d => { d.count += by }), sync })))
    for (let round = 0; round < 10; round++) {
      peers.forEach(peer => peer.sync())
      await idle()
    }
    expect(await Promise.all(outcomes)).toEqual(edits.map(() => ({ kind: "accepted" })))
    const total = edits.reduce((sum, { by }) => sum + by, 0)
    // A counter's increments would commute; a plain number's concurrent writes don't, so each holds one winner, the same on both
    expect(peers[0].value.peek()).toEqual(peers[1].value.peek())
    expect(peers[0].value.peek().count).toBeLessThanOrEqual(total)
    expect(peers.every(peer => !peer.pending.peek())).toBe(true)
  }
)

