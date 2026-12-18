import { describe, expect, test } from "bun:test";
import { sqlString } from "../../src/lib/sql.ts";

describe("sqlString", () => {
  test("quotes doubled, wrapped in single quotes, accents kept", () => {
    expect(sqlString("'s-Gravenhage")).toBe("'''s-Gravenhage'");
    expect(sqlString("Súdwest-Fryslân")).toBe("'Súdwest-Fryslân'");
    expect(sqlString("")).toBe("''");
  });
});
