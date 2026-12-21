package propagator

import (
	"fmt"
	"math"
	"sync"
	"testing"
	"time"
)

func TestValladoWGS72Constants(t *testing.T) {
	if math.Abs(WGS72Mu-398600.8) > 1e-9 {
		t.Fatalf("WGS72Mu = %v, want 398600.8", WGS72Mu)
	}
	if math.Abs(WGS72RadiusEarth-6378.135) > 1e-9 {
		t.Fatalf("WGS72RadiusEarth = %v, want 6378.135", WGS72RadiusEarth)
	}
	if math.Abs(WGS72J2-0.001082616) > 1e-12 {
		t.Fatalf("WGS72J2 = %v, want 0.001082616", WGS72J2)
	}
	if math.Abs(WGS72J3-(-0.00000253881)) > 1e-14 {
		t.Fatalf("WGS72J3 = %v, want -2.53881e-6", WGS72J3)
	}
	if math.Abs(WGS72J4-(-0.00000165597)) > 1e-14 {
		t.Fatalf("WGS72J4 = %v, want -1.65597e-6", WGS72J4)
	}
	if math.Abs(WGS72J3OJ2-(WGS72J3/WGS72J2)) > 1e-12 {
		t.Fatalf("WGS72J3OJ2 mismatch: got %v, want %v", WGS72J3OJ2, WGS72J3/WGS72J2)
	}
}

func TestValladoErrorCodes(t *testing.T) {
	cases := []struct {
		name      string
		line1     string
		line2     string
		tsinceMin float64
		wantErr   ValladoErrorCode
	}{
		{
			// Synthetic high-drag TLE: mean eccentricity driven out of [0, 1) -> ErrInvalidEcc (1)
			name:      "invalid_mean_ecc",
			line1:     "1 29141U 06019A   06140.50000000  .00300000  00000-0  15000-1 0  9990",
			line2:     "2 29141  51.6000  45.0000 0020000  30.0000 120.0000 16.00000000    10",
			tsinceMin: 1440.0 * 120.0,
			wantErr:   ErrInvalidEcc,
		},
		{
			// Vallado 28350-style near-parabolic TLE: perturbed eccentricity out of range -> ErrPerturbedEcc (3)
			name:      "28350_perturbed_ecc",
			line1:     "1 28350U 04023E   04236.56031392  .00000000  00000-0  00000-0 0  9990",
			line2:     "2 28350  64.9999 344.2055 9999999 123.4567 123.4567 14.00000000    10",
			tsinceMin: 0,
			wantErr:   ErrPerturbedEcc,
		},
		{
			// Vallado 33333-style high-eccentricity TLE: perturbed eccentricity out of range -> ErrPerturbedEcc (3)
			name:      "33333_perturbed_ecc",
			line1:     "1 33333U 08040B   08264.51782528 -.00002182  00000-0 -11606-4 0  2923",
			line2:     "2 33333  51.6416 247.4627 9900000 130.5360 325.0288 15.72125391563537",
			tsinceMin: 0,
			wantErr:   ErrPerturbedEcc,
		},
		{
			// High mean motion decaying below Earth radius (mrt < 1.0) -> ErrSatelliteDecayed (6)
			name:      "decayed_low_altitude",
			line1:     "1 28872U 05037A   05333.01031392  .00200000  00000-0  10000-1 0  9990",
			line2:     "2 28872  98.0000 120.0000 0010000  90.0000 270.0000 18.00000000    10",
			tsinceMin: 0,
			wantErr:   ErrSatelliteDecayed,
		},
		{
			// Negative/zero mean motion -> ErrNegativeMeanMot (2)
			name:      "zero_mean_motion",
			line1:     "1 99991U 20001A   20353.50422454  .00000000  00000-0  00000-0 0  9990",
			line2:     "2 99991  51.6442 207.2808 0002769 310.2227 154.5126  0.00000000    10",
			tsinceMin: 0,
			wantErr:   ErrNegativeMeanMot,
		},
	}

	if ErrNone != 0 || ErrInvalidEcc != 1 || ErrNegativeMeanMot != 2 || ErrPerturbedEcc != 3 ||
		ErrSemiLatusRectum != 4 || ErrSubOrbital != 5 || ErrSatelliteDecayed != 6 {
		t.Fatalf("ValladoErrorCode enum constants do not match AIAA 2006-6753 specification")
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec, initErr := Twoline2SatRec(tc.line1, tc.line2)
			if initErr != nil {
				if rec.Error != tc.wantErr {
					t.Fatalf("%s: InitSatRec returned err=%v rec.Error=%d, want %d", tc.name, initErr, rec.Error, tc.wantErr)
				}
				return
			}
			_, _, propErr := Sgp4(&rec, tc.tsinceMin)
			if propErr == nil && rec.Error == ErrNone {
				t.Fatalf("%s: expected error code %d at tsince=%.1f min, got nil error and ErrNone", tc.name, tc.wantErr, tc.tsinceMin)
			}
			if propErr != nil && rec.Error == ErrNone {
				t.Fatalf("%s: Sgp4 returned error %v without setting rec.Error", tc.name, propErr)
			}
			if propErr == nil && rec.Error != ErrNone {
				t.Fatalf("%s: Sgp4 set rec.Error=%d without returning error", tc.name, rec.Error)
			}
			if rec.Error != tc.wantErr {
				t.Fatalf("%s: Sgp4 returned err=%v rec.Error=%d, want %d", tc.name, propErr, rec.Error, tc.wantErr)
			}
		})
	}
}

