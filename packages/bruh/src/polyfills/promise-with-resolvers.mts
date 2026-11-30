/**
 * Was unsupported in safari until spring 2024 (17.4)
 */
export const promiseWithResolversPolyfill = () => {
  if (typeof Promise.withResolvers === "function") return

  Promise.withResolvers = <T,>() => {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
}
