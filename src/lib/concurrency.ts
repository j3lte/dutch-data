/** Bounded concurrency for independent requests. */

/** Map with at most `limit` calls in flight; results in input order. */
export async function pool<T, R>(xs: readonly T[], fn: (x: T) => Promise<R>, limit = 4): Promise<R[]> {
  const out = new Array<R>(xs.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < xs.length) {
      const k = next++;
      out[k] = await fn(xs[k] as T);
    }
  }
  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(limit, xs.length); i++) workers.push(worker());
  await Promise.all(workers);
  return out;
}
