/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * CAM Thread Milling Operation (OpThread).
 *
 * Supports:
 *   - Internal holes and external bosses (auto-detected via cylinder_poly_find)
 *   - Right-hand and left-hand threads, climb and conventional cutting
 *   - Single-point (teeth = 1) and multi-form (teeth > 1) threadmills
 *   - ISO Metric, UNC, UNF standard presets plus Custom mode
 *   - Multi-pass radial stepovers (constant-area or equal) + spring passes
 *   - Tangential C1 helical arc lead-in and lead-out
 *   - True 3D helical G2/G3 arc output split into <= 90° quadrants when arcs
 *     are enabled, with linearized G1 fallback when disabled
 *   - Optional centerline feedrate compensation
 *   - Strict clearance, reach, tool-type, and multi-form pitch safety checks
 */

import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import {
    computeCenterlineFeed,
    computePassFractions,
    computeThreadKinematics,
    computeThreadRadialDepth,
    getThreadPreset
} from '../core/threads.js';
import { cylinder_poly_find } from './slice.js';

const TWO_PI = Math.PI * 2;
const MAX_ARC_SWEEP = Math.PI / 2;       // <= 90° per G2/G3 command for universal controller compatibility
const ARC_LINEAR_STEP = Math.PI / 24;    // 7.5° linearization step for preview and animation
const CLEARANCE_MARGIN = 0.05;           // Minimum radial/diametral fit margin in mm
const PITCH_MATCH_TOLERANCE = 0.01;      // Allowed multi-form tool pitch deviation in mm

/**
 * Resolve the effective thread specification (pitch, included angle, preset,
 * and nominal radial depth) from operation parameters and cylinder orientation.
 *
 * @param {object} op - Thread operation record
 * @param {boolean} interior - True for internal hole, false for external boss
 * @param {Tool} tool - Active cutter instance
 * @returns {{ preset: object|null, pitch: number, angle: number, radialDepth: number }}
 */
export function resolveThreadSpec(op, interior, tool) {
    const standard = op.standard || 'metric';
    const angle = tool?.threadAngle?.() || 60;

    if (standard !== 'custom') {
        const presetId = standard === 'metric'
            ? op.metricPreset
            : standard === 'unc'
                ? op.uncPreset
                : op.unfPreset;
        const preset = getThreadPreset(standard, presetId);
        if (preset) {
            return {
                preset,
                pitch: preset.pitch,
                angle: preset.angle || angle,
                radialDepth: computeThreadRadialDepth(preset.pitch, preset.angle || angle, interior)
            };
        }
    }

    const pitch = Number(op.pitch || 0);
    const customDepth = Number(op.radialDepth || 0);
    const radialDepth = customDepth > 0
        ? customDepth
        : computeThreadRadialDepth(pitch, angle, interior);

    return { preset: null, pitch, angle, radialDepth };
}

/**
 * Sample a helical arc segment into linearized points (excluding the start
 * point, including the exact endpoint) for slice preview, path preview, and
 * animation interpolation.
 *
 * @param {object} options
 * @param {number} options.centerX - Arc center X in widget coords
 * @param {number} options.centerY - Arc center Y in widget coords
 * @param {number} options.radius - Arc radius
 * @param {number} options.startAngle - Start angle in radians
 * @param {number} options.endAngle - End angle in radians (signed sweep from startAngle)
 * @param {number} options.zStart - Start Z
 * @param {number} options.zEnd - End Z
 * @param {number} [options.stepRadians=ARC_LINEAR_STEP] - Max angular spacing per sample
 * @returns {Array<Point>} Sampled points ending exactly at endAngle/zEnd
 */
export function sampleHelicalArc({
    centerX,
    centerY,
    radius,
    startAngle,
    endAngle,
    zStart,
    zEnd,
    stepRadians = ARC_LINEAR_STEP
}) {
    const deltaAngle = endAngle - startAngle;
    const steps = Math.max(2, Math.ceil(Math.abs(deltaAngle) / stepRadians));
    const points = [];
    for (let i = 1; i <= steps; i++) {
        const frac = i / steps;
        const angle = startAngle + deltaAngle * frac;
        const z = zStart + (zEnd - zStart) * frac;
        points.push(newPoint(
            centerX + Math.cos(angle) * radius,
            centerY + Math.sin(angle) * radius,
            z
        ));
    }
    return points;
}

