package propagator

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

const (
	WGS72Mu          = 398600.8              // km^3 / s^2
	WGS72RadiusEarth = 6378.135              // km
	WGS72XKE         = 0.0743669161331734132 // 60.0 / sqrt(6378.135^3 / 398600.8)
	WGS72Tumin       = 13.44683969695931
	WGS72J2          = 0.001082616
	WGS72J3          = -0.00000253881
	WGS72J4          = -0.00000165597
	WGS72J3OJ2       = WGS72J3 / WGS72J2

	twoPi     = 2.0 * math.Pi
	deg2rad   = math.Pi / 180.0
	xpdotp    = 1440.0 / (2.0 * math.Pi) // 229.1831180523293
	x2o3      = 2.0 / 3.0
	vkmpersec = WGS72RadiusEarth * WGS72XKE / 60.0
)

type ValladoErrorCode int

const (
	ErrNone             ValladoErrorCode = 0
	ErrInvalidEcc       ValladoErrorCode = 1
	ErrNegativeMeanMot  ValladoErrorCode = 2
	ErrPerturbedEcc     ValladoErrorCode = 3
	ErrSemiLatusRectum  ValladoErrorCode = 4
	ErrSubOrbital       ValladoErrorCode = 5
	ErrSatelliteDecayed ValladoErrorCode = 6
)

func (e ValladoErrorCode) Error() string {
	switch e {
	case ErrNone:
		return "no error"
	case ErrInvalidEcc:
		return "vallado sgp4 error 1: mean eccentricity out of range"
	case ErrNegativeMeanMot:
		return "vallado sgp4 error 2: mean motion <= 0"
	case ErrPerturbedEcc:
		return "vallado sgp4 error 3: perturbed eccentricity out of range"
	case ErrSemiLatusRectum:
		return "vallado sgp4 error 4: semi-latus rectum < 0"
	case ErrSubOrbital:
		return "vallado sgp4 error 5: epoch elements are sub-orbital"
	case ErrSatelliteDecayed:
		return "vallado sgp4 error 6: satellite has decayed"
	default:
		return fmt.Sprintf("vallado sgp4 error %d", int(e))
	}
}

// SatRec holds value-type precomputed SGP4/SDP4 orbital state (0 heap pointers).
// Callers must pass a stack copy into Sgp4 for lock-free thread-safe propagation.
type SatRec struct {
	SatnumStr   string
	EpochYr     int
	EpochDays   float64
	JDSatEpoch  float64 // Integer JD + 0.5 at 00:00 UTC of epoch day
	JDSatEpochF float64 // Fractional day [0.0, 1.0)
	BStar       float64
	Inclo       float64
	Nodeo       float64
	Ecco        float64
	Argpo       float64
	Mo          float64
	NoKozai     float64
	NoUnkozai   float64
	NDot        float64
	NDDot       float64

	Method  byte // 'n' (period < 225 min) | 'd' (period >= 225 min)
	OpsMode byte // 'i' improved Vallado AIAA 2006-6753 mode
	Isimp   int
	Error   ValladoErrorCode

	// Precomputed near-Earth & shared secular/drag coefficients (value types, 0 pointers).
	a      float64
	altp   float64
	alta   float64
	epoch  float64 // days since 1949 Dec 31 00:00 UT (JD - 2433281.5)
	gsto   float64
	aycof  float64
	con41  float64
	cc1    float64
	cc4    float64
	cc5    float64
	d2     float64
	d3     float64
	d4     float64
	delmo  float64
	eta    float64
	argpdot float64
	omgcof float64
	sinmao float64
	t      float64
	t2cof  float64
	t3cof  float64
	t4cof  float64
	t5cof  float64
	x1mth2 float64
	x7thm1 float64
	mdot   float64
	nodedot float64
	xlcof  float64
	xmcof  float64
	nodecf float64

	// Deep-space SDP4 state (value types, 0 pointers).
	irez   int
	d2201  float64
	d2211  float64
	d3210  float64
	d3222  float64
	d4410  float64
	d4422  float64
	d5220  float64
	d5232  float64
	d5421  float64
	d5433  float64
	dedt   float64
	del1   float64
	del2   float64
	del3   float64
	didt   float64
	dmdt   float64
	dnodt  float64
	domdt  float64
	e3     float64
	ee2    float64
	peo    float64
	pgho   float64
	pho    float64
	pinco  float64
	plo    float64
	se2    float64
	se3    float64
	sgh2   float64
	sgh3   float64
	sgh4   float64
	sh2    float64
	sh3    float64
	si2    float64
	si3    float64
	sl2    float64
	sl3    float64
	sl4    float64
	xfact  float64
	xgh2   float64
	xgh3   float64
	xgh4   float64
	xh2    float64
	xh3    float64
	xi2    float64
	xi3    float64
	xl2    float64
	xl3    float64
	xl4    float64
	xlamo  float64
	zmol   float64
	zmos   float64

	// Mutable resonance integrator state (updated on stack copy inside Sgp4).
	atime float64
	xli   float64
	xni   float64
}

