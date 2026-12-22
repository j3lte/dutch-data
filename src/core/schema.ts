/**
 * Field helpers for tool input schemas. The description is what the model sees, so every helper takes one. Optional
 * fields use `Schema.optionalKey`: `Schema.optional` emits `anyOf [T, null]` in the JSON Schema, which costs bytes in
 * every tools/list. Defaults are applied on decode and shown as `default` in the JSON Schema, like zod's `.default()`.
 * The annotation goes on before the decoding default: annotating afterwards drops it from the JSON Schema.
 */
import { Effect, Schema, SchemaTransformation, type JsonSchema, SchemaAST } from "effect";
import { Tool } from "effect/ai";

export type JsonSchemaObject = JsonSchema.JsonSchema;

export interface StrOptions {
  /** Minimum length. */
  min?: number;
  pattern?: RegExp;
  /**
   * The parameter is a comma list, so a client that sends an array of strings gets it joined (param-alias.ts). Only
   * `str` and `optStr` take it; it adds nothing to tools/list.
   */
  commaList?: boolean;
  /** Decode error for a value that misses `pattern` (an LLM-actionable hint, e.g. "use YYYY-MM-DD"). */
  message?: string;
  /**
   * Trim on decode, like zod's `.trim()`: `min` and `pattern` judge the trimmed value ("  " is too short for
   * `min: 1`, with zod's message) and the handler gets it trimmed. The JSON Schema is the same as without `trim`.
   */
  trim?: boolean;
  /**
   * A further check with its own message, like zod's `.refine()` (a real calendar date). It runs even when `pattern`
   * fails, so both messages show, as zod's did. Adds nothing to the JSON Schema.
   */
  refine?: Refinement;
}

export interface Refinement {
  test(s: string): boolean;
  message: string;
}

export interface IntOptions {
  min?: number;
  max?: number;
}

export interface NumListOptions {
  /** Minimum number of items. */
  min?: number;
  /** Maximum number of items. */
  max?: number;
}

export interface StrListOptions {
  /** Minimum number of items. */
  min?: number;
  /** Maximum number of items. */
  max?: number;
  item?: StrOptions;
}

/** Effect exports a pattern to JSON Schema only for unicode-mode regexps; a pattern invalid in that mode throws here. */
function unicode(p: RegExp): RegExp {
  return p.flags.includes("u") ? p : new RegExp(p.source, `${p.flags}u`);
}

/**
 * Effect exports a string's `minLength` as code points (ceil(length / 2): the fewest code points a string of that
 * UTF-16 length can have); zod exported the length itself, and the model saw that number. Decoding still checks the
 * UTF-16 length, as zod did, with zod's message (what 0.2.0 answered).
 */
function minLength(min: number): SchemaAST.Check<string> {
  return Schema.isMinLength(min, { message: `Too small: expected string to have >=${min} characters`, toJsonSchema: () => ({ minLength: min }) });
}

/** min on the trimmed value, with zod's message (what 0.2.0 answered for blank input). */
function trimmedMinLength(min: number): SchemaAST.Check<string> {
  return Schema.makeFilter((s: string) => s.trim().length >= min || `Too small: expected string to have >=${min} characters`, {
    toJsonSchema: () => ({ minLength: min }),
  });
}

/** pattern on the trimmed value, with Effect's own message unless `message` is given. */
function trimmedPattern(p: RegExp, message: string | undefined): SchemaAST.Check<string> {
  const re = unicode(p);
  return Schema.makeFilter((s: string) => re.test(s.trim()) || (message ?? `Expected a string matching the RegExp ${re.source}`), {
    toJsonSchema: () => ({ pattern: re.source }),
  });
}

function refinement(r: Refinement, trim: boolean | undefined): SchemaAST.Check<string> {
  return Schema.makeFilter((s: string) => r.test(trim ? s.trim() : s) || r.message, { toJsonSchema: () => ({}) });
}

function stringChecks(o: StrOptions): SchemaAST.Check<string>[] {
  const checks: SchemaAST.Check<string>[] = [];
  if (o.min !== undefined) checks.push(o.trim ? trimmedMinLength(o.min) : minLength(o.min));
  if (o.pattern !== undefined)
    checks.push(o.trim ? trimmedPattern(o.pattern, o.message) : Schema.isPattern(unicode(o.pattern), o.message ? { message: o.message } : undefined));
  if (o.refine !== undefined) checks.push(refinement(o.refine, o.trim));
  return checks;
}

/** One check for both bounds, so the decode error names the range ("between 1 and 100"). */
function intChecks(o: IntOptions): SchemaAST.Check<number>[] {
  if (o.min !== undefined && o.max !== undefined) return [Schema.isBetween({ minimum: o.min, maximum: o.max })];
  if (o.min !== undefined) return [Schema.isGreaterThanOrEqualTo(o.min)];
  if (o.max !== undefined) return [Schema.isLessThanOrEqualTo(o.max)];
  return [];
}

function plainString(o: StrOptions): Schema.String {
  const [first, ...rest] = stringChecks(o);
  return first ? Schema.String.check(first, ...rest) : Schema.String;
}

