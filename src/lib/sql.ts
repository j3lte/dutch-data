/** A string literal for SQL-like filters (ArcGIS where, Socrata SoQL, OGC CQL): `'` doubled, wrapped in `'`. */
export function sqlString(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

const LIKE_SPECIAL = /[\\%_]/g;

/** Escape %, _ and the escape character itself with a backslash, for `LIKE … ESCAPE '\'` (or PostgreSQL's default). */
export function likeEscape(v: string): string {
  return v.replace(LIKE_SPECIAL, "\\$&");
}
