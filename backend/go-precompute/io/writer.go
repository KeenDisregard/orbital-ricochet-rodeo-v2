package io

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
)

type Precision string

const (
	PrecisionFloat32 Precision = "float32"
	PrecisionFloat64 Precision = "float64"
)

// EphemerisHeader defines the JSON structure at the start of the file.
type EphemerisHeader struct {
	Version    int                    `json:"version"`
	Precision  Precision              `json:"precision"`
	StartTime  string                 `json:"startTime"`
	EndTime    string                 `json:"endTime"`
	StepSize   int                    `json:"stepSize"`
	Stride     int                    `json:"stride,omitempty"`
	Fields     []string               `json:"fields"`
	Satellites map[string]SatMetadata `json:"satellites"`
}

type SatMetadata struct {
	Offset int `json:"offset"`
	Count  int `json:"count"`
}

func normalizeHeaderForWrite(header EphemerisHeader) EphemerisHeader {
	if header.Stride == 0 {
		if header.Precision == PrecisionFloat64 {
			header.Stride = 6
		} else {
			header.Stride = 3
		}
	}
	return header
}

// MarshalAlignedHeader serializes header as JSON padded with ASCII spaces so
// the following binary body begins on a 4-byte (float32) or 8-byte (float64) boundary.
func MarshalAlignedHeader(header EphemerisHeader) ([]byte, error) {
	header = normalizeHeaderForWrite(header)

	jsonBytes, err := json.Marshal(header)
	if err != nil {
		return nil, err
	}

	alignment := 4
	if header.Precision == PrecisionFloat64 {
		alignment = 8
	}

	currentSize := 4 + len(jsonBytes) // 4 bytes for uint32 length prefix
	paddingNeeded := (alignment - (currentSize % alignment)) % alignment

	if paddingNeeded > 0 {
		padding := make([]byte, paddingNeeded)
		for i := range padding {
			padding[i] = ' '
		}
		jsonBytes = append(jsonBytes, padding...)
	}

	return jsonBytes, nil
}

// WriteEphemeris creates a .eph file compatible with the frontend loader.
// It aligns the JSON header to ensure the binary body starts at the correct boundary.
func WriteEphemeris(path string, header EphemerisHeader, bodyData interface{}) error {
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer file.Close()

	jsonBytes, err := MarshalAlignedHeader(header)
	if err != nil {
		return err
	}

	headerLength := uint32(len(jsonBytes))

	if err := binary.Write(file, binary.LittleEndian, headerLength); err != nil {
		return err
	}

	if _, err := file.Write(jsonBytes); err != nil {
		return err
	}

	if err := binary.Write(file, binary.LittleEndian, bodyData); err != nil {
		return err
	}

	return nil
}

// AppendBinaryBody writes a chunk of data to an open file in the correct format.
func AppendBinaryBody(file *os.File, data interface{}) error {
	return binary.Write(file, binary.LittleEndian, data)
}

// WriteEphemerisWithBodyFile assembles the final file from a header and a separate binary body file.
// This avoids holding the entire body in memory.
func WriteEphemerisWithBodyFile(finalPath string, header EphemerisHeader, bodyPath string) error {
	out, err := os.Create(finalPath)
	if err != nil {
		return err
	}
	defer out.Close()

	jsonBytes, err := MarshalAlignedHeader(header)
	if err != nil {
		return err
	}

	headerLength := uint32(len(jsonBytes))
	if err := binary.Write(out, binary.LittleEndian, headerLength); err != nil {
		return err
	}

	if _, err := out.Write(jsonBytes); err != nil {
		return err
	}

	body, err := os.Open(bodyPath)
	if err != nil {
		return err
	}
	defer body.Close()

	if _, err := io.Copy(out, body); err != nil {
		return err
	}

	return nil
}
