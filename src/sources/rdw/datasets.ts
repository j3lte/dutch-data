/**
 * The RDW open data sets the rdw tools read, pinned by their Socrata id (https://opendata.rdw.nl/d/<id> is the dataset
 * page). `kolommen` are the column names the tools select or filter on, checked against the live views API
 * (`/api/views/<id>.json`) on 2026-12-21: a wrong name is a 400 `query.soql.no-such-column`. Numeric and date columns
 * are declared `number` but arrive as strings ("20241203"); null fields are left out of a row.
 */

export interface Dataset {
  id: string;
  /** Dataset name for `bron` in results, so an answer can cite it. */
  titel: string;
  kolommen: readonly string[];
}

export const DATASETS = {
  voertuigen: {
    id: "m9d7-ebf2",
    titel: "Gekentekende voertuigen",
    kolommen: [
      "kenteken", "voertuigsoort", "merk", "handelsbenaming", "inrichting", "eerste_kleur", "tweede_kleur",
      "datum_eerste_toelating", "datum_eerste_tenaamstelling_in_nederland", "datum_tenaamstelling", "vervaldatum_apk",
      "wam_verzekerd", "catalogusprijs", "massa_ledig_voertuig", "massa_rijklaar", "cilinderinhoud", "aantal_cilinders",
      "aantal_zitplaatsen", "zuinigheidsclassificatie", "export_indicator", "taxi_indicator",
      "openstaande_terugroepactie_indicator", "tellerstandoordeel", "europese_voertuigcategorie",
      "datum_eerste_toelating_dt", "vervaldatum_apk_dt",
    ],
  },
  brandstof: {
    id: "8ys7-d773",
    titel: "Gekentekende voertuigen brandstof",
    kolommen: [
      "kenteken", "brandstof_volgnummer", "brandstof_omschrijving", "emissiecode_omschrijving", "uitlaatemissieniveau",
      "emissie_co2_gecombineerd_wltp", "co2_uitstoot_gecombineerd", "nettomaximumvermogen", "netto_max_vermogen_elektrisch",
      "actie_radius_enkel_elektrisch_wltp", "elektrisch_verbruik_enkel_elektrisch_wltp", "klasse_hybride_elektrisch_voertuig",
    ],
  },
  carrosserie: {
    id: "vezc-m2t6",
    titel: "Gekentekende voertuigen carrosserie",
    kolommen: ["kenteken", "carrosserie_volgnummer", "carrosserietype", "type_carrosserie_europese_omschrijving"],
  },
  assen: {
    id: "3huj-srit",
    titel: "Gekentekende voertuigen assen",
    kolommen: [
      "kenteken", "as_nummer", "aantal_assen", "aangedreven_as", "plaatscode_as", "spoorbreedte",
      "wettelijk_toegestane_maximum_aslast", "technisch_toegestane_maximum_aslast", "afstand_tot_volgende_as_voertuig",
    ],
  },
  keuringen: { id: "vkij-7mwc", titel: "Keuringen", kolommen: ["kenteken", "vervaldatum_keuring", "vervaldatum_keuring_dt"] },
  meldingen: {
    id: "sgfe-77wx",
    titel: "Meldingen keuringsinstantie",
    kolommen: [
      "kenteken", "soort_erkenning_omschrijving", "soort_melding_ki_omschrijving", "meld_datum_door_keuringsinstantie",
      "meld_tijd_door_keuringsinstantie", "vervaldatum_keuring",
    ],
  },
  gebrekenGeconstateerd: {
    id: "a34c-vvps",
    titel: "Geconstateerde gebreken",
    kolommen: [
      "kenteken", "gebrek_identificatie", "aantal_gebreken_geconstateerd", "meld_datum_door_keuringsinstantie",
      "meld_tijd_door_keuringsinstantie",
    ],
  },
  gebrekenRef: {
    id: "hx2c-gt7k",
    titel: "Gebreken",
    kolommen: ["gebrek_identificatie", "gebrek_omschrijving", "ingangsdatum_gebrek", "einddatum_gebrek"],
  },
  terugroepStatus: {
    id: "t49b-isb7",
    titel: "Terugroepactie status",
    kolommen: ["kenteken", "referentiecode_rdw", "code_status", "status"],
  },
  terugroepActie: {
    id: "j9yg-7rg9",
    titel: "Terugroepactie",
    kolommen: ["referentiecode_rdw", "publicatiedatum_rdw", "omschrijving_defect", "risicobeoordeling_rdw", "meldende_producent_distributeur"],
  },
  gebiedsbeheerder: {
    id: "2uc2-nnv3",
    titel: "Parkeren: gebiedsbeheerder",
    kolommen: ["areamanagerid", "areamanagerdesc", "startdateareamanagerid", "enddateareamanagerid"],
  },
  parkeergebied: {
    id: "mz4f-59fw",
    titel: "Parkeren: parkeergebied",
    kolommen: ["areamanagerid", "areaid", "usageid", "areaname"],
  },
  gebied: {
    id: "adw6-9hsg",
    titel: "Parkeren: gebied",
    kolommen: ["areamanagerid", "areaid", "areadesc", "startdatearea", "enddatearea"],
  },
  specificaties: {
    id: "b3us-f26s",
    titel: "Parkeren: specificaties parkeergebied",
    kolommen: ["areamanagerid", "areaid", "startdatespecifications", "capacity", "chargingpointcapacity", "maximumvehicleheight"],
  },
  // `startdataarea` / `enddataarea` are RDW's own spelling; `location` is a point with latitude and longitude
  garagesGeo: {
    id: "t5pc-eb34",
    titel: "Parkeren: geo parkeergarages",
    kolommen: ["areamanagerid", "areaid", "areadesc", "usageid", "location", "startdataarea", "enddataarea"],
  },
} as const satisfies Record<string, Dataset>;

export type DatasetKey = keyof typeof DATASETS;

/** Dataset page, for citing. */
export function datasetPage(key: DatasetKey): string {
  return `https://opendata.rdw.nl/d/${DATASETS[key].id}`;
}
