/**
 * CSV lines as a Dutch spreadsheet opens them: `;` between the cells, a decimal comma and CRLF. A spreadsheet reads
 * what it opens: a text cell that it would turn into a number, a date or a formula is written so that it stays text.
 */

/** In front of the first line, so that a spreadsheet reads the file as UTF-8. */
export const BOM = "\uFEFF";

// Text that would be read as a number, a date or a time, matched without the spaces around it: a leading zero, groups
// of digits, an exponent, a number in brackets (read as negative), more than 15 digits. Text with a comma ("12,5") and
// month names stay as they are: a reader wants the number of the first, and no code of a table looks like the second.
const READ_AS_NUMBER = /^(?:0\d+|\d+(?:[./:-]\d+)+|\d+(?:\.\d+)?[eE][+-]?\d+|\(\d+(?:\.\d+)?\)|\d{16,})$/;
const READ_AS_FORMULA = /^[=+\-@\t＝＋－＠]/;
// a program that splits the file into lines itself does not look at quotes, so a cell holds no line break
const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
const NEEDS_QUOTES = /[;"]/;

function textCell(cell: string): string {
  const text = cell.replace(LINE_BREAKS, " ");
  // also behind spaces, which a spreadsheet may trim
  const formula = READ_AS_FORMULA.test(text) || READ_AS_FORMULA.test(text.trimStart());
  const safe = READ_AS_NUMBER.test(text.trim()) ? `="${text}"` : formula ? `'${text}` : text;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function cellText(cell: string | number | null): string {
  if (cell === null) return "";
  if (typeof cell !== "number") return textCell(cell);
  // NaN and the infinities have no number to show
  return Number.isFinite(cell) ? String(cell).replace(".", ",") : "";
}

/** One line of the file, its CRLF included. */
export function csvLine(cells: readonly (string | number | null)[]): string {
  return `${cells.map(cellText).join(";")}\r\n`;
}
