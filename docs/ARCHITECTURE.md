# Architecture — source snapshot 2026-12-23
Commit recorded in ZIP: `daa02dbcb1507920d343b71f45a9f12573cd5e34`.

- `index.html`: 5,955 lines, integrated HTML/CSS/JavaScript; version 3.47.22. No separate frontend build inferred. `index. html` (space) is a distinct older 3.47.17 file; do not edit it by mistake or delete without approval.
- Schematic SVG rail map: route generation (`routeAlongLine`, `routeViaSingleTransfer`), route focus and rendering (`showRoute`, `drawSelectedRoute`), timing (`evaluateRoute`, `startRailTiming`).
- City map: Leaflet 1.9.4 loaded from unpkg with jsDelivr fallback; OSM tiles; ArcGIS and Overpass geometry sources. Bus data loaded by `getBusSnapshot`; mixed routing by `mixedShortest` / `showMixedRoute`.
- Address search: `AddressEngine`, local `address-data/` (5,364 files), Photon and Nominatim fallbacks; `showWalking` uses OSM routed-foot endpoint. Google Maps external links also present.
- Backend: `kaohsiung-arrivals-worker-v3_36.js` (690 lines), configured in `wrangler.toml`. Cloudflare Durable Object binding `TDX_TOKEN_MANAGER`, class `TdxTokenManager`, migration `tdx-token-v1`. Required environment names `TDX_CLIENT_ID`, `TDX_CLIENT_SECRET`; never publish values. Health endpoint reports version 3.45, distinct from filename and frontend version.
- Worker routes: `/health`, `/arrivals`, `/train-stops`, `/departures`, `/tra-journeys`, `/bus-shape`, `/bus-eta`, `/bus-vehicles`, `/bus-test`. Frontend calls live bus ETA and vehicle endpoints. Deployment and live behavior not verified.
- Data: compressed address archives and bus stop-of-route snapshot dated 2026-11-11; embedded local bus departures snapshot dated 2026-12-23; TRA data files listed below.
- Manifest provides standalone display and icons; offline functionality not established.
- GitHub Actions: GTFS builder, diagnostic and freshness check; address import; TRA ODS builder, check and publisher. Publisher cron 13:17 UTC (21:17 Taiwan). Review workflow code before triggering or modifying.
- Test pages: `address-test.html` (Address Search Lab), `travel-time-test.html` (Travel Time Lab v0.7).

## TRA data inventory
- `tra-data/2026-12-22.json`
- `tra-data/2026-12-23.json`
- `tra-data/2026-12-24.json`
- `tra-data/2026-12-25.json`
- `tra-data/2026-12-26.json`
- `tra-data/2026-12-27.json`
- `tra-data/2026-12-28.json`
- `tra-data/2026-12-29.json`
- `tra-data/2026-12-30.json`
- `tra-data/2026-12-31.json`
- `tra-data/2027-01-01.json`
- `tra-data/2027-01-02.json`
- `tra-data/2027-01-03.json`
- `tra-data/2027-01-04.json`
- `tra-data/2027-01-05.json`
- `tra-data/manifest.json`

## Design direction
Separate UI, logic, data and API access where practical; do not refactor solely to match this aspiration. Verify external licenses, limits, deployment configuration and data freshness separately.
