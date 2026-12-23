/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Self-contained 2D loop spiralization helper for CAM operations.
 *
 * Converts nested concentric offset loops (produced by `POLY.offset`) into
 * smooth, continuous outward-expanding spiral toolpaths without modifying any
 * shared geometry modules in `src/geo/`.
 *
 * Design highlights for crisp corners and zero gouging:
 *   1. **Bidirectional corner-aligned projection**: Both `inner` and `outer`
 *      rings are rotated to start at a shared seam anchor and paired in both
 *      directions using strictly-monotonic clamped projection:
 *        - `outer → inner` captures every sharp **convex** corner apex.
 *        - `inner → outer` captures every sharp **concave** corner apex.
 *      Merging both sets monotonically eliminates beveled corners, vertical
 *      cliff spikes over concave walls, and backward foldback hooks.
 *   2. **Vertex-preserving subdivision**: Original polygon vertices are NEVER
 *      dropped or shifted by uniform arc-length resampling. Only edges longer
 *      than `maxEdgeStep` are subdivided for smooth spiral pitch, and the
 *      innermost/outermost finishing passes emit exact original vertices.
 *   3. **Safety validation & bifurcation chaining**: Every transition pair is
 *      validated against `stepOver * 4.0` (allowing sharp acute miter apices
 *      down to ~29°) and an optional `boundary` polygon set (including `.inner`
 *      holes), splitting unsafe transitions into separate sub-chains instead
 *      of gouging. Outer concentric rings above bifurcations (`childCount > 1`)
 *      still spiralize cleanly.
 */

import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { polygons as POLY } from '../../../../geo/polygons.js';

const BOUNDARY_TOLERANCE = 0.02;
const BOUNDARY_TOLERANCE_SQ = BOUNDARY_TOLERANCE * BOUNDARY_TOLERANCE;
const MIN_LOOP_AREA = 1e-6;
// Allows sharp acute corner miter distances (stepOver / sin(theta / 2)) down to ~29 degrees
const MAX_STEPOVER_RATIO = 4.0;
// Accommodates innermost triangles/small shapes with long individual edges
const FORWARD_ARC_FRACTION = 0.55;
// Tolerance for floating-point monotonicity checks when merging bidirectional pairs
const PAIR_MONO_EPS = 1e-5;
// Normalized arc-length deduplication threshold for coincident bidirectional pairs
const PAIR_DEDUP_EPS = 1e-6;
// Minimum spacing (fraction of maxEdgeStep) between non-vertex subdivision points
const SUBDIV_MIN_SPACING_RATIO = 0.45;
const ARC_EPS = 1e-9;

/**
 * Compute cumulative arc-length distances and total perimeter for a closed loop.
 *
 * @param {Point[]} points - Ordered loop vertices
 * @returns {{ cumulative: number[], perimeter: number }}
 */
function computeLoopArcLengths(points) {
    let pointCount = points.length;
    let cumulative = new Array(pointCount + 1);
    cumulative[0] = 0;
    let totalPerimeter = 0;
    for (let i = 0; i < pointCount; i++) {
        let startPt = points[i];
        let endPt = points[(i + 1) % pointCount];
        totalPerimeter += startPt.distTo2D(endPt);
        cumulative[i + 1] = totalPerimeter;
    }
    return { cumulative, perimeter: totalPerimeter };
}

/**
 * Find the arc-length position of the midpoint of the loop's longest edge so
 * spiral seams start on a straight span away from sharp corners.
 *
 * @param {Polygon} loop - Closed polygon
 * @returns {number} Arc-length offset along the loop
 */
function findLongestEdgeMidpointArc(loop) {
    let points = loop.points;
    let pointCount = points.length;
    if (pointCount < 2) return 0;

    let { cumulative } = computeLoopArcLengths(points);
    let longestLen = -1;
    let longestIdx = 0;
    for (let i = 0; i < pointCount; i++) {
        let segLen = cumulative[i + 1] - cumulative[i];
        if (segLen > longestLen) {
            longestLen = segLen;
            longestIdx = i;
        }
    }
    return cumulative[longestIdx] + longestLen * 0.5;
}

/**
 * Append edge `(segStart -> segEnd)` to `outPoints`, emitting `segStart`
 * verbatim (recording whether it is an original polygon vertex in
 * `isVertexFlags`) and optionally subdividing the edge evenly when its length
 * exceeds `maxEdgeStep`. Does NOT emit `segEnd` (the next edge emits it).
 *
 * @param {Point[]} outPoints - Destination array
 * @param {boolean[]} isVertexFlags - Parallel flag array marking original polygon vertices
 * @param {Point} segStart - Exact edge start vertex
 * @param {Point} segEnd - Exact edge end vertex
 * @param {number} maxEdgeStep - Max segment length (Infinity disables subdivision)
 * @param {boolean} [startIsVertex=true] - Whether `segStart` is an original polygon vertex
 */
