// Filter/agg parsing, query building per protocol, CSV parsing and the client-side engine (no network).
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { arcgisWhere } from "../../../src/sources/overheid/arcgis.ts";
import { authorityFq, buildFq } from "../../../src/sources/overheid/catalog.ts";
import { createLineSplitter, MAX_LINE, sniffDelimiter, splitCsvLine } from "../../../src/sources/overheid/csv.ts";
import { parseParams } from "../../../src/sources/overheid/handlers.ts";
import { cql2 } from "../../../src/sources/overheid/ogc.ts";
import { socrataUrl } from "../../../src/sources/overheid/socrata.ts";
import { boundJson, boundRows, uniformRows } from "../../../src/lib/output.ts";
import {
  type Agg,
  condFilter,
  createSink,
  localQuery,
  matches,
  type Order,
  parseAgg,
  parseCond,
  parseFilters,
  parseOrder,
  sortRows,
  type Spec,
} from "../../../src/sources/overheid/spec.ts";
import { fesFilter } from "../../../src/sources/overheid/wfs.ts";

const FT = "http://publications.europa.eu/resource/authority/file-type/";
function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}
function dec(u: string): string {
  return decodeURIComponent(u.replace(/\+/g, " "));
}

describe("filter / agg / order parsing", () => {
  test.each([
    ["kenteken=AB12CD", { veld: "kenteken", op: "=", waarde: "AB12CD" }],
    ["Totaal van=Jaar, Maand", { veld: "Totaal van", op: "=", waarde: "Jaar, Maand" }],
    ["datum>=20250101", { veld: "datum", op: ">=", waarde: "20250101" }],
    ["naam~berg", { veld: "naam", op: "~", waarde: "berg" }],
    ["x!=1", { veld: "x", op: "!=", waarde: "1" }],
    ["n < 5", { veld: "n", op: "<", waarde: "5" }],
  ])("parseCond(%s)", (s, want) => {
    expect(parseCond(s)).toEqual(want as never);
  });
  test("a filter without operator is a ToolInputError with a hint", () => {
    expect(() => parseCond("geenfilter")).toThrow(ToolInputError);
    try {
      parseCond("geenfilter");
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("veld=waarde");
    }
  });
  test("parseCond: spaces around the parts, an empty value, and what is no condition", () => {
    for (const s of ["=x", " =x", " ", `${" ".repeat(2000)}a`, "a=x\ny"]) expect(() => parseCond(s)).toThrow(ToolInputError);
    expect(parseCond(" a b  >=  c d ")).toEqual({ veld: "a b", op: ">=", waarde: "c d " });
    expect(parseCond("a= ")).toEqual({ veld: "a", op: "=", waarde: "" });
  });
  test("parseFilters glues back a value the CLI split on its comma", () => {
    expect(parseFilters(["Totaal van=Jaar", "Land van herkomst", "n>5"])).toEqual([
      { veld: "Totaal van", op: "=", waarde: "Jaar, Land van herkomst" },
      { veld: "n", op: ">", waarde: "5" },
    ]);
    expect(() => parseFilters(["geenfilter"])).toThrow(ToolInputError);
    expect(parseFilters(undefined)).toEqual([]);
  });
  test("parseAgg / parseOrder", () => {
    expect(parseAgg("sum:aantal")).toEqual({ fn: "sum", veld: "aantal" });
    expect(parseAgg("count")).toEqual({ fn: "count" });
    expect(parseAgg(undefined)).toBeUndefined();
    expect(() => parseAgg("sum")).toThrow(ToolInputError);
    expect(() => parseAgg("median:x")).toThrow(ToolInputError);
    expect(parseOrder("Aantal ontvangen in opvang desc")).toEqual({ veld: "Aantal ontvangen in opvang", desc: true });
    expect(parseOrder("naam")).toEqual({ veld: "naam", desc: false });
    expect(parseOrder("naam ASC")).toEqual({ veld: "naam", desc: false });
    expect(parseOrder(" a  b \t desc ")).toEqual({ veld: "a  b", desc: true });
    expect(parseOrder("desc")).toEqual({ veld: "desc", desc: false });
    expect(parseOrder("a\nb desc")).toEqual({ veld: "a\nb", desc: true });
  });
  test.each<[string, string, Agg | undefined, string[] | undefined, Order | undefined]>([
    ["count with a count agg", "count", { fn: "count" }, ["kleur"], { veld: "aantal", desc: false }],
    ["count desc, any case", "Count DESC", { fn: "count" }, ["kleur"], { veld: "aantal", desc: true }],
    ["count without agg but grouped (count is the default)", "count desc", undefined, ["kleur"], { veld: "aantal", desc: true }],
    ["count as a group column stays a field", "count desc", { fn: "count" }, ["count"], { veld: "count", desc: true }],
    ["count with a sum agg stays a field", "count", { fn: "sum", veld: "x" }, ["kleur"], { veld: "count", desc: false }],
    ["count without group stays a field", "count", { fn: "count" }, undefined, { veld: "count", desc: false }],
  ])("order %s means aantal", (_, text, agg, group, expected) => {
    expect(parseOrder(text, agg, group)).toEqual(expected);
  });
  test("ckan params: query string or space separated, values keep spaces and commas", () => {
    expect(parseParams("q=open data&rows=5&fl=name,title")).toEqual({ q: "open data", rows: "5", fl: "name,title" });
    expect(parseParams("q=luchtkwaliteit rows=1 fl=name")).toEqual({ q: "luchtkwaliteit", rows: "1", fl: "name" });
    expect(parseParams('facet.field=["organization"]&rows=0')).toEqual({ "facet.field": '["organization"]', rows: "0" });
    expect(parseParams(undefined)).toEqual({});
    expect(() => parseParams("zonderwaarde")).toThrow(ToolInputError);
    // values are URL-decoded like a query string (%20 and + = space); stray % stays
    expect(parseParams("q=a%20b&fq=authority%3A(*Kiesraad*)&x=50%")).toEqual({ q: "a b", fq: "authority:(*Kiesraad*)", x: "50%" });
    expect(parseParams("q=lucht+kwaliteit&fl=name,title")).toEqual({ q: "lucht kwaliteit", fl: "name,title" });
  });
});

