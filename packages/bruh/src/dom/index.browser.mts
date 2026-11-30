import { isReactive, untrack, getScope, runIn, Scope, type Read, type MaybeReactive, type Stop } from "../reactive/index.mts"
import { effectNow, effectOnChange } from "../reactive/index.mts"
import type * as Shared from "./types.mts"
import type { LikelyAsString, LikelyAsAbsent } from "./types.mts"
import { HTMLNamespace, namespaceForTag } from "html-info"
import type {
  ElementType,

  HTMLTag,
  SVGTag,
  MathMLTag,

  Namespace,
  SVGNamespace,
  MathMLNamespace
} from "html-info"

//#region Types

export type TerminalBruhChild =
  | Node
  | LikelyAsString
  | LikelyAsAbsent

export type TerminalBruhChildOutputNode<Child extends TerminalBruhChild>
  = Child extends Node
    ? Child
  : Child extends LikelyAsString
    ? Text
  : Child extends LikelyAsAbsent
    ? Comment
  : Node

/**
 * A child: a node, text, nothing (a comment), an iterable of children, a keyed list, or either of the two that update in
 * place: a reactive value, or a function of what it reads (whose rendering is owned, and disposed with the next one)
 */
export type BruhChild =
  | TerminalBruhChild
  | Iterable<BruhChild>
  | Read<BruhChild>
  | (() => BruhChild)

// Props where a value can be reactive, shared with the server (where it can be a promise instead)
export type StylesToApply  = Shared.StylesToApply<"browser">
export type ClassesToApply = Shared.ClassesToApply<"browser">
export type BruhOptions<
  Target extends Element = Element,
  NS     extends string  = Namespace
> = Shared.BruhOptions<Target, NS>

export type AttributesToApply<
  Name extends string,
  NS   extends Namespace = HTMLNamespace
> = Shared.AttributesToApply<"browser", Name, NS>

export type BruhProps<
  Name   extends string,
  NS     extends string  = HTMLNamespace,
  Target extends Element = ElementType<Name, NS>
> = Shared.BruhProps<"browser", BruhChild, Name, NS, Target>

export type   HTMLTagToBruhProps = { [Name in   HTMLTag]: BruhProps<Name,   HTMLNamespace> }
export type    SVGTagToBruhProps = { [Name in    SVGTag]: BruhProps<Name,    SVGNamespace> }
export type MathMLTagToBruhProps = { [Name in MathMLTag]: BruhProps<Name, MathMLNamespace> }

export type TagToBruhProps = Shared.TagToBruhProps<"browser", BruhChild>

export namespace JSX {
  /** @see https://www.typescriptlang.org/docs/handbook/jsx.html#children-type-checking */
  export interface ElementChildrenAttribute { children: {} }

  /** @see https://www.typescriptlang.org/docs/handbook/jsx.html#attribute-type-checking */
  export interface IntrinsicElements extends TagToBruhProps {}

  export type Element = any

  export type ElementType = HTMLTag | SVGTag | MathMLTag | ((props: any) => Element)
}

//#endregion

//#region Lifetimes

// A binding made outside of any scope stops once its node is garbage
const unownedBindings = new FinalizationRegistry<Stop>(stop => {
  stop()
})

/**
 * Holds a node for a binding: strongly in a scope, where the scope's disposal stops the binding, and weakly outside of
 * one, where the binding stops once the node is garbage (so a detached node that's still referenced keeps updating).
 * No closure made alongside may refer to the node, as closures share what they capture, or it's never garbage
 * @returns the node, while it's held
 */
const hold = <N extends object>(node: N, stop: () => void): () => N | undefined => {
  let strong: N | undefined
  let weak: WeakRef<N> | undefined
  if (getScope())
    strong = node
  else {
    weak = new WeakRef(node)
    unownedBindings.register(node, stop)
  }
  return () => strong ?? weak!.deref()
}

