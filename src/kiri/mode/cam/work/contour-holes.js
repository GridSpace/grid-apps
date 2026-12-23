/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Self-contained CAM helpers for through-hole omission (`omitthru`) and
 * flat-region bridging (`curvesDist`) during contour and surface finishing.
 *
 * Lives strictly under `src/kiri/mode/cam/work/` so zero edits are needed in
 * `src/geo/polygon.js`, `src/kiri/mode/cam/work/prepare.js`, or
 * `src/kiri/run/minion.js`.
 */

import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { polygons as POLY } from '../../../../geo/polygons.js';

const RAD2DEG = 180 / Math.PI;
const SHORTCUT_SAMPLE_FRACTIONS = [ 0.15, 0.30, 0.50, 0.70, 0.85 ];

/**
 * Return the closest point on 2D line segment `(segStart, segEnd)` to `point`.
 *
 * @param {Point} point - Query point
 * @param {Point} segStart - Segment start vertex
 * @param {Point} segEnd - Segment end vertex
 * @returns {Point}
 */
function closestPointOnSegment(point, segStart, segEnd) {
    let abx = segEnd.x - segStart.x;
    let aby = segEnd.y - segStart.y;
    let apx = point.x - segStart.x;
    let apy = point.y - segStart.y;
    let abLenSq = abx * abx + aby * aby;
    if (abLenSq <= 1e-12) {
        return newPoint(segStart.x, segStart.y, point.z);
    }
    let t = (apx * abx + apy * aby) / abLenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    return newPoint(segStart.x + abx * t, segStart.y + aby * t, point.z);
}

/**
 * Find the closest point anywhere along a polygon's perimeter to `target`.
 *
 * @param {Polygon} poly - Source polygon
 * @param {Point} target - Query point
 * @returns {Point|null}
 */
function findClosestPointOnPerimeter(poly, target) {
    let points = poly.points;
    let pointCount = points.length;
    if (pointCount === 0) return null;
    if (pointCount === 1) return newPoint(points[0].x, points[0].y, target.z);

    let bestDistSq = Infinity;
    let closest = null;
    let isOpen = poly.isOpen();
    for (let i = 0; i < pointCount; i++) {
        let p1 = points[i];
        let p2 = points[isOpen ? i + 1 : (i + 1) % pointCount];
        if (!p2) continue;
        let candidate = closestPointOnSegment(target, p1, p2);
        let dx = target.x - candidate.x;
        let dy = target.y - candidate.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            closest = candidate;
        }
    }
    return closest;
}

/**
 * Find the closest boundary intersection along the horizontal line `y = target.y`.
 *
 * @param {Polygon} poly - Hole boundary polygon
 * @param {Point} target - Query point inside the hole
 * @returns {Point|null}
 */
function snapToIntersectionX(poly, target) {
    let points = poly.points;
    let pointCount = points.length;
    if (pointCount === 0) return null;
    if (pointCount === 1) return newPoint(points[0].x, points[0].y, target.z);

    let targetX = target.x;
    let targetY = target.y;
    let bestDist = Infinity;
    let closest = null;
    let isOpen = poly.isOpen();

    for (let i = 0; i < pointCount; i++) {
        let p1 = points[i];
        let p2 = points[isOpen ? i + 1 : (i + 1) % pointCount];
        if (!p2) continue;

        let minY = Math.min(p1.y, p2.y);
        let maxY = Math.max(p1.y, p2.y);
        if (targetY < minY || targetY > maxY) continue;

        let hitX;
        if (p1.y === p2.y) {
            hitX = Math.max(Math.min(p1.x, p2.x), Math.min(Math.max(p1.x, p2.x), targetX));
        } else {
            hitX = p1.x + (targetY - p1.y) * (p2.x - p1.x) / (p2.y - p1.y);
        }
        let dist = Math.abs(targetX - hitX);
        if (dist < bestDist) {
            bestDist = dist;
            closest = newPoint(hitX, targetY, target.z);
        }
    }

    return closest;
}

/**
 * Find the closest boundary intersection along the vertical line `x = target.x`.
 *
 * @param {Polygon} poly - Hole boundary polygon
 * @param {Point} target - Query point inside the hole
 * @returns {Point|null}
 */
