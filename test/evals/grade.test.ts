// Pure grading of task runs: number formats, ids, follow, verdicts. No model judges.
import { describe, expect, test } from "bun:test";
import { gradeRun, idMatches, numbersIn, valueMatches, type GradeInput } from "../../scripts/evals/grade.ts";

const NBSP = "\u00a0";
const NNBSP = "\u202f";
const THIN = "\u2009";

describe("numbersIn", () => {
  test.each([
    ["1234", 1234],
    ["1.234", 1234],
    ["1 234", 1234],
    ["1,234", 1234],
    [`1${NBSP}234`, 1234],
    [`1${NNBSP}234`, 1234],
    [`1${THIN}234`, 1234],
    ["1.234.567", 1234567],
    ["1,234,567", 1234567],
    ["1 234 567", 1234567],
    ["1.234,56", 1234.56],
    ["1,234.56", 1234.56],
    ["12,5", 12.5],
    ["12.5", 12.5],
    ["12,5%", 12.5],
    ["-3,2", -3.2],
    ["-3.2", -3.2],
    ["1.234", 1.234],
    ["1,234", 1.234],
    ["3.14159", 3.14159],
    ["374 238", 374238],
  ])("%j contains %d", (text, want) => {
    expect(numbersIn(`aantal: ${text}.`)).toContain(want);
  });

  test("a minus inside a range is not a sign", () => {
    const n = numbersIn("2020-2024");
    expect(n).toContain(2020);
    expect(n).toContain(2024);
    expect(n).not.toContain(-2024);
  });

  test("plain digit runs on their own", () => {
    expect(numbersIn("12 mensen en 345 honden")).toEqual(expect.arrayContaining([12, 345]));
  });

  test.each([
    ["2,5 miljoen", 2_500_000],
    ["2.5 million", 2_500_000],
    ["3 mln", 3_000_000],
    ["1,2 miljard", 1_200_000_000],
    ["4 billion", 4_000_000_000],
    ["7 mld", 7_000_000_000],
    ["12 duizend", 12_000],
    ["12 thousand", 12_000],
    ["18 miljoenen", 18_000_000],
  ])("scale word %j gives %d", (text, want) => {
    expect(numbersIn(text)).toContain(want);
  });

  test("no digits, no numbers", () => {
    expect(numbersIn("geen cijfers hier")).toEqual([]);
  });
});

describe("valueMatches", () => {
  test.each([
    ["374.238 inwoners", { value: 374238 }, true],
    ["374,238 inhabitants", { value: 374238 }, true],
    ["374 239 inwoners", { value: 374238 }, false],
    ["12,5%", { value: 12.5 }, true],
    ["12,6%", { value: 12.5 }, false],
    ["12,6%", { value: 12.5, tolerance: 0.1 }, true],
    ["12,7%", { value: 12.5, tolerance: 0.1 }, false],
    ["-4,1", { value: -4.1 }, true],
    ["2,5 miljoen", { value: 2500000 }, true],
    ["niets", { value: 1 }, false],
  ])("%j vs %j -> %p", (text, spec, want) => {
    expect(valueMatches(text, spec)).toBe(want);
  });
});

describe("idMatches", () => {
  test.each([
    ["Zie 03759NED voor details", "03759ned", true],
    ["ECLI:NL:HR:2024:1000", "ecli:nl:hr:2024:1000", true],
    ["art. 6:162  BW", "6:162 bw", true],
    ["art. 6:163 BW", "6:162 bw", false],
    ["ECLI:NL:HR:2024:1000", "/ECLI:NL:HR:\\d{4}:1000/", true],
    ["ecli:nl:hr:2024:1000", "/ECLI:NL:HR:\\d{4}:1000/i", true],
    ["ecli:nl:hr:2024:1000", "/ECLI:NL:HR:\\d{4}:1000/", false],
    ["ECLI:NL:RBAMS:2024:1", "/ECLI:NL:HR:\\d{4}:1000/", false],
  ])("%j has %j -> %p", (text, id, want) => {
    expect(idMatches(text, id)).toBe(want);
  });
});

