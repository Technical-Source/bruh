/**
 * Was unsupported in safari until spring 2024 (17.4). A signal that aborts with the first of its signals' reasons
 */
export const abortSignalAnyPolyfill = () => {
  if (typeof AbortSignal.any === "function") return

  AbortSignal.any = (signals: Iterable<AbortSignal>) => {
    const controller = new AbortController()
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason)
        break
      }
      signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true, signal: controller.signal })
    }
    return controller.signal
  }
}