/**
 * Applies `update(node, value)` now, and whenever the reactive value changes until it's stopped (with its scope, or once
 * the node is garbage outside of one)
 */
const bind = <N extends object, T>(node: N, reactive: Read<T>, update: (node: N, value: T) => void) => {
  update(node, reactive.peek())
  let stop: Stop
  const held = hold(node, () => stop())
  stop = effectOnChange([reactive], () => {
    const node = held()
    if (node)
      update(node, reactive.value)
    else
      stop()
  })
  getScope()?.own(stop)
}

//#endregion

//#region Children to nodes

// Coerces input into a DOM node, if it isn't already one
const terminalBruhChildToNode: {
  <Child extends TerminalBruhChild>(child: Child): TerminalBruhChildOutputNode<Child>
} = (child: TerminalBruhChild): any => {
  // Existing DOM nodes are untouched
  if (child instanceof Node)
    return child
  // Nullish and booleans are ignored
  else if (child == null || typeof child === "boolean")
    return document.createComment(child + "")
  // Anything else is treated as text
  else
    return document.createTextNode(child + "")
}

const isBruhIterable = (x: unknown): x is Iterable<BruhChild> =>
  x != null &&
  typeof x === "object" &&
  !(x instanceof Node) &&
  Symbol.iterator in x

// The items of an iterable child, as one flat list
function * flatten(children: Iterable<BruhChild>): IterableIterator<BruhChild> {
  for (const child of children)
    if (isBruhIterable(child))
      yield* flatten(child)
    else
      yield child
}

// Not in every version of TypeScript's DOM types yet
type MovingParentNode = ParentNode & { moveBefore(node: Node, child: Node | null): void }

// Moving keeps a node's state, like focus, and a custom element isn't disconnected and connected again, where `moveBefore()` is supported
const canMove = "moveBefore" in Element.prototype

// A rendered child can grow or shrink between these nodes without changing its identity.
type RenderedChild = {
  first: ChildNode
  last: ChildNode
  dispose?: Stop
}

function * nodesBetween({ first, last }: RenderedChild): IterableIterator<ChildNode> {
  for (let node = first;;) {
    const next = node.nextSibling
    yield node
    if (node === last) return
    node = next!
  }
}

// Place a live span without detaching it first. Adjacent spans are skipped by the caller.
const placeBefore = (child: RenderedChild, parent: ParentNode, before: ChildNode) => {
  for (const node of nodesBetween(child)) {
    if (canMove && node.parentNode === parent) {
      try {
        (parent as MovingParentNode).moveBefore(node, before)
        continue
      }
      catch {} // A move between documents can still require insertion.
    }
    parent.insertBefore(node, before)
  }
}

// A live fragment retains children between updates. Moving a child
// preserves both its nodes and the resources made while rendering it.
class LiveFragment {
  readonly end: Comment
  readonly owner: Scope | undefined
  rendering?: Scope
  children = new Map<unknown, RenderedChild>()

  constructor(end: Comment, owner: Scope | undefined) {
    this.end = end
    this.owner = owner
  }

  // Commit a successful rendering before releasing the previous run's resources.
  update(get: () => unknown, parent: ParentNode) {
    const next = this.owner && new Scope(this.owner)
    try {
      runIn(next, () => {
        let value = get()
        while (isReactive(value))
          value = value.value
        this.replaceChildren(value, parent)
      })
    }
    catch (error) {
      next?.dispose()
      throw error
    }
    this.rendering?.dispose()
    this.rendering = next
  }

