---
"@j3lte/dutch-data": minor
---

New tool `dutch_data_map`: a download URL for the boundary map (GeoJSON or TopoJSON, WGS84 or RD) of 36 region types (gemeenten, provincies, wijken, buurten, COROP, veiligheidsregio's and more) in any year since 1995. It links to files made by the cartomap project from CBS's gebiedsindelingen, and never returns the files. On the command line: `dutch-data map list`, `map get <regio>`, and `--download <file>` to save the file.
