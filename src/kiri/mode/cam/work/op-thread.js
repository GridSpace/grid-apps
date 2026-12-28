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
 * Build one complete thread pass (approach point, <= 90° tangential helical
 * lead-in segments, <= 90° helical cut segments, and <= 90° tangential helical
 * lead-out segments).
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

    // Split any helical arc (including 180° lead-in/lead-out semicircles) into
    // <= 90° quadrant chunks so every emitted G2/G3 stays controller-compatible.
    const appendSplitArcSegments = ({
        kind,
        arcCenterX,
        arcCenterY,
        radius,
        arcStartAngle,
        arcEndAngle,
        segZStart,
        segZEnd,
        arcClockwise,
        isHelix,
        isLead,
        exactStartPoint,
        exactEndPoint
    }) => {
        const signedSweep = arcEndAngle - arcStartAngle;
        const chunkCount = Math.max(1, Math.ceil(Math.abs(signedSweep) / MAX_ARC_SWEEP));
        let currentAngle = arcStartAngle;
        let currentZ = segZStart;

        for (let i = 1; i <= chunkCount; i++) {
            const frac = i / chunkCount;
            const nextAngle = i === chunkCount ? arcEndAngle : arcStartAngle + signedSweep * frac;
            const nextZ = i === chunkCount ? segZEnd : segZStart + (segZEnd - segZStart) * frac;
            const segStart = i === 1
                ? exactStartPoint.clone()
                : newPoint(
                    arcCenterX + Math.cos(currentAngle) * radius,
                    arcCenterY + Math.sin(currentAngle) * radius,
                    currentZ
                );
            const segEnd = i === chunkCount
                ? exactEndPoint.clone()
                : newPoint(
                    arcCenterX + Math.cos(nextAngle) * radius,
                    arcCenterY + Math.sin(nextAngle) * radius,
                    nextZ
                );

            segments.push({
                kind,
                start: segStart,
                end: segEnd,
                center: { x: arcCenterX, y: arcCenterY },
                radius,
                clockwise: arcClockwise,
                startAngle: currentAngle,
                endAngle: nextAngle,
                pitch,
                points: sampleHelicalArc({
                    centerX: arcCenterX,
                    centerY: arcCenterY,
                    radius,
                    startAngle: currentAngle,
                    endAngle: nextAngle,
                    zStart: currentZ,
                    zEnd: nextZ
                }),
                thread: {
                    featureId,
                    isHelix,
                    isLead,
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
                    clockwise: arcClockwise,
                    bottomUp
                }
            });

            currentAngle = nextAngle;
            currentZ = nextZ;
        }
    };

    // 1. Tangential helical lead-in semicircle (180° split into two 90° arcs).
    const leadInClockwise = interior ? clockwise : !clockwise;
    const leadInDirSign = leadInClockwise ? -1 : 1;
    const leadInMidRadius = interior ? pathRadius / 2 : (pathRadius + clearRadius) / 2;
    const leadInRadius = interior ? pathRadius / 2 : (clearRadius - pathRadius) / 2;
    const leadInCenterX = centerX + cosStart * leadInMidRadius;
    const leadInCenterY = centerY + sinStart * leadInMidRadius;
    const leadInStartAngle = interior ? startAngle + Math.PI : startAngle;
    const leadInEndAngle = leadInStartAngle + leadInDirSign * Math.PI;
    appendSplitArcSegments({
        kind: 'lead-in',
        arcCenterX: leadInCenterX,
        arcCenterY: leadInCenterY,
        radius: leadInRadius,
        arcStartAngle: leadInStartAngle,
        arcEndAngle: leadInEndAngle,
        segZStart: zApproach,
        segZEnd: zHelixStart,
        arcClockwise: leadInClockwise,
        isHelix: false,
        isLead: true,
        exactStartPoint: approach,
        exactEndPoint: helixStartPoint
    });

    // 2. Cutting helix split into <= 90° arc segments.
    appendSplitArcSegments({
        kind: 'helix',
        arcCenterX: centerX,
        arcCenterY: centerY,
        radius: pathRadius,
        arcStartAngle: startAngle,
        arcEndAngle: endAngle,
        segZStart: zHelixStart,
        segZEnd: zHelixEnd,
        arcClockwise: clockwise,
        isHelix: true,
        isLead: false,
        exactStartPoint: helixStartPoint,
        exactEndPoint: helixEndPoint
    });

    // 3. Tangential helical lead-out semicircle (180° mirror at endAngle, split into two 90° arcs).
    const leadOutClockwise = interior ? clockwise : !clockwise;
    const leadOutDirSign = leadOutClockwise ? -1 : 1;
    const leadOutMidRadius = interior ? pathRadius / 2 : (pathRadius + clearRadius) / 2;
    const leadOutRadius = interior ? pathRadius / 2 : (clearRadius - pathRadius) / 2;
    const leadOutCenterX = centerX + cosEnd * leadOutMidRadius;
    const leadOutCenterY = centerY + sinEnd * leadOutMidRadius;
    const leadOutStartAngle = interior ? endAngle : endAngle + Math.PI;
    const leadOutEndAngle = leadOutStartAngle + leadOutDirSign * Math.PI;
    appendSplitArcSegments({
        kind: 'lead-out',
        arcCenterX: leadOutCenterX,
        arcCenterY: leadOutCenterY,
        radius: leadOutRadius,
        arcStartAngle: leadOutStartAngle,
        arcEndAngle: leadOutEndAngle,
        segZStart: zHelixEnd,
        segZEnd: zExit,
        arcClockwise: leadOutClockwise,
        isHelix: false,
        isLead: true,
        exactStartPoint: helixEndPoint,
        exactEndPoint: exitPoint
    });

    return { approach, segments, exitPoint };
}

