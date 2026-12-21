package io

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func computeTestChecksum(prefix string) byte {
	sum := 0
	for i := 0; i < len(prefix); i++ {
		c := prefix[i]
		if c >= '0' && c <= '9' {
			sum += int(c - '0')
		} else if c == '-' {
			sum++
		}
	}
	return byte('0' + (sum % 10))
}

func withValidChecksum(line string) string {
	return line[:len(line)-1] + string(computeTestChecksum(line[:len(line)-1]))
}

func TestReadTLEs(t *testing.T) {
	const tleContent = "ISS (ZARYA)\n" +
		"1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995\n" +
		"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902\n" +
		"SYNTH-10000\n" +
		"1 10000U 26914R   26033.49236111  .00000000  00000-0  10000-3 0  9998\n" +
		"2 10000  57.5484  80.3559 0275029 265.1296 243.6118 15.58421628000009\n"

	tmpFile := filepath.Join(t.TempDir(), "test_tles.txt")
	if err := os.WriteFile(tmpFile, []byte(tleContent), 0644); err != nil {
		t.Fatalf("Failed to write temp TLE file: %v", err)
	}

	tles, err := ReadTLEs(tmpFile)
	if err != nil {
		t.Fatalf("ReadTLEs failed: %v", err)
	}

	if len(tles) != 2 {
		t.Fatalf("Expected 2 TLEs, got %d", len(tles))
	}

	if tles[0].Name != "ISS (ZARYA)" || tles[0].NoradID != 25544 {
		t.Errorf("Unexpected first TLE: %+v", tles[0])
	}
	if tles[1].Name != "SYNTH-10000" || tles[1].NoradID != 10000 {
		t.Errorf("Unexpected second TLE: %+v", tles[1])
	}
	if tles[0].Line1[:2] != "1 " || tles[0].Line2[:2] != "2 " {
		t.Error("First TLE lines malformed")
	}
}

func TestReadTLEs_TwoLineFormat(t *testing.T) {
	const tleContent = "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995\n" +
		"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902\n"

	tmpFile := filepath.Join(t.TempDir(), "test_tles_2line.txt")
	if err := os.WriteFile(tmpFile, []byte(tleContent), 0644); err != nil {
		t.Fatalf("Failed to write temp TLE file: %v", err)
	}

	tles, err := ReadTLEs(tmpFile)
	if err != nil {
		t.Fatalf("ReadTLEs failed: %v", err)
	}

	if len(tles) != 1 {
		t.Fatalf("Expected 1 TLE, got %d", len(tles))
	}
	if tles[0].Name != "UNKNOWN" {
		t.Errorf("Expected default name 'UNKNOWN', got %q", tles[0].Name)
	}
	if tles[0].NoradID != 25544 {
		t.Errorf("Expected NoradID 25544, got %d", tles[0].NoradID)
	}
}