/**
 * Build one complete thread pass (approach point, tangential helical lead-in,
 * <= 90° helical cut segments, and tangential helical lead-out).
 *
 * Tangency derivation for startAngle = 0 (cutting helix starts at (cx + pathRadius, cy)):
 *   - Internal: lead-in semicircle center = (cx + pathRadius/2, cy), radius = pathRadius/2,
 *     same winding (`clockwise`) as the cutting helix so tangent matches at startAngle = 0.
 *   - External: lead-in semicircle center = (cx + (pathRadius + clearRadius)/2, cy),
 *     radius = (clearRadius - pathRadius)/2, opposite winding (`!clockwise`) so tangent
 *     matches at startAngle = 0.
 *
 * @param {object} params
 * @returns {{ approach: Point, segments: Array<object>, exitPoint: Point }}
 */
export function buildThreadPassSegments({
    featureId,
    centerX,
    centerY,
    interior,
    wallRadius,
    cutRadius,
    targetRadius,
    pathRadius,
    clearRadius,
    pitch,
    zApproach,
    zHelixStart,
    zHelixEnd,
    zExit,
    clockwise,
    bottomUp,
    startAngle = 0
}) {
    const directionSign = clockwise ? -1 : 1;
    const totalHelixZ = Math.abs(zHelixEnd - zHelixStart);
    const totalTurns = pitch > 0 ? totalHelixZ / pitch : 1;
    const totalSweep = totalTurns * TWO_PI;
    const endAngle = startAngle + directionSign * totalSweep;

    const cosStart = Math.cos(startAngle);
    const sinStart = Math.sin(startAngle);
    const cosEnd = Math.cos(endAngle);
    const sinEnd = Math.sin(endAngle);

    // Lead-in starts at hole center (internal) or outside boss OD (external).
    const approach = interior
        ? newPoint(centerX, centerY, zApproach)
        : newPoint(centerX + cosStart * clearRadius, centerY + sinStart * clearRadius, zApproach);

    const helixStartPoint = newPoint(
        centerX + cosStart * pathRadius,
        centerY + sinStart * pathRadius,
        zHelixStart
    );
    const helixEndPoint = newPoint(
        centerX + cosEnd * pathRadius,
        centerY + sinEnd * pathRadius,
        zHelixEnd
    );
    const exitPoint = interior
        ? newPoint(centerX, centerY, zExit)
        : newPoint(centerX + cosEnd * clearRadius, centerY + sinEnd * clearRadius, zExit);

    const segments = [];

    // 1. Tangential helical lead-in semicircle (180°).
    const leadInClockwise = interior ? clockwise : !clockwise;
    const leadInDirSign = leadInClockwise ? -1 : 1;
    const leadInMidRadius = interior ? pathRadius / 2 : (pathRadius + clearRadius) / 2;
    const leadInRadius = interior ? pathRadius / 2 : (clearRadius - pathRadius) / 2;
    const leadInCenterX = centerX + cosStart * leadInMidRadius;
    const leadInCenterY = centerY + sinStart * leadInMidRadius;
    const leadInStartAngle = interior ? startAngle + Math.PI : startAngle;
    const leadInEndAngle = leadInStartAngle + leadInDirSign * Math.PI;
    segments.push({
        kind: 'lead-in',
        start: approach.clone(),
        end: helixStartPoint.clone(),
        center: { x: leadInCenterX, y: leadInCenterY },
        radius: leadInRadius,
        clockwise: leadInClockwise,
        startAngle: leadInStartAngle,
        endAngle: leadInEndAngle,
        pitch,
        points: sampleHelicalArc({
            centerX: leadInCenterX,
            centerY: leadInCenterY,
            radius: leadInRadius,
            startAngle: leadInStartAngle,
            endAngle: leadInEndAngle,
            zStart: zApproach,
            zEnd: zHelixStart
        }),
        thread: {
            featureId,
            isHelix: false,
            isLead: true,
            interior,
            cx: centerX,
            cy: centerY,
            pathRadius,
            cutRadius,
            targetRadius,
            wallRadius,
            startAngle: leadInStartAngle,
            endAngle: leadInEndAngle,
            zStart: zApproach,
            zEnd: zHelixStart,
            pitch,
            clockwise: leadInClockwise,
            bottomUp
        }
    });

    // 2. Cutting helix split into <= 90° arc segments.
    const chunkCount = Math.max(1, Math.ceil(totalSweep / MAX_ARC_SWEEP));
    let currentAngle = startAngle;
    let currentZ = zHelixStart;
    for (let i = 1; i <= chunkCount; i++) {
        const frac = i / chunkCount;
        const nextAngle = i === chunkCount ? endAngle : startAngle + directionSign * totalSweep * frac;
        const nextZ = i === chunkCount ? zHelixEnd : zHelixStart + (zHelixEnd - zHelixStart) * frac;
        const segStart = i === 1
            ? helixStartPoint.clone()
            : newPoint(centerX + Math.cos(currentAngle) * pathRadius, centerY + Math.sin(currentAngle) * pathRadius, currentZ);
        const segEnd = i === chunkCount
            ? helixEndPoint.clone()
            : newPoint(centerX + Math.cos(nextAngle) * pathRadius, centerY + Math.sin(nextAngle) * pathRadius, nextZ);

        segments.push({
            kind: 'helix',
            start: segStart,
            end: segEnd,
            center: { x: centerX, y: centerY },
            radius: pathRadius,
            clockwise,
            startAngle: currentAngle,
            endAngle: nextAngle,
            pitch,
            points: sampleHelicalArc({
                centerX,
                centerY,
                radius: pathRadius,
                startAngle: currentAngle,
                endAngle: nextAngle,
                zStart: currentZ,
                zEnd: nextZ
            }),
            thread: {
                featureId,
                isHelix: true,
                isLead: false,
                interior,
                cx: centerX,
                cy: centerY,
                pathRadius,
                cutRadius,
                targetRadius,
                wallRadius,
                startAngle: currentAngle,
                endAngle: nextAngle,
                zStart: currentZ,
                zEnd: nextZ,
                pitch,
                clockwise,
                bottomUp
            }
        });

        currentAngle = nextAngle;
        currentZ = nextZ;
    }

    // 3. Tangential helical lead-out semicircle (180° mirror at endAngle).
    const leadOutClockwise = interior ? clockwise : !clockwise;
    const leadOutDirSign = leadOutClockwise ? -1 : 1;
    const leadOutMidRadius = interior ? pathRadius / 2 : (pathRadius + clearRadius) / 2;
    const leadOutRadius = interior ? pathRadius / 2 : (clearRadius - pathRadius) / 2;
    const leadOutCenterX = centerX + cosEnd * leadOutMidRadius;
    const leadOutCenterY = centerY + sinEnd * leadOutMidRadius;
    const leadOutStartAngle = interior ? endAngle : endAngle + Math.PI;
    const leadOutEndAngle = leadOutStartAngle + leadOutDirSign * Math.PI;
    segments.push({
        kind: 'lead-out',
        start: helixEndPoint.clone(),
        end: exitPoint.clone(),
        center: { x: leadOutCenterX, y: leadOutCenterY },
        radius: leadOutRadius,
        clockwise: leadOutClockwise,
        startAngle: leadOutStartAngle,
        endAngle: leadOutEndAngle,
        pitch,
        points: sampleHelicalArc({
            centerX: leadOutCenterX,
            centerY: leadOutCenterY,
            radius: leadOutRadius,
            startAngle: leadOutStartAngle,
            endAngle: leadOutEndAngle,
            zStart: zHelixEnd,
            zEnd: zExit
        }),
        thread: {
            featureId,
            isHelix: false,
            isLead: true,
            interior,
            cx: centerX,
            cy: centerY,
            pathRadius,
            cutRadius,
            targetRadius,
            wallRadius,
            startAngle: leadOutStartAngle,
            endAngle: leadOutEndAngle,
            zStart: zHelixEnd,
            zEnd: zExit,
            pitch,
            clockwise: leadOutClockwise,
            bottomUp
        }
    });

    return { approach, segments, exitPoint };
}

