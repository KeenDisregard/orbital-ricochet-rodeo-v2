package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	precomputeio "orbital-ricochet-rodeo/backend/go-precompute/io"
)

func TestRunPrecomputeAt_PointIndexedOffsets(t *testing.T) {
	tles := []precomputeio.TLE{
		{
			Name:    "ISS",
			NoradID: 25544,
			Line1:   "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995",
			Line2:   "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902",
		},
		{
			Name:    "SYNTH-10000",
			NoradID: 10000,
			Line1:   "1 10000U 26914R   26033.49236111  .00000000  00000-0  10000-3 0  9998",
			Line2:   "2 10000  57.5484  80.3559 0275029 265.1296 243.6118 15.58421628000009",
		},
		{
			Name:    "REG-003",
			NoradID: 3,
			Line1:   "1 00003U 23003A   23001.00000000  .00000000  00000-0  00000-0 0  9997",
			Line2:   "2 00003  53.0000  90.0000 0010000   0.0000   0.0000 15.00000000    10",
		},
	}

	startEpoch := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	const hours = 2
	const stepSec = 60
	const expectedPoints = 120
	wantEndTime := startEpoch.Add(time.Duration(expectedPoints-1) * stepSec * time.Second).Format(time.RFC3339)

	for _, tc := range []struct {
		precision precomputeio.Precision
		alignment int
		stride    int
		scalarSz  int
	}{
		{precision: precomputeio.PrecisionFloat32, alignment: 4, stride: 3, scalarSz: 4},
		{precision: precomputeio.PrecisionFloat64, alignment: 8, stride: 6, scalarSz: 8},
	} {
		outPath := filepath.Join(t.TempDir(), "test_"+string(tc.precision)+".eph")
		if err := runPrecomputeAt(tles, tc.precision, outPath, startEpoch, hours, stepSec, 2); err != nil {
			t.Fatalf("runPrecomputeAt(%s) failed: %v", tc.precision, err)
		}

		raw, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatalf("failed reading %s: %v", outPath, err)
		}

		hdrLen := binary.LittleEndian.Uint32(raw[:4])
		bodyStart := 4 + int(hdrLen)
		if bodyStart%tc.alignment != 0 {
			t.Fatalf("precision %s bodyStart=%d not %d-byte aligned", tc.precision, bodyStart, tc.alignment)
		}

		var header precomputeio.EphemerisHeader
		if err := json.Unmarshal(raw[4:bodyStart], &header); err != nil {
			t.Fatalf("failed unmarshaling header (%s): %v", tc.precision, err)
		}

		if header.Stride != tc.stride {
			t.Fatalf("precision %s header.Stride=%d, want %d", tc.precision, header.Stride, tc.stride)
		}
		if header.EndTime != wantEndTime {
			t.Fatalf("precision %s header.EndTime=%q, want inclusive %q", tc.precision, header.EndTime, wantEndTime)
		}
		if len(header.Satellites) != len(tles) {
			t.Fatalf("expected %d satellites, got %d", len(tles), len(header.Satellites))
		}

		offsets := make([]int, 0, len(tles))
		for id, meta := range header.Satellites {
			if meta.Count != expectedPoints {
				t.Fatalf("sat %s count=%d, want %d", id, meta.Count, expectedPoints)
			}
			offsets = append(offsets, meta.Offset)
		}
		sort.Ints(offsets)

		wantOffsets := []int{0, expectedPoints, expectedPoints * 2}
		for i := range wantOffsets {
			if offsets[i] != wantOffsets[i] {
				t.Fatalf("precision %s offsets=%v, want %v", tc.precision, offsets, wantOffsets)
			}
		}

		wantBodyBytes := len(tles) * expectedPoints * tc.stride * tc.scalarSz
		if gotBodyBytes := len(raw) - bodyStart; gotBodyBytes != wantBodyBytes {
			t.Fatalf("precision %s body bytes=%d, want %d", tc.precision, gotBodyBytes, wantBodyBytes)
		}
	}
}