function snapToIntersectionY(poly, target) {
    let points = poly.points;
    let pointCount = points.length;
    if (pointCount === 0) return null;
    if (pointCount === 1) return newPoint(points[0].x, points[0].y, target.z);

    let targetX = target.x;
    let targetY = target.y;
    let bestDist = Infinity;
    let closest = null;
    let isOpen = poly.isOpen();

    for (let i = 0; i < pointCount; i++) {
        let p1 = points[i];
        let p2 = points[isOpen ? i + 1 : (i + 1) % pointCount];
        if (!p2) continue;

        let minX = Math.min(p1.x, p2.x);
        let maxX = Math.max(p1.x, p2.x);
        if (targetX < minX || targetX > maxX) continue;

        let hitY;
        if (p1.x === p2.x) {
            hitY = Math.max(Math.min(p1.y, p2.y), Math.min(Math.max(p1.y, p2.y), targetY));
        } else {
            hitY = p1.y + (targetX - p1.x) * (p2.y - p1.y) / (p2.x - p1.x);
        }
        let dist = Math.abs(targetY - hitY);
        if (dist < bestDist) {
            bestDist = dist;
            closest = newPoint(targetX, hitY, target.z);
        }
    }

    return closest;
}

/**
 * Precompute bounding boxes for an array of hole polygons so point-in-hole
 * tests can reject distant points quickly.
 *
 * @param {Polygon[]} holes
 * @returns {Array<{ minX: number, maxX: number, minY: number, maxY: number, hole: Polygon }>}
 */
function buildHoleBoxes(holes) {
    let holeBoxes = [];
    for (let hole of holes) {
        if (!hole || !hole.points || !hole.points.length) continue;
        let bounds = hole.bounds;
        holeBoxes.push({
            minX: bounds.minx,
            maxX: bounds.maxx,
            minY: bounds.miny,
            maxY: bounds.maxy,
            hole
        });
    }
    return holeBoxes;
}

/**
 * Remove inner contour loops from `targetPolys` that match any polygon in
 * `holePolys` (without mutating the caller's polygons).
 *
 * Uses both `isEquivalent(..., 0.2)` and a fallback centroid-in-hole test
 * with 20% area tolerance to handle slightly offset slices of tapered/faceted holes.
 *
 * @param {Polygon[]} targetPolys - Shadow base polygons (potentially with `.inner` holes)
 * @param {Polygon[]} holePolys - Detected through-hole polygons (`shadow.holes`)
 * @returns {Polygon[]}
 */
export function omitMatchingHoles(targetPolys, holePolys) {
    if (!targetPolys || !targetPolys.length || !holePolys || !holePolys.length) {
        return targetPolys;
    }

    let cloned = targetPolys.clone(true);
    for (let poly of cloned.filter(candidate => candidate.inner)) {
        poly.inner = poly.inner.filter(inner => {
            let innerCenter = inner.bounds.center();
            let innerArea = Math.abs(inner.area());
            for (let hole of holePolys) {
                if (inner.isEquivalent(hole, false, 0.2)) {
                    return false;
                }
                let holeArea = Math.abs(hole.area());
                if (holeArea > 0.001 && Math.abs(holeArea - innerArea) / holeArea < 0.2) {
                    if (innerCenter.isInPolygon(hole)) {
                        return false;
                    }
                }
            }
            return true;
        });
    }
    return cloned;
}

/**
 * Cap empty heightmap cells falling inside through-holes with the height of
 * the nearest solid rim sample just outside the hole boundary.
 *
 * This prevents the tool profile probe from plunging into empty space around
 * omitted through-holes during CPU topo contouring.
 *
 * @param {object} params
 * @param {Float32Array} params.data - Column-major topo heightmap (`data[ix * stepsY + iy]`)
 * @param {Polygon[]} params.holes - Through-hole polygons
 * @param {string} params.axis - `'x'`, `'y'`, or other contour axis
 * @param {number} params.minX
 * @param {number} params.minY
 * @param {number} params.boundsX
 * @param {number} params.boundsY
 * @param {number} params.stepsX
 * @param {number} params.stepsY
 * @param {number} params.resolution
 * @param {number} params.zMin
 * @returns {number} Count of grid cells capped
 */
