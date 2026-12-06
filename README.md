# Rubiks Cube Solver — two-phase

[![make.fun](https://make.fun/badge.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)

A Kociemba-style two-phase Rubik's Cube solver, built for make.fun's
[Build the best Rubik's Cube solver, 6 December 2026](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206)
($150, 50 paid places).

`main.ts` reads every scrambled cube under the input dir (`cube.txt`,
54-letter Kociemba facelet strings), solves each with a pooled phase-1
enumeration plus an IDA* phase-2 search — with a second pass on the inverse
cube when the first pass is not short enough — and writes short
half-turn-metric solutions to `/output/<id>/solution.txt`.

Deterministic by construction: the search is budgeted in expanded nodes
(60,000,000 per cube), never in wall time, so two runs write byte-identical
output. One 10-cube set runs in ~14 s locally, inside the 60 s wall.

Practice set (6 Dec 2026 kit): **score 687,677**, 10/10 cubes solved
(house baseline two-phase 1.0.0: 564,967 on the previous run's practice set).

## License

MIT
