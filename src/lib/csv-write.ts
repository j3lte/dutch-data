/**
 * CSV lines as a Dutch spreadsheet opens them: `;` between the cells, a decimal comma and CRLF. A spreadsheet reads
 * what it opens: a text cell that it would turn into a number, a date or a formula is written so that it stays text.
 */

/** In front of the first line, so that a spreadsheet reads the file as UTF-8. */
export const BOM = "\uFEFF";

// text that would be read as a number or a date: a leading zero, digit groups, an exponent, more than 15 digits
const READ_AS_NUMBER = /^(?:0\d+|\d+(?:[./-]\d+)+|\d+[eE]\d+|\d{16,})$/;
const READ_AS_FORMULA = /^[=+\-@\t\r\n＝＋－＠]/;
const NEEDS_QUOTES = /[;"\r\n]/;

function textCell(text: string): string {
  const safe = READ_AS_NUMBER.test(text) ? `="${text}"` : READ_AS_FORMULA.test(text) ? `'${text}` : text;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function cellText(cell: string | number | null): string {
  if (cell === null) return "";
  return typeof cell === "number" ? String(cell).replace(".", ",") : textCell(cell);
}

/** One line of the file, its CRLF included. */
export function csvLine(cells: readonly (string | number | null)[]): string {
  return `${cells.map(cellText).join(";")}\r\n`;
}
