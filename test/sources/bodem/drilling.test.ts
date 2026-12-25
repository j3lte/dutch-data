/** drillingLayers: one drilling from the three BHR registers. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { drillingLayers } from "../../../src/sources/bodem/drilling.ts";
import { runTest, world, type Route } from "../../support/effect.ts";
import { fixture, kindOf, xml, type Kind } from "./helpers.ts";

const ID = "BHR000000378640";
const unknown = () => xml(fixture("object-unknown.xml"), 400);
const down = () => xml("<html/>");

/** Each register answers its fixture, the given answer, or "does not exist". */
function registers(per: Partial<Record<Kind, string | (() => Response)>>): Route {
  return (u) => {
    const v = per[kindOf(u)] ?? unknown;
    return typeof v === "string" ? xml(v) : v();
  };
}

const flip = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.flip(e);
const asked = () => world().calls.map((c) => kindOf(new URL(c.url)));
const notes = (r: { opmerkingen?: string[] }) => (r.opmerkingen ?? []).join("\n");

/** A made-up BHR-GT object with one log of these layer bodies. */
function object(layers: string[]): string {
  return `<dispatchDataResponse><brocom:responseType>dispatch</brocom:responseType><dispatchDocument><BHR_GT_O><descriptiveBoreholeLog>${layers.map((l) => `<layer>${l}</layer>`).join("")}</descriptiveBoreholeLog></BHR_GT_O></dispatchDocument></dispatchDataResponse>`;
}

function soil(i: number): string {
  return `<upperBoundary uom="m">${i}</upperBoundary><lowerBoundary uom="m">${i + 1}</lowerBoundary><soil><soilNameNEN5104>${i % 2 ? "zwakSiltigeKlei" : "zwakSiltigZand"}</soilNameNEN5104></soil>`;
}

