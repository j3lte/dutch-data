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
  "surname of three words": ["Voorbeeld Ho Foek"],
};

const ORGANISATIONS: Record<string, string[]> = {
  "public bodies": ["Rijkswaterstaat", "Gemeente Utrecht", "Provincie Zeeland", "Provinsje Fryslân", "Waterschap Vechtstromen", "Wetterskip Fryslân", "Nationaal Archief", "NATIONAAL ARCHIEF", "Raad voor de Rechtspraak", "Metropoolregio Rotterdam Den Haag", "Immigratie- en Naturalisatiedienst", "Omgevingsdienst Groningen", "GGD Drenthe", "UWV AMSTERDAM"],
  "education and care": ["Universiteit Utrecht", "Van Swinden Laboratorium", "Mondzorg Voorbeeld", "Apotheek Groen", "Diakonessenhuis Utrecht", "Dr. A. Voorbeeldschool", "Ver. voor Chr. Schoolond. te Staphorst", "Sticht. Christel. Basisonderw. te Helmond"],
  "legal forms": ["Voorbeeld Vastgoed BV", "Jansen B.V.", "Jansen B.V. te Ede", "J. Jansen B.V.", "Voorbeeld & Zonen V.O.F.", "Capital I B.V.", "Voorbeeld N.V.", "Voorbeeld GmbH", "Fa. J. Voorbeeld"],
  "trade names": ["Bakkerij J. Voorbeeld", "Autobedrijf Voorbeeld", "Taxibedrijf Jan Voorbeeld", "Voorbeeld B.V. h.o.d.n. Jan Voorbeeld"],
  "associations and clubs": ["Stichting FCB Dienstverlenen in", "Vereniging Eigen Huis", "Tennisclub Lonneker", "Beugelclub Meijel", "RKVV Dorst", "R.K.V.V. Velsen", "SV Zwaluw", "FC de Bilt", "T.C. \"De Maaier\"", "Forum voor Democratie", "VVD Amsterdam"],
  "names with other signs of an organisation": ["TNO Delft", "Perron 22 Enschede", "MatZwart Ontwerp", "bol.com Utrecht", "'t Regthuys", "Danish Refugee Council"],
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
  // a doubtful name is hidden on purpose: these are organisations that a person's name could be
  test.each(["De Vries", "S.V. Marvilde", "N.V. Voorbeeld"])("doubtful, so hidden: %s", (name) => {
    expect(looksLikePerson(name)).toBe(true);
  });
});
