/** @jsxImportSource bruh/browser */
import { describe, test, expect, vi, afterEach } from "vitest"
import { fc, test as fcTest } from "@fast-check/vitest"
import { flush, r, watch, Scope, runIn, getScope, type Read } from "../reactive/index.mts"
import {
  jsx,
  Fragment,
  t,
  applyStyles,
  applyClasses,
  applyAttributes,
  bruhChildrenToNodes,
  mount,
  BruhText
} from "./index.browser.mts"
import { MemoMap } from "../components/misc.mts"

declare global {
  interface HTMLElementEventMap {
    whatever: CustomEvent<{ lol: "test" }>
  }
}

class HTMLBruhElementElement extends HTMLElement {
  constructor() {
    super()
  }
}
customElements.define("bruh-element", HTMLBruhElementElement)

declare global {
  interface HTMLElementTagNameMap {
    "bruh-element": HTMLBruhElementElement
  }
}

interface HTMLBruhElementEventMap extends HTMLElementEventMap {
  bruhmoment: CustomEvent<{ bruh: true }>
}

declare module "html-info" {
  interface HTMLTagToEventMap {
    "bruh-element": HTMLBruhElementEventMap
  }
}
declare module "csstype" {
  interface PropertiesHyphen {
    "--custom"?: "red" | "green" | "blue"
  }
}

<bruh-element onbruhmoment={e => e.detail.bruh} />

const x =
  <>
    <video
      onpointerdown={e => {
        console.log(e.isPrimary)
      }}
    ></video>

    <a onwhatever={({ detail }) => detail.lol === "test"}></a>

    <bruh-element
      bruh={{
        namespace: "http://www.w3.org/1999/xhtml"
      }}
      onbruhmoment={e => console.log("bruh", e.detail.bruh)}
      style={{
        "width": "fit-content",
        "accent-color": r("royalblue"),
        "--custom": "blue"
      }}
    />
  </>

const canMove = "moveBefore" in Element.prototype

afterEach(() => {
  flush()
  document.body.replaceChildren()
  ;(BruhText as any).hydrated = {}
})

fcTest.prop([fc.integer({ min: 0, max: 8 }), fc.boolean()])(
  "a failed mount stops everything made before the failure, including when a child iterable throws",
  (count, iteratorFailure) => {
    const source = r(0)
    const host = document.createElement("div")
    let calls = 0
    const broken = () => {
      for (let i = 0; i < count; i++)
        watch(() => {
          source.value
          calls++
        })
      if (!iteratorFailure)
        throw Error("construction")
      return (function* () {
        yield document.createTextNode("partial")
        throw Error("construction")
      })()
    }

    expect(() => mount(host, broken)).toThrow("construction")
    flush()
    source.value++
    flush()
    expect(calls).toBe(0)
  }
)

fcTest.prop([fc.integer({ min: 0, max: 8 })])(
  "a keyed item whose render throws leaves the list as it was, and stops everything the render made",
  count => {
    const source = r(0)
    const host = document.createElement("div")
    const errors = vi.spyOn(globalThis, "reportError").mockImplementation(() => {})
    let calls = 0
    const broken = () => {
      for (let i = 0; i < count; i++)
        watch(() => {
          source.value
          calls++
        })
      throw Error("construction")
    }

    const items = r([0])
    const stop = mount(host, () => <MemoMap items={items}>{id => id === 0 ? <input /> : broken()}</MemoMap>)
    try {
      flush()
      const retained = host.querySelector("input")
      items.value = [0, 1]
      flush()
      source.value++
      flush()
      expect(calls).toBe(0)
      expect(host.querySelector("input")).toBe(retained)
      expect(errors).toHaveBeenCalledTimes(1)
    }
    finally {
      stop()
      errors.mockRestore()
    }
  }
)

describe("Terminal Child to Node Coercion", () => {
  test("existing Node is returned as-is", () => {
    const div = document.createElement("div")
    const text = document.createTextNode("hello")
    const comment = document.createComment("comment")

    const c1 = <div>{div}</div> as HTMLDivElement
    const c2 = <div>{text}</div> as HTMLDivElement
    const c3 = <div>{comment}</div> as HTMLDivElement
    expect(c1.firstChild).toBe(div)
    expect(c2.firstChild).toBe(text)
    expect(c3.firstChild).toBe(comment)
  })

  test.each([
    ["null", null, Comment],
    ["undefined", undefined, Comment],
    ["true", true, Comment],
    ["false", false, Comment],
    ["hello", "hello", Text],
    ["", "", Text],
    ["42", 42, Text],
    ["0", 0, Text],
    ["NaN", NaN, Text],
    ["Infinity", Infinity, Text]
  ])("%s becomes a %s node", (data, child, type) => {
    const container = <div>{child}</div> as HTMLDivElement
    expect(container.firstChild).toBeInstanceOf(type)
    expect((container.firstChild as Text | Comment).data).toBe(data)
  })
})

