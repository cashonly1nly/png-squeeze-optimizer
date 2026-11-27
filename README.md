# png-squeeze-optimizer

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/cashonly1nly/png-squeeze-optimizer/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/cashonly1nly/png-squeeze-optimizer/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for screenshots, built for make.fun's
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC).

## What it does

`main.ts` (Node 22, standard library only, no network) reads each instance at
`/input/<id>/image.png` (1280x720 RGBA) and writes `/output/<id>/image.png`,
lossless — every pixel and channel exact, including fully transparent pixels'
colours. Per instance it:

1. Decodes the PNG with its own decoder (chunk parsing, inflate, unfiltering).
2. Tries colour-type reductions: palette (at most 256 colours, in count and
   luminance order, with tRNS for alpha), grey, grey+alpha, RGB, RGBA, and a
   tRNS key when a single transparent colour exists.
3. Tries per-scanline filter choices: the five fixed filters, adaptive
   minimum-sum and fewest-distinct-pairs heuristics, and a brute-force search
   that weighs each row's filters by real deflate cost.
4. Compresses the best filtered streams with zlib level 9 (several settings)
   and with its own optimal-parse DEFLATE — hash-chain match search (longest
   plus nearest candidate), shortest-path parse, length-limited Huffman codes
   — and keeps whichever stream is smallest.
5. Verifies the output decodes back to the exact input pixels before writing.

The work budget is fixed (no clock reads, no randomness), so two runs produce
byte-identical outputs. Runtime is about 30 seconds for a set of 8 on this
machine, inside the 60-second wall.

## Validation on the practice set

Run against the kit's practice set and scored with the kit's scorer
(`program/scorer/`):

| instance | theme | bytes | points (of 1000) |
|----------|-------|-------|------------------|
| i001 | flat | 12,496 | 718.370 |
| i002 | rich | 51,852 | 705.539 |
| i003 | alpha | 101,187 | 708.097 |
| i004 | grey | 102,463 | 715.271 |
| i005 | flat | 16,552 | 742.251 |
| i006 | rich | 173,911 | 707.624 |
| i007 | alpha | 60,890 | 701.871 |
| i008 | grey | 24,897 | 714.158 |

**Practice score: 714,148** (all 8 instances answered exactly), versus
**420,399** for the house baseline fixed-paeth 1.0.0 on the same set.
Two runs on the practice set produce byte-identical outputs.

## Run it

```sh
node main.ts
```

Reads `/input`, writes `/output`; override with `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`.
