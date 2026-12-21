package propagator

import (
	"encoding/binary"
	"fmt"
	"math"
	"os"
	"sync"
	"time"

	"orbital-ricochet-rodeo/backend/go-precompute/io"
)

const DefaultShardSats = 128 // Within [64, 256] shard window

type WorkerConfig struct {
	StartTime    time.Time
	Duration     time.Duration
	Step         time.Duration
	Precision    io.Precision
	AllowPartial bool
}

type WorkerScratch struct {
	Rec    SatRec
	OutBuf []byte // DefaultShardSats * totalSteps * bytesPerStep (0 allocs/op in step loop)
}

type SatelliteResult struct {
	NoradID int
	Data    []byte // Pre-encoded binary data (LittleEndian)
	Steps   int
	Error   error
}

func validateWorkerTiming(config WorkerConfig) (totalSteps int, bytesPerStep int, err error) {
	if config.Step <= 0 || config.Duration <= 0 {
		return 0, 0, fmt.Errorf("invalid worker timing: duration=%v step=%v", config.Duration, config.Step)
	}
	totalSteps = int(config.Duration / config.Step)
	if totalSteps < 1 {
		return 0, 0, fmt.Errorf("invalid worker timing: duration %v < step %v (totalSteps=%d)", config.Duration, config.Step, totalSteps)
	}
	if config.Precision == io.PrecisionFloat64 {
		bytesPerStep = 6 * 8 // 48
	} else {
		bytesPerStep = 3 * 4 // 12
	}
	return totalSteps, bytesPerStep, nil
}

func isFiniteVec3(v [3]float64) bool {
	return !math.IsNaN(v[0]) && !math.IsInf(v[0], 0) &&
		!math.IsNaN(v[1]) && !math.IsInf(v[1], 0) &&
		!math.IsNaN(v[2]) && !math.IsInf(v[2], 0)
}

func timeToSplitJD(t time.Time) (jd, jdFrac float64) {
	utc := t.UTC()
	unixSec := utc.Unix()
	wholeDays := math.Floor(float64(unixSec) / 86400.0)
	jd = wholeDays + 2440587.5
	jdFrac = (float64(unixSec) - wholeDays*86400.0 + float64(utc.Nanosecond())*1e-9) / 86400.0
	return jd, jdFrac
}

// propagateInto encodes all valid steps for sat into dst (len(dst) >= totalSteps*bytesPerStep).
// Returns (stepsWritten, err). Zero heap allocations inside the step loop.
func propagateInto(
	sat *Satellite,
	scratch *WorkerScratch,
	dst []byte,
	startJD float64,
	startJDFrac float64,
	stepMin float64,
	totalSteps int,
	bytesPerStep int,
	isFloat64 bool,
	allowPartial bool,
) (int, error) {
	t0Min := ((startJD - sat.rec.JDSatEpoch) + (startJDFrac - sat.rec.JDSatEpochF)) * 1440.0

	for i := 0; i < totalSteps; i++ {
		scratch.Rec = sat.rec // Value copy on pre-allocated scratch (0 heap allocs/op)
		tsinceMin := t0Min + float64(i)*stepMin

		pos, vel, err := Sgp4(&scratch.Rec, tsinceMin)
		if err == nil && (!isFiniteVec3(pos) || !isFiniteVec3(vel)) {
			err = fmt.Errorf("non-finite state vector at step %d", i)
		}
		if err != nil {
			if !allowPartial || i == 0 {
				return 0, fmt.Errorf("sat %d step %d: %w", sat.NoradID, i, err)
			}
			return i, nil
		}

		offset := i * bytesPerStep
		if isFloat64 {
			binary.LittleEndian.PutUint64(dst[offset:], math.Float64bits(pos[0]))
			binary.LittleEndian.PutUint64(dst[offset+8:], math.Float64bits(pos[1]))
			binary.LittleEndian.PutUint64(dst[offset+16:], math.Float64bits(pos[2]))
			binary.LittleEndian.PutUint64(dst[offset+24:], math.Float64bits(vel[0]))
			binary.LittleEndian.PutUint64(dst[offset+32:], math.Float64bits(vel[1]))
			binary.LittleEndian.PutUint64(dst[offset+40:], math.Float64bits(vel[2]))
		} else {
			binary.LittleEndian.PutUint32(dst[offset:], math.Float32bits(float32(pos[0])))
			binary.LittleEndian.PutUint32(dst[offset+4:], math.Float32bits(float32(pos[1])))
			binary.LittleEndian.PutUint32(dst[offset+8:], math.Float32bits(float32(pos[2])))
		}
	}
	return totalSteps, nil
}

