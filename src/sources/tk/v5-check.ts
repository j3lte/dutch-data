/**
 * Stops a raw query that still uses a v4 property or navigation name before any request goes out. Users and LLMs keep
 * sending v4 names (old docs, memory); upstream would answer a bare HTTP 400, this says what the name is now. The only
 * data is `V4_NAMES`: one lookup per name reference, and a name that exists in v5 is never flagged.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { odataNameRefs, type NameRef } from "../../lib/odata-names.ts";
import { V4_NAMES } from "./v4-names.ts";

/**
 * Navigations whose name differs from the entity type they lead to, for the types that have renames: `source type →
 * { navigation → target type }`. Every other navigation is named like its target (`ZaakActor`, `PersoonReis`), and
 * one that leads to an entity without renames needs no entry. `test/sources/tk/v5-check.test.ts` checks the table
 * against the recorded v5 `$metadata`, so it cannot drift.
 */
export const NAV_TARGETS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Persoon: { PersoonContactinformatie: "PersoonContactInformatie" },
  Activiteit: {
    VoortouwCommissie: "Commissie",
    VoortgezetIn: "Activiteit",
    VoortgezetVanuit: "Activiteit",
    VervangenDoor: "Activiteit",
    VervangenVanuit: "Activiteit",
  },
  Zaak: { GerelateerdNaar: "Zaak", GerelateerdVanuit: "Zaak", VervangenDoor: "Zaak", VervangenVanuit: "Zaak" },
  Document: { HuidigeDocumentVersie: "DocumentVersie", BijlageDocument: "Document", BronDocument: "Document" },
  Toezegging: {
    KamerbriefNakoming: "Document",
    IsHerhalingVan: "Toezegging",
    IsWijzigingVan: "Toezegging",
    IsAanvullingOp: "Toezegging",
    IsAangevuldVanuit: "Toezegging",
    IsHerhaaldDoor: "Toezegging",
    IsGewijzigdDoor: "Toezegging",
  },
};

/** The entity set `PersoonContactinformatie` is the type `PersoonContactInformatie` (the only set named differently). */
const TYPE_OF_SET = new Map([["PersoonContactinformatie", "PersoonContactInformatie"]]);

const RENAMES = new Map(Object.entries(V4_NAMES).map(([entity, names]) => [entity, new Map(Object.entries(names))]));
const NAVS = new Map(Object.entries(NAV_TARGETS).map(([entity, navs]) => [entity, new Map(Object.entries(navs))]));
/** `$compute=Nummer as Status`: the alias is the caller's own name, also when it equals a v4 name. */
const COMPUTE_ALIAS = /\bas\s+([A-Za-z_]\w*)/g;
const KEY_SEGMENT = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function typeOf(setOrType: string): string {
  return TYPE_OF_SET.get(setOrType) ?? setOrType;
}

/** Where a navigation leads: the table, else an entity type of the name; undefined stops the walk (no false positives). */
export function navTarget(entity: string, name: string): string | undefined {
  const named = NAVS.get(entity)?.get(name);
  if (named !== undefined) return named;
  const type = typeOf(name);
  return RENAMES.has(type) ? type : undefined;
}

/** Entity segments of a request path (`Persoon(<guid>)/PersoonReis`, `Activiteit/<guid>/Voortouwcommissie`): keys and `$count` are no names. */
function pathNames(path: string): string[] {
  return path
    .split("/")
    .map((s) => s.replace(/\(.*\)$/, ""))
    .filter((s) => s !== "" && !s.startsWith("$") && !KEY_SEGMENT.test(s));
}

/** Names on the path itself, and the entity the path ends on (undefined once a navigation is unknown). */
function walkPath(path: string): { refs: NameRef[]; end: string | undefined } {
  const [set = "", ...navs] = pathNames(path);
  const refs: NameRef[] = [];
  let cur: string | undefined = typeOf(set);
  for (const name of navs) {
    if (cur === undefined) break;
    refs.push({ entity: cur, name, option: "path" });
    cur = navTarget(cur, name);
  }
  return { refs, end: cur };
}

/** One message per distinct `Entity.name` that is a v4 name (a `$compute` alias is not one; the compute expression itself is not read); the query options are read on the entity the path ends on. */
export function v4NameProblems(path: string, options: Record<string, string | undefined>): string[] {
  const { refs, end } = walkPath(path);
  if (end !== undefined) refs.push(...odataNameRefs(end, options, navTarget));
  const aliases = new Set(Array.from((options.$compute ?? "").matchAll(COMPUTE_ALIAS), (m) => m[1]));
  const found = new Map<string, string>();
  for (const { entity, name } of refs) {
    const renames = RENAMES.get(entity);
    if (renames === undefined || !renames.has(name) || aliases.has(name)) continue;
    const now = renames.get(name);
    found.set(`${entity}.${name}`, now === null || now === undefined ? `${entity}.${name} no longer exists (OData v5)` : `${entity}.${name} is now ${now} (OData v5)`);
  }
  return [...found.values()];
}

const HINT = "The tweede-kamer skill's references/model.md lists the OData v5 names; replace the old names and retry.";

/** Fails with every v4 name the query uses, before any request; `path` is the entity set or a request path. */
export function failOnV4Names(path: string, options: Record<string, string | undefined>): Effect.Effect<void, ToolInputError> {
  const problems = v4NameProblems(path, options);
  return problems.length === 0 ? Effect.void : Effect.fail(inputError(problems.join("; "), HINT));
}
