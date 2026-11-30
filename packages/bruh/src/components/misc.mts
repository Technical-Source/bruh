import { r, untrack, isReactive, type MaybeReactive } from "../reactive/index.mts"

/**
 * Prefer this over `{items.map()}` for reactive items: each item is rendered once for its key, and what it rendered is
 * kept while its key stays in the list (and moved if need be), so its DOM keeps its state, like focus or whether a
 * `<details>` is open. Once its key leaves, what it rendered is removed and stops updating, and is rendered anew if the
 * key comes back
 *
 * ```tsx
 * <MemoMap
 *   items={maybeReactiveItems}
 *   getKey={item => item.id} // Optional: defaults to the item itself
 * >
 *   {item =>
 *     <Item>{item.name}</Item> // Rendered once for each key
 *   }
 * </MemoMap>
 * ```
 *
 * Keys must be unique among the items. Rendering reads the item it's given untracked, so to update for the same key,
 * read reactive values inside of it
 */
export const MemoMap = <
  In  extends unknown,
  Out extends unknown
>({
  items,
  getKey = item => item,
  children: render
}: {
  items: MaybeReactive<Iterable<In>>,
  /**
   * Defaults to the item itself
   */
  getKey?: (item: In) => unknown,
  children: (item: In) => Out
}) => {
  if (!isReactive(items))
    return untrack(() => Array.from(items, render))

  // Stable child functions memoize each key without making DOM in a derivation.
  // The renderer owns their results, just as it does any other function child.
  let previous = new Map<unknown, () => Out>()
  return r(() => {
    const next = new Map<unknown, () => Out>()
    for (const item of items.value) {
      const key = getKey(item)
      if (next.has(key))
        throw new Error("The same key twice", { cause: key })
      next.set(key, previous.get(key) ?? (() => untrack(() => render(item))))
    }
    previous = next
    return [...next.values()]
  })
}
