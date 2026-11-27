# png-squeeze — make.fun entry

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/thaotb30fec-dev/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/thaotb30fec-dev/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeezes screenshots into the smallest possible lossless PNGs.

## What it does

`main.ts` reads every screenshot under `/input/<id>/image.png` and writes
the re-encoded PNG to `/output/<id>/image.png` (creating each output
directory itself). The directories come from `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`, defaulting to `/input` and `/output`. One run
answers the whole set. No network, no clock reads, no randomness — two
runs write byte-identical files.

`png.js` holds the whole encoder, written from scratch (only Node's
built-in `zlib` is used). Per image it:

1. **Decodes to RGBA** — every accepted PNG form (colour types 0/2/3/4/6,
   bit depths 8/16/sub-8, all five filters), expanding to RGBA.
2. **Screens every lossless form the image can take** — palette by count
   and by luminance, grey / grey+alpha, RGB / RGBA, and a tRNS key in
   place of an alpha channel where one value covers every transparent
   pixel — each under several filterings: every row one fixed filter, the
   minimum-sum heuristic, the fewest-distinct-pairs heuristic, and a
   brute-force per-row choice that weighs each filter by compressing the
   row against the 32 KiB before it.
3. **Weighs each choice by zlib size** — level 6 first, the best two of
   each form tried again at level 9 (memLevel 8; level 9 / memLevel 9
   writes more bytes on this data), first on a tie; the winner is also
   tried with the filtered strategy.
4. **Tries block splits on the winner's filtered data** — a sync flush
   every 45, 90 or 180 rows, under the default and the filtered
   strategy — and keeps the smallest stream of all.

The output is a bit-depth-8, non-interlaced PNG holding only IHDR,
PLTE, tRNS, IDAT, IEND.

## Measured results (practice set, 8 × 1280×720 screenshots)

| instance | output | scale* | points / 1000 |
|----------|--------|--------|---------------|
| i001 | 12,387 B | 13,547 | 723.7 |
| i002 | 51,247 B | 55,063 | 712.9 |
| i003 | 105,232 B | 107,892 | 683.1 |
| i004 | 105,496 B | 110,521 | 697.0 |
| i005 | 16,413 B | 18,669 | 747.2 |
| i006 | 177,172 B | 185,295 | 695.9 |
| i007 | 60,540 B | 64,285 | 705.5 |
| i008 | 24,506 B | 26,807 | 723.9 |
| **total** | **552,993 B** | **582,079** | **score 711,146** |

\* scale = the contest's reference size for the instance (an exact answer
at the scale's size earns 666.67 points).

- **Score 711,146** — the house baseline scores **420,399** on the same
  set, so this entry beats it by 290,747 points (+69%). All 8 instances
  answered, all pixel-exact (verified independently with PIL and ffmpeg).
- **vs the stored input:** 552,993 B out of 29,499,744 B in — 98.1%
  smaller (the inputs are unfiltered, uncompressed RGBA).
- **vs the baseline's output:** 552,993 B vs 708,151 B — 155,158 B
  (21.9%) smaller.
- **Runtime:** ~23 s for the whole set on this machine (limit 60 s).
- **Determinism:** two runs produce byte-identical outputs (sha256
  verified); the official local grader reproduced the entry byte for
  byte (L1 regrade).
- **Repo size:** ~26 KB, 4 files (limit 1 MiB).

## Files

- `main.ts` — entrypoint (Node 22, `node main.ts`).
- `png.js` — the encoder (decoder, forms, filters, screen, splits).
- `LICENSE` — MIT.
- `.makefun/owner.json` — payout wallet claim.

## Submission (for the repo owner)

1. Create a public GitHub repo (e.g. `makefun-png-squeeze`) and push
   these files to its `main` branch.
2. On https://make.fun/bounty/png-squeeze-01-run-20261127 click
   **Submit an entry**, paste the repo URL (or the commit link) and the
   bundle if asked — this bounty needs no bundle or transcripts.
3. Sign the submission in the linked Solana wallet (the owner wallet
   is `5cmSw2uQJRdSuicmWEzKyXcarQU6gAH5s5Js1GFkjBjK`).
4. Deadline: 2026-11-29 12:00 +07. At most 10 submissions/day, 20
   total; the most recent before the deadline is final.
