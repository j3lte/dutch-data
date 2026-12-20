/**
 * What the gegevensmagazijn v5 renamed or dropped, per entity type (the Kamer's rename table, checked against both live
 * `$metadata` documents). The single source of truth for two jobs: keeping the output keys of the tools that pass
 * upstream rows through under their v4 names (`toV4Keys`), and checking the property names a raw query uses.
 * Only names that exist in v4 and not in v5 are listed: a property that kept its name (`Besluit.Status`) is no entry,
 * and neither is `Document.Kamer`, which exists in both versions with another meaning (Int32 → the old Organisatie text).
 */
export type V4Names = Record<string, Record<string, string | null>>;

/** `entity type → { v4 name → v5 name, or null when it is gone }`; navigation properties included. */
export const V4_NAMES: V4Names = {
  Activiteit: {
    Noot: "Notitie",
    Voortouwnaam: "VoortouwCommissieNaam",
    Voortouwafkorting: "VoortouwCommissieAfkorting",
    Voortouwkortenaam: "VoortouwCommissieKorteNaam",
    Voortouwcommissie_Id: "VoortouwCommissie_Id",
    Voortouwcommissie: "VoortouwCommissie",
    VRSNummer: null,
    SidVoortouw: null,
  },
  ActiviteitActor: { ActorNaam: "Naam", ActorFractie: "FractieNaam", Relatie: "Rol", SidActor: null },
  DocumentActor: { ActorNaam: "Naam", ActorFractie: "FractieNaam", Relatie: "Rol", SidActor: null },
  ZaakActor: { ActorNaam: "Naam", ActorFractie: "FractieNaam", ActorAfkorting: "Afkorting", Relatie: "Rol", SidActor: null },
  Stemming: { ActorNaam: "Naam", ActorFractie: "FractieNaam", SidActorLid: null, SidActorFractie: null },
  Besluit: { StemmingsSoort: "Tekst", BesluitSoort: "Soort", Opmerking: "Notitie", AgendapuntZaakBesluitVolgorde: "Volgorde" },
  Agendapunt: { Noot: "Notitie", Status: null },
  Commissie: { NaamWebNL: null, NaamWebEN: null, Inhoudsopgave: null },
  CommissieZetel: { Gewicht: null },
  FractieZetel: { Gewicht: null },
  Document: {
    DocumentNummer: "Nummer",
    Volgnummer: "Ondernummer",
    Organisatie: "Kamer",
    DatumRegistratie: null,
    DatumOntvangst: null,
    KenmerkAfzender: null,
  },
  DocumentVersie: { Extensie: "Bestandsformaat", Status: null },
  Kamerstukdossier: { HoogsteVolgnummer: "AantalDocumenten" },
  PersoonContactInformatie: { Gewicht: null },
  PersoonLoopbaan: { OmschrijvingNl: "OmschrijvingNL", OmschrijvingEn: "OmschrijvingEN", Gewicht: "Volgorde" },
  PersoonOnderwijs: { OpleidingNl: "OpleidingNL", OpleidingEn: "OpleidingEN", Gewicht: "Volgorde" },
  PersoonReis: { Gewicht: "Volgorde" },
  PersoonNevenfunctie: {
    PersoonId: "Persoon_Id",
    PeriodeVan: "Van",
    PeriodeTotEnMet: "TotEnMet",
    IsActief: "Actief",
    VergoedingSoort: "Soort",
    VergoedingToelichting: "Toelichting",
    Gewicht: "Volgorde",
  },
  Vergadering: { VergaderingNummer: "Nummer", Sluiting: "Eindtijd" },
  Zaak: {
    GestartOp: "Datum",
    Organisatie: "Kamer",
    Grondslagvoorhang: "Voorhang",
    Volgnummer: "Ondernummer",
    Status: null,
    HuidigeBehandelstatus: null,
    GrootProject: null,
  },
  Toezegging: { Notities: null },
  Zaal: { SysCode: null },
  Reservering: { Nummer: null, StatusCode: null, StatusNaam: null, ActiviteitNummer: null },
};

/** `entity → { v5 name → v4 name }`, only for names that were renamed (gone names have no successor to map back). */
function reverseNames(): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const [entity, names] of Object.entries(V4_NAMES)) {
    const back = new Map<string, string>();
    for (const [v4, v5] of Object.entries(names)) if (v5 !== null) back.set(v5, v4);
    out.set(entity, back);
  }
  return out;
}

const V5_TO_V4 = reverseNames();

/**
 * Which entity type a row is, and the entity type behind each navigation property it carries. Per tool, because the same
 * navigation name can lead to different entities (`BijlageDocument` and `Document` are both a Document, `GerelateerdNaar`
 * a Zaak) and the same v5 key means different things per entity (Besluit `Soort` was `BesluitSoort`, Document `Soort` was `Soort`).
 */
export interface RowShape {
  entity: string;
  navs?: Readonly<Record<string, RowShape>>;
}

/**
 * Copy of `value` with every renamed property under its v4 name again, so tools that return upstream rows keep their
 * output keys. One pass; key order is kept. Keys the map does not know (and every non-object) pass through unchanged.
 */
export function toV4Keys(value: unknown, shape: RowShape): unknown {
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) out[i] = toV4Keys(value[i], shape);
    return out;
  }
  if (!value || typeof value !== "object") return value;
  const back = V5_TO_V4.get(shape.entity);
  const out: Record<string, unknown> = {};
  for (const k in value) {
    if (!Object.hasOwn(value, k)) continue;
    const v = (value as Record<string, unknown>)[k];
    const nav = shape.navs?.[k];
    out[back?.get(k) ?? k] = nav ? toV4Keys(v, nav) : v;
  }
  return out;
}
