package propagator

import "math"

// dscomOutputs holds intermediate outputs returned by dscom for dsinit and dpperInit.
type dscomOutputs struct {
	snodm, cnodm, sinim, cosim, sinomm, cosomm float64
	day                                        float64
	e3, ee2, em, emsq, gam                     float64
	peo, pgho, pho, pinco, plo                 float64
	rtemsq                                     float64
	se2, se3, sgh2, sgh3, sgh4                 float64
	sh2, sh3, si2, si3, sl2, sl3, sl4          float64
	s1, s2, s3, s4, s5, s6, s7                 float64
	ss1, ss2, ss3, ss4, ss5, ss6, ss7          float64
	sz1, sz2, sz3, sz11, sz12, sz13            float64
	sz21, sz22, sz23, sz31, sz32, sz33         float64
	xgh2, xgh3, xgh4, xh2, xh3, xi2, xi3       float64
	xl2, xl3, xl4, nm                          float64
	z1, z2, z3, z11, z12, z13                  float64
	z21, z22, z23, z31, z32, z33               float64
	zmol, zmos                                 float64
	xpidot                                     float64
}

// dscom provides deep-space common items used by both the secular and periodic
// lunar-solar perturbation routines (Vallado AIAA 2006-6753).
func dscom(epoch, ep, argpp, tc, inclp, nodep, np float64, rec *SatRec) dscomOutputs {
	const (
		zes    = 0.01675
		zel    = 0.05490
		c1ss   = 2.9864797e-6
		c1l    = 4.7968065e-7
		zsinis = 0.39785416
		zcosis = 0.91744867
		zcosgs = 0.1945905
		zsings = -0.98088458
	)

	var o dscomOutputs
	o.nm = np
	o.em = ep
	o.snodm = math.Sin(nodep)
	o.cnodm = math.Cos(nodep)
	o.sinomm = math.Sin(argpp)
	o.cosomm = math.Cos(argpp)
	o.sinim = math.Sin(inclp)
	o.cosim = math.Cos(inclp)
	o.emsq = o.em * o.em
	betasq := 1.0 - o.emsq
	o.rtemsq = math.Sqrt(betasq)

	// Initialize lunar-solar epoch terms.
	o.peo = 0.0
	o.pinco = 0.0
	o.plo = 0.0
	o.pgho = 0.0
	o.pho = 0.0
	o.day = epoch + 18261.5 + tc/1440.0
	xnodce := math.Mod(4.5236020-9.2422029e-4*o.day, twoPi)
	stem := math.Sin(xnodce)
	ctem := math.Cos(xnodce)
	zcosil := 0.91375164 - 0.03568096*ctem
	zsinil := math.Sqrt(1.0 - zcosil*zcosil)
	zsinhl := 0.089683511 * stem / zsinil
	zcoshl := math.Sqrt(1.0 - zsinhl*zsinhl)
	o.gam = 5.8351514 + 0.0019443680*o.day
	zx := 0.39785416 * stem / zsinil
	zy := zcoshl*ctem + 0.91744867*zsinhl*stem
	zx = math.Atan2(zx, zy)
	zx = o.gam + zx - xnodce
	zcosgl := math.Cos(zx)
	zsingl := math.Sin(zx)

	// Solar terms, then lunar terms.
	zcosg := zcosgs
	zsing := zsings
	zcosi := zcosis
	zsini := zsinis
	zcosh := o.cnodm
	zsinh := o.snodm
	cc := c1ss
	xnoi := 1.0 / o.nm

	var (
		a1, a2, a3, a4, a5, a6, a7, a8, a9, a10 float64
		x1, x2, x3, x4, x5, x6, x7, x8          float64
		s1, s2, s3, s4, s5, s6, s7              float64
		z1, z2, z3, z11, z12, z13               float64
		z21, z22, z23, z31, z32, z33            float64
	)

	for lsflg := 1; lsflg <= 2; lsflg++ {
		a1 = zcosg*zcosh + zsing*zcosi*zsinh
		a3 = -zsing*zcosh + zcosg*zcosi*zsinh
		a7 = -zcosg*zsinh + zsing*zcosi*zcosh
		a8 = zsing * zsini
		a9 = zsing*zsinh + zcosg*zcosi*zcosh
		a10 = zcosg * zsini
		a2 = o.cosim*a7 + o.sinim*a8
		a4 = o.cosim*a9 + o.sinim*a10
		a5 = -o.sinim*a7 + o.cosim*a8
		a6 = -o.sinim*a9 + o.cosim*a10

		x1 = a1*o.cosomm + a2*o.sinomm
		x2 = a3*o.cosomm + a4*o.sinomm
		x3 = -a1*o.sinomm + a2*o.cosomm
		x4 = -a3*o.sinomm + a4*o.cosomm
		x5 = a5 * o.sinomm
		x6 = a6 * o.sinomm
		x7 = a5 * o.cosomm
		x8 = a6 * o.cosomm

		z31 = 12.0*x1*x1 - 3.0*x3*x3
		z32 = 24.0*x1*x2 - 6.0*x3*x4
		z33 = 12.0*x2*x2 - 3.0*x4*x4
		z1 = 3.0*(a1*a1+a2*a2) + z31*o.emsq
		z2 = 6.0*(a1*a3+a2*a4) + z32*o.emsq
		z3 = 3.0*(a3*a3+a4*a4) + z33*o.emsq
		z11 = -6.0*a1*a5 + o.emsq*(-24.0*x1*x7-6.0*x3*x5)
		z12 = -6.0*(a1*a6+a3*a5) + o.emsq*(-24.0*(x2*x7+x1*x8)-6.0*(x3*x6+x4*x5))
		z13 = -6.0*a3*a6 + o.emsq*(-24.0*x2*x8-6.0*x4*x6)
		z21 = 6.0*a2*a5 + o.emsq*(24.0*x1*x5-6.0*x3*x7)
		z22 = 6.0*(a4*a5+a2*a6) + o.emsq*(24.0*(x2*x5+x1*x6)-6.0*(x4*x7+x3*x8))
		z23 = 6.0*a4*a6 + o.emsq*(24.0*x2*x6-6.0*x4*x8)
		z1 = z1 + z1 + betasq*z31
		z2 = z2 + z2 + betasq*z32
		z3 = z3 + z3 + betasq*z33
		s3 = cc * xnoi
		s2 = -0.5 * s3 / o.rtemsq
		s4 = s3 * o.rtemsq
		s1 = -15.0 * o.em * s4
		s5 = x1*x3 + x2*x4
		s6 = x2*x3 + x1*x4
		s7 = x2*x4 - x1*x3

		if lsflg == 1 {
			o.ss1 = s1
			o.ss2 = s2
			o.ss3 = s3
			o.ss4 = s4
			o.ss5 = s5
			o.ss6 = s6
			o.ss7 = s7
			o.sz1 = z1
			o.sz2 = z2
			o.sz3 = z3
			o.sz11 = z11
			o.sz12 = z12
			o.sz13 = z13
			o.sz21 = z21
			o.sz22 = z22
			o.sz23 = z23
			o.sz31 = z31
			o.sz32 = z32
			o.sz33 = z33
			zcosg = zcosgl
			zsing = zsingl
			zcosi = zcosil
			zsini = zsinil
			zcosh = zcoshl*o.cnodm + zsinhl*o.snodm
			zsinh = o.snodm*zcoshl - o.cnodm*zsinhl
			cc = c1l
		}
	}

	o.s1, o.s2, o.s3, o.s4, o.s5, o.s6, o.s7 = s1, s2, s3, s4, s5, s6, s7
	o.z1, o.z2, o.z3 = z1, z2, z3
	o.z11, o.z12, o.z13 = z11, z12, z13
	o.z21, o.z22, o.z23 = z21, z22, z23
	o.z31, o.z32, o.z33 = z31, z32, z33

	o.zmol = math.Mod(4.7199672+0.22997150*o.day-o.gam, twoPi)
	o.zmos = math.Mod(6.2565837+0.017201977*o.day, twoPi)

	// Solar terms.
	o.se2 = 2.0 * o.ss1 * o.ss6
	o.se3 = 2.0 * o.ss1 * o.ss7
	o.si2 = 2.0 * o.ss2 * o.sz12
	o.si3 = 2.0 * o.ss2 * (o.sz13 - o.sz11)
	o.sl2 = -2.0 * o.ss3 * o.sz2
	o.sl3 = -2.0 * o.ss3 * (o.sz3 - o.sz1)
	o.sl4 = -2.0 * o.ss3 * (-21.0 - 9.0*o.emsq) * zes
	o.sgh2 = 2.0 * o.ss4 * o.sz32
	o.sgh3 = 2.0 * o.ss4 * (o.sz33 - o.sz31)
	o.sgh4 = -18.0 * o.ss4 * zes
	o.sh2 = -2.0 * o.ss2 * o.sz22
	o.sh3 = -2.0 * o.ss2 * (o.sz23 - o.sz21)

	// Lunar terms.
	o.ee2 = 2.0 * o.s1 * o.s6
	o.e3 = 2.0 * o.s1 * o.s7
	o.xi2 = 2.0 * o.s2 * o.z12
	o.xi3 = 2.0 * o.s2 * (o.z13 - o.z11)
	o.xl2 = -2.0 * o.s3 * o.z2
	o.xl3 = -2.0 * o.s3 * (o.z3 - o.z1)
	o.xl4 = -2.0 * o.s3 * (-21.0 - 9.0*o.emsq) * zel
	o.xgh2 = 2.0 * o.s4 * o.z32
	o.xgh3 = 2.0 * o.s4 * (o.z33 - o.z31)
	o.xgh4 = -18.0 * o.s4 * zel
	o.xh2 = -2.0 * o.s2 * o.z22
	o.xh3 = -2.0 * o.s2 * (o.z23 - o.z21)

	o.xpidot = rec.argpdot + rec.nodedot
	return o
}

