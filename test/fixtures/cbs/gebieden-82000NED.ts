/**
 * Live "Gebieden in Nederland" fixture (82000NED), recorded 2026-12-19 from opendata.cbs.nl (v3: DataProperties and
 * TypedDataSet $top=5 cut to 2 rows, both trimmed to the fields the normaliser reads); plus the v4 (datasets.cbs.nl) rows of the same gemeenten, pivoted wide as the query layer does.
 */
import type { V3DataProperty } from "../../../src/sources/cbs/meta.ts";

export const PROPS: V3DataProperty[] = [{"ID":0,"ParentID":null,"Type":"Dimension","Key":"RegioS","Title":"Regio's"},{"ID":1,"ParentID":null,"Type":"TopicGroup","Key":"","Title":"Codes en namen van gemeenten"},{"ID":2,"ParentID":1,"Type":"Topic","Key":"Code_1","Title":"Code","Datatype":"String"},{"ID":3,"ParentID":1,"Type":"Topic","Key":"Naam_2","Title":"Naam","Datatype":"String"},{"ID":4,"ParentID":1,"Type":"Topic","Key":"SorteringNaam_3","Title":"Sortering naam","Datatype":"String"},{"ID":5,"ParentID":null,"Type":"TopicGroup","Key":"","Title":"Lokaliseringen van gemeenten"},{"ID":6,"ParentID":5,"Type":"TopicGroup","Key":"","Title":"Landelijk dekkende gebieden"},{"ID":7,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Arrondissementen (rechtsgebieden)"},{"ID":8,"ParentID":7,"Type":"Topic","Key":"Code_4","Title":"Code","Datatype":"String"},{"ID":9,"ParentID":7,"Type":"Topic","Key":"Naam_5","Title":"Naam","Datatype":"String"},{"ID":10,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"COROP-gebieden"},{"ID":11,"ParentID":10,"Type":"Topic","Key":"Code_6","Title":"Code","Datatype":"String"},{"ID":12,"ParentID":10,"Type":"Topic","Key":"Naam_7","Title":"Naam","Datatype":"String"},{"ID":13,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"COROP-subgebieden"},{"ID":14,"ParentID":13,"Type":"Topic","Key":"Code_8","Title":"Code","Datatype":"String"},{"ID":15,"ParentID":13,"Type":"Topic","Key":"Naam_9","Title":"Naam","Datatype":"String"},{"ID":16,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"COROP-plusgebieden"},{"ID":17,"ParentID":16,"Type":"Topic","Key":"Code_10","Title":"Code","Datatype":"String"},{"ID":18,"ParentID":16,"Type":"Topic","Key":"Naam_11","Title":"Naam","Datatype":"String"},{"ID":19,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"GGD-regio's"},{"ID":20,"ParentID":19,"Type":"Topic","Key":"Code_12","Title":"Code","Datatype":"String"},{"ID":21,"ParentID":19,"Type":"Topic","Key":"Naam_13","Title":"Naam","Datatype":"String"},{"ID":22,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Kamer van Koophandel"},{"ID":23,"ParentID":22,"Type":"Topic","Key":"Code_14","Title":"Code","Datatype":"String"},{"ID":24,"ParentID":22,"Type":"Topic","Key":"Naam_15","Title":"Naam","Datatype":"String"},{"ID":25,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Landbouwgebieden"},{"ID":26,"ParentID":25,"Type":"Topic","Key":"Code_16","Title":"Code","Datatype":"String"},{"ID":27,"ParentID":25,"Type":"Topic","Key":"Naam_17","Title":"Naam","Datatype":"String"},{"ID":28,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Landbouwgebieden (groepen)"},{"ID":29,"ParentID":28,"Type":"Topic","Key":"Code_18","Title":"Code","Datatype":"String"},{"ID":30,"ParentID":28,"Type":"Topic","Key":"Naam_19","Title":"Naam","Datatype":"String"},{"ID":31,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Landsdelen"},{"ID":32,"ParentID":31,"Type":"Topic","Key":"Code_20","Title":"Code","Datatype":"String"},{"ID":33,"ParentID":31,"Type":"Topic","Key":"Naam_21","Title":"Naam","Datatype":"String"},{"ID":34,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"NUTS1-gebieden"},{"ID":35,"ParentID":34,"Type":"Topic","Key":"Code_22","Title":"Code","Datatype":"String"},{"ID":36,"ParentID":34,"Type":"Topic","Key":"Naam_23","Title":"Naam","Datatype":"String"},{"ID":37,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"NUTS2-gebieden"},{"ID":38,"ParentID":37,"Type":"Topic","Key":"Code_24","Title":"Code","Datatype":"String"},{"ID":39,"ParentID":37,"Type":"Topic","Key":"Naam_25","Title":"Naam","Datatype":"String"},{"ID":40,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"NUTS3-gebieden"},{"ID":41,"ParentID":40,"Type":"Topic","Key":"Code_26","Title":"Code","Datatype":"String"},{"ID":42,"ParentID":40,"Type":"Topic","Key":"Naam_27","Title":"Naam","Datatype":"String"},{"ID":43,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Politie Regionale eenheden"},{"ID":44,"ParentID":43,"Type":"Topic","Key":"Code_28","Title":"Code","Datatype":"String"},{"ID":45,"ParentID":43,"Type":"Topic","Key":"Naam_29","Title":"Naam","Datatype":"String"},{"ID":46,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Provincies"},{"ID":47,"ParentID":46,"Type":"Topic","Key":"Code_30","Title":"Code","Datatype":"String"},{"ID":48,"ParentID":46,"Type":"Topic","Key":"Naam_31","Title":"Naam","Datatype":"String"},{"ID":49,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Ressorten (rechtsgebieden)"},{"ID":50,"ParentID":49,"Type":"Topic","Key":"Code_32","Title":"Code","Datatype":"String"},{"ID":51,"ParentID":49,"Type":"Topic","Key":"Naam_33","Title":"Naam","Datatype":"String"},{"ID":52,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"RPA-gebieden"},{"ID":53,"ParentID":52,"Type":"Topic","Key":"Code_34","Title":"Code","Datatype":"String"},{"ID":54,"ParentID":52,"Type":"Topic","Key":"Naam_35","Title":"Naam","Datatype":"String"},{"ID":55,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Toeristengebieden"},{"ID":56,"ParentID":55,"Type":"Topic","Key":"Code_36","Title":"Code","Datatype":"String"},{"ID":57,"ParentID":55,"Type":"Topic","Key":"Naam_37","Title":"Naam","Datatype":"String"},{"ID":58,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Veiligheidsregio's"},{"ID":59,"ParentID":58,"Type":"Topic","Key":"Code_38","Title":"Code","Datatype":"String"},{"ID":60,"ParentID":58,"Type":"Topic","Key":"Naam_39","Title":"Naam","Datatype":"String"},{"ID":61,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Wgr-samenwerkingsgebieden"},{"ID":62,"ParentID":61,"Type":"Topic","Key":"Code_40","Title":"Code","Datatype":"String"},{"ID":63,"ParentID":61,"Type":"Topic","Key":"Naam_41","Title":"Naam","Datatype":"String"},{"ID":64,"ParentID":6,"Type":"TopicGroup","Key":"","Title":"Zorgkantoorregio's"},{"ID":65,"ParentID":64,"Type":"Topic","Key":"Code_42","Title":"Code","Datatype":"String"},{"ID":66,"ParentID":64,"Type":"Topic","Key":"Naam_43","Title":"Naam","Datatype":"String"},{"ID":67,"ParentID":5,"Type":"TopicGroup","Key":"","Title":"Niet-landelijk dekkende gebieden"},{"ID":68,"ParentID":67,"Type":"TopicGroup","Key":"","Title":"Grootstedelijke agglomeraties"},{"ID":69,"ParentID":68,"Type":"Topic","Key":"Code_44","Title":"Code","Datatype":"String"},{"ID":70,"ParentID":68,"Type":"Topic","Key":"Naam_45","Title":"Naam","Datatype":"String"},{"ID":71,"ParentID":67,"Type":"TopicGroup","Key":"","Title":"Stadsgewesten"},{"ID":72,"ParentID":71,"Type":"Topic","Key":"Code_46","Title":"Code","Datatype":"String"},{"ID":73,"ParentID":71,"Type":"Topic","Key":"Naam_47","Title":"Naam","Datatype":"String"},{"ID":74,"ParentID":null,"Type":"TopicGroup","Key":"","Title":"Grootte en stedelijkheid van gemeenten"},{"ID":75,"ParentID":74,"Type":"TopicGroup","Key":"","Title":"Gemeentegrootte"},{"ID":76,"ParentID":75,"Type":"Topic","Key":"Code_48","Title":"Code","Datatype":"String"},{"ID":77,"ParentID":75,"Type":"Topic","Key":"Omschrijving_49","Title":"Omschrijving","Datatype":"String"},{"ID":78,"ParentID":74,"Type":"TopicGroup","Key":"","Title":"Stedelijkheid"},{"ID":79,"ParentID":78,"Type":"Topic","Key":"Code_50","Title":"Code","Datatype":"String"},{"ID":80,"ParentID":78,"Type":"Topic","Key":"Omschrijving_51","Title":"Omschrijving","Datatype":"String"},{"ID":81,"ParentID":null,"Type":"TopicGroup","Key":"","Title":"Statistische gegevens"},{"ID":82,"ParentID":81,"Type":"Topic","Key":"Inwonertal_52","Title":"Inwonertal","Datatype":"Double"},{"ID":83,"ParentID":81,"Type":"Topic","Key":"Omgevingsadressendichtheid_53","Title":"Omgevingsadressendichtheid","Datatype":"Double"}];

