---
"@j3lte/dutch-data": minor
---

New `tk_video` tool: watch and clip links for Tweede Kamer debates on Debat Direct. Give an activiteit number
(`2026A00692`) and get the Debat Direct page and an HLS URL per debate segment (plays in VLC or Safari, downloads with
yt-dlp or ffmpeg); `speaker` adds clips of one person's turns, and without an activity it lists a day's filmed
debates. `tk_transcript` gets `video: true`: every speech gets a link that jumps to it on Debat Direct and an HLS clip
of exactly that speech. Debat Direct's API is undocumented, so this is experimental. Each video result links the
Tweede Kamer's licence terms for the footage.