describe("catalog fq", () => {
  test("filters → Solr fq", () => {
    expect(buildFq({ org: "kiesraad", thema: "Openbare orde", formaat: ["csv", "wfs"], hvd: true })).toBe(
      `organization:"kiesraad" AND theme:(openbare AND orde) AND res_format:("${FT}CSV" OR "${FT}WFS_SRVC") AND high_value:true`,
    );
    expect(buildFq({ sinds: "2026-01-01" })).toBe("metadata_modified:[2026-01-01T00:00:00Z TO *]");
    expect(buildFq({ open: true, basis: true })).toBe(
      'basis_register:true AND access_rights:"http://publications.europa.eu/resource/authority/access-right/PUBLIC"',
    );
    // authority is an untokenized, case-sensitive URI: plain words matched nothing (live: 0 vs 39 for Kiesraad)
    expect(buildFq({ auteur: "Kiesraad" })).toBe("authority:((*kiesraad* OR *Kiesraad* OR *KIESRAAD*))");
    expect(authorityFq(["utrecht", "gemeente"])).toBe(
      "authority:((*utrecht* OR *Utrecht* OR *UTRECHT*) AND (*gemeente* OR *Gemeente* OR *GEMEENTE*))",
    );
    expect(authorityFq(["rdw"])).toContain("*RDW*");
    expect(authorityFq(["ijsselland"])).toContain("*IJsselland*");
    expect(buildFq({})).toBeUndefined();
  });
  test("org and format values are sanitised (no Solr syntax injection)", () => {
    expect(buildFq({ org: 'x" OR *:*' })).toBe("organization:xor**");
    expect(buildFq({ formaat: ['CSV") OR (x'] })).toBe(`res_format:("${FT}CSV_OR_X")`);
  });
});

