package main

import (
	"encoding/binary"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"time"

	"orbital-ricochet-rodeo/backend/go-precompute/io"
	"orbital-ricochet-rodeo/backend/go-precompute/propagator"
)

func main() {
	tlePath := flag.String("tles", "", "Path to TLE file")
	outputFile := flag.String("output", "satellites.eph", "Output .eph binary file path")
	durationHours := flag.Int("duration", 24, "Propagation duration in hours")
	stepSeconds := flag.Int("step", 60, "Step size in seconds")
	concurrency := flag.Int("workers", runtime.NumCPU(), "Number of parallel workers")
	precisionArg := flag.String("precision", "float32", "Output precision: float32, float64, or both")
	startTimeArg := flag.String("start-time", "", "Optional RFC3339 UTC start epoch (defaults to current UTC minute)")
	allowPartial := flag.Bool("allow-partial", false, "Allow truncating decayed satellites after >=1 valid step instead of failing")
	flag.Parse()

	if *tlePath == "" {
		flag.Usage()
		os.Exit(1)
	}

	if err := validateCLIParams(*durationHours, *stepSeconds, *concurrency, *precisionArg); err != nil {
		log.Fatalf("Invalid CLI parameters: %v", err)
	}

	startTime := time.Now().UTC().Truncate(time.Minute)
	if *startTimeArg != "" {
		parsed, err := time.Parse(time.RFC3339, *startTimeArg)
		if err != nil {
			log.Fatalf("Invalid -start-time %q (expected RFC3339): %v", *startTimeArg, err)
		}
		startTime = parsed.UTC()
	}

	// 1. Read TLEs
	startRead := time.Now()
	tles, err := io.ReadTLEs(*tlePath)
	if err != nil {
		log.Fatalf("Failed to read TLEs: %v", err)
	}
	if len(tles) == 0 {
		log.Fatalf("No TLE records found in %s", *tlePath)
	}
	fmt.Printf("Read %d TLEs in %v\n", len(tles), time.Since(startRead))

	// Determine jobs
	var precisions []string
	if *precisionArg == "both" {
		precisions = []string{"float32", "float64"}
	} else {
		precisions = []string{*precisionArg}
	}

	for _, p := range precisions {
		// Output filename convention:
		// float32 -> output.eph
		// float64 -> output.ca.eph (when precision == "both")
		finalOutput := *outputFile
		if *precisionArg == "both" && p == "float64" {
			ext := filepath.Ext(finalOutput)
			if ext != "" {
				finalOutput = finalOutput[:len(finalOutput)-len(ext)] + ".ca" + ext
			} else {
				finalOutput += ".ca.eph"
			}
		}

		if err := runPrecomputeAtWithOptions(tles, io.Precision(p), finalOutput, startTime, *durationHours, *stepSeconds, *concurrency, *allowPartial); err != nil {
			log.Fatalf("Precompute failed for %s: %v", p, err)
		}
	}
}

func validateCLIParams(hours, stepSec, workers int, precisionArg string) error {
	if hours <= 0 {
		return fmt.Errorf("-duration must be > 0, got %d", hours)
	}
	if stepSec <= 0 {
		return fmt.Errorf("-step must be > 0, got %d", stepSec)
	}
	duration := time.Duration(hours) * time.Hour
	step := time.Duration(stepSec) * time.Second
	if totalSteps := int(duration / step); totalSteps < 1 {
		return fmt.Errorf("-duration (%v) must be >= -step (%v) so totalSteps >= 1", duration, step)
	}
	if workers < 1 {
		return fmt.Errorf("-workers must be >= 1, got %d", workers)
	}
	switch precisionArg {
	case "float32", "float64", "both":
		return nil
	default:
		return fmt.Errorf("-precision must be one of float32, float64, or both; got %q", precisionArg)
	}
}

func runPrecompute(tles []io.TLE, precision io.Precision, outPath string, hours, stepSec, workers int) error {
	startTime := time.Now().UTC().Truncate(time.Minute)
	return runPrecomputeAt(tles, precision, outPath, startTime, hours, stepSec, workers)
}

