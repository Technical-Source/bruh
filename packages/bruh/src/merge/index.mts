// Last-write-wins registers: a record of keys, each holding the value of its latest write, by when the write was
// made and then by which device made it. Any two copies merge to the same thing in any order, so no one has to
// decide; one party, the hub, is trusted about time, and clamps every stamp to its own clock. Plain functions over
// plain data: `merging` is the policy for a bruh/replica of a device's copy, and `absorbed` is the hub's side

import type { Outcome, Policy } from "../replica/index.mts"

/** When a write was made, in epoch ms, and by which device, which breaks a tie */
export type Stamp = { at: number, by: string }

/**
 * A key's value as last written, and that write's stamp. The hub keeps beside it the writer's own stamp of the write
 * (`wrote`), which is the stamp's `at` where the hub didn't have to clamp it
 */
export type Entry = Stamp & { value: unknown, wrote?: number }

export type Entries = { [key: string]: Entry }

/** A device's copy: who it is to its stamps, each key's entry, and the keys written since the hub last took them */
export type Device = { by: string, entries: Entries, unsent: string[] }

const isNewer = (a: Stamp, b: Stamp | undefined) =>
  !b || a.at > b.at || (a.at === b.at && a.by > b.by)

// A key may be any string, so one like "constructor" isn't found on the prototype, nor "__proto__" assigned to it
const entryOf = (entries: Entries, key: string): Entry | undefined =>
  Object.hasOwn(entries, key) ? entries[key] : undefined

/** The newer of each key: commutative, associative and idempotent, as when two people's things become one's */
export const merged = <E extends Entries>(a: E, b: E): E =>
  Object.fromEntries([...Object.entries(a), ...Object.entries(b).filter(([key, entry]) => isNewer(entry, entryOf(a, key)))]) as E

/**
 * A write by the device at its clock's `now`, and still to send: never earlier than what it replaces, as the hub
 * stamped it or, where it was this device's own, as this device did
 */
export const written = (device: Device, key: string, value: unknown, now: number): Device => {
  const was = entryOf(device.entries, key)
  const wrote = was?.by === device.by ? was.wrote ?? 0 : 0
  return {
    ...device,
    entries: { ...device.entries, [key]: { value, at: Math.max(now, (was?.at ?? 0) + 1, wrote + 1), by: device.by } },
    unsent:  device.unsent.includes(key) ? device.unsent : [...device.unsent, key]
  }
}

/** What the device sends the hub: the latest entry of each key still to send, so never more than it has keys */
export const toSend = ({ entries, unsent }: Device): Entries =>
  Object.fromEntries(unsent.flatMap(key => Object.hasOwn(entries, key) ? [[key, entries[key]]] : []))

/**
 * The hub's answer to what was `sent`, taken in, in whatever order answers come: a key sent and not written again
 * since takes the hub's entry whatever its stamp, as the hub is the one trusted about time, and any other key takes
 * it where it's newer than the one here. A key written again since stays as it is, and still to send
 */
export const taken = (device: Device, sent: Entries, answer: Entries): Device => {
  const isAsSent = (key: string) => entryOf(sent, key)?.at === entryOf(device.entries, key)?.at
  const unsent = device.unsent.filter(key => !isAsSent(key))
  return {
    ...device,
    entries: Object.fromEntries([...Object.entries(device.entries), ...Object.entries(answer).filter(([key, entry]) =>
      !unsent.includes(key) && (isAsSent(key) || isNewer(entry, entryOf(device.entries, key))))]),
    unsent
  }
}

/**
 * The hub's side: what it keeps with what a device sent merged in at the hub's `now`, the device having sent it at
 * its own clock's `asked`. A device whose clock runs ahead says so by asking, and its stamps are taken back by as
 * much, so its writes are ordered against other devices' by when they were made, a late retry of an old one
 * included; no stamp is later than the hub's clock, so a device can't win every write after it. The hub keeps, of
 * each key's write, its writer's own stamp (`wrote`), so it orders one device's writes by that device's clock,
 * whatever order they arrive in: one stamped no later than the last it took of the device is a retry or an earlier
 * write arriving late, and changes nothing; one stamped later is its rewrite, kept as later than the one it replaces.
 * So tabs of one device may exchange at once, with no lock between them. Without `asked`, a clock ahead is only
 * clamped
 */
export const absorbed = <E extends Entries>(kept: E, sent: Entries, now: number, asked = now): E => {
  const ahead = Math.max(0, asked - now)
  return merged(kept, Object.fromEntries(Object.entries(sent).flatMap(([key, entry]) => {
    const mine = entryOf(kept, key)?.by === entry.by ? kept[key] : undefined
    if (mine && entry.at <= (mine.wrote ?? mine.at))
      return []
    const at = Math.min(entry.at - ahead, now)
    return [[key, { value: entry.value, at: mine ? Math.max(at, mine.at + 1) : at, by: entry.by, wrote: entry.at }]]
  })) as E)
}

/**
 * The policy for a bruh/replica of a device's copy, shown as its entries. An edit's write of a key is pending until
 * the hub has taken it, and replaced where the key is written again here first. The edit is replaced once all its
 * writes are, and otherwise accepted once the rest are taken. An answer heard without asking, as a broadcast, only
 * brings in what's newer
 */
export const merging: Policy<Device, Entries, Entries, Entries> = {
  view:      device => device.entries,
  isPending: device => device.unsent.length > 0,
  toSend,
  taken:     (device, answer, sent) => taken(device, sent ?? {}, answer),
  outcome:   (before, after) => {
    const writes = Object.keys(after.entries).filter(key => entryOf(before.entries, key)?.at !== after.entries[key].at)
    const pending = new Set(writes)
    let replaced = 0
    return (now): Outcome | undefined => {
      for (const key of pending) {
        if (now.unsent.includes(key)) {
          if (entryOf(now.entries, key)?.at === after.entries[key].at)
            continue
          replaced++
        }
        pending.delete(key)
      }
      if (pending.size)
        return undefined
      return replaced && replaced === writes.length ? { kind: "replaced" } : { kind: "accepted" }
    }
  }
}