export const ROWS: Record<string, string | number | null>[] = [
 {
  "ID": 0,
  "RegioS": "GM1680    ",
  "Code_1": "GM1680    ",
  "Naam_2": "Aa en Hunze                                       ",
  "SorteringNaam_3": "Aa en Hunze                                       ",
  "Code_4": "AR19      ",
  "Naam_5": "Assen                                             ",
  "Code_6": "CR07      ",
  "Naam_7": "Noord-Drenthe                                     ",
  "Code_8": "CS070     ",
  "Naam_9": "Noord-Drenthe                                     ",
  "Code_10": "CP0700    ",
  "Naam_11": "Noord-Drenthe                                     ",
  "Code_12": "GG0706    ",
  "Naam_13": "GGD Drenthe                                       ",
  "Code_14": "KK01      ",
  "Naam_15": "Noord-Nederland                                   ",
  "Code_16": "LB2205    ",
  "Naam_17": "Drentse Veenkoloniën en Hondsrug                  ",
  "Code_18": "LG02      ",
  "Naam_19": "Veenkoloniën en Oldambt                           ",
  "Code_20": "LD01      ",
  "Naam_21": "Noord-Nederland                                   ",
  "Code_22": "NENL1     ",
  "Naam_23": "Noord-Nederland                                   ",
  "Code_24": "NTNL13    ",
  "Naam_25": "Drenthe                                           ",
  "Code_26": "NDNL131   ",
  "Naam_27": "Noord-Drenthe                                     ",
  "Code_28": "RE01      ",
  "Naam_29": "Noord-Nederland                                   ",
  "Code_30": "PV22      ",
  "Naam_31": "Drenthe                                           ",
  "Code_32": "RT05      ",
  "Naam_33": "Leeuwarden                                        ",
  "Code_34": "RP03      ",
  "Naam_35": "Centraal-Groningen                                ",
  "Code_36": "TR12      ",
  "Naam_37": "Groningse, Friese en Drentse Zandgronden          ",
  "Code_38": "VR03      ",
  "Naam_39": "Drenthe                                           ",
  "Code_40": "WG07      ",
  "Naam_41": "Noord- en Midden-Drenthe                          ",
  "Code_42": "ZK06      ",
  "Naam_43": "Drenthe                                           ",
  "Code_44": "GA00      ",
  "Naam_45": "Niet van toepassing                               ",
  "Code_46": "SG00      ",
  "Naam_47": "Niet van toepassing                               ",
  "Code_48": "4         ",
  "Omschrijving_49": "20 000 tot 50 000 inwoners                        ",
  "Code_50": "5         ",
  "Omschrijving_51": "Niet stedelijk           ",
  "Inwonertal_52": 25541,
  "Omgevingsadressendichtheid_53": 259
 },
 {
  "ID": 1,
  "RegioS": "GM0738    ",
  "Code_1": "GM0738    ",
  "Naam_2": "Aalburg                                           ",
  "SorteringNaam_3": "Aalburg                                           ",
  "Code_4": "AR02      ",
  "Naam_5": "Breda                                             ",
  "Code_6": "CR34      ",
  "Naam_7": "Midden-Noord-Brabant                              ",
  "Code_8": "CS340     ",
  "Naam_9": "Midden-Noord-Brabant                              ",
  "Code_10": "CP3400    ",
  "Naam_11": "Midden-Noord-Brabant                              ",
  "Code_12": "GG5206    ",
  "Naam_13": "GGD West-Brabant                                  ",
  "Code_14": "KK17      ",
  "Naam_15": "Brabant                                           ",
  "Code_16": "LB3004    ",
  "Naam_17": "Oostelijke Langstraat                             ",
  "Code_18": "LG10      ",
  "Naam_19": "Rivierengebied                                    ",
  "Code_20": "LD04      ",
  "Naam_21": "Zuid-Nederland                                    ",
  "Code_22": "NENL4     ",
  "Naam_23": "Zuid-Nederland                                    ",
  "Code_24": "NTNL41    ",
  "Naam_25": "Noord-Brabant                                     ",
  "Code_26": "NDNL412   ",
  "Naam_27": "Midden-Noord-Brabant                              ",
  "Code_28": "RE08      ",
  "Naam_29": "Zeeland - West-Brabant                            ",
  "Code_30": "PV30      ",
  "Naam_31": "Noord-Brabant                                     ",
  "Code_32": "RT01      ",
  "Naam_33": "'s-Hertogenbosch                                  ",
  "Code_34": "RP25      ",
  "Naam_35": "West-Brabant                                      ",
  "Code_36": "TR13      ",
  "Naam_37": "West- en Midden-Brabant                           ",
  "Code_38": "VR20      ",
  "Naam_39": "Midden- en West-Brabant                           ",
  "Code_40": "WG35      ",
  "Naam_41": "Midden-Brabant                                    ",
  "Code_42": "ZK25      ",
  "Naam_43": "West-Brabant                                      ",
  "Code_44": "GA00      ",
  "Naam_45": "Niet van toepassing                               ",
  "Code_46": "SG00      ",
  "Naam_47": "Niet van toepassing                               ",
  "Code_48": "3         ",
  "Omschrijving_49": "10 000 tot 20 000 inwoners                        ",
  "Code_50": "5         ",
  "Omschrijving_51": "Niet stedelijk           ",
  "Inwonertal_52": 12774,
  "Omgevingsadressendichtheid_53": 339
 }
];