function pushSubdividedEdge(outPoints, isVertexFlags, segStart, segEnd, maxEdgeStep, startIsVertex = true) {
    outPoints.push(segStart.clone());
    isVertexFlags.push(startIsVertex);
    if (!Number.isFinite(maxEdgeStep) || maxEdgeStep <= 0) {
        return;
    }
    let segLen = segStart.distTo2D(segEnd);
    if (segLen <= maxEdgeStep + ARC_EPS) {
        return;
    }
    let divisions = Math.ceil(segLen / maxEdgeStep);
    for (let k = 1; k < divisions; k++) {
        let frac = k / divisions;
        outPoints.push(newPoint(
            segStart.x + (segEnd.x - segStart.x) * frac,
            segStart.y + (segEnd.y - segStart.y) * frac,
            segStart.z + (segEnd.z - segStart.z) * frac
        ));
        isVertexFlags.push(false);
    }
}

/**
 * Walk a closed loop starting at `startArcPos`, keeping EVERY original vertex
 * verbatim (tracked via `isVertex`) and subdividing only edges longer than
 * `maxEdgeStep`.
 *
 * Passing `maxEdgeStep = Infinity` rotates the loop to start at `startArcPos`
 * with zero added interior points (used for crisp inner/outer finish passes).
 *
 * @param {Polygon} loop - Closed source polygon
 * @param {number} maxEdgeStep - Max allowed edge length (Infinity for exact vertices only)
 * @param {number} [startArcPos=0] - Arc-length start position along loop
 * @returns {{ points: Point[], isVertex: boolean[], cumulative: number[], perimeter: number }}
 */
function subdivideLoopPreservingVertices(loop, maxEdgeStep, startArcPos = 0) {
    let sourcePoints = loop.points;
    let pointCount = sourcePoints.length;
    let { cumulative: srcCum, perimeter: srcPerim } = computeLoopArcLengths(sourcePoints);

    if (pointCount === 0 || srcPerim <= ARC_EPS) {
        let fallback = pointCount > 0 ? sourcePoints[0].clone() : newPoint(0, 0, loop.getZ());
        return { points: [ fallback ], isVertex: [ pointCount > 0 ], cumulative: [ 0, 0 ], perimeter: 0 };
    }

    // Wrap startArcPos cleanly into [0, srcPerim)
    let wrappedStart = ((startArcPos % srcPerim) + srcPerim) % srcPerim;
    if (srcPerim - wrappedStart <= ARC_EPS) {
        wrappedStart = 0;
    }

    // Locate starting segment such that srcCum[startSegIdx] <= wrappedStart < srcCum[startSegIdx + 1]
    let startSegIdx = 0;
    while (startSegIdx < pointCount - 1 && srcCum[startSegIdx + 1] <= wrappedStart + ARC_EPS) {
        startSegIdx++;
    }

    let segStart = sourcePoints[startSegIdx];
    let segEnd = sourcePoints[(startSegIdx + 1) % pointCount];
    let segLen = srcCum[startSegIdx + 1] - srcCum[startSegIdx];
    let offsetInSeg = wrappedStart - srcCum[startSegIdx];
    let startsAtVertex = offsetInSeg <= ARC_EPS || segLen <= ARC_EPS;

    let outPoints = [];
    let isVertexFlags = [];

    if (startsAtVertex) {
        // Walk all original edges in exact cyclic order starting from vertex `startSegIdx`
        for (let step = 0; step < pointCount; step++) {
            let idxA = (startSegIdx + step) % pointCount;
            let idxB = (idxA + 1) % pointCount;
            pushSubdividedEdge(outPoints, isVertexFlags, sourcePoints[idxA], sourcePoints[idxB], maxEdgeStep, true);
        }
    } else {
        // Interpolate the exact seam point inside edge `startSegIdx`
        let frac = offsetInSeg / segLen;
        let seamPt = newPoint(
            segStart.x + (segEnd.x - segStart.x) * frac,
            segStart.y + (segEnd.y - segStart.y) * frac,
            segStart.z + (segEnd.z - segStart.z) * frac
        );

        // Partial remainder of starting edge: seamPt -> segEnd (seamPt is interpolated, not an original vertex)
        pushSubdividedEdge(outPoints, isVertexFlags, seamPt, segEnd, maxEdgeStep, false);

        // Every subsequent full edge in order (keeps ALL original vertices verbatim)
        for (let step = 1; step < pointCount; step++) {
            let idxA = (startSegIdx + step) % pointCount;
            let idxB = (idxA + 1) % pointCount;
            pushSubdividedEdge(outPoints, isVertexFlags, sourcePoints[idxA], sourcePoints[idxB], maxEdgeStep, true);
        }

        // Closing partial edge: sourcePoints[startSegIdx] -> seamPt (without duplicating seamPt)
        if (offsetInSeg > ARC_EPS) {
            pushSubdividedEdge(outPoints, isVertexFlags, segStart, seamPt, maxEdgeStep, true);
        }
    }

    // Recompute exact cumulative arc lengths along emitted points (including closing edge)
    let { cumulative, perimeter } = computeLoopArcLengths(outPoints);
    return { points: outPoints, isVertex: isVertexFlags, cumulative, perimeter };
}