// dpperInit computes the epoch lunar-solar periodic offsets (peo, pinco, plo, pgho, pho)
// and stores them in rec.
func dpperInit(
	rec *SatRec,
	snodm, cnodm, sinim, cosim, sinomm, cosomm float64,
	day, e3, ee2, em, emsq, gam, peo, pgho, pho, pinco, plo float64,
	rtemsq, se2, se3, sgh2, sgh3, sgh4, sh2, sh3, si2, si3, sl2, sl3, sl4 float64,
	s1, s2, s3, s4, s5, s6, s7 float64,
	ss1, ss2, ss3, ss4, ss5, ss6, ss7 float64,
	sz1, sz2, sz3, sz11, sz12, sz13, sz21, sz22, sz23, sz31, sz32, sz33 float64,
	xgh2, xgh3, xgh4, xh2, xh3, xi2, xi3, xl2, xl3, xl4, nm float64,
	z1, z2, z3, z11, z12, z13, z21, z22, z23, z31, z32, z33 float64,
	zmol, zmos float64,
) {
	_, _, _, _, _, _, _, _ = snodm, cnodm, sinim, cosim, sinomm, cosomm, day, em
	_, _, _, _, _, _, _ = emsq, gam, rtemsq, s1, s2, s3, s4
	_, _, _, _, _, _, _, _, _, _ = s5, s6, s7, ss1, ss2, ss3, ss4, ss5, ss6, ss7
	_, _, _, _, _, _, _, _, _, _, _, _ = sz1, sz2, sz3, sz11, sz12, sz13, sz21, sz22, sz23, sz31, sz32, sz33
	_, _, _, _, _, _, _, _, _, _, _, _ = nm, z1, z2, z3, z11, z12, z13, z21, z22, z23, z31, z32
	_ = z33

	const (
		zns  = 1.19459e-5
		zes  = 0.01675
		znl  = 1.5835218e-4
		zel  = 0.05490
	)

	// Solar terms at t = 0.
	zm := zmos
	zf := zm + 2.0*zes*math.Sin(zm)
	sinzf := math.Sin(zf)
	f2 := 0.5*sinzf*sinzf - 0.25
	f3 := -0.5 * sinzf * math.Cos(zf)
	ses := se2*f2 + se3*f3
	sis := si2*f2 + si3*f3
	sls := sl2*f2 + sl3*f3 + sl4*sinzf
	sghs := sgh2*f2 + sgh3*f3 + sgh4*sinzf
	shs := sh2*f2 + sh3*f3

	// Lunar terms at t = 0.
	zm = zmol
	zf = zm + 2.0*zel*math.Sin(zm)
	sinzf = math.Sin(zf)
	f2 = 0.5*sinzf*sinzf - 0.25
	f3 = -0.5 * sinzf * math.Cos(zf)
	sel := ee2*f2 + e3*f3
	sil := xi2*f2 + xi3*f3
	sll := xl2*f2 + xl3*f3 + xl4*sinzf
	sghl := xgh2*f2 + xgh3*f3 + xgh4*sinzf
	shll := xh2*f2 + xh3*f3

	rec.peo = ses + sel
	rec.pinco = sis + sil
	rec.plo = sls + sll
	rec.pgho = sghs + sghl
	rec.pho = shs + shll

	rec.e3 = e3
	rec.ee2 = ee2
	rec.se2 = se2
	rec.se3 = se3
	rec.sgh2 = sgh2
	rec.sgh3 = sgh3
	rec.sgh4 = sgh4
	rec.sh2 = sh2
	rec.sh3 = sh3
	rec.si2 = si2
	rec.si3 = si3
	rec.sl2 = sl2
	rec.sl3 = sl3
	rec.sl4 = sl4
	rec.xgh2 = xgh2
	rec.xgh3 = xgh3
	rec.xgh4 = xgh4
	rec.xh2 = xh2
	rec.xh3 = xh3
	rec.xi2 = xi2
	rec.xi3 = xi3
	rec.xl2 = xl2
	rec.xl3 = xl3
	rec.xl4 = xl4
	rec.zmol = zmol
	rec.zmos = zmos

	_, _, _, _, _ = peo, pgho, pho, pinco, plo
	_, _ = zns, znl
}

