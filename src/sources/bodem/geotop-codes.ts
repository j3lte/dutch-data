/**
 * What the numbers in the GeoTOP file mean. Only names: no model data.
 *
 * Lithology classes 1 to 9: TNO 2020 R10758 (Totstandkomingsrapport GeoTOP), Table 5.5.1. Class 0: TNO's reference list
 * REF_GTP_LITHO_CLASS (v1.3), next to the list of units below. Class 4 has lapsed (TNO's NetCDF guide of v1.5).
 *
 * Units: code and name as of v1.6.1 from Table 4.3 of TNO's memo "Toelichting bij naamgevingsreleases DGM, REGIS II en
 * GeoTOP" (21 August 2024), which lists every unit modelled so far:
 * https://www.dinoloket.nl/sites/default/files/2025-03/Toelichting%20bij%20naamgevingsreleases%20DGM%20REGIS%20II%20en%20GeoTOP.pdf
 * That table has the older codes and no numbers. The numbers come from TNO's reference list REF_GTP_STR_UNIT (v1.3):
 * https://www.dinoloket.nl/sites/default/files/vooraankondigigen_2019-10-29/GeoTOP_v01r3/REF_GTP_STR_UNIT.pdf
 * Thirteen numbers are newer than that list: 1005, 1048, 1049, 1085, 1089, 1095, 1125, 3025, 3045, 4055, 4085, 5185 and
 * 6005. They come from the copy of the list in nlmod (https://github.com/gwmod/nlmod, nlmod/data/geotop), which agrees
 * with TNO's list on every number of this table that both have. All checked 2026-12-25.
 */

/** The version of the model that these names belong to. */
export const NAMES_VERSION = "1.6.1";

export const LITHO: Readonly<Record<number, string>> = {
  0: "antropogeen",
  1: "organisch materiaal (veen)",
  2: "klei",
  3: "kleiig zand, zandige klei en leem",
  5: "fijn zand",
  6: "midden zand",
  7: "grof zand",
  8: "grind",
  9: "schelpen",
};