/**
 * Project a 2D point globally onto the closest position along a closed
 * polygon's edges, returning coordinates and arc-length position.
 *
 * @param {Point} targetPoint - Query point to project
 * @param {Point[]} loopPoints - Closed target loop vertices
 * @param {number[]} cumulative - Precomputed cumulative arc lengths for loopPoints
 * @returns {{ x: number, y: number, z: number, dist: number, arcPos: number } | null}
 */
function projectPointOntoLoop(targetPoint, loopPoints, cumulative) {
    let pointCount = loopPoints.length;
    let bestDistSq = Infinity;
    let bestMatch = null;

    for (let i = 0; i < pointCount; i++) {
        let segStart = loopPoints[i];
        let segEnd = loopPoints[(i + 1) % pointCount];
        let segDx = segEnd.x - segStart.x;
        let segDy = segEnd.y - segStart.y;
        let segLenSq = segDx * segDx + segDy * segDy;
        if (segLenSq <= 1e-12) continue;

        let t = ((targetPoint.x - segStart.x) * segDx + (targetPoint.y - segStart.y) * segDy) / segLenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;

        let projX = segStart.x + segDx * t;
        let projY = segStart.y + segDy * t;
        let diffX = targetPoint.x - projX;
        let diffY = targetPoint.y - projY;
        let distSq = diffX * diffX + diffY * diffY;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            let segLen = cumulative[i + 1] - cumulative[i];
            bestMatch = {
                x: projX,
                y: projY,
                z: segStart.z + (segEnd.z - segStart.z) * t,
                dist: Math.sqrt(distSq),
                arcPos: cumulative[i] + segLen * t
            };
        }
    }

    return bestMatch;
}

/**
 * Project a 2D point onto a rotated closed loop restricted monotonically to
 * the linear arc-length interval `[minArc, maxArc]` (no wrap-around, since both
 * paired loops are already rotated to share arc `0` at the seam).
 *
 * Clamping each segment's parameter `t` into the overlap with `[minArc, maxArc]`
 * guarantees non-decreasing arc progression without dropping segments due to
 * tiny floating-point overshoot behind `minArc`.
 *
 * @param {Point} targetPoint - Query point to project
 * @param {Point[]} loopPoints - Seam-aligned closed loop vertices
 * @param {number[]} cumulative - Precomputed cumulative arc lengths for `loopPoints`
 * @param {number} minArc - Lower bound on arc-length position
 * @param {number} maxArc - Upper bound on arc-length position
 * @returns {{ x: number, y: number, z: number, dist: number, arcPos: number } | null}
 */
