---
name: kadaster
description: "History of one Dutch address, home, building or street in the BAG, from the Kadaster's BAG API (kadaster_* tools; needs a free key): since when the area, registered use and status are what they are and what they were before, what was registered on a past date, a home that was split or merged and the addresses that replaced it, a demolished building and what stands there now, a renumbered address, the former name of a street. Use whenever the user asks what an address, home, building or street was before, even when the BAG isn't named (\"is deze woning ooit gesplitst\", \"waarvoor stond dit pand in 2015 geregistreerd\", \"wanneer is dit gebouw gesloopt\", \"hoe heette deze straat vroeger\", \"sinds wanneer is dit een woning\", \"was this one home before\"). Not for the facts of an address as they are now or parcels (pdok), what is allowed there (omgevingswet), permits (bekendmakingen), the history of a monument (rijksmonumenten), or owners, sale prices and the WOZ value of a home, which no source here has."
---

# Kadaster: history of addresses and buildings (BAG)

Source: the "BAG API Individuele Bevragingen" of the Kadaster, over the Basisregistratie Adressen en Gebouwen (BAG).
Gemeenten (municipalities) write this register; the Kadaster publishes it. Read only. Licence: Public Domain Mark 1.0.
**It needs a free key.**

Never tell the history of an address from memory — query it.

## Data access: MCP tools first, direct API as fallback

1. **Use the tools** of the `dutch-data` MCP server. The tools are named here as the server names them (for
   example `cbs_query`); your client may show them with its own prefix in front. They resolve regions and
   periods, page, cache, and keep results small.
2. **The tool does not cover the question:** there is no raw tool for the BAG API, because its key only goes with this
   source's own tool. Say what is not covered, and go to the source that has it ("When to use" below).
3. **No tools, or a tool keeps failing** on an upstream error that other input doesn't fix: say so, then query the
   public API yourself with what you have (a web fetch tool, `curl`). "Direct API fallback" at the end of this
   skill lists endpoints and ready-to-run requests. Keep requests small (a row limit, only the fields you need,
   filters), respect the rate limits, and cite the URL you used.
4. Never answer from memory. Always give the source (id or link) so the user can check it. Neither the tool
   nor the model can guarantee the data: for a decision that matters, the user should check the source itself.

Connect the server:
- Claude Code: `/plugin marketplace add j3lte/dutch-data`, then `/plugin install dutch-data@dutch-data`
- Other MCP clients (Claude Desktop, Cursor, Codex, Gemini CLI, …): `bunx --bun @j3lte/dutch-data mcp`
  (or `npx -y @j3lte/dutch-data mcp`)
- claude.ai, ChatGPT and other web clients: the URL of a self-hosted server
- Setup per client: https://github.com/j3lte/dutch-data/blob/main/docs/clients.md
- What this source offers, for people: https://github.com/j3lte/dutch-data/blob/main/docs/sources/kadaster.md

## When to use

- Was this home split or merged, and which addresses came or went → `kadaster_history` with the address
- What was registered here on a date (area, use, status, building) → `kadaster_history` with `datum`
- Since when is this a home, an office, this many m² → `kadaster_history`, the rows of `tijdlijn`
- When was this building demolished, and what stands there now; what stood here before this building →
  `kadaster_history` with the address or the 16-digit id of the pand (building)
- What was the former name of this street, since when does it have this name → `kadaster_history` with street and place
- Not this source: an address, building or parcel **as it is now** → `pdok` (no key); what may be built or done there →
  `omgevingswet`; permits for a split, a demolition or a change of use → `bekendmakingen`; the history of a monument →
  `rijksmonumenten`; counts per gemeente or year → `cbs-data`