function input(over: Partial<GradeInput> = {}): GradeInput {
  return {
    expect: { ids: ["03759ned"], tools: ["cbs_population"] },
    einde: "klaar",
    answer: "Tabel 03759NED zegt 374.238.",
    resultError: false,
    calledTools: ["cbs_population"],
    trace: [],
    ...over,
  };
}

describe("gradeRun: parts", () => {
  test("ids any-of, values all-of, tools at least one", () => {
    const g = gradeRun(
      input({
        expect: { ids: ["a-1", "b-2"], values: [{ value: 1 }, { value: 2 }], tools: ["x", "y"] },
        answer: "b-2 en 1 en 2",
        calledTools: ["y"],
      }),
    );
    expect(g).toMatchObject({ idsOk: true, valuesOk: true, toolsOk: true, followOk: null });
  });

  test("one value missing", () => {
    const g = gradeRun(input({ expect: { values: [{ value: 1 }, { value: 2 }], tools: ["x"] }, answer: "alleen 1", calledTools: ["x"] }));
    expect(g.valuesOk).toBe(false);
    expect(g.idsOk).toBe(true);
  });

  test("tool not called", () => {
    expect(gradeRun(input({ calledTools: ["cbs_query"] })).toolsOk).toBe(false);
  });
});

describe("gradeRun: follow", () => {
  const follow = { to: ["rechtspraak_ruling"], id: "ECLI:NL:HR:2024:1000" };
  const base = { expect: { ids: ["x"], tools: ["rechtspraak_search"], follow }, answer: "x" };
  const call = (tool: string, inp: string) => ({ kind: "call" as const, tool, input: inp });
  const result = (text: string) => ({ kind: "result" as const, text });

  test("id in an earlier result, then the follow tool called with it", () => {
    const g = gradeRun(
      input({
        ...base,
        calledTools: ["rechtspraak_search", "rechtspraak_ruling"],
        trace: [
          call("rechtspraak_search", '{"q":"x"}'),
          result("treffer ecli:nl:hr:2024:1000 hier"),
          call("rechtspraak_ruling", '{"ecli":"ECLI:NL:HR:2024:1000"}'),
        ],
      }),
    );
    expect(g.followOk).toBe(true);
    expect(g.followCalled).toBe(true);
  });

  test("id only in the question: never in a result", () => {
    const g = gradeRun(
      input({
        ...base,
        calledTools: ["rechtspraak_ruling"],
        trace: [call("rechtspraak_ruling", '{"ecli":"ECLI:NL:HR:2024:1000"}'), result("andere tekst")],
      }),
    );
    expect(g.followOk).toBe(false);
    expect(g.followCalled).toBe(true);
  });

  test("id appears in a result only after the follow call", () => {
    const g = gradeRun(
      input({
        ...base,
        calledTools: ["rechtspraak_ruling"],
        trace: [call("rechtspraak_ruling", '{"ecli":"ECLI:NL:HR:2024:1000"}'), result("ECLI:NL:HR:2024:1000")],
      }),
    );
    expect(g.followOk).toBe(false);
  });

  test("follow tool never called", () => {
    const g = gradeRun(
      input({ ...base, calledTools: ["rechtspraak_search"], trace: [call("rechtspraak_search", "{}"), result("ECLI:NL:HR:2024:1000")] }),
    );
    expect(g.followOk).toBe(false);
    expect(g.followCalled).toBe(false);
  });

  test("the follow tool called with another id", () => {
    const g = gradeRun(
      input({
        ...base,
        calledTools: ["rechtspraak_search", "rechtspraak_ruling"],
        trace: [call("rechtspraak_search", "{}"), result("ECLI:NL:HR:2024:1000"), call("rechtspraak_ruling", '{"ecli":"ECLI:NL:HR:2023:5"}')],
      }),
    );
    expect(g.followOk).toBe(false);
    expect(g.followCalled).toBe(true);
  });
});

