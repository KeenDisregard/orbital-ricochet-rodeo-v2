package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"testing"
	"time"

	precomputeio "orbital-ricochet-rodeo/backend/go-precompute/io"
	"orbital-ricochet-rodeo/backend/go-precompute/propagator"
)

func parseAndValidateEphemeris(t *testing.T, path string, expectedPrecision precomputeio.Precision, expectedCount int, wantEndTime string) []byte {
	t.Helper()

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("failed to read %s: %v", path, err)
	}
	if len(raw) < 4 {
		t.Fatalf("file %s too short (%d bytes)", path, len(raw))
	}

	hdrLen := binary.LittleEndian.Uint32(raw[:4])
	bodyStart := 4 + int(hdrLen)
	if bodyStart > len(raw) {
		t.Fatalf("header length %d exceeds file size %d", hdrLen, len(raw))
	}

	alignment := 4
	stride := 3
	scalarBytes := 4
	if expectedPrecision == precomputeio.PrecisionFloat64 {
		alignment = 8
		stride = 6
		scalarBytes = 8
	}
	if bodyStart%alignment != 0 {
		t.Fatalf("header end %d is not %d-byte aligned", bodyStart, alignment)
	}

	var header precomputeio.EphemerisHeader
	if err := json.Unmarshal(raw[4:bodyStart], &header); err != nil {
		t.Fatalf("failed to parse header JSON: %v", err)
	}
	if header.Precision != expectedPrecision {
		t.Fatalf("expected precision %q, got %q", expectedPrecision, header.Precision)
	}
	if header.Stride != stride {
		t.Fatalf("expected stride %d, got %d", stride, header.Stride)
	}
	if wantEndTime != "" && header.EndTime != wantEndTime {
		t.Fatalf("expected inclusive endTime %q, got %q", wantEndTime, header.EndTime)
	}
	if len(header.Fields) != stride {
		t.Fatalf("expected %d fields, got %v", stride, header.Fields)
	}
	if len(header.Satellites) != 2 {
		t.Fatalf("expected 2 satellites in regression.tle output, got %d", len(header.Satellites))
	}

	offsets := make([]int, 0, len(header.Satellites))
	for id, meta := range header.Satellites {
		if meta.Count != expectedCount {
			t.Fatalf("sat %s expected count %d, got %d", id, expectedCount, meta.Count)
		}
		offsets = append(offsets, meta.Offset)
	}
	sort.Ints(offsets)
	if offsets[0] != 0 || offsets[1] != expectedCount {
		t.Fatalf("expected point-indexed offsets [0, %d], got %v", expectedCount, offsets)
	}

	body := raw[bodyStart:]
	expectedBodyBytes := 2 * expectedCount * stride * scalarBytes
	if len(body) != expectedBodyBytes {
		t.Fatalf("expected body size %d bytes, got %d", expectedBodyBytes, len(body))
	}

	for id, meta := range header.Satellites {
		bytePos := meta.Offset * stride * scalarBytes
		var x, y, z float64
		if expectedPrecision == precomputeio.PrecisionFloat64 {
			x = math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos:]))
			y = math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos+8:]))
			z = math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos+16:]))
			vx := math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos+24:]))
			vy := math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos+32:]))
			vz := math.Float64frombits(binary.LittleEndian.Uint64(body[bytePos+40:]))
			speed := math.Sqrt(vx*vx + vy*vy + vz*vz)
			if math.IsNaN(speed) || speed < 1.0 || speed > 15.0 {
				t.Fatalf("sat %s unexpected velocity magnitude %.3f km/s", id, speed)
			}
		} else {
			x = float64(math.Float32frombits(binary.LittleEndian.Uint32(body[bytePos:])))
			y = float64(math.Float32frombits(binary.LittleEndian.Uint32(body[bytePos+4:])))
			z = float64(math.Float32frombits(binary.LittleEndian.Uint32(body[bytePos+8:])))
		}
		radius := math.Sqrt(x*x + y*y + z*z)
		if math.IsNaN(radius) || radius < 6371.0 || radius > 50000.0 {
			t.Fatalf("sat %s unexpected orbital radius %.2f km", id, radius)
		}
	}

	return raw
}

