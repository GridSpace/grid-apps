/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Shared 3D radial (concentric and spiral) contour toolpath generator.
 *
 * Centralizes loop generation, subdivision, clipping, slope filtering, and
 * slice emission so both WebGPU and CPU paths in `topo3.js` share a single
 * implementation without duplicating code or modifying `src/geo/`.
 */

import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { polygons as POLY } from '../../../../geo/polygons.js';
import { spiralizeLoops } from './spiral.js';

const RAD2DEG = 180 / Math.PI;

/**
 * Build ordered 2D radial contour loops (inner-to-outer) from `clipTo`.
 *
 * When `shape === 'spiral'`, chains safe concentric offset loops into smooth
 * continuous outward spirals via `spiralizeLoops`.
 *
 * @param {Polygon[]} clipTo - Boundary polygons to inset from
 * @param {number} toolStep - Radial stepover distance
 * @param {string} shape - `'concentric'` or `'spiral'`
 * @returns {Polygon[]}
 */
export function buildRadialLoops(clipTo, toolStep, shape) {
    if (!clipTo || !clipTo.length || toolStep <= 0) {
        return [];
    }

    let offsetLoops = [];
    POLY.offset(clipTo, -toolStep, {
        count: 999,
        outs: offsetLoops,
        flat: true,
        z: 0,
        minArea: 0.01
    });

    // Order innermost-to-outermost to reduce tool deflection and vibration
    let loops = [];
    for (let i = offsetLoops.length - 1; i >= 0; i--) {
        loops.push(offsetLoops[i].clone(true));
    }
    // Include outer boundary itself as the final finishing pass
    for (let poly of clipTo) {
        loops.push(poly.clone(true));
    }
    loops = POLY.flatten(loops, [], true);

    let normalizedShape = (shape || 'concentric').toLowerCase();
    if (normalizedShape === 'spiral') {
        return spiralizeLoops(loops, {
            stepOver: toolStep,
            boundary: clipTo,
            maxSampleStep: Math.min(toolStep * 0.5, 1.0)
        });
    }

    return loops;
}

/**
 * Subdivide a 2D polygon's edges so adjacent sample points are separated by
 * no more than `step` workspace units (preserving accurate 3D Z sampling).
 *
 * @param {Polygon} poly - Source 2D polygon or polyline
 * @param {number} step - Maximum spacing between samples
 * @returns {{ x: number, y: number }[]}
 */
export function subdivideLoop2D(poly, step) {
    let points = poly.points;
    let pointCount = points.length;
    if (pointCount < 2) {
        return [];
    }

    let samples = [];
    let isOpen = poly.isOpen();
    let segLimit = isOpen ? pointCount - 1 : pointCount;

    for (let i = 0; i < segLimit; i++) {
        let p1 = points[i];
        let p2 = points[(i + 1) % pointCount];
        let segLen = p1.distTo2D(p2);

        if (step > 0 && segLen > step) {
            let divisions = Math.ceil(segLen / step);
            for (let j = 0; j < divisions; j++) {
                let frac = j / divisions;
                samples.push({
                    x: p1.x + (p2.x - p1.x) * frac,
                    y: p1.y + (p2.y - p1.y) * frac
                });
            }
        } else {
            samples.push({ x: p1.x, y: p1.y });
        }
    }

    // Include terminal vertex for open polylines (closed loops wrap back in caller)
    if (isOpen && pointCount > 0) {
        let lastPt = points[pointCount - 1];
        samples.push({ x: lastPt.x, y: lastPt.y });
    }

    return samples;
}

/**
 * Check local 2D terrain flatness around `(x, y)` using orthogonal +/- `delta`
 * probes. Along concentric arcs, consecutive points can have tiny `dz` even on
 * steep slopes, so checking orthogonal neighbors avoids erroneously dropping
 * sloped regions when `curvesOnly` is enabled.
 *
 * @param {number} x - Sample X coordinate
 * @param {number} y - Sample Y coordinate
 * @param {number} delta - Probe offset distance
 * @param {number} slopeFlatness - Minimum height delta representing slope
 * @param {function(number, number): number} probeSurfaceSlope - Surface height lookup
 * @returns {boolean} True if local neighborhood is flat
 */
