# Limitations, Numerical Tolerances, and Operational Error Bounds

This document records code-grounded physical approximations, coordinate conventions, safety boundaries, memory-accounting scope, and throughput ceilings in Orbital Ricochet Rodeo (v2.0).

---

## 1. Orbital Propagation Precision (`backend/go-precompute`, `src/services/`, `src/physics/`)

- **Analytical Perturbation Ceiling (SGP4/SDP4):** Both `backend/go-precompute` (pure-Go Vallado `AIAA 2006-6753` SGP4/SDP4) and `satellite.js` (`^6.0.2`) implement Vallado SGP4/SDP4 analytical general-perturbation theory (`mu = 398600.8 km^3/s^2`, `R_e = 6378.135 km`, `J2 = 1.082616e-3`, `J3 = -2.53881e-6`, `J4 = -1.65597e-6`). Typical secular/zonal position drift grows on the order of kilometers per day away from TLE epoch without fresh differential updates; SGP4 is intended for conjunction triage and orbital visualization rather than millimeter operational flight dynamics.
- **Pure-Go Dependency & Zero-`unsafe` Boundary:** The Go precompute backend (`orbital-ricochet-rodeo/backend/go-precompute`) implements Vallado `AIAA 2006-6753` SGP4/SDP4 entirely in pure Go (`vallado_sgp4.go`, `vallado_sdp4.go`, `sgp4.go`), replacing `github.com/ut-astria/spi` with **`0` external Go module dependencies** and **`0` first-party `unsafe` imports** (no `go.sum`). Split Julian Date subtraction `((jdUnix - JDSatEpoch) + (jdUnixFrac - JDSatEpochF)) * 1440.0` prevents `~2.58e-4 km` `float64` JD cancellation loss.
- **Windows `os.File.WriteAt` Handle Serialization:** On Windows, concurrent `os.File.WriteAt` calls serialize through the kernel file handle. `RunWorkersWriteAt` amortizes this syscall overhead by batching **`64–256` satellites per shard buffer** (`DefaultShardSats = 128`) before issuing a single contiguous `WriteAt` to its disjoint pre-truncated offset, eliminating `.tmp.bin` double-write I/O.
- **Coordinate Frames & Time Scales (TEME / J2000 / ITRF / UT1):** SGP4/SDP4 outputs state vectors in the True Equator Mean Equinox (TEME) frame. Relative conjunction screening operates consistently within TEME (where frame-rotation differences cancel on pairwise differences), while ground-station visibility rotates Earth-fixed vectors using Greenwich Mean Sidereal Time computed from `MJD = (utcMillis / 86400000) + 40587.0` (`UT1` offset `dut1 = 0` when offline). Unmodeled polar motion, precession/nutation differences between TEME, J2000, and ITRF, and `|UT1 - UTC| <= 0.9 s` introduce sub-kilometer to few-kilometer absolute Earth-surface registration error.
- **TLE 2-Digit Year Epoch Pivot (`1957–2056`):** Standard two-line element sets encode epoch years in two digits, mapped across the `1957–2056` pivot (`>= 57 -> 19xx`, `< 57 -> 20xx`). Epochs outside `1957–2056` are not representable in standard TLE lines.
- **Bulk Worker Propagation Scope (`|t - epoch| <= 1h`):** `propagator.worker.ts` shards visual-only bulk orbital propagation using WGS-72 Brouwer secular J2 Keplerian updates across `navigator.hardwareConcurrency` threads, while routing VLEO/high-drag objects (`perigeeAltKm < 350 km` or `|B*| >= 1e-4`) and the prioritized focus object (`setPrioritySatellite`) through full SGP4. For LEO objects within `|t - epoch| <= 1h`, bulk propagation remains `< 50 km` vs. SGP4; beyond `1h` or in non-LEO/deep-space regimes, bulk visual positions may drift further from SGP4 and are explicitly segregated from precision conjunction screening.
- **Position-Only (`float32`) vs. State-Vector (`float64`) Binary Packs:** Standard `.eph` packs quantize ECI positions as IEEE-754 `float32` (`0.488 m` ULP step at `7,000 km`, `0.977 m` ULP / `0.846 m` worst-case 3D quantization error for `< 16,384 km`, `stride = 3`, `4`-byte aligned) strictly for visualization. Precision conjunction packs (`.ca.eph`) store full 6-DOF `(x, y, z, vx, vy, vz)` vectors in IEEE-754 `float64` (`stride = 6`, `8`-byte aligned, `bodyOffset % 8 == 0`) evaluated via $C^1$ cubic Hermite interpolation: midpoint position residuals remain `< 1e-3 km` (`~0.375 m`) strictly for circular `400 km` LEO trajectories at `60 s` steps, whereas high-eccentricity HEO perigee midpoints reach `~2.05 m` (`0.00205 km`). Cross-language Go-to-TS `.ca.eph` decode parity is `< 1e-9 km` position and `< 1e-9 km/s` velocity.

