import { describe, expect, test } from "bun:test";
import { looksLikePerson } from "../../../src/sources/rijksfin/privacy.ts";

// Every person here is made up: common given names and surnames, never a name taken from the source data.
const PERSONS: Record<string, string[]> = {
  "given name and surname, any case or order": ["Jan Voorbeeld", "jan voorbeeld", "JAN VOORBEELD", "DE VRIES JAN", "de vries jan", "Voorbeeld, Jan", "van den berg jan en marie"],
  "unusual names without a known part": ["Xandrine Quellhorst", "Tjibbe Wemerstra", "Zofia Wójcikówna", "Søren Ødegård", "Oğuz Şahinbaş", "Nguyễn Thị Ánh"],
  "one to five initials": ["J. Voorbeeld", "J.P. Voorbeeld", "J.P.M. Voorbeeld", "J.P.M.A. van der Voorbeeld", "J.P.M.A.C. Voorbeeld", "J P M Voorbeeld", "J.P.Voorbeeld", "J.P.M.de Voorbeeld", "Voorbeeld J.P.M.", "Voorbeeld, J.P."],
  "initials without dots": ["J Voorbeeld", "JP Voorbeeld", "JPM Voorbeeld", "JP van der Voorbeeld"],
  "initials that spell a legal form or a club": ["S.A. Voorbeeld", "A.S. de Voorbeeld", "C.V. Voorbeeld", "B.V. Voorbeeld", "S.V. Voorbeeld", "F.C. Voorbeeld", "A.B. Voorbeeld", "Co Voorbeeld", "Ab Voorbeeld"],
  "abbreviated given names": ["Joh. Voorbeeld", "Chr. Voorbeeld", "Th.J. Voorbeeld"],
  "surnames that hold an organisation word": [
    "Jan Bouwman", "Piet Timmerman", "Kees Schilders", "Anna Schoolmeester", "Tom Bankert", "Lisa van Winkel", "Eva Boerwinkel", "Bram de Raad", "Sara Conraad", "Henk van der Kerk",
    "Els Huizenga", "Jan van Holland", "Sanne Hollander", "Daan Rijks", "Koen van den Bouwhuijsen", "Ans Zorgdrager", "Ruud Tennissen", "Mo Caferoglu", "Jan van de Kasteele", "Piet van 't Hof",
    "Xandrine van der Molen", "Xandrine van 't Hof", "Xandrine van de Water", "Xandrine Bouwmeester", "Xandrine Boerwinkel",
  ],
  "forms of address and families": ["Dhr. J. Voorbeeld", "Mevr. Voorbeeld", "dr. Voorbeeld", "Fam. Voorbeeld", "Erven J. Voorbeeld"],
  "couples": ["Jan en Marie de Voorbeeld", "Jan & Marie Voorbeeld", "J. Voorbeeld en M. de Wit", "J. Voorbeeld/M. de Wit", "J.W. van der Voorbeeld en M.A. van den Berg"],
  "a date, a note or a trade name behind a person": ["Jan Voorbeeld 1961", "Xandrine Voorbeeld 12-3-1961", "J. Voorbeeld (eenmanszaak)", "J. Voorbeeld h.o.d.n. Bakkerij Voorbeeld", "J.P. Voorbeeld t.h.o.d.n. Voorbeeld B.V.", "Jan Voorbeeld h/o Autobedrijf Voorbeeld"],
  "capitals behind the name, or four in front": ["Quellhorst JH", "Wemerstra, JP", "Quellhorst Xandrine JP", "JPMA Quellhorst", "MJWA van der Quellhorst"],
  "initials that look like a dotted legal form": ["Mevr. B.V. Quellhorst", "Dr. N.V. Quellhorst", "Quellhorst, J.B.V.", "Quellhorst A.N.V.", "Quellhorst A. B.V.", "Quellhorst, B.V.", "Th.B.V. Quellhorst", "BV Quellhorst"],
  "characters the source mangles": ["Xandrine Muñoz".normalize("NFD"), "Xandrine Mu\uFFFDoz", "Xandrine Mu?oz", "Xandrine Quellhorst\u2013Wemerstra", "Xandrine Quellhorst\u2011Wemerstra", "Xandrine [Quellhorst]", "Xandrine Quellhorst*", "Xan\u200Bdrine Quellhorst", "xandrine.quellhorst", "Xandrine_Quellhorst"],
  "glued surname prefixes": ["Xandrine VanderMeer", "Xandrine TerBraak", "Xandrine AlHassan", "Xandrine FitzGerald", "Xandrine McDonald"],
  "a surname that is also a common word or abbreviation": ["Xandrine Park", "Xandrine Kerk", "Xandrine Green", "Xandrine Bond", "Xandrine Ong", "Xandrine Has", "Xandrine van het Hof", "Per Quellhorst", "de heer Kerk", "J. Schrijver"],
  "a nickname, number, title or status": ["'t Hoen Xandrine", "Xandrine \"Xan\" Quellhorst", "Xandrine Quellhorst 12", "Xandrine Quellhorst ZZP", "Xandrine Quellhorst (ZZP)", "Xandrine Quellhorst PhD", "Xandrine Quellhorst RA"],
  "a trade name in brackets or a profession behind it": ["J. Quellhorst (h.o.d.n. Bakkerij Voorbeeld)", "J. Quellhorst, huisarts", "J.P. Quellhorst tandarts", "Xandrine Quellhorst adviseur zorg en"],
  "a second name behind the person": ["Xandrine Quellhorst | Bakkerij", "J. Quellhorst (Bakkerij Zon)", "Jan Quellhorst, Universiteit Leiden", "J. Quellhorst p/a Universiteit Utrecht", "J. Quellhorst, onderzoeker", "Huisarts J. Quellhorst", "J. Quellhorst, Erasmus MC", "Jan Quellhorst (Rode Kruis)", "J. Quellhorst t.a.v. Gemeente Ede", "Voorbeeld t.a.v. J. Quellhorst", "Voorbeeld p/a J. Quellhorst", "J. Quellhorst, Stichting voor"],
  "quotes, a list number, a postcode or years around it": ["\"Xandrine Quellhorst\"", "\u2018Xandrine\u2019 Quellhorst", "1. Xandrine Quellhorst", "Xandrine Quellhorst 1234AB", "Xandrine Quellhorst 2019-2020"],
  "more surnames that look like something else": ["Xandrine Sas", "Xandrine Raad", "Xandrine UitdenBoogaard"],
  "surname of three words": ["Voorbeeld Ho Foek"],
};

