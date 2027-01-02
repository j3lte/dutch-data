// The objects of findings.md as fake replies: the split of 3512HJ 28 in Utrecht, and around it what a call reads.
import { fixture } from "./fixtures.ts";
import { atAddress, embedded, inPand, lvc, num, opr, pand, square, vbo, type Doc, type Fake } from "./world.ts";

export const OLD = "0344010000063882";
export const NEW = "0344010000192352";
export const NEW_NUM = "0344200000195478";
export const OLD_NUM = "0344200000142542";
export const PAND = "0344100000041519";
export const STREET = "0344300000001713";

export const DOC: Doc = {
  weergavenaam: "Voorbeeldstraat 28, 3512HJ Utrecht",
  type: "adres",
  huisnummer: 28,
  postcode: "3512HJ",
  straatnaam: "Voorbeeldstraat",
  woonplaatsnaam: "Utrecht",
  nummeraanduiding_id: NEW_NUM,
  adresseerbaarobject_id: NEW,
};

const oldBefore = vbo(OLD, "Verblijfsobject in gebruik", { begin: "2010-06-10", end: "2020-07-10", area: 308, pand: PAND, adres: OLD_NUM });
const newBefore = vbo(NEW, "Verblijfsobject gevormd", { begin: "2019-02-04", end: "2020-07-10", area: 62, pand: PAND, adres: NEW_NUM, versie: 1, reg: "2019-02-05" });
const newNow = vbo(NEW, "Verblijfsobject in gebruik", { begin: "2020-07-10", area: 62, pand: PAND, adres: NEW_NUM, versie: 2, doc: "PV_BAG_2020_0165", reg: "2020-07-10" });
const newNumber = num(NEW_NUM, "Naamgeving uitgegeven", { begin: "2019-02-04", street: STREET });
const oldNumber = num(OLD_NUM, "Naamgeving uitgegeven", { begin: "2009-06-24", end: "2020-07-10", street: STREET });

/** The other four homes as they were the day before the split: planned. */
const PLANNED = [99, 53, 54, 69].map((area, i) => inPand(vbo(`034401000019235${i + 3}`, "Verblijfsobject gevormd", { begin: "2019-02-04", end: "2020-07-10", area, pand: PAND })));

export function split(): Fake {
  return {
    pdok: () => [DOC],
    bag: {
      [`verblijfsobjecten/${NEW}/lvc`]: lvc(newBefore, newNow),
      [`verblijfsobjecten/${OLD}/lvc`]: fixture("lvc-vbo-split"),
      [`panden/${PAND}/lvc`]: lvc(pand(PAND, "Pand in gebruik", { begin: "2010-06-10", year: 1890, geometry: square(137_000, 456_000) })),
      [`nummeraanduidingen/${NEW_NUM}/lvc`]: lvc(newNumber),
      [`nummeraanduidingen/${OLD_NUM}/lvc`]: fixture("lvc-num"),
      [`openbareruimten/${STREET}/lvc`]: lvc(opr(STREET, "Voorbeeldstraat", { begin: "1990-01-01" })),
      [`verblijfsobjecten?pandIdentificatie=${PAND}&geldigOp=2020-07-10&expand=heeftAlsHoofdAdres&pageSize=100`]: fixture("pand-split"),
      [`verblijfsobjecten?pandIdentificatie=${PAND}&geldigOp=2020-07-09&expand=heeftAlsHoofdAdres&pageSize=100`]: embedded("verblijfsobjecten", [inPand(oldBefore, oldNumber), inPand(newBefore, newNumber), ...PLANNED]),
      "nummeraanduidingen?postcode=3512HJ&huisnummer=28&geldigOp=2019-06-01&pageSize=100": embedded("nummeraanduidingen", [newNumber, oldNumber]),
      [`adresseerbareobjecten?nummeraanduidingIdentificatie=${OLD_NUM}&geldigOp=2019-06-01`]: atAddress(oldBefore),
    },
  };
}