export function capThroughHolesInGrid(params) {
    let {
        data,
        holes,
        axis,
        minX,
        minY,
        boundsX,
        boundsY,
        stepsX,
        stepsY,
        resolution,
        zMin
    } = params;

    if (!holes || !holes.length || boundsX <= 0 || boundsY <= 0) {
        return 0;
    }

    let scaleX = stepsX / boundsX;
    let scaleY = stepsY / boundsY;
    let cappedCount = 0;

    for (let hole of holes) {
        // Expand slightly to catch discretized boundary cells just outside the polygon
        let expanded = POLY.expand([ hole ], resolution * 1.5);
        let expHole = expanded && expanded[0];
        if (!expHole) continue;

        let hBounds = expHole.bounds;
        let minIX = Math.max(0, Math.floor(scaleX * (hBounds.minx - minX)));
        let maxIX = Math.min(stepsX - 1, Math.ceil(scaleX * (hBounds.maxx - minX)));
        let minIY = Math.max(0, Math.floor(scaleY * (hBounds.miny - minY)));
        let maxIY = Math.min(stepsY - 1, Math.ceil(scaleY * (hBounds.maxy - minY)));

        for (let ix = minIX; ix <= maxIX; ix++) {
            for (let iy = minIY; iy <= maxIY; iy++) {
                let idx = ix * stepsY + iy;
                // Only cap empty floor cells so solid part geometry is never overwritten
                if (data[idx] >= zMin + 0.1) continue;

                let cellX = minX + ix / scaleX;
                let cellY = minY + iy / scaleY;
                let cellPt = newPoint(cellX, cellY, zMin);
                if (!cellPt.isInPolygon(expHole)) continue;

                let edgePt = null;
                if (axis === 'x') {
                    edgePt = snapToIntersectionX(hole, cellPt);
                } else if (axis === 'y') {
                    edgePt = snapToIntersectionY(hole, cellPt);
                }
                if (!edgePt) {
                    edgePt = findClosestPointOnPerimeter(hole, cellPt);
                }
                if (!edgePt) continue;

                // Project half a grid step outward from the hole rim into solid material
                let samplePt = edgePt;
                let dist = cellPt.distTo2D(edgePt);
                if (dist > 1e-5) {
                    let dirX = (edgePt.x - cellPt.x) / dist;
                    let dirY = (edgePt.y - cellPt.y) / dist;
                    samplePt = newPoint(
                        edgePt.x + dirX * (resolution * 0.5),
                        edgePt.y + dirY * (resolution * 0.5),
                        zMin
                    );
                }

                let edgeIX = Math.max(0, Math.min(stepsX - 1, Math.round(scaleX * (samplePt.x - minX))));
                let edgeIY = Math.max(0, Math.min(stepsY - 1, Math.round(scaleY * (samplePt.y - minY))));

                // Guarantee we advance at least one grid cell outward if rounding landed back on (ix, iy)
                if (edgeIX === ix && edgeIY === iy) {
                    let stepX = Math.sign(samplePt.x - cellPt.x) || 0;
                    let stepY = Math.sign(samplePt.y - cellPt.y) || 0;
                    edgeIX = Math.max(0, Math.min(stepsX - 1, ix + stepX));
                    edgeIY = Math.max(0, Math.min(stepsY - 1, iy + stepY));
                }

                data[idx] = data[edgeIX * stepsY + edgeIY];
                cappedCount++;
            }
        }
    }

    return cappedCount;
}

/**
 * Determine whether a straight shortcut from `startPt` to `endPt` (bridging
 * across points removed inside omitted through-holes) would cross solid
 * material or bring the tool edge within `toolRadius` of a hole wall.
 *
 * Returns `false` only when every interior sample along the segment sits
 * inside a through-hole with at least `toolRadius` clearance from that hole's
 * perimeter.
 *
 * @param {Point} startPt - Last retained point before the hole gap
 * @param {Point} endPt - First retained point after the hole gap
 * @param {Array<{ minX: number, maxX: number, minY: number, maxY: number, hole: Polygon }>} holeBoxes
 * @param {number} toolRadius - Cutter radius for wall clearance check
 * @returns {boolean} True if shortcut risks crossing or grazing solid material
 */
