/** A string literal for SQL-like filters (ArcGIS where, Socrata SoQL, OGC CQL): `'` doubled, wrapped in `'`. */
export function sqlString(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}