function plainInt(o: IntOptions): Schema.Int {
  const [first, ...rest] = intChecks(o);
  return first ? Schema.Int.check(first, ...rest) : Schema.Int;
}

function plainStrList(o: StrListOptions): Schema.$Array<Schema.String> {
  const list = Schema.Array(plainString(o.item ?? {}));
  const checks = [...(o.min === undefined ? [] : [Schema.isMinLength(o.min)]), ...(o.max === undefined ? [] : [Schema.isMaxLength(o.max)])];
  const [first, ...rest] = checks;
  return first ? list.check(first, ...rest) : list;
}

const COMMA_LIST = "commaList";

/** The names of the string parameters marked `commaList` (`optStr("…, comma list.", { commaList: true })`). */
export function commaLists(parameters: { readonly fields: Readonly<Record<string, { readonly ast: SchemaAST.AST }>> }): ReadonlySet<string> {
  const marked = Object.entries(parameters.fields).filter(([, field]) => SchemaAST.resolveAt<boolean>(COMMA_LIST)(SchemaAST.toEncoded(field.ast)) === true);
  return new Set(marked.map(([name]) => name));
}

/** A string field. Its type is a codec from string to string: with `trim` the decoded value is trimmed. */
export function str(description: string, o: StrOptions = {}): Schema.Codec<string, string> {
  const s = plainString(o).annotate(o.commaList ? { description, [COMMA_LIST]: true } : { description });
  // the checks and the description stay on the encoded side: the JSON Schema is built from it
  return o.trim ? s.pipe(Schema.decode(SchemaTransformation.trim())) : s;
}

export function optStr(description: string, o: StrOptions = {}) {
  return Schema.optionalKey(str(description, o));
}

/** A string with a decoding default (shown as `default`); with `trim` the given value is trimmed, as in `str`. */
export function strDefault(description: string, value: string, o: StrOptions = {}): Schema.withDecodingDefaultKey<Schema.Codec<string, string>> {
  const s = plainString(o).annotate({ description, default: value });
  const codec: Schema.Codec<string, string> = o.trim ? s.pipe(Schema.decode(SchemaTransformation.trim())) : s;
  return codec.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));
}

export function int(description: string, o: IntOptions = {}) {
  return plainInt(o).annotate({ description });
}

export function optInt(description: string, o: IntOptions = {}) {
  return Schema.optionalKey(int(description, o));
}

export function intDefault(description: string, value: number, o: IntOptions = {}) {
  return plainInt(o).annotate({ description, default: value }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));
}

/** An optional finite number (decimals allowed: a kilometre, a coordinate); bounds as for `int`. */
export function optNum(description: string, o: IntOptions = {}) {
  const [first, ...rest] = intChecks(o);
  return Schema.optionalKey((first ? Schema.Finite.check(first, ...rest) : Schema.Finite).annotate({ description }));
}

export function boolDefault(description: string, value: boolean) {
  return Schema.Boolean.annotate({ description, default: value }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));
}

export function optBool(description: string) {
  return Schema.optionalKey(Schema.Boolean.annotate({ description }));
}

/** Item count bounds as one check when both are given (a bounding box: exactly 4). */
function listLength(o: NumListOptions): SchemaAST.Check<readonly unknown[]>[] {
  if (o.min !== undefined && o.max !== undefined) return [Schema.isBetweenLength(o.min, o.max)];
  if (o.min !== undefined) return [Schema.isMinLength(o.min)];
  if (o.max !== undefined) return [Schema.isMaxLength(o.max)];
  return [];
}

/** A list of finite numbers (no NaN or infinity: zod's `z.number()` refused them too). */
export function optNumList(description: string, o: NumListOptions = {}) {
  const list = Schema.Array(Schema.Finite);
  const [first, ...rest] = listLength(o);
  return Schema.optionalKey((first ? list.check(first, ...rest) : list).annotate({ description }));
}

export function oneOf<const L extends readonly [string, ...string[]]>(description: string, values: L) {
  return Schema.Literals(values).annotate({ description });
}

export function optOneOf<const L extends readonly [string, ...string[]]>(description: string, values: L) {
  return Schema.optionalKey(oneOf(description, values));
}

export function oneOfDefault<const L extends readonly [string, ...string[]]>(description: string, values: L, value: L[number]) {
  const literals = Schema.Literals(values).annotate({ description, default: value });
  return literals.pipe(Schema.withDecodingDefaultKey<Schema.Literals<L>>(Effect.succeed(value)));
}

export function strList(description: string, o: StrListOptions = {}) {
  return plainStrList(o).annotate({ description });
}

export function optStrList(description: string, o: StrListOptions = {}) {
  return Schema.optionalKey(strList(description, o));
}

/** The input JSON Schema the Toolkit emits for `s` (the CLI derives its flags from it; parity tests compare it). */
export function inputJsonSchema(s: Schema.Top): JsonSchemaObject {
  return Tool.getJsonSchemaFromSchema(s);
}
