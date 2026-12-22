/** The shape of changes-seed.json, made by scripts/roo-changes.ts. */
import type { ChangeEvent } from "./events.ts";

/** A name (or other state) an organisation had until `tot`. */
export interface Version {
  code: string;
  naam: string;
  tot?: string;
}

export interface Seed {
  gecontroleerd: string;
  events: ChangeEvent[];
  /** By hv_ id. */
  was: Record<string, Version>;
  /** Former organisations at generation → their last day, "" when the script did not learn it. */
  former: Record<string, string>;
  /** Bodies without an active classification that still existed at generation. */
  current: string[];
}
