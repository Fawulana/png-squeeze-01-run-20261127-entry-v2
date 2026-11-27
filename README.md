# png-squeeze-01-run-20261127-entry-v2

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Fawulana/png-squeeze-01-run-20261127-entry-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Fawulana/png-squeeze-01-run-20261127-entry-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder built for make.fun's **“Squeeze screenshots into the smallest
PNG, 27 November 2026”** bounty
([png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127), $100 in USDC).

`main.ts` (Node 22, standard library only, deterministic, offline) reads each
`/input/<id>/image.png` (1280×720 RGBA) and writes the smallest pixel-identical PNG it can
to `/output/<id>/image.png`:

- **Colour-form reduction** — palette (with count, luminance, and greedy
  nearest-neighbour colour orderings), greyscale, grey+alpha, RGB, RGBA, and tRNS keys
  for a single fully transparent value; the smallest form wins per image.
- **Filter screening** — every fixed filter (0–4), minimum-signed-sum and
  fewest-distinct-pairs heuristics at zlib level 6, then a brute-force per-row pass
  (each row's five filters weighed by a real zlib run) on the winning form.
- **Final compression sweep** — zlib level 9 with strategy variations, plus a built-in
  optimal-parse DEFLATE: hash-chain LZ77 match finding, a dynamic-programming optimal
  parse under Huffman code lengths from a package-merge length-limited code, iterated
  until the stream stops shrinking. The smallest stream wins.

## Run locally

```sh
MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=<output-dir> node main.ts
```

Without the environment variables it reads `/input` and writes `/output`, as the
grader runs it.