function isNeighborhoodFlat(x, y, delta, slopeFlatness, probeSurfaceSlope) {
    let zCenter = probeSurfaceSlope(x, y);
    let zPlusX = probeSurfaceSlope(x + delta, y);
    let zMinusX = probeSurfaceSlope(x - delta, y);
    let zPlusY = probeSurfaceSlope(x, y + delta);
    let zMinusY = probeSurfaceSlope(x, y - delta);
    return (
        Math.abs(zPlusX - zCenter) < slopeFlatness &&
        Math.abs(zMinusX - zCenter) < slopeFlatness &&
        Math.abs(zPlusY - zCenter) < slopeFlatness &&
        Math.abs(zMinusY - zCenter) < slopeFlatness
    );
}

/**
 * Unified radial path emitter shared by both WebGPU and CPU paths.
 *
 * Handles boundary-clipping rotation (so closed concentric loops never bridge
 * across out-of-bounds gaps with straight chords), optional `curvesOnly` /
 * `maxangle` filtering, and per-revolution preview chunking for spirals.
 *
 * @param {object} params
 * @param {Array<{ points: Array<{x:number,y:number,z:number,inClip:boolean}>, isOpen: boolean, resampleN?: number }>} params.evaluatedPaths
 * @param {boolean} params.isConcentric - True for discrete concentric loops; false for continuous spirals
 * @param {boolean} params.curvesOnly - Filter out flat areas when true
 * @param {number} params.maxangle - Max allowed slope angle in degrees when `curvesOnly` is true
 * @param {number} params.resolution - Grid resolution (scales slope probe offset)
 * @param {number} params.leave - Stock-to-leave Z offset added to every emitted point
 * @param {function(number, number): number} params.probeSurfaceSlope - Surface height probe for `curvesOnly`
 * @returns {Slice[]}
 */
export function traceRadialPaths(params) {
    let {
        evaluatedPaths,
        isConcentric,
        curvesOnly,
        maxangle,
        resolution,
        leave = 0,
        probeSurfaceSlope
    } = params;

    let slopeDelta = Math.max((resolution || 0.05) * 2, 0.05);
    let slopeFlatness = Math.max(slopeDelta * 0.05, 0.002);

    let allSegments = [];

    for (let loopIdx = 0; loopIdx < evaluatedPaths.length; loopIdx++) {
        let entry = evaluatedPaths[loopIdx];
        let evaluated = entry.points;
        if (evaluated.length < 2) continue;

        let hasOut = evaluated.some(pt => !pt.inClip);
        let shouldClose = !entry.isOpen && !hasOut && !curvesOnly;

        // If a closed concentric loop crosses outside bounds, rotate it to start on an
        // out-of-clip sample so emitted open segments stay cleanly split at the boundary.
        let ordered = evaluated;
        if (hasOut && !entry.isOpen) {
            let firstOutIdx = evaluated.findIndex(pt => !pt.inClip);
            ordered = [ ...evaluated.slice(firstOutIdx), ...evaluated.slice(0, firstOutIdx) ];
        }

        let activePoly = null;
        let lastEmitted = shouldClose
            ? newPoint(
                ordered[ordered.length - 1].x,
                ordered[ordered.length - 1].y,
                ordered[ordered.length - 1].z + leave
            )
            : null;

        let flushActive = () => {
            if (activePoly && activePoly.points.length > 1) {
                activePoly.loopIndex = loopIdx;
                if (entry.resampleN) {
                    activePoly.resampleN = entry.resampleN;
                }
                allSegments.push(activePoly);
            }
            activePoly = null;
        };

        for (let pt of ordered) {
            if (!pt.inClip) {
                flushActive();
                lastEmitted = null;
                continue;
            }

            let worldZ = pt.z + leave;
            let currentPt = newPoint(pt.x, pt.y, worldZ);

            if (curvesOnly && lastEmitted) {
                let dz = worldZ - lastEmitted.z;
                let dv = lastEmitted.distTo2D(currentPt);
                let localFlat = Math.abs(dz) < slopeFlatness &&
                    probeSurfaceSlope &&
                    isNeighborhoodFlat(pt.x, pt.y, slopeDelta, slopeFlatness, probeSurfaceSlope);

                if (localFlat) {
                    flushActive();
                    lastEmitted = currentPt;
                    continue;
                }

                let slopeAngle = Math.atan2(Math.abs(dz), dv) * RAD2DEG;
                if (slopeAngle > maxangle) {
                    flushActive();
                }
            }

            if (!activePoly) {
                activePoly = newPolygon();
                if (!shouldClose) {
                    activePoly.setOpen();
                }
            }
            activePoly.push(currentPt);
            lastEmitted = currentPt;
        }

        flushActive();
    }

    if (!allSegments.length) {
        return [];
    }

    let slices = [];

    if (isConcentric) {
        // Group segments by originating concentric loop index (innermost to outermost)
        let grouped = [];
        for (let seg of allSegments) {
            let groupIdx = seg.loopIndex ?? 0;
            if (!grouped[groupIdx]) {
                grouped[groupIdx] = [];
            }
            grouped[groupIdx].push(seg);
        }
        let sliceIdx = 0;
        for (let group of grouped) {
            if (group && group.length) {
                let slice = newSlice(sliceIdx++);
                slice.camLines = group;
                slices.push(slice);
            }
        }
    } else {
        // Spiral mode: split each continuous spiral into per-revolution slices for clean
        // step-by-step preview visualization, tagged with `spiralId` so OpContour.prepare()
        // stitches them back into a single uninterrupted toolpath.
        let sliceIdx = 0;
        for (let segIdx = 0; segIdx < allSegments.length; segIdx++) {
            let seg = allSegments[segIdx];
            let chunkSize = seg.resampleN || 100;
            let pts = seg.points;
            let ptsCount = pts.length;
            if (ptsCount <= chunkSize || seg.isClosed()) {
                let slice = newSlice(sliceIdx++);
                seg.spiralId = segIdx;
                slice.camLines = [ seg ];
                slices.push(slice);
                continue;
            }
            for (let i = 0; i < ptsCount; i += chunkSize) {
                // Overlap by 1 vertex with previous chunk so stitch deduplication joins cleanly
                let startIdx = Math.max(0, i - 1);
                let endIdx = Math.min(ptsCount, i + chunkSize);
                if (endIdx - startIdx < 2) continue;
                let chunkPoly = newPolygon(pts.slice(startIdx, endIdx)).setOpen();
                chunkPoly.spiralId = segIdx;
                let slice = newSlice(sliceIdx++);
                slice.camLines = [ chunkPoly ];
                slices.push(slice);
            }
        }
    }

    return slices;
}

