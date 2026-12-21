/**
 * Preloaded into a spawned `main.ts` together with fake-upstream-preload.ts: `process.execPath` becomes the executable
 * at SPAWN_RECORDER, so an index child the CLI starts runs that recorder and never a real build.
 */
const recorder = process.env.SPAWN_RECORDER;
if (recorder) Object.defineProperty(process, "execPath", { value: recorder });
