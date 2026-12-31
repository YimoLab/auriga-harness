/**
 * Abort-aware await helper (WBS 2.2).
 *
 * Race an upstream promise against an AbortSignal. When the signal aborts,
 * the outer promise rejects with AbortError immediately and any later
 * settlement of the upstream promise is ignored (its rejection is observed).
 */
export function makeAbortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

export function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