// dpperApply applies deep-space lunar-solar long-period periodic perturbations
// at rec.t using improved mode ('i') with Lyddane low-inclination handling.
func dpperApply(rec *SatRec, ep, inclp, nodep, argpp, mp *float64) {
	const (
		zns = 1.19459e-5
		zes = 0.01675
		znl = 1.5835218e-4
		zel = 0.05490
	)

	zm := rec.zmos + zns*rec.t
	zf := zm + 2.0*zes*math.Sin(zm)
	sinzf := math.Sin(zf)
	f2 := 0.5*sinzf*sinzf - 0.25
	f3 := -0.5 * sinzf * math.Cos(zf)
	ses := rec.se2*f2 + rec.se3*f3
	sis := rec.si2*f2 + rec.si3*f3
	sls := rec.sl2*f2 + rec.sl3*f3 + rec.sl4*sinzf
	sghs := rec.sgh2*f2 + rec.sgh3*f3 + rec.sgh4*sinzf
	shs := rec.sh2*f2 + rec.sh3*f3

	zm = rec.zmol + znl*rec.t
	zf = zm + 2.0*zel*math.Sin(zm)
	sinzf = math.Sin(zf)
	f2 = 0.5*sinzf*sinzf - 0.25
	f3 = -0.5 * sinzf * math.Cos(zf)
	sel := rec.ee2*f2 + rec.e3*f3
	sil := rec.xi2*f2 + rec.xi3*f3
	sll := rec.xl2*f2 + rec.xl3*f3 + rec.xl4*sinzf
	sghl := rec.xgh2*f2 + rec.xgh3*f3 + rec.xgh4*sinzf
	shll := rec.xh2*f2 + rec.xh3*f3

	pe := ses + sel - rec.peo
	pinc := sis + sil - rec.pinco
	pl := sls + sll - rec.plo
	pgh := sghs + sghl - rec.pgho
	ph := shs + shll - rec.pho

	*inclp += pinc
	*ep += pe
	sinip := math.Sin(*inclp)
	cosip := math.Cos(*inclp)

	if *inclp >= 0.2 {
		ph /= sinip
		pgh -= cosip * ph
		*argpp += pgh
		*nodep += ph
		*mp += pl
	} else {
		// Lyddane modification for low-inclination deep-space orbits.
		sinop := math.Sin(*nodep)
		cosop := math.Cos(*nodep)
		alfdp := sinip * sinop
		betdp := sinip * cosop
		dalf := ph*cosop + pinc*cosip*sinop
		dbet := -ph*sinop + pinc*cosip*cosop
		alfdp += dalf
		betdp += dbet
		*nodep = math.Mod(*nodep, twoPi)
		xls := *mp + *argpp + cosip*(*nodep)
		dls := pl + pgh - pinc*(*nodep)*sinip
		xls += dls
		xnoh := *nodep
		*nodep = math.Atan2(alfdp, betdp)
		if math.Abs(xnoh-*nodep) > math.Pi {
			if *nodep < xnoh {
				*nodep += twoPi
			} else {
				*nodep -= twoPi
			}
		}
		*mp += pl
		*argpp = xls - *mp - cosip*(*nodep)
	}
}

