# Changelog

All notable changes to Orbital Ricochet Rodeo will be documented in this file.

## [2.0.0] - 2026-12-21

### Added
- Pure-Go Vallado `AIAA 2006-6753` SGP4/SDP4 precompute backend (`backend/go-precompute`) with zero external Go module dependencies, zero first-party `unsafe` imports, shard-batched `os.File.WriteAt` output, and `-precision both` dual `.eph`/`.ca.eph` generation
- WebGL2 `40 B/obj` split-cycle secular-$J_2$ propagator (`secularJ2GpuMirror.ts`, `secularJ2Points.{vert,frag}.ts`) supporting `1,000,000`-object background population plus `100,000`-slot Tier `(b)` breakup cloud reserve with `float64` `anchorPhaseF64` re-basing and `MemoryLedger` accounting
- Transferable off-thread `conjunction.worker.ts` screening pipeline (`ConjunctionWorkerClient.ts`) with `1.01x`-margined dynamic `v_rel_max`
- NASA EVOLVE 4.0 breakup model (`evolve4Breakup.ts`) and historical breakup presets (`FY1C_2007`, `IRIDIUM33_COSMOS2251_2009`, `COSMOS1408_2021`) with dual-tier Tier `(a)`/`(b)` cascade routing
- Self-contained `72`-cell MASTER-8 / ORDEM 3.2 population synthesizer (`masterOrdemPopulation.ts`, `population.worker.ts`), SI King-Hele atmospheric decay (`atmosphericDecay.ts`), and calibrated `18`-shell `200`-year positivity-preserving mitigation engine (`mitigationEvolution200yr.ts`)
- Double-precision Cody `erf64`/`erfc64` 2D B-plane collision probability $P_c$ / Alfano $P_{c,\max}$ dilution evaluator (`collisionProbabilityBPlane.ts`) with 4-clause non-operational disclaimer and bound phase-space diagnostics (`phaseSpaceAndDensity.ts`)
- 5-stage ADEPT interactive walkthrough (`walkthroughEngine.ts`, `diagnosticBrushBus.ts`) and linked 2D `<canvas>` diagnostic plots with WCAG 2.1 AA Okabe-Ito tokens
- Hardened offline CSP (`object-src 'none'; base-uri 'self';`), offline `Start_ORR_Dev.cmd` (`npm ci --offline` + Go `--smoke-check`), fail-closed `scripts/benchmark-scale.mjs` (`--require-tier-a` / `--require-tier-b`), `scripts/benchmark-1m-pacing.mjs`, uncapped 5-operator AST mutator (`scripts/run-ast-mutation.mjs`), and `docs/CATALOG_PROVENANCE_AND_TOS_AUDIT.md`

### Changed
- Removed `github.com/ut-astria/spi` external dependency and `go.sum` from `backend/go-precompute`
- Updated `docs/LIMITATIONS_AND_ERROR_BOUNDS.md`, `design/BINARY_FORMAT_SPEC.md`, `THIRD_PARTY_NOTICES.md`, and `README.md` for v2.0 architecture and disclosures

## [0.2.0] - 2026-12-18

### Added
- React 19, TypeScript 5.9, `@react-three/fiber`, and Zustand 5 3D orbital visualization
- Concurrent Go SGP4 precompute backend (`backend/go-precompute`) with aligned `.eph`/`.ca.eph` output and >99,999 / Alpha-5 NORAD ID support
- Broad-phase 30-bit Morton Z-order `SpatialIndexer` + `float64` TCA `ConjunctionService` live radar
- Interactive Kessler Ricochet cascade engine (`KesslerCascadeEngine`) and `>20,000`-object `GL_POINTS` GPU LOD mode
- 3D `LineOfSight` Earth-horizon links, `Start_ORR_Dev.cmd` launcher, and `scripts/benchmark-scale.mjs` harness