export function segmentCrossesSolid(startPt, endPt, holeBoxes, toolRadius) {
    if (!startPt || !endPt) return false;

    for (let frac of SHORTCUT_SAMPLE_FRACTIONS) {
        let testPt = newPoint(
            startPt.x + (endPt.x - startPt.x) * frac,
            startPt.y + (endPt.y - startPt.y) * frac,
            startPt.z + (endPt.z - startPt.z) * frac
        );

        let clearedInsideHole = false;
        for (let hb of holeBoxes) {
            if (testPt.x < hb.minX || testPt.x > hb.maxX || testPt.y < hb.minY || testPt.y > hb.maxY) {
                continue;
            }
            if (!testPt.isInPolygon(hb.hole)) continue;

            let rimPt = findClosestPointOnPerimeter(hb.hole, testPt);
            if (rimPt && testPt.distTo2D(rimPt) >= toolRadius) {
                clearedInsideHole = true;
                break;
            }
        }

        if (!clearedInsideHole) {
            return true;
        }
    }

    return false;
}

/**
 * Remove polyline points that fall inside omitted through-holes, splitting the
 * polyline into separate open segments whenever bridging straight across the gap
 * would cross or graze solid material (within `toolRadius` of a hole wall).
 *
 * @param {Polygon[]} polys - Input toolpath polylines
 * @param {Polygon[]} holes - Through-hole polygons
 * @param {number} toolRadius - Cutter radius for safe bridge clearance
 * @returns {Polygon[]}
 */
export function prunePolysInHoles(polys, holes, toolRadius = 0) {
    if (!polys || !polys.length || !holes || !holes.length) {
        return polys;
    }

    let holeBoxes = buildHoleBoxes(holes);
    if (!holeBoxes.length) {
        return polys;
    }

    let result = [];

    for (let poly of polys) {
        let points = poly.points;
        let pointCount = points.length;
        if (pointCount < 2) {
            if (pointCount > 0) result.push(poly);
            continue;
        }

        let chunks = [];
        let current = [];
        let lastSolidPt = null;
        let skippedHolePt = false;

        for (let i = 0; i < pointCount; i++) {
            let pt = points[i];
            let insideHole = false;

            for (let hb of holeBoxes) {
                if (pt.x < hb.minX || pt.x > hb.maxX || pt.y < hb.minY || pt.y > hb.maxY) {
                    continue;
                }
                if (pt.isInPolygon(hb.hole)) {
                    insideHole = true;
                    break;
                }
            }

            if (insideHole) {
                skippedHolePt = true;
                continue;
            }

            // Before bridging across a skipped hole span, verify the straight chord stays safely in empty space
            if (skippedHolePt && lastSolidPt && segmentCrossesSolid(lastSolidPt, pt, holeBoxes, toolRadius)) {
                if (current.length > 1) {
                    chunks.push(current);
                }
                current = [];
            }

            current.push(pt);
            lastSolidPt = pt;
            skippedHolePt = false;
        }

        if (current.length > 1) {
            chunks.push(current);
        }

        for (let chunkPts of chunks) {
            let outPoly = newPolygon(chunkPts).setOpen();
            if (poly.spiralId !== undefined) {
                outPoly.spiralId = poly.spiralId;
            }
            result.push(outPoly);
        }
    }

    return result;
}

/**
 * Post-process contour slice arrays when `omitthru` is enabled so toolpaths
 * never dip into through-holes and split cleanly whenever bridging would graze solid walls.
 *
 * @param {Slice[]} slices
 * @param {Polygon[]} holes
 * @param {number} toolDiam
 * @returns {Slice[]}
 */
export function cleanupContourSlices(slices, holes, toolDiam = 0) {
    if (!slices || !slices.length || !holes || !holes.length) {
        return slices;
    }

    let toolRadius = (toolDiam || 0) / 2;
    for (let slice of slices) {
        if (!slice.camLines) continue;
        slice.camLines = prunePolysInHoles(slice.camLines, holes, toolRadius);
    }
    return slices;
}