/**
 * Compute axial cutting zones for single-point or multi-form threadmills.
 *
 * - Single-point (`teeth === 1`): one continuous zone across [zFloor, zCeiling].
 * - Multi-form (`teeth > 1`):
 *     - If `totalHeight <= teeth * pitch`, one full 360° turn advances by `pitch`.
 *     - If deeper, steps axially by an integer number of pitches
 *       `Math.max(1, teeth - 1) * pitch` so adjacent zones stay in exact phase.
 *
 * @param {object} params
 * @returns {Array<{ zApproach: number, zHelixStart: number, zHelixEnd: number, zExit: number }>}
 */
export function computeAxialZones({ zFloor, zCeiling, pitch, teeth, bottomUp }) {
    const span = zCeiling - zFloor;
    const zSign = bottomUp ? 1 : -1;
    const zones = [];

    if (teeth <= 1) {
        const dzLead = Math.min(pitch / 4, span / 4);
        if (bottomUp) {
            zones.push({
                zApproach: zFloor,
                zHelixStart: zFloor + dzLead,
                zHelixEnd: zCeiling - dzLead,
                zExit: zCeiling
            });
        } else {
            zones.push({
                zApproach: zCeiling,
                zHelixStart: zCeiling - dzLead,
                zHelixEnd: zFloor + dzLead,
                zExit: zFloor
            });
        }
        return zones;
    }

    // Multi-form cutters always advance by exactly one pitch per 360° cutting turn.
    const bandLength = teeth * pitch;
    const dzLead = Math.min(pitch / 8, Math.max(0.02, span / 8));
    const zoneBases = [];

    if (span <= bandLength + 1e-4) {
        // One revolution spans the entire thread depth; keep bottom tip >= zFloor.
        zoneBases.push(zFloor + (bottomUp ? dzLead : pitch + dzLead));
    } else {
        const stepPitches = Math.max(1, teeth - 1);
        const stepZ = stepPitches * pitch;
        if (bottomUp) {
            for (let z = zFloor + dzLead; z + pitch <= zCeiling + 1e-4; z += stepZ) {
                zoneBases.push(z);
                if (z + bandLength >= zCeiling - 1e-4) break;
            }
        } else {
            for (let z = zCeiling - dzLead; z - pitch >= zFloor - 1e-4; z -= stepZ) {
                zoneBases.push(z);
                if (z - bandLength <= zFloor + 1e-4) break;
            }
        }
        if (!zoneBases.length) {
            zoneBases.push(zFloor + (bottomUp ? dzLead : pitch + dzLead));
        }
    }

    for (const zHelixStart of zoneBases) {
        const zHelixEnd = zHelixStart + zSign * pitch;
        const zApproach = Math.max(zFloor, zHelixStart - zSign * dzLead);
        const zExit = Math.max(zFloor, zHelixEnd + zSign * dzLead);
        zones.push({ zApproach, zHelixStart, zHelixEnd, zExit });
    }

    return zones;
}

