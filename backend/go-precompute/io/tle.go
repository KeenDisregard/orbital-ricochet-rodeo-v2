package io

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

// TLE represents a parsed Two-Line Element set.
type TLE struct {
	Name    string
	Line1   string
	Line2   string
	NoradID int
}

const alpha5Alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ" // 24 letters (I and O omitted per Space-Track Alpha-5)

func isPrintableASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7E {
			return false
		}
	}
	return true
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func parseCatalogToken(raw string) (int, error) {
	token := strings.TrimSpace(raw)
	if token == "" {
		return 0, fmt.Errorf("empty catalog token")
	}

	// Alpha-5 check: 5 chars starting with A..Z (case-insensitive, excluding I, O) + 4 unsigned digits.
	if len(token) == 5 && isASCIIAlpha(token[0]) {
		first := token[0]
		if first >= 'a' && first <= 'z' {
			first -= 'a' - 'A'
		}
		idx := strings.IndexByte(alpha5Alphabet, first)
		if idx < 0 {
			return 0, fmt.Errorf("invalid Alpha-5 prefix %q", token)
		}
		for i := 1; i < 5; i++ {
			if token[i] < '0' || token[i] > '9' {
				return 0, fmt.Errorf("invalid Alpha-5 suffix in %q", token)
			}
		}
		tail, err := strconv.Atoi(token[1:])
		if err != nil {
			return 0, fmt.Errorf("invalid Alpha-5 suffix in %q: %w", token, err)
		}
		return (10+idx)*10000 + tail, nil
	}

	// Numeric check: strictly unsigned ASCII digits 0..9 (rejects +/- signs and non-digits).
	for i := 0; i < len(token); i++ {
		if token[i] < '0' || token[i] > '9' {
			return 0, fmt.Errorf("invalid numeric catalog ID %q", token)
		}
	}
	id, err := strconv.Atoi(token)
	if err != nil {
		return 0, fmt.Errorf("catalog ID overflow %q: %w", token, err)
	}
	return id, nil
}

// ParseCatalogID extracts an integer catalog ID from TLE Line 1 or Line 2.
// Supports 5-digit numeric, Space-Track Alpha-5 (A0000..Z9999 -> 100000..339999),
// and extended 6-7+ digit numeric catalog fields (e.g. "1 1089999U ...").
func ParseCatalogID(line string) (int, error) {
	clean := strings.TrimRight(line, "\r\n")
	if len(clean) < 7 {
		return 0, fmt.Errorf("invalid TLE line header: %q", line)
	}
	if strings.HasPrefix(clean, "1 ") {
		return ParseCatalogIDForLine(clean, true)
	}
	if strings.HasPrefix(clean, "2 ") {
		return ParseCatalogIDForLine(clean, false)
	}
	return 0, fmt.Errorf("invalid TLE line header (expected '1 ' or '2 '): %q", line)
}

// ParseCatalogIDForLine extracts an integer catalog ID from a specific TLE line (Line 1 or Line 2).
func ParseCatalogIDForLine(line string, isLine1 bool) (int, error) {
	clean := strings.TrimRight(line, "\r\n")
	expectedPrefix := "2 "
	if isLine1 {
		expectedPrefix = "1 "
	}
	if len(clean) < 7 || !strings.HasPrefix(clean, expectedPrefix) {
		return 0, fmt.Errorf("invalid TLE line header (expected %q): %q", expectedPrefix, line)
	}

	rest := strings.TrimLeft(clean[2:], " ")
	if rest == "" {
		return 0, fmt.Errorf("missing catalog field in TLE line")
	}

	// Token ends at whitespace or Line-1 classification letter (after first char if Alpha-5).
	end := 0
	for end < len(rest) {
		ch := rest[end]
		if ch == ' ' || ch == '\t' {
			break
		}
		if isLine1 && end > 0 && (ch == 'U' || ch == 'C' || ch == 'S') {
			break
		}
		end++
	}
	token := rest[:end]
	if token == "" {
		return 0, fmt.Errorf("empty catalog token in TLE line: %q", line)
	}

	return parseCatalogToken(token)
}

func tleChecksum(lineWithoutChecksum string) byte {
	sum := 0
	for i := 0; i < len(lineWithoutChecksum); i++ {
		c := lineWithoutChecksum[i]
		if c >= '0' && c <= '9' {
			sum += int(c - '0')
		} else if c == '-' {
			sum++
		}
	}
	return byte('0' + (sum % 10))
}

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

func isAllASCIIDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isASCIIDigit(s[i]) {
			return false
		}
	}
	return true
}

func parseStrictDecimal(field string, allowSign bool) (float64, error) {
	s := strings.TrimSpace(field)
	if s == "" {
		return 0, fmt.Errorf("empty numeric field")
	}
	i := 0
	if s[0] == '+' || s[0] == '-' {
		if !allowSign {
			return 0, fmt.Errorf("unexpected sign in %q", field)
		}
		i = 1
	}
	hasDigit := false
	dotCount := 0
	for ; i < len(s); i++ {
		ch := s[i]
		if isASCIIDigit(ch) {
			hasDigit = true
		} else if ch == '.' {
			dotCount++
			if dotCount > 1 {
				return 0, fmt.Errorf("multiple decimal points in %q", field)
			}
		} else {
			return 0, fmt.Errorf("non-numeric character %q in %q", ch, field)
		}
	}
	if !hasDigit {
		return 0, fmt.Errorf("no digits in %q", field)
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0, fmt.Errorf("invalid finite float %q", field)
	}
	return v, nil
}

func validateTLEExponentialField(field string) error {
	s := strings.TrimSpace(field)
	if s == "" {
		return nil
	}
	// Exact standard 8-char TLE exponential form: [ +-][0-9]{5}[+-][0-9]
	if len(field) == 8 &&
		(field[0] == ' ' || field[0] == '+' || field[0] == '-') &&
		isAllASCIIDigits(field[1:6]) &&
		(field[6] == '+' || field[6] == '-') &&
		isASCIIDigit(field[7]) {
		return nil
	}
	// Trimmed TLE exponential form: [+-]?[0-9]{1,5}[+-][0-9]
	body := s
	if body[0] == '+' || body[0] == '-' {
		body = body[1:]
	}
	if len(body) >= 3 && len(body) <= 7 {
		expSign := body[len(body)-2]
		expDigit := body[len(body)-1]
		mantissa := body[:len(body)-2]
		if (expSign == '+' || expSign == '-') && isASCIIDigit(expDigit) && isAllASCIIDigits(mantissa) {
			return nil
		}
	}
	if _, err := parseStrictDecimal(s, true); err == nil {
		return nil
	}
	return fmt.Errorf("invalid TLE exponential field %q", field)
}

func alignLineToStandard69(line string, isLine1 bool) (string, error) {
	start := 2
	for start < len(line) && line[start] == ' ' {
		start++
	}
	end := start
	for end < len(line) {
		ch := line[end]
		if ch == ' ' || ch == '\t' {
			break
		}
		if isLine1 && end > start && (ch == 'U' || ch == 'C' || ch == 'S') {
			break
		}
		end++
	}
	isAlpha5 := len(line[start:end]) == 5 && isASCIIAlpha(line[start])
	std := line
	if isAlpha5 || end-2 > 5 {
		if _, err := parseCatalogToken(line[start:end]); err != nil {
			return "", fmt.Errorf("invalid catalog field: %w", err)
		}
		std = line[:2] + "00000" + line[end:]
	}
	if len(std) != 69 {
		return "", fmt.Errorf("normalized length is %d, expected 69", len(std))
	}
	return std, nil
}