/** v4 columns (key → title and group path, as in a query result) of the same table. */
export const V4_KOLOMMEN: Record<string, { titel: string; groep?: string }> = {
 "codes_en_namen_van_gemeenten_code": {
  "titel": "Code",
  "groep": "Codes en namen van gemeenten"
 },
 "codes_en_namen_van_gemeenten_naam": {
  "titel": "Naam",
  "groep": "Codes en namen van gemeenten"
 },
 "sortering_naam": {
  "titel": "Sortering naam",
  "groep": "Codes en namen van gemeenten"
 },
 "arrondissementen_rechtsgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Arrondissementen (rechtsgebieden)"
 },
 "arrondissementen_rechtsgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Arrondissementen (rechtsgebieden)"
 },
 "corop_gebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-gebieden"
 },
 "corop_gebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-gebieden"
 },
 "corop_subgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-subgebieden"
 },
 "corop_subgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-subgebieden"
 },
 "corop_plusgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-plusgebieden"
 },
 "corop_plusgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › COROP-plusgebieden"
 },
 "ggd_regio_s_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › GGD-regio's"
 },
 "ggd_regio_s_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › GGD-regio's"
 },
 "kamer_van_koophandel_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Kamer van Koophandel"
 },
 "kamer_van_koophandel_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Kamer van Koophandel"
 },
 "landbouwgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landbouwgebieden"
 },
 "landbouwgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landbouwgebieden"
 },
 "landbouwgebieden_groepen_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landbouwgebieden (groepen)"
 },
 "landbouwgebieden_groepen_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landbouwgebieden (groepen)"
 },
 "landsdelen_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landsdelen"
 },
 "landsdelen_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Landsdelen"
 },
 "nuts1_gebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS1-gebieden"
 },
 "nuts1_gebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS1-gebieden"
 },
 "nuts2_gebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS2-gebieden"
 },
 "nuts2_gebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS2-gebieden"
 },
 "nuts3_gebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS3-gebieden"
 },
 "nuts3_gebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › NUTS3-gebieden"
 },
 "politie_regionale_eenheden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Politie Regionale eenheden"
 },
 "politie_regionale_eenheden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Politie Regionale eenheden"
 },
 "provincies_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Provincies"
 },
 "provincies_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Provincies"
 },
 "ressorten_rechtsgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Ressorten (rechtsgebieden)"
 },
 "ressorten_rechtsgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Ressorten (rechtsgebieden)"
 },
 "rpa_gebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › RPA-gebieden"
 },
 "rpa_gebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › RPA-gebieden"
 },
 "toeristengebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Toeristengebieden"
 },
 "toeristengebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Toeristengebieden"
 },
 "veiligheidsregio_s_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Veiligheidsregio's"
 },
 "veiligheidsregio_s_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Veiligheidsregio's"
 },
 "wgr_samenwerkingsgebieden_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Wgr-samenwerkingsgebieden"
 },
 "wgr_samenwerkingsgebieden_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Wgr-samenwerkingsgebieden"
 },
 "zorgkantoorregio_s_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Zorgkantoorregio's"
 },
 "zorgkantoorregio_s_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Landelijk dekkende gebieden › Zorgkantoorregio's"
 },
 "grootstedelijke_agglomeraties_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Niet-landelijk dekkende gebieden › Grootstedelijke agglomeraties"
 },
 "grootstedelijke_agglomeraties_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Niet-landelijk dekkende gebieden › Grootstedelijke agglomeraties"
 },
 "stadsgewesten_code": {
  "titel": "Code",
  "groep": "Lokaliseringen van gemeenten › Niet-landelijk dekkende gebieden › Stadsgewesten"
 },
 "stadsgewesten_naam": {
  "titel": "Naam",
  "groep": "Lokaliseringen van gemeenten › Niet-landelijk dekkende gebieden › Stadsgewesten"
 },
 "gemeentegrootte_code": {
  "titel": "Code",
  "groep": "Grootte en stedelijkheid van gemeenten › Gemeentegrootte"
 },
 "gemeentegrootte_omschrijving": {
  "titel": "Omschrijving",
  "groep": "Grootte en stedelijkheid van gemeenten › Gemeentegrootte"
 },
 "stedelijkheid_code": {
  "titel": "Code",
  "groep": "Grootte en stedelijkheid van gemeenten › Stedelijkheid"
 },
 "stedelijkheid_omschrijving": {
  "titel": "Omschrijving",
  "groep": "Grootte en stedelijkheid van gemeenten › Stedelijkheid"
 },
 "inwonertal": {
  "titel": "Inwonertal",
  "groep": "Statistische gegevens"
 },
 "omgevingsadressendichtheid": {
  "titel": "Omgevingsadressendichtheid",
  "groep": "Statistische gegevens"
 }
};