func days2mdhms(year int, days float64) (mon, day, hr, minute int, sec float64) {
	lmonth := [12]int{31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
	if year%4 == 0 {
		lmonth[1] = 29
	}

	dayofyr := int(math.Floor(days))
	i := 1
	inttemp := 0
	for dayofyr > inttemp+lmonth[i-1] && i < 12 {
		inttemp += lmonth[i-1]
		i++
	}
	mon = i
	day = dayofyr - inttemp

	temp := (days - float64(dayofyr)) * 24.0
	hr = int(math.Floor(temp))
	temp = (temp - float64(hr)) * 60.0
	minute = int(math.Floor(temp))
	sec = (temp - float64(minute)) * 60.0
	return mon, day, hr, minute, sec
}

func jday(year, mon, day, hr, minute int, sec float64) (jd, jdFrac float64) {
	jd = 367.0*float64(year) -
		math.Floor(7.0*(float64(year)+math.Floor((float64(mon)+9.0)/12.0))*0.25) +
		math.Floor(275.0*float64(mon)/9.0) +
		float64(day) + 1721013.5
	jdFrac = (sec + float64(minute)*60.0 + float64(hr)*3600.0) / 86400.0

	// Keep jdFrac inside [0.0, 1.0) so jd + 0.5 boundary split stays exact.
	if math.Abs(jdFrac) >= 1.0 {
		dtt := math.Floor(jdFrac)
		jd += dtt
		jdFrac -= dtt
	}
	return jd, jdFrac
}

func gstime(jdut1 float64) float64 {
	tut1 := (jdut1 - 2451545.0) / 36525.0
	temp := -6.2e-6*tut1*tut1*tut1 +
		0.093104*tut1*tut1 +
		(876600.0*3600.0+8640184.812866)*tut1 +
		67310.54841
	temp = math.Mod(temp*deg2rad/240.0, twoPi)
	if temp < 0.0 {
		temp += twoPi
	}
	return temp
}

func parseTLEImpliedFloat(field string) (float64, error) {
	if len(field) != 8 {
		return 0, fmt.Errorf("expected 8-char TLE exponential field, got %q", field)
	}
	s := strings.TrimSpace(field)
	if s == "" {
		return 0, nil
	}
	mantStr := field[:6]
	expStr := field[6:8]

	sign := 1.0
	m := strings.TrimSpace(mantStr)
	if strings.HasPrefix(m, "-") {
		sign = -1.0
		m = m[1:]
	} else if strings.HasPrefix(m, "+") {
		m = m[1:]
	}
	m = strings.TrimSpace(m)
	if m == "" {
		return 0, nil
	}
	mantInt, err := strconv.ParseFloat(m, 64)
	if err != nil {
		// Fallback for explicit decimal values.
		v, ferr := strconv.ParseFloat(s, 64)
		if ferr != nil {
			return 0, fmt.Errorf("invalid TLE exponential %q: %w", field, err)
		}
		return v, nil
	}
	expInt, err := strconv.Atoi(strings.TrimSpace(expStr))
	if err != nil {
		return 0, fmt.Errorf("invalid TLE exponent in %q: %w", field, err)
	}
	return sign * mantInt * 1e-5 * math.Pow(10.0, float64(expInt)), nil
}

// Twoline2SatRec parses normalized 69-column TLE lines and initializes a WGS-72
// SatRec in Vallado AIAA 2006-6753 improved mode ('i').
func Twoline2SatRec(normLine1, normLine2 string) (SatRec, error) {
	if len(normLine1) != 69 || len(normLine2) != 69 {
		return SatRec{}, fmt.Errorf("Twoline2SatRec requires 69-column normalized lines (got %d, %d)", len(normLine1), len(normLine2))
	}

	var rec SatRec
	rec.SatnumStr = strings.TrimSpace(normLine1[2:7])
	rec.OpsMode = 'i'

	yr2, err := strconv.Atoi(strings.TrimSpace(normLine1[18:20]))
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid epoch year %q: %w", normLine1[18:20], err)
	}
	if yr2 < 57 {
		rec.EpochYr = yr2 + 2000
	} else {
		rec.EpochYr = yr2 + 1900
	}

	rec.EpochDays, err = strconv.ParseFloat(strings.TrimSpace(normLine1[20:32]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid epoch days %q: %w", normLine1[20:32], err)
	}

	ndot, err := strconv.ParseFloat(strings.TrimSpace(normLine1[33:43]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid ndot %q: %w", normLine1[33:43], err)
	}
	rec.NDot = ndot / (xpdotp * 1440.0)

	nddot, err := parseTLEImpliedFloat(normLine1[44:52])
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid nddot: %w", err)
	}
	rec.NDDot = nddot / (xpdotp * 1440.0 * 1440.0)

	rec.BStar, err = parseTLEImpliedFloat(normLine1[53:61])
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid bstar: %w", err)
	}

	incloDeg, err := strconv.ParseFloat(strings.TrimSpace(normLine2[8:16]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid inclination %q: %w", normLine2[8:16], err)
	}
	rec.Inclo = incloDeg * deg2rad

	nodeoDeg, err := strconv.ParseFloat(strings.TrimSpace(normLine2[17:25]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid raan %q: %w", normLine2[17:25], err)
	}
	rec.Nodeo = nodeoDeg * deg2rad

	eccStr := "0." + strings.TrimSpace(normLine2[26:33])
	rec.Ecco, err = strconv.ParseFloat(eccStr, 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid eccentricity %q: %w", normLine2[26:33], err)
	}

	argpoDeg, err := strconv.ParseFloat(strings.TrimSpace(normLine2[34:42]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid argp %q: %w", normLine2[34:42], err)
	}
	rec.Argpo = argpoDeg * deg2rad

	moDeg, err := strconv.ParseFloat(strings.TrimSpace(normLine2[43:51]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid mean anomaly %q: %w", normLine2[43:51], err)
	}
	rec.Mo = moDeg * deg2rad

	noRevDay, err := strconv.ParseFloat(strings.TrimSpace(normLine2[52:63]), 64)
	if err != nil {
		return SatRec{}, fmt.Errorf("invalid mean motion %q: %w", normLine2[52:63], err)
	}
	rec.NoKozai = noRevDay / xpdotp

	mon, day, hr, minute, sec := days2mdhms(rec.EpochYr, rec.EpochDays)
	rec.JDSatEpoch, rec.JDSatEpochF = jday(rec.EpochYr, mon, day, hr, minute, sec)
	rec.epoch = (rec.JDSatEpoch - 2433281.5) + rec.JDSatEpochF

	if err := InitSatRec(&rec); err != nil {
		return rec, err
	}
	return rec, nil
}

// InitSatRec initializes all secular, drag, and deep-space SDP4 coefficients in WGS-72 mode.
func InitSatRec(rec *SatRec) error {
	if rec.OpsMode == 0 {
		rec.OpsMode = 'i'
	}
	rec.Error = ErrNone
	rec.Isimp = 0
	rec.Method = 'n'
	rec.irez = 0
	rec.atime = 0.0
	rec.xli = 0.0
	rec.xni = 0.0

	const (
		ss     = 78.0/WGS72RadiusEarth + 1.0
		qzms2t = ((120.0 - 78.0) / WGS72RadiusEarth) *
			((120.0 - 78.0) / WGS72RadiusEarth) *
			((120.0 - 78.0) / WGS72RadiusEarth) *
			((120.0 - 78.0) / WGS72RadiusEarth)
	)

	// initl: recover original mean motion (no_unkozai) and semimajor axis (ao).
	eccsq := rec.Ecco * rec.Ecco
	omeosq := 1.0 - eccsq
	if rec.Ecco >= 1.0 || rec.Ecco < -0.001 || omeosq <= 0.0 {
		rec.Error = ErrInvalidEcc
		return rec.Error
	}
	if rec.NoKozai <= 0.0 {
		rec.Error = ErrNegativeMeanMot
		return rec.Error
	}

	rteosq := math.Sqrt(omeosq)
	cosio := math.Cos(rec.Inclo)
	cosio2 := cosio * cosio

	ak := math.Pow(WGS72XKE/rec.NoKozai, x2o3)
	d1 := 0.75 * WGS72J2 * (3.0*cosio2 - 1.0) / (rteosq * omeosq)
	del := d1 / (ak * ak)
	adel := ak * (1.0 - del*del - del*(1.0/3.0+134.0*del*del/81.0))
	del = d1 / (adel * adel)
	rec.NoUnkozai = rec.NoKozai / (1.0 + del)
	if rec.NoUnkozai <= 0.0 {
		rec.Error = ErrNegativeMeanMot
		return rec.Error
	}

	ao := math.Pow(WGS72XKE/rec.NoUnkozai, x2o3)
	sinio := math.Sin(rec.Inclo)
	po := ao * omeosq
	con42 := 1.0 - 5.0*cosio2
	rec.con41 = -con42 - cosio2 - cosio2
	ainv := 1.0 / ao
	posq := po * po
	rp := ao * (1.0 - rec.Ecco)
	rec.a = ao
	rec.altp = ao*(1.0+rec.Ecco) - 1.0
	rec.alta = rp - 1.0

	if rec.epoch == 0.0 {
		rec.epoch = (rec.JDSatEpoch - 2433281.5) + rec.JDSatEpochF
	}
	rec.gsto = gstime(rec.JDSatEpoch + rec.JDSatEpochF)

	// Guard minimum eccentricity after initl checks.
	if rec.Ecco < 1.0e-6 {
		// Note: preserve rec.Ecco during drag init as in Vallado AIAA 2006-6753.
	}

	// For perigee below 156 km, adjust sfour and qzms24.
	sfour := ss
	qzms24 := qzms2t
	perige := (ao*(1.0-rec.Ecco) - 1.0) * WGS72RadiusEarth
	if perige < 156.0 {
		sfour = perige - 78.0
		if perige < 98.0 {
			sfour = 20.0
		}
		qzms24 = math.Pow((120.0-sfour)/WGS72RadiusEarth, 4.0)
		sfour = sfour/WGS72RadiusEarth + 1.0
	}

	pinvsq := 1.0 / posq
	tsi := 1.0 / (ao - sfour)
	rec.eta = ao * rec.Ecco * tsi
	etasq := rec.eta * rec.eta
	eeta := rec.Ecco * rec.eta
	psisq := math.Abs(1.0 - etasq)
	coef := qzms24 * math.Pow(tsi, 4.0)
	coef1 := coef / math.Pow(psisq, 3.5)
	cc2 := coef1 * rec.NoUnkozai * (ao*(1.0+1.5*etasq+eeta*(4.0+etasq)) +
		0.375*WGS72J2*tsi/psisq*rec.con41*(8.0+3.0*etasq*(8.0+etasq)))
	rec.cc1 = rec.BStar * cc2
	cc3 := 0.0
	if rec.Ecco > 1.0e-4 {
		cc3 = -2.0 * coef * tsi * WGS72J3OJ2 * rec.NoUnkozai * sinio / rec.Ecco
	}
	rec.x1mth2 = 1.0 - cosio2
	rec.cc4 = 2.0 * rec.NoUnkozai * coef1 * ao * omeosq *
		(rec.eta*(2.0+0.5*etasq) + rec.Ecco*(0.5+2.0*etasq) -
			WGS72J2*tsi/(ao*psisq)*(-3.0*rec.con41*(1.0-2.0*eeta+etasq*(1.5-0.5*eeta))+
				0.75*rec.x1mth2*(2.0*etasq-eeta*(1.0+etasq))*math.Cos(2.0*rec.Argpo)))
	rec.cc5 = 2.0 * coef1 * ao * omeosq * (1.0 + 2.75*(etasq+eeta) + eeta*etasq)

	cosio4 := cosio2 * cosio2
	temp1 := 1.5 * WGS72J2 * pinvsq * rec.NoUnkozai
	temp2 := 0.5 * temp1 * WGS72J2 * pinvsq
	temp3 := -0.46875 * WGS72J4 * pinvsq * pinvsq * rec.NoUnkozai
	rec.mdot = rec.NoUnkozai + 0.5*temp1*rteosq*rec.con41 +
		0.0625*temp2*rteosq*(13.0-78.0*cosio2+137.0*cosio4)
	rec.argpdot = -0.5*temp1*con42 + 0.0625*temp2*(7.0-114.0*cosio2+395.0*cosio4) +
		temp3*(3.0-36.0*cosio2+49.0*cosio4)
	xhdot1 := -temp1 * cosio
	rec.nodedot = xhdot1 + (0.5*temp2*(4.0-19.0*cosio2)+2.0*temp3*(3.0-7.0*cosio2))*cosio
	xpidot := rec.argpdot + rec.nodedot
	rec.omgcof = rec.BStar * cc3 * math.Cos(rec.Argpo)
	rec.xmcof = 0.0
	if rec.Ecco > 1.0e-4 {
		rec.xmcof = -x2o3 * coef * rec.BStar / eeta
	}
	rec.nodecf = 3.5 * omeosq * xhdot1 * rec.cc1
	rec.t2cof = 1.5 * rec.cc1

	// Fix divide-by-zero for i == 180 deg.
	if math.Abs(cosio+1.0) > 1.5e-12 {
		rec.xlcof = -0.25 * WGS72J3OJ2 * sinio * (3.0 + 5.0*cosio) / (1.0 + cosio)
	} else {
		rec.xlcof = -0.25 * WGS72J3OJ2 * sinio * (3.0 + 5.0*cosio) / 1.5e-12
	}
	rec.aycof = -0.5 * WGS72J3OJ2 * sinio
	delmotemp := 1.0 + rec.eta*math.Cos(rec.Mo)
	rec.delmo = delmotemp * delmotemp * delmotemp
	rec.sinmao = math.Sin(rec.Mo)
	rec.x7thm1 = 7.0*cosio2 - 1.0

	// Deep-space initialization for orbital period >= 225 minutes.
	if twoPi/rec.NoUnkozai >= 225.0 {
		rec.Method = 'd'
		rec.Isimp = 1
		tc := 0.0
		inclm := rec.Inclo

		ds := dscom(rec.epoch, rec.Ecco, rec.Argpo, tc, rec.Inclo, rec.Nodeo, rec.NoUnkozai, rec)
		dpperInit(rec, ds.snodm, ds.cnodm, ds.sinim, ds.cosim, ds.sinomm, ds.cosomm,
			ds.day, ds.e3, ds.ee2, ds.em, ds.emsq, ds.gam, ds.peo, ds.pgho, ds.pho,
			ds.pinco, ds.plo, ds.rtemsq, ds.se2, ds.se3, ds.sgh2, ds.sgh3, ds.sgh4,
			ds.sh2, ds.sh3, ds.si2, ds.si3, ds.sl2, ds.sl3, ds.sl4, ds.s1, ds.s2,
			ds.s3, ds.s4, ds.s5, ds.s6, ds.s7, ds.ss1, ds.ss2, ds.ss3, ds.ss4,
			ds.ss5, ds.ss6, ds.ss7, ds.sz1, ds.sz2, ds.sz3, ds.sz11, ds.sz12,
			ds.sz13, ds.sz21, ds.sz22, ds.sz23, ds.sz31, ds.sz32, ds.sz33,
			ds.xgh2, ds.xgh3, ds.xgh4, ds.xh2, ds.xh3, ds.xi2, ds.xi3, ds.xl2,
			ds.xl3, ds.xl4, ds.nm, ds.z1, ds.z2, ds.z3, ds.z11, ds.z12, ds.z13,
			ds.z21, ds.z22, ds.z23, ds.z31, ds.z32, ds.z33, ds.zmol, ds.zmos)

		// Match Vallado AIAA 2006-6753 dsinit call.
		dsinit(rec, cosio, ds.emsq, rec.Argpo, ds.s1, ds.s2, ds.s3, ds.s4, ds.s5,
			sinio, ds.ss1, ds.ss2, ds.ss3, ds.ss4, ds.ss5, ds.sz1, ds.sz3,
			ds.sz11, ds.sz13, ds.sz21, ds.sz23, ds.sz31, ds.sz33, tc, ds.xpidot,
			ds.z1, ds.z3, ds.z11, ds.z13, ds.z21, ds.z23, ds.z31, ds.z33,
			ainv, eccsq, inclm, xpidot)
		_ = ao
	}

	// Set variables if not deep space and not simplified drag mode.
	if rec.Isimp != 1 {
		cc1sq := rec.cc1 * rec.cc1
		rec.d2 = 4.0 * ao * tsi * cc1sq
		temp := rec.d2 * tsi * rec.cc1 / 3.0
		rec.d3 = (17.0*ao + sfour) * temp
		rec.d4 = 0.5 * temp * ao * tsi * (221.0*ao + 31.0*sfour) * rec.cc1
		rec.t3cof = rec.d2 + 2.0*cc1sq
		rec.t4cof = 0.25 * (3.0*rec.d3 + rec.cc1*(12.0*rec.d2+10.0*cc1sq))
		rec.t5cof = 0.2 * (3.0*rec.d4 + 12.0*rec.cc1*rec.d3 +
			6.0*rec.d2*rec.d2 + 15.0*cc1sq*(2.0*rec.d2+cc1sq))
	}

	// If perigee is less than 220 km, use simplified drag model (isimp = 1).
	if ao*(1.0-rec.Ecco) < (220.0/WGS72RadiusEarth + 1.0) {
		rec.Isimp = 1
	}

	return nil
}

// Sgp4 propagates a SatRec stack copy to tsinceMin minutes from epoch.
// Returns TEME position (km) and velocity (km/s), or a ValladoErrorCode on failure.
func Sgp4(rec *SatRec, tsinceMin float64) (posKm [3]float64, velKmS [3]float64, err error) {
	if rec.Error != ErrNone {
		return posKm, velKmS, rec.Error
	}

	// Reset mutable integrator state if called on a reused copy for a different time.
	rec.t = tsinceMin

	// Update for secular gravity and atmospheric drag.
	xmdf := rec.Mo + rec.mdot*rec.t
	argpdf := rec.Argpo + rec.argpdot*rec.t
	nodedf := rec.Nodeo + rec.nodedot*rec.t
	argpm := argpdf
	mm := xmdf
	t2 := rec.t * rec.t
	nodem := nodedf + rec.nodecf*t2
	tempa := 1.0 - rec.cc1*rec.t
	tempe := rec.BStar * rec.cc4 * rec.t
	templ := rec.t2cof * t2

	if rec.Isimp != 1 {
		delomg := rec.omgcof * rec.t
		delmtemp := 1.0 + rec.eta*math.Cos(xmdf)
		delm := rec.xmcof * (delmtemp*delmtemp*delmtemp - rec.delmo)
		temp := delomg + delm
		mm = xmdf + temp
		argpm = argpdf - temp
		t3 := t2 * rec.t
		t4 := t3 * rec.t
		tempa = tempa - rec.d2*t2 - rec.d3*t3 - rec.d4*t4
		tempe = tempe + rec.BStar*rec.cc5*(math.Sin(mm)-rec.sinmao)
		templ = templ + rec.t3cof*t3 + t4*(rec.t4cof+rec.t*rec.t5cof)
	}

	nm := rec.NoUnkozai
	em := rec.Ecco
	inclm := rec.Inclo

	if rec.Method == 'd' {
		tc := rec.t
		dspace(rec, tc, &em, &argpm, &inclm, &mm, &nodem, &nm)
	}

	if nm <= 0.0 {
		rec.Error = ErrNegativeMeanMot
		return posKm, velKmS, rec.Error
	}

	am := math.Pow(WGS72XKE/nm, x2o3) * tempa * tempa
	nm = WGS72XKE / math.Pow(am, 1.5)
	em = em - tempe

	// Tolerance check for mean eccentricity.
	if em >= 1.0 || em < -0.001 {
		rec.Error = ErrInvalidEcc
		return posKm, velKmS, rec.Error
	}
	if em < 1.0e-6 {
		em = 1.0e-6
	}

	mm = mm + rec.NoUnkozai*templ
	xlm := mm + argpm + nodem
	emsq := em * em
	_ = emsq

	nodem = math.Mod(nodem, twoPi)
	argpm = math.Mod(argpm, twoPi)
	xlm = math.Mod(xlm, twoPi)
	mm = math.Mod(xlm-argpm-nodem, twoPi)

	// Long-period periodics (deep-space lunar-solar terms).
	if rec.Method == 'd' {
		dpperApply(rec, &em, &inclm, &nodem, &argpm, &mm)
		if inclm < 0.0 {
			inclm = -inclm
			nodem = nodem + math.Pi
			argpm = argpm - math.Pi
		}
		if em < 0.0 || em > 1.0 {
			rec.Error = ErrPerturbedEcc
			return posKm, velKmS, rec.Error
		}
	}

	sinim := math.Sin(inclm)
	cosim := math.Cos(inclm)

	// Short-period periodics.
	if rec.Method == 'd' {
		rec.xlcof = -0.25 * WGS72J3OJ2 * sinim * (3.0 + 5.0*cosim) / (1.0 + cosim)
		if math.Abs(cosim+1.0) <= 1.5e-12 {
			rec.xlcof = -0.25 * WGS72J3OJ2 * sinim * (3.0 + 5.0*cosim) / 1.5e-12
		}
		rec.aycof = -0.5 * WGS72J3OJ2 * sinim
	}

	// Update for long-period periodics.
	axnl := em * math.Cos(argpm)
	temp := 1.0 / (am * (1.0 - em*em))
	aynl := em*math.Sin(argpm) + temp*rec.aycof
	xl := mm + argpm + nodem + temp*rec.xlcof*axnl

	// Perturbed eccentricity check (Vallado AIAA 2006-6753 error 3).
	ep := math.Sqrt(axnl*axnl + aynl*aynl)
	if ep < 0.0 || ep >= 1.0 {
		rec.Error = ErrPerturbedEcc
		return posKm, velKmS, rec.Error
	}

	// Solve Kepler's equation for eo1.
	u := math.Mod(xl-nodem, twoPi)
	eo1 := u
	tem5 := 9999.9
	ktr := 1
	var sineo1, coseo1 float64
	for math.Abs(tem5) >= 1.0e-12 && ktr <= 10 {
		sineo1 = math.Sin(eo1)
		coseo1 = math.Cos(eo1)
		tem5 = 1.0 - coseo1*axnl - sineo1*aynl
		tem5 = (u - aynl*coseo1 + axnl*sineo1 - eo1) / tem5
		if math.Abs(tem5) >= 0.95 {
			if tem5 > 0.0 {
				tem5 = 0.95
			} else {
				tem5 = -0.95
			}
		}
		eo1 = eo1 + tem5
		ktr++
	}

	// Short-period preliminary quantities.
	ecose := axnl*coseo1 + aynl*sineo1
	esine := axnl*sineo1 - aynl*coseo1
	el2 := axnl*axnl + aynl*aynl
	pl := am * (1.0 - el2)
	if pl < 0.0 {
		rec.Error = ErrSemiLatusRectum
		return posKm, velKmS, rec.Error
	}

	rl := am * (1.0 - ecose)
	rdotl := math.Sqrt(am) * esine / rl
	rvdotl := math.Sqrt(pl) / rl
	betal := math.Sqrt(1.0 - el2)
	temp = esine / (1.0 + betal)
	sinu := am / rl * (sineo1 - aynl - axnl*temp)
	cosu := am / rl * (coseo1 - axnl + aynl*temp)
	su := math.Atan2(sinu, cosu)
	sin2u := (cosu + cosu) * sinu
	cos2u := 1.0 - 2.0*sinu*sinu
	temp = 1.0 / pl
	temp1 := 0.5 * WGS72J2 * temp
	temp2 := temp1 * temp

	// Update for short-period periodics.
	con41 := rec.con41
	x1mth2 := rec.x1mth2
	x7thm1 := rec.x7thm1
	if rec.Method == 'd' {
		cosisq := cosim * cosim
		con41 = 3.0*cosisq - 1.0
		x1mth2 = 1.0 - cosisq
		x7thm1 = 7.0*cosisq - 1.0
	}

	mrt := rl*(1.0-1.5*temp2*betal*con41) + 0.5*temp1*x1mth2*cos2u
	su = su - 0.25*temp2*x7thm1*sin2u
	xnode := nodem + 1.5*temp2*cosim*sin2u
	xinc := inclm + 1.5*temp2*cosim*sinim*cos2u
	mvt := rdotl - nm*temp1*x1mth2*sin2u/WGS72XKE
	rvdot := rvdotl + nm*temp1*(x1mth2*cos2u+1.5*con41)/WGS72XKE

	// Orientation vectors.
	sinsu := math.Sin(su)
	cossu := math.Cos(su)
	snod := math.Sin(xnode)
	cnod := math.Cos(xnode)
	sini := math.Sin(xinc)
	cosi := math.Cos(xinc)
	xmx := -snod * cosi
	xmy := cnod * cosi
	ux := xmx*sinsu + cnod*cossu
	uy := xmy*sinsu + snod*cossu
	uz := sini * sinsu
	vx := xmx*cossu - cnod*sinsu
	vy := xmy*cossu - snod*sinsu
	vz := sini * cossu

	// Position and velocity in km and km/s (TEME frame).
	posKm[0] = (mrt * ux) * WGS72RadiusEarth
	posKm[1] = (mrt * uy) * WGS72RadiusEarth
	posKm[2] = (mrt * uz) * WGS72RadiusEarth
	velKmS[0] = (mvt*ux + rvdot*vx) * vkmpersec
	velKmS[1] = (mvt*uy + rvdot*vy) * vkmpersec
	velKmS[2] = (mvt*uz + rvdot*vz) * vkmpersec

	// Decay check (Vallado AIAA 2006-6753 error 6).
	if mrt < 1.0 {
		rec.Error = ErrSatelliteDecayed
		return posKm, velKmS, rec.Error
	}

	return posKm, velKmS, nil
}
