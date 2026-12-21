# Orbital Ricochet Rodeo (v2.0)

> **Educational Work in Progress (Non-Operational):** Built for exploring orbital debris dynamics, Kessler cascade mechanics, and high-scale browser astrodynamics. Not for conjunction avoidance, screening operations, maneuver planning, or flight safety.

**High-scale 3D orbital debris visualizer, `1,000,000`-object WebGL2 split-cycle secular-$J_2$ field, off-thread conjunction radar, NASA EVOLVE 4.0 Kessler cascade simulator, 2D B-plane $P_c$ & 200-year mitigation engine, 5-stage ADEPT interactive walkthrough, and pure-Go Vallado `AIAA 2006-6753` SGP4/SDP4 ephemeris compiler.**

---

## Key Capabilities

- **Adaptive 3D Rendering & `1M` Split-Cycle GPU Field (`src/components/`, `src/shaders/`, `src/physics/secularJ2GpuMirror.ts`):** React 19, TypeScript 5.9, Vite 7, `@react-three/fiber` / `@react-three/drei`, Three.js, and Zustand 5. Supports `<SatelliteConstellation />` (`InstancedMesh`, `<= 20,000`), `<SatellitePoints />` (`GL_POINTS` LOD, `> 20,000`), and `<MillionObjectField />` (`40 B/obj` WebGL2 split-cycle secular-$J_2$ shader with `1,000,000` background objects + `100,000`-slot Tier `(b)` breakup cloud reserve, Tier A hardware GPU & Tier B software stride-16 pacing, and `512 MiB` `MemoryLedger`).
- **Off-Thread Conjunction Radar (`SpatialIndexer.ts`, `ConjunctionService.ts`, `conjunction.worker.ts`):** 30-bit Morton Z-order sorting (`[-50,000, +50,000] km`, `97.65625 km` cell resolution, plus unclamped `float64` out-of-domain cross-screening) paired with `1.01x`-margined dynamic `v_rel_max` (`20.72–20.90 km/s`) and transferable off-thread `float64` `.ca.eph` Hermite / curved SGP4 screening.
- **NASA EVOLVE 4.0 Breakup & Historical Presets (`evolve4Breakup.ts`, `historicalPresets.ts`, `KesslerCascadeEngine.ts`):** Seed-pinned `FY1C_2007`, `IRIDIUM33_COSMOS2251_2009`, and `COSMOS1408_2021` breakups with dual-tier Tier `(a)` SGP4-screened fragments (`G1`–`G3`, `MAX_DEBRIS = 2,500`) and Tier `(b)` WebGL2 `.orb` cloud reserve.
- **MASTER-8 / ORDEM 3.2, King-Hele Decay, & 200-Year Mitigation (`masterOrdemPopulation.ts`, `atmosphericDecay.ts`, `mitigationEvolution200yr.ts`):** Stylized `72`-cell `1,000,000`-object population synthesizer, SI CIRA-72 King-Hele lifetime quadrature, and positivity-preserving `18`-shell (`750–1,000 km` ADR) `200`-year policy comparator.
- **2D B-Plane $P_c$ / $P_{c,\max}$ & Phase-Space Diagnostics (`collisionProbabilityBPlane.ts`, `phaseSpaceAndDensity.ts`):** Double-precision Cody `erf64`/`erfc64` 1D Gauss-Legendre B-plane quadrature, peak-dilution $P_{c,\max}$, and persistent 4-clause non-operational disclaimer.
- **5-Stage ADEPT Walkthrough & Linked 2D `<canvas>` Plots (`walkthroughEngine.ts`, `diagnosticBrushBus.ts`):** Interactive curriculum synced to live engine mutations and WCAG 2.1 AA Okabe-Ito diagnostic plots.
- **Pure-Go Vallado `AIAA 2006-6753` Precompute Backend (`backend/go-precompute/`):** Zero external Go module dependencies, zero first-party `unsafe` imports, shard-batched `os.File.WriteAt` output (`DefaultShardSats = 128`), and `-precision both` dual `.eph`/`.ca.eph` compilation with 5-partition catalog ID support.

See [docs/LIMITATIONS_AND_ERROR_BOUNDS.md](./docs/LIMITATIONS_AND_ERROR_BOUNDS.md) and [docs/CATALOG_PROVENANCE_AND_TOS_AUDIT.md](./docs/CATALOG_PROVENANCE_AND_TOS_AUDIT.md) for physical approximations, error bounds, provenance fingerprints, and operational disclaimers.

---

## Quick Start

### Prerequisites
- Node.js 20+ and npm
- Go 1.23+ (for `backend/go-precompute`)

### 1-Click Windows Launch & Smoke Check
Run `Start_ORR_Dev.cmd` from the repository root to verify `npm`, synchronize packages via `npm ci --offline` when `package-lock.json` changes, and start the Vite dev server at `http://127.0.0.1:5173`.
Run `Start_ORR_Dev.cmd --smoke-check` to execute headless Vite and pure-Go precompute verification checks.

### Frontend Development & Build
```bash
npm ci --offline
npm run dev
npm run build
npm run preview
```

### Pure-Go SGP4/SDP4 Precompute Engine
```bash
cd backend/go-precompute
go build -trimpath -ldflags="-s -w" -o precompute.exe .
go test -count=1 -v ./...
```

---

## Reproducible Benchmarks & AST Mutation Testing

- **Scale Benchmark (Suite A Morton 10k–1M, Suite B Crossing-Shell SGP4, Suite C Go `WriteAt`):**
  ```bash
  npm run benchmark
  ```
  Supports `--skip-go`, `--require-tier-a`, `--require-tier-b`, and `--allow-advisory-shared-ci`.
- **Dual-Tier `1M` Frame Pacing Benchmark:**
  ```bash
  npm run build
  npm run benchmark:pacing -- --require-tier-b
  ```
  Pass `--require-tier-a` on hardware GPU hosts (`<= 33.3 ms` median / `<= 50.0 ms` p95, `>= 1,000,000` drawn) or `--require-tier-b` on SwiftShader software CI (`<= 100.0 ms` median / `<= 150.0 ms` p95, `>= 50,000` drawn).
- **5-Operator AST Mutation Testing (`outputs/stryker_mutation.json`):**
  ```bash
  npm run mutation
  ```
  Runs uncapped `LogicalOperator`, `EqualityOperator`, `ArithmeticOperator`, `ConditionalExpression`, and `UnaryOperator` mutations in an isolated temp copy, reporting point estimate, exact 95% Wilson CI lower bound (`>= 85.0%`), and per-module floor (`>= 75.0%`).

---

## Verification

- **Unit & Integration Tests (Vitest):** `npx vitest run`
- **Go SGP4/SDP4 & Binary Format Tests:** `go test -count=1 -v ./...` inside `backend/go-precompute`
- **Headless Chromium E2E Tests (Playwright):** `npm run build` followed by `npm run test:e2e`

---

## License

Released under the [MIT License](./LICENSE) (Copyright (c) 2026 Evan Driscoll). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for third-party open-source attributions.