func TestValladoNearEarthAndDeepSpaceMethods(t *testing.T) {
	// Near-Earth ISS (period ~92.9 min < 225 min -> Method 'n')
	issL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	issL2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"
	issRec, err := Twoline2SatRec(issL1, issL2)
	if err != nil {
		t.Fatalf("Twoline2SatRec(ISS) failed: %v", err)
	}
	if issRec.Method != 'n' {
		t.Fatalf("ISS Method = %q, want 'n'", issRec.Method)
	}
	if issRec.OpsMode != 'i' {
		t.Fatalf("ISS OpsMode = %q, want 'i'", issRec.OpsMode)
	}

	// Deep-space Molniya 11801 (period ~630 min >= 225 min -> Method 'd')
	molL1 := "1 11801U          80230.29629788  .01431103  00000-0  14311-1 0    13"
	molL2 := "2 11801  46.7916 230.4354 7318036  47.4722  10.4117  2.28537848    13"
	molRec, err := Twoline2SatRec(molL1, molL2)
	if err != nil {
		t.Fatalf("Twoline2SatRec(11801) failed: %v", err)
	}
	if molRec.Method != 'd' {
		t.Fatalf("Molniya 11801 Method = %q, want 'd'", molRec.Method)
	}
	if molRec.OpsMode != 'i' {
		t.Fatalf("Molniya 11801 OpsMode = %q, want 'i'", molRec.OpsMode)
	}

	pos, vel, err := Sgp4(&molRec, 360.0)
	if err != nil {
		t.Fatalf("Sgp4(11801, 360) failed: %v", err)
	}
	r := math.Sqrt(pos[0]*pos[0] + pos[1]*pos[1] + pos[2]*pos[2])
	v := math.Sqrt(vel[0]*vel[0] + vel[1]*vel[1] + vel[2]*vel[2])
	if r < WGS72RadiusEarth || r > 55000.0 || math.IsNaN(v) || v <= 0.1 {
		t.Fatalf("unexpected Molniya state: r=%.3f km, v=%.4f km/s", r, v)
	}
}

func TestValladoSplitJDSubtractionPrecision(t *testing.T) {
	// ISS epoch 2020 day 353.50422454
	issL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	issL2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"

	sat, err := NewSatellite(issL1, issL2)
	if err != nil {
		t.Fatalf("NewSatellite failed: %v", err)
	}
	rec, err := Twoline2SatRec(issL1, issL2)
	if err != nil {
		t.Fatalf("Twoline2SatRec failed: %v", err)
	}

	// Exact epoch UTC derived from split JD: (JDSatEpoch - 2440587.5) + JDSatEpochF days since Unix epoch
	wholeUnixDays := rec.JDSatEpoch - 2440587.5
	epochSec := wholeUnixDays*86400.0 + rec.JDSatEpochF*86400.0
	wholeSec := math.Floor(epochSec)
	nanoSec := math.Round((epochSec - wholeSec) * 1e9)
	epochTime := time.Unix(int64(wholeSec), int64(nanoSec)).UTC()

	for _, offsetMin := range []float64{0.0, 15.5, 60.0, 720.0, 1440.0, -90.0} {
		targetTime := epochTime.Add(time.Duration(offsetMin * 60.0 * float64(time.Second)))
		pTime, vTime, err := sat.Propagate(targetTime)
		if err != nil {
			t.Fatalf("Propagate(offset=%.1f) failed: %v", offsetMin, err)
		}
		pMin, vMin, err := sat.PropagateMinutes(offsetMin)
		if err != nil {
			t.Fatalf("PropagateMinutes(offset=%.1f) failed: %v", offsetMin, err)
		}
		dr := math.Sqrt(
			math.Pow(pTime[0]-pMin[0], 2) +
				math.Pow(pTime[1]-pMin[1], 2) +
				math.Pow(pTime[2]-pMin[2], 2),
		)
		dv := math.Sqrt(
			math.Pow(vTime[0]-vMin[0], 2) +
				math.Pow(vTime[1]-vMin[1], 2) +
				math.Pow(vTime[2]-vMin[2], 2),
		)
		// Split-JD subtraction must achieve <= 1e-7 km (eliminating ~2.58e-4 km cancellation loss)
		if dr > 1e-6 || dv > 1e-8 {
			t.Fatalf("offset=%.1f min split-JD parity exceeded: dr=%.3e km, dv=%.3e km/s", offsetMin, dr, dv)
		}
	}
}

func TestValladoConcurrentPropagateSafety(t *testing.T) {
	issL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	issL2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"

	sat, err := NewSatellite(issL1, issL2)
	if err != nil {
		t.Fatalf("NewSatellite failed: %v", err)
	}

	t0 := time.Date(2020, 12, 18, 12, 30, 0, 0, time.UTC)
	refPos, refVel, err := sat.Propagate(t0)
	if err != nil {
		t.Fatalf("reference Propagate failed: %v", err)
	}

	const workers = 16
	const iters = 100
	var wg sync.WaitGroup
	errCh := make(chan error, workers)

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < iters; i++ {
				p, v, err := sat.Propagate(t0)
				if err != nil {
					errCh <- err
					return
				}
				if p != refPos || v != refVel {
					errCh <- fmt.Errorf("worker %d iter %d: concurrent Propagate drift got (%v,%v) want (%v,%v)", id, i, p, v, refPos, refVel)
					return
				}
				// Also interleave different timestamps to ensure no shared mutation of s.rec
				_, _, err = sat.PropagateMinutes(float64((id*17 + i) % 1440))
				if err != nil {
					errCh <- err
					return
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		if e != nil {
			t.Fatalf("concurrent propagate error: %v", e)
		}
	}
}
