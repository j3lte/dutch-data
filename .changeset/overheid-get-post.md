---
"@j3lte/dutch-data": minor
---

`overheid_get` takes `body`: with it the URL is POSTed (JSON as `application/json`, otherwise as a form), so query
APIs that take their parameters in the body are reachable, such as Rijkswaterstaat's WaterWebservices (water levels,
discharge, waves). A POST is not retried and its body is capped at 16 000 characters; the SSRF guard and size caps
are the same as for GET.

The CLI takes `--full` on a tool command: a raw tool returns its whole reply instead of refusing or cutting it at its
cap (`overheid get`: up to 32 MB instead of 512 KB), meant for writing to a file
(`dutch-data overheid get <url> --full > /tmp/reply.json`). The MCP servers keep the caps; an over-cap refusal names
that command.