func TestRunPrecomputeAt_PreservesUniqueHighNoradIDs(t *testing.T) {
	tles := []precomputeio.TLE{
		{
			Name:    "SAT-99999",
			NoradID: 99999,
			Line1:   "1 99999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999",
			Line2:   "2 99999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002",
		},
		{
			Name:    "SAT-100000",
			NoradID: 100000,
			Line1:   "1 100000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995",
			Line2:   "2 100000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008",
		},
		{
			Name:    "SAT-100001",
			NoradID: 100001,
			Line1:   "1 100001U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9996",
			Line2:   "2 100001  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000009",
		},
		{
			Name:    "SAT-1089999",
			NoradID: 1089999,
			Line1:   "1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999",
			Line2:   "2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002",
		},
	}

	outPath := filepath.Join(t.TempDir(), "high_ids.eph")
	startEpoch := time.Date(2026, 2, 2, 0, 0, 0, 0, time.UTC)
	if err := runPrecomputeAt(tles, precomputeio.PrecisionFloat32, outPath, startEpoch, 1, 60, 2); err != nil {
		t.Fatalf("runPrecomputeAt failed: %v", err)
	}

	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read output failed: %v", err)
	}
	hdrLen := binary.LittleEndian.Uint32(raw[:4])
	var header precomputeio.EphemerisHeader
	if err := json.Unmarshal(raw[4:4+hdrLen], &header); err != nil {
		t.Fatalf("unmarshal header failed: %v", err)
	}
	if len(header.Satellites) != 4 {
		t.Fatalf("expected 4 distinct satellite keys without truncation collision, got %d (%v)", len(header.Satellites), header.Satellites)
	}
	for _, wantKey := range []string{"99999", "100000", "100001", "1089999"} {
		if _, ok := header.Satellites[wantKey]; !ok {
			t.Fatalf("missing satellite key %s in header", wantKey)
		}
	}
}

func TestRunPrecomputeAt_ValidationAndDuplicateIDs(t *testing.T) {
	validSat := precomputeio.TLE{
		Name:    "ISS",
		NoradID: 25544,
		Line1:   "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995",
		Line2:   "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902",
	}
	startEpoch := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	tmpDir := t.TempDir()

	invalidArgs := []struct {
		name      string
		precision precomputeio.Precision
		hours     int
		stepSec   int
		workers   int
	}{
		{name: "step zero", precision: precomputeio.PrecisionFloat32, hours: 1, stepSec: 0, workers: 1},
		{name: "step negative", precision: precomputeio.PrecisionFloat32, hours: 1, stepSec: -60, workers: 1},
		{name: "duration zero", precision: precomputeio.PrecisionFloat32, hours: 0, stepSec: 60, workers: 1},
		{name: "duration negative", precision: precomputeio.PrecisionFloat32, hours: -1, stepSec: 60, workers: 1},
		{name: "duration less than step (totalSteps < 1)", precision: precomputeio.PrecisionFloat32, hours: 1, stepSec: 7200, workers: 1},
		{name: "workers < 1", precision: precomputeio.PrecisionFloat32, hours: 1, stepSec: 60, workers: 0},
		{name: "invalid precision", precision: precomputeio.Precision("float16"), hours: 1, stepSec: 60, workers: 1},
	}

	for _, tc := range invalidArgs {
		outPath := filepath.Join(tmpDir, tc.name+".eph")
		if err := runPrecomputeAt([]precomputeio.TLE{validSat}, tc.precision, outPath, startEpoch, tc.hours, tc.stepSec, tc.workers); err == nil {
			t.Fatalf("%s: expected runPrecomputeAt to return error", tc.name)
		}
	}

	// Duplicate canonical IDs: Alpha-5 A0000 vs numeric 100000
	dupTles := []precomputeio.TLE{
		{
			Name:  "ALPHA5-A0000",
			Line1: "1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994",
			Line2: "2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007",
		},
		{
			Name:    "NUM-100000",
			NoradID: 100000,
			Line1:   "1 100000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995",
			Line2:   "2 100000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008",
		},
	}
	dupOut := filepath.Join(tmpDir, "dup.eph")
	if err := runPrecomputeAt(dupTles, precomputeio.PrecisionFloat32, dupOut, startEpoch, 1, 60, 2); err == nil {
		t.Fatalf("expected error on colliding canonical IDs (A0000 vs 100000)")
	}
}