/** Number in the file: code and name of the geological unit. */
export const UNITS: Readonly<Record<number, readonly [code: string, naam: string]>> = {
  1000: ["NUAAOP", "Antropogene afzettingen, opgebrachte grond"],
  1005: ["NUAAES", "Antropogene afzettingen, esdekken"],
  1010: ["NUNIGR", "Formatie van Nieuwkoop, Laagpakket van Griendtsveen"],
  1020: ["NUNASC", "Formatie van Naaldwijk, Laagpakket van Schoorl"],
  1030: ["NUNAWA1", "Formatie van Naaldwijk, Laagpakket van Walcheren, gedeelte boven Laagpakket van Zandvoort"],
  1040: ["NUNAZA1", "Formatie van Naaldwijk, Laagpakket van Zandvoort, gedeelte boven Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1045: ["NUNInb", "Formatie van Nieuwkoop, laag van Nij Beets (informele laag)"],
  1048: ["NUNAWAZU", "Formatie van Naaldwijk, Laagpakket van Walcheren, Zuiderzee Laag"],
  1049: ["NUNAWAAL", "Formatie van Naaldwijk, Laagpakket van Walcheren, Almere Laag"],
  1050: ["NUNAWA2", "Formatie van Naaldwijk, Laagpakket van Walcheren, gedeelte onder Laagpakket van Zandvoort"],
  1070: ["NUEC1", "Formatie van Echteld gedeelte boven Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1080: ["NUNAWOBE", "Formatie van Naaldwijk, Laagpakket van Wormer, Laag van Bergen"],
  1085: ["NUKK1", "Kreekrak Formatie, gedeelte boven Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1089: ["NUNIFL", "Formatie van Nieuwkoop, Flevomeer Laag"],
  1090: ["NUNIHO", "Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1095: ["NUNAZA2", "Formatie van Naaldwijk, Laagpakket van Zandvoort, gedeelte onder Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1100: ["NUNAWO", "Formatie van Naaldwijk, Laagpakket van Wormer"],
  1120: ["NUNAWOVE", "Formatie van Naaldwijk, Laagpakket van Wormer, Laag van Velsen"],
  1125: ["NUKK2", "Kreekrak Formatie, gedeelte onder Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  1130: ["NUNIBA", "Formatie van Nieuwkoop, Basisveen Laag"],
  2000: ["NUNA", "Formatie van Naaldwijk"],
  2010: ["NUEC2", "Formatie van Echteld, gedeelte onder Formatie van Nieuwkoop, Hollandveen Laagpakket"],
  2020: ["NUNI", "Formatie van Nieuwkoop"],
  3000: ["NUBXKO", "Formatie van Boxtel, Laagpakket van Kootwijk"],
  3010: ["NUBXSI", "Formatie van Boxtel Laagpakket van Singraven"],
  3011: ["NUBXSI1", "Formatie van Boxtel Laagpakket van Singraven (bovenste deel)"],
  3012: ["NUBXSI2", "Formatie van Boxtel Laagpakket van Singraven (onderste deel)"],
  3020: ["NUBXWI", "Formatie van Boxtel, Laagpakket van Wierden"],
  3025: ["NUBXWI-KO", "Formatie van Boxtel, laagpakketten van Wierden en Kootwijk"],
  3030: ["NUBXWI-SI-KO", "Formatie van Boxtel, laagpakketten van Wierden, Singraven en Kootwijk"],
  3040: ["NUBXDE", "Formatie van Boxtel, Laagpakket van Delwijnen"],
  3045: ["NUBXDE-KO", "Formatie van Boxtel, laagpakketten van Delwijnen en Kootwijk"],
  3050: ["NUBXSC", "Formatie van Boxtel, Laagpakket van Schimmert"],
  3060: ["NUBXLM", "Formatie van Boxtel, Laagpakket van Liempde"],
  3090: ["NUBXBS", "Formatie van Boxtel, Laagpakket van Best"],
  3100: ["NUBX", "Formatie van Boxtel"],
  4000: ["NUKRWY", "Formatie van Kreftenheye, Laag van Wijchen"],
  4010: ["NUKR-BXDE", "Formatie van Kreftenheye en Formatie van Boxtel, Laagpakket van Delwijnen"],
  4050: ["NUKR1", "Formatie van Kreftenheye, gedeelte boven Eem Formatie"],
  4055: ["NUBEOM", "Formatie van Beegden, Laagpakket van Oost-Maarland"],
  4060: ["NUBEWY", "Formatie van Beegden, Laag van Wijchen"],
  4070: ["NUBERO", "Formatie van Beegden, Laag van Rosmalen"],
  4080: ["NUBE", "Formatie van Beegden"],
  4085: ["NUKW1", "Formatie van Koewacht (kleiige top)"],
  4090: ["NUKW2", "Formatie van Koewacht"],
  4100: ["NUWB", "Formatie van Woudenberg"],
  4110: ["NUEE", "Eem Formatie"],
  5000: ["NUDR", "Formatie van Drente"],
  5010: ["NUDRGI", "Formatie van Drente, Laagpakket van Gieten"],
  5020: ["NUgs", "Door landijs gestuwde afzettingen"],
  5030: ["NUDN", "Formatie van Drachten"],
  5040: ["NUUR1", "Formatie van Urk, gedeelte boven Formatie van Peelo"],
  5050: ["NUPE", "Formatie van Peelo"],
  5060: ["NUUR2", "Formatie van Urk, gedeelte onder Formatie van Peelo"],
  5070: ["NUST", "Formatie van Sterksel"],
  5080: ["NUAP", "Formatie van Appelscha"],
  5090: ["NUSY", "Formatie van Stramproy"],
  5100: ["NUPZ", "Formatie van Peize"],
  5110: ["NUWA", "Formatie van Waalre"],
  5120: ["NUPZ-WA", "Formatie van Peize en Formatie van Waalre"],
  5130: ["NUMS", "Formatie van Maassluis"],
  5140: ["NUKI", "Kiezeloöliet Formatie"],
  5150: ["NUOO", "Formatie van Oosterhout"],
  5160: ["NUIE", "Formatie van Inden"],
  5170: ["NUBR-VI", "Formatie van Ville"],
  5180: ["NUBR-VI", "Formatie van Breda"],
  5185: ["NMVE", "Formatie van Veldhoven"],
  5200: ["NMRU", "Rupel Formatie"],
  5230: ["NMTO", "Formatie van Tongeren"],
  5260: ["NLDO", "Formatie van Dongen"],
  6000: ["NUECga", "Formatie van Echteld (geulafzettingen generatie A)"],
  6005: ["NUBEOMga", "Formatie van Beegden, Laagpakket van Oost-Maarland (geulafzettingen generatie A)"],
  6010: ["NUNAWAga", "Formatie van Naaldwijk, Laagpakket van Walcheren (geulafzettingen generatie A)"],
  6100: ["NUECgb", "Formatie van Echteld (geulafzettingen generatie B)"],
  6110: ["NUNAWAgb", "Formatie van Naaldwijk, Laagpakket van Walcheren (geulafzettingen generatie B)"],
  6200: ["NUECgc", "Formatie van Echteld (geulafzettingen generatie C)"],
  6300: ["NUECgd", "Formatie van Echteld (geulafzettingen generatie D)"],
  6320: ["NUNAWOgd", "Formatie van Naaldwijk, Laagpakket van Wormer (geulafzettingen generatie D)"],
  6400: ["NUECge", "Formatie van Echteld (geulafzettingen generatie E)"],
  6420: ["NUNAWOge", "Formatie van Naaldwijk, Laagpakket van Wormer (geulafzettingen generatie E)"],
};