function projectPointOntoLoopRange(targetPoint, loopPoints, cumulative, minArc, maxArc) {
    let pointCount = loopPoints.length;
    let totalPerim = cumulative[pointCount];
    let clampedMin = Math.max(0, Math.min(totalPerim, minArc));
    let clampedMax = Math.max(clampedMin, Math.min(totalPerim, maxArc));
    let bestDistSq = Infinity;
    let bestMatch = null;

    for (let i = 0; i < pointCount; i++) {
        let segStartArc = cumulative[i];
        let segEndArc = cumulative[i + 1];
        if (segEndArc < clampedMin - ARC_EPS || segStartArc > clampedMax + ARC_EPS) {
            continue;
        }
        let segLen = segEndArc - segStartArc;
        if (segLen <= 1e-12) continue;

        let segStart = loopPoints[i];
        let segEnd = loopPoints[(i + 1) % pointCount];
        let segDx = segEnd.x - segStart.x;
        let segDy = segEnd.y - segStart.y;
        let segLenSq = segDx * segDx + segDy * segDy;
        if (segLenSq <= 1e-12) continue;

        let tMin = Math.max(0, (clampedMin - segStartArc) / segLen);
        let tMax = Math.min(1, (clampedMax - segStartArc) / segLen);
        if (tMin > tMax) continue;

        let t = ((targetPoint.x - segStart.x) * segDx + (targetPoint.y - segStart.y) * segDy) / segLenSq;
        if (t < tMin) t = tMin;
        else if (t > tMax) t = tMax;

        let projX = segStart.x + segDx * t;
        let projY = segStart.y + segDy * t;
        let diffX = targetPoint.x - projX;
        let diffY = targetPoint.y - projY;
        let distSq = diffX * diffX + diffY * diffY;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestMatch = {
                x: projX,
                y: projY,
                z: segStart.z + (segEnd.z - segStart.z) * t,
                dist: Math.sqrt(distSq),
                arcPos: segStartArc + segLen * t
            };
        }
    }

    return bestMatch;
}

/**
 * Check whether a 2D point lies inside any polygon of `boundary` (respecting
 * nested `.inner` island holes) or within `BOUNDARY_TOLERANCE` of any edge.
 *
 * @param {Point} point - Point to validate
 * @param {Polygon[]} boundary - Allowed machining boundary polygons
 * @returns {boolean}
 */