// RunWorkersWriteAt is the fast path for config.AllowPartial == false.
// Each worker propagates shards of up to DefaultShardSats satellites into its
// reusable WorkerScratch buffer and writes directly at bodyOffset + startRank*satBytes
// via os.File.WriteAt.
func RunWorkersWriteAt(
	sortedTLEs []io.TLE,
	config WorkerConfig,
	concurrency int,
	outFile *os.File,
	bodyOffset int64,
) error {
	if config.AllowPartial {
		return fmt.Errorf("RunWorkersWriteAt requires AllowPartial == false; use RunWorkersCompacted")
	}
	if outFile == nil {
		return fmt.Errorf("RunWorkersWriteAt requires a non-nil output file")
	}
	totalSteps, bytesPerStep, err := validateWorkerTiming(config)
	if err != nil {
		return err
	}
	if len(sortedTLEs) == 0 {
		return nil
	}
	if concurrency < 1 {
		concurrency = 1
	}

	type shard struct {
		startRank int
		endRank   int
	}
	numShards := (len(sortedTLEs) + DefaultShardSats - 1) / DefaultShardSats
	if concurrency > numShards {
		concurrency = numShards
	}

	shards := make(chan shard, numShards)
	for s := 0; s < len(sortedTLEs); s += DefaultShardSats {
		e := s + DefaultShardSats
		if e > len(sortedTLEs) {
			e = len(sortedTLEs)
		}
		shards <- shard{startRank: s, endRank: e}
	}
	close(shards)

	startJD, startJDFrac := timeToSplitJD(config.StartTime)
	stepMin := config.Step.Minutes()
	satBytes := totalSteps * bytesPerStep
	isFloat64 := config.Precision == io.PrecisionFloat64

	var (
		wg       sync.WaitGroup
		errOnce  sync.Once
		firstErr error
	)
	setErr := func(e error) {
		errOnce.Do(func() {
			firstErr = e
		})
	}

	wg.Add(concurrency)
	for w := 0; w < concurrency; w++ {
		go func() {
			defer wg.Done()
			scratch := WorkerScratch{
				OutBuf: make([]byte, DefaultShardSats*satBytes),
			}
			for sh := range shards {
				if firstErr != nil {
					return
				}
				count := sh.endRank - sh.startRank
				buf := scratch.OutBuf[:count*satBytes]
				for k := 0; k < count; k++ {
					tle := sortedTLEs[sh.startRank+k]
					sat, err := NewSatelliteWithID(tle.Line1, tle.Line2, tle.NoradID)
					if err != nil {
						setErr(err)
						return
					}
					dst := buf[k*satBytes : (k+1)*satBytes]
					steps, err := propagateInto(
						sat, &scratch, dst,
						startJD, startJDFrac, stepMin,
						totalSteps, bytesPerStep, isFloat64, false,
					)
					if err != nil {
						setErr(err)
						return
					}
					if steps != totalSteps {
						setErr(fmt.Errorf("sat %d wrote %d steps, expected %d", sat.NoradID, steps, totalSteps))
						return
					}
				}
				writeOff := bodyOffset + int64(sh.startRank)*int64(satBytes)
				if _, err := outFile.WriteAt(buf, writeOff); err != nil {
					setErr(fmt.Errorf("WriteAt failed at offset %d: %w", writeOff, err))
					return
				}
			}
		}()
	}

	wg.Wait()
	return firstErr
}