  replaceChildren(value: unknown, parent: ParentNode) {
    const { end } = this
    if (this.children.size === 1 && isText(value)) {
      const [key, child] = this.children.entries().next().value!
      if (isText(key)) {
        child.first.textContent = value + ""
        this.children.delete(key)
        this.children.set(value, child)
        return
      }
    }
    const items = isBruhIterable(value) ? flatten(value) : [value as BruhChild]
    const next = new Map<unknown, RenderedChild>()
    try {
      for (const item of items) {
        let key: unknown = item
        // Repeated values render independently; a DOM node can only be in one place.
        if (next.has(key)) {
          if (item instanceof Node)
            throw new Error("The same node twice", { cause: item })
          key = {}
        }
        next.set(key, this.children.get(key) ?? this.render(item))
      }
    }
    catch (error) {
      for (const [key, child] of next)
        if (!this.children.has(key)) child.dispose?.()
      throw error
    }
    for (const [key, child] of this.children)
      if (!next.has(key)) {
        for (const node of nodesBetween(child)) node.remove()
        child.dispose?.()
      }

    // Where insertion loses focus, leave its child in place and move the others around it.
    const children = [...next.values()]
    const focused = !canMove && document.activeElement
    const pinned = focused && children.find(child => [...nodesBetween(child)].some(node => node.contains(focused)))
    let before: ChildNode = end
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!
      if (child !== pinned && child.last.nextSibling !== before)
        placeBefore(child, parent, before)
      before = child.first
    }
    this.children = next
  }

  // Terminal children need no scope; functions and reactive children can make resources.
  render(item: BruhChild) {
    const renders = typeof item === "function" || isReactive(item)
    const scope = this.owner && renders ? new Scope(this.owner) : undefined
    let nodes: ChildNode[]
    try {
      nodes = runIn(scope, () => untrack(() => [...bruhChildrenToNodes(item)])) as ChildNode[]
    }
    catch (error) {
      scope?.dispose()
      throw error
    }
    return { first: nodes[0]!, last: nodes.at(-1)!, dispose: scope && (() => scope.dispose()) }
  }

  dispose() {
    this.rendering?.dispose()
    for (const child of this.children.values())
      child.dispose?.()
  }
}

// The markers keep their fragment alive. An unowned effect holds its marker weakly,
// so a detached tree can be collected without its subscriptions keeping it alive.
const fragments = new WeakMap<Comment, LiveFragment>()

const isText = (value: unknown) =>
  typeof value === "string" || typeof value === "number" || typeof value === "bigint"

// Subscribe through the start marker, held weakly outside a scope. The markers retain
// the fragment's state; the subscription must not capture that state or keep its DOM alive.
const renderReactive = (get: () => unknown): ChildNode[] => {
  const owner = getScope()
  const start = document.createComment("[")
  // Rendered into a fragment at first, from which the caller takes the nodes
  const fragment = document.createDocumentFragment()
  fragment.append(start, document.createComment("]"))
  fragments.set(start, new LiveFragment(start.nextSibling as Comment, owner))

  // Unset if the first rendering throws, which stops the effect already, while the markers may be collected later
  let stop: Stop | undefined
  const held = hold(start, () => stop?.())
  stop = effectNow(() => {
    const start = held()
    const fragment = start && fragments.get(start)!
    const parent = start?.parentNode
    if (!fragment || !parent || fragment.end.parentNode !== parent) {
      stop!()
      fragment?.dispose()
      return
    }
    fragment.update(get, parent)
  })
  // The renderings and items belong to the owner, so they go with it
  owner?.own(stop)

  return [...fragment.childNodes] as ChildNode[]
}

/**
 * Makes bruh children into DOM nodes, like a fragment (an array), a reactive value, or a single child outside of JSX.
 * Reactive ones and functions are rendered between markers, and updated in place whenever what they read changes
 */
export function * bruhChildrenToNodes(children: BruhChild): IterableIterator<Node> {
  if (isBruhIterable(children)) {
    for (const child of flatten(children))
      yield* bruhChildrenToNodes(child)
    return
  }

  if (isReactive(children))
    yield* renderReactive(() => children.value)
  else if (typeof children === "function")
    yield* renderReactive(children)
  else
    yield terminalBruhChildToNode(children)
}

/**
 * Renders into the container (replacing its children) in a scope of its own, inside the current one if any
 * @returns a function that stops everything rendered from updating, leaving it as it is
 */