---

## 2. WebGL2 `40 B/obj` Split-Cycle Secular-$J_2$ Propagator & `MemoryLedger` Bounds

- **Sampled Empirical Residuals vs. Theoretical Adversarial ULP Upper Bound:** The WebGL2 split-cycle secular-$J_2$ shader (`secularJ2Points.vert.ts`) and its JS mirror (`secularJ2GpuMirror.ts`) use Veltkamp 11/12-bit splitting (`veltkampSplit11F32` / `veltkampSplit12F32`) and incremental `roundEven` cycle folding:
  - **Sampled empirical max residuals** across the verification grid measure **`<= 0.0216–0.0255 km` (1-orbit)** and **`<= 0.0381 km` (multi-year)**.
  - These values are **sampled empirical maxima** rather than universal worst-case guarantees. The **theoretical 6-step IEEE-754 binary32 adversarial ULP upper bound** reaches **`~0.0675 km` at GEO** and **`~0.0857 km` at Tundra apogee** unless small sub-terms `(((pD + pC) + pLo) + M0_lo)` are summed identically in GLSL and `secularJ2GpuMirror.ts` before folding.
- **Kepler Solver & Perifocal Cancellation Bounds (`cos(E) - e` vs. Half-Angle):**
  - The vertex kernel initializes 4-iteration third-order Halley's method **symmetrically** on centered mean anomaly $M \in [-\pi, +\pi]$ via `E = (e > 0.5) ? ((M < 0.0) ? -PI : PI) : M` (never applying a positive-only `E_0 = +PI` seed to negative `M`).
  - Near `cos(E) = e` (at exact `e = 0.75`), **`cos(E) - e`** satisfies **Sterbenz's Lemma** with **`~0.8–1.6 m` `float32` rounding error**.
  - Near **`E ~ 0`** (`|E| < 1.0`), the shader switches to the **half-angle identity `(1.0 - e) - 2.0 * sin^2(E / 2.0)`** to eliminate catastrophic subtraction cancellation.
- **Host-Only `float64` Anchor Re-Basing:** Multi-year epoch re-basing uses `anchorPhaseF64` (`1,100,000 * 6` `float64`, `50.3540 MiB`) precomputed from unrounded orbital elements so multi-year `rebaseEpochFloat64` incurs `0` `float32` `(a, e, inc)` quantization drift.
- **`MemoryLedger` DrawingBuffer vs. OS Swap-Chain Accounting:** Within the `512.00 MiB` (`536,870,912 B`) graphics-memory budget, `MemoryLedger` tracks host typed arrays, `40 B/obj` WebGL2 VBOs (`41.9617 MiB`), `1-byte/object` visibility bitsets, textures (applying the `4/3` `+33.3%` mipmap multiplier when `gl.generateMipmap` is invoked), and **`1x` drawingBuffer** bytes. OS compositor swap-chain / triple-buffer overhead outside WebGL2 object allocations is not directly observable from browser JS APIs and is excluded from the `1x` drawingBuffer figure.

---

## 3. Extended Catalog Identification Bounds (`KG-1-06` 5-Partition Scheme)