const ORGANISATIONS: Record<string, string[]> = {
  "public bodies": ["Rijkswaterstaat", "Gemeente Utrecht", "Provincie Zeeland", "Provinsje Fryslân", "Waterschap Vechtstromen", "Wetterskip Fryslân", "Nationaal Archief", "NATIONAAL ARCHIEF", "Raad voor de Rechtspraak", "Metropoolregio Rotterdam Den Haag", "Immigratie- en Naturalisatiedienst", "Omgevingsdienst Groningen", "GGD Drenthe", "UWV AMSTERDAM"],
  "education and care": ["Universiteit Utrecht", "Van Swinden Laboratorium", "Mondzorg Voorbeeld", "Apotheek Groen", "Diakonessenhuis Utrecht", "Dr. A. Voorbeeldschool", "Ver. voor Chr. Schoolond. te Staphorst", "Sticht. Christel. Basisonderw. te Helmond"],
  "legal forms": ["Voorbeeld Vastgoed BV", "Jansen B.V.", "Jansen B.V. te Ede", "J. Jansen B.V.", "Voorbeeld & Zonen V.O.F.", "Capital I B.V.", "Voorbeeld N.V.", "Voorbeeld GmbH", "Voorbeeld! B.V.", "J&M B.V.", "M.N.T. B.V.", "Voorbeeld B. V.", "Fa. J. Voorbeeld", "Jan Voorbeeld Makelaar B.V."],
  "trade names": ["Bakkerij J. Voorbeeld", "Autobedrijf Voorbeeld", "Taxibedrijf Jan Voorbeeld", "Voorbeeld B.V. h.o.d.n. Jan Voorbeeld"],
  "associations and clubs": ["Stichting FCB Dienstverlenen in", "Vereniging Eigen Huis", "Tennisclub Voorbeeld", "RKVV Voorbeeld", "R.K.V.V. Voorbeeld", "SV Voorbeeld", "FC Voorbeeld", "T.C. \"De Voorbeelden\"", "Forum voor Democratie", "VVD Amsterdam"],
  "names with other signs of an organisation": ["TNO Delft", "Loods 22 Voorbeeld", "KlimZicht Ontwerp", "bol.com Utrecht", "'t Regthuys", "Danish Refugee Council", "Het Goede Voorbeeld", "Dienst Voorbeeld (DVB)", "NOC*NSF", "Rode Kruis", "Leger des Heils"],
  "known names with the shape of a person's": ["Oxfam Novib", "Tata Steel", "Max Havelaar", "Pax Christi", "Terre des Hommes", "War Child", "ING Bank", "BNG Bank", "NWB Bank", "Zilveren Kruis", "Eerste Kamer", "Tweede Kamer", "Algemene Rekenkamer", "Erasmus MC", "Per Saldo", "Kennisland", "Sociaal-Economische Raad (SER)"],
  "a comma, bracket or quotes in an organisation's name": ["J. Voorbeeld, Transport en Verhuur B.V.", "V.V. Voorbeeld (Voetbalvereniging Voorbeeld)", "'De Voorbeelden'", "Jan Leren, Stichting voor", "Erasmus MC (Rotterdam)", "ING Bank, Amsterdam", "Max Havelaar, Stichting", "N.V. VBD, Investerings- en Ontwikkelingsmaatschappij", "Huisartsenpraktijk J. Voorbeeld"],
  "the source's own anonymous rows": ["Geanonimiseerde ontvanger(s) van Leningen voor Rentedragende lening (NR)"],
  "single words and nothing": ["Eneco", "Voorbeeld", "", "   "],
};