export const mount = (container: ParentNode, render: () => BruhChild) => {
  const scope = new Scope()
  try {
    runIn(scope, () => {
      container.replaceChildren(...bruhChildrenToNodes(render()))
    })
  }
  catch (error) {
    scope.dispose()
    throw error
  }

  return () => {
    scope.dispose()
  }
}

//#endregion

//#region Reactive-aware element helper functions e.g. applyAttributes()

type ElementWithStyle = HTMLElement | SVGElement | MathMLElement

// https://w3c.github.io/csswg-drafts/cssom/#the-elementcssinlinestyle-mixin
const isElementWithStyle = <T extends Element>(element: T): element is (T & ElementWithStyle) =>
  // @ts-ignore
  element.style instanceof CSSStyleDeclaration

// Applies a potentially reactive value now, and whenever it changes
const applyReactive = <E extends Element, T>(
  element: E,
  maybeReactive: MaybeReactive<T>,
  apply: (element: E, value: T) => void
) => {
  if (isReactive(maybeReactive))
    bind(element, maybeReactive as Read<T>, apply)
  else
    apply(element, maybeReactive)
}

/**
 * Style attribute rules from an object with
 * potentially reactive and/or set as absent values
 */
export const applyStyles = <E extends ElementWithStyle>(
  element: E,
  styles:  StylesToApply
) => {
  // As plain values, since indexing by any property is a union of every property's type, which is slow to check
  const values: { [property: string]: MaybeReactive<unknown> } = styles
  for (const property in values)
    applyReactive(element, values[property], (element, value) => {
      if (value != null && typeof value !== "boolean")
        element.style.setProperty   (property, value + "")
      else
        element.style.removeProperty(property)
    })
}

/**
 * Class list from an object mapping from
 * class names to potentially reactive booleans
 */
export const applyClasses = (
  element: Element,
  classes: ClassesToApply
) => {
  for (const name in classes)
    applyReactive(element, classes[name], (element, value) => {
      // without coercing to a boolean, `undefined` would toggle instead of forcing removal
      element.classList.toggle(name, value === true)
    })
}

/**
 * Attributes from an object with
 * potentially reactive and/or set as absent values
 */
export const applyAttributes = <
  Name extends string,
  NS   extends Namespace = HTMLNamespace
>(
  element:    ElementType<Name, NS>,
  attributes: AttributesToApply<Name, NS>
) => {
  for (const name in attributes)
    applyReactive<Element, unknown>(element, attributes[name], (element, value) => {
      // `true` is an empty value, and `false` is absent like `null` and `undefined`
      if (value === true)
        element.setAttribute   (name, "")
      else if (value == null || value === false)
        element.removeAttribute(name)
      else
        element.setAttribute   (name, value + "")
    })
}

//#endregion

//#region t()

/**
 * A text node, kept up to date with a reactive value
 */
export const t = (textContent: MaybeReactive<LikelyAsString>) => {
  const node = document.createTextNode("")
  if (isReactive(textContent))
    bind(node, textContent, (node, value) => {
      node.data = value + ""
    })
  else
    node.data = textContent + ""

  return node
}

//#endregion

//#region JSX integration

declare global {
  interface String {
    startsWith<Prefix extends string>(
      prefix: Prefix,
      position?: 0
    ): this is `${Prefix}${string}`
  }
}

