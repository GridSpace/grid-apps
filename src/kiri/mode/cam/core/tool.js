/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

const RAD2DEG = 180 / Math.PI;
const DEG2RAD = Math.PI / 180;

class Tool {
    constructor(settings, id, number) {
        if (number >= 0) {
            this.tool = settings.tools.filter(tool => tool.number == number)[0];
        } else {
            this.tool = settings.tools.filter(tool => tool.id == id)[0];
        }
        if (!this.tool) {
            this.tool = Object.assign({}, settings.tools[0]);
            this.tool.number = number >= 0 ? number : this.tool.number;
            this.tool.id = id >= 0 ? id : this.tool.id;
        }
        this.work_units = settings.controller.units === 'mm' ? 1 : 25.4;
    }

    getID() {
        return this.tool.id;
    }

    getName() {
        return this.tool.name;
    }

    getType() {
        return this.tool.type;
    }

    getNumber() {
        return this.tool.number;
    }

    // for taper tips, returns value in tool units
    // otherwise returns a fraction of the flute diameter in tool units
    getStepSize(frac) {
        return (this.hasTaper() ? frac : this.fluteDiameter() * (frac ?? 1));
    }

    isMetric() {
        return this.tool.metric;
    }

    unitScale() {
        return this.isMetric() ? 1 : 25.4;
    }

    fluteLength() {
        return this.unitScale() * this.tool.flute_len;
    }

    fluteDiameter() {
        return this.unitScale() * this.tool.flute_diam;
    }

    tipDiameter() {
        return this.unitScale() * this.tool.taper_tip;
    }

    maxDiameter() {
        return Math.max(this.fluteDiameter(), this.tipDiameter(), this.shaftDiameter());
    }

    traceOffset() {
        return (this.hasTaper() ? this.tipDiameter() : this.fluteDiameter()) / 2;
    }

    contourOffset(step) {
        const diam = Math.min(this.hasTaper() ? this.tipDiameter() : this.fluteDiameter());
        return diam ? diam * step : step;
    }

    getTaperAngle() {
        let { flute_diam, flute_len, taper_tip } = this.tool;
        return calcTaperAngle((flute_diam - taper_tip) / 2, flute_len);
    }

    getBallTaperParams() {
        let a = this.getTaperAngle() * DEG2RAD,
            r = (this.tipDiameter()/2) * (1 + Math.sin(a)) / Math.cos(a),
            b = r * Math.cos(a);
        return { a, r, b };
    }

    shaftLength() {
        return this.unitScale() * this.tool.shaft_len;
    }

    /**
     * returns the length of the drill tip as a function of the flute diameter,
     * given a 118 deg point angle. the result is in workspace units.
     *
     * @return {number} length of the drill tip.
     */
    drillTipLength() {
        const drillAngleRad = 140 * Math.PI / 180;
        return 0.5 * this.fluteDiameter() * Math.sin(drillAngleRad);
    }

    shaftDiameter() {
        return this.unitScale() * this.tool.shaft_diam;
    }

    isBallMill() {
        return this.tool.type === "ballmill";
    }

    isTaperMill() {
        return this.tool.type === "tapermill";
    }

    isTaperBall() {
        return this.tool.type === "taperball";
    }

    isDrill() {
        return this.tool.type === "drill";
    }

    isThreadMill() {
        return this.tool.type === "threadmill";
    }

    /**
     * Reduced neck diameter between the thread-cutting teeth and the shank,
     * returned in workspace units (mm). Clamped strictly within (0, fluteDiameter].
     */
    neckDiameter() {
        const fluteDiam = this.fluteDiameter();
        const rawNeck = this.tool.neck_diam;
        const scaledNeck = rawNeck > 0 ? this.unitScale() * rawNeck : fluteDiam * 0.6;
        return Math.max(0.05, Math.min(fluteDiam, scaledNeck));
    }

    /**
     * Included V-tooth angle in degrees (60° for ISO Metric and Unified UNC/UNF).
     */
    threadAngle() {
        const angle = this.tool.thread_angle;
        return Number.isFinite(angle) && angle > 0 && angle < 180 ? angle : 60;
    }

    /**
     * Number of axial cutting teeth on the threadmill (1 = single-point, N > 1 = multi-form).
     */
    threadTeeth() {
        const teeth = this.tool.thread_teeth;
        return Math.max(1, Math.round(Number.isFinite(teeth) && teeth > 0 ? teeth : 1));
    }