describe("Socrata (SoQL)", () => {
  const ep = "https://opendata.rdw.nl/resource/m9d7-ebf2.json";
  test("filters, contains, count, group", () => {
    expect(dec(socrataUrl(ep, spec({ filters: [parseCond("kenteken=AB12CD")], select: ["merk"] })))).toBe(
      "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=merk&$limit=25&$where=(kenteken = 'AB12CD')",
    );
    expect(dec(socrataUrl(ep, spec({ filters: [parseCond("handelsbenaming~model y")], count: true })))).toBe(
      "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=count(*) as aantal&$where=(upper(handelsbenaming) like upper('%model y%'))",
    );
    expect(dec(socrataUrl(ep, spec({ group: ["merk"], agg: { fn: "avg", veld: "massa" }, limit: 3 })))).toContain(
      "$select=merk,avg(massa) as avg_massa&$group=merk&$order=avg_massa DESC&$limit=3",
    );
    expect(dec(socrataUrl(ep, spec({ group: ["merk"], order: { veld: "merk", desc: false }, offset: 10, where: "massa > 1000" })))).toBe(
      "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=merk,count(*) as aantal&$group=merk&$order=merk ASC&$limit=25&$offset=10&$where=(massa > 1000)",
    );
    expect(dec(socrataUrl("https://opendata.rdw.nl/api/views/vkij-7mwc", spec({ filters: [parseCond("x=O'Neil")] })))).toContain("x = 'O''Neil'");
    expect(() => socrataUrl("https://example.org/data.json", spec({}))).toThrow(ToolInputError);
    // LIKE wildcards in a ~ value are literal (backslash: SoQL runs on PostgreSQL; verified live on RDW)
    expect(dec(socrataUrl(ep, spec({ filters: [parseCond("handelsbenaming~50%_x\\")] })))).toContain("upper(handelsbenaming) like upper('%50\\%\\_x\\\\%')");
  });
  test.each([
    ["https://OPENDATA.RDW.NL/resource/M9D7-EBF2.json", "https://opendata.rdw.nl/resource/m9d7-ebf2.json"],
    ["https://Data.CityOfChicago.org/api/views/YDR8-5ENU", "https://data.cityofchicago.org/resource/ydr8-5enu.json"],
    ["https://data.example.org/resource/abcd-1234.json", "https://data.example.org/resource/abcd-1234.json"],
  ])("host and 4x4 id of %s are lower-cased, filter values keep their case", (endpoint, base) => {
    expect(dec(socrataUrl(endpoint, spec({ filters: [parseCond("kenteken=Ab12cD")] })))).toBe(`${base}?$limit=25&$where=(kenteken = 'Ab12cD')`);
  });
});

