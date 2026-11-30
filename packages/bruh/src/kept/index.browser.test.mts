import { expect, test } from "vitest"
import { kept, inCache } from "./index.mts"

type Log = { by: string, log: string[] }

test("documents in Cache Storage under one entry are one document: edits made at once through any of them are all kept, each hears of the others' commits, and what's stored is one JSON entry", async () => {
  const cache = `kept-test-${crypto.randomUUID()}`
  const open = () => kept<Log>(inCache({ cache, key: "/doc.json" }), { version: 1, initial: () => ({ by: crypto.randomUUID(), log: [] }) })
  const [a, b] = [open(), open()]
  // Looking makes nothing until the document is first read
  expect(await caches.has(cache)).toBe(false)
  a.value.peek()

  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).edit(doc => ({ ...doc, log: [...doc.log, `${i}`] }))))
  const stored = await (await (await caches.open(cache)).match("/doc.json"))!.json() as { version: number, revision: number, document: Log }
  expect(stored.version).toBe(1)
  expect([...stored.document.log].sort((x, y) => +x - +y)).toEqual(Array.from({ length: 20 }, (_, i) => `${i}`))
  expect(await a.read()).toEqual(stored.document)
  expect(await b.read()).toEqual(stored.document)

  // The one that follows its value hears of the other's commit
  await b.edit(doc => ({ ...doc, log: [...doc.log, "last"] }))
  await expect.poll(() => a.value.peek()?.log.at(-1)).toBe("last")
  expect(a.error.peek()).toBeUndefined()
  await caches.delete(cache)
})