- **Not in any source here:** owners, sale prices and mortgages (the Kadaster sells those itself, at
  https://www.kadaster.nl), and the WOZ value (tax value) of one home (https://www.wozwaardeloket.nl). Say so at once,
  and do not search on.

## Key

`KADASTER_BAG_API_KEY` unlocks the source. Without it the tool is hidden (see `keysNotSet` in `dutch_data_sources`).
Everyone who runs a server requests an own free key at
https://formulieren.kadaster.nl/aanvraag_bag_api_individuele_bevragingen_productie. Never ask the user to paste a key
into the chat. Without the key `pdok_address` still gives the present facts.

## Tools

| Need | Tool | Key arguments |
|---|---|---|
| Timeline of an address, home, building or street | `kadaster_history` | `adres` (street number place, postcode number, street + place, or a 16-digit BAG id), `datum` (the state on that day) |

## Workflow

1. Call `kadaster_history` with the address. Add the letter or toevoeging when there is one (`"Oudegracht 10A, Utrecht"`).
   An address that was withdrawn works too.
2. A question about one day: add `datum`. Read `opDatum`, not the row that says `nu`.
3. A split or merger: read `wijzigingen`. To follow one of its objects, call again with its `identificatie`.
4. A demolished building: read `nuOpDezePlek`. What stood there before a new building: `eerderOpDezePlek`.
5. An old street name that is not found: add a `datum` on which the name was in use.
6. Answer with the dates, the `identificatie` and the document number, and pass on the `notities` that matter.

## Interpreting results

- `tijdlijn` lists only what changed. `vanaf` is the first day of a row, `tot` the first day it no longer counts, and `nu`
  marks the row that counts today. `gewijzigd` names what changed with that row. `administratief` counts the versions left
  out, in which only a document, a geometry or a code changed.
- **The dates are those of the register**, mostly the date of a document. They are not the day of a move, a building
  project or a demolition.
- **The register was filled in 2009-2011.** A first row from that time says how the object was registered then, not when it
  was built or since when it is used so. Use `bouwjaar` for the age of a building.
- **A changed area or use can be a correction.** An area of 1 m² is mostly a placeholder: a step from 1 to 23 820 m² is
  no building project. The register does not say which changes were corrections, so never claim a renovation or a change of
  use in real life on this alone.
- `wijzigingen` lists objects in the same building that changed on the same day. `soort` is `splitsing`, `samenvoeging`,
  `vervanging` or `onduidelijk`. The BAG itself does not record a split: say "the register shows …". With `zeker` `false`
  say that it is not certain.
- `onduidelijk` also stands for a change in which the measured areas do not add up. Name what ended and what started, and
  do not call it a split or a merger.
- No entry in `wijzigingen` is no proof that a home was never split: changes registered on different days are not linked.
- `gebruiksdoelen` is the registered use. It **does not say what is allowed there**: that is in the omgevingsplan (the
  `omgevingswet` skill).
- `opDatum.eerderObject`: on that day the address belonged to another object, for example the home before a split.
- `status` `Pand gesloopt`, `Verblijfsobject ingetrokken` or `Naamgeving ingetrokken`: no longer in use since the first day
  of that row. `ten onrechte opgevoerd` was a mistake in the register, `niet gerealiseerd` was planned and never built.
- `aandeelPct` in `nuOpDezePlek` is the share of the old footprint that the building covers now. `versieVanaf` is the first
  day of its newest version, which is not when it was built: that is `bouwjaar`.
- `fouten` names a part that could not be fetched: that part is unknown, not empty.
- Old errors stay in the register, because a gemeente cannot remove a version. Report a doubt to the gemeente at
  https://www.kadaster.nl/zakelijk/registraties/basisregistraties/bag/fout-melden-in-bag.

## Citing

- "Bron: BAG (Kadaster), Public Domain Mark 1.0", with the 16-digit id, the date of the row and the document number, and
  the day you asked.

## Gotchas

- One `verblijfsobject` (home, shop, office) is not one `pand` (building): a building can hold many.
- The same street name exists in many places: always give the place. When the answer lists other places with that name,
  check that it followed the right one.
- The data is meant for immediate use. Do not collect addresses in bulk with this API: for that the Kadaster has the "BAG
  Extract" download.
- A key has a day limit of 50 000 requests, and one question mostly takes 1 to 10.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Every request needs the user's own key as the header
`X-Api-Key`, sent only to `api.bag.kadaster.nl`. Without a key there is no history: `pdok` gives the present facts. Get the
ids from `pdok` first.

Base: `https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2`. GET only, at most a few requests a second. With
geometry: header `Accept-Crs: epsg:28992`, and `Content-Crs: epsg:28992` when a `bbox` is sent.

| Need | Request |
|---|---|
| All versions of a home, shop or office | `GET https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2/verblijfsobjecten/0344010000144874/lvc` |
| All versions of a building | `GET https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2/panden/0344100000131504/lvc` |
| All versions of an address | `GET https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2/nummeraanduidingen/0363200003761447/lvc` |
| All names of a street | `GET https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2/openbareruimten/0363300000001212/lvc` |
| Objects in a building on a day | `GET https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2/verblijfsobjecten?pandIdentificatie=0344100000077012&geldigOp=2019-10-15&pageSize=100` |

- The versions are in `_embedded.voorkomens[]`. Each has `voorkomen.beginGeldigheid` and `voorkomen.eindGeldigheid` (the
  first day it no longer counts). Compare them yourself: many versions differ only in a document or a geometry.
- Leave `geheleLvc` off: it adds versions that were corrected mistakes.
- A `200` without `_embedded` means that nothing was found. A `404` with `notFound` means that the id does not exist.
- Developer documentation: https://github.com/lvbag/BAG-API