describe("ArcGIS / WFS / OGC filters", () => {
  test("ArcGIS SQL where", () => {
    expect(arcgisWhere(spec({}))).toBe("1=1");
    expect(
      arcgisWhere(spec({ filters: [parseCond("charging_points>=2"), parseCond("city=Hilversum"), parseCond("street~laan"), parseCond("x!=3")], where: "y IS NULL" })),
    ).toBe("charging_points >= 2 AND city = 'Hilversum' AND UPPER(street) LIKE '%LAAN%' AND x <> 3 AND (y IS NULL)");
    // ESCAPE only when the value has a wildcard character
    expect(arcgisWhere(spec({ filters: [parseCond("code~a_1%\\")] }))).toBe("UPPER(code) LIKE '%A\\_1\\%\\\\%' ESCAPE '\\'");
    expect(arcgisWhere(spec({ filters: [parseCond("code~a\\b")] }))).toBe("UPPER(code) LIKE '%A\\B%'");
  });
  test("FES 2.0 filter", () => {
    expect(fesFilter([])).toBeUndefined();
    const f = fesFilter([parseCond("naam=Utrecht"), parseCond("code~03")])!;
    expect(f).toContain(
      "<fes:And><fes:PropertyIsEqualTo><fes:ValueReference>naam</fes:ValueReference><fes:Literal>Utrecht</fes:Literal></fes:PropertyIsEqualTo>",
    );
    expect(f).toContain(
      '<fes:PropertyIsLike wildCard="*" singleChar="." escapeChar="!" matchCase="false"><fes:ValueReference>code</fes:ValueReference><fes:Literal>*03*</fes:Literal>',
    );
    expect(fesFilter([parseCond("a<b&c")])).toContain("<fes:Literal>b&amp;c</fes:Literal>");
    // wildCard *, singleChar . and escapeChar ! in a ~ value are escaped with !
    expect(fesFilter([parseCond("naam~St. Jan!*")])).toContain("<fes:Literal>*St!. Jan!!!**</fes:Literal>");
    expect(fesFilter([parseCond("n>=5")])).toBe(
      '<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0"><fes:PropertyIsGreaterThanOrEqualTo><fes:ValueReference>n</fes:ValueReference><fes:Literal>5</fes:Literal></fes:PropertyIsGreaterThanOrEqualTo></fes:Filter>',
    );
  });
  test("FES 2.0 filter with a bbox: BBOX inside the And (lat lon corners for the EPSG:4326 URN)", () => {
    const env =
      '<fes:BBOX><gml:Envelope xmlns:gml="http://www.opengis.net/gml/3.2" srsName="urn:ogc:def:crs:EPSG::4326">' +
      "<gml:lowerCorner>52 5</gml:lowerCorner><gml:upperCorner>52.2 5.2</gml:upperCorner></gml:Envelope></fes:BBOX>";
    const f = fesFilter([parseCond("naam=Utrecht")], [5, 52, 5.2, 52.2])!;
    expect(f).toContain("<fes:And><fes:PropertyIsEqualTo>");
    expect(f).toContain(env);
    expect(f.indexOf(env)).toBeGreaterThan(f.indexOf("PropertyIsEqualTo"));
    // no filters: the BBOX alone (a KVP bbox with the EPSG:4326 URN is read lat-first, so it is never sent as KVP)
    expect(fesFilter([], [5, 52, 5.2, 52.2])).toBe(`<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0">${env}</fes:Filter>`);
    expect(fesFilter([])).toBeUndefined();
  });
  test("CQL2-text", () => {
    expect(cql2([parseCond("naam~berg"), parseCond("code>=10"), parseCond("p!=Utrecht")], true)).toBe(
      "CASEI(naam) LIKE CASEI('%berg%') AND code >= 10 AND p <> 'Utrecht'",
    );
    expect(cql2([parseCond("naam~berg")], false)).toBe("naam LIKE '%berg%'");
  });
});

