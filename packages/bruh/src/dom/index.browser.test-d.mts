import { describe, test, expectTypeOf, assertType } from "vitest"
import type {
  BruhChild,
  TerminalBruhChild,
  BruhProps,
  StylesToApply,
  ClassesToApply,
  AttributesToApply,
  JSX
} from "./index.browser.mts"
import type { InputType } from "html-info"
import { r } from "../reactive/index.mts"

describe("Browser DOM Types", () => {
  test("BruhProps accepts valid HTML attributes", () => {
    assertType<BruhProps<"div">>({ id: "test" })
    assertType<BruhProps<"div">>({ class: "foo" })
    assertType<BruhProps<"input">>({ type: "text", value: "hello" })
    assertType<BruhProps<"a">>({ href: "https://example.com", target: "_blank" })
  })

  test("BruhProps accepts event listeners", () => {
    assertType<BruhProps<"button">>({ onclick: (e) => {} })
    assertType<BruhProps<"input">>({ oninput: (e) => {} })
    assertType<BruhProps<"div">>({ onmouseover: (e) => {} })
  })

  test("BruhProps accepts style object", () => {
    assertType<BruhProps<"div">>({ style: { color: "red" } })
    assertType<BruhProps<"div">>({ style: { "font-size": "16px" } })
    // Custom properties too, with no augmenting of csstype
    assertType<BruhProps<"div">>({ style: { "--opacity": 0.5, "--accent": "red" } })
    // @ts-expect-error a property CSS doesn't have isn't one
    assertType<BruhProps<"div">>({ style: { "not-a-property": "red" } })
  })

  test("BruhProps accepts class object", () => {
    assertType<BruhProps<"div">>({ class: { active: true, disabled: false } })
  })

  test("BruhProps accepts children", () => {
    assertType<BruhProps<"div">>({ children: "text" })
    assertType<BruhProps<"div">>({ children: ["a", "b", "c"] })
  })

  test("BruhProps accepts SVG attributes", () => {
    assertType<BruhProps<"path", "http://www.w3.org/2000/svg">>({
      d: "M0 0h10",
      "stroke-width": 2,
      onclick: event => event.currentTarget
    })
  })

  test("Intrinsic elements infer their namespace", () => {
    assertType<JSX.IntrinsicElements["path"]>({ d: "M0 0h10" })
    assertType<JSX.IntrinsicElements["mfrac"]>({ linethickness: "0" })
    assertType<JSX.IntrinsicElements["div"]>({ id: "test" })
    // @ts-expect-error A div has no path data
    assertType<JSX.IntrinsicElements["div"]>({ d: "M0 0h10" })
  })

  test("Names shared with HTML take another namespace explicitly", () => {
    assertType<JSX.IntrinsicElements["a"]>({ href: "#target" })
    assertType<JSX.IntrinsicElements["a"]>({
      bruh: { namespace: "http://www.w3.org/2000/svg" },
      href: "#target"
    })
    // @ts-expect-error An HTML-only name has no other namespace
    assertType<JSX.IntrinsicElements["div"]>({ bruh: { namespace: "http://www.w3.org/2000/svg" } })
  })

  test("BruhChild accepts valid terminal types", () => {
    assertType<BruhChild>("string")
    assertType<BruhChild>(42)
    assertType<BruhChild>(null)
    assertType<BruhChild>(undefined)
    assertType<BruhChild>(true)
    assertType<BruhChild>(false)
  })

  test("BruhChild accepts nested iterables", () => {
    assertType<BruhChild>(["nested", ["deeply", "nested"]])
    assertType<BruhChild>(["a", "b", "c"])
  })

  test("TerminalBruhChild types", () => {
    assertType<TerminalBruhChild>("string")
    assertType<TerminalBruhChild>(42)
    assertType<TerminalBruhChild>(null)
    assertType<TerminalBruhChild>(undefined)
    assertType<TerminalBruhChild>(true)
  })

  test("StylesToApply accepts CSS properties with optional absent values", () => {
    const styles: StylesToApply = {
      color: "red",
      "font-size": "16px"
    }
    assertType<StylesToApply>(styles)

    const stylesWithNull: StylesToApply = {
      color: null,
      display: undefined
    }
    assertType<StylesToApply>(stylesWithNull)
  })

  test("ClassesToApply accepts boolean values", () => {
    const classes: ClassesToApply = {
      active: true,
      disabled: false
    }
    assertType<ClassesToApply>(classes)

    const classesWithNull: ClassesToApply = {
      active: null,
      disabled: undefined
    }
    assertType<ClassesToApply>(classesWithNull)
  })

  test("AttributesToApply accepts element-specific attributes", () => {
    const attrs: AttributesToApply<"input"> = {
      type: "text",
      value: "hello",
      disabled: true
    }
    assertType<AttributesToApply<"input">>(attrs)
  })

  test("AttributesToApply accepts boolean for toggle attributes", () => {
    const attrs: AttributesToApply<"input"> = {
      disabled: true,
      readonly: false
    }
    assertType<AttributesToApply<"input">>(attrs)
    // @ts-expect-error Would be an empty value
    assertType<AttributesToApply<"input">>({ value: true })
  })

  test("Input attributes depend on its type", () => {
    type Input = JSX.IntrinsicElements["input"]
    const inputType = "checkbox" as InputType
    const textOrEmail = "text" as "text" | "email"

    assertType<Input>({ type: "checkbox", checked: true, name: "agree" })
    assertType<Input>({ type: textOrEmail, maxlength: 10 })
    // Without a type, every attribute is allowed, and with any type, those for every type
    assertType<Input>({ checked: true, maxlength: 10 })
    assertType<Input>({ type: inputType, name: "agree" })
    // @ts-expect-error `maxlength` doesn't apply to every type
    assertType<Input>({ type: inputType, maxlength: 10 })
    // A reactive type can't be narrowed, so it allows every attribute too
    assertType<Input>({ type: r<string>("text"), checked: true, maxlength: 10 })
    assertType<Input>({ type: r(() => textOrEmail), maxlength: 10 })
    // @ts-expect-error `maxlength` doesn't apply to checkboxes
    assertType<Input>({ type: "checkbox", maxlength: 10 })
    // @ts-expect-error `checked` doesn't apply to text
    assertType<Input>({ type: "text", checked: true })
    // @ts-expect-error A string must be narrowed to `InputType`
    assertType<Input>({ type: "text" as string })
  })

  test("Other elements' types stay reactive", () => {
    assertType<JSX.IntrinsicElements["button"]>({ type: r<"submit" | "button">("button") })
    assertType<JSX.IntrinsicElements["button"]>({ type: undefined })
  })

  test("True adds an attribute only where empty means on", () => {
    type Div = JSX.IntrinsicElements["div"]
    const isOn = Math.random() > 0.5

    assertType<JSX.IntrinsicElements["input"]>({ disabled: isOn, required: r(() => isOn) })
    assertType<Div>({ hidden: isOn, popover: true, "data-open": isOn })
    // False is absent everywhere, like null and undefined
    assertType<Div>({ title: isOn && "Title", spellcheck: false, "aria-hidden": null })
    // @ts-expect-error Would be an empty title
    assertType<Div>({ title: isOn })
    // @ts-expect-error Would be empty or absent rather than "true" or "false"
    assertType<Div>({ "aria-expanded": isOn })
    // @ts-expect-error Would be empty or absent rather than "true" or "false"
    assertType<Div>({ "aria-pressed": r(() => isOn) })
    assertType<Div>({ "aria-expanded": isOn ? "true" : "false" })
    // @ts-expect-error Empty is spellchecked, but absent is inherited
    assertType<Div>({ spellcheck: true })
  })

  test("Number attributes take numbers or numeric strings", () => {
    assertType<JSX.IntrinsicElements["div"]>({ tabindex: -1 })
    assertType<JSX.IntrinsicElements["div"]>({ tabindex: "0" })
    // @ts-expect-error Not a number
    assertType<JSX.IntrinsicElements["div"]>({ tabindex: "0" as string })
  })

  test("Listeners get their element as the event's current target", () => {
    assertType<JSX.IntrinsicElements["details"]>({
      ontoggle: event => {
        expectTypeOf(event).toExtend<ToggleEvent>()
        expectTypeOf(event.currentTarget).toExtend<HTMLDetailsElement>()
        expectTypeOf(event.currentTarget.open).toEqualTypeOf<boolean>()
      }
    })
    assertType<JSX.IntrinsicElements["input"]>({
      oninput: event => expectTypeOf(event.currentTarget.value).toEqualTypeOf<string>()
    })
    assertType<JSX.IntrinsicElements["path"]>({
      onclick: event => expectTypeOf(event.currentTarget.getTotalLength()).toEqualTypeOf<number>()
    })
  })

  test("A ref gets the element", () => {
    assertType<JSX.IntrinsicElements["dialog"]>({
      bruh: { ref: element => expectTypeOf(element).toEqualTypeOf<HTMLDialogElement>() }
    })
    assertType<JSX.IntrinsicElements["circle"]>({
      bruh: { ref: element => expectTypeOf(element).toEqualTypeOf<SVGCircleElement>() }
    })
    // TypeScript can't tell which element a name shared with another vocabulary is by its namespace, so it could be any of them
    assertType<JSX.IntrinsicElements["a"]>({
      bruh: { ref: element => expectTypeOf(element).toEqualTypeOf<HTMLAnchorElement | SVGAElement | MathMLElement>() },
      onclick: event => expectTypeOf(event.currentTarget).toExtend<HTMLAnchorElement | SVGAElement | MathMLElement>()
    })
    assertType<JSX.IntrinsicElements["a"]>({
      bruh: {
        namespace: "http://www.w3.org/2000/svg",
        ref: element => expectTypeOf(element).toEqualTypeOf<HTMLAnchorElement | SVGAElement | MathMLElement>()
      }
    })
    // @ts-expect-error Not the element
    assertType<JSX.IntrinsicElements["div"]>({ bruh: { ref: (element: HTMLInputElement) => element.value } })
  })
})