/**
 * Filter a polyline for `curvesOnly` mode while bridging short flat regions up
 * to `curvesDist` workspace units in length (avoiding unnecessary retracts
 * between adjacent curved features).
 *
 * Flat runs longer than `curvesDist` are discarded and split cleanly so flat
 * buffer points never leak into the preceding or following curved segment.
 * Slopes steeper than `maxangle` degrees also split the toolpath.
 *
 * @param {Point[]} points - Ordered scanline points along a single contour line
 * @param {object} opts
 * @param {number} opts.flatness - Minimum height delta to treat a step as sloped
 * @param {number} [opts.curvesDist=0] - Max flat bridge length to keep continuous
 * @param {number} [opts.maxangle=85] - Steep-wall slope cutoff in degrees
 * @param {number} [opts.minPerimeter=0] - Drop output segments shorter than or equal to this perimeter
 * @returns {Polygon[]}
 */
export function filterCurvesWithJoinDist(points, opts = {}) {
    let {
        flatness = 0.001,
        curvesDist = 0,
        maxangle = 85,
        minPerimeter = 0
    } = opts;

    if (!points || points.length < 2) {
        return [];
    }

    let segments = [];
    let current = [];
    let latent = null;
    let lastSlope;
    let lastPt = null;
    let flatBuffer = [];
    let flatDist = 0;
    let splitDone = false;

    const flushCurrent = () => {
        if (latent) {
            current.push(latent);
            latent = null;
        }
        if (current.length > 1) {
            let poly = newPolygon(current).setOpen();
            if (minPerimeter <= 0 || poly.perimeter() > minPerimeter) {
                segments.push(poly);
            }
        }
        current = [];
        lastSlope = undefined;
    };

    for (let pt of points) {
        if (!pt) {
            // Explicit separator from upstream off-part break
            if (flatBuffer.length && !splitDone) {
                current.push(...flatBuffer);
            }
            flatBuffer = [];
            flatDist = 0;
            splitDone = false;
            flushCurrent();
            lastPt = null;
            continue;
        }

        if (!lastPt) {
            current.push(pt);
            lastPt = pt;
            continue;
        }

        let stepDist = lastPt.distTo2D(pt);
        let dz = pt.z - lastPt.z;

        if (Math.abs(dz) < flatness) {
            // Inside a flat span: accumulate length until it exceeds curvesDist
            if (curvesDist > 0) {
                if (!flatBuffer.length) {
                    flatDist = stepDist;
                } else {
                    flatDist += flatBuffer[flatBuffer.length - 1].distTo2D(pt);
                }
                flatBuffer.push(pt);

                if (flatDist > curvesDist) {
                    if (!splitDone) {
                        // Discard flat run before splitting so no flat points leak into ended segment
                        flatBuffer = [ pt ];
                        flushCurrent();
                        splitDone = true;
                    } else {
                        flatBuffer = [ pt ];
                    }
                }
            } else {
                // curvesDist === 0: immediately end segment on any flat step
                flushCurrent();
                current.push(pt);
            }
            lastPt = pt;
            continue;
        }

        // Sloped step resumed: flush any buffered flat bridge points
        if (flatBuffer.length) {
            if (splitDone) {
                // Start fresh from the last flat point right before the slope begins
                current.push(flatBuffer[flatBuffer.length - 1]);
            } else {
                // Keep the short flat span bridged inside the active segment
                current.push(...flatBuffer);
            }
            flatBuffer = [];
            flatDist = 0;
            splitDone = false;
        }

        let angle = Math.atan2(Math.abs(dz), stepDist) * RAD2DEG;
        if (angle > maxangle) {
            flushCurrent();
            current.push(pt);
            lastPt = pt;
            continue;
        }

        let slope = Math.atan2(dz, stepDist);
        if (lastSlope !== undefined && Math.abs(lastSlope - slope) < flatness) {
            latent = pt;
        } else {
            if (latent) {
                current.push(latent);
                latent = null;
            }
            current.push(pt);
            lastSlope = slope;
        }

        lastPt = pt;
    }

    // Flush trailing buffered flat points only if the flat span stayed within curvesDist
    if (flatBuffer.length && !splitDone) {
        current.push(...flatBuffer);
    }
    flushCurrent();

    return segments;
}