function isPointWithinBoundary(point, boundary) {
    if (!boundary || !boundary.length) {
        return true;
    }
    if (point.isInPolygon(boundary)) {
        return true;
    }
    // Accept points sitting directly on the perimeter within floating-point tolerance
    for (let poly of boundary) {
        if (point.nearPolygon(poly, BOUNDARY_TOLERANCE_SQ)) {
            return true;
        }
        // Check island hole edges too so toolpaths running along an island wall pass
        if (poly.inner) {
            for (let hole of poly.inner) {
                if (point.nearPolygon(hole, BOUNDARY_TOLERANCE_SQ)) {
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * Build, merge, and validate a symmetric bidirectional (`inner ↔ outer`)
 * strictly-monotonic corner-aligned spiral transition between two seam-aligned
 * vertex-preserving subdivided rings.
 *
 * Combining both projections eliminates the dual blind spots of one-way matching:
 *   - **Set A (`outer → inner`)** pins `v` at every inner **convex** apex while
 *     `u` sweeps the outer convex corner.
 *   - **Set B (`inner → outer`)** pins `u` at every outer **concave** apex while
 *     `v` sweeps the inner concave corner.
 * Sorting and merging both sets monotonically by normalized arc progress
 * `(u + v)` guarantees exact mitered 90° (and arbitrary-angle) corners on both
 * convex and concave features with zero bevels, zero cliff spikes, and zero
 * backward foldback hooks.
 *
 * Rejects the transition pair if:
 *   - No monotonic projection exists along either perimeter.
 *   - Any matched segment exceeds `stepOver * MAX_STEPOVER_RATIO`.
 *   - Any interpolated spiral point (or the midpoint along its radial chord)
 *     strays outside `boundary` (potential wall or island gouge).
 *   - Either loop advances less than half its perimeter.
 *
 * @param {{ points: Point[], isVertex: boolean[], cumulative: number[], perimeter: number }} innerSub - Seam-aligned subdivided inner ring
 * @param {{ points: Point[], isVertex: boolean[], cumulative: number[], perimeter: number }} outerSub - Seam-aligned subdivided outer ring
 * @param {number} stepOver - Nominal stepover distance (0 disables ratio check)
 * @param {number} maxEdgeStep - Max segment spacing used for thinning redundant non-vertex subdivisions
 * @param {Polygon[] | null} boundary - Allowed machining boundary polygons
 * @returns {{ valid: boolean, spiralPoints?: Point[] }}
 */
function buildSafePairMapping(innerSub, outerSub, stepOver, maxEdgeStep, boundary) {
    let { points: innerPoints, isVertex: innerIsVertex, cumulative: innerCum, perimeter: innerPerim } = innerSub;
    let { points: outerPoints, isVertex: outerIsVertex, cumulative: outerCum, perimeter: outerPerim } = outerSub;

    if (innerPerim <= ARC_EPS || outerPerim <= ARC_EPS || innerPoints.length < 3 || outerPoints.length < 3) {
        return { valid: false };
    }

    let maxAllowedDist = stepOver > 0 ? stepOver * MAX_STEPOVER_RATIO : Infinity;

    // Validate seam anchor alignment before building bidirectional projections
    if (innerPoints[0].distTo2D(outerPoints[0]) > maxAllowedDist) {
        return { valid: false };
    }

    let pairs = [
        {
            u: 0,
            v: 0,
            ix: innerPoints[0].x,
            iy: innerPoints[0].y,
            ox: outerPoints[0].x,
            oy: outerPoints[0].y,
            z: outerPoints[0].z,
            isVertex: true
        }
    ];

    // Set A: outer -> inner (captures all sharp convex corners without beveling)
    let prevInnerArc = 0;
    let maxFwdInner = innerPerim * FORWARD_ARC_FRACTION;
    for (let j = 1; j < outerPoints.length; j++) {
        let outerPt = outerPoints[j];
        let proj = projectPointOntoLoopRange(
            outerPt,
            innerPoints,
            innerCum,
            prevInnerArc,
            Math.min(innerPerim, prevInnerArc + maxFwdInner)
        );
        if (!proj || proj.dist > maxAllowedDist) {
            return { valid: false };
        }
        prevInnerArc = proj.arcPos;
        pairs.push({
            u: outerCum[j] / outerPerim,
            v: proj.arcPos / innerPerim,
            ix: proj.x,
            iy: proj.y,
            ox: outerPt.x,
            oy: outerPt.y,
            z: outerPt.z,
            isVertex: outerIsVertex[j]
        });
    }

    // Ensure outer -> inner wrapped forward around at least half of the inner loop
    if (prevInnerArc < innerPerim * 0.5) {
        return { valid: false };
    }

    // Set B: inner -> outer (captures all sharp concave corners without diagonal jumps)
    let prevOuterArc = 0;
    let maxFwdOuter = outerPerim * FORWARD_ARC_FRACTION;
    for (let k = 1; k < innerPoints.length; k++) {
        let innerPt = innerPoints[k];
        let proj = projectPointOntoLoopRange(
            innerPt,
            outerPoints,
            outerCum,
            prevOuterArc,
            Math.min(outerPerim, prevOuterArc + maxFwdOuter)
        );
        if (!proj || proj.dist > maxAllowedDist) {
            return { valid: false };
        }
        prevOuterArc = proj.arcPos;
        pairs.push({
            u: proj.arcPos / outerPerim,
            v: innerCum[k] / innerPerim,
            ix: innerPt.x,
            iy: innerPt.y,
            ox: proj.x,
            oy: proj.y,
            z: proj.z,
            isVertex: innerIsVertex[k]
        });
    }

    // Ensure inner -> outer wrapped forward around at least half of the outer loop
    if (prevOuterArc < outerPerim * 0.5) {
        return { valid: false };
    }

    // Sort monotonically by combined progress (u + v), preferring original vertices on exact ties
    pairs.sort((a, b) =>
        (a.u + a.v) - (b.u + b.v) ||
        a.u - b.u ||
        a.v - b.v ||
        (b.isVertex ? 1 : 0) - (a.isVertex ? 1 : 0)
    );

    // Filter to strictly non-decreasing (u, v) pairs and deduplicate coincident samples
    let merged = [];
    let maxU = -1;
    let maxV = -1;
    for (let pair of pairs) {
        if (pair.u < maxU - PAIR_MONO_EPS || pair.v < maxV - PAIR_MONO_EPS) {
            continue;
        }
        let last = merged[merged.length - 1];
        if (last && Math.abs(pair.u - last.u) < PAIR_DEDUP_EPS && Math.abs(pair.v - last.v) < PAIR_DEDUP_EPS) {
            if (pair.isVertex && !last.isVertex) {
                last.isVertex = true;
            }
            continue;
        }
        maxU = Math.max(maxU, pair.u);
        maxV = Math.max(maxV, pair.v);
        merged.push(pair);
    }

    let minSubdivSpacing = Number.isFinite(maxEdgeStep) && maxEdgeStep > 0
        ? maxEdgeStep * SUBDIV_MIN_SPACING_RATIO
        : 0;
    let minEmitDist = Math.max(1e-4, minSubdivSpacing);
    let spiralPoints = [];

    for (let pair of merged) {
        let blendFrac = (pair.u + pair.v) * 0.5;
        let spiralPt = newPoint(
            pair.ix + (pair.ox - pair.ix) * blendFrac,
            pair.iy + (pair.oy - pair.iy) * blendFrac,
            pair.z
        );

        // Validate that the spiral interpolation does not cross outside allowed boundaries
        if (boundary && boundary.length) {
            if (!isPointWithinBoundary(spiralPt, boundary)) {
                return { valid: false };
            }
            // Also check chord midpoint against thin island/wall intrusions
            let midPt = newPoint(
                (pair.ix + pair.ox) * 0.5,
                (pair.iy + pair.oy) * 0.5,
                pair.z
            );
            if (!isPointWithinBoundary(midPt, boundary)) {
                return { valid: false };
            }
        }

        // Always keep the first point and every original polygon vertex; thin dense non-vertex subdivisions
        if (spiralPoints.length === 0) {
            spiralPoints.push(spiralPt);
        } else {
            let prevDist = spiralPoints[spiralPoints.length - 1].distTo2D(spiralPt);
            if ((pair.isVertex && prevDist > 1e-4) || prevDist >= minEmitDist) {
                spiralPoints.push(spiralPt);
            }
        }
    }

    if (spiralPoints.length < 2) {
        return { valid: false };
    }

    return {
        valid: true,
        spiralPoints
    };
}

/**
 * Check whether `candidateInner` is strictly contained within `candidateOuter`
 * by testing a bounding-box precheck and up to several vertices (in case vertex 0
 * rests directly on a shared boundary segment).
 *
 * @param {Polygon} candidateInner
 * @param {Polygon} candidateOuter
 * @returns {boolean}
 */
function isLoopContainedIn(candidateInner, candidateOuter) {
    let innerBounds = candidateInner.bounds;
    let outerBounds = candidateOuter.bounds;
    if (
        innerBounds.minx < outerBounds.minx - BOUNDARY_TOLERANCE ||
        innerBounds.maxx > outerBounds.maxx + BOUNDARY_TOLERANCE ||
        innerBounds.miny < outerBounds.miny - BOUNDARY_TOLERANCE ||
        innerBounds.maxy > outerBounds.maxy + BOUNDARY_TOLERANCE
    ) {
        return false;
    }

    let points = candidateInner.points;
    let probeStep = Math.max(1, Math.floor(points.length / 8));
    let testedAny = false;
    for (let i = 0; i < points.length; i += probeStep) {
        let pt = points[i];
        // Skip vertices sitting exactly on the outer edge so interior vertices decide
        if (pt.nearPolygon(candidateOuter, BOUNDARY_TOLERANCE_SQ)) {
            continue;
        }
        testedAny = true;
        return pt.inPolygon(candidateOuter);
    }
    if (!testedAny && points.length > 0) {
        return points[0].isInPolygon(candidateOuter);
    }
    return false;
}

/**
 * Emit a single fallback loop preserving all original vertices verbatim.
 *
 * @param {Polygon} loop
 * @param {boolean} closeAsOpen
 * @returns {Polygon}
 */
function emitSingleLoop(loop, closeAsOpen) {
    let copy = loop.clone(true);
    if (closeAsOpen && copy.points.length > 0) {
        copy.points.push(copy.points[0].clone());
        copy.setOpen();
    }
    return copy;
}

/**
 * Choose a vertex-preserving edge subdivision limit for `outerLoop` so long
 * straight spans spiral smoothly without exceeding `maxSamples` total points
 * (original polygon vertices are never removed even if count exceeds `maxSamples`).
 *
 * @param {Polygon} outerLoop
 * @param {number} stepOver
 * @param {number} minSamples
 * @param {number} maxSamples
 * @param {number} maxSampleStep
 * @returns {number}
 */
function chooseMaxEdgeStep(outerLoop, stepOver, minSamples, maxSamples, maxSampleStep) {
    let { perimeter } = computeLoopArcLengths(outerLoop.points);
    let defaultStep = stepOver > 0
        ? Math.min(stepOver * 0.5, Math.max(0.25, perimeter / minSamples))
        : Math.max(0.25, perimeter / minSamples);
    let edgeStep = maxSampleStep > 0 ? maxSampleStep : defaultStep;
    let minAllowedStep = maxSamples > 0 ? perimeter / maxSamples : 0;
    return Math.max(edgeStep, minAllowedStep);
}

/**
 * Convert a collection of nested concentric offset loops into continuous
 * outward-expanding spiral toolpaths while preserving exact sharp corners and
 * safety around concave walls, islands, and multi-lobe bifurcations.
 *
 * @param {Polygon[]} loops - Input offset polygons (may be nested via `.inner`)
 * @param {object} [opts]
 * @param {boolean|null} [opts.climb] - Explicit winding (true=climb, false=conventional); defaults to first loop's winding
 * @param {number} [opts.stepOver=0] - Nominal stepover distance for safety rejection (>4.0x)
 * @param {Polygon[]|null} [opts.boundary=null] - Allowed machining boundary polygons (including holes)
 * @param {number} [opts.minSamples=64] - Target minimum sample density used when choosing default edge subdivision
 * @param {number} [opts.maxSamples=4096] - Soft cap on subdivision density (never drops original vertices)
 * @param {number} [opts.maxSampleStep=0] - Optional explicit max segment length along outer loop edges
 * @param {boolean} [opts.closeAsOpen=false] - If true, single unspiralized loops are closed and marked open
 * @returns {Polygon[]} Output spiral (open, with `.resampleN`) and fallback loop polygons
 */
export function spiralizeLoops(loops, opts = {}) {
    if (!loops || !loops.length) {
        return [];
    }

    let {
        climb = null,
        stepOver = 0,
        boundary = null,
        minSamples = 64,
        maxSamples = 4096,
        maxSampleStep = 0,
        closeAsOpen = false
    } = opts;

    // Flatten any nested `.inner` hierarchies without mutating caller's input
    let flatLoops = POLY.flatten(loops.map(poly => poly.clone(true)), [], true);
    let openPassthrough = [];
    let closedLoops = [];

    for (let poly of flatLoops) {
        if (!poly || !poly.points || poly.points.length === 0) continue;
        if (poly.isOpen()) {
            openPassthrough.push(poly);
        } else if (poly.points.length >= 3 && Math.abs(poly.area()) > MIN_LOOP_AREA) {
            closedLoops.push(poly);
        }
    }

    if (!closedLoops.length) {
        return openPassthrough;
    }

    // Ensure all rings rotate in the same direction so spiral transitions never counter-wind
    if (climb !== undefined && climb !== null) {
        POLY.setWinding(closedLoops, climb);
    } else {
        let targetCW = closedLoops[0].isClockwise();
        for (let loop of closedLoops) {
            if (loop.isClockwise() !== targetCW) {
                loop.reverse();
            }
        }
    }

    // Sort ascending by absolute area so any strict enclosing parent appears at index j > i
    closedLoops.sort((a, b) => Math.abs(a.area()) - Math.abs(b.area()));

    let loopCount = closedLoops.length;
    let parentIndex = new Array(loopCount).fill(-1);
    let childCount = new Array(loopCount).fill(0);

    for (let i = 0; i < loopCount - 1; i++) {
        let innerLoop = closedLoops[i];
        for (let j = i + 1; j < loopCount; j++) {
            if (isLoopContainedIn(innerLoop, closedLoops[j])) {
                parentIndex[i] = j;
                childCount[j]++;
                break;
            }
        }
    }

    // Extract maximal linear chains (inner-to-outer).
    // Pass 1: start from every leaf (childCount === 0).
    let assigned = new Array(loopCount).fill(false);
    let chains = [];

    for (let i = 0; i < loopCount; i++) {
        if (childCount[i] !== 0) continue;
        let chain = [];
        let curr = i;
        while (curr !== -1 && !assigned[curr]) {
            chain.push(closedLoops[curr]);
            assigned[curr] = true;
            let parent = parentIndex[curr];
            // Stop before a bifurcation parent so it starts its own outer chain below
            if (parent === -1 || childCount[parent] > 1 || assigned[parent]) {
                break;
            }
            curr = parent;
        }
        if (chain.length) {
            chains.push(chain);
        }
    }

    // Pass 2: chain concentric outer rings above bifurcations (childCount > 1) in
    // ascending area order so multi-island/multi-lobe outer regions still spiralize cleanly.
    for (let i = 0; i < loopCount; i++) {
        if (assigned[i]) continue;
        let chain = [];
        let curr = i;
        while (curr !== -1 && !assigned[curr]) {
            chain.push(closedLoops[curr]);
            assigned[curr] = true;
            let parent = parentIndex[curr];
            if (parent === -1 || childCount[parent] > 1 || assigned[parent]) {
                break;
            }
            curr = parent;
        }
        if (chain.length) {
            chains.push(chain);
        }
    }

    let outputPolys = [ ...openPassthrough ];

    // For each chain, validate every adjacent transition pair (inner ↔ outer) and emit safe spiral sub-chains
    for (let chain of chains) {
        if (chain.length === 1) {
            outputPolys.push(emitSingleLoop(chain[0], closeAsOpen));
            continue;
        }

        let subChainLoops = [ chain[0] ];
        let subChainTransitions = [];

        // Start the seam at the midpoint of the innermost loop's longest edge (away from corners)
        let currentSeamArc = findLongestEdgeMidpointArc(chain[0]);
        let currentSeamPt = subdivideLoopPreservingVertices(chain[0], Infinity, currentSeamArc).points[0];
        let subChainStartInnerArc = currentSeamArc;
        let subChainLastOuterArc = currentSeamArc;

        const flushSubChain = () => {
            if (subChainLoops.length === 1) {
                outputPolys.push(emitSingleLoop(subChainLoops[0], closeAsOpen));
                return;
            }

            let spiralPoints = [];

            // 1. Emit the innermost ring verbatim, rotated to start/end at the shared seam anchor
            let innerExact = subdivideLoopPreservingVertices(subChainLoops[0], Infinity, subChainStartInnerArc).points;
            for (let pt of innerExact) {
                spiralPoints.push(pt);
            }
            spiralPoints.push(innerExact[0].clone());

            // 2. Emit every validated bidirectional spiral transition across adjacent rings
            for (let i = 0; i < subChainTransitions.length; i++) {
                let transitionPoints = subChainTransitions[i];
                for (let j = 0; j < transitionPoints.length; j++) {
                    let pt = transitionPoints[j];
                    let prevEmitted = spiralPoints[spiralPoints.length - 1];
                    if (prevEmitted && prevEmitted.distTo2D(pt) <= 1e-4) {
                        continue;
                    }
                    spiralPoints.push(pt);
                }
            }

            // 3. Emit the outermost ring verbatim so the final wall/perimeter keeps 100% crisp vertices
            let lastOuterLoop = subChainLoops[subChainLoops.length - 1];
            let outerExact = subdivideLoopPreservingVertices(lastOuterLoop, Infinity, subChainLastOuterArc).points;
            let prevEmitted = spiralPoints[spiralPoints.length - 1];
            if (prevEmitted && prevEmitted.distTo2D(outerExact[0]) > 1e-4) {
                spiralPoints.push(outerExact[0].clone());
            }
            for (let i = 1; i < outerExact.length; i++) {
                spiralPoints.push(outerExact[i]);
            }
            spiralPoints.push(outerExact[0].clone());

            let spiralPoly = newPolygon(spiralPoints).setOpen();
            spiralPoly.resampleN = Math.max(16, Math.round(spiralPoints.length / (subChainLoops.length + 1)));
            outputPolys.push(spiralPoly);
        };

        for (let i = 0; i < chain.length - 1; i++) {
            let innerLoop = chain[i];
            let outerLoop = chain[i + 1];

            // Propagate seam onto outerLoop by projecting the previous ring's seam point globally
            let { cumulative: outerCum } = computeLoopArcLengths(outerLoop.points);
            let outerAnchor = projectPointOntoLoop(currentSeamPt, outerLoop.points, outerCum);
            let mapping = { valid: false };
            let outerStartArc = 0;
            let outerSub = null;

            if (outerAnchor) {
                outerStartArc = outerAnchor.arcPos;
                let maxEdgeStep = chooseMaxEdgeStep(outerLoop, stepOver, minSamples, maxSamples, maxSampleStep);
                let innerSub = subdivideLoopPreservingVertices(innerLoop, maxEdgeStep, currentSeamArc);
                outerSub = subdivideLoopPreservingVertices(outerLoop, maxEdgeStep, outerStartArc);
                mapping = buildSafePairMapping(innerSub, outerSub, stepOver, maxEdgeStep, boundary);
            }

            if (mapping.valid) {
                subChainLoops.push(outerLoop);
                subChainTransitions.push(mapping.spiralPoints);
                subChainLastOuterArc = outerStartArc;
                // Advance seam point to the exact start vertex of the newly accepted outer ring
                currentSeamArc = outerStartArc;
                currentSeamPt = outerSub.points[0];
            } else {
                // Flush safe sub-chain accumulated so far and restart cleanly at outerLoop
                flushSubChain();
                subChainLoops = [ outerLoop ];
                subChainTransitions = [];
                currentSeamArc = findLongestEdgeMidpointArc(outerLoop);
                currentSeamPt = subdivideLoopPreservingVertices(outerLoop, Infinity, currentSeamArc).points[0];
                subChainStartInnerArc = currentSeamArc;
                subChainLastOuterArc = currentSeamArc;
            }
        }

        flushSubChain();
    }

    return outputPolys;
}