export class OpThread extends CamOp {
    constructor(state, op) {
        super(state, op);
        this.threadJobs = [];
        this.sliceOut = [];
    }

    async slice(progress) {
        const { op, state } = this;
        const { addSlices, alert, color, settings, updateToolDiams, widget } = state;
        const stock = settings.stock || { z: 0 };
        const warn = (message) => {
            console.warn(`[thread] ${message}`);
            if (typeof alert === 'function') {
                alert(`Thread: ${message}`);
            }
        };

        const tool = new Tool(settings, op.tool);
        const toolDiam = tool.fluteDiameter();
        const toolRadius = toolDiam / 2;
        const toothCount = tool.threadTeeth();
        const toolFixedPitch = tool.threadPitch();

        this.threadJobs = [];
        this.sliceOut = [];
        updateToolDiams(toolDiam);

        // Safety guard: require a threadmill cutter unless explicitly overridden.
        if (!tool.isThreadMill() && !op.allowAnyTool) {
            warn(`selected tool "${tool.getName()}" is not a threadmill (enable "allow any tool" to override)`);
            return;
        }

        const rawSelection = op.cylinders?.[widget.id] ?? [];
        const faceRoots = rawSelection.faces ? rawSelection.faces : rawSelection;
        if (!Array.isArray(faceRoots) || !faceRoots.length) {
            warn('no cylinders selected for threading');
            return;
        }

        const passes = Math.max(1, Math.round(op.passes || 1));
        const springPasses = Math.max(0, Math.round(op.springPasses || 0));
        const stepMode = op.stepMode || 'constant-area';
        const passFractions = computePassFractions(passes, stepMode);
        for (let i = 0; i < springPasses; i++) {
            passFractions.push(1);
        }

        const previewPolys = [];

        for (let i = 0; i < faceRoots.length; i++) {
            const faceId = faceRoots[i];
            let cylinder;
            try {
                cylinder = cylinder_poly_find(widget, faceId);
            } catch (error) {
                warn(`skipped invalid cylinder face ${faceId}: ${error}`);
                continue;
            }

            const { zmin, zmax, diam: wallDiam, center, interior } = cylinder;
            const spec = resolveThreadSpec(op, interior, tool);
            const { preset, pitch, radialDepth } = spec;

            if (!Number.isFinite(pitch) || pitch <= 0) {
                warn(`skipped cylinder ${i + 1}: thread pitch must be > 0`);
                continue;
            }

            // Safety guard: multi-form cutters have fixed tooth spacing that must match thread pitch.
            if (tool.isThreadMill() && toothCount > 1 && toolFixedPitch > 0) {
                if (Math.abs(toolFixedPitch - pitch) > PITCH_MATCH_TOLERANCE) {
                    warn(`skipped cylinder ${i + 1}: multi-form tool pitch (${toolFixedPitch.toFixed(3)} mm) mismatches thread pitch (${pitch.toFixed(3)} mm)`);
                    continue;
                }
            }

            const pitchOffset = Number(op.pitchOffset || 0);
            const wallRadius = wallDiam / 2;
            let startRadius = wallRadius;
            let targetDiam;

            if (interior) {
                if (op.refDiam === 'major') {
                    // When the modeled hole is already at nominal major diameter (e.g.,
                    // cosmetic thread callouts), treat target major as wallDiam + pitchOffset
                    // and start stepping radially outward from the implied minor diameter.
                    targetDiam = wallDiam + pitchOffset;
                    const impliedMinorDiam = targetDiam - 2 * radialDepth;
                    if (impliedMinorDiam <= CLEARANCE_MARGIN) {
                        warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: implied minor Ø${impliedMinorDiam.toFixed(2)} mm is invalid`);
                        continue;
                    }
                    if (toolDiam >= impliedMinorDiam - CLEARANCE_MARGIN) {
                        warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: tool Ø${toolDiam.toFixed(2)} mm does not fit minor Ø${impliedMinorDiam.toFixed(2)} mm`);
                        continue;
                    }
                    startRadius = impliedMinorDiam / 2;
                } else {
                    targetDiam = preset
                        ? preset.major + pitchOffset
                        : wallDiam + 2 * radialDepth + pitchOffset;

                    // Clearance guard: tool OD must fit comfortably inside the hole.
                    if (toolDiam >= wallDiam - CLEARANCE_MARGIN) {
                        warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: tool Ø${toolDiam.toFixed(2)} mm does not fit`);
                        continue;
                    }
                    if (targetDiam <= wallDiam + 1e-4) {
                        warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: target major Ø${targetDiam.toFixed(2)} mm must exceed hole diameter`);
                        continue;
                    }
                }
            } else {
                // External boss threads cut inward from modeled boss OD down to minor diameter.
                if (preset) {
                    targetDiam = preset.minorExternal - pitchOffset;
                } else {
                    targetDiam = wallDiam - 2 * radialDepth - pitchOffset;
                }

                if (targetDiam <= 0 || targetDiam >= wallDiam - 1e-4) {
                    warn(`skipped external boss Ø${wallDiam.toFixed(2)} mm: invalid target minor Ø${targetDiam.toFixed(2)} mm`);
                    continue;
                }
            }