describe("Children Flattening & Ordering", () => {
  test("multiple children in order", () => {
    const container = <div>{"a"}{"b"}{"c"}</div> as HTMLDivElement
    expect(container.childNodes.length).toBe(3)
    expect(container.textContent).toBe("abc")
  })

  fcTest.prop([fc.array(fc.array(fc.string({ maxLength: 4 }), { maxLength: 4 }), { maxLength: 4 })])(
    "nested arrays and other iterables flatten on first render and update", groups => {
      const items = r(groups.map(group => new Set([group])))
      const container = document.createElement("div")
      const stop = mount(container, () => items)
      try {
        expect(container.textContent).toBe(groups.flat().join(""))
        items.value = [...groups].reverse().map(group => new Set([group]))
        flush()
        expect(container.textContent).toBe([...groups].reverse().flat().join(""))
      }
      finally { stop() }
    }
  )

  test("mixed children types", () => {
    const span = <span>x</span>
    const container = <div>{span}{"text"}{null}{42}</div> as HTMLDivElement
    expect(container.childNodes.length).toBe(4)
    expect(container.childNodes[0]).toBe(span)
    expect(container.childNodes[1]).toBeInstanceOf(Text)
    expect(container.childNodes[2]).toBeInstanceOf(Comment)
    expect(container.childNodes[3]).toBeInstanceOf(Text)
  })

  test("Set iterable and generators", () => {
    function* gen() {
      yield "a"
      yield ["b", "c"]
    }
    expect((<div>{new Set(["a", "b"])}</div> as HTMLDivElement).textContent).toBe("ab")
    expect((<div>{gen()}</div> as HTMLDivElement).textContent).toBe("abc")
  })

  test("DOM order matches depth-first left-to-right", () => {
    const container = <div>{[["a", "b"], [["c"], "d"], "e"]}</div> as HTMLDivElement
    expect(container.textContent).toBe("abcde")
  })
})

