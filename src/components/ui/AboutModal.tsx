import { Info, ShieldAlert, X } from 'lucide-react';

export interface AboutModalProps {
    open: boolean;
    onClose: () => void;
}

export function AboutModal({ open, onClose }: AboutModalProps) {
    if (!open) {
        return null;
    }

    return (
        <div
            className="modal-overlay open"
            data-testid="about-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-labelledby="about-modal-title"
            onClick={onClose}
            style={{ zIndex: 500 }}
        >
            <div
                className="modal-content"
                onClick={(e) => e.stopPropagation()}
                style={{ width: '680px', maxWidth: '94vw', maxHeight: '88vh' }}
            >
                <div className="modal-header" style={{ padding: '10px 14px' }}>
                    <div className="panel-header" style={{ padding: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <Info size={16} color="var(--accent-primary)" />
                        <span id="about-modal-title" style={{ fontWeight: 700, letterSpacing: '0.06em' }}>
                            ABOUT ORBITAL RICOCHET RODEO (v2.0)
                        </span>
                    </div>
                    <button
                        type="button"
                        className="btn"
                        aria-label="Close About modal"
                        data-testid="about-modal-close-btn"
                        onClick={onClose}
                        style={{ padding: '3px 7px' }}
                    >
                        <X size={14} />
                    </button>
                </div>

                <div
                    className="modal-body"
                    style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                        fontSize: '12.5px',
                        lineHeight: 1.5,
                        color: 'var(--text-primary)',
                        padding: '14px 16px'
                    }}
                >
                    <div
                        style={{
                            display: 'flex',
                            gap: '8px',
                            alignItems: 'flex-start',
                            padding: '8px 10px',
                            borderRadius: '4px',
                            border: '1px solid rgba(230, 159, 0, 0.5)',
                            background: 'rgba(230, 159, 0, 0.12)',
                            fontSize: '11.5px'
                        }}
                    >
                        <ShieldAlert size={15} color="#E69F00" style={{ flexShrink: 0, marginTop: '2px' }} />
                        <span>
                            <strong>Educational Work in Progress — Non-Operational:</strong> Built to explore orbital
                            debris dynamics, Kessler cascade mechanics, and high-scale browser astrodynamics. Not for
                            conjunction avoidance, screening operations, maneuver planning, or flight safety.
                        </span>
                    </div>

                    <section>
                        <h3 className="about-section-heading">1. 1,000,000-Object WebGL2 Secular-J₂ Propagator</h3>
                        <p className="about-prose">
                            The interactive background field renders <strong>1,000,000</strong> cataloged-distribution
                            orbits plus a <strong>100,000-slot</strong> secondary breakup cloud reserve inside a single
                            WebGL2 vertex shader (<code>src/shaders/secularJ2Points.vert.ts</code>) using{' '}
                            <strong>40 B/object</strong> split VBOs: a 32 B primary buffer (orbital elements + native{' '}
                            <code>uint32</code> flags via <code>gl.vertexAttribIPointer</code>) and an 8 B Veltkamp
                            split-cycle phase-lo buffer. Mean anomaly solves use a symmetric 4-step centered Halley
                            half-angle perifocal iteration with 24 h float64 CPU epoch re-basing. A live byte ledger
                            tracks GPU/worker allocations inside a <strong>512 MiB</strong> ceiling; software-rasterized
                            hosts automatically engage deterministic <code>stride-16</code> subsampling while drawing
                            100% of tracked and cascade objects.
                        </p>
                    </section>

                    <section>
                        <h3 className="about-section-heading">2. Zero-COOP/COEP Off-Thread Conjunction Screening</h3>
                        <p className="about-prose">
                            Screening runs off the main thread in dedicated transferable{' '}
                            <code>conjunction.worker.ts</code> shards (no <code>SharedArrayBuffer</code> or COOP/COEP
                            headers required, so static hosting works out of the box). Broad-phase candidates are sorted
                            via 30-bit dyadic Morton Z-order keys (<code>97.65625 km</code> cells over{' '}
                            <code>±50,000 km</code>, with unclamped <code>float64</code> fallback for out-of-domain
                            orbits) and dynamic <code>1.01×</code>-margined relative velocity bounds. Narrow-phase
                            refinement evaluates pre-parsed <code>sgp4(satrec, tsinceMin)</code> across 10-knot curves
                            with a Bézier convex-hull AABB fast-path, returning fixed <code>24 × float64 = 192 B</code>{' '}
                            per-alert slabs.
                        </p>
                    </section>

                    <section>
                        <h3 className="about-section-heading">3. Pure-Go Vallado AIAA 2006-6753 SGP4/SDP4 Backend</h3>
                        <p className="about-prose">
                            The offline ephemeris compiler (<code>backend/go-precompute/</code>) is an in-repo,
                            zero-dependency, zero-<code>unsafe</code> pure-Go implementation of WGS-72 near-Earth SGP4
                            and deep-space SDP4. It handles Alpha-5 / extended NORAD catalog IDs across 5 partitions and
                            streams binary <code>.eph</code> / <code>.ca.eph</code> ephemerides via 128-sat
                            shard-batched <code>os.File.WriteAt</code> writes.
                        </p>
                    </section>

                    <section>
                        <h3 className="about-section-heading">4. Research-Grounded Debris, Decay, Mitigation &amp; P<sub>c</sub></h3>
                        <ul className="about-list">
                            <li>
                                <strong>Breakup Physics:</strong> NASA Standard Breakup Model (<em>EVOLVE 4.0</em>,
                                Johnson et al. 2001 / Krisko 2011) with bimodal spacecraft{' '}
                                <code>log₁₀(A/m)</code>, partition-aligned conditional Latin Hypercube Sampling (
                                <code>[510 / 354 / 136]</code>), sub-meter yield-scaled mass and remnant-recoil CoM
                                momentum closure, and seeded presets for <strong>FY-1C (2007)</strong>,{' '}
                                <strong>Iridium 33–Cosmos 2251 (2009)</strong>, and <strong>Cosmos 1408 (2021)</strong>.
                            </li>
                            <li>
                                <strong>1M Population Synthesis:</strong> Deterministic seeded 10-component mixture on an{' '}
                                <code>8 × 9 = 72</code>-cell <code>(hₐ, i)</code> grid modeled after ESA MASTER-8 / NASA
                                ORDEM 3.2 distributions.
                            </li>
                            <li>
                                <strong>Atmospheric Decay &amp; 200-Yr Mitigation:</strong> SI King-Hele / CIRA-72
                                drag lifetimes across <code>300–1,200 km</code> (<code>F10.7 = 70 / 140 / 220 sfu</code>
                                ) driving a positivity-preserving exponential-sink (<code>exp(-Δt / L)</code>)
                                18-shell 3-compartment policy model (BAU, 25-yr PMD, 5-yr PMD, and ADR).
                            </li>
                            <li>
                                <strong>Collision Probability:</strong> 2D B-plane Akella-Alfriend / Alfano 1D
                                Gauss-Legendre <code>erf64</code> quadrature with collinearity/degenerate-RTN guards and
                                Alfano peak-dilution <code>P_c,max</code> badge.
                            </li>
                        </ul>
                    </section>

                    <section>
                        <h3 className="about-section-heading">5. Verification Snapshot &amp; Honest Limitations</h3>
                        <p className="about-prose">
                            Verified offline with <code>go test</code> (3/3 packages), <code>vitest</code> (19/19 suites,
                            203/203 tests), Playwright Chromium E2E (3/3 specs), and 47-file stratified 5-operator AST
                            mutation testing (128/131 raw, 128/128 non-equivalent killed, 3 proven-equivalent). Known
                            approximations: MEO/Molniya population cell weights are stylized for pedagogy; the 200-yr
                            ODE uses immediate shell-exit / <code>1/τ_PMD</code> simplifications; covariance matrices
                            use TLE-age RTN heuristics rather than operator ephemerides; and 1M/Go throughput depends
                            heavily on host GPU/CPU thermal headroom.
                        </p>
                    </section>

                    <section>
                        <h3 className="about-section-heading">6. Privacy, Offline Posture &amp; License</h3>
                        <p className="about-prose">
                            Strict offline Content-Security-Policy (<code>connect-src &apos;self&apos;</code>): zero
                            analytics, zero external API calls, and zero bundled Space-Track operational feeds. Open
                            source under the <strong>MIT License</strong> — Copyright &copy; 2026 Evan Driscoll.
                        </p>
                    </section>
                </div>

                <div className="modal-footer" style={{ padding: '8px 14px' }}>
                    <button type="button" className="btn btn-primary" onClick={onClose}>
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
}
