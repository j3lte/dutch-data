---
"@j3lte/dutch-data": patch
---

- Laws, stenograms, rulings and other long documents are read in one pass; their text stays the same.
- `overheid_query` refuses a CSV file with more columns than a spreadsheet holds (16 384), and says so when it stopped at rows with far fewer fields than the header.