func TestParseCatalogID(t *testing.T) {
	validCases := []struct {
		name  string
		line  string
		line1 bool
		want  int
	}{
		{
			name:  "line1 standard 5-digit",
			line:  "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995",
			line1: true,
			want:  25544,
		},
		{
			name:  "line2 standard 5-digit",
			line:  "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902",
			line1: false,
			want:  25544,
		},
		{
			name:  "line1 right-aligned short ID",
			line:  "1   255U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9996",
			line1: true,
			want:  255,
		},
		{
			name:  "line2 right-aligned short ID",
			line:  "2   255  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000009",
			line1: false,
			want:  255,
		},
		{
			name:  "line1 6-digit numeric",
			line:  "1 100000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995",
			line1: true,
			want:  100000,
		},
		{
			name:  "line2 6-digit numeric",
			line:  "2 100000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008",
			line1: false,
			want:  100000,
		},
		{
			name:  "line1 7-digit numeric >1M",
			line:  "1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999",
			line1: true,
			want:  1089999,
		},
		{
			name:  "line1 Alpha-5 A0000",
			line:  "1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994",
			line1: true,
			want:  100000,
		},
		{
			name:  "line2 Alpha-5 lowercase a0001",
			line:  "2 a0001  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008",
			line1: false,
			want:  100001,
		},
		{
			name:  "line1 Alpha-5 Z9999",
			line:  "1 Z9999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9990",
			line1: true,
			want:  339999,
		},
	}

	for _, tc := range validCases {
		got, err := ParseCatalogID(tc.line)
		if err != nil {
			t.Fatalf("%s: ParseCatalogID error: %v", tc.name, err)
		}
		if got != tc.want {
			t.Fatalf("%s: ParseCatalogID got %d, want %d", tc.name, got, tc.want)
		}

		gotLine, err := ParseCatalogIDForLine(tc.line, tc.line1)
		if err != nil {
			t.Fatalf("%s: ParseCatalogIDForLine error: %v", tc.name, err)
		}
		if gotLine != tc.want {
			t.Fatalf("%s: ParseCatalogIDForLine got %d, want %d", tc.name, gotLine, tc.want)
		}

		if _, err := ParseCatalogIDForLine(tc.line, !tc.line1); err == nil {
			t.Fatalf("%s: ParseCatalogIDForLine should reject mismatched line number", tc.name)
		}
	}

	invalidCases := []struct {
		name string
		line string
	}{
		{name: "forbidden Alpha-5 I", line: "1 I0001U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995"},
		{name: "forbidden Alpha-5 O", line: "1 O0001U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995"},
		{name: "forbidden Alpha-5 lowercase i", line: "2 i0001  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008"},
		{name: "signed Alpha-5 plus", line: "1 A+123U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995"},
		{name: "signed Alpha-5 minus", line: "1 A-123U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995"},
		{name: "signed numeric", line: "1 -0123U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995"},
		{name: "invalid line prefix", line: "3 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"},
		{name: "short line len 6", line: "1 2554"},
	}

	for _, tc := range invalidCases {
		if got, err := ParseCatalogID(tc.line); err == nil {
			t.Fatalf("%s: expected error, got ID %d", tc.name, got)
		}
	}
}

func TestNormalizeTLELines(t *testing.T) {
	t.Run("len 7 does not panic", func(t *testing.T) {
		if _, _, err := NormalizeTLELines("1 12345", "2 12345"); err == nil {
			t.Fatalf("expected error on 7-char TLE lines")
		}
	})

	t.Run("Alpha-5 rewritten to 00000 at 69 chars with valid checksum", func(t *testing.T) {
		l1 := "1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994"
		l2 := "2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007"
		n1, n2, err := NormalizeTLELines(l1, l2)
		if err != nil {
			t.Fatalf("NormalizeTLELines Alpha-5 failed: %v", err)
		}
		if len(n1) != 69 || len(n2) != 69 {
			t.Fatalf("expected normalized len 69, got (%d, %d)", len(n1), len(n2))
		}
		if n1[2:7] != "00000" || n2[2:7] != "00000" {
			t.Fatalf("expected Alpha-5 rewritten to 00000, got %q / %q", n1[2:7], n2[2:7])
		}
		if err := ValidateTleLine(n1, '1'); err != nil {
			t.Fatalf("normalized line1 failed ValidateTleLine: %v", err)
		}
		if err := ValidateTleLine(n2, '2'); err != nil {
			t.Fatalf("normalized line2 failed ValidateTleLine: %v", err)
		}
	})

	t.Run("extended >5-char ID rewritten to 00000 at 69 chars", func(t *testing.T) {
		l1 := "1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999"
		l2 := "2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002"
		n1, n2, err := NormalizeTLELines(l1, l2)
		if err != nil {
			t.Fatalf("NormalizeTLELines extended failed: %v", err)
		}
		if len(n1) != 69 || len(n2) != 69 {
			t.Fatalf("expected normalized len 69, got (%d, %d)", len(n1), len(n2))
		}
		if n1[2:7] != "00000" || n2[2:7] != "00000" {
			t.Fatalf("expected extended ID rewritten to 00000, got %q / %q", n1[2:7], n2[2:7])
		}
		if n1[68] != computeTestChecksum(n1[:68]) || n2[68] != computeTestChecksum(n2[:68]) {
			t.Fatalf("recomputed checksums invalid: %q / %q", n1, n2)
		}
	})

	t.Run("right-aligned short ID preserved at 69 chars", func(t *testing.T) {
		l1 := "1   255U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9996"
		l2 := "2   255  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000009"
		n1, n2, err := NormalizeTLELines(l1, l2)
		if err != nil {
			t.Fatalf("NormalizeTLELines short ID failed: %v", err)
		}
		if len(n1) != 69 || len(n2) != 69 {
			t.Fatalf("expected len 69, got (%d, %d)", len(n1), len(n2))
		}
		if err := ValidateTleLine(n1, '1'); err != nil {
			t.Fatalf("line1 invalid: %v", err)
		}
		if err := ValidateTleLine(n2, '2'); err != nil {
			t.Fatalf("line2 invalid: %v", err)
		}
	})

	t.Run("rejects trailing extra columns (post-normalization len != 69)", func(t *testing.T) {
		l1 := withValidChecksum("1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  999X0")
		l2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"
		if _, _, err := NormalizeTLELines(l1, l2); err == nil {
			t.Fatalf("expected error on 70-char line with 5-digit ID (trailing extra column)")
		}
	})

	t.Run("rejects non-ASCII and NUL bytes", func(t *testing.T) {
		l1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
		l2 := "2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"
		nulL1 := strings.Replace(l1, "98067A", "9806\x00A", 1)
		if _, _, err := NormalizeTLELines(nulL1, l2); err == nil {
			t.Fatalf("expected error on NUL byte")
		}
		utfL1 := strings.Replace(l1, "98067A", "9806é", 1)
		if _, _, err := NormalizeTLELines(utfL1, l2); err == nil {
			t.Fatalf("expected error on non-ASCII UTF-8 byte")
		}
	})
}