            const targetRadius = targetDiam / 2;
            const totalCutDepth = Math.abs(targetRadius - startRadius);

            // Compute Z bounds with topOffset, explicit threadDepth, bottomClear, and thru.
            const topOffset = Number(op.topOffset || 0);
            const explicitDepth = Number(op.threadDepth || 0);
            const bottomClear = Math.max(0, Number(op.bottomClear ?? 0));
            const thru = Math.max(0, Number(op.thru || 0));

            const zCeiling = (op.fromTop ? stock.z : zmax) + topOffset;
            let zFloor;
            if (explicitDepth > 0) {
                zFloor = Math.max(zmin + bottomClear - thru, zCeiling - explicitDepth);
            } else {
                zFloor = zmin + bottomClear - thru;
            }

            if (zCeiling - zFloor < pitch * 0.25) {
                warn(`skipped cylinder ${i + 1}: axial depth (${(zCeiling - zFloor).toFixed(2)} mm) is too shallow for pitch ${pitch.toFixed(3)} mm`);
                continue;
            }

            // Non-blocking reach warning when thread depth exceeds cutter flute reach.
            const reach = tool.fluteLength();
            if (reach > 0 && (zCeiling - zFloor) > reach + 1e-3) {
                warn(`thread depth (${(zCeiling - zFloor).toFixed(2)} mm) exceeds tool reach (${reach.toFixed(2)} mm) on cylinder ${i + 1}`);
            }