describe("looksLikePerson", () => {
  for (const [group, names] of Object.entries(PERSONS)) {
    test.each(names)(`person, ${group}: %s`, (name) => {
      expect(looksLikePerson(name)).toBe(true);
    });
  }
  for (const [group, names] of Object.entries(ORGANISATIONS)) {
    test.each(names)(`organisation, ${group}: %s`, (name) => {
      expect(looksLikePerson(name)).toBe(false);
    });
  }
  // runs of spaces, commas and brackets: a verdict does not depend on how many there are
  const run = (c: string) => c.repeat(500);
  test.each([
    [`Jan${run(" ")}Voorbeeld`, true],
    [`J. Voorbeeld${run(" ")}h.o.d.n. Bakkerij`, true],
    [`J. Voorbeeld${run(",")} huisarts`, true],
    [`J. Voorbeeld${run("(")}1961`, true],
    [`Jan Voorbeeld${run(" ,(")}1234 AB`, true],
    [`Jansen,${run(" ")}B.V.`, false],
    [`Jansen${run(" ")}B.V.`, false],
    [`Voorbeeld${run(" ")}(Voetbalvereniging)`, false],
  ])("long runs: %#", (name, person) => {
    expect(looksLikePerson(name)).toBe(person);
  });
  // a doubtful name is hidden on purpose: these are organisations that a person's name could be
  test.each(["De Vries", "S.V. Voorbeeldveld", "N.V. Voorbeeld"])("doubtful, so hidden: %s", (name) => {
    expect(looksLikePerson(name)).toBe(true);
  });
});