func TestValidateTleLine_RejectsBadChecksumAndMalformed(t *testing.T) {
	validL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995"
	badChecksumL1 := "1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9997"
	shortL1 := validL1[:68]

	if err := ValidateTleLine(validL1, '1'); err != nil {
		t.Fatalf("expected valid line1 to pass: %v", err)
	}
	if err := ValidateTleLine(badChecksumL1, '1'); err == nil {
		t.Fatalf("expected bad checksum to be rejected")
	}
	if err := ValidateTleLine(shortL1, '1'); err == nil {
		t.Fatalf("expected 68-char line to be rejected")
	}
	if err := ValidateTleLine(validL1, '2'); err == nil {
		t.Fatalf("expected wrong line number prefix to be rejected")
	}

	// ReadTLEs must reject bad incoming checksum BEFORE normalization
	tmpFile := filepath.Join(t.TempDir(), "bad_chk.tle")
	badContent := "BAD-CHK\n" + badChecksumL1 + "\n2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902\n"
	if err := os.WriteFile(tmpFile, []byte(badContent), 0644); err != nil {
		t.Fatalf("write failed: %v", err)
	}
	if _, err := ReadTLEs(tmpFile); err == nil {
		t.Fatalf("ReadTLEs must reject bad incoming checksum before normalization")
	}
}

