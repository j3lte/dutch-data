/** Arguments that would be ignored are refused: each tool lists its own combinations, checked before any request. */
import { inputError, type ToolInputError } from "../../core/errors.ts";

export type Rule<T> = readonly [wrong: (input: T) => unknown, message: string, hint: string];

export function broken<T>(input: T, rules: readonly Rule<T>[]): ToolInputError | undefined {
  const rule = rules.find(([wrong]) => wrong(input));
  return rule ? inputError(rule[1], rule[2]) : undefined;
}
