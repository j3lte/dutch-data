/**
 * Preloaded into a spawned `main.ts` (`bun --preload`): every fetch goes to the test's local fake upstream at
 * FAKE_UPSTREAM instead, as `<FAKE_UPSTREAM>/<original host><path><query>`, with the caller's method, headers, body
 * and abort signal. Keeps spawned tests offline while the real stack (Upstream, Cache, Breaker) runs unchanged.
 */
const base = process.env.FAKE_UPSTREAM;
if (base) {
  const real = globalThis.fetch;
  async function redirected(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return real(`${base}/${url.host}${url.pathname}${url.search}`, init);
  }
  globalThis.fetch = Object.assign(redirected, { preconnect: real.preconnect }) as typeof globalThis.fetch;
}