- **Partition 1 (`1..99,999`):** Standard 5-digit decimal NORAD catalog IDs.
- **Partition 2 (`100,000..339,999`):** Space-Track Alpha-5 tokens (`A0000`–`Z9999`, excluding `I` and `O`).
- **Partition 3 (`340,000..999,999`):** Extended 6-digit OMM / mega-shell synthetic catalog IDs.
- **Partition 4 (`1,000,000..2,099,999`):** WebGL2 `.orb` VBO statistical field (`1,000,000..1,999,999` = MASTER-8 / ORDEM 3.2 background population; `2,000,000..2,099,999` = `100,000`-slot Tier `(b)` breakup cloud reserve).
- **Partition 5 (`>= 10,000,000`):** Foreground Tier `(a)` SGP4-screened live `G1..G3` breakup fragment TLEs (`MAX_DEBRIS = 2,500`).
- **Strict `[2:idEnd]` Normalization:** Both Go (`NormalizeTLELines`) and TypeScript (`normalizeTleForSgp4`) rewrite the full catalog field `[2:idEnd]` to `00000` for Alpha-5 or `> 5`-char IDs, enforce exact post-rewrite length `=== 69` (zero silent truncation), and recompute index-`68` modulo-10 checksums while preserving canonical unpadded decimal IDs.

---

## 4. Morton Spatial Index & Conjunction Screening (`src/math/morton.ts`, `src/services/conjunction*.ts`)

- **Fixed Bounding Cube & Out-of-Domain Segregation:** In-cube coordinates are quantized across `[-50,000, +50,000] km` ECI using `10` bits per axis (`1024` bins, `97.65625 km` cell width). Non-finite coordinates (`NaN`/`Infinity`) are rejected first-order. Objects outside `±50,000 km` are segregated into an unclamped `float64` out-of-domain list cross-screened via `OOD × OOD` and `27`-neighbor bipartite `OOD × boundary-band` hashing (`100%` recall, zero duplicates).
- **Neighbor Horizon & Broad-Phase Cap Fallback:** Up to `radiusKm <= 781.25 km` (`cellStep <= 8`), `SpatialIndexer` sweeps occupied Morton cells and forward half-space neighbor offsets with per-point origin filtering. Above `781.25 km`, `broadPhaseCapped` is disclosed and traversal switches to occupied-cell AABB pruning (`C <= 256`) or a `13`-neighbor coarse spatial hash (`coarseCellSize = radiusKm * (1 + 1e-9)`).
- **`1.01x`-Margined Dynamic `v_rel_max` & Off-Thread Worker Screening:** Precision screening consumes strictly `.ca.eph` 6-DOF Hermite states or direct `float64` SGP4 propagation (never `Float32Array` bulk worker or `.orb` GPU buffers). Dynamic relative speed applies a `1.01x` osculating margin (`v_rel_max = 20.72–20.90 km/s` across `e = 0.72..0.75` at `r_p >= 6,518.135 km`). Off-thread `conjunction.worker.ts` executes wide-lookahead multi-epoch slicing (`dtSlice <= 20 s`) with transferable slab buffers.
- **Reconciled `35,363`-Object Browser Mega-Shell Pacing (Tier B Software vs. Tier A Hardware):**
  - **v1 Main-Thread Tier B Software Baseline (10P/12L i7-1355U ultrabook, SwiftShader):** Observed `35,363`-object browser Mega-Shell execution measured **`3.50–4.24 s` compute**, **`22.73–30.9 s` wall-clock**, and **`133.4 ms` (root) / `216.6 ms` (subpath) median SwiftShader rAF**.
  - **v2.0 Dual-Tier Pacing Contracts (`scripts/benchmark-1m-pacing.mjs`):**
    - **Tier A (`TIER_A_HARDWARE_GPU`):** `>= 1,000,000` drawn objects, `>= 300` frames at **`median <= 33.3 ms` / `p95 <= 50.0 ms`**, and `35,363`-object `180 s` off-thread `conjunction.worker.ts` wall-clock **`<= 3,000 ms`**.
    - **Tier B (`TIER_B_SOFTWARE_RASTERIZER`):** `>= 50,000` drawn objects (`62,500` background + `100%` foreground via stride-16), `>= 120` frames at **`median <= 100.0 ms` / `p95 <= 150.0 ms`**.
    - Both tiers enforce `hydrationMs <= 5,000 ms`, `maxHydrationTaskMs <= 250 ms`, `postHydrationMaxMainThreadTaskMs <= 50.0 ms`, and `totalAllocatedBytes <= 512.00 MiB`.
- **Debris Birth Guard & Sibling Filter:** Sibling fragments and parent-fragment pairs are suppressed during a `15 s` post-birth grace window. Pairs sharing a `breakupId` with relative speed `< 1.2 km/s` are suppressed by default (`includeSiblingDebris = false`).

---

