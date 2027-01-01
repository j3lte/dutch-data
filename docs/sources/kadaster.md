## Example questions

- Which area and registered use did Dam 1 in Amsterdam have on 1 July 2012? (`kadaster_history`)
- When was the building with BAG id 0344100000131504 in Utrecht demolished, and what stands there now?
  (`kadaster_history`)
- What was the former name of the Johan Cruijff Boulevard in Amsterdam? (`kadaster_history`)
- Was this home split or merged, and which addresses replaced it? (`kadaster_history` with the address or the BAG id)

## Sample answers

### What was the former name of the Johan Cruijff Boulevard in Amsterdam?

```sh
dutch-data kadaster history "Johan Cruijff Boulevard, Amsterdam"
```

Answer on 2027-01-01: TODO

## Known limits

- History only. The present facts of an address, and parcels, are in [PDOK](pdok.md), without a key.
- No owners, no sale prices, no mortgages and no WOZ values (tax values of homes): they are not in the BAG.
- The dates are those of the register, mostly the date of a document. They do not say when somebody moved, built or
  demolished.
- The register was filled in 2009-2011. The history of most objects starts there, also for a building from 1650.
- A changed area or use can be a correction of the register. The register does not say which changes were corrections. An
  area of 1 m² or 999,999 m² is a placeholder.
- The BAG does not record a split or a merger. The tool shows objects in one building that changed on the same day with the
  same document, and says when that is not certain. Changes that were registered on different days are not linked.
- A registered use does not say what is allowed there. That is in the omgevingsplan: see [Omgevingswet](dso.md).
- A municipality cannot remove an old error from the history, so errors stay visible.
- Everyone who runs a server requests an own key. The published terms do not say whether one key may serve several users of a
  hosted server.
- A key may make 50,000 requests a day. The API tells how many are left, but that number is approximate. The message for a
  limit that ran out was tested with made-up replies only: nobody has seen a real one.
- The Kadaster offers this data for immediate use, for one or a few objects. For all addresses it has the "BAG Extract"
  download.
