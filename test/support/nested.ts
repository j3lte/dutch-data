/** Values nested exactly `levels` deep (every array and object is a level, the outer one is 1). */
export const SHAPES = ["arrays", "objects", "rows"] as const;

export function nested(shape: (typeof SHAPES)[number], levels: number): unknown {
  let v: unknown = 1;
  // built from the inside out; "rows" alternates {a: …} and [ … ]
  for (let i = 1; i <= levels; i++) v = shape === "arrays" || (shape === "rows" && i % 2 === 0) ? [v] : { a: v };
  return v;
}