export const jsx: {
  /**
   * Create an HTML element
   */
  <
    Name extends HTMLTag
  >(
    name: Name,
    props: HTMLTagToBruhProps[Name],
    key?: string
  ):
    HTMLElementTagNameMap[Name]

  /**
   * Create an SVG element
   */
  <
    Name extends SVGTag
  >(
    name: Name,
    props: SVGTagToBruhProps[Name],
    key?: string
  ):
    SVGElementTagNameMap[Name]

  /**
   * Create a MathML element
   */
  <
    Name extends MathMLTag
  >(
    name: Name,
    props: MathMLTagToBruhProps[Name],
    key?: string
  ):
    MathMLElementTagNameMap[Name]

  /**
   * Create an element
   */
  <
    Name extends string,
    NS   extends Namespace = HTMLNamespace
  >(
    name: Name,
    props: BruhProps<Name, NS>,
    key?: string
  ):
    ElementType<Name, NS>

  /**
   * Call a function as a JSX component
   */
  <
    Props extends Record<any, unknown>,
    Result
  >(
    component: (props: Props) => Result,
    props: Props,
    key?: string
  ): Result
} =
<
  Name extends string,
  NS   extends Namespace = HTMLNamespace
>
(
  nameOrComponent: Name | Function,
  props_: Record<any, unknown>,
  key?: string
) => {
  if (key !== undefined)
    props_.key = key

  // It must be a component, as bruh components are just functions
  // Due to JSX, this would mean a function with only one parameter - props
  // This object includes all of the normal props and a "children" key
  if (typeof nameOrComponent !== "string") {
    const component = nameOrComponent
    const props = props_ as Record<any, unknown>

    return component(props)
  }

  const name = nameOrComponent
  const props = props_ as BruhProps<Name, NS>

  // Extract explicit options from the bruh prop
  let options: BruhOptions<ElementType<Name, NS>, NS> = {}
  if (typeof props.bruh === "object" && !isReactive(props.bruh)) {
    options = props.bruh
    delete props.bruh
  }
  // Names shared with another vocabulary (like SVG's `a`) can be given their namespace explicitly
  const namespace = options.namespace ?? namespaceForTag(name)

  const element =
    namespace === HTMLNamespace
      ? document.createElement  (           name) as ElementType<Name, NS>
      : document.createElementNS(namespace, name) as ElementType<Name, NS>

  if ("children" in props) {
    element.append(...bruhChildrenToNodes(props.children as BruhChild))

    delete props.children
  }

  // Apply overloaded props, if possible

  // Inline style object
  if (
    "style" in props &&
    props.style != null &&
    typeof props.style === "object" &&
    !isReactive(props.style) &&
    isElementWithStyle(element)
  ) {
    applyStyles(element, props.style)
    delete props.style
  }

  // Classes object
  if (
    "class" in props &&
    props.class != null &&
    typeof props.class === "object" &&
    !isReactive(props.class)
  ) {
    applyClasses(element, props.class)
    delete props.class
  }

  for (const name_ in props) {
    const name = name_ as string & (keyof typeof props)
    // Event listener functions
    if (typeof props[name] === "function" && name.startsWith("on")) {
      element.addEventListener(name.slice(2), props[name] as any)
      delete props[name]
    }
  }

  // The rest of the props are attributes
  applyAttributes(element, props as AttributesToApply<Name, NS>)

  // The element is complete, though not yet in the document
  options.ref?.(element)

  return element
}

/**
 * Fragments are just their children, usually an array, so they can be reused and swapped like any other children.
 * Outside of JSX, `bruhChildrenToNodes(fragment)` makes them into nodes
 */
export const Fragment =
  <Children extends BruhChild>
  (props: { children: Children }) => props.children

//#endregion

export class BruhText extends HTMLElement {
  static hydrated: { readonly [tag: string]: ReadonlySet<Text> } = {}

  constructor() {
    super()

    const textNode = document.createTextNode(this.textContent!)

    const tag = this.getAttribute("tag")
    if (tag) {
      const set = (BruhText.hydrated as { [tag: string]: Set<Text> })[tag] ??= new Set()
      set.add(textNode)
    }

    this.replaceWith(textNode)
  }
}

customElements.define("bruh-text", BruhText)

declare global {
  interface HTMLElementTagNameMap {
    "bruh-text": BruhText
  }
}
declare module "html-info" {
  interface HTMLTagToAttributes {
    "bruh-text": {
      "tag"?: string
    }
  }
}