describe("gradeRun: verdict", () => {
  test("correct", () => expect(gradeRun(input()).verdict).toBe("correct"));

  test("wrong: right tool, wrong id", () => {
    expect(gradeRun(input({ answer: "Tabel 99999XX zegt 5." })).verdict).toBe("wrong");
  });

  test("wrong: right value missing but other number present", () => {
    const g = gradeRun(input({ expect: { values: [{ value: 374238 }], tools: ["cbs_population"] }, answer: "Het zijn er 400.000." }));
    expect(g.verdict).toBe("wrong");
  });

  test("wrong: right answer, tool not called", () => {
    expect(gradeRun(input({ calledTools: [] })).verdict).toBe("wrong");
  });

  test("a failed follow does not change the verdict", () => {
    const g = gradeRun(
      input({
        expect: { ids: ["x"], tools: ["a"], follow: { to: ["b"], id: "E1" } },
        answer: "x",
        calledTools: ["a"],
      }),
    );
    expect(g.followOk).toBe(false);
    expect(g.verdict).toBe("correct");
  });

  test("no value: values case, no digit in the answer", () => {
    const g = gradeRun(input({ expect: { values: [{ value: 5 }], tools: ["cbs_population"] }, answer: "Dat weet ik niet." }));
    expect(g.verdict).toBe("no-value");
  });

  test("no value: id-only case, no id and no digit", () => {
    expect(gradeRun(input({ answer: "Geen idee." })).verdict).toBe("no-value");
  });

  test("id-only case with a digit but wrong id is wrong", () => {
    expect(gradeRun(input({ answer: "Het is 5." })).verdict).toBe("wrong");
  });

  test.each([
    ["timeout", "x", false],
    ["fout", "x", false],
    ["tool", "x", false],
    ["klaar", "", false],
    ["klaar", "03759NED", true],
  ] as const)("einde %s, answer %j, resultError %p stays not-finished unless ok", (einde, answer, ok) => {
    const g = gradeRun(input({ einde, answer }));
    expect(g.verdict === "not-finished").toBe(!ok);
  });

  test("result error: not finished even with a matching answer", () => {
    expect(gradeRun(input({ resultError: true })).verdict).toBe("not-finished");
  });
});

describe("gradeRun: follow with several ids", () => {
  const follow = { to: ["rechtspraak_ruling"], id: ["ECLI:A", "ECLI:B"] };
  const run = (trace: GradeInput["trace"]) =>
    gradeRun(input({ expect: { ids: ["x"], tools: ["s"], follow }, answer: "x", calledTools: ["s", "rechtspraak_ruling"], trace })).followOk;
  const call = (inp: string) => ({ kind: "call" as const, tool: "rechtspraak_ruling", input: inp });
  const result = (text: string) => ({ kind: "result" as const, text });

  test("any one id counts", () => expect(run([result("ecli:b"), call('{"e":"ECLI:B"}')])).toBe(true));
  test("the same id must have been seen", () => expect(run([result("ECLI:A"), call('{"e":"ECLI:B"}')])).toBe(false));
});

describe("number words", () => {
  test.each([
    ["Ten matrix sign gantries", 10],
    ["Tien portalen", 10],
    ["there are three lanes", 3],
    ["ZERO delays", 0],
    ["twenty cars", 20],
    ["twintig auto's", 20],
    ["nul files", 0],
    ["twee rijstroken", 2],
    ["één woning", 1],
    ["eén woning", 1],
    ["Eleven and twelve", 11],
    ["negentien", 19],
    ["one of them", 1],
  ])("%j gives %d", (text, want) => {
    expect(numbersIn(text)).toContain(want);
  });

  test.each([
    ["een woning"],
    ["twentyfold increase"],
    ["intense"],
    ["tienduizend"],
    ["Stratenwerk"],
  ])("%j gives nothing", (text) => {
    expect(numbersIn(text)).toEqual([]);
  });

  test("a value is matched through a word", () => {
    expect(valueMatches("Er zijn tien portalen.", { value: 10 })).toBe(true);
    expect(valueMatches("Er zijn elf portalen.", { value: 10 })).toBe(false);
  });
});