describe("CSV parsing", () => {
  test("delimiter sniffing and quoted fields", () => {
    expect(sniffDelimiter("a;b;c")).toBe(";");
    expect(sniffDelimiter("a,b")).toBe(",");
    expect(sniffDelimiter("a\tb\tc")).toBe("\t");
    expect(sniffDelimiter("abc")).toBe(",");
    expect(splitCsvLine('1;"Jaar; Maand";"zei ""hoi"""', ";")).toEqual(["1", "Jaar; Maand", 'zei "hoi"']);
    expect(splitCsvLine("", ",")).toEqual([""]);
    expect(splitCsvLine("a,", ",")).toEqual(["a", ""]);
    expect(splitCsvLine('"open,quote', ",")).toEqual(["open,quote"]);
    expect(splitCsvLine('a,"b,c",d,e', ",", 2)).toEqual(["a", "b,c"]);
    expect(splitCsvLine('"x"y,z', ",")).toEqual(["xy", "z"]);
  });
  test("line splitter: chunk boundaries, CRLF, quoted newlines, early stop", () => {
    const lines: string[] = [];
    const sp = createLineSplitter((l) => {
      lines.push(l);
      return false;
    });
    for (const chunk of ["a,b\r", "\n1,", '"x\ny"\n2', ",z"]) sp.push(chunk);
    sp.end();
    expect(lines).toEqual(["a,b", '1,"x\ny"', "2,z"]);
    const got: string[] = [];
    const stop = createLineSplitter((l) => {
      got.push(l);
      return got.length === 2;
    });
    expect(stop.push("1\n2\n3\n4\n")).toBe(true);
    expect(got).toEqual(["1", "2"]);
  });
  function split(chunks: string[], delimiter?: string): string[] {
    const lines: string[] = [];
    const sp = createLineSplitter((l) => {
      lines.push(l);
      return false;
    }, delimiter === undefined ? undefined : () => delimiter);
    for (const c of chunks) sp.push(c);
    sp.end();
    return lines;
  }
  test.each([
    ["stray quote in unquoted fields", ['1;buis;5" pijp\n2;a;b\n3;c;d\n4;klep;3" klep\n5;x;y'], ";", 5],
    ["stray quote, delimiter unknown (header)", ['id;naam;maat\n1;buis;5" pijp\n2;a;b\n'], undefined, 3],
    ["delimiter inside quotes", ['a;"b;c";d\ne;f;g\n'], ";", 2],
    ["escaped quote", ['a;"b""c";d\ne;f;g\n'], ";", 2],
    ["quoted newline", ['a;"line1\nline2";d\ne;f;g\n'], ";", 2],
    ["quoted newline split over chunks", ['a;"line1\n', 'line2";d\ne;f;g\n'], ";", 2],
    ["CRLF", ['a;b\r\n1;"x\r\ny"\r\n2;3\r\n'], ";", 3],
    ["no trailing newline", ['a;b\n1;"x\ny"'], ";", 2],
    ["quote closes then stray quote", ['1;"x"y"z;w\n2;a;b\n'], ";", 2],
    ["CR-only line ends", ["a;b\r1;2\r3;4\r"], ";", 3],
    ["CR-only, a CR inside quotes becomes LF in the field", ['a;b\r1;"x\ry"\r3;4'], ";", 3],
    ["CRLF split between chunks", ["a;b\r", "\n1;2\r\n", "3;4"], ";", 3],
    ["mixed CR, LF, CRLF", ["a;b\r1;2\n3;4\r\n5;6"], ";", 4],
    ["CR, empty chunk, LF inside quotes", ['a;"x\r', '', '\ny";b\n'], ";", 1],
    ["CR, empty chunk, LF as line end", ["a;b\r", "", "\n1;2\n"], ";", 2],
    ["BOM before a quoted first header cell", ['\uFEFF"a\nx";b\n1;2\n'], undefined, 2],
    ["quote after a tab delimiter", ['a\t"b\nc"\td\ne\tf\tg\n'], "\t", 2],
  ] as [string, string[], string | undefined, number][])("%s: %p logical lines", (_n, chunks, d, count) => {
    expect(split(chunks, d)).toHaveLength(count);
  });
  test("a line end spread over many tiny chunks gives the same lines", () => {
    const text = 'a;b\r\n1;"x\r\ny"\r2;3\n4;5';
    expect(split([...text], ";")).toEqual(split([text], ";"));
    expect(split([text], ";")).toEqual(["a;b", "1;\"x\ny\"", "2;3", "4;5"]);
  });
  test("CR | empty chunk | LF is one line end", () => {
    expect(split(['a;"x\r', "", '\ny";b\n'], ";")).toEqual(['a;"x\ny";b']);
    expect(split(["a;b\r", "", "\n1;2\n"], ";")).toEqual(["a;b", "1;2"]);
  });
  test("CRLF at the end of a chunk followed by a blank line inside quotes keeps the blank line", () => {
    expect(split(['a;"x\r\n', '\ny";b\n'], ";")).toEqual(['a;"x\n\ny";b']);
    expect(split(['a;"x\r\n\ny";b\n'], ";")).toEqual(['a;"x\n\ny";b']);
  });
  test.each([
    ['quoted CR LF LF', 'a;"x\r\n\ny";b\n1;2\n'],
    ["CR CR LF", "a;b\r\r\n1;2\r"],
    ["CR-only", "a;b\r1;2\r3;4"],
    ["CRLF", "a;b\r\n1;2\r\n3;4\r\n"],
    ["LF", "a;b\n1;2\n3;4\n"],
    ["embedded quotes", 'a;b\n1;"x""y";2\n"";z\n'],
    ["BOM and quoted header", '\uFEFF"a\nx";b\n1;2\n'],
    ["stray quote", '1;buis;5" pijp\n2;a;b\n3;"c\nd";e\n'],
    ["no trailing newline", 'a;b\n1;"x\ny"'],
    ["blank lines", "a;b\n\n\r\n1;2\n"],
  ] as [string, string][])("chunk boundaries do not change the lines: %s", (_n, text) => {
    for (const d of [";", undefined]) {
      const whole = split([text], d);
      for (let i = 0; i <= text.length; i++) {
        expect(split([text.slice(0, i), text.slice(i)], d)).toEqual(whole);
        expect(split([text.slice(0, i), "", text.slice(i)], d)).toEqual(whole);
      }
      expect(split([...text], d)).toEqual(whole);
    }
  });
  test("a stray quote keeps the quote in the cell", () => {
    const [, , , , row5] = split(['1;buis;5" pijp\n2;a;b\n3;c;d\n4;klep;3" klep\n5;x;y'], ";");
    expect(row5).toBe("5;x;y");
    expect(splitCsvLine('1;buis;5" pijp', ";")).toEqual(["1", "buis", '5" pijp']);
    expect(splitCsvLine('a;"b""c";d', ";")).toEqual(["a", 'b"c', "d"]);
  });
  test("an unterminated quoted field is cut at MAX_LINE: rows so far, flag set, nothing more held", () => {
    const lines: string[] = [];
    const sp = createLineSplitter((l) => {
      lines.push(l);
      return false;
    }, () => ";");
    expect(sp.push('a;b\n1;x\n2;"never closed\n')).toBe(false);
    expect(sp.unterminated).toBe(false);
    const filler = `${"z".repeat(1023)}\n`;
    let stopped = false;
    let pushed = 0;
    while (!stopped && pushed < MAX_LINE * 2) {
      stopped = sp.push(filler);
      pushed += filler.length;
    }
    expect(stopped).toBe(true);
    expect(pushed).toBeLessThanOrEqual(MAX_LINE + filler.length);
    expect(sp.unterminated).toBe(true);
    sp.end();
    expect(lines).toEqual(["a;b", "1;x"]);
  });
});

