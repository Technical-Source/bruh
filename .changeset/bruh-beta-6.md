---
"bruh": patch
---

Keep values, tracking, and ownership in one reactive module, and own what's rendered

- Reactivity is one module of values, tracking, and ownership. `Read<T>` and `Write<T>` are the value types, with `isReactive` and `errorOf`. Derivations are lazy, stop subscribing upstream once unwatched, and cache a getter's error until an input changes. `memoKey`, `Reactive.context`, `reactiveDo`, `getValue`, and `flat` are removed
- A `Scope` owns effects, renderings, and cleanups (`own`). Each `watch` run gets one, disposed before the next run or when stopped. Effects run in creation order, `skipFirst` subscribes immediately, and `batch` defers flushes to its outermost call
- `mount(container, () => <App />)` renders in a scope of its own, and returns a function that stops it. A reactive or function child renders each value in a scope disposed once the next is rendered, and outside of any scope, bindings hold their node weakly. Reactive attributes, classes, and styles are applied right away, and `ownedReactivesSymbol` is removed
- Reactive lists move their nodes instead of rendering them again, so focus, open `<details>`, and custom elements are kept (with `moveBefore()` where supported). `MemoMap` renders each key once, for as long as it stays, and loses its `scope` prop
- JSX follows html-info 0.1.0: SVG and MathML elements infer their namespace, `<input>`'s attributes depend on its `type`, `true` is only for attributes where empty means on, and `bruh={{ ref }}` gets the finished element. The server renders a function child as its result. A server element's `attributes` is a plain record
- Components: `<bruh-plural>` shows a `slot="=0"` child first and falls back straight to `other`, `<bruh-aside-toc>` follows its headings, and the Intl elements no longer miss early attributes. Custom elements run `mountedCallback()` in the scope they were made in, and `bruhChildrenToNodes` takes any child
- The types of `bruh/components/intl/*` and `bruh/components/aside-toc` resolve, and the modules that define custom elements are side effects. `bruh/media/images` uses sharp 0.35, and `bruh/cli` cac 7