// dsinit provides deep-space contributions to mean motion dot due to geopotential
// resonance with half-day (12h Molniya) and one-day (24h GEO) orbits.
func dsinit(
	rec *SatRec,
	cosim, emsq, argpo float64,
	s1, s2, s3, s4, s5, sinim float64,
	ss1, ss2, ss3, ss4, ss5 float64,
	sz1, sz3, sz11, sz13, sz21, sz23, sz31, sz33 float64,
	tc, xpidot float64,
	z1, z3, z11, z13, z21, z23, z31, z33 float64,
	ainv, eccsq, inclm, argpPlusNodeDot float64,
) {
	_, _ = tc, ainv
	_, _ = eccsq, inclm
	_ = argpPlusNodeDot

	const (
		q22    = 1.7891679e-6
		q31    = 2.1460748e-6
		q33    = 2.2123015e-7
		root22 = 1.7891679e-6
		root44 = 7.3636953e-9
		root54 = 2.1765803e-9
		rptim  = 4.37526908801129966e-3 // equ. to 7.29211514668855e-5 rad/sec
		root32 = 3.7393792e-7
		root52 = 1.1428639e-7
		zns    = 1.19459e-5
		znl    = 1.5835218e-4
	)

	em := rec.Ecco
	inclo := rec.Inclo
	nodeo := rec.Nodeo
	mo := rec.Mo
	nm := rec.NoUnkozai
	emsqVal := emsq
	if emsqVal == 0.0 {
		emsqVal = em * em
	}

	// Secular rates from lunar-solar terms.
	ses := ss1 * zns * ss5
	sis := ss2 * zns * (sz11 + sz13)
	sls := -zns * ss3 * (sz1 + sz3 - 14.0 - 6.0*emsqVal)
	sghs := ss4 * zns * (sz31 + sz33 - 6.0)
	shs := -zns * ss2 * (sz21 + sz23)
	if inclo < 5.2359877e-2 || inclo > math.Pi-5.2359877e-2 {
		shs = 0.0
	}
	if sinim != 0.0 {
		shs /= sinim
	}
	sgs := sghs - cosim*shs

	rec.dedt = ses + s1*znl*s5
	rec.didt = sis + s2*znl*(z11+z13)
	rec.dmdt = sls - znl*s3*(z1+z3-14.0-6.0*emsqVal)
	sghl := s4 * znl * (z31 + z33 - 6.0)
	shll := -znl * s2 * (z21 + z23)
	if inclo < 5.2359877e-2 || inclo > math.Pi-5.2359877e-2 {
		shll = 0.0
	}
	rec.domdt = sgs + sghl
	rec.dnodt = shs
	if sinim != 0.0 {
		rec.domdt -= cosim / sinim * shll
		rec.dnodt += shll / sinim
	}

	// Geopotential resonance initialization.
	rec.irez = 0
	if nm < 0.0052359877 && nm > 0.0034906585 {
		rec.irez = 1 // synchronous (24h GEO)
	}
	if nm >= 8.26e-3 && nm <= 9.24e-3 && em >= 0.5 {
		rec.irez = 2 // half-day (12h Molniya)
	}

	if rec.irez != 0 {
		aonv := math.Pow(nm/WGS72XKE, x2o3)
		// Solar terms / common resonance variables.
		if rec.irez == 2 {
			// Half-day (12-hour) resonance terms.
			cosisq := cosim * cosim
			emo := em
			em = rec.Ecco
			emsqo := emsqVal
			emsqVal = em * em
			eoc := em * emsqVal
			g201 := -0.306 - (em-0.64)*0.440

			var g211, g310, g322, g410, g422, g520, g521, g532, g533 float64
			if em <= 0.65 {
				g211 = 3.616 - 13.2470*em + 16.2900*emsqVal
				g310 = -19.302 + 117.3900*em - 228.4190*emsqVal + 156.5910*eoc
				g322 = -18.9068 + 109.7927*em - 214.6334*emsqVal + 146.5816*eoc
				g410 = -41.122 + 242.6940*em - 471.0940*emsqVal + 313.9530*eoc
				g422 = -146.407 + 841.8800*em - 1629.014*emsqVal + 1083.435*eoc
				g520 = -532.114 + 3017.977*em - 5740.032*emsqVal + 3708.276*eoc
			} else {
				g211 = -72.099 + 331.819*em - 508.738*emsqVal + 266.724*eoc
				g310 = -346.844 + 1582.851*em - 2415.925*emsqVal + 1246.113*eoc
				g322 = -342.585 + 1554.908*em - 2366.899*emsqVal + 1215.972*eoc
				g410 = -1052.797 + 4758.686*em - 7193.992*emsqVal + 3651.957*eoc
				g422 = -3581.690 + 16178.11*em - 24462.77*emsqVal + 12422.52*eoc
				if em > 0.715 {
					g520 = -5149.66 + 29936.92*em - 54087.36*emsqVal + 31324.56*eoc
				} else {
					g520 = 1464.74 - 4664.75*em + 3763.64*emsqVal
				}
			}

			if em < 0.7 {
				g533 = -919.22770 + 4988.6100*em - 9064.7700*emsqVal + 5542.21*eoc
				g521 = -822.71072 + 4568.6173*em - 8491.4146*emsqVal + 5337.524*eoc
				g532 = -853.66600 + 4690.2500*em - 8624.7700*emsqVal + 5341.4*eoc
			} else {
				g533 = -37995.780 + 161616.52*em - 229838.20*emsqVal + 109377.94*eoc
				g521 = -51752.104 + 218913.95*em - 309468.16*emsqVal + 146349.42*eoc
				g532 = -40023.880 + 170470.89*em - 242699.48*emsqVal + 115605.82*eoc
			}

			sini2 := sinim * sinim
			f220 := 0.75 * (1.0 + 2.0*cosim + cosisq)
			f221 := 1.5 * sini2
			f321 := 1.875 * sinim * (1.0 - 2.0*cosim - 3.0*cosisq)
			f322 := -1.875 * sinim * (1.0 + 2.0*cosim - 3.0*cosisq)
			f441 := 35.0 * sini2 * f220
			f442 := 39.3750 * sini2 * sini2
			f522 := 9.84375 * sinim * (sini2*(1.0-2.0*cosim-5.0*cosisq) + 0.33333333*(-2.0+4.0*cosim+6.0*cosisq))
			f523 := sinim * (4.92187512*sini2*(-2.0-4.0*cosim+10.0*cosisq) + 6.56250012*(1.0+2.0*cosim-3.0*cosisq))
			f542 := 29.53125 * sinim * (2.0 - 8.0*cosim + cosisq*(-12.0+8.0*cosim+10.0*cosisq))
			f543 := 29.53125 * sinim * (-2.0 - 8.0*cosim + cosisq*(12.0+8.0*cosim-10.0*cosisq))
			xno2 := nm * nm
			ainv2 := aonv * aonv
			temp1 := 3.0 * xno2 * ainv2
			temp := temp1 * root22
			rec.d2201 = temp * f220 * g201
			rec.d2211 = temp * f221 * g211
			temp1 *= aonv
			temp = temp1 * root32
			rec.d3210 = temp * f321 * g310
			rec.d3222 = temp * f322 * g322
			temp1 *= aonv
			temp = 2.0 * temp1 * root44
			rec.d4410 = temp * f441 * g410
			rec.d4422 = temp * f442 * g422
			temp1 *= aonv
			temp = temp1 * root52
			rec.d5220 = temp * f522 * g520
			rec.d5232 = temp * f523 * g532
			temp = 2.0 * temp1 * root54
			rec.d5421 = temp * f542 * g521
			rec.d5433 = temp * f543 * g533
			rec.xlamo = math.Mod(mo+nodeo+nodeo-rec.gsto-rec.gsto, twoPi)
			rec.xfact = rec.mdot + rec.dmdt + 2.0*(rec.nodedot+rec.dnodt-rptim) - rec.NoUnkozai
			em = emo
			emsqVal = emsqo
		}

		// Synchronous (24-hour GEO) resonance terms.
		if rec.irez == 1 {
			g200 := 1.0 + emsqVal*(-2.5+0.8125*emsqVal)
			g310 := 1.0 + 2.0*emsqVal
			g300 := 1.0 + emsqVal*(-6.0+6.60937*emsqVal)
			f220 := 0.75 * (1.0 + cosim) * (1.0 + cosim)
			f311 := 0.9375*sinim*sinim*(1.0+3.0*cosim) - 0.75*(1.0+cosim)
			f330 := 1.0 + cosim
			f330 = 1.875 * f330 * f330 * f330
			rec.del1 = 3.0 * nm * nm * aonv * aonv
			rec.del2 = 2.0 * rec.del1 * f220 * g200 * q22
			rec.del3 = 3.0 * rec.del1 * f330 * g300 * q33 * aonv
			rec.del1 = rec.del1 * f311 * g310 * q31 * aonv
			rec.xlamo = math.Mod(mo+nodeo+argpo-rec.gsto, twoPi)
			rec.xfact = rec.mdot + xpidot - rptim + rec.dmdt + rec.domdt + rec.dnodt - rec.NoUnkozai
		}

		// Initialize resonance integrator state at epoch (atime = 0.0).
		rec.xli = rec.xlamo
		rec.xni = nm
		rec.atime = 0.0
	}
}