describe("drillingLayers", () => {
  test("a BHR-GT drilling: place, date, depth, height, groundwater and layers", async () => {
    const r = await runTest(drillingLayers({ bhr: ` ${ID.toLowerCase()} ` }), { route: registers({ bhrgt: fixture("object-bhrgt.xml") }) });
    expect(asked()).toEqual(["bhrgt"]);
    expect(r).toMatchObject({
      bhr: ID,
      register: "BHR-GT",
      soortGegeven: "meting",
      punt: { lat: 52.093263, lon: 5.126817 },
      datum: "2023-10-04",
      einddiepteM: 4.2,
      referentiepunt: "maaiveld",
      hoogteMNAP: 0,
      hoogteMethode: "onbekend",
      grondwaterTijdensBorenMOnderReferentiepunt: 2.7,
      kwaliteitsregime: "IMBRO/A",
      beschrijving: "onbekend",
      link: `https://publiek.broservices.nl/sr/bhrgt/v2/objects/${ID}`,
    });
    expect(r.lagen).toHaveLength(10);
    expect(r).not.toHaveProperty("inOnderzoek");
    expect(r).not.toHaveProperty("andereBeschrijvingen");
    expect(r.bron).toContain("BRO");
    expect(notes(r)).toContain("positioning method");
    expect(notes(r)).toContain("IMBRO/A");
    expect(notes(r)).toContain("0.00");
  });

  test.each([
    ["BHR-GT", "bhrgt", "object-bhrgt.xml"],
    ["BHR-P", "bhrp", "object-bhrp.xml"],
    ["BHR-G", "bhrg", "object-bhrg.xml"],
  ] as const)("register %s, spelled as bodem_nearby returns it, asks only that one", async (register, kind, file) => {
    const r = await runTest(drillingLayers({ bhr: ID, register }), { route: registers({ [kind]: fixture(file) }) });
    expect(asked()).toEqual([kind]);
    expect(r.register).toBe(register);
  });

  test("a record withdrawn from the BRO says so", async () => {
    const withdrawn = fixture("object-bhrgt.xml").replace(/(deregistered>)nee</, "$1ja<");
    const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: withdrawn }) });
    expect(r.opmerkingen?.[0]).toBe("This record was withdrawn from the BRO (deregistered): bodem_nearby leaves it out, and it may be wrong or replaced.");
    const kept = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: fixture("object-bhrgt.xml") }) });
    expect(notes(kept)).not.toContain("withdrawn");
  });

  test("tries BHR-GT, BHR-P, BHR-G in order and stops at the first hit", async () => {
    const r = await runTest(drillingLayers({ bhr: ID }), { route: registers({ bhrg: fixture("object-bhrg.xml") }) });
    expect(asked()).toEqual(["bhrgt", "bhrp", "bhrg"]);
    expect(r.register).toBe("BHR-G");
    expect(r.einddiepteM).toBe(4.6);
    expect(r.datum).toBe("2006-03-13");
    expect(r.hoogteMNAP).toBe(1.697);
    expect(r.grondwaterTijdensBorenMOnderReferentiepunt).toBeNull();
    expect(notes(r)).toContain("groundwater");
  });

  test("BHR-P: the depth of the bored trajectory, a year-month date", async () => {
    const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-P" }), { route: registers({ bhrp: fixture("object-bhrp.xml") }) });
    expect(asked()).toEqual(["bhrp"]);
    expect(r).toMatchObject({ register: "BHR-P", einddiepteM: 1.5, datum: "1992-04", beschrijving: "veld" });
  });

  describe("the groundwater levels read from the soil profile", () => {
    const profile = fixture("object-bhrp.xml");
    const read = (xml: string) => runTest(drillingLayers({ bhr: ID, register: "BHR-P" }), { route: registers({ bhrp: xml }) });

    test("are an estimate, in metres below the reference point", async () => {
      const r = await read(profile);
      expect(r.grondwaterInProfiel).toEqual({ soortGegeven: "schatting", ghgMOnderReferentiepunt: 0.35, glgMOnderReferentiepunt: 1.1, grondwatertrap: "IIIb" });
      expect(notes(r)).toContain("not a measured level");
      expect(notes(r)).not.toContain("not reached");
    });

    test("not reached: null, and the notes say why", async () => {
      const r = await read(
        profile
          .replace(/(meanHighestGroundwaterLevelReached>)ja/, "$1nee")
          .replace(/<bhrcommon:mean(Highest|Lowest)GroundwaterLevel uom[^<]*<[^>]*>/g, "")
          .replace(/(GroundwaterTableClass">)IIIb/, "$1onbekend"),
      );
      expect(r.grondwaterInProfiel).toEqual({ soortGegeven: "schatting", ghgMOnderReferentiepunt: null, glgMOnderReferentiepunt: null, grondwatertrap: null });
      expect(notes(r)).toContain("was not reached in the described profile");
    });

    test("BHR-GT has the two levels and no class", async () => {
      const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: fixture("object-bhrgt.xml") }) });
      expect(r.grondwaterInProfiel).toEqual({ soortGegeven: "schatting", ghgMOnderReferentiepunt: 2.3, glgMOnderReferentiepunt: 3.25, grondwatertrap: null });
      expect(r.grondwaterTijdensBorenMOnderReferentiepunt).toBe(2.7);
    });

    test("are kept when the record describes no layers", async () => {
      const r = await read(profile.replace(/<(\w+:)?soilLayer[\s>][\s\S]*<\/(\w+:)?soilLayer>/, ""));
      expect(r.lagen).toEqual([]);
      expect(r.beschrijving).toBeNull();
      expect(r.grondwaterInProfiel).toMatchObject({ ghgMOnderReferentiepunt: 0.35, glgMOnderReferentiepunt: 1.1 });
      expect(notes(r)).toContain("No layers");
    });

    test("GHG without GLG: the notes say what that usually means", async () => {
      const r = await read(profile.replace(/<bhrcommon:meanLowestGroundwaterLevel uom[^<]*<[^>]*>/g, ""));
      expect(r.grondwaterInProfiel).toMatchObject({ ghgMOnderReferentiepunt: 0.35, glgMOnderReferentiepunt: null });
      expect(notes(r)).toContain("no mean lowest level (GLG)");
    });

    test("an estimate for the site is told apart from the profile", async () => {
      const site = "<bhrcommon:meanHighestGroundwaterTable uom=\"m\">0.5</bhrcommon:meanHighestGroundwaterTable>";
      const r = await read(profile.replace(/(<[^<>]*boreholeSampleDescription)/, `${site}$1`));
      expect(r.grondwaterInProfiel?.ghgMOnderReferentiepunt).toBe(0.35);
      expect(notes(r)).toContain("GHG 0.5 m: estimated for the site");
    });

    // the field log is the deeper one and is shown; the lab log is not
    test("levels of a description that is not shown are mentioned, never mixed in", async () => {
      const level = (name: string, m: number) => `<bhrgtcom:mean${name}GroundwaterLevel uom="m">${m}</bhrgtcom:mean${name}GroundwaterLevel>`;
      const logs = (veld: string, lab: string) => {
        const [head, first, second] = fixture("object-two-logs.xml").split(/(?=<[^</>]*descriptiveBoreholeLog>)/) as [string, string, string];
        const put = (s: string) => s.replace(/^<[^>]*>/, (t) => t + (s.includes(">veld<") ? veld : lab));
        return runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: head + put(first) + put(second) }) });
      };
      const both = await logs(level("Highest", 0.5), level("Lowest", 4));
      expect(both.beschrijving).toBe("veld");
      expect(both.grondwaterInProfiel).toMatchObject({ ghgMOnderReferentiepunt: 0.5, glgMOnderReferentiepunt: null });
      expect(notes(both)).toContain("Another description of this drilling");
      const other = await logs("", level("Highest", 0.5) + level("Lowest", 4));
      expect(other).not.toHaveProperty("grondwaterInProfiel");
      expect(notes(other)).toContain("Another description of this drilling");
    });

    test("a drilling without them has no such field", async () => {
      const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-G" }), { route: registers({ bhrg: fixture("object-bhrg.xml") }) });
      expect(r).not.toHaveProperty("grondwaterInProfiel");
      expect(notes(r)).not.toContain("grondwaterInProfiel");
    });
  });

  test("two logs: the deeper one, the other mentioned", async () => {
    const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: fixture("object-two-logs.xml") }) });
    expect(r.beschrijving).toBe("veld");
    expect(r.andereBeschrijvingen).toEqual([{ beschrijving: "lab", lagen: 4 }]);
    expect(r.lagen.at(-1)?.totM).toBe(12);
  });

  test("no described layers is said", async () => {
    const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: object([]) }) });
    expect(r.lagen).toEqual([]);
    expect(r.beschrijving).toBeNull();
    expect(notes(r)).toContain("No layers");
    expect(r).toMatchObject({ punt: null, datum: null, einddiepteM: null, hoogteMNAP: null, referentiepunt: null });
  });

  test("a very long log is cut and says so", async () => {
    const r = await runTest(drillingLayers({ bhr: ID, register: "BHR-GT" }), { route: registers({ bhrgt: object(Array.from({ length: 2000 }, (_, i) => soil(i))) }) });
    expect(r.lagen.length).toBeLessThan(2000);
    expect(r.lagenTotaal).toBe(2000);
    expect(notes(r)).toContain("of 2000 layers");
  });

  test.each([undefined, "BHR-G" as const])("unknown everywhere (register %s) is an input error", async (register) => {
    const e = await runTest(flip(drillingLayers({ bhr: ID, register })), { route: registers({}) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
  });

  test("a register that is down is the error, never 'unknown id'", async () => {
    const e = await runTest(flip(drillingLayers({ bhr: ID })), { route: registers({ bhrp: down }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect(asked()).toEqual(["bhrgt", "bhrp", "bhrg"]);
  });

  test("a hit after a failed register wins", async () => {
    const r = await runTest(drillingLayers({ bhr: ID }), { route: registers({ bhrgt: down, bhrp: fixture("object-bhrp.xml") }) });
    expect(r.register).toBe("BHR-P");
  });

  test.each(["CPT000000008607", "BHR12", "GLD000000013726"])("%s is not a drilling id", async (bhr) => {
    const e = await runTest(flip(drillingLayers({ bhr })));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect(world().calls).toHaveLength(0);
  });
});