    /**
     * Fixed tooth pitch of the cutter in mm (0 means variable / single-point,
     * so the operation pitch governs tooth spacing).
     */
    threadPitch() {
        const pitch = this.tool.thread_pitch;
        return Number.isFinite(pitch) && pitch > 0 ? this.unitScale() * pitch : 0;
    }

    /**
     * Effective pitch used for rendering/simulating tooth geometry when the
     * tool itself has thread_pitch = 0 (single-point cutter).
     */
    effectiveThreadPitch(pitchOverride = 0) {
        const fixedPitch = this.threadPitch();
        if (fixedPitch > 0) {
            return fixedPitch;
        }
        if (Number.isFinite(pitchOverride) && pitchOverride > 0) {
            return pitchOverride;
        }
        // Reasonable fallback for tool editor SVG preview when no op pitch is active.
        return Math.max(0.25, this.fluteDiameter() * 0.25);
    }

    /**
     * Distance in mm from the flat bottom of the threadmill (z = 0) up to the
     * axial center of the lowest cutting tooth crest.
     */
    threadCrestOffset(pitchOverride = 0) {
        return 0.5 * this.effectiveThreadPitch(pitchOverride);
    }

    /**
     * Total axial cutting band spanned by the threadmill teeth in mm.
     */
    threadCuttingLength(pitchOverride = 0) {
        return this.threadTeeth() * this.effectiveThreadPitch(pitchOverride);
    }

    /**
     * Build the outer monotonic (radius, z) contour starting at the bottom tooth
     * edge (z = 0) and continuing through the teeth, reduced neck, transition
     * bevel, and shank top. Used by both generateThreadProfile2D (revolve/SVG)
     * and generateThreadToothStrip (helical swept lofts).
     *
     * @param {number} [pitchOverride=0] - Op pitch in mm for single-point tools
     * @returns {{ points: Array<[number, number]>, fluteTopZ: number, totalHeight: number, toothCount: number, pitch: number, neckRadius: number, fluteRadius: number, shaftRadius: number }}
     */
    _buildThreadOuterContour(pitchOverride = 0) {
        const fluteRadius = Math.max(0.05, this.fluteDiameter() / 2);
        const neckRadius = Math.min(fluteRadius * 0.98, Math.max(0.025, this.neckDiameter() / 2));
        const shaftRadius = Math.max(neckRadius, this.shaftDiameter() / 2 || fluteRadius);
        const pitch = this.effectiveThreadPitch(pitchOverride);
        const toothCount = this.threadTeeth();
        const halfAngleRad = (this.threadAngle() / 2) * DEG2RAD;
        const tanHalfAngle = Math.tan(halfAngleRad);

        // ISO/ASME truncated crest flat width is pitch / 8.
        const crestFlat = pitch / 8;
        // Axial flank rise required to go all the way from neckRadius out to fluteRadius.
        const fullFlankZ = (fluteRadius - neckRadius) * tanHalfAngle;
        // Maximum axial flank rise available on each side of the crest inside one pitch slot.
        const maxFlankZ = Math.max(0.002, (pitch - crestFlat) / 2);
        // If pitch is too fine for the tooth to reach neckRadius, clamp flank height so
        // adjacent teeth meet cleanly at a root radius above the neck.
        const flankZ = Math.min(fullFlankZ, maxFlankZ);
        const rootRadius = Math.max(neckRadius, fluteRadius - flankZ / tanHalfAngle);

        const rawPoints = [];
        const pushUnique = (radius, z) => {
            if (rawPoints.length > 0) {
                const last = rawPoints[rawPoints.length - 1];
                if (Math.abs(last[0] - radius) < 1e-6 && Math.abs(last[1] - z) < 1e-6) {
                    return;
                }
            }
            rawPoints.push([radius, z]);
        };

        // Start outer silhouette on the bottom face at the tooth root radius.
        pushUnique(rootRadius, 0);

        // Emit each V-tooth crest spanning [i * pitch, (i + 1) * pitch], centered at i * pitch + crestOffset.
        const crestOffset = this.threadCrestOffset(pitch);
        for (let i = 0; i < toothCount; i++) {
            const crestCenterZ = i * pitch + crestOffset;
            const crestLowZ = crestCenterZ - crestFlat / 2;
            const crestHighZ = crestCenterZ + crestFlat / 2;
            const flankBottomZ = crestLowZ - flankZ;
            const flankTopZ = crestHighZ + flankZ;

            pushUnique(rootRadius, flankBottomZ);
            pushUnique(fluteRadius, crestLowZ);
            pushUnique(fluteRadius, crestHighZ);
            pushUnique(rootRadius, flankTopZ);
        }

        const toothBandTopZ = toothCount * pitch;
        const fluteTopZ = Math.max(this.fluteLength() || toothBandTopZ + 1, toothBandTopZ + 0.25);

        // Step radially inward from rootRadius down to neckRadius if clamped by fine pitch.
        let neckStartZ = rawPoints[rawPoints.length - 1][1];
        if (rootRadius > neckRadius + 1e-4) {
            neckStartZ = Math.min(fluteTopZ, neckStartZ + 0.01);
            pushUnique(neckRadius, neckStartZ);
        }

        // Reduced-diameter neck cylinder extending up to the shank shoulder.
        if (fluteTopZ > neckStartZ + 1e-4) {
            pushUnique(neckRadius, fluteTopZ);
        }

        // Chamfered/stepped transition from neck up to shank diameter.
        const shaftLen = Math.max(1, this.shaftLength() || 10);
        const totalHeight = fluteTopZ + shaftLen;
        if (Math.abs(shaftRadius - neckRadius) > 1e-4) {
            const transitionZ = Math.min(totalHeight, fluteTopZ + Math.min(0.5, Math.abs(shaftRadius - neckRadius), shaftLen * 0.25));
            pushUnique(shaftRadius, transitionZ);
        }
        pushUnique(shaftRadius, totalHeight);

        return {
            points: rawPoints,
            fluteTopZ,
            totalHeight,
            toothCount,
            pitch,
            neckRadius,
            fluteRadius,
            shaftRadius
        };
    }