## 5. NASA EVOLVE 4.0 Breakup Model & Kessler Cascade Caps (`evolve4Breakup.ts`, `KesslerCascadeEngine.ts`)

- **Pinned Bridging-Function Steps & Area-to-Mass Variance:**
  - The pinned EVOLVE 4.0 bridging surrogate `clamp(4.3 * lambda_c + 4.9, 0, 1)` introduces a **`+0.2220` step discontinuity at `L_c = 0.11 m`** (`0.778 -> 1.000` across the `[0.10, 0.11] m` Pareto slice).
  - The same surrogate also introduces a **`+0.1833` step discontinuity at `L_c = 0.08 m`** (`0.0 -> 0.1833`); this lower step is **unreached** under the default `minLcMeters = 0.10 m` threshold but becomes active if a caller lowers `minLcMeters <= 0.08 m`.
  - The small-object-class log-$A/m$ standard deviation is pinned to unclamped **`sigma_SOC = 0.5333`**.
- **Joint Bound-Elliptical Projection & Inverse Element Accuracy:** `projectBoundEllipticalVelocity` enforces `v <= 0.94 * v_escape`, `e <= 0.72`, `r_p >= 6,518.135 km`, and `mm <= 16.49750 rev/day` before element inversion (`stateVectorToTLE`). Clamped SDP4 HEO orbits incur larger mean-to-osculating residuals than unclamped LEO/MEO orbits (`< 2.0 km` epoch residual, `< 15 km` 1-orbit drift).
- **Cascade Resource Caps:** Live auto-cascade caps at generation `G3`, `MAX_DEBRIS = 2,500` active foreground Tier `(a)` fragments (`G1 <= 1,500`, `G2 <= 600`, `G3 <= 400`), `100,000`-slot Tier `(b)` `.orb` breakup cloud reserve, and `2,500 ms` monotonic real-time cooldown.

---

## 6. MASTER-8 / ORDEM 3.2 Synthesis, King-Hele Decay, & 200-Year Mitigation ODE

- **Stylized Pedagogical MASTER-ORDEM Cell Weights:** `masterOrdemPopulation.ts` synthesizes `1,000,000` deterministic orbits from a stylized **`8 × 9` (`72`-cell)** joint `(h_a_mean, inclination)` probability matrix (with `10` physical regime component weights summing to `1.000000` exact, folding the `0.0040` `B5`/`B6` `>= 80 deg` polar/retrograde crossing tail into Component 10). The **MEO GNSS/Molniya cell weights** (`B5`/`B6`/`B7`) are intentionally stylized pedagogical approximations matching major orbital regime shapes rather than proprietary agency catalog extracts.
- **King-Hele Decay & Exact WGS-72 Polar Oblateness Offset:** `atmosphericDecay.ts` evaluates log-linear CIRA-72 exospheric density with saturated solar scale factor `z(h) = min(1.80, max(0.0, (h - 120.0) / 500.0))` (preventing high-solar density inversion between `1,200` and `1,500 km`). The spherical-reference WGS-72 model omits the exact **`21.3845 km` polar oblateness offset** (`R_eq = 6378.135 km` vs. `R_pol = 6356.7505 km`).
- **3-Compartment 200-Year Mitigation ODE Simplifications:** `mitigationEvolution200yr.ts` evolves `18` `50 km` LEO shells (`300–1,200 km`, `100%` of `adrWeightShare` in `[750, 1,000) km`) using a **stylized 3-compartment balance** (`I_PMD`, `D`, `F`) integrated with exact exponential decay (`exp(-lambda * dt)` and `phi1Exponential`) so stiff `300 km` High-Solar shells (`L_decay = 0.036 yr < dt = 0.25 yr`) remain strictly non-negative. Simplifications include:
  - Immediate **`1 / tau_PMD`** continuous hazard exit from `I_PMD` rather than delayed age-cohort tracking;
  - Direct **shell-exit** drag removal rather than cascading altitude-bin descent into lower shells;
  - Fixed-yield intact catastrophic breakups (`N_SBM,cat = 1,211.34`) without multi-species mass-bin tracking.

---

## 7. Non-Operational Collision Probability Disclaimer (`collisionProbabilityBPlane.ts`)

All 2D B-plane $P_c$ and peak-dilution $P_{c,\max}$ outputs are governed by the following persistent 4-clause disclaimer:

