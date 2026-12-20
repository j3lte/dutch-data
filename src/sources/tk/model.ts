/**
 * Row shapes of the gegevensmagazijn entities as this source selects them. Every property is optional: a query
 * only returns what its $select/$expand asks for. `null` is what the API sends for an empty value.
 * Full model: skills/tweede-kamer/references/model.md.
 */

type S = string | null;

export interface Fractie {
  Id?: string;
  Afkorting?: S;
  NaamNL?: S;
  AantalZetels?: number | null;
  DatumActief?: S;
  DatumInactief?: S;
  FractieZetel?: FractieZetel[];
}

export interface FractieZetel {
  Id?: string;
  Fractie?: Fractie | null;
  FractieZetelPersoon?: FractieZetelPersoon[];
}

export interface FractieZetelPersoon {
  Functie?: S;
  Van?: S;
  TotEnMet?: S;
  Persoon_Id?: S;
  Persoon?: Persoon | null;
  FractieZetel?: FractieZetel | null;
}

export interface Persoon {
  Id?: string;
  Roepnaam?: S;
  Tussenvoegsel?: S;
  Achternaam?: S;
  Initialen?: S;
  Functie?: S;
  Geslacht?: S;
  Geboortedatum?: S;
  Geboorteplaats?: S;
  Woonplaats?: S;
  FractieZetelPersoon?: FractieZetelPersoon[];
  CommissieZetelVastPersoon?: CommissieZetelPersoon[];
  PersoonContactinformatie?: unknown[];
  PersoonLoopbaan?: unknown[];
  PersoonOnderwijs?: unknown[];
  PersoonNevenfunctie?: unknown[];
  PersoonReis?: unknown[];
  PersoonGeschenk?: unknown[];
}

export interface Commissie {
  Id?: string;
  Afkorting?: S;
  NaamNL?: S;
  Soort?: S;
  CommissieZetel?: CommissieZetel[];
}

export interface CommissieZetel {
  Id?: string;
  Commissie?: Commissie | null;
  CommissieZetelVastPersoon?: CommissieZetelPersoon[];
  CommissieZetelVervangerPersoon?: CommissieZetelPersoon[];
}

export interface CommissieZetelPersoon {
  Functie?: S;
  Persoon_Id?: S;
  Persoon?: Persoon | null;
  CommissieZetel?: CommissieZetel | null;
}

export interface Stemming {
  Soort?: S;
  Naam?: S;
  FractieNaam?: S;
  FractieGrootte?: number | null;
  Vergissing?: boolean | null;
  Persoon_Id?: S;
}

export interface Besluit {
  Id?: string;
  /** Outcome: "Stemmen - aangenomen" (v4: BesluitSoort). */
  Soort?: S;
  BesluitTekst?: S;
  /** Vote type: "Hoofdelijk" / "Met handopsteken" (v4: StemmingsSoort). */
  Tekst?: S;
  Stemming?: Stemming[];
  Zaak?: Zaak[];
  /** Single-valued: the agendapunt of the vote, whose Activiteit.Datum is the vote day. */
  Agendapunt?: { Activiteit?: { Datum?: S } | null } | null;
}

export interface Actor {
  Naam?: S;
  FractieNaam?: S;
  Rol?: S;
  Functie?: S;
  Persoon_Id?: S;
  Spreektijd?: S;
}

export interface Kamerstukdossier {
  Nummer?: number | null;
  Toevoeging?: S;
  Titel?: S;
  Afgesloten?: boolean | null;
  AantalDocumenten?: number | null;
  Kamer?: S;
}

export interface DocumentPublicatie {
  Id?: string;
  DocumentType?: S;
  Identifier?: S;
}

export interface Document {
  Id?: string;
  Nummer?: S;
  Soort?: S;
  Titel?: S;
  Onderwerp?: S;
  Datum?: S;
  Ondernummer?: number | null;
  ContentType?: S;
  ContentLength?: number | null;
  Kamerstukdossier?: Kamerstukdossier[];
  HuidigeDocumentVersie?: { Id?: string; DocumentPublicatie?: DocumentPublicatie[] } | null;
  BijlageDocument?: Document[];
  Zaak?: Zaak[];
  DocumentActor?: Actor[];
}

export interface Zaak {
  Id?: string;
  Nummer?: S;
  Soort?: S;
  Titel?: S;
  Onderwerp?: S;
  Datum?: S;
  Afgedaan?: boolean | null;
  ZaakActor?: Actor[];
  Kamerstukdossier?: Kamerstukdossier[];
  Document?: Document[];
  Besluit?: Besluit[];
}

export interface Agendapunt {
  Onderwerp?: S;
}

/** A room booking; Zaal is a list in the feed (one room). Plenary activiteiten have no Reservering. */
export interface Reservering {
  Zaal?: { Naam?: S }[];
}

export interface Activiteit {
  Id?: string;
  Nummer?: S;
  Soort?: S;
  Onderwerp?: S;
  Datum?: S;
  Aanvangstijd?: S;
  Eindtijd?: S;
  Locatie?: S;
  Status?: S;
  Besloten?: boolean | null;
  VoortouwCommissieAfkorting?: S;
  VoortouwCommissieNaam?: S;
  ActiviteitActor?: Actor[];
  Agendapunt?: Agendapunt[];
  Zaak?: Zaak[];
  Reservering?: Reservering[];
}

export interface Toezegging {
  Nummer?: S;
  Aanmaakdatum?: S;
  Naam?: S;
  Functie?: S;
  Ministerie?: S;
  Status?: S;
  DatumNakoming?: S;
  Tekst?: S;
  Activiteit?: Activiteit[];
  KamerbriefNakoming?: Document[];
}

export interface Verslag {
  Id?: string;
  Soort?: S;
  Status?: S;
  GewijzigdOp?: S;
}

export interface Vergadering {
  Id?: string;
  Titel?: S;
  Soort?: S;
  Datum?: S;
  Verslag?: Verslag[];
}
