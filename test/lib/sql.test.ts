import { describe, expect, test } from "bun:test";
import { likeEscape, sqlString } from "../../src/lib/sql.ts";

describe("sqlString", () => {
  test("quotes doubled, wrapped in single quotes, accents kept", () => {
    expect(sqlString("'s-Gravenhage")).toBe("'''s-Gravenhage'");
    expect(sqlString("Súdwest-Fryslân")).toBe("'Súdwest-Fryslân'");
    expect(sqlString("")).toBe("''");
  });
});

test("likeEscape: the wildcards and the escape character itself become plain text", () => {
  expect(likeEscape("344_%\\")).toBe("344\\_\\%\\\\");
  expect(likeEscape("MODEL Y")).toBe("MODEL Y");
});
