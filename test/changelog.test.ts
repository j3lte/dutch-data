/** The changelog generator wrapper (scripts/changelog.ts): no thanks to the maintainers themselves. */
import { describe, expect, test } from "bun:test";
import { withoutSelfThanks } from "../scripts/changelog.ts";

const LINE =
  "\n\n- [#2](https://github.com/j3lte/dutch-data/pull/2) [`0fd2675`](https://github.com/j3lte/dutch-data/commit/0fd2675) Thanks [@j3lte](https://github.com/j3lte)! - New `tk_video` tool\n";

describe("withoutSelfThanks", () => {
  test.each([
    ["only the maintainer: the credit goes", LINE, LINE.replace(" Thanks [@j3lte](https://github.com/j3lte)!", "")],
    [
      "a contributor stays thanked",
      LINE.replace("[@j3lte](https://github.com/j3lte)", "[@someone](https://github.com/someone)"),
      LINE.replace("[@j3lte](https://github.com/j3lte)", "[@someone](https://github.com/someone)"),
    ],
    [
      "maintainer among co-authors: only the maintainer goes",
      LINE.replace("[@j3lte](https://github.com/j3lte)", "[@someone](https://github.com/someone), [@J3lte](https://github.com/J3lte)"),
      LINE.replace("[@j3lte](https://github.com/j3lte)", "[@someone](https://github.com/someone)"),
    ],
    ["no credit at all: unchanged", "\n\n- plain line\n", "\n\n- plain line\n"],
  ])("%s", (_name, line, want) => {
    expect(withoutSelfThanks(line, ["j3lte"])).toBe(want);
  });

  test("no maintainers configured: unchanged", () => {
    expect(withoutSelfThanks(LINE, [])).toBe(LINE);
  });
});
