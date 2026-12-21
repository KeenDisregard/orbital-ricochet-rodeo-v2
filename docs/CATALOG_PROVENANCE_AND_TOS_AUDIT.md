# Catalog Provenance and Terms-of-Service Audit

This document records the provenance, offline air-gap posture, licensing boundaries, and SHA-256 integrity fingerprints for ephemeris and TLE data bundled with Orbital Ricochet Rodeo (v2.0).

---

## 1. Bundled Data Asset Inventory (`public/data/ephemerides/`)

All bundled ephemeris and TLE datasets are self-contained on disk. No external network calls occur during application startup, simulation, screening, or build.

| File | Bytes | SHA-256 | Provenance Classification |
| :--- | ---: | :--- | :--- |
| `go_verification.eph` | `34804` | `66de2dabc5c17d9dfffdb15a31e9d15d0ccbc852b9c1aacd3f2ccbd6120a5aaf` | Generated offline from `regression.tle` via `backend/go-precompute` |
| `manifest.json` | `1290` | `c71a9e9ed908b45e6813076049730c69b3db777412bd2e40e093a703d49719b7` | Local build-time pack manifest (`float32` visual packs) |
| `regression.tle` | `457` | `dfaf501ffbe83ca0977ceb66aae4e9d5e8e6f8c2fb7321f0ac2945d474093b10` | Public-domain historical verification TLE fixture (ISS 25544 + test object) |
| `synthetic-tles.json` | `195079` | `80ba2b046c62604418cf0173674a4882c367e11311dc3dd8681f3290fb9bea12` | 100% synthetically generated TLE catalog (no external redistribution restriction) |
| `synthetic.eph` | `17319396` | `804535e6a2bd9c63fe93c39cccb38ef01cd92af830a7d8630ffdcc52ecf20ac2` | Generated offline from `synthetic-tles.json` via `backend/go-precompute` |
| `tle-catalog.json` | `2466108` | `bc14725685c59fb230479e07cde2d876fd8d1b03d0c23fe97dc9d1c4b1b919b0` | Offline snapshot of public orbital element sets for local demonstration |

---

## 2. Offline Air-Gap & Network Policy

- Build-injected Content Security Policy (`vite.config.ts`):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self';`
- Remote time synchronization in `TimeService` is disabled unless `VITE_ENABLE_REMOTE_TIME_SYNC === 'true'` is explicitly configured at build time.
- Optional ingestion utility `scripts/fetch-celestrak.js` is strictly manual CLI tooling and is never imported or invoked by the browser bundle, dev launcher, or test suites.
- `Start_ORR_Dev.cmd` enforces `npm ci --offline` so local dependency synchronization never fetches from external registries.

---

## 3. Clean-Room & Third-Party Dependency Status

- **Proprietary Hold:** `LICENSE` retains `PROPRIETARY AND CONFIDENTIAL` terms (`"private": true` in `package.json`).
- **Go Precompute Backend:** `backend/go-precompute/go.mod` contains **zero external Go module dependencies** and **zero first-party `unsafe` imports** (pure-Go Vallado `AIAA 2006-6753` SGP4/SDP4).
- **Pre-Distribution Legal Gate:** Before any public redistribution of bundled third-party-derived TLE snapshots (specifically `tle-catalog.json`), conduct an explicit legal and Terms-of-Service review covering source attribution and redistribution terms (e.g., CelesTrak / Space-Track policies). Synthetic populations (`synthetic-tles.json`, `synthetic.eph`, and runtime `1,000,000`-object MASTER-8 / ORDEM 3.2 stylized synthesis) carry no third-party catalog redistribution restrictions.
