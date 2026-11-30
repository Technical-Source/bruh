// What every page runs: the aside's contents follow the headings under the current page's link, each type an example
// shows opens on hover or a tap, and the Intl elements are defined for the pages that show them
import "bruh/components/aside-toc"
import "bruh/components/intl/date-time"
import "bruh/components/intl/display-name"
import "bruh/components/intl/language-picker"
import "bruh/components/intl/list"
import "bruh/components/intl/number"
import "bruh/components/intl/plural"
import "bruh/components/intl/relative-time"

document.querySelector("bruh-aside-toc")?.setAttribute("headings",
  [...document.querySelectorAll<HTMLHeadingElement>("#content h2, #content h3")]
    .map(heading => heading.id ||= heading.textContent!.trim().toLowerCase().replace(/[^\w]+/g, "-"))
    .join(" ")
)

// The current page is marked, with its own headings under it
for (const link of document.querySelectorAll<HTMLAnchorElement>("aside nav a"))
  if (link.pathname === location.pathname) {
    link.setAttribute("aria-current", "page")
    const contents = document.querySelector("bruh-aside-toc")
    if (contents)
      link.after(contents)
  }

for (const target of document.querySelectorAll<HTMLElement>(".rehype-twoslash-popover-target")) {
  const popover = target.dataset.popoverTarget && document.getElementById(target.dataset.popoverTarget)
  if (!popover)
    continue
  popover.popover = "hint"
  const show = () => {
    popover.showPopover()
    // Above the name, in the top layer's own coordinates, which are the viewport's
    const { top, left } = target.getBoundingClientRect()
    popover.style.top = `${Math.max(8, top - popover.offsetHeight - 4)}px`
    popover.style.left = `${Math.max(8, Math.min(left, innerWidth - popover.offsetWidth - 8))}px`
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  target.addEventListener("click", show)
  target.addEventListener("mouseenter", () => timer = setTimeout(show, 300))
  target.addEventListener("mouseleave", () => clearTimeout(timer))
}