/**
 * Compute axial cutting zones for single-point or multi-form threadmills.
 *
 * - Single-point (`teeth === 1`): one continuous zone across [zFloor, zCeiling].
 * - Multi-form (`teeth > 1`):
 *     - Tool zero (z = 0) is always at the bottom tooth, so teeth span upward
 *       across [z, z + teeth * pitch] regardless of cutting direction.
 *     - If `totalHeight <= teeth * pitch`, one full 360° turn advances by `pitch`.
 *     - If deeper, steps axially by an integer number of pitches
 *       `Math.max(1, teeth - 1) * pitch` so adjacent zones stay in exact phase
 *       while covering the full [zFloor, zCeiling] range without cutting air above zCeiling.
 *
 * @param {object} params
 * @param {number} [params.dzLead] - Optional C¹-matched axial lead-in/lead-out height
 * @returns {Array<{ zApproach: number, zHelixStart: number, zHelixEnd: number, zExit: number }>}
 */
export function computeAxialZones({ zFloor, zCeiling, pitch, teeth, bottomUp, dzLead }) {
    const span = zCeiling - zFloor;
    const zSign = bottomUp ? 1 : -1;
    const defaultDzLead = Math.min(pitch / 4, Math.max(0.02, span / 4));
    const requestedDzLead = (Number.isFinite(dzLead) && dzLead > 0) ? dzLead : defaultDzLead;
    const zones = [];

    if (teeth <= 1) {
        const leadZ = Math.min(requestedDzLead, span / 4);
        if (bottomUp) {
            zones.push({
                zApproach: zFloor,
                zHelixStart: zFloor + leadZ,
                zHelixEnd: zCeiling - leadZ,
                zExit: zCeiling
            });
        } else {
            zones.push({
                zApproach: zCeiling,
                zHelixStart: zCeiling - leadZ,
                zHelixEnd: zFloor + leadZ,
                zExit: zFloor
            });
        }
        return zones;
    }

    // Multi-form cutters always advance by exactly one pitch per 360° cutting turn.
    const bandLength = teeth * pitch;
    const leadZ = Math.min(requestedDzLead, Math.max(0.02, pitch / 2));
    const zoneBases = [];

    if (span <= bandLength + 1e-4) {
        // One revolution spans the entire thread depth; keep bottom tip >= zFloor.
        zoneBases.push(zFloor + (bottomUp ? leadZ : pitch + leadZ));
    } else {
        const stepPitches = Math.max(1, teeth - 1);
        const stepZ = stepPitches * pitch;
        if (bottomUp) {
            for (let z = zFloor + leadZ; z + pitch <= zCeiling + 1e-4; z += stepZ) {
                zoneBases.push(z);
                if (z + bandLength >= zCeiling - 1e-4) break;
            }
        } else {
            // Anchor lowest top-down zone so its exit touches zFloor while remaining in exact
            // integer-pitch phase, then step upward so Zone 0's top tooth engages zCeiling
            // without cutting air above it.
            const zMinStart = zFloor + pitch + leadZ;
            const targetTopStart = zCeiling - (teeth - 1) * pitch;
            const totalPitches = Math.max(0, Math.ceil((targetTopStart - zMinStart - 1e-4) / pitch));
            const zTopStart = zMinStart + totalPitches * pitch;
            for (let z = zTopStart; z > zMinStart + 1e-4; z -= stepZ) {
                zoneBases.push(z);
            }
            zoneBases.push(zMinStart);
        }
        if (!zoneBases.length) {
            zoneBases.push(zFloor + (bottomUp ? leadZ : pitch + leadZ));
        }
    }

    for (const zHelixStart of zoneBases) {
        const zHelixEnd = zHelixStart + zSign * pitch;
        const zApproach = Math.max(zFloor, zHelixStart - zSign * leadZ);
        const zExit = Math.max(zFloor, zHelixEnd + zSign * leadZ);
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
        const entries = rawSelection.faces ? rawSelection.faces : rawSelection;
        if (!Array.isArray(entries) || !entries.length) {
            // Only warn when no widget in the entire op has selected cylinders, avoiding
            // spurious alerts on unrelated parts in multi-widget jobs.
            const hasAnyWidgetSelection = Object.values(op.cylinders || {}).some(entry => {
                const list = entry?.faces ? entry.faces : entry;
                if (!Array.isArray(list) || !list.length) return false;
                return list.some(item =>
                    item && typeof item === 'object' && Number.isFinite(item.diam)
                        ? item.selected !== false
                        : (typeof item === 'number' || (typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))))
                );
            });
            if (!hasAnyWidgetSelection) {
                warn('no cylinders selected for threading');
            }
            return;
        }

        // Accept both slice-based cylinder descriptor objects (preferred, immune to
        // mesh tessellation imperfections) and legacy numeric face IDs (backwards
        // compatible with older .kmz workspaces and face-based tests).
        const resolvedCylinders = [];
        for (const entry of entries) {
            if (entry && typeof entry === 'object' && Number.isFinite(entry.diam)) {
                if (entry.selected === false) {
                    continue;
                }
                const interior = entry.interior !== false;
                const depth = Math.max(0, Number(entry.depth || 0));
                const zmax = Number(entry.z);
                const zmin = zmax - depth;
                const center = newPoint(Number(entry.x), Number(entry.y), zmax - depth / 2);
                const featureKey = `${interior ? 'I' : 'E'}:${center.x.toFixed(3)},${center.y.toFixed(3)},${zmax.toFixed(3)}`;
                resolvedCylinders.push({ zmin, zmax, diam: Number(entry.diam), center, interior, featureKey });
            } else if (typeof entry === 'number' || (typeof entry === 'string' && entry.trim() !== '' && Number.isFinite(Number(entry)))) {
                const faceId = Number(entry);
                try {
                    const cyl = cylinder_poly_find(widget, faceId);
                    resolvedCylinders.push({ ...cyl, featureKey: String(faceId) });
                } catch (error) {
                    warn(`skipped invalid cylinder face ${faceId}: ${error}`);
                }
            }
        }

        if (!resolvedCylinders.length) {
            const hasAnyWidgetSelection = Object.values(op.cylinders || {}).some(entry => {
                const list = entry?.faces ? entry.faces : entry;
                if (!Array.isArray(list) || !list.length) return false;
                return list.some(item =>
                    item && typeof item === 'object' && Number.isFinite(item.diam)
                        ? item.selected !== false
                        : (typeof item === 'number' || (typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))))
                );
            });
            if (!hasAnyWidgetSelection) {
                warn('no cylinders selected for threading');
            }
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

        for (let i = 0; i < resolvedCylinders.length; i++) {
            const cylinder = resolvedCylinders[i];
            const { zmin, zmax, diam: wallDiam, center, interior, featureKey } = cylinder;
            const spec = resolveThreadSpec(op, interior, tool);
            const { preset, pitch, radialDepth } = spec;

            if (!Number.isFinite(pitch) || pitch <= 0) {
                warn(`skipped cylinder ${i + 1}: thread pitch must be > 0`);
                continue;
            }

            // Non-blocking warning if the cutter's included tooth angle does not match the thread spec.
            if (tool.isThreadMill() && Math.abs(tool.threadAngle() - spec.angle) > 0.5) {
                warn(`tool thread angle (${tool.threadAngle().toFixed(1)}°) mismatches thread angle (${spec.angle.toFixed(1)}°) on cylinder ${i + 1}`);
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

            // Safety guard: verify the modeled cylinder diameter matches the selected preset.
            if (preset) {
                const diamTolerance = Math.max(0.5, pitch * 0.75);
                if (interior) {
                    if (op.refDiam === 'major') {
                        if (Math.abs(wallDiam - preset.major) > diamTolerance) {
                            warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: does not match ${preset.name} major Ø${preset.major.toFixed(2)} mm`);
                            continue;
                        }
                    } else {
                        const minExpected = Math.min(preset.tapDrill, preset.minorInternal);
                        const maxExpected = Math.max(preset.tapDrill, preset.minorInternal);
                        if (wallDiam < minExpected - diamTolerance || wallDiam > maxExpected + diamTolerance) {
                            warn(`skipped internal hole Ø${wallDiam.toFixed(2)} mm: does not match ${preset.name} tap-drill Ø${preset.tapDrill.toFixed(2)} mm`);
                            continue;
                        }
                    }
                } else if (Math.abs(wallDiam - preset.major) > diamTolerance) {
                    warn(`skipped external boss Ø${wallDiam.toFixed(2)} mm: does not match ${preset.name} major Ø${preset.major.toFixed(2)} mm`);
                    continue;
                }
            }

            // Safety guard: radial engagement must fit within the cutter's tooth-to-neck clearance
            // so the non-cutting neck does not rub or crash into the crest of the thread.
            if (tool.isThreadMill()) {
                const maxRadialToothDepth = toolRadius - tool.neckDiameter() / 2;
                if (totalCutDepth > maxRadialToothDepth + CLEARANCE_MARGIN) {
                    warn(`skipped cylinder ${i + 1}: radial cut depth (${totalCutDepth.toFixed(3)} mm) exceeds tool tooth-to-neck clearance (${maxRadialToothDepth.toFixed(3)} mm)`);
                    continue;
                }
            }

            // Compute Z bounds with topOffset, explicit threadDepth, bottomClear, thru,
            // global state.zTop (including indexed mode), and global state.zBottom clamp.
            const topOffset = Number(op.topOffset || 0);
            const explicitDepth = Number(op.threadDepth || 0);
            const bottomClear = Math.max(0, Number(op.bottomClear ?? 0));
            const thru = Math.max(0, Number(op.thru || 0));
            const effectiveBottomClear = thru > 0 ? 0 : bottomClear;
            const rawFloor = zmin + effectiveBottomClear - thru;
            const clampedBaseFloor = (Number.isFinite(state.zBottom) && state.zBottom > 0)
                ? Math.max(rawFloor, state.zBottom)
                : rawFloor;
            const effectiveZTop = Number.isFinite(state.zTop)
                ? state.zTop
                : (state.isIndexed ? stock.z / 2 : stock.z);

            const zCeiling = (op.fromTop ? effectiveZTop : zmax) + topOffset;
            let zFloor;
            if (explicitDepth > 0) {
                zFloor = Math.max(clampedBaseFloor, zCeiling - explicitDepth);
            } else {
                zFloor = clampedBaseFloor;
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

            // External clearance places the inner cutter edge at least max(pitch, 1 mm) outside the boss OD.
            const clearRadius = wallRadius + toolRadius + Math.max(pitch, 1.0);
            const zSign = bottomUp ? 1 : -1;
            const indexedAngle = (state.isIndexed && Number.isFinite(state.axisIndex))
                ? -state.axisIndex
                : undefined;

            // Match each lead-in/lead-out semicircle's 3D helix slope to the cutting helix slope:
            //   leadSlope = dzLead / (PI * leadRadius) == helixSlope = pitch / (2 * PI * pathRadius)
            //   => dzLead = (leadRadius / (2 * pathRadius)) * pitch
            const computeLeadZ = (pathRadius) => {
                const leadRadius = interior ? pathRadius / 2 : (clearRadius - pathRadius) / 2;
                return (leadRadius / (2 * pathRadius)) * pitch;
            };

            // Precompute final-pass centerline radius to anchor multi-form zone bounds so
            // no pass has its matched lead-out clipped at zFloor.
            const finalCutRadius = interior
                ? startRadius + totalCutDepth
                : startRadius - totalCutDepth;
            const finalPathRadius = interior
                ? finalCutRadius - toolRadius
                : finalCutRadius + toolRadius;
            const finalPassDzLead = finalPathRadius > 0.01 ? computeLeadZ(finalPathRadius) : pitch / 4;

            const baseZones = toothCount > 1
                ? computeAxialZones({
                    zFloor,
                    zCeiling,
                    pitch,
                    teeth: toothCount,
                    bottomUp,
                    dzLead: finalPassDzLead
                })
                : [null];

            const featureId = `${widget.id}:${featureKey}`;
            const jobPasses = [];

            for (const zone of baseZones) {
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

                    const passDzLead = computeLeadZ(pathRadius);
                    let passZone;
                    if (toothCount <= 1) {
                        passZone = computeAxialZones({
                            zFloor,
                            zCeiling,
                            pitch,
                            teeth: toothCount,
                            bottomUp,
                            dzLead: passDzLead
                        })[0];
                    } else {
                        // Keep multi-form zHelixStart/zHelixEnd phase-locked across passes while
                        // matching each pass's exact C¹ lead-in/lead-out axial height.
                        const clampedPassDzLead = Math.min(passDzLead, Math.max(0.02, pitch / 2));
                        passZone = {
                            zApproach: Math.max(zFloor, zone.zHelixStart - zSign * clampedPassDzLead),
                            zHelixStart: zone.zHelixStart,
                            zHelixEnd: zone.zHelixEnd,
                            zExit: Math.max(zFloor, zone.zHelixEnd + zSign * clampedPassDzLead)
                        };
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
                        zApproach: passZone.zApproach,
                        zHelixStart: passZone.zHelixStart,
                        zHelixEnd: passZone.zHelixEnd,
                        zExit: passZone.zExit,
                        clockwise,
                        bottomUp,
                        startAngle: 0
                    });

                    // Propagate 4th-axis rotary angle onto every emitted thread point when indexed.
                    if (indexedAngle !== undefined) {
                        passData.approach.setA(indexedAngle);
                        passData.exitPoint.setA(indexedAngle);
                        for (const seg of passData.segments) {
                            seg.start.setA(indexedAngle);
                            seg.end.setA(indexedAngle);
                            for (const pt of seg.points) {
                                pt.setA(indexedAngle);
                            }
                        }
                    }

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

            progress((i + 1) / resolvedCylinders.length, 'Thread milling');
        }

        const slice = newSlice(0);
        slice.camTrace = { tool: op.tool, rate: op.feed, plunge: op.rate };
        slice.camLines = previewPolys;
        slice
            .output()
            .setLayer(state.layername || 'Thread', { face: color, line: color })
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
        const { op, state } = this;
        // Bail out before setting tool or clearing travel bounds when no cylinders passed validation.
        if (!this.threadJobs.length) {
            return;
        }
        const baseFeed = op.feed || 400;
        const plungeRate = op.rate || Math.min(baseFeed, 200);
        // Convert work-space zSafe into widget coordinates so camOut does not add wmz twice.
        const safeRetractZ = typeof ops.toWidgetCoords === 'function'
            ? ops.toWidgetCoords(newPoint(0, 0, zSafe)).z
            : zSafe;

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

                // External bosses always retract up-and-over to zSafe between passes so rapid
                // XY moves never cross or crash through the boss wall. Internal holes stay on
                // the clear centerline and feed vertically at plungeRate using controlled G1.
                if (pIndex === 0 || !job.interior) {
                    if (pIndex > 0) {
                        newLayer();
                        // Retract vertically to safe Z along the clearance axis first so
                        // prepare.js's short-move "over before descend" rule never rapids
                        // horizontally across the boss below its top face.
                        camOut(currentPoint.clone().setZ(Math.max(safeRetractZ, currentPoint.z)), 0, {
                            feed: baseFeed
                        });
                        newLayer();
                    }
                    setNextIsMove(true);
                    camOut(approach.clone(), 0, {
                        feed: plungeRate,
                        helical: false
                    });
                } else {
                    newLayer();
                    camOut(approach.clone(), 1, {
                        feed: plungeRate,
                        helical: false
                    });
                }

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
            camOut(currentPoint.clone().setZ(Math.max(safeRetractZ, currentPoint.z)), 0, {
                feed: baseFeed
            });
            doneCount++;
            progress(doneCount / Math.max(1, totalJobs), 'Preparing thread paths');
        }
    }
}