// ValidateTleLine enforces printable ASCII (0x20..0x7E), minimum length 69,
// exact line prefix ('1 ' or '2 '), valid modulo-10 checksum at len(line)-1,
// and strict numeric TLE field syntax/bounds across all orbital element columns.
func ValidateTleLine(line string, expectedLine byte) error {
	if expectedLine != '1' && expectedLine != '2' {
		return fmt.Errorf("invalid expected TLE line number %q", expectedLine)
	}
	if !isPrintableASCII(line) {
		return fmt.Errorf("TLE line %c contains non-printable or non-ASCII bytes", expectedLine)
	}
	if len(line) < 69 {
		return fmt.Errorf("TLE line %c length is %d, minimum 69 required", expectedLine, len(line))
	}
	if line[0] != expectedLine || line[1] != ' ' {
		return fmt.Errorf("TLE line %c missing required %q prefix", expectedLine, string([]byte{expectedLine, ' '}))
	}
	actual := line[len(line)-1]
	if actual < '0' || actual > '9' {
		return fmt.Errorf("TLE line %c checksum character %q is not a digit", expectedLine, actual)
	}
	expected := tleChecksum(line[:len(line)-1])
	if actual != expected {
		return fmt.Errorf("TLE line %c checksum mismatch: got %c, expected %c", expectedLine, actual, expected)
	}

	std, err := alignLineToStandard69(line, expectedLine == '1')
	if err != nil {
		return fmt.Errorf("TLE line %c layout invalid: %w", expectedLine, err)
	}

	if expectedLine == '1' {
		if !isAllASCIIDigits(std[18:20]) {
			return fmt.Errorf("TLE line 1 invalid epoch year %q", std[18:20])
		}
		epochDay, err := parseStrictDecimal(std[20:32], false)
		if err != nil || epochDay < 1.0 || epochDay >= 367.0 {
			return fmt.Errorf("TLE line 1 invalid epoch day %q", std[20:32])
		}
		if _, err := parseStrictDecimal(std[33:43], true); err != nil {
			return fmt.Errorf("TLE line 1 invalid ndot/2 %q: %w", std[33:43], err)
		}
		if err := validateTLEExponentialField(std[44:52]); err != nil {
			return fmt.Errorf("TLE line 1 invalid nddot/6: %w", err)
		}
		if err := validateTLEExponentialField(std[53:61]); err != nil {
			return fmt.Errorf("TLE line 1 invalid bstar: %w", err)
		}
	} else {
		inc, err := parseStrictDecimal(std[8:16], false)
		if err != nil || inc < 0.0 || inc > 180.0 {
			return fmt.Errorf("TLE line 2 invalid inclination %q", std[8:16])
		}
		raan, err := parseStrictDecimal(std[17:25], false)
		if err != nil || raan < 0.0 || raan > 360.0 {
			return fmt.Errorf("TLE line 2 invalid RAAN %q", std[17:25])
		}
		if !isAllASCIIDigits(std[26:33]) {
			return fmt.Errorf("TLE line 2 invalid eccentricity %q", std[26:33])
		}
		argp, err := parseStrictDecimal(std[34:42], false)
		if err != nil || argp < 0.0 || argp > 360.0 {
			return fmt.Errorf("TLE line 2 invalid argument of perigee %q", std[34:42])
		}
		ma, err := parseStrictDecimal(std[43:51], false)
		if err != nil || ma < 0.0 || ma > 360.0 {
			return fmt.Errorf("TLE line 2 invalid mean anomaly %q", std[43:51])
		}
		mm, err := parseStrictDecimal(std[52:63], false)
		if err != nil || mm <= 0.0 {
			return fmt.Errorf("TLE line 2 invalid mean motion %q", std[52:63])
		}
	}

	return nil
}

func normalizeLineCatalogField(line string, isLine1 bool) (string, error) {
	clean := strings.TrimRight(line, "\r\n")
	if !isPrintableASCII(clean) {
		return "", fmt.Errorf("TLE line contains non-printable or non-ASCII bytes")
	}
	if len(clean) <= 7 {
		return "", fmt.Errorf("TLE line too short (len=%d)", len(clean))
	}

	expectedPrefix := "2 "
	if isLine1 {
		expectedPrefix = "1 "
	}
	if !strings.HasPrefix(clean, expectedPrefix) {
		return "", fmt.Errorf("TLE line missing required %q prefix", expectedPrefix)
	}

	// Skip leading spaces identically to ParseCatalogIDForLine.
	start := 2
	for start < len(clean) && clean[start] == ' ' {
		start++
	}
	if start >= len(clean) {
		return "", fmt.Errorf("missing catalog field in TLE line")
	}

	end := start
	for end < len(clean) {
		ch := clean[end]
		if ch == ' ' || ch == '\t' {
			break
		}
		if isLine1 && end > start && (ch == 'U' || ch == 'C' || ch == 'S') {
			break
		}
		end++
	}
	token := clean[start:end]
	if token == "" {
		return "", fmt.Errorf("empty catalog field in TLE line")
	}
	if _, err := parseCatalogToken(token); err != nil {
		return "", err
	}

	isAlpha5 := len(token) == 5 && isASCIIAlpha(token[0])
	isExtended := (end - 2) > 5

	var prefix string
	if isAlpha5 || isExtended {
		prefix = clean[:2] + "00000" + clean[end:]
	} else {
		prefix = clean
	}

	// Strict post-normalization length check: reject both short and trailing-column lines.
	if len(prefix) != 69 {
		return "", fmt.Errorf("normalized TLE line length is %d, expected exactly 69", len(prefix))
	}

	body := prefix[:68]
	return body + string(tleChecksum(body)), nil
}