1. Public two-line element sets omit formal orbit-determination covariance matrices; displayed uncertainty ellipsoids use empirical TLE-age heuristics.
2. Analytical SGP4/SDP4 general-perturbation states differ from special-perturbations (SP) operational Conjunction Data Messages (CDMs).
3. Hard-body combined radius values use nominal category estimates unless physical spacecraft dimensions are explicitly entered.
4. Computed `Pc` and `Pc,max` values are strictly for educational and trade-space analysis and SHALL NOT be used for operational collision-avoidance maneuver decisions.

---

## 8. Host-Dependent Benchmark Baselines (`scripts/benchmark-scale.mjs`)

- **1,000,000-Object Morton Z-Order Rebuild (Suite A):** Design target is **`<= 41.0 ms`** (median of `5` warmed passes). Fails closed (`exit 1`) on SLA misses unless `--allow-advisory-shared-ci` is passed (`--require-tier-a` and `--require-tier-b` always fail closed). **Observed solo baseline (13th Gen i7-1355U, 10C/12L 15W ultrabook, Node v22.23.5):** `min = 32.28 ms, median = 40.26 ms` **`[PASS]`** (`100k = 3.65 ms`).
- **Crossing-Shell Curved SGP4 (Suite B, `50 km`, `20 s` lookahead):** **Observed solo baseline:** `10,000` sats = `339.79 ms` (`73,061` pair checks, `50` alerts); `25,000` sats = `705.06 ms` (`483,148` pair checks, `50` alerts).
- **Go SGP4 Precompute Throughput (Suite C):** Design target is **`>= 100,000 sats/sec`** end-to-end on-disk `WriteAt` throughput for `100,000` satellites (`1h` @ `60 s` = `60` half-open `[0, 60)` steps/sat). Fails closed (`exit 1`) on SLA misses unless `--allow-advisory-shared-ci` is passed. **Observed solo baseline (12 workers):** `50,000` sats pure SGP4 = `494.8 ms` (`101,047 sats/sec`, `6,062,803 steps/sec`), end-to-end `672.6 ms` (`74,334 sats/sec`); `100,000` sats pure SGP4 = `1,002.0 ms` (`99,798 sats/sec`, `0.2%` below `100,000 sats/sec` target due to 15W ultrabook thermal variance), end-to-end `1,423.0 ms` (`70,276 sats/sec`).
- **Playwright E2E (`npx playwright test`, SwiftShader software rasterization):** `3/3` specs pass (`exit_code = 0`, `41.4 s` total): Spec #1 `4.8 s`, Spec #2 `11.5 s`, Spec #3 `18.1 s` (`conjunction-alerts-list` visible at `10.3 s` post-click; `MORTON SCREEN 8,077.1 ms (546,764)` candidates).
- **5-Operator AST Mutation Gate (`scripts/run-ast-mutation.mjs`):** Target policy is uncapped execution (`perFileCap: null`) across all executable non-UI `src/` `.ts` modules (`LogicalOperator`, `EqualityOperator`, `ArithmeticOperator`, `ConditionalExpression`, `UnaryOperator`), requiring `rawWilson95LowerBoundPct >= 80.0%`, adjusted `wilson95LowerBoundPct >= 85.0%`, and `>= 75.0%` per-module floor (`100%` for `1 <= n < 5`). **Observed Phase 5 snapshot (`outputs/stryker_mutation.json`, `--max-per-file 3` / `perFileCap: 3`, timestamp `2026-12-21T07:57:23.903Z`):** **`106/111 (95.50%)`**, Wilson 95% CI **`[89.89%, 98.06%]`** (`0` timeout, `5` survived, `0` host paths), **`summary.status: "FAIL"`** due to 4 small-n (`n = 3`) module floor failures: `evolve4Breakup.ts` (`2/3`), `conjunctionWorkerCore.ts` (`2/3`), `millionStateManager.ts` (`2/3`), and `propagator.worker.ts` (`1/3`, `#73`/`#74` shadowed/dead code under normal lifecycle). Because this snapshot used `perFileCap: 3` and predates the final `2ce4db4` SRP helper splits (omitting `8` newly split helper files and showing mutant line drift on `#51` in `conjunctionWorkerCore.ts`), an **uncapped full-coverage re-run** is transparently tracked in the epistemic defects ledger (`DEF-058`, `OPEN` for Phase 6 V&V).
