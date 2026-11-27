# Diff two texts faster — an exact, faster makefun-diff

[![Bounty](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/Robekk/makefun-diff-speed-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/Robekk/makefun-diff-speed-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

Entry for the make.fun bounty [diff-speed-01-run-20261126](https://make.fun/bounty/diff-speed-01-run-20261126): a drop-in replacement for makefun-diff 1.0.0 that returns its exact patch for every input, in less CPU time.

`solve.js` implements the same rule — common prefix and suffix kept, then Myers's greedy search with the furthest-into-the-old-text choice and the deletion winning ties, hunks with 3 lines of context — but keeps the search state in typed arrays: one integer per diagonal plus one byte recording which predecessor won it. The edit history is reconstructed by walking those decisions back from the finishing diagonal instead of allocating a path object per step. On the kit's practice set it answers all 4 cases identically to the reference and runs the set about 2.4× faster than the house baseline's `run()`.

## Run

`node main.ts` reads `/input/cases.json` and writes `/output/answers.json` (or the `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` stand-ins). No dependencies.

## License

MIT — see `LICENSE`.