// NormalizeTLELines normalizes 5-char Alpha-5 and extended (>5 digit) catalog fields
// back to standard 69-column fixed positions required by the Vallado SGP4/SDP4 parser.
// Callers must invoke ValidateTleLine BEFORE NormalizeTLELines to prevent repairing invalid checksums.
func NormalizeTLELines(line1, line2 string) (string, string, error) {
	n1, err := normalizeLineCatalogField(line1, true)
	if err != nil {
		return "", "", fmt.Errorf("line 1 normalization failed: %w", err)
	}
	n2, err := normalizeLineCatalogField(line2, false)
	if err != nil {
		return "", "", fmt.Errorf("line 2 normalization failed: %w", err)
	}
	return n1, n2, nil
}

func firstNonWhitespaceByte(data []byte) (byte, bool) {
	trimmed := bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	for _, b := range trimmed {
		if b != ' ' && b != '\t' && b != '\r' && b != '\n' {
			return b, true
		}
	}
	return 0, false
}

// ReadTLEs reads TLEs from a file (supports .txt/.tle text or JSON wrapper/array formats).
func ReadTLEs(path string) ([]TLE, error) {
	if strings.HasSuffix(strings.ToLower(path), ".json") {
		return readTLEsJSON(path)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if first, ok := firstNonWhitespaceByte(raw); ok && (first == '[' || first == '{') {
		return parseTLEsJSONBytes(raw)
	}
	return parseTLEsTextBytes(raw)
}

func validateAndParsePair(name, rawLine1, rawLine2 string) (string, string, int, error) {
	line1 := strings.TrimRight(rawLine1, "\r\n")
	line2 := strings.TrimRight(rawLine2, "\r\n")

	if err := ValidateTleLine(line1, '1'); err != nil {
		return "", "", 0, fmt.Errorf("invalid TLE line 1 for %q: %w", name, err)
	}
	if err := ValidateTleLine(line2, '2'); err != nil {
		return "", "", 0, fmt.Errorf("invalid TLE line 2 for %q: %w", name, err)
	}

	id1, err := ParseCatalogIDForLine(line1, true)
	if err != nil {
		return "", "", 0, fmt.Errorf("invalid catalog ID in line 1 for %q: %w", name, err)
	}
	id2, err := ParseCatalogIDForLine(line2, false)
	if err != nil {
		return "", "", 0, fmt.Errorf("invalid catalog ID in line 2 for %q: %w", name, err)
	}
	if id1 != id2 {
		return "", "", 0, fmt.Errorf("catalog ID mismatch for %q: line 1 has %d, line 2 has %d", name, id1, id2)
	}

	if _, _, err := NormalizeTLELines(line1, line2); err != nil {
		return "", "", 0, fmt.Errorf("TLE normalization failed for %q: %w", name, err)
	}

	return line1, line2, id1, nil
}

// parseTLEsTextBytes parses standard 3-line or 2-line TLE text files directly over raw byte slices.
func parseTLEsTextBytes(raw []byte) ([]TLE, error) {
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})

	type byteSpan struct {
		start int
		end   int
	}
	nonEmpty := make([]byteSpan, 0, len(raw)/70+1)

	pos := 0
	n := len(raw)
	for pos < n {
		nl := bytes.IndexByte(raw[pos:], '\n')
		var lineStart, lineEnd int
		if nl < 0 {
			lineStart = pos
			lineEnd = n
			pos = n
		} else {
			lineStart = pos
			lineEnd = pos + nl
			pos = lineEnd + 1
		}
		for lineEnd > lineStart && (raw[lineEnd-1] == '\r' || raw[lineEnd-1] == '\n') {
			lineEnd--
		}
		// Skip whitespace-only lines without allocating.
		hasContent := false
		for k := lineStart; k < lineEnd; k++ {
			b := raw[k]
			if b != ' ' && b != '\t' && b != '\r' && b != '\n' {
				hasContent = true
				break
			}
		}
		if hasContent {
			nonEmpty = append(nonEmpty, byteSpan{start: lineStart, end: lineEnd})
		}
	}

	tles := make([]TLE, 0, len(nonEmpty)/2)
	i := 0
	for i < len(nonEmpty) {
		cur := raw[nonEmpty[i].start:nonEmpty[i].end]
		if len(cur) >= 2 && cur[0] == '1' && cur[1] == ' ' {
			if i+1 >= len(nonEmpty) {
				return nil, fmt.Errorf("unpaired TLE line 1 at end of input: %q", string(cur))
			}

			name := "UNKNOWN"
			if i > 0 {
				prev := raw[nonEmpty[i-1].start:nonEmpty[i-1].end]
				isPrev1 := len(prev) >= 2 && prev[0] == '1' && prev[1] == ' '
				isPrev2 := len(prev) >= 2 && prev[0] == '2' && prev[1] == ' '
				if !isPrev1 && !isPrev2 {
					name = strings.TrimSpace(string(prev))
				}
			}

			next := raw[nonEmpty[i+1].start:nonEmpty[i+1].end]
			line1, line2, noradID, err := validateAndParsePair(name, string(cur), string(next))
			if err != nil {
				return nil, err
			}

			tles = append(tles, TLE{
				Name:    name,
				Line1:   line1,
				Line2:   line2,
				NoradID: noradID,
			})
			i += 2
		} else if len(cur) >= 2 && cur[0] == '2' && cur[1] == ' ' {
			return nil, fmt.Errorf("unexpected TLE line 2 without preceding line 1: %q", string(cur))
		} else {
			i++
		}
	}

	return tles, nil
}