            const { clockwise, bottomUp } = computeThreadKinematics({
                interior,
                hand: op.hand || 'right',
                direction: op.direction || 'climb'
            });

            const zones = computeAxialZones({
                zFloor,
                zCeiling,
                pitch,
                teeth: toothCount,
                bottomUp
            });

            // External clearance places the inner cutter edge at least max(pitch, 1 mm) outside the boss OD.
            const clearRadius = wallRadius + toolRadius + Math.max(pitch, 1.0);
            const featureId = `${widget.id}:${faceId}`;
            const jobPasses = [];

            for (const zone of zones) {
                for (let pIndex = 0; pIndex < passFractions.length; pIndex++) {
                    const frac = passFractions[pIndex];
                    const cutRadius = interior
                        ? startRadius + frac * totalCutDepth
                        : startRadius - frac * totalCutDepth;
                    const pathRadius = interior
                        ? cutRadius - toolRadius
                        : cutRadius + toolRadius;

                    if (pathRadius <= 0.01) {
                        warn(`skipped pass on cylinder ${i + 1}: computed centerline radius (${pathRadius.toFixed(3)} mm) <= 0`);
                        continue;
                    }

                    const passData = buildThreadPassSegments({
                        featureId,
                        centerX: center.x,
                        centerY: center.y,
                        interior,
                        wallRadius,
                        cutRadius,
                        targetRadius,
                        pathRadius,
                        clearRadius,
                        pitch,
                        zApproach: zone.zApproach,
                        zHelixStart: zone.zHelixStart,
                        zHelixEnd: zone.zHelixEnd,
                        zExit: zone.zExit,
                        clockwise,
                        bottomUp,
                        startAngle: 0
                    });
                    jobPasses.push(passData);

                    // Build linearized polygon for Slice view display.
                    const poly = newPolygon().setOpen();
                    poly.append(passData.approach.clone());
                    for (const seg of passData.segments) {
                        poly.addPoints(seg.points.map(pt => pt.clone()));
                    }
                    previewPolys.push(poly);
                }
            }