export const V4_ROWS: Record<string, string | number | null>[] = [
 {
  "RegioS": "GM1680",
  "RegioS_titel": "Aa en Hunze",
  "codes_en_namen_van_gemeenten_code": "GM1680",
  "codes_en_namen_van_gemeenten_naam": "Aa en Hunze",
  "sortering_naam": "Aa en Hunze",
  "arrondissementen_rechtsgebieden_code": "AR19",
  "arrondissementen_rechtsgebieden_naam": "Assen",
  "corop_gebieden_code": "CR07",
  "corop_gebieden_naam": "Noord-Drenthe",
  "corop_subgebieden_code": "CS070",
  "corop_subgebieden_naam": "Noord-Drenthe",
  "corop_plusgebieden_code": "CP0700",
  "corop_plusgebieden_naam": "Noord-Drenthe",
  "ggd_regio_s_code": "GG0706",
  "ggd_regio_s_naam": "GGD Drenthe",
  "kamer_van_koophandel_code": "KK01",
  "kamer_van_koophandel_naam": "Noord-Nederland",
  "landbouwgebieden_code": "LB2205",
  "landbouwgebieden_naam": "Drentse Veenkoloniën en Hondsrug",
  "landbouwgebieden_groepen_code": "LG02",
  "landbouwgebieden_groepen_naam": "Veenkoloniën en Oldambt",
  "landsdelen_code": "LD01",
  "landsdelen_naam": "Noord-Nederland",
  "nuts1_gebieden_code": "NENL1",
  "nuts1_gebieden_naam": "Noord-Nederland",
  "nuts2_gebieden_code": "NTNL13",
  "nuts2_gebieden_naam": "Drenthe",
  "nuts3_gebieden_code": "NDNL131",
  "nuts3_gebieden_naam": "Noord-Drenthe",
  "politie_regionale_eenheden_code": "RE01",
  "politie_regionale_eenheden_naam": "Noord-Nederland",
  "provincies_code": "PV22",
  "provincies_naam": "Drenthe",
  "ressorten_rechtsgebieden_code": "RT05",
  "ressorten_rechtsgebieden_naam": "Leeuwarden",
  "rpa_gebieden_code": "RP03",
  "rpa_gebieden_naam": "Centraal-Groningen",
  "toeristengebieden_code": "TR12",
  "toeristengebieden_naam": "Groningse, Friese en Drentse Zandgronden",
  "veiligheidsregio_s_code": "VR03",
  "veiligheidsregio_s_naam": "Drenthe",
  "wgr_samenwerkingsgebieden_code": "WG07",
  "wgr_samenwerkingsgebieden_naam": "Noord- en Midden-Drenthe",
  "zorgkantoorregio_s_code": "ZK06",
  "zorgkantoorregio_s_naam": "Drenthe",
  "grootstedelijke_agglomeraties_code": "GA00",
  "grootstedelijke_agglomeraties_naam": "Niet van toepassing",
  "stadsgewesten_code": "SG00",
  "stadsgewesten_naam": "Niet van toepassing",
  "gemeentegrootte_code": "4",
  "gemeentegrootte_omschrijving": "20 000 tot 50 000 inwoners",
  "stedelijkheid_code": "5",
  "stedelijkheid_omschrijving": "Niet stedelijk",
  "inwonertal": 25541,
  "omgevingsadressendichtheid": 259
 },
 {
  "RegioS": "GM0738",
  "RegioS_titel": "Aalburg",
  "codes_en_namen_van_gemeenten_code": "GM0738",
  "codes_en_namen_van_gemeenten_naam": "Aalburg",
  "sortering_naam": "Aalburg",
  "arrondissementen_rechtsgebieden_code": "AR02",
  "arrondissementen_rechtsgebieden_naam": "Breda",
  "corop_gebieden_code": "CR34",
  "corop_gebieden_naam": "Midden-Noord-Brabant",
  "corop_subgebieden_code": "CS340",
  "corop_subgebieden_naam": "Midden-Noord-Brabant",
  "corop_plusgebieden_code": "CP3400",
  "corop_plusgebieden_naam": "Midden-Noord-Brabant",
  "ggd_regio_s_code": "GG5206",
  "ggd_regio_s_naam": "GGD West-Brabant",
  "kamer_van_koophandel_code": "KK17",
  "kamer_van_koophandel_naam": "Brabant",
  "landbouwgebieden_code": "LB3004",
  "landbouwgebieden_naam": "Oostelijke Langstraat",
  "landbouwgebieden_groepen_code": "LG10",
  "landbouwgebieden_groepen_naam": "Rivierengebied",
  "landsdelen_code": "LD04",
  "landsdelen_naam": "Zuid-Nederland",
  "nuts1_gebieden_code": "NENL4",
  "nuts1_gebieden_naam": "Zuid-Nederland",
  "nuts2_gebieden_code": "NTNL41",
  "nuts2_gebieden_naam": "Noord-Brabant",
  "nuts3_gebieden_code": "NDNL412",
  "nuts3_gebieden_naam": "Midden-Noord-Brabant",
  "politie_regionale_eenheden_code": "RE08",
  "politie_regionale_eenheden_naam": "Zeeland - West-Brabant",
  "provincies_code": "PV30",
  "provincies_naam": "Noord-Brabant",
  "ressorten_rechtsgebieden_code": "RT01",
  "ressorten_rechtsgebieden_naam": "'s-Hertogenbosch",
  "rpa_gebieden_code": "RP25",
  "rpa_gebieden_naam": "West-Brabant",
  "toeristengebieden_code": "TR13",
  "toeristengebieden_naam": "West- en Midden-Brabant",
  "veiligheidsregio_s_code": "VR20",
  "veiligheidsregio_s_naam": "Midden- en West-Brabant",
  "wgr_samenwerkingsgebieden_code": "WG35",
  "wgr_samenwerkingsgebieden_naam": "Midden-Brabant",
  "zorgkantoorregio_s_code": "ZK25",
  "zorgkantoorregio_s_naam": "West-Brabant",
  "grootstedelijke_agglomeraties_code": "GA00",
  "grootstedelijke_agglomeraties_naam": "Niet van toepassing",
  "stadsgewesten_code": "SG00",
  "stadsgewesten_naam": "Niet van toepassing",
  "gemeentegrootte_code": "3",
  "gemeentegrootte_omschrijving": "10 000 tot 20 000 inwoners",
  "stedelijkheid_code": "5",
  "stedelijkheid_omschrijving": "Niet stedelijk",
  "inwonertal": 12774,
  "omgevingsadressendichtheid": 339
 }
];