/**
 * Generate radial contour slices using WebGPU tracing directly (preserving
 * GPU tool-compensated Z heights without a CPU heightmap round-trip).
 *
 * @param {object} params
 * @returns {Promise<{ slices: Slice[], coastline: Polygon[] }>}
 */
export async function generateRadialGPU(params) {
    let {
        gpu,
        wbounds,
        terrain,
        resolution,
        density,
        clipTo,
        clipTab,
        tabHeight,
        zBottom,
        clampBottom,
        zFloor,
        toolStep,
        shape,
        leave,
        curvesOnly,
        maxangle,
        inClip,
        onupdate
    } = params;

    let normalizedShape = (shape || 'concentric').toLowerCase();
    let isConcentric = normalizedShape === 'concentric';
    let sampleStep = resolution * density;

    let loops = buildRadialLoops(clipTo, toolStep, normalizedShape);
    if (!loops.length) {
        return { slices: [], coastline: [] };
    }

    // Prepare 2D Float32Array tracing paths for WebGPU
    let gpuPaths = [];
    let loopMeta = [];
    for (let loop of loops) {
        let samples = subdivideLoop2D(loop, sampleStep);
        if (samples.length < 2) continue;
        let flatCoords = new Float32Array(samples.length * 2);
        for (let i = 0; i < samples.length; i++) {
            flatCoords[i * 2] = samples[i].x;
            flatCoords[i * 2 + 1] = samples[i].y;
        }
        gpuPaths.push(flatCoords);
        loopMeta.push({ isOpen: loop.isOpen(), resampleN: loop.resampleN });
    }

    if (!gpuPaths.length) {
        return { slices: [], coastline: [] };
    }

    let output = await gpu.generateToolpaths({
        paths: gpuPaths,
        step: sampleStep,
        zFloor,
        onProgress(pct) {
            if (onupdate) onupdate(pct / 100, 100);
        }
    });

    // Generate coastline perimeter path for safe tip-to-tip travel routing (matches planar WebGPU)
    let coastPaths = POLY.flatten(clipTo).map(poly => {
        let points = poly.points.map(point => point.clone());
        if (points.length) points.push(points[0]);
        return points.map(p => [ p.x, p.y ]).flat().toFloat32();
    });
    let coastOutput = await gpu.generateToolpaths({
        paths: coastPaths,
        step: 1,
        zFloor: zBottom
    });
    let coastline = coastOutput.paths.map(arr => {
        let poly = newPolygon().fromArray([ 0, ...arr ]);
        if (poly.length > 1 && poly.first().isEqual2D(poly.last())) {
            poly.points.pop();
        }
        return poly;
    });

    // Build fast terrain Z lookup directly from GPU rasterized grid for curvesOnly slope probes
    let { gridWidth, positions } = terrain;
    let gridHeight = Math.ceil((wbounds.max.y - wbounds.min.y) / resolution) + 1;
    let probeTerrainZ = (px, py) => {
        let gx = Math.round((px - wbounds.min.x) / resolution);
        let gy = Math.round((py - wbounds.min.y) / resolution);
        if (gx < 0 || gx >= gridWidth || gy < 0 || gy >= gridHeight) {
            return zBottom;
        }
        let val = positions[gy * gridWidth + gx];
        return (val === undefined || val <= -1e9) ? zBottom : val;
    };

    let checkPt = newPoint(0, 0);
    let evaluatedPaths = [];
    let epsilon = 1e-4;

    for (let i = 0; i < output.paths.length; i++) {
        let pathXYZ = output.paths[i];
        let meta = loopMeta[i] || { isOpen: false };
        let evaluated = [];

        for (let j = 0; j < pathXYZ.length; j += 3) {
            let px = pathXYZ[j];
            let py = pathXYZ[j + 1];
            let pz = pathXYZ[j + 2];
            checkPt.x = px;
            checkPt.y = py;

            let insideBounds = !clipTo || inClip(clipTo, undefined, checkPt);
            if (!insideBounds || pz < zFloor + epsilon) {
                evaluated.push({ x: px, y: py, z: zBottom, inClip: false });
                continue;
            }
            if (clampBottom && zBottom !== 0) {
                pz = Math.max(pz, zBottom);
            }
            if (clipTab && clipTab.length && pz < tabHeight && inClip(clipTab, pz, checkPt)) {
                pz = inClip.tabZ ?? pz;
            }
            evaluated.push({ x: px, y: py, z: pz, inClip: true });
        }

        evaluatedPaths.push({
            points: evaluated,
            isOpen: meta.isOpen,
            resampleN: meta.resampleN
        });
    }

    let slices = traceRadialPaths({
        evaluatedPaths,
        isConcentric,
        curvesOnly,
        maxangle,
        resolution,
        leave,
        probeSurfaceSlope: curvesOnly ? probeTerrainZ : null
    });

    return { slices, coastline };
}