            if (jobPasses.length) {
                this.threadJobs.push({
                    featureId,
                    center: center.clone(),
                    interior,
                    wallDiam,
                    targetDiam,
                    pitch,
                    toolDiam,
                    clockwise,
                    bottomUp,
                    passes: jobPasses
                });
            }

            progress((i + 1) / faceRoots.length, 'Thread milling');
        }

        const slice = newSlice(0);
        slice.camTrace = { tool: op.tool, rate: op.feed, plunge: op.rate };
        slice.camLines = previewPolys;
        slice
            .output()
            .setLayer('Thread', { face: color, line: color })
            .addPolys(slice.camLines);

        addSlices(slice);
        this.sliceOut.push(slice);
    }

    async prepare(ops, progress) {
        const {
            arcEnabled,
            camOut,
            clearTravelBounds,
            newLayer,
            setNextIsMove,
            setTool,
            zSafe
        } = ops;
        const { op } = this;
        const baseFeed = op.feed || 400;
        const plungeRate = op.rate || Math.min(baseFeed, 200);

        setTool(op.tool, baseFeed, plungeRate);
        clearTravelBounds();

        const remaining = this.threadJobs.slice();
        let currentPoint = ops.printPoint.clone();
        let doneCount = 0;
        const totalJobs = remaining.length;

        while (remaining.length > 0) {
            // Order cylinders nearest-neighbor to minimize rapid travel.
            let bestIndex = 0;
            let bestDist = Infinity;
            for (let i = 0; i < remaining.length; i++) {
                const candidate = remaining[i];
                const dist = candidate.center.distTo2D(currentPoint);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIndex = i;
                }
            }
            const [job] = remaining.splice(bestIndex, 1);

            const effectiveFeed = op.feedComp !== false
                ? computeCenterlineFeed(baseFeed, {
                    interior: job.interior,
                    targetDiam: job.targetDiam,
                    toolDiam: job.toolDiam
                })
                : baseFeed;

            setTool(op.tool, effectiveFeed, plungeRate);

            for (let pIndex = 0; pIndex < job.passes.length; pIndex++) {
                const pass = job.passes[pIndex];
                const approach = pass.approach;

                // Safe up-and-over rapid move to the start of each cylinder/pass approach.
                if (pIndex === 0) {
                    setNextIsMove(true);
                } else {
                    newLayer();
                    setNextIsMove(false);
                }

                // Move vertically along hole center (internal) or clearance radius (external)
                // before initiating the tangential helical lead-in.
                camOut(approach.clone(), pIndex === 0 ? 0 : 1, {
                    feed: plungeRate,
                    helical: false
                });

                // Emit lead-in, <= 90° helical cut segments, and lead-out.
                for (const seg of pass.segments) {
                    if (arcEnabled) {
                        const relCenter = newPoint(
                            seg.center.x - seg.start.x,
                            seg.center.y - seg.start.y,
                            0
                        );
                        // Preserve intermediate linearized samples for preview and animation
                        // while letting export.js skip them (emit = -1).
                        for (let k = 0; k < seg.points.length - 1; k++) {
                            camOut(seg.points[k].clone(), -1, {
                                feed: effectiveFeed,
                                helical: true,
                                thread: seg.thread
                            });
                        }
                        camOut(seg.end.clone(), seg.clockwise ? 2 : 3, {
                            center: relCenter,
                            feed: effectiveFeed,
                            helical: true,
                            thread: seg.thread
                        });
                    } else {
                        for (const pt of seg.points) {
                            camOut(pt.clone(), 1, {
                                feed: effectiveFeed,
                                helical: true,
                                thread: seg.thread
                            });
                        }
                    }
                }

                currentPoint = pass.exitPoint.clone();
            }

            // Retract straight up along the safe centerline / clearance axis before moving on.
            newLayer();
            camOut(currentPoint.clone().setZ(Math.max(zSafe, currentPoint.z)), 0, {
                feed: baseFeed
            });
            doneCount++;
            progress(doneCount / Math.max(1, totalJobs), 'Preparing thread paths');
        }
    }
}