    /**
     * Generate a closed CCW 2D revolution profile [[r, z], ...] in mm for the
     * threadmill cutter (tip at z = 0, axis along +Z). Directly consumable by
     * Manifold.revolve() and the tool editor SVG preview.
     *
     * @param {number} [pitchOverride=0] - Op pitch in mm for single-point tools
     * @returns {Array<[number, number]>} Closed CCW polygon vertices
     */
    generateThreadProfile2D(pitchOverride = 0) {
        const contour = this._buildThreadOuterContour(pitchOverride);
        const profile = [[0, 0]];
        for (const pt of contour.points) {
            profile.push([pt[0], pt[1]]);
        }
        profile.push([0, contour.totalHeight]);
        return profile;
    }

    /**
     * Generate a clipped, strictly non-decreasing (r, z) outer tooth+neck+shank
     * strip up to maxHeight for swept helical loft construction in anim-thread.js.
     * Radial steps receive a tiny epsilon axial increment so every lofted quad
     * stays non-degenerate with well-defined face normals.
     *
     * @param {number} [pitchOverride=0] - Op pitch in mm for single-point tools
     * @param {number} [maxHeight=Infinity] - Maximum Z height above tool tip in mm
     * @returns {Array<[number, number]>} Monotonic outer strip vertices
     */
    generateThreadToothStrip(pitchOverride = 0, maxHeight = Infinity) {
        const contour = this._buildThreadOuterContour(pitchOverride);
        const strip = [];
        const zLimit = Number.isFinite(maxHeight) && maxHeight > 0
            ? Math.min(contour.totalHeight, maxHeight)
            : contour.totalHeight;

        for (let i = 0; i < contour.points.length; i++) {
            const [r, z] = contour.points[i];
            if (z <= zLimit) {
                strip.push([r, z]);
            } else {
                // Linearly interpolate the clipped endpoint against the previous vertex.
                if (strip.length > 0) {
                    const [prevR, prevZ] = strip[strip.length - 1];
                    const dz = z - prevZ;
                    if (dz > 1e-6) {
                        const frac = (zLimit - prevZ) / dz;
                        strip.push([prevR + (r - prevR) * frac, zLimit]);
                    }
                }
                break;
            }
        }

        // Enforce strict monotonic increase in Z (minimum 1e-4 mm step) to prevent
        // zero-height radial folds during helical triangulation.
        for (let i = 1; i < strip.length; i++) {
            if (strip[i][1] <= strip[i - 1][1] + 1e-4) {
                strip[i][1] = strip[i - 1][1] + 1e-4;
            }
        }

        // Guarantee at least two vertices spanning a positive height.
        if (strip.length === 1) {
            strip.push([strip[0][0], strip[0][1] + 0.1]);
        }
        return strip;
    }

    hasTaper() {
        return this.isTaperMill() || this.isTaperBall();
    }

