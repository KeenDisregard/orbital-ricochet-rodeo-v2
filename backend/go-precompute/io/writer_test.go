package io

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteEphemeris_Alignment(t *testing.T) {
	tmpDir := t.TempDir()

	// Test across varying key lengths to cover every modulo remainder for 4-byte and 8-byte alignment.
	for keyLen := 1; keyLen <= 12; keyLen++ {
		satKey := strings.Repeat("9", keyLen)

		// 1. float32 (.eph, stride 3, 4-byte aligned)
		f32Header := EphemerisHeader{
			Version:   1,
			Precision: PrecisionFloat32,
			Stride:    3,
			Fields:    []string{"x", "y", "z"},
			Satellites: map[string]SatMetadata{
				satKey: {Offset: 0, Count: 1},
			},
		}
		f32Body := []float32{7000.0, 100.0, -250.0}
		f32Path := filepath.Join(tmpDir, "align_f32_"+satKey+".eph")
		if err := WriteEphemeris(f32Path, f32Header, f32Body); err != nil {
			t.Fatalf("WriteEphemeris(float32, keyLen=%d) failed: %v", keyLen, err)
		}

		raw32, err := os.ReadFile(f32Path)
		if err != nil {
			t.Fatalf("ReadFile(f32) failed: %v", err)
		}
		hdrLen32 := binary.LittleEndian.Uint32(raw32[:4])
		bodyStart32 := 4 + int(hdrLen32)
		if bodyStart32%4 != 0 {
			t.Fatalf("float32 keyLen=%d: bodyStart=%d not 4-byte aligned", keyLen, bodyStart32)
		}
		if len(raw32)-bodyStart32 != len(f32Body)*4 {
			t.Fatalf("float32 keyLen=%d: body bytes=%d, want %d", keyLen, len(raw32)-bodyStart32, len(f32Body)*4)
		}
		var parsed32 EphemerisHeader
		if err := json.Unmarshal(raw32[4:bodyStart32], &parsed32); err != nil {
			t.Fatalf("float32 JSON unmarshal failed: %v", err)
		}
		if parsed32.Version != 1 || parsed32.Stride != 3 || parsed32.Precision != PrecisionFloat32 {
			t.Fatalf("float32 parsed header mismatch: %+v", parsed32)
		}

		// 2. float64 (.ca.eph, stride 6, 8-byte aligned)
		f64Header := EphemerisHeader{
			Version:   1,
			Precision: PrecisionFloat64,
			Stride:    6,
			Fields:    []string{"x", "y", "z", "vx", "vy", "vz"},
			Satellites: map[string]SatMetadata{
				satKey: {Offset: 0, Count: 1},
			},
		}
		f64Body := []float64{7000.0, 100.0, -250.0, 0.0, 7.54, 0.12}
		f64Path := filepath.Join(tmpDir, "align_f64_"+satKey+".ca.eph")
		if err := WriteEphemeris(f64Path, f64Header, f64Body); err != nil {
			t.Fatalf("WriteEphemeris(float64, keyLen=%d) failed: %v", keyLen, err)
		}

		raw64, err := os.ReadFile(f64Path)
		if err != nil {
			t.Fatalf("ReadFile(f64) failed: %v", err)
		}
		hdrLen64 := binary.LittleEndian.Uint32(raw64[:4])
		bodyStart64 := 4 + int(hdrLen64)
		if bodyStart64%8 != 0 {
			t.Fatalf("float64 keyLen=%d: bodyStart=%d not 8-byte aligned", keyLen, bodyStart64)
		}
		if len(raw64)-bodyStart64 != len(f64Body)*8 {
			t.Fatalf("float64 keyLen=%d: body bytes=%d, want %d", keyLen, len(raw64)-bodyStart64, len(f64Body)*8)
		}
		var parsed64 EphemerisHeader
		if err := json.Unmarshal(raw64[4:bodyStart64], &parsed64); err != nil {
			t.Fatalf("float64 JSON unmarshal failed: %v", err)
		}
		if parsed64.Version != 1 || parsed64.Stride != 6 || parsed64.Precision != PrecisionFloat64 {
			t.Fatalf("float64 parsed header mismatch: %+v", parsed64)
		}
	}
}

func TestMarshalAlignedHeader(t *testing.T) {
	for keyLen := 1; keyLen <= 12; keyLen++ {
		satKey := strings.Repeat("7", keyLen)

		f32Header := EphemerisHeader{
			Version:   1,
			Precision: PrecisionFloat32,
			Stride:    3,
			Fields:    []string{"x", "y", "z"},
			Satellites: map[string]SatMetadata{
				satKey: {Offset: 0, Count: 10},
			},
		}
		b32, err := MarshalAlignedHeader(f32Header)
		if err != nil {
			t.Fatalf("MarshalAlignedHeader(float32, keyLen=%d) failed: %v", keyLen, err)
		}
		if (4+len(b32))%4 != 0 {
			t.Fatalf("float32 keyLen=%d: 4+len=%d not 4-byte aligned", keyLen, 4+len(b32))
		}
		var parsed32 EphemerisHeader
		if err := json.Unmarshal(b32, &parsed32); err != nil {
			t.Fatalf("Unmarshal(float32) failed: %v", err)
		}
		if parsed32.Satellites[satKey].Count != 10 {
			t.Fatalf("float32 keyLen=%d: count mismatch", keyLen)
		}

		f64Header := EphemerisHeader{
			Version:   1,
			Precision: PrecisionFloat64,
			Stride:    6,
			Fields:    []string{"x", "y", "z", "vx", "vy", "vz"},
			Satellites: map[string]SatMetadata{
				satKey: {Offset: 0, Count: 10},
			},
		}
		b64, err := MarshalAlignedHeader(f64Header)
		if err != nil {
			t.Fatalf("MarshalAlignedHeader(float64, keyLen=%d) failed: %v", keyLen, err)
		}
		if (4+len(b64))%8 != 0 {
			t.Fatalf("float64 keyLen=%d: 4+len=%d not 8-byte aligned", keyLen, 4+len(b64))
		}
		var parsed64 EphemerisHeader
		if err := json.Unmarshal(b64, &parsed64); err != nil {
			t.Fatalf("Unmarshal(float64) failed: %v", err)
		}
		if parsed64.Satellites[satKey].Count != 10 {
			t.Fatalf("float64 keyLen=%d: count mismatch", keyLen)
		}
	}
}