// RunWorkersCompacted is the partial-decay path for config.AllowPartial == true.
// Returns per-rank binary chunks and valid step counts (>= 1) so the caller can
// compute exact prefix-summed offsets before marshaling the aligned header.
func RunWorkersCompacted(
	sortedTLEs []io.TLE,
	config WorkerConfig,
	concurrency int,
) (chunksByRank [][]byte, stepsByRank []int, err error) {
	totalSteps, bytesPerStep, err := validateWorkerTiming(config)
	if err != nil {
		return nil, nil, err
	}
	if len(sortedTLEs) == 0 {
		return nil, nil, nil
	}
	if concurrency < 1 {
		concurrency = 1
	}
	if concurrency > len(sortedTLEs) {
		concurrency = len(sortedTLEs)
	}

	chunksByRank = make([][]byte, len(sortedTLEs))
	stepsByRank = make([]int, len(sortedTLEs))

	jobs := make(chan int, len(sortedTLEs))
	for rank := range sortedTLEs {
		jobs <- rank
	}
	close(jobs)

	startJD, startJDFrac := timeToSplitJD(config.StartTime)
	stepMin := config.Step.Minutes()
	satBytes := totalSteps * bytesPerStep
	isFloat64 := config.Precision == io.PrecisionFloat64

	var (
		wg       sync.WaitGroup
		errOnce  sync.Once
		firstErr error
	)
	setErr := func(e error) {
		errOnce.Do(func() {
			firstErr = e
		})
	}

	wg.Add(concurrency)
	for w := 0; w < concurrency; w++ {
		go func() {
			defer wg.Done()
			var scratch WorkerScratch
			for rank := range jobs {
				if firstErr != nil {
					return
				}
				tle := sortedTLEs[rank]
				sat, err := NewSatelliteWithID(tle.Line1, tle.Line2, tle.NoradID)
				if err != nil {
					setErr(err)
					return
				}
				data := make([]byte, satBytes)
				steps, err := propagateInto(
					sat, &scratch, data,
					startJD, startJDFrac, stepMin,
					totalSteps, bytesPerStep, isFloat64, config.AllowPartial,
				)
				if err != nil {
					setErr(err)
					return
				}
				if steps < 1 {
					setErr(fmt.Errorf("sat %d produced zero valid ephemeris points", sat.NoradID))
					return
				}
				chunksByRank[rank] = data[:steps*bytesPerStep]
				stepsByRank[rank] = steps
			}
		}()
	}

	wg.Wait()
	if firstErr != nil {
		return nil, nil, firstErr
	}
	return chunksByRank, stepsByRank, nil
}

// RunWorkers processes TLEs in parallel (conserved channel-based API).
func RunWorkers(tles []io.TLE, config WorkerConfig, concurrency int) <-chan SatelliteResult {
	if concurrency < 1 {
		concurrency = 1
	}

	// Buffer output to concurrency level to allow backpressure.
	// DO NOT buffer len(tles) or we accumulate all results in RAM before writing!
	out := make(chan SatelliteResult, concurrency*4)
	jobs := make(chan io.TLE, len(tles))

	for _, tle := range tles {
		jobs <- tle
	}
	close(jobs)

	var wg sync.WaitGroup
	wg.Add(concurrency)

	for i := 0; i < concurrency; i++ {
		go func() {
			defer wg.Done()
			for tle := range jobs {
				res := processSatellite(tle, config)
				out <- res
			}
		}()
	}

	go func() {
		wg.Wait()
		close(out)
	}()

	return out
}

func processSatellite(tleData io.TLE, config WorkerConfig) SatelliteResult {
	totalSteps, bytesPerStep, err := validateWorkerTiming(config)
	if err != nil {
		return SatelliteResult{NoradID: tleData.NoradID, Error: err}
	}

	sat, err := NewSatelliteWithID(tleData.Line1, tleData.Line2, tleData.NoradID)
	if err != nil {
		return SatelliteResult{NoradID: tleData.NoradID, Error: err}
	}

	data := make([]byte, totalSteps*bytesPerStep)
	var scratch WorkerScratch
	startJD, startJDFrac := timeToSplitJD(config.StartTime)
	stepMin := config.Step.Minutes()
	isFloat64 := config.Precision == io.PrecisionFloat64

	steps, err := propagateInto(
		sat, &scratch, data,
		startJD, startJDFrac, stepMin,
		totalSteps, bytesPerStep, isFloat64, config.AllowPartial,
	)
	if err != nil {
		return SatelliteResult{NoradID: sat.NoradID, Error: err}
	}
	return SatelliteResult{
		NoradID: sat.NoradID,
		Data:    data[:steps*bytesPerStep],
		Steps:   steps,
		Error:   nil,
	}
}