func TestReadTLEsJSON(t *testing.T) {
	t.Run("wrapper object with extended high IDs and Alpha-5", func(t *testing.T) {
		jsonPayload := `{"satellites":[
			{"name":"SSO-0","noradId":100000,"tle1":"1 100000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995","tle2":"2 100000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008"},
			{"name":"SSO-1M","noradId":1089999,"tle1":"1 1089999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9999","tle2":"2 1089999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000002"},
			{"name":"ALPHA5-Z","catalogNo":"Z9999","tle1":"1 Z9999U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9990","tle2":"2 Z9999  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000003"},
			{"name":"DEBRIS-10M","noradId":10000000,"tle1":"1 00000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994","tle2":"2 00000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007"}
		]}`
		tmpFile := filepath.Join(t.TempDir(), "high_ids.json")
		if err := os.WriteFile(tmpFile, []byte(jsonPayload), 0644); err != nil {
			t.Fatalf("write temp JSON: %v", err)
		}
		tles, err := ReadTLEs(tmpFile)
		if err != nil {
			t.Fatalf("ReadTLEs JSON wrapper failed: %v", err)
		}
		if len(tles) != 4 || tles[0].NoradID != 100000 || tles[1].NoradID != 1089999 || tles[2].NoradID != 339999 || tles[3].NoradID != 10000000 {
			t.Fatalf("unexpected parsed NoradIDs: %+v", tles)
		}
	})

	t.Run("top-level JSON array even with .tle extension", func(t *testing.T) {
		arrayPayload := `[
			{"name":"ISS","catalogNo":"25544","tle1":"1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995","tle2":"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"},
			{"name":"ALPHA5-A","catalogNo":"A0000","tle1":"1 A0000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994","tle2":"2 A0000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007"}
		]`
		tmpFile := filepath.Join(t.TempDir(), "regression_array.tle")
		if err := os.WriteFile(tmpFile, []byte(arrayPayload), 0644); err != nil {
			t.Fatalf("write temp array JSON: %v", err)
		}
		tles, err := ReadTLEs(tmpFile)
		if err != nil {
			t.Fatalf("ReadTLEs top-level JSON array failed: %v", err)
		}
		if len(tles) != 2 || tles[0].NoradID != 25544 || tles[1].NoradID != 100000 {
			t.Fatalf("unexpected top-level JSON array result: %+v", tles)
		}
	})

	t.Run("rejects conflicting noradId and catalogNo", func(t *testing.T) {
		payload := `{"satellites":[
			{"name":"CONFLICT","noradId":25544,"catalogNo":"100000","tle1":"1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995","tle2":"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"}
		]}`
		tmpFile := filepath.Join(t.TempDir(), "conflict.json")
		if err := os.WriteFile(tmpFile, []byte(payload), 0644); err != nil {
			t.Fatalf("write conflict JSON: %v", err)
		}
		if _, err := ReadTLEs(tmpFile); err == nil {
			t.Fatalf("expected error on conflicting noradId and catalogNo")
		}
	})

	t.Run("rejects 00000 placeholder for declared ID <= 339999", func(t *testing.T) {
		payload := `{"satellites":[
			{"name":"BAD-PLACEHOLDER","noradId":100000,"tle1":"1 00000U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9994","tle2":"2 00000  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000007"}
		]}`
		tmpFile := filepath.Join(t.TempDir(), "bad_placeholder.json")
		if err := os.WriteFile(tmpFile, []byte(payload), 0644); err != nil {
			t.Fatalf("write placeholder JSON: %v", err)
		}
		if _, err := ReadTLEs(tmpFile); err == nil {
			t.Fatalf("expected error when 00000 placeholder is used for declared ID <= 339999")
		}
	})

	t.Run("JSON escapes and presets object fallback match standard parser", func(t *testing.T) {
		payload := `{"presets":{"iss":{"satellites":[
			{"name":"ISS \u0028ESCAPED\u0029","catalogNo":"25544","tle1":"1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995","tle2":"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"},
			{"name":"ALPHA5 \"ESCAPED\"","catalogNo":"A0001","tle1":"1 A0001U 26001A   26033.49236111  .00000000  00000-0  10000-3 0  9995","tle2":"2 A0001  97.5000  80.3559 0005000 265.1296 243.6118 14.80000000000008"}
		]}}}`
		tmpFile := filepath.Join(t.TempDir(), "escaped_presets.json")
		if err := os.WriteFile(tmpFile, []byte(payload), 0644); err != nil {
			t.Fatalf("write escaped JSON: %v", err)
		}
		tles, err := ReadTLEs(tmpFile)
		if err != nil {
			t.Fatalf("ReadTLEs escaped/presets JSON failed: %v", err)
		}
		if len(tles) != 2 {
			t.Fatalf("expected 2 TLEs, got %d", len(tles))
		}
		if tles[0].Name != "ISS (ESCAPED)" || tles[0].NoradID != 25544 {
			t.Fatalf("unexpected first escaped TLE: %+v", tles[0])
		}
		if tles[1].Name != `ALPHA5 "ESCAPED"` || tles[1].NoradID != 100001 {
			t.Fatalf("unexpected second escaped TLE: %+v", tles[1])
		}
	})

	t.Run("rejects declaredID != lineID mismatch", func(t *testing.T) {
		payload := `{"satellites":[
			{"name":"MISMATCH-LINE","noradId":25545,"tle1":"1 25544U 98067A   20353.50422454  .00000862  00000-0  23696-4 0  9995","tle2":"2 25544  51.6442 207.2808 0002769 310.2227 154.5126 15.49138404260902"}
		]}`
		tmpFile := filepath.Join(t.TempDir(), "mismatch_line.json")
		if err := os.WriteFile(tmpFile, []byte(payload), 0644); err != nil {
			t.Fatalf("write mismatch JSON: %v", err)
		}
		if _, err := ReadTLEs(tmpFile); err == nil {
			t.Fatalf("expected error when declared noradId != line ID")
		}
	})
}
