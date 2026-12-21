/** Shared by the raad tests: fixtures, a fake openbesluitvorming.nl, calling a tool like the CLI. */
import { readFileSync } from "node:fs";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { json, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/raad/${name}`, import.meta.url), "utf8");
}

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

export const IDS = {
  document: "document:ibabs:gemeente:utrecht:c6a97ddf-4e5b-4dfd-b54b-7afaecfcdfd4",
  motion: "motion:ibabs:gemeente:houten:46eea4d8-6d60-4d2a-ba78-719df44322fa",
  meeting: "meeting:ibabs:gemeente:houten:27925beb-09a4-4e37-990b-c4ace94b2f2e",
  meetingPutten: "meeting:notubiz:gemeente:putten:1571034",
  recording: "recording:notubiz:gemeente:putten:408033",
} as const;

/** Entity id → fixture file. */
const ENTITY_FIXTURES: Readonly<Record<string, string>> = {
  [IDS.document]: "entity-document.json",
  [IDS.motion]: "entity-motion.json",
  [IDS.meeting]: "entity-meeting.json",
  [IDS.meetingPutten]: "entity-meeting-recording.json",
  [IDS.recording]: "entity-recording.json",
};

/** The fixture answers: sources, status, dcat, entities, and a search by entityType; `over` answers first (undefined = default). */
export function raadRoute(over: (u: URL) => Response | undefined = () => undefined, seen: URL[] = []): Route {
  return (u) => {
    if (u.hostname !== "openbesluitvorming.nl") return undefined;
    seen.push(u);
    const special = over(u);
    if (special) return special;
    if (u.pathname === "/api/sources") return json(fixture("sources.json"));
    if (u.pathname === "/api/status") return json(fixture("status.json"));
    if (u.pathname === "/api/dcat") return json(fixture("dcat.json"));
    const entity = u.pathname.startsWith("/api/entities/") ? ENTITY_FIXTURES[decodeURIComponent(u.pathname.slice("/api/entities/".length))] : undefined;
    if (entity) return json(fixture(entity));
    if (u.pathname !== "/api/search") return undefined;
    const type = u.searchParams.get("entityType");
    return json(fixture(type === "Motion" ? "search-motion.json" : type === "Recording" ? "search-recording.json" : "search-document.json"));
  };
}

export function searchCalls(seen: readonly URL[]): URL[] {
  return seen.filter((u) => u.pathname === "/api/search");
}

export function viaRunner(tool: ToolDef, input: Obj, format: "toon" | "json" = "json") {
  return runTool(tool, input, { decode: true, deadline: false, format });
}

export function entityCalls(seen: readonly URL[]): URL[] {
  return seen.filter((u) => u.pathname.startsWith("/api/entities/"));
}