// dspace provides deep-space contributions to mean elements for secular effects
// and 12h/24h geopotential resonance integration (Vallado AIAA 2006-6753).
func dspace(rec *SatRec, tc float64, em, argpm, inclm, mm, nodem, nm *float64) {
	const (
		fasx2 = 0.13130908
		fasx4 = 2.8843198
		fasx6 = 0.37448087
		g22   = 5.7686396
		g32   = 0.95240898
		g44   = 1.8014998
		g52   = 1.0508330
		g54   = 4.4108898
		rptim = 4.37526908801129966e-3
		stepp = 720.0
		stepn = -720.0
		step2 = 259200.0
	)

	// Secular lunar-solar effects.
	*em += rec.dedt * tc
	*inclm += rec.didt * tc
	*argpm += rec.domdt * tc
	*nodem += rec.dnodt * tc
	*mm += rec.dmdt * tc

	if rec.irez != 0 {
		if rec.atime == 0.0 || tc*rec.atime <= 0.0 || math.Abs(tc) < math.Abs(rec.atime) {
			rec.atime = 0.0
			rec.xni = rec.NoUnkozai
			rec.xli = rec.xlamo
		}
		delt := stepn
		if tc > 0.0 {
			delt = stepp
		}

		iretn := 381
		var xndt, xnddt, xldot float64
		for iretn == 381 {
			// Near-synchronous (24h GEO) dot terms.
			if rec.irez != 2 {
				xndt = rec.del1*math.Sin(rec.xli-fasx2) +
					rec.del2*math.Sin(2.0*(rec.xli-fasx4)) +
					rec.del3*math.Sin(3.0*(rec.xli-fasx6))
				xldot = rec.xni + rec.xfact
				xnddt = rec.del1*math.Cos(rec.xli-fasx2) +
					2.0*rec.del2*math.Cos(2.0*(rec.xli-fasx4)) +
					3.0*rec.del3*math.Cos(3.0*(rec.xli-fasx6))
				xnddt *= xldot
			} else {
				// Half-day (12h Molniya) dot terms.
				xomi := rec.Argpo + rec.argpdot*rec.atime
				x2omi := xomi + xomi
				x2li := rec.xli + rec.xli
				xndt = rec.d2201*math.Sin(x2omi+rec.xli-g22) +
					rec.d2211*math.Sin(rec.xli-g22) +
					rec.d3210*math.Sin(xomi+rec.xli-g32) +
					rec.d3222*math.Sin(-xomi+rec.xli-g32) +
					rec.d4410*math.Sin(x2omi+x2li-g44) +
					rec.d4422*math.Sin(x2li-g44) +
					rec.d5220*math.Sin(xomi+rec.xli-g52) +
					rec.d5232*math.Sin(-xomi+rec.xli-g52) +
					rec.d5421*math.Sin(xomi+x2li-g54) +
					rec.d5433*math.Sin(-xomi+x2li-g54)
				xldot = rec.xni + rec.xfact
				xnddt = rec.d2201*math.Cos(x2omi+rec.xli-g22) +
					rec.d2211*math.Cos(rec.xli-g22) +
					rec.d3210*math.Cos(xomi+rec.xli-g32) +
					rec.d3222*math.Cos(-xomi+rec.xli-g32) +
					rec.d5220*math.Cos(xomi+rec.xli-g52) +
					rec.d5232*math.Cos(-xomi+rec.xli-g52) +
					2.0*(rec.d4410*math.Cos(x2omi+x2li-g44)+
						rec.d4422*math.Cos(x2li-g44)+
						rec.d5421*math.Cos(xomi+x2li-g54)+
						rec.d5433*math.Cos(-xomi+x2li-g54))
				xnddt *= xldot
			}

			ft := 0.0
			if math.Abs(tc-rec.atime) >= stepp {
				iretn = 381
			} else {
				ft = tc - rec.atime
				iretn = 0
			}

			if iretn == 381 {
				rec.xli = rec.xli + xldot*delt + xndt*step2
				rec.xni = rec.xni + xndt*delt + xnddt*step2
				rec.atime += delt
			} else {
				*nm = rec.xni + xndt*ft + xnddt*ft*ft*0.5
				xl := rec.xli + xldot*ft + xndt*ft*ft*0.5
				if rec.irez != 1 {
					*mm = xl - 2.0*(*nodem) + 2.0*(rec.gsto+rptim*tc)
				} else {
					*mm = xl - *nodem - *argpm + (rec.gsto + rptim*tc)
				}
			}
		}
	}
}