func parseJSONCatalogNo(raw json.RawMessage) (int, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, false, nil
	}
	var asString string
	if err := json.Unmarshal(trimmed, &asString); err == nil {
		asString = strings.TrimSpace(asString)
		if asString == "" {
			return 0, false, nil
		}
		id, err := parseCatalogToken(asString)
		if err != nil {
			return 0, false, fmt.Errorf("invalid catalogNo %q: %w", asString, err)
		}
		return id, true, nil
	}
	var asInt int
	if err := json.Unmarshal(trimmed, &asInt); err == nil {
		if asInt < 0 {
			return 0, false, fmt.Errorf("negative catalogNo %d", asInt)
		}
		return asInt, true, nil
	}
	return 0, false, fmt.Errorf("invalid catalogNo JSON value: %s", string(trimmed))
}

// readTLEsJSON parses project JSON TLE files (wrapper object or top-level array).
func readTLEsJSON(path string) ([]TLE, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parseTLEsJSONBytes(raw)
}

func skipJSONWS(data []byte, i int) int {
	for i < len(data) {
		switch data[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

// scanSimpleJSONString scans a double-quoted JSON string containing no backslash escapes.
// Returns (rawContent, nextIdx, ok). If ok == false, caller must fall back to encoding/json.
func scanSimpleJSONString(data []byte, i int) ([]byte, int, bool) {
	if i >= len(data) || data[i] != '"' {
		return nil, i, false
	}
	start := i + 1
	j := start
	for j < len(data) {
		b := data[j]
		if b == '\\' || b < 0x20 {
			return nil, i, false
		}
		if b == '"' {
			return data[start:j], j + 1, true
		}
		j++
	}
	return nil, i, false
}

// skipSimpleJSONValue skips a JSON primitive or simple flat string/number/bool/null without escapes.
// Returns (nextIdx, ok). Falls back on nested objects/arrays or escapes.
func skipSimpleJSONValue(data []byte, i int) (int, bool) {
	i = skipJSONWS(data, i)
	if i >= len(data) {
		return i, false
	}
	switch data[i] {
	case '"':
		_, next, ok := scanSimpleJSONString(data, i)
		return next, ok
	case '{', '[':
		return i, false
	default:
		j := i
		for j < len(data) {
			b := data[j]
			if b == ',' || b == '}' || b == ']' || b == ' ' || b == '\t' || b == '\r' || b == '\n' {
				break
			}
			j++
		}
		if j == i {
			return i, false
		}
		return j, true
	}
}

func finalizeJSONRecord(
	i int,
	rawName string,
	rawLine1 string,
	rawLine2 string,
	hasNorad bool,
	noradVal int,
	hasCatNo bool,
	catID int,
) (TLE, error) {
	name := rawName
	if strings.TrimSpace(name) == "" {
		name = fmt.Sprintf("RECORD-%d", i)
	}

	line1, line2, lineID, err := validateAndParsePair(name, rawLine1, rawLine2)
	if err != nil {
		return TLE{}, err
	}

	if hasNorad && noradVal < 0 {
		return TLE{}, fmt.Errorf("record %d (%q): negative noradId %d", i, name, noradVal)
	}
	if hasNorad && hasCatNo && noradVal != catID {
		return TLE{}, fmt.Errorf("record %d (%q): conflicting noradId (%d) and catalogNo (%d)", i, name, noradVal, catID)
	}

	hasDeclared := false
	declaredID := 0
	if hasNorad {
		hasDeclared = true
		declaredID = noradVal
	} else if hasCatNo {
		hasDeclared = true
		declaredID = catID
	}

	finalID := lineID
	if hasDeclared {
		if lineID == declaredID {
			finalID = declaredID
		} else if lineID == 0 && declaredID > 339999 {
			// Accept "00000" TLE placeholder strictly when declared canonical ID > 339,999.
			finalID = declaredID
		} else {
			return TLE{}, fmt.Errorf("record %d (%q): declared catalog ID %d does not match TLE line ID %d", i, name, declaredID, lineID)
		}
	}

	return TLE{
		Name:    rawName,
		Line1:   line1,
		Line2:   line2,
		NoradID: finalID,
	}, nil
}

// parseTLEsJSONFast attempts a zero-reflect byte-slice parse for simple flat JSON arrays
// (`[{...}]` or `{"satellites":[...]}`) without backslash escapes or `presets`.
// Returns (tles, true, err) when handled (including validation errors), or (nil, false, nil)
// to signal immediate fallback to encoding/json in parseTLEsJSONBytes.
func parseTLEsJSONFast(trimmed []byte) ([]TLE, bool, error) {
	if bytes.IndexByte(trimmed, '\\') >= 0 {
		return nil, false, nil
	}
	i := skipJSONWS(trimmed, 0)
	if i >= len(trimmed) {
		return nil, false, nil
	}

	var arrStart int
	isWrapped := false
	switch trimmed[i] {
	case '[':
		arrStart = i
	case '{':
		// Fast-path supports only a single-key `{"satellites": [...]}` wrapper.
		isWrapped = true
		i = skipJSONWS(trimmed, i+1)
		key, next, ok := scanSimpleJSONString(trimmed, i)
		if !ok || !bytes.Equal(key, []byte("satellites")) {
			return nil, false, nil
		}
		i = skipJSONWS(trimmed, next)
		if i >= len(trimmed) || trimmed[i] != ':' {
			return nil, false, nil
		}
		i = skipJSONWS(trimmed, i+1)
		if i >= len(trimmed) || trimmed[i] != '[' {
			return nil, false, nil
		}
		arrStart = i
	default:
		return nil, false, nil
	}

	i = skipJSONWS(trimmed, arrStart+1)
	tles := make([]TLE, 0, 16)
	recIdx := 0

	if i < len(trimmed) && trimmed[i] == ']' {
		i = skipJSONWS(trimmed, i+1)
	} else {
		for {
			if i >= len(trimmed) || trimmed[i] != '{' {
				return nil, false, nil
			}
			i = skipJSONWS(trimmed, i+1)
			var nameBytes, l1Bytes, l2Bytes []byte
			hasNorad := false
			noradVal := 0
			hasCatNo := false
			catID := 0

			if i < len(trimmed) && trimmed[i] == '}' {
				i++
			} else {
				for {
					key, next, ok := scanSimpleJSONString(trimmed, i)
					if !ok {
						return nil, false, nil
					}
					i = skipJSONWS(trimmed, next)
					if i >= len(trimmed) || trimmed[i] != ':' {
						return nil, false, nil
					}
					i = skipJSONWS(trimmed, i+1)

					switch string(key) {
					case "name":
						val, vNext, ok := scanSimpleJSONString(trimmed, i)
						if !ok {
							return nil, false, nil
						}
						nameBytes = val
						i = vNext
					case "tle1":
						val, vNext, ok := scanSimpleJSONString(trimmed, i)
						if !ok {
							return nil, false, nil
						}
						l1Bytes = val
						i = vNext
					case "tle2":
						val, vNext, ok := scanSimpleJSONString(trimmed, i)
						if !ok {
							return nil, false, nil
						}
						l2Bytes = val
						i = vNext
					case "noradId":
						if i+4 <= len(trimmed) && bytes.Equal(trimmed[i:i+4], []byte("null")) {
							i += 4
						} else {
							vNext, ok := skipSimpleJSONValue(trimmed, i)
							if !ok {
								return nil, false, nil
							}
							tok := trimmed[i:vNext]
							v, err := strconv.Atoi(string(tok))
							if err != nil {
								return nil, false, nil
							}
							hasNorad = true
							noradVal = v
							i = vNext
						}
					case "catalogNo":
						if i+4 <= len(trimmed) && bytes.Equal(trimmed[i:i+4], []byte("null")) {
							i += 4
						} else if i < len(trimmed) && trimmed[i] == '"' {
							val, vNext, ok := scanSimpleJSONString(trimmed, i)
							if !ok {
								return nil, false, nil
							}
							s := strings.TrimSpace(string(val))
							if s != "" {
								v, err := parseCatalogToken(s)
								if err != nil {
									return nil, false, nil
								}
								hasCatNo = true
								catID = v
							}
							i = vNext
						} else {
							vNext, ok := skipSimpleJSONValue(trimmed, i)
							if !ok {
								return nil, false, nil
							}
							tok := trimmed[i:vNext]
							v, err := strconv.Atoi(string(tok))
							if err != nil || v < 0 {
								return nil, false, nil
							}
							hasCatNo = true
							catID = v
							i = vNext
						}
					default:
						vNext, ok := skipSimpleJSONValue(trimmed, i)
						if !ok {
							return nil, false, nil
						}
						i = vNext
					}

					i = skipJSONWS(trimmed, i)
					if i >= len(trimmed) {
						return nil, false, nil
					}
					if trimmed[i] == ',' {
						i = skipJSONWS(trimmed, i+1)
						continue
					}
					if trimmed[i] == '}' {
						i++
						break
					}
					return nil, false, nil
				}
			}

			tle, err := finalizeJSONRecord(recIdx, string(nameBytes), string(l1Bytes), string(l2Bytes), hasNorad, noradVal, hasCatNo, catID)
			if err != nil {
				return nil, true, err
			}
			tles = append(tles, tle)
			recIdx++

			i = skipJSONWS(trimmed, i)
			if i >= len(trimmed) {
				return nil, false, nil
			}
			if trimmed[i] == ',' {
				i = skipJSONWS(trimmed, i+1)
				continue
			}
			if trimmed[i] == ']' {
				i = skipJSONWS(trimmed, i+1)
				break
			}
			return nil, false, nil
		}
	}

	if isWrapped {
		if i >= len(trimmed) || trimmed[i] != '}' {
			return nil, false, nil
		}
		i = skipJSONWS(trimmed, i+1)
	}
	if i != len(trimmed) {
		return nil, false, nil
	}

	return tles, true, nil
}

func parseTLEsJSONBytes(raw []byte) ([]TLE, error) {
	type JSONSat struct {
		Name      string          `json:"name"`
		NoradID   *int            `json:"noradId"`
		CatalogNo json.RawMessage `json:"catalogNo"`
		Line1     string          `json:"tle1"`
		Line2     string          `json:"tle2"`
	}

	type taggedRecord struct {
		sat       JSONSat
		presetKey string
	}

	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	first, ok := firstNonWhitespaceByte(trimmed)
	if !ok {
		return nil, fmt.Errorf("empty TLE JSON input")
	}

	if fastTLEs, handled, err := parseTLEsJSONFast(trimmed); handled {
		return fastTLEs, err
	}

	var tagged []taggedRecord
	if first == '[' {
		var records []JSONSat
		if err := json.Unmarshal(trimmed, &records); err != nil {
			return nil, fmt.Errorf("failed to parse TLE JSON array: %w", err)
		}
		tagged = make([]taggedRecord, len(records))
		for i, r := range records {
			tagged[i] = taggedRecord{sat: r}
		}
	} else if first == '{' {
		var topObj map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &topObj); err != nil {
			return nil, fmt.Errorf("failed to parse TLE JSON object: %w", err)
		}
		satRaw, hasSatellites := topObj["satellites"]
		presetsRaw, hasPresets := topObj["presets"]
		if !hasSatellites && !hasPresets {
			return nil, fmt.Errorf("unsupported TLE JSON object schema: expected \"satellites\" array or \"presets\" object")
		}
		if hasSatellites {
			satFirst, satOk := firstNonWhitespaceByte(satRaw)
			if !satOk || satFirst != '[' {
				return nil, fmt.Errorf("invalid \"satellites\" field in TLE JSON: expected JSON array")
			}
			var records []JSONSat
			if err := json.Unmarshal(satRaw, &records); err != nil {
				return nil, fmt.Errorf("failed to parse \"satellites\" array: %w", err)
			}
			for _, r := range records {
				tagged = append(tagged, taggedRecord{sat: r})
			}
		}
		if hasPresets {
			pFirst, pOk := firstNonWhitespaceByte(presetsRaw)
			if !pOk || pFirst != '{' {
				return nil, fmt.Errorf("invalid \"presets\" field in TLE JSON: expected JSON object")
			}
			var presetsMap map[string]json.RawMessage
			if err := json.Unmarshal(presetsRaw, &presetsMap); err != nil {
				return nil, fmt.Errorf("failed to parse \"presets\" object: %w", err)
			}
			presetKeys := make([]string, 0, len(presetsMap))
			for k := range presetsMap {
				presetKeys = append(presetKeys, k)
			}
			sort.Strings(presetKeys)
			for _, pk := range presetKeys {
				entryRaw := presetsMap[pk]
				eFirst, eOk := firstNonWhitespaceByte(entryRaw)
				if !eOk || eFirst != '{' {
					return nil, fmt.Errorf("invalid preset %q: expected JSON object", pk)
				}
				var presetObj map[string]json.RawMessage
				if err := json.Unmarshal(entryRaw, &presetObj); err != nil {
					return nil, fmt.Errorf("failed to parse preset %q: %w", pk, err)
				}
				pSatRaw, pHasSats := presetObj["satellites"]
				if !pHasSats {
					return nil, fmt.Errorf("preset %q missing \"satellites\" array", pk)
				}
				psFirst, psOk := firstNonWhitespaceByte(pSatRaw)
				if !psOk || psFirst != '[' {
					return nil, fmt.Errorf("preset %q has invalid \"satellites\" field: expected JSON array", pk)
				}
				var pRecords []JSONSat
				if err := json.Unmarshal(pSatRaw, &pRecords); err != nil {
					return nil, fmt.Errorf("failed to parse preset %q satellites: %w", pk, err)
				}
				for _, r := range pRecords {
					tagged = append(tagged, taggedRecord{sat: r, presetKey: pk})
				}
			}
		}
	} else {
		return nil, fmt.Errorf("unexpected JSON start byte %q", first)
	}

	tles := make([]TLE, 0, len(tagged))
	seenPresetIDs := make(map[int]string)
	for i, tr := range tagged {
		s := tr.sat
		name := s.Name
		if strings.TrimSpace(name) == "" {
			name = fmt.Sprintf("RECORD-%d", i)
		}

		catID, hasCatNo, err := parseJSONCatalogNo(s.CatalogNo)
		if err != nil {
			return nil, fmt.Errorf("record %d (%q): %w", i, name, err)
		}

		hasNorad := s.NoradID != nil
		var noradVal int
		if hasNorad {
			noradVal = *s.NoradID
		}

		tle, err := finalizeJSONRecord(i, s.Name, s.Line1, s.Line2, hasNorad, noradVal, hasCatNo, catID)
		if err != nil {
			return nil, err
		}
		finalID := tle.NoradID

		if tr.presetKey != "" {
			if prevPreset, exists := seenPresetIDs[finalID]; exists && prevPreset != tr.presetKey {
				continue
			}
			if _, exists := seenPresetIDs[finalID]; !exists {
				seenPresetIDs[finalID] = tr.presetKey
			}
		}

		tles = append(tles, tle)
	}

	return tles, nil
}