    /**
     * generate tool profile with resolution number of pixels. the result is a
     * Float32Array stored in `this.profile` and `this.profileDim` containing
     * dimensions of the profile in pixels and shared array buffer size.
     *
     * @param {number} resolution - pixel size in mm for the raster tool profile
     *
     * @return {Tool} this
     */
    generateProfile(resolution) {
        // generate tool profile
        let ball = this.isBallMill(),
            taperball = this.isTaperBall(),
            taper = this.hasTaper(),
            drill = this.isDrill(),
            tip_dia = this.tipDiameter(),
            flute_dia = this.fluteDiameter(),
            flute_len = this.fluteLength(),
            flute_rad = flute_dia / 2,
            shaft_dia = Math.max(flute_dia, this.shaftDiameter()),
            max_dia = Math.max(flute_dia, shaft_dia),
            larger_shaft = shaft_dia - flute_dia > 0.001,
            pix_sh_dia_float = max_dia / resolution,
            pix_sh_dia_int = Math.round(pix_sh_dia_float),
            pix_sh_rad_float = pix_sh_dia_float / 2,
            pix_fl_dia_float = flute_dia / resolution,
            pix_fl_rad_float = pix_fl_dia_float / 2,
            pix_tip_dia_float = tip_dia / resolution,
            pix_tip_rad_float = pix_tip_dia_float / 2,
            tip_max_rad_offset = pix_fl_rad_float - pix_tip_rad_float,
            pix_profile_iter = pix_sh_dia_int + (1 - pix_sh_dia_int % 2),
            toolCenter = (pix_sh_dia_int - (pix_sh_dia_int % 2)) / 2,
            toolOffset = [],
            maxo = -Infinity,
            // ball taper magic
            { b, r } = this.getBallTaperParams(),
            pix_b = b / resolution,
            pix_r = r / resolution;

        // for each point in tool profile, check inside radius
        for (let x = 0; x < pix_profile_iter; x++) {
            for (let y = 0; y < pix_profile_iter; y++) {
                let dx = x - toolCenter,
                    dy = y - toolCenter,
                    dist_from_center = Math.sqrt(dx * dx + dy * dy);
                if (dist_from_center <= pix_fl_rad_float) { // if xy point inside flute radius
                    maxo = Math.max(maxo, dx, dy);
                    // flute offset points
                    let z_offset = 0;
                    if (ball) {
                        let ball_rad_sq = dist_from_center * dist_from_center;
                        let ball_rpixsq = pix_fl_rad_float * pix_fl_rad_float;
                        z_offset = Math.sqrt(ball_rpixsq - ball_rad_sq) * resolution - flute_rad;
                    } else if (taperball) {
                        // taperball: spherical tip, conical above
                        if (dist_from_center <= pix_b) {
                            // inside ball radius - spherical surface
                            let ball_rad_sq = dist_from_center * dist_from_center;
                            let ball_rpixsq = pix_r * pix_r;
                            z_offset = Math.sqrt(ball_rpixsq - ball_rad_sq) * resolution - r;
                        } else {
                            // outside ball radius - conical taper
                            z_offset = ((dist_from_center - pix_tip_rad_float) / tip_max_rad_offset) * -flute_len;
                        }
                    } else if (taper && dist_from_center >= pix_tip_rad_float) {
                        // if tapered and not in the flat tip radius
                        z_offset = ((dist_from_center - pix_tip_rad_float) / tip_max_rad_offset) * -flute_len;
                    } else if (drill) {
                        z_offset = -dist_from_center / 45;
                    }
                    // Threadmills fall back to a flat flute-diameter cylinder in legacy
                    // heightmap profiles; exact toothed 3D cutting is handled by anim-thread.js.
                    toolOffset.push(dx, dy, z_offset);
                } else if (flute_len && larger_shaft && dist_from_center <= pix_sh_rad_float) {
                    // shaft offset points
                    toolOffset.push(dx, dy, -flute_len);
                }
            }
        }

        // convert to typed array for use with minions
        const Buffer = globalThis.SharedArrayBuffer || ArrayBuffer;
        const profile = new Float32Array(new Buffer(toolOffset.length * 4));
        profile.set(toolOffset);

        this.profile = profile;
        this.profileDim = {
            size: shaft_dia,
            pix: pix_profile_iter + 2,
            maxo
        };

        return this;
    }
}

function calcTaperAngle(rad, len) {
    return (Math.atan(rad / len) * RAD2DEG);
}

function calcTaperLength(rad, angle) {
    return (rad / Math.tan(angle));
}

function calcTaperBallExtent(rad, angle) {
    return rad * (1 - Math.sin(angle * 2));
}

function getToolDiameter(settings, id) {
    return new Tool(settings, id).fluteDiameter();
}

export {
    Tool,
    calcTaperAngle,
    calcTaperBallExtent,
    calcTaperLength,
    getToolDiameter
};
