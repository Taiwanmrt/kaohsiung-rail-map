# Roadmap — historical plan, not completion claims
- 3.47.17: test bus TDX/Worker integration.
- 3.47.18: stop arrivals.
- 3.47.19: route-stop arrivals.
- 3.47.20: moving buses.
Latest recovered artifact reports 3.47.20; actual implementation status of each item must be checked. Continue with verified defects and agreed priorities only. Improve walking connections, address search, label priority, compact route timeline and contextual bus UI as needed. Avoid feature creep.

## Source reconciliation — 2026-12-23
Uploaded repository snapshot confirms `index.html` version 3.47.22, commit `daa02dbcb1507920d343b71f45a9f12573cd5e34`. Earlier version references above are historical, not the current baseline. Live deployment and complete Git history remain unverified.

## Predictive Modeling & API Optimization

Status: Planned — Research & Development
Baseline: v3.47.22
Approved: 2026-12-23

Objectives

- Reduce external API dependency and request frequency.
- Improve transport data loading speed.
- Maintain reliable arrival predictions.
- Keep infrastructure costs at 0 NT$.
- Ensure scalability and maintainability.

Development phases

Phase 1 — Data Source Research

- Investigate free municipal ETA and GPS data sources.
- Evaluate TDX usage and response sizes.
- Separate static schedules from real-time data.

Phase 2 — API Optimization

- Shared server-side caching.
- Adaptive polling.
- Request deduplication.
- Field projection.
- Data freshness validation.

Phase 3 — Predictive Modeling

- Estimate vehicle positions between verified GPS updates.
- Use route geometry, direction and available movement data.
- Clearly distinguish observed and predicted positions.
- Stop predictions when source data becomes unreliable.

Phase 4 — Rendering Optimization

- Context-aware rendering.
- Viewport culling.
- Minimal, context-dependent vehicle animation.
- Optimize performance on mobile devices.

Phase 5 — Validation

- Compare predictions against actual GPS updates.
- Measure prediction accuracy, API consumption and loading speed.
- Perform regression testing before production integration.

Constraints

- No paid APIs or infrastructure.
- No misleading real-time indicators.
- No unnecessary animations or visual clutter.
- Preserve existing application functionality.
- Experimental features must be tested separately before integration.