/**
 * Generate radial contour slices on CPU using the existing `Probe` heightmap.
 *
 * @param {object} params
 * @returns {Slice[]}
 */
export function generateRadialCPU(params) {
    let {
        probe,
        clipTo,
        clipTab,
        tabHeight,
        resolution,
        density,
        toolStep,
        shape,
        leave,
        curvesOnly,
        maxangle,
        inClip,
        onupdate
    } = params;

    let normalizedShape = (shape || 'concentric').toLowerCase();
    let isConcentric = normalizedShape === 'concentric';
    let sampleStep = resolution * density;

    let loops = buildRadialLoops(clipTo, toolStep, normalizedShape);
    if (!loops.length) {
        return [];
    }

    let checkPt = newPoint(0, 0);
    let evaluatedPaths = [];
    let totalLoops = loops.length;

    for (let i = 0; i < totalLoops; i++) {
        let loop = loops[i];
        let samples = subdivideLoop2D(loop, sampleStep);
        if (samples.length < 2) continue;

        let evaluated = new Array(samples.length);
        for (let j = 0; j < samples.length; j++) {
            let sample = samples[j];
            checkPt.x = sample.x;
            checkPt.y = sample.y;

            if (clipTo && !inClip(clipTo, undefined, checkPt)) {
                evaluated[j] = { x: sample.x, y: sample.y, z: 0, inClip: false };
            } else {
                let toolZ = probe.toolAtXY(sample.x, sample.y);
                if (clipTab && clipTab.length && toolZ < tabHeight && inClip(clipTab, toolZ, checkPt)) {
                    toolZ = inClip.tabZ ?? toolZ;
                }
                evaluated[j] = { x: sample.x, y: sample.y, z: toolZ, inClip: true };
            }
        }

        evaluatedPaths.push({
            points: evaluated,
            isOpen: loop.isOpen(),
            resampleN: loop.resampleN
        });

        if (onupdate) {
            onupdate(i + 1, totalLoops, 'contour radial');
        }
    }

    return traceRadialPaths({
        evaluatedPaths,
        isConcentric,
        curvesOnly,
        maxangle,
        resolution,
        leave,
        probeSurfaceSlope: curvesOnly ? probe.zAtXY : null
    });
}