describe("Reactive children", () => {
  fcTest.prop([
    fc.array(
      fc.oneof(
        fc.string(),
        fc.constant(null),
        fc.array(fc.string(), { maxLength: 3 })
      ),
      { minLength: 1, maxLength: 5 }
    )
  ])("changes in the same tick as rendering are not lost", values => {
    const content = r<string | null | string[]>("initial")
    const container = <div>{content}</div> as HTMLDivElement
    for (const value of values)
      content.value = value
    flush()

    const last = values.at(-1)
    expect(container.textContent).toBe(Array.isArray(last) ? last.join("") : last ?? "")
  })

  test("a reactive child renders between markers, and text is updated in place", () => {
    const content = r("a")
    const container = <div>{content}</div> as HTMLDivElement
    document.body.append(container)
    expect(container.innerHTML).toBe("<!--[-->a<!--]-->")
    const text = container.childNodes[1]

    content.value = "b"
    flush()
    expect(container.innerHTML).toBe("<!--[-->b<!--]-->")
    expect(container.childNodes[1]).toBe(text)
  })

  test("swaps across types: string, null, a node, an iterable, and back", () => {
    const span = <span>hello</span>
    const content = r<string | null | Node | string[]>("text")
    const container = <div>{content}</div> as HTMLDivElement
    document.body.append(container)
    expect(container.childNodes[1]).toBeInstanceOf(Text)

    content.value = null
    flush()
    expect(container.innerHTML).toBe("<!--[--><!--null--><!--]-->")

    content.value = span
    flush()
    expect(container.childNodes[1]).toBe(span)

    content.value = ["a", "b", "c"]
    flush()
    expect(container.innerHTML).toBe("<!--[-->abc<!--]-->")

    content.value = "end"
    flush()
    expect(container.innerHTML).toBe("<!--[-->end<!--]-->")

    content.value = []
    flush()
    expect(container.innerHTML).toBe("<!--[--><!--]-->")
  })

  test("stops updating once its markers are removed from their parent, without warning", () => {
    const warnSpy = vi.spyOn(console, "warn")
    const content = r("a")
    const container = <div>{content}</div> as HTMLDivElement
    flush()

    const nodes = [...container.childNodes]
    container.replaceChildren()
    content.value = "b"
    flush()
    container.append(...nodes)
    content.value = "c"
    flush()

    expect(container.textContent).toBe("a")
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test("nested reactives are followed, including when the inner one is switched", () => {
    const a = r("A")
    const b = r("B")
    const outer = r<Read<string>>(a)
    const container = <div>{outer}</div> as HTMLDivElement
    document.body.append(container)
    expect(container.textContent).toBe("A")

    a.value = "A2"
    flush()
    expect(container.textContent).toBe("A2")

    outer.value = b
    flush()
    expect(container.textContent).toBe("B")

    a.value = "A3"
    flush()
    expect(container.textContent).toBe("B")
  })

  test("a function child is a view, rendered again whenever what it reads changes", () => {
    const show = r(true)
    const name = r("x")
    const container = <div>{() => show.value ? <b>{name}</b> : "none"}</div> as HTMLDivElement
    document.body.append(container)
    expect(container.innerHTML).toBe("<!--[--><b><!--[-->x<!--]--></b><!--]-->")
    const b = container.querySelector("b")!

    name.value = "y"
    flush()
    expect(container.querySelector("b")).toBe(b)
    expect(b.textContent).toBe("y")

    show.value = false
    flush()
    expect(container.innerHTML).toBe("<!--[-->none<!--]-->")
  })

  test("a parent and child tracking the same reactive render the latest content", () => {
    const outline = r<string | undefined>("a")
    const Child = ({ node }: { node: Read<string | undefined> }) =>
      r(() => node.value && <b>{node.value}</b>)
    const container =
      <div>
        {r(() => outline.value && <><i>{outline.value}</i><Child node={outline} /></>)}
      </div> as HTMLDivElement
    document.body.append(container)
    flush()

    const warnSpy = vi.spyOn(console, "warn")
    for (const value of ["b", undefined, "c", "d"]) {
      outline.value = value
      flush()
      expect(container.textContent).toBe(value ? value + value : "")
    }
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  test("a reactive iterable keeps its neighbours and updates in place", () => {
    const before = <span>before</span>
    const after = <span>after</span>
    const items = r<string[]>(["a", "b"])
    const container = <div>{before}{items}{after}</div> as HTMLDivElement
    document.body.append(container)
    expect(container.textContent).toBe("beforeabafter")

    items.value = ["x", "y", "z"]
    flush()
    expect(container.firstChild).toBe(before)
    expect(container.lastChild).toBe(after)
    expect(container.textContent).toBe("beforexyzafter")

    items.value = ["1"]
    flush()
    expect(container.textContent).toBe("before1after")
  })

  test("a reactive child whose value is an error throws when rendered, and reports later errors", () => {
    const source = r(1)
    const checked = r(() => {
      if (source.value < 0)
        throw Error("negative")
      return source.value
    })
    const container = <div>{checked}</div> as HTMLDivElement
    expect(container.textContent).toBe("1")

    const reports = vi.spyOn(globalThis, "reportError").mockImplementation(() => {})
    source.value = -1
    flush()
    expect(reports).toHaveBeenCalledOnce()
    expect(container.textContent).toBe("1")
    source.value = 2
    flush()
    expect(container.textContent).toBe("2")

    source.value = -2
    expect(() => <div>{checked}</div>).toThrow("negative")
    flush()
    expect(reports).toHaveBeenCalledTimes(2)
    reports.mockRestore()
  })
})

describe("applyStyles", () => {
  test("sets, removes, and follows reactive style properties, including custom ones", () => {
    const color = r<string | null>("red")
    const custom = r("blue")
    const div = document.createElement("div")
    applyStyles(div, { color, "font-size": "16px", "--custom": custom } as any)
    expect(div.style.color).toBe("red")
    expect(div.style.fontSize).toBe("16px")
    expect(div.style.getPropertyValue("--custom")).toBe("blue")

    color.value = "blue"
    custom.value = "green"
    flush()
    expect(div.style.color).toBe("blue")
    expect(div.style.getPropertyValue("--custom")).toBe("green")

    color.value = null
    flush()
    expect(div.style.color).toBe("")
    applyStyles(div, { "font-size": undefined })
    expect(div.style.fontSize).toBe("")
  })
})

describe("applyClasses", () => {
  test("adds, removes, and follows reactive classes", () => {
    const active = r(true)
    const div = document.createElement("div")
    applyClasses(div, { active, disabled: false, loading: true, gone: null })
    expect([...div.classList]).toEqual(["active", "loading"])

    active.value = false
    flush()
    expect(div.classList.contains("active")).toBe(false)
    active.value = true
    flush()
    expect(div.classList.contains("active")).toBe(true)
  })

  fcTest.prop([fc.record({ active: fc.boolean(), disabled: fc.boolean(), loading: fc.boolean(), hidden: fc.boolean() })])(
    "class object matches classList",
    classes => {
      const div = document.createElement("div")
      applyClasses(div, classes)
      for (const [name, value] of Object.entries(classes))
        expect(div.classList.contains(name)).toBe(value)
    }
  )
})

describe("applyAttributes", () => {
  test("sets strings and numbers, toggles booleans, removes null, and follows reactive values", () => {
    const id = r("first")
    const value = r<string | boolean | null>("text")
    const div = document.createElement("div")
    applyAttributes(div, { id, "data-test": value, tabindex: 5, title: null } as any)
    expect(div.getAttribute("id")).toBe("first")
    expect(div.getAttribute("data-test")).toBe("text")
    expect(div.getAttribute("tabindex")).toBe("5")
    expect(div.hasAttribute("title")).toBe(false)

    id.value = "second"
    value.value = true
    flush()
    expect(div.getAttribute("id")).toBe("second")
    expect(div.getAttribute("data-test")).toBe("")

    value.value = false
    flush()
    expect(div.hasAttribute("data-test")).toBe(false)
    value.value = null
    flush()
    expect(div.hasAttribute("data-test")).toBe(false)
  })

  test("toggleAttribute adds and removes boolean attributes", () => {
    const input = document.createElement("input")
    applyAttributes<"input">(input, { disabled: true })
    expect(input.hasAttribute("disabled")).toBe(true)
    applyAttributes<"input">(input, { disabled: false })
    expect(input.hasAttribute("disabled")).toBe(false)
  })
})

describe("t()", () => {
  test("makes a text node, kept up to date with a reactive value", () => {
    expect(t("hello")).toBeInstanceOf(Text)
    expect(t(42).data).toBe("42")

    const text = r("a")
    const node = t(text)
    expect(node.data).toBe("a")
    text.value = "b"
    flush()
    expect(node.data).toBe("b")
    expect(t(text)).not.toBe(node)
  })
})

describe("JSX Integration", () => {
  test("Fragment with one child is the child, with more an array", () => {
    const a = <a />
    const b = <b />
    expect(<>test</>).toEqual("test")
    expect(<>{ a }</>).toEqual(a)
    expect(<>{ a }{ b }</>).toEqual([a, b])
    expect(<>{ "a" }b{ "c" }</>).toEqual(["a", "b", "c"])
  })

  test("jsx creates HTML elements, infers SVG and MathML namespaces, and takes a namespace for shared names", () => {
    expect(<div />).toBeInstanceOf(HTMLDivElement)
    expect(<input />).toBeInstanceOf(HTMLInputElement)
    const svg =
      <svg viewBox="0 0 10 10">
        <path d="M0 0h10" stroke-width={2} />
      </svg> as SVGSVGElement
    const path = svg.firstChild as SVGPathElement
    expect(svg).toBeInstanceOf(SVGSVGElement)
    expect(path).toBeInstanceOf(SVGPathElement)
    expect(path.getAttribute("stroke-width")).toBe("2")
    expect(<mfrac linethickness="0" />).toBeInstanceOf(MathMLElement)
    expect(<a />).toBeInstanceOf(HTMLAnchorElement)
    expect(<title />).toBeInstanceOf(HTMLTitleElement)
    const link = <a bruh={{ namespace: "http://www.w3.org/2000/svg" }} href="#target" />
    expect(link).toBeInstanceOf(SVGAElement)
    expect(link.getAttribute("href")).toBe("#target")
  })

  test("bruhChildrenToNodes inserts a fragment or a single child outside of JSX", () => {
    const content = r("b")
    const container = <div /> as HTMLDivElement
    container.append(...bruhChildrenToNodes(<>a{content}c</>))
    container.append(...bruhChildrenToNodes(content))
    expect(container.textContent).toBe("abcb")

    content.value = "B"
    flush()
    expect(container.textContent).toBe("aBcB")
  })

  test("jsx applies style and class objects", () => {
    const div = <div style={{ color: "red", "font-size": "16px" }} class={{ active: true, disabled: false }} /> as HTMLDivElement
    expect(div.style.color).toBe("red")
    expect(div.style.fontSize).toBe("16px")
    expect([...div.classList]).toEqual(["active"])
  })

  test("jsx attaches event listeners, whose current target is the element", () => {
    const spy = vi.fn()
    const button = <button onclick={spy} /> as HTMLButtonElement
    button.click()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]![0]).toBeInstanceOf(MouseEvent)

    let value = ""
    const input = <input value="typed" oninput={event => { value = event.currentTarget.value }} /> as HTMLInputElement
    input.dispatchEvent(new Event("input"))
    expect(value).toBe("typed")
  })

  test("jsx ref gets the complete element once, and isn't an attribute", () => {
    const ref = vi.fn((element: HTMLDetailsElement) => {
      expect(element.open).toBe(true)
      expect(element.textContent).toBe("content")
      expect(element.isConnected).toBe(false)
    })
    const details = <details open bruh={{ ref }}>content</details>
    expect(ref).toHaveBeenCalledExactlyOnceWith(details)
    expect(details.hasAttribute("bruh")).toBe(false)

    let link: Element | undefined
    const element = <a bruh={{ namespace: "http://www.w3.org/2000/svg", ref: a => { link = a } }} />
    expect(link).toBe(element)
  })

  test("jsx components are called with props, and the key prop is passed through", () => {
    const Component = (props: { name: string, children?: any }) => (
      <div class={{ [props.name]: true }}>{props.children}</div>
    )
    const result = <Component name="test">content</Component> as HTMLDivElement
    expect(result.classList.contains("test")).toBe(true)
    expect(result.textContent).toBe("content")

    const symbol = Symbol()
    const F = (x: unknown) => x
    expect(<F key={symbol}>{symbol}</F>).toEqual({ key: symbol, children: symbol })
  })

  test("a reactive child's swap keeps its siblings and their state", () => {
    const showA = r(true)
    const container = <div><textarea />{r(() => showA.value ? <span>A</span> : <span>B</span>)}</div> as HTMLDivElement
    document.body.append(container)
    const textarea = container.querySelector("textarea")!
    textarea.value = "user input"

    showA.value = false
    flush()
    expect(textarea.value).toBe("user input")
    expect(container.querySelector("textarea")).toBe(textarea)
    expect(container.textContent).toBe("B")
  })
})

describe("BruhText Custom Element", () => {
  test("replaces itself with a text node, tracked by tag", () => {
    const container = document.createElement("div")
    container.innerHTML = `<bruh-text>hello</bruh-text><bruh-text tag="multi">first</bruh-text><bruh-text tag="multi">second</bruh-text>`
    document.body.append(container)

    expect(container.firstChild).toBeInstanceOf(Text)
    expect(container.textContent).toBe("hellofirstsecond")
    expect(BruhText.hydrated["multi"]!.size).toBe(2)
  })
})

describe("Property-Based Tests", () => {
  const terminalArbitrary = fc.oneof(
    fc.string(),
    fc.integer(),
    fc.double({ noNaN: true }),
    fc.boolean(),
    fc.constant(null),
    fc.constant(undefined)
  )

  fcTest.prop([fc.array(terminalArbitrary, { maxLength: 10 })])("children count matches terminal count", children => {
    const container = jsx("div", { children })
    expect(container.childNodes.length).toBe(children.length)
  })

  fcTest.prop([fc.array(fc.string(), { minLength: 1, maxLength: 10 })])("string children order preserved", strings => {
    const container = jsx("div", { children: strings }) as HTMLDivElement
    expect(container.textContent).toBe(strings.join(""))
  })
})

describe("lifetimes", () => {
  // Counts how many times a derived value is computed, which only happens on writes while something watches it
  const counted = <T,>(f: () => T) => {
    const count = { computes: 0 }
    const derived = r(() => {
      count.computes++
      return f()
    })
    return [derived, count] as const
  }

  test("mount renders in a scope, and disposing it stops everything rendered", () => {
    const source = r("a")
    const [text, count] = counted(() => source.value)
    const container = <div /> as HTMLDivElement
    const dispose = mount(container, () =>
      <p class={{ on: r(() => source.value === "b") }} title={text}>
        {text}
        {r(() => [source.value, "!"])}
      </p>
    )
    const p = container.firstChild as HTMLParagraphElement
    expect(container.innerHTML).toBe(`<p title="a"><!--[-->a<!--]--><!--[-->a!<!--]--></p>`)

    source.value = "b"
    flush()
    expect(container.innerHTML).toBe(`<p title="b" class="on"><!--[-->b<!--]--><!--[-->b!<!--]--></p>`)
    const computes = count.computes

    dispose()
    source.value = "c"
    flush()
    expect(container.firstChild).toBe(p)
    expect(container.innerHTML).toBe(`<p title="b" class="on"><!--[-->b<!--]--><!--[-->b!<!--]--></p>`)
    expect(count.computes).toBe(computes)
  })

  test("what a reactive child rendered stops once it renders something else, whether a derived value or a function", () => {
    for (const asFunction of [false, true]) {
      const show = r(true)
      const source = r("a")
      const [text, count] = counted(() => source.value)
      const container = <div /> as HTMLDivElement
      const view = () => show.value ? <b title={text}>{text}</b> : "nothing"
      mount(container, () => asFunction ? view : r(view))
      const b = container.querySelector("b")!

      show.value = false
      flush()
      expect(container.textContent).toBe("nothing")
      const computes = count.computes

      source.value = "b"
      flush()
      expect(b.outerHTML).toBe(`<b title="a"><!--[-->a<!--]--></b>`)
      expect(count.computes).toBe(computes)
    }
  })

  test("what a list rendered stops when its item leaves, and when the list is removed", () => {
    const items = r(["a"])
    const source = r(0)
    const [text, count] = counted(() => source.value)
    const container = <div /> as HTMLDivElement
    mount(container, () => <p>{() => items.value.map(item => <i>{item}{text}</i>)}</p>)
    const p = container.firstChild as HTMLElement
    const first = p.querySelector("i")!

    items.value = ["b"]
    flush()
    expect(p.textContent).toBe("b0")
    source.value = 1
    flush()
    expect(first.textContent).toBe("a0")
    expect(p.textContent).toBe("b1")

    p.replaceChildren()
    items.value = ["c"]
    flush()
    const computes = count.computes
    source.value = 2
    flush()
    expect(count.computes).toBe(computes)
  })

  test("a parent and child swapping on the same change swap once, either way", () => {
    const outline = r({ title: "x" })
    const Child = ({ node }: { node: typeof outline }) => r(() => <section>{node.value.title}</section>)
    const errors = vi.spyOn(console, "warn")
    const container = <div /> as HTMLDivElement
    mount(container, () => r(() => [<h1>{outline.value.title}</h1>, <Child node={outline} />]))
    for (const title of ["y", "z"]) {
      outline.value = { title }
      flush()
      expect(container.innerHTML).toBe(`<!--[--><h1>${title}</h1><!--[--><section>${title}</section><!--]--><!--]-->`)
    }
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  test("what an effect's run renders stops before its next run, and a popup's content stops with its scope", () => {
    const source = r("a")
    const show = r(true)
    const [text, count] = counted(() => source.value)
    const target = <p /> as HTMLParagraphElement
    const stop = watch(() => {
      target.replaceChildren(...bruhChildrenToNodes(show.value ? <b>{text}</b> : "none"))
    })
    flush()
    const b = target.firstChild as HTMLElement
    expect(b.textContent).toBe("a")

    show.value = false
    flush()
    expect(target.textContent).toBe("none")
    const computes = count.computes
    source.value = "b"
    flush()
    expect(b.textContent).toBe("a")
    expect(count.computes).toBe(computes)
    stop()

    const scope = new Scope(null)
    const card = runIn(scope, () => <span title={text}>{text}</span>) as HTMLSpanElement
    source.value = "c"
    flush()
    expect(card.outerHTML).toBe(`<span title="c"><!--[-->c<!--]--></span>`)
    scope.dispose()
    source.value = "d"
    flush()
    expect(card.title).toBe("c")
  })

  test("a binding made outside of any scope keeps updating its node while detached but referenced", () => {
    const source = r("a")
    const span = <span title={source}>{source}{r(() => [source.value])}</span> as HTMLSpanElement
    document.body.append(span)
    span.remove()

    source.value = "b"
    flush()
    expect(span.outerHTML).toBe(`<span title="b"><!--[-->b<!--]--><!--[-->b<!--]--></span>`)
  })

  test("a keyed item is rendered in a scope of its own, under the list's", () => {
    const keys = r(["a"])
    let itemScope: Scope | undefined
    const scope = new Scope(null)
    runIn(scope, () => <ul><MemoMap items={keys}>{key => { itemScope = getScope(); return <li>{key}</li> }}</MemoMap></ul>)
    expect(itemScope).toBeInstanceOf(Scope)
    expect(itemScope!.isDisposed).toBe(false)
    keys.value = []
    flush()
    expect(itemScope!.isDisposed).toBe(true)
    scope.dispose()
  })

  test.skipIf(!("gc" in globalThis))("a binding made outside of any scope stops once its node is garbage", async () => {
    const rarely = r("a")
    const [text, count] = counted(() => rarely.value)
    let ref: WeakRef<Node>
    ;(() => {
      const node = <p title={text}>{text}{r(() => [text.value])}</p>
      ref = new WeakRef(node)
    })()

    // Finalization callbacks run some time after the node is collected
    for (let i = 0; i < 20 && (ref!.deref() || count.computes === 1); i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      ;(globalThis as any).gc()
      const computes = count.computes
      rarely.value += "a"
      flush()
      if (count.computes === computes)
        break
    }

    expect(ref!.deref()).toBeUndefined()
    const computes = count.computes
    rarely.value = "b"
    flush()
    expect(count.computes).toBe(computes)
  })
})

describe("keyed reconciliation", () => {
  // Counts nodes added and removed among the children of a parent, including moves (one of each)
  const countChildChanges = (parent: Node) => {
    const observer = new MutationObserver(() => {})
    observer.observe(parent, { childList: true })
    return () => {
      const records = observer.takeRecords()
      return {
        added:   records.reduce((sum, record) => sum + record.addedNodes.length, 0),
        removed: records.reduce((sum, record) => sum + record.removedNodes.length, 0)
      }
    }
  }

  const keysArbitrary = fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { maxLength: 20 })

  fcTest.prop([keysArbitrary, fc.array(keysArbitrary, { minLength: 1, maxLength: 5 })])(
    "keeps each key's node in order, placing each at most once",
    (initial, updates) => {
      const keys = r(initial)
      let renders = 0
      const render = (key: number) => {
        renders++
        return <li>{key}</li>
      }
      const list = <ul><MemoMap items={keys}>{render}</MemoMap></ul> as HTMLUListElement
      document.body.append(list)
      const nodes = new Map([...list.children].map(li => [Number(li.textContent), li]))
      let previous = initial

      for (const update of updates) {
        const changes = countChildChanges(list)
        keys.value = update
        flush()

        expect([...list.children].map(li => Number(li.textContent))).toEqual(update)
        for (const li of list.children) {
          const key = Number(li.textContent)
          if (nodes.has(key))
            expect(li).toBe(nodes.get(key))
          nodes.set(key, li)
        }
        for (const key of nodes.keys())
          if (!update.includes(key))
            nodes.delete(key)

        const mutations = changes()
        // Each item has two markers and its element. No diff is needed to bound work.
        expect(mutations.added).toBeLessThanOrEqual(3 * update.length)
        expect(mutations.removed).toBeLessThanOrEqual(3 * previous.length)
        keys.value = [...update]
        flush()
        expect(changes()).toEqual({ added: 0, removed: 0 })
        previous = update
      }
      // Each key is rendered once each time it's added
      const lists = [[], initial, ...updates]
      expect(renders).toBe(lists.slice(1).reduce((sum, list, i) => sum + list.filter(key => !lists[i]!.includes(key)).length, 0))
      list.remove()
    }
  )

  test("a focused input and an open <details> in an item that stays are kept", () => {
    const keys = r(["a", "b", "c"])
    const list =
      <ul>
        <MemoMap items={keys}>
          {key => <li><input value={key} /><details><summary>{key}</summary></details></li>}
        </MemoMap>
      </ul> as HTMLUListElement
    document.body.append(list)
    const input = list.querySelectorAll("input")[1]!
    const details = list.querySelectorAll("details")[1]!
    input.focus()
    details.open = true

    for (const next of [["a", "b", "c", "d"], ["b", "c", "d"], ["e", "b", "d"]]) {
      keys.value = next
      flush()
      expect(document.activeElement).toBe(input)
      expect(details.open).toBe(true)
      expect(details.isConnected).toBe(true)
    }

    // Moved, focus is kept where moveBefore() is supported
    keys.value = ["d", "e", "b"]
    flush()
    expect([...list.querySelectorAll("input")].map(input => input.value)).toEqual(["d", "e", "b"])
    expect(details.open).toBe(true)
    if (canMove)
      expect(document.activeElement).toBe(input)
    list.remove()
  })

  test("where moving loses focus, the focused item stays put and the others move around it", () => {
    const keys = r(["a", "b", "c", "d"])
    const list = <ul><MemoMap items={keys}>{key => <li><input value={key} /></li>}</MemoMap></ul> as HTMLUListElement
    document.body.append(list)
    const input = list.querySelector("input")!
    input.focus()
    expect(document.activeElement).toBe(input)
    const changes = countChildChanges(list)

    // The fewest moves would move "a" alone, but it's the focused one
    keys.value = ["b", "c", "d", "a"]
    flush()
    expect([...list.querySelectorAll("input")].map(input => input.value)).toEqual(["b", "c", "d", "a"])
    expect(document.activeElement).toBe(input)
    expect(changes().removed).toBeLessThanOrEqual(9)
    list.remove()
  })

  test("custom elements that stay aren't disconnected, and ones that move are moved where possible", () => {
    const counts = { connected: 0, disconnected: 0, moved: 0 }
    class CountingElement extends HTMLElement {
      connectedCallback() { counts.connected++ }
      disconnectedCallback() { counts.disconnected++ }
      connectedMoveCallback() { counts.moved++ }
    }
    customElements.define("counting-element", CountingElement)
    const keys = r([1, 2, 3, 4, 5])
    const list = <div><MemoMap items={keys}>{() => document.createElement("counting-element")}</MemoMap></div> as HTMLDivElement
    document.body.append(list)

    const reset = () => Object.assign(counts, { connected: 0, disconnected: 0, moved: 0 })
    reset()
    keys.value = [1, 2, 3, 4, 5, 6]
    flush()
    expect(counts).toEqual({ connected: 1, disconnected: 0, moved: 0 })

    reset()
    // Placement keeps the nodes and uses state-preserving moves where available.
    keys.value = [6, 2, 3, 4, 5, 1]
    flush()
    if (canMove) {
      expect(counts.connected).toBe(0)
      expect(counts.disconnected).toBe(0)
      expect(counts.moved).toBeLessThanOrEqual(6)
    }
    else {
      expect(counts.connected).toBe(counts.disconnected)
      expect(counts.connected).toBeLessThanOrEqual(6)
    }
    list.remove()
  })

  test("what an item renders updates while its key stays, and stops once it leaves", () => {
    const keys = r(["a", "b"])
    const suffix = r("!")
    const container = <div /> as HTMLDivElement
    mount(container, () => <ul><MemoMap items={keys}>{key => <li>{key}{suffix}</li>}</MemoMap></ul>)
    const [a, b] = container.querySelectorAll("li")

    keys.value = ["b"]
    flush()
    suffix.value = "?"
    flush()
    expect(b!.textContent).toBe("b?")
    expect(a!.textContent).toBe("a!")
    expect(a!.isConnected).toBe(false)

    // Back again, it's rendered anew
    keys.value = ["a", "b"]
    flush()
    expect(container.querySelector("li")).not.toBe(a)
    expect(container.textContent).toBe("a?b?")
  })

  test("items with reactive children of their own move together", () => {
    const keys = r([1, 2, 3])
    const flags = new Map([1, 2, 3].map(key => [key, r(false)]))
    const list =
      <p>
        <MemoMap items={keys}>
          {key => [
            r(() => flags.get(key)!.value ? <b>{key}</b> : `${key}`),
            r(() => flags.get(key)!.value ? [<i>{key}</i>, "."] : [])
          ]}
        </MemoMap>
      </p> as HTMLParagraphElement

    const expected = (keys: number[]) => keys.map(key => flags.get(key)!.peek() ? `<b>${key}</b><i>${key}</i>.` : `${key}`).join("")
    for (const [key, next] of [[1, [3, 1, 2]], [3, [2, 3, 1]], [2, [1, 2, 3]], [1, [3, 2, 1]]] as const) {
      flags.get(key)!.value = !flags.get(key)!.peek()
      flush()
      keys.value = [...next]
      flush()
      expect(list.innerHTML.replace(/<!--.*?-->/g, "")).toBe(expected([...next]))
    }
  })

  test("an item that renders a fragment keeps all of its nodes, in order", () => {
    const keys = r(["a", "b"])
    const list =
      <dl>
        <MemoMap items={keys}>
          {key => <><dt>{key}</dt><dd>{key.toUpperCase()}</dd></>}
        </MemoMap>
      </dl> as HTMLDListElement
    const [termA, termB] = list.querySelectorAll("dt")
    const [detailsA, detailsB] = list.querySelectorAll("dd")

    keys.value = ["b", "c", "a"]
    flush()
    expect(list.innerHTML.replace(/<!--.*?-->/g, "")).toBe(`<dt>b</dt><dd>B</dd><dt>c</dt><dd>C</dd><dt>a</dt><dd>A</dd>`)
    const terms = list.querySelectorAll("dt")
    const details = list.querySelectorAll("dd")
    expect([terms[0], terms[2], details[0], details[2]]).toEqual([termB, termA, detailsB, detailsA])
  })

  test("nodes in a plain array are their own keys, so the same ones are moved", () => {
    const nodes = [<i>a</i>, <i>b</i>, <i>c</i>]
    const order = r([0, 1, 2])
    const container = <div>{r(() => order.value.map(i => nodes[i]))}</div> as HTMLDivElement
    const changes = countChildChanges(container)

    order.value = [2, 0, 1]
    flush()
    expect([...container.children]).toEqual([nodes[2], nodes[0], nodes[1]])
    expect(changes()).toEqual({ added: 2, removed: 2 })
  })

  test("the same reactive value twice in a plain list is rendered twice, and follows its changes in both places", () => {
    const count = r(1)
    const isShown = r(true)
    const container = <p>{() => isShown.value ? [count, " of ", count] : "none"}</p> as HTMLParagraphElement
    expect(container.textContent).toBe("1 of 1")
    count.value = 2
    flush()
    expect(container.textContent).toBe("2 of 2")
    isShown.value = false
    flush()
    expect(container.textContent).toBe("none")
  })

  test("duplicate keys are reported, leaving the list as it was", () => {
    const reports = vi.spyOn(globalThis, "reportError").mockImplementation(() => {})
    const keys = r([1, 2])
    const list = <ul><MemoMap items={keys}>{key => <li>{key}</li>}</MemoMap></ul> as HTMLUListElement

    keys.value = [1, 1]
    flush()
    expect(reports).toHaveBeenCalledOnce()
    expect(list.textContent).toBe("12")
    reports.mockRestore()
  })

  test("an item whose render throws leaves the list as it was, and stops what was rendered before it", () => {
    const reports = vi.spyOn(globalThis, "reportError").mockImplementation(() => {})
    const keys = r([1])
    const source = r(0)
    let computes = 0
    const container = <div /> as HTMLDivElement
    mount(container, () =>
      <ul>
        <MemoMap items={keys}>
          {key => {
            if (key === 3) throw new Error("three")
            const counted = r(() => {
              computes++
              return source.value
            })
            return <li>{key}{counted}</li>
          }}
        </MemoMap>
      </ul>
    )
    expect(container.textContent).toBe("10")

    keys.value = [1, 2, 3]
    flush()
    expect(reports).toHaveBeenCalledOnce()
    expect(container.textContent).toBe("10")

    // Only the item that stayed follows the source: the one rendered before the error was dropped with what it made
    const before = computes
    source.value = 1
    flush()
    expect(container.textContent).toBe("11")
    expect(computes).toBe(before + 1)

    keys.value = [1, 2]
    flush()
    expect(container.textContent).toBe("1121")
    reports.mockRestore()
  })

  test("an item that renders nothing takes no place, and the others keep theirs", () => {
    const keys = r([1, 2, 3])
    const list = <p><MemoMap items={keys}>{key => key === 2 ? [] : <i>{key}</i>}</MemoMap></p> as HTMLParagraphElement
    const [one, three] = list.querySelectorAll("i")
    keys.value = [2, 3, 1]
    flush()
    expect(list.innerHTML.replace(/<!--.*?-->/g, "")).toBe(`<i>3</i><i>1</i>`)
    expect([...list.querySelectorAll("i")]).toEqual([three, one])
  })

  test("MemoMap over plain items is just a map", () => {
    const list = <ul><MemoMap items={["a", "b"]}>{item => <li>{item}</li>}</MemoMap></ul> as HTMLUListElement
    expect(list.innerHTML).toBe("<li>a</li><li>b</li>")
  })
})
