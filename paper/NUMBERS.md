# Where every number in the paper comes from

Every figure in `main.tex` is measured or counted; nothing is extrapolated. Each one is listed here with its source. The bundle is `741732c2c8c741f1a7ccd450175170eb`, under `demo_dir()/ifc/runs/<bundle>`. The hardware is an RTX 5070 Laptop GPU with an i9-14900HX. When a number changes, update it here and in the paper together.

## Building (Sixty5 demo bundle)

| Number | Source |
|---|---|
| 66,008 elements, 19,600 with open surfaces | plan B6; `manifest.json` (66,008 of 66,010; 2 without geometry) |
| 33.4 M triangles | `.pre` headers of the five disciplines: 176,590 + 1,341,539 + 14,312,528 + 7,132,438 + 10,393,992 = 33,357,087 |
| 1,284 openings; 1,538 rated plates; 2,719 skin objects | `fire/manifest.json`; `GET /api/demo/building` |
| 105 apartments, built 2018–2020 | project credits (memory `sixty5-dataset-provenance`) |
| Pair files checked three times | plan B6: `pierce_bvh_compare`, 3× per cell |

## System

| Number | Source |
|---|---|
| Offsets equal translated input on all 15 cells × 3 offsets | plan A3 (native chat) |
| Sweep of up to 1,024 offsets | worker protocol v4 (`RUNTIME.md`) |
| Containment adds 1.0–5.6 ms | plan A5, measured on all 15 cells |
| Plain path +0.58 % (building cells), +0.34 % (3³) | native chat's cumulative gate f5f8a69 → 96b44f0 (2026-12-11, paired, interleaved); `a8_cumulative_paired.json`, `ps_paired_3x3x3.json` in its scratchpad |

## Ask the building

| Number | Source |
|---|---|
| R1 ≥ 20: 375 passages, 373/373 verifier matches, 2 extras (LED at a 12.5 mm board edge, duct at a narrow corridor wall) | plan, Verification, R1 gate (2026-12-11), against `fire-check.json` |
| R1: six masked joins ≈ 24 ms native | plan C1 masks live check: 23.8 ms per pass |
| R2 ≥ 20: 13,993 rows, 54 open hosts (47 doors), 0 differences | pierce-explorer#25, replay and live (coordinator, 2026-12-11) |
| R2: six containment joins 45–48 ms live | coordinator live check 22.2 + 23.3 = 45.5 ms; frontend live check 22.6 + 25.2 = 47.8 ms |
| R3 ≥ 60: 955 used, 328 unused, 1,267/1,283 agree, 16 flush contacts | plan C5 (R3 verifier, pierce-explorer#8) and D3 |

## What if

| Number | Source |
|---|---|
| Sweep of 41 offsets: 131–223 ms | `<bundle>/sweeps/` recordings of the three presets: 223 / 131 / 196 ms |
| Pierce offset query 4.6–8.4 ms; TOUCH tree 1.5–11 ms, per-element trees 187–632 ms, join 30–364 ms; Face build 5.1–11.3 s, query 65–370 ms; identical pairs at all 15 offsets | `whatif-baselines.json` (E3, 2026-12-11 19:55 UTC, one session) |

## Inside Pierce

| Number | Source |
|---|---|
| structure × ventilation: 865 pairs = 0 / 200 / 665 (A only / both / B only) | `<bundle>/directions/` via replay `/query`; equal live (frontend chat, D6) |
| architecture × electrical: 2,149 of 7,974 pairs only touch; junction boxes 1,603 | plan B5 / E2 (`baselines.json`) |
| TOUCH and Face return the same pairs | E2 (`baselines.json`, 2026-12-11 16:19 UTC): no missing and no extra pair in any cell |

## At paper scale (Table 1)

All numbers come from `frontend/src/demo/paper-scale.json` (F3/F4, measured 2026-12-11T20:18:27Z, one session).

| Number | Field |
|---|---|
| Triangles, pairs | `points[].triangles`, `points[].pairs` |
| Pierce | `points[].pierceLoop.queryMedianMs`, the median of the back-to-back loop (the race's basis). The 5-query medians 0.46 / 6.53 / 24.72 are in `systems.pierce.medianMs`. |
| Face, TOUCH, TDBase | `systems.*.medianMs`; TDBase's pairs `systems.tdbase.pairs`, as reported |
| Answers | `len(points[].pierceLoop.completedMs)`, within the slowest baseline's median |
| 5³ read + upload 3.9 s, BVH 0.23 s | `pierceLoadMs` 3,911, `pierceBvhMs` 226.5 |
