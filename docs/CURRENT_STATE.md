# Current state — 2026-12-23
Source ZIP commit `daa02dbcb1507920d343b71f45a9f12573cd5e34`. Canonical `index.html` identifies itself as 3.47.22; older `index. html` identifies itself as 3.47.17. Live deployment not checked.

Source confirms implementation paths for bilingual schematic and geographic maps, route alternatives, rail timing, mixed routing, address lookup, pedestrian routing, TRA live/scheduled merging, bus ETA and vehicle fetches, and local bus departures. These are code-presence findings, not functional test results. The schematic contains cautionary text about approximate distances and non-official estimates; some wording may be stale relative to newer live features.

No browser, API or mobile regression tests were run. Confirm actual behavior before marking features accepted. See ARCHITECTURE.md for file and function inventory.