func runPrecomputeAt(tles []io.TLE, precision io.Precision, outPath string, startTime time.Time, hours, stepSec, workers int) error {
	return runPrecomputeAtWithOptions(tles, precision, outPath, startTime, hours, stepSec, workers, false)
}

func runPrecomputeAtWithOptions(tles []io.TLE, precision io.Precision, outPath string, startTime time.Time, hours, stepSec, workers int, allowPartial bool) error {
	if precision != io.PrecisionFloat32 && precision != io.PrecisionFloat64 {
		return fmt.Errorf("invalid precision %q (expected float32 or float64)", precision)
	}
	if err := validateCLIParams(hours, stepSec, workers, string(precision)); err != nil {
		return err
	}
	if len(tles) == 0 {
		return fmt.Errorf("no TLE records to precompute")
	}

	// Pre-check for duplicate canonical NoradID across input TLEs (e.g. A0000 vs 100000),
	// and sort deterministically by ascending NoradID so identical inputs produce identical .eph output.
	seenIDs := make(map[int]struct{}, len(tles))
	sortedTLEs := make([]io.TLE, len(tles))
	for idx, tle := range tles {
		id := tle.NoradID
		if id <= 0 {
			parsed, err := io.ParseCatalogIDForLine(tle.Line1, true)
			if err != nil {
				return fmt.Errorf("input TLE[%d] (%q) has invalid catalog ID: %w", idx, tle.Name, err)
			}
			id = parsed
		}
		if _, dup := seenIDs[id]; dup {
			return fmt.Errorf("duplicate canonical NORAD catalog ID %d in input TLEs", id)
		}
		seenIDs[id] = struct{}{}
		tle.NoradID = id
		sortedTLEs[idx] = tle
	}
	sort.Slice(sortedTLEs, func(i, j int) bool {
		return sortedTLEs[i].NoradID < sortedTLEs[j].NoradID
	})

	step := time.Duration(stepSec) * time.Second
	duration := time.Duration(hours) * time.Hour
	totalSteps := int(duration / step)

	config := propagator.WorkerConfig{
		StartTime:    startTime,
		Duration:     duration,
		Step:         step,
		Precision:    precision,
		AllowPartial: allowPartial,
	}

	bytesPerStep := 12 // 3 float32 fields * 4 bytes
	stride := 3
	fields := []string{"x", "y", "z"}
	if precision == io.PrecisionFloat64 {
		bytesPerStep = 48 // 6 float64 fields * 8 bytes
		stride = 6
		fields = []string{"x", "y", "z", "vx", "vy", "vz"}
	}

	fmt.Printf("[%s] Propagating %d satellites for %v (%d workers)...\n",
		precision, len(sortedTLEs), duration, workers)
	startProp := time.Now()

	satMap := make(map[string]io.SatMetadata, len(sortedTLEs))
	header := io.EphemerisHeader{
		Version:    1,
		Precision:  precision,
		StartTime:  startTime.Format(time.RFC3339),
		EndTime:    startTime.Add(time.Duration(totalSteps-1) * step).Format(time.RFC3339),
		StepSize:   stepSec,
		Stride:     stride,
		Fields:     fields,
		Satellites: satMap,
	}

	if !allowPartial {
		// Fast path: fixed offset = rank * totalSteps, shard-batched WriteAt directly into output file.
		for rank, tle := range sortedTLEs {
			satMap[fmt.Sprintf("%d", tle.NoradID)] = io.SatMetadata{
				Offset: rank * totalSteps,
				Count:  totalSteps,
			}
		}

		jsonBytes, err := io.MarshalAlignedHeader(header)
		if err != nil {
			return fmt.Errorf("failed to marshal aligned header: %w", err)
		}
		bodyOffset := int64(4 + len(jsonBytes))
		totalSize := bodyOffset + int64(len(sortedTLEs))*int64(totalSteps)*int64(bytesPerStep)

		outFile, err := os.Create(outPath)
		if err != nil {
			return fmt.Errorf("failed to create output file: %w", err)
		}
		cleanup := func() {
			outFile.Close()
			os.Remove(outPath)
		}

		var lenBuf [4]byte
		binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(jsonBytes)))
		if _, err := outFile.Write(lenBuf[:]); err != nil {
			cleanup()
			return fmt.Errorf("failed to write header length: %w", err)
		}
		if _, err := outFile.Write(jsonBytes); err != nil {
			cleanup()
			return fmt.Errorf("failed to write header JSON: %w", err)
		}
		if err := outFile.Truncate(totalSize); err != nil {
			cleanup()
			return fmt.Errorf("failed to pre-size output file: %w", err)
		}

		if err := propagator.RunWorkersWriteAt(sortedTLEs, config, workers, outFile, bodyOffset); err != nil {
			cleanup()
			return err
		}
		if err := outFile.Close(); err != nil {
			os.Remove(outPath)
			return fmt.Errorf("failed to close output file: %w", err)
		}

		elapsed := time.Since(startProp)
		rate := 0.0
		if elapsed.Seconds() > 0 {
			rate = float64(len(sortedTLEs)) / elapsed.Seconds()
		}
		fmt.Printf("[%s] Done & written %s in %v (%.2f sats/sec)\n", precision, outPath, elapsed, rate)
		return nil
	}

	// Partial-decay compacted path: run workers first to obtain exact valid step counts per rank.
	chunksByRank, stepsByRank, err := propagator.RunWorkersCompacted(sortedTLEs, config, workers)
	if err != nil {
		return err
	}

	currentOffset := 0
	for rank, tle := range sortedTLEs {
		points := stepsByRank[rank]
		if points < 1 {
			return fmt.Errorf("satellite %d produced zero valid ephemeris points", tle.NoradID)
		}
		if len(chunksByRank[rank]) != points*bytesPerStep {
			return fmt.Errorf("satellite %d returned misaligned byte count %d (expected %d)", tle.NoradID, len(chunksByRank[rank]), points*bytesPerStep)
		}
		satMap[fmt.Sprintf("%d", tle.NoradID)] = io.SatMetadata{
			Offset: currentOffset,
			Count:  points,
		}
		// Header offsets are strictly point-indexed (matching Count and EphemerisLoader: offset * stride).
		currentOffset += points
	}

	jsonBytes, err := io.MarshalAlignedHeader(header)
	if err != nil {
		return fmt.Errorf("failed to marshal compacted aligned header: %w", err)
	}
	bodyOffset := int64(4 + len(jsonBytes))
	totalSize := bodyOffset + int64(currentOffset)*int64(bytesPerStep)

	outFile, err := os.Create(outPath)
	if err != nil {
		return fmt.Errorf("failed to create output file: %w", err)
	}
	cleanup := func() {
		outFile.Close()
		os.Remove(outPath)
	}

	var lenBuf [4]byte
	binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(jsonBytes)))
	if _, err := outFile.Write(lenBuf[:]); err != nil {
		cleanup()
		return fmt.Errorf("failed to write header length: %w", err)
	}
	if _, err := outFile.Write(jsonBytes); err != nil {
		cleanup()
		return fmt.Errorf("failed to write header JSON: %w", err)
	}
	if err := outFile.Truncate(totalSize); err != nil {
		cleanup()
		return fmt.Errorf("failed to pre-size compacted output file: %w", err)
	}

	writeOff := bodyOffset
	for _, chunk := range chunksByRank {
		if _, err := outFile.WriteAt(chunk, writeOff); err != nil {
			cleanup()
			return fmt.Errorf("failed to write compacted chunk at offset %d: %w", writeOff, err)
		}
		writeOff += int64(len(chunk))
	}
	if err := outFile.Close(); err != nil {
		os.Remove(outPath)
		return fmt.Errorf("failed to close compacted output file: %w", err)
	}

	elapsed := time.Since(startProp)
	rate := 0.0
	if elapsed.Seconds() > 0 {
		rate = float64(len(sortedTLEs)) / elapsed.Seconds()
	}
	fmt.Printf("[%s] Done & written %s (compacted) in %v (%.2f sats/sec)\n", precision, outPath, elapsed, rate)
	return nil
}
