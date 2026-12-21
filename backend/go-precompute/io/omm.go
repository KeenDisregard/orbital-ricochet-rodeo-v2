package io

import (
	"encoding/json"
	"fmt"
	"os"
)

// OMM represents the structure of a CCSDS OMM JSON file.
// Maps the fields necessary to reconstruct a TLE for SGP4 propagation.
type OMM struct {
	ID           string  `json:"OBJECT_ID"`
	Name         string  `json:"OBJECT_NAME"`
	Epoch        string  `json:"EPOCH"`
	MeanMotion   float64 `json:"MEAN_MOTION"`
	Eccentricity float64 `json:"ECCENTRICITY"`
	Inclination  float64 `json:"INCLINATION"`
	RAAN         float64 `json:"RA_OF_ASC_NODE"`
	ArgPerigee   float64 `json:"ARG_OF_PERICENTER"`
	MeanAnomaly  float64 `json:"MEAN_ANOMALY"`
	BStar        float64 `json:"BSTAR"`
	RevAtEpoch   int     `json:"REV_AT_EPOCH"`
	NoradID      int     `json:"NORAD_CAT_ID"`
	ElementSetNo int     `json:"ELEMENT_SET_NO"`
}

type OmmCollection []OMM

// ParseOMM reads a JSON array of OMM objects.
func ParseOMM(path string) ([]TLE, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	var omms []OMM
	if err := json.NewDecoder(file).Decode(&omms); err != nil {
		return nil, fmt.Errorf("failed to decode OMM JSON: %v", err)
	}

	var tles []TLE
	for _, omm := range omms {
		tle, err := OmmToTle(omm)
		if err != nil {
			return nil, err
		}
		tles = append(tles, tle)
	}
	return tles, nil
}

// OmmToTle converts OMM fields back to TLE format.
func OmmToTle(o OMM) (TLE, error) {
	return TLE{}, fmt.Errorf("OMM support not fully implemented in this phase")
}