func TestGoldenIntegration(t *testing.T) {
	tmpDir := t.TempDir()
	binPath := filepath.Join(tmpDir, "precompute_test.exe")

	cmdBuild := exec.Command("go", "build", "-trimpath", "-o", binPath, ".")
	if out, err := cmdBuild.CombinedOutput(); err != nil {
		t.Fatalf("Build failed: %v\n%s", err, string(out))
	}

	outBase := filepath.Join(tmpDir, "integration_test.eph")
	outF64 := filepath.Join(tmpDir, "integration_test.ca.eph")
	runOnce := func() {
		cmdRun := exec.Command(
			binPath,
			"-tles", "regression.tle",
			"-output", outBase,
			"-duration", "24",
			"-step", "60",
			"-workers", "1",
			"-precision", "both",
			"-start-time", "2026-01-01T00:00:00Z",
		)
		if out, err := cmdRun.CombinedOutput(); err != nil {
			t.Fatalf("Execution failed: %v\n%s", err, string(out))
		}
	}

	const wantInclusiveEnd = "2026-01-01T23:59:00Z"
	runOnce()
	firstF32 := parseAndValidateEphemeris(t, outBase, precomputeio.PrecisionFloat32, 1440, wantInclusiveEnd)
	firstF64 := parseAndValidateEphemeris(t, outF64, precomputeio.PrecisionFloat64, 1440, wantInclusiveEnd)

	runOnce()
	secondF32 := parseAndValidateEphemeris(t, outBase, precomputeio.PrecisionFloat32, 1440, wantInclusiveEnd)
	secondF64 := parseAndValidateEphemeris(t, outF64, precomputeio.PrecisionFloat64, 1440, wantInclusiveEnd)

	if fmt.Sprintf("%x", sha256.Sum256(firstF32)) != fmt.Sprintf("%x", sha256.Sum256(secondF32)) {
		t.Fatalf("deterministic float32 run produced differing SHA-256 outputs")
	}
	if fmt.Sprintf("%x", sha256.Sum256(firstF64)) != fmt.Sprintf("%x", sha256.Sum256(secondF64)) {
		t.Fatalf("deterministic float64 run produced differing SHA-256 outputs")
	}

	// Verify CLI rejects invalid flag combinations with non-zero exit
	badFlags := [][]string{
		{"-tles", "regression.tle", "-output", outBase, "-step", "0"},
		{"-tles", "regression.tle", "-output", outBase, "-duration", "0"},
		{"-tles", "regression.tle", "-output", outBase, "-duration", "1", "-step", "7200"},
		{"-tles", "regression.tle", "-output", outBase, "-workers", "0"},
		{"-tles", "regression.tle", "-output", outBase, "-precision", "invalid"},
	}
	for _, args := range badFlags {
		cmdBad := exec.Command(binPath, args...)
		if out, err := cmdBad.CombinedOutput(); err == nil {
			t.Fatalf("expected non-zero exit for CLI args %v, succeeded with:\n%s", args, string(out))
		}
	}
}

func TestRunWorkersWriteAt_VsCompacted(t *testing.T) {
	tles := []precomputeio.TLE{
		{
			Name:    "ISS",
			NoradID: 25544,
			Line1:   "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995",
			Line2:   "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902",
		},
		{
			Name:    "ALPHA5-A0000",
			NoradID: 100000,
			Line1:   "1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994",
			Line2:   "2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007",
		},
	}

	startTime := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	const totalSteps = 20
	const stepBytes = 6 * 8 // float64 stride 6

	cfgWriteAt := propagator.WorkerConfig{
		StartTime:    startTime,
		Duration:     time.Duration(totalSteps) * time.Minute,
		Step:         time.Minute,
		Precision:    precomputeio.PrecisionFloat64,
		AllowPartial: false,
	}

	tmpPath := filepath.Join(t.TempDir(), "writeat.ca.eph")
	f, err := os.Create(tmpPath)
	if err != nil {
		t.Fatalf("os.Create failed: %v", err)
	}
	defer f.Close()

	const bodyOffset = int64(64)
	totalBodyBytes := int64(len(tles)) * int64(totalSteps) * int64(stepBytes)
	if err := f.Truncate(bodyOffset + totalBodyBytes); err != nil {
		t.Fatalf("Truncate failed: %v", err)
	}
	if err := propagator.RunWorkersWriteAt(tles, cfgWriteAt, 2, f, bodyOffset); err != nil {
		t.Fatalf("RunWorkersWriteAt failed: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	rawWriteAt, err := os.ReadFile(tmpPath)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	bodyWriteAt := rawWriteAt[bodyOffset:]

	cfgCompacted := cfgWriteAt
	cfgCompacted.AllowPartial = true
	chunks, stepsByRank, err := propagator.RunWorkersCompacted(tles, cfgCompacted, 2)
	if err != nil {
		t.Fatalf("RunWorkersCompacted failed: %v", err)
	}
	if len(chunks) != len(tles) || len(stepsByRank) != len(tles) {
		t.Fatalf("unexpected compacted lengths: chunks=%d steps=%d", len(chunks), len(stepsByRank))
	}

	offset := 0
	for rank := range tles {
		if stepsByRank[rank] != totalSteps {
			t.Fatalf("rank %d expected %d steps, got %d", rank, totalSteps, stepsByRank[rank])
		}
		got := chunks[rank]
		want := bodyWriteAt[offset : offset+totalSteps*stepBytes]
		if len(got) != len(want) {
			t.Fatalf("rank %d byte len mismatch: got %d want %d", rank, len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("rank %d byte %d mismatch between RunWorkersWriteAt and RunWorkersCompacted", rank, i)
			}
		}
		offset += len(want)
	}
}