describe("client-side engine", () => {
  const rows = [
    { land: "Syrie", jaar: "2025", n: "100" },
    { land: "Eritrea", jaar: "2025", n: "40" },
    { land: "Syrie", jaar: "2024", n: "90" },
    { land: "Turkije", jaar: "2024", n: "" },
  ];
  test("matches: numeric vs text comparisons, case-insensitive", () => {
    expect(matches(rows[0]!, parseCond("n>50"))).toBe(true);
    expect(matches(rows[1]!, parseCond("n>50"))).toBe(false); // numeric, not "40" > "50" as text
    expect(matches(rows[0]!, parseCond("land=syrie"))).toBe(true);
    expect(matches(rows[2]!, parseCond("land~RI"))).toBe(true);
    expect(matches(rows[1]!, parseCond("land<Syrie"))).toBe(true); // Dutch collation
    expect(() => matches(rows[0]!, parseCond("bestaatniet=1"))).toThrow(/unknown field 'bestaatniet'/);
  });
  test.each(["constructor~function", "toString=x", "__proto__=x", "hasOwnProperty!=1", "valueOf>0"])(
    "%p: an Object.prototype name is an unknown field, not an inherited member",
    (f) => {
      const c = parseCond(f);
      const re = new RegExp(`unknown field '${c.veld}'`);
      expect(() => matches(rows[0]!, c)).toThrow(re);
      expect(() => localQuery(rows, spec({}), [c])).toThrow(re);
      expect(() => condFilter([c])(rows[0]!)).toThrow(re);
    },
  );
  test("group by an Object.prototype name is an unknown field; an own key of that name works", () => {
    expect(() => localQuery(rows, spec({ group: ["constructor"] }), [])).toThrow(/unknown field 'constructor'/);
    const own = [{ constructor: "a" }, { constructor: "b" }];
    expect(localQuery(own, spec({}), [parseCond("constructor=a")]).rijen).toEqual([{ constructor: "a" }]);
  });
  test("filter, group+sum, order, select, limit", () => {
    expect(localQuery(rows, spec({ group: ["land"], agg: { fn: "sum", veld: "n" } }), []).rijen).toEqual([
      { land: "Syrie", sum_n: 190 },
      { land: "Eritrea", sum_n: 40 },
      { land: "Turkije", sum_n: null },
    ]);
    const r = localQuery(rows, spec({ order: { veld: "n", desc: true }, select: ["land"], limit: 2 }), [parseCond("jaar=2025")]);
    expect(r).toEqual({ rijen: [{ land: "Syrie" }, { land: "Eritrea" }], totaal: 2 });
    expect(localQuery(rows, spec({ group: ["jaar"] }), []).rijen).toEqual([
      { jaar: "2025", aantal: 2 },
      { jaar: "2024", aantal: 2 },
    ]);
  });
  test("min/max/avg keep running values (no spread of big arrays); empty groups give null", () => {
    const many = Array.from({ length: 200_000 }, (_, i) => ({ g: i % 2 ? "a" : "b", v: String(i) }));
    const out = localQuery(many, spec({ group: ["g"], agg: { fn: "max", veld: "v" } }), []).rijen;
    expect(out).toEqual([
      { g: "a", max_v: 199_999 },
      { g: "b", max_v: 199_998 },
    ]);
    expect(localQuery(rows, spec({ group: ["land"], agg: { fn: "avg", veld: "n" }, order: { veld: "land", desc: false } }), []).rijen).toEqual([
      { land: "Eritrea", avg_n: 40 },
      { land: "Syrie", avg_n: 95 },
      { land: "Turkije", avg_n: null },
    ]);
  });
  test("sink stops early without group/order/count", () => {
    const sink = createSink(spec({ limit: 2 }), [parseCond("jaar=2025")]);
    expect(sink.add(rows[0]!)).toBe(false);
    expect(sink.add(rows[2]!)).toBe(false); // filtered out
    expect(sink.add(rows[1]!)).toBe(true);
  });
  test("sortRows is stable and numeric-aware", () => {
    const r = sortRows([{ n: "10" }, { n: "9" }, { n: "x" }, { n: "9" }], { veld: "n", desc: false });
    expect(r.map((x) => x.n)).toEqual(["9", "9", "10", "x"]);
  });
  test("uniformRows fills missing keys with null; boundRows caps output", () => {
    expect(uniformRows([{ a: 1 }, { b: 2 }])).toEqual([
      { a: 1, b: null },
      { a: null, b: 2 },
    ]);
    const same = [{ a: 1 }, { a: 2 }];
    expect(uniformRows(same)).toBe(same);
    const big = Array.from({ length: 100 }, (_, i) => ({ i, pad: "x".repeat(100) }));
    const b = boundRows(big, 1000);
    expect(b.truncated).toBe(true);
    expect(b.rows.length).toBeLessThan(10);
    expect(boundRows(same, 1000)).toEqual({ rows: same, truncated: false });
  });
  test("boundJson: arrays and maps cut from the end, small members kept, every cut reported", () => {
    const names = Array.from({ length: 21_000 }, (_, i) => `dataset-met-een-lange-naam-${i}`);
    const cuts: { pad: string; getoond: number; totaal: number }[] = [];
    const list = boundJson(names, 10_000, cuts) as string[];
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(10_000);
    expect(list[0]).toBe("dataset-met-een-lange-naam-0");
    expect(cuts).toEqual([{ pad: "result", getoond: list.length, totaal: 21_000 }]);
    const facets: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) facets[`organisatie-${i}`] = i;
    const res = { count: 5000, sort: "score desc", facets: { organization: facets }, results: names.slice(0, 2000) };
    const c2: { pad: string; getoond: number; totaal: number }[] = [];
    const b = boundJson(res, 20_000, c2) as typeof res;
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(20_000);
    expect(b.count).toBe(5000);
    expect(b.sort).toBe("score desc");
    expect(Object.keys(b.facets.organization).length).toBeGreaterThan(100);
    expect(b.results.length).toBeGreaterThan(100);
    expect(c2.map((c) => c.pad).sort()).toEqual(["result.facets.organization", "result.results"]);
    const small = { a: [1, 2, 3] };
    expect(boundJson(small, 1000, [])).toBe(small);
  });
});
