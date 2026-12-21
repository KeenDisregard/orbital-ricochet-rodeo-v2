package propagator

import (
	"math"
	"strings"
	"testing"
	"time"
)

func TestPropagate_LEO_Accuracy(t *testing.T) {
	// Vallado Case 05 - Low Altitude (near decay), checksums verified at index 68
	line1 := "1 88888U          80275.98708465  .00073094  13844-3  66816-4 0     9"
	line2 := "2 88888  72.8435 115.9689 0086731  52.6988 110.5714 16.05824518   103"

	sat, err := NewSatellite(line1, line2)
	if err != nil {
		t.Fatalf("Failed parsing LEO TLE: %v", err)
	}

	pos, vel, err := sat.PropagateMinutes(0)
	if err != nil {
		t.Fatalf("PropagateMinutes(0) failed: %v", err)
	}

	if pos[0] == 0 && pos[1] == 0 && pos[2] == 0 {
		t.Error("Position is zero vector at t=0")
	}
	if vel[0] == 0 && vel[1] == 0 && vel[2] == 0 {
		t.Error("Velocity is zero vector at t=0")
	}
}

func TestPropagate_SDP4_DeepSpace(t *testing.T) {
	// Vallado Case 26 - Deep Space (Orbit Period > 225 min)
	line1 := "1 11801U          80230.29629788  .01431103  00000-0  14311-1 0    13"
	line2 := "2 11801  46.7916 230.4354 7318036  47.4722  10.4117  2.28537848    13"

	sat, err := NewSatellite(line1, line2)
	if err != nil {
		t.Fatalf("Failed to parse SDP4 TLE: %v", err)
	}

	pos, _, err := sat.PropagateMinutes(360)
	if err != nil {
		t.Fatalf("Deep Space propagation failed: %v", err)
	}

	mag := math.Sqrt(pos[0]*pos[0] + pos[1]*pos[1] + pos[2]*pos[2])
	if mag < 6378 {
		t.Errorf("Deep space satellite below Earth radius: r=%.2f km", mag)
	}
}

func TestPropagate_TimeConversion(t *testing.T) {
	line1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	line2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"
	sat, err := NewSatellite(line1, line2)
	if err != nil {
		t.Fatalf("NewSatellite failed: %v", err)
	}

	// Deterministic fixed epoch near TLE epoch (2020-12-18)
	t0 := time.Date(2020, 12, 18, 12, 0, 0, 0, time.UTC)
	t1 := t0.Add(time.Minute)

	p0, _, err := sat.Propagate(t0)
	if err != nil {
		t.Fatalf("Propagate(t0) failed: %v", err)
	}
	p1, _, err := sat.Propagate(t1)
	if err != nil {
		t.Fatalf("Propagate(t1) failed: %v", err)
	}

	dist := math.Sqrt(math.Pow(p1[0]-p0[0], 2) + math.Pow(p1[1]-p0[1], 2) + math.Pow(p1[2]-p0[2], 2))
	if dist < 400 || dist > 500 {
		t.Errorf("Expected ~450 km displacement in 1 min, got %.2f km", dist)
	}
}

func TestPropagate_HighNoradIDNormalizationParity(t *testing.T) {
	baseL1 := "1 99999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999"
	baseL2 := "2 99999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002"
	extL1 := "1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999"
	extL2 := "2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002"
	alphaL1 := "1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994"
	alphaL2 := "2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007"

	satBase, err := NewSatellite(baseL1, baseL2)
	if err != nil {
		t.Fatalf("base NewSatellite failed: %v", err)
	}
	satExt, err := NewSatelliteWithID(extL1, extL2, 1089999)
	if err != nil {
		t.Fatalf("extended NewSatelliteWithID failed: %v", err)
	}
	satAlpha, err := NewSatelliteWithID(alphaL1, alphaL2, 100000)
	if err != nil {
		t.Fatalf("Alpha-5 NewSatelliteWithID failed: %v", err)
	}
	if satExt.NoradID != 1089999 {
		t.Fatalf("expected NoradID=1089999, got %d", satExt.NoradID)
	}
	if satAlpha.NoradID != 100000 {
		t.Fatalf("expected NoradID=100000, got %d", satAlpha.NoradID)
	}

	pBase, vBase, err := satBase.PropagateMinutes(60)
	if err != nil {
		t.Fatalf("base propagate failed: %v", err)
	}
	pExt, vExt, err := satExt.PropagateMinutes(60)
	if err != nil {
		t.Fatalf("extended propagate failed: %v", err)
	}
	pAlpha, vAlpha, err := satAlpha.PropagateMinutes(60)
	if err != nil {
		t.Fatalf("Alpha-5 propagate failed: %v", err)
	}

	for i := 0; i < 3; i++ {
		if math.Abs(pBase[i]-pExt[i]) > 1e-9 || math.Abs(vBase[i]-vExt[i]) > 1e-9 {
			t.Fatalf("extended orbital state mismatch: base=(%v,%v) ext=(%v,%v)", pBase, vBase, pExt, vExt)
		}
		if math.Abs(pBase[i]-pAlpha[i]) > 1e-9 || math.Abs(vBase[i]-vAlpha[i]) > 1e-9 {
			t.Fatalf("Alpha-5 orbital state mismatch: base=(%v,%v) alpha=(%v,%v)", pBase, vBase, pAlpha, vAlpha)
		}
	}
}

func TestNewSatelliteWithID_ValidationBeforeNormalization(t *testing.T) {
	validL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	validL2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"

	cases := []struct {
		name string
		l1   string
		l2   string
		id   int
	}{
		{
			name: "bad incoming checksum on 69-char line1",
			l1:   "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9997",
			l2:   validL2,
			id:   25544,
		},
		{
			name: "bad incoming checksum on 71-char extended line2",
			l1:   "1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999",
			l2:   "2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000009",
			id:   1089999,
		},
		{
			name: "truncated 68-char line2",
			l1:   validL1,
			l2:   validL2[:68],
			id:   25544,
		},
		{
			name: "trailing extra column (70-char 5-digit line1)",
			l1:   "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  99905",
			l2:   validL2,
			id:   25544,
		},
		{
			name: "NUL byte in line1",
			l1:   strings.Replace(validL1, "98067A", "9806\x00A", 1),
			l2:   validL2,
			id:   25544,
		},
	}

	for _, tc := range cases {
		if _, err := NewSatelliteWithID(tc.l1, tc.l2, tc.id); err == nil {
			t.Fatalf("%s: expected NewSatelliteWithID to reject invalid input before normalization", tc.name)
		}
	}
}
