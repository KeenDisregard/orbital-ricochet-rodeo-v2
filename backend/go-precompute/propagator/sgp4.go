package propagator

import (
	"fmt"
	"math"
	"time"

	precomputeio "orbital-ricochet-rodeo/backend/go-precompute/io"
)

// Satellite wraps a value-type pure-Go Vallado AIAA 2006-6753 SGP4/SDP4 SatRec.
type Satellite struct {
	rec     SatRec
	NoradID int
}

// NewSatellite creates a new propagator instance from a TLE 2-line set.
func NewSatellite(line1, line2 string) (*Satellite, error) {
	return NewSatelliteWithID(line1, line2, 0)
}

// NewSatelliteWithID creates a propagator while preserving full 6-7+ digit or Alpha-5 catalog IDs.
func NewSatelliteWithID(line1, line2 string, explicitNoradID int) (*Satellite, error) {
	// Validate incoming TLE lines BEFORE normalization so invalid checksums are never repaired.
	if err := precomputeio.ValidateTleLine(line1, '1'); err != nil {
		return nil, fmt.Errorf("invalid TLE line 1: %w", err)
	}
	if err := precomputeio.ValidateTleLine(line2, '2'); err != nil {
		return nil, fmt.Errorf("invalid TLE line 2: %w", err)
	}

	id1, err := precomputeio.ParseCatalogIDForLine(line1, true)
	if err != nil {
		return nil, fmt.Errorf("failed to parse catalog ID from line 1: %w", err)
	}
	id2, err := precomputeio.ParseCatalogIDForLine(line2, false)
	if err != nil {
		return nil, fmt.Errorf("failed to parse catalog ID from line 2: %w", err)
	}
	if id1 != id2 {
		return nil, fmt.Errorf("catalog ID mismatch: line 1 has %d, line 2 has %d", id1, id2)
	}

	noradID := explicitNoradID
	if noradID <= 0 {
		noradID = id1
	}

	normLine1, normLine2, err := precomputeio.NormalizeTLELines(line1, line2)
	if err != nil {
		return nil, fmt.Errorf("failed to normalize TLE lines: %w", err)
	}

	rec, err := Twoline2SatRec(normLine1, normLine2)
	if err != nil {
		return nil, err
	}

	return &Satellite{
		rec:     rec,
		NoradID: noradID,
	}, nil
}

// Propagate calculates position (km) and velocity (km/s) in TEME frame at time t
// using split-JD subtraction to eliminate float64 JD cancellation loss.
func (s *Satellite) Propagate(t time.Time) (pos [3]float64, vel [3]float64, err error) {
	utc := t.UTC()
	unixSec := utc.Unix()
	wholeDays := math.Floor(float64(unixSec) / 86400.0)
	jdUnix := wholeDays + 2440587.5
	jdUnixFrac := (float64(unixSec) - wholeDays*86400.0 + float64(utc.Nanosecond())*1e-9) / 86400.0
	tsinceMin := ((jdUnix - s.rec.JDSatEpoch) + (jdUnixFrac - s.rec.JDSatEpochF)) * 1440.0
	recCopy := s.rec // Stack copy: 0 heap allocs/op, thread-safe concurrent calls
	return Sgp4(&recCopy, tsinceMin)
}

// PropagateMinutes calculates position (km) and velocity (km/s) relative to TLE epoch.
func (s *Satellite) PropagateMinutes(mins float64) (pos [3]float64, vel [3]float64, err error) {
	recCopy := s.rec
	return Sgp4(&recCopy, mins)
}
