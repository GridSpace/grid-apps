/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Hybrid local Manifold patch engine for 3D thread-milling animation in anim-2d
 * and accurate toothed Manifold cutter generation shared with anim-3d.
 *
 * Design:
 *   - Instead of converting the entire stock heightmap to Manifold, we punch out
 *     only small grid-aligned rectangular patches around threaded features
 *     (merging overlapping patches into one shared patch).
 *   - Each patch stays dormant until the first threadmill move enters it, so
 *     all prior roughing, drilling, counterboring, chamfering, and sloped top
 *     features are preserved verbatim in the patch's starting heightmap solid.
 *   - Through-holes (grid Z <= 0) are opened cleanly by extending the prism
 *     floor below Z = 0 and intersecting with [0, stock.z + margin].
 *   - During thread milling, swept helical loft chunks (buildHelicalCutterSegment)
 *     are batched per frame, unioned once, and subtracted from the patch Manifold.
 *   - Non-thread tools that enter an already-active patch also subtract their
 *     Manifold solid so post-threading cuts stay visually consistent.
 */

const BufferCtor = globalThis.SharedArrayBuffer || ArrayBuffer;

/**
 * Build a watertight Manifold solid representing a CAM tool with its bottom tip
 * at z = 0 and shaft extending along +Z.
 *
 * @param {object} Instance - Initialized manifold-3d module
 * @param {Tool} tool - CAM Tool instance
 * @param {number} [pitchOverride=0] - Op thread pitch in mm for single-point tools
 * @param {number} [segments=24] - Radial revolution segment count
 * @returns {Manifold}
 */
export function buildToolManifold(Instance, tool, pitchOverride = 0, segments = 24) {
    const { Manifold } = Instance;
    const { cylinder, sphere, revolve } = Manifold;

    if (tool.isThreadMill()) {
        const profile = tool.generateThreadProfile2D(pitchOverride);
        return revolve([profile], segments);
    }

    const shaftLen = tool.shaftLength() || 15;
    const shaftRad = Math.max(0.05, tool.shaftDiameter() / 2);
    const fluteLen = tool.fluteLength() || 15;
    const fluteRad = Math.max(0.05, tool.fluteDiameter() / 2);

    if (tool.isBallMill()) {
        const straightLen = Math.max(0.1, fluteLen - fluteRad);
        const ball = sphere(fluteRad, segments).translate(0, 0, fluteRad);
        const flute = cylinder(straightLen, fluteRad, fluteRad, segments, false).translate(0, 0, fluteRad);
        const shaft = cylinder(shaftLen, shaftRad, shaftRad, segments, false).translate(0, 0, fluteLen);
        const tmp1 = Manifold.union(ball, flute);
        const result = Manifold.union(tmp1, shaft);
        ball.delete();
        flute.delete();
        shaft.delete();
        tmp1.delete();
        return result;
    }

    if (tool.isTaperBall()) {
        const { b, r } = tool.getBallTaperParams();
        const ballCenterZ = Math.max(0.05, r);
        const taperLen = Math.max(0.1, fluteLen - b);
        const ball = sphere(ballCenterZ, segments).translate(0, 0, ballCenterZ);
        const taper = cylinder(taperLen, Math.max(0.02, b), fluteRad, segments, false).translate(0, 0, b);
        const shaft = cylinder(shaftLen, shaftRad, shaftRad, segments, false).translate(0, 0, fluteLen);
        const tmp1 = Manifold.union(ball, taper);
        const result = Manifold.union(tmp1, shaft);
        ball.delete();
        taper.delete();
        shaft.delete();
        tmp1.delete();
        return result;
    }

    if (tool.isTaperMill()) {
        const tipRad = Math.max(0.01, tool.tipDiameter() / 2);
        const taper = cylinder(fluteLen, tipRad, fluteRad, segments, false);
        const shaft = cylinder(shaftLen, shaftRad, shaftRad, segments, false).translate(0, 0, fluteLen);
        const result = Manifold.union(taper, shaft);
        taper.delete();
        shaft.delete();
        return result;
    }

    // Endmill and drill fallback: cylindrical flute + shaft starting at z = 0.
    const flute = cylinder(fluteLen, fluteRad, fluteRad, segments, false);
    const shaft = cylinder(shaftLen, shaftRad, shaftRad, segments, false).translate(0, 0, fluteLen);
    const result = Manifold.union(flute, shaft);
    flute.delete();
    shaft.delete();
    return result;
}

/**
 * Build a watertight lofted Manifold swept solid representing a threadmill
 * cutter sweeping along a helical arc segment from (startAngle, zStart) to
 * (endAngle, zEnd) around (centerX, centerY) in local patch coordinates.
 *
 * Winding proof (canonical theta increasing, dTheta > 0):
 *   e_r = (cos θ, sin θ, 0), e_θ = (-sin θ, cos θ, 0), e_z = (0, 0, 1).
 *   Outer wall (B, +e_r): (B(s,k), B(s+1,k), B(s+1,k+1)), (B(s,k), B(s+1,k+1), B(s,k+1))
 *   Inner wall (A, -e_r): (A(s,k), A(s,k+1), A(s+1,k+1)), (A(s,k), A(s+1,k+1), A(s+1,k))
 *   Bottom cap (k=0, -e_z): (A(s,0), A(s+1,0), B(s+1,0)), (A(s,0), B(s+1,0), B(s,0))
 *   Top cap (k=K-1, +e_z): (A(s,K-1), B(s,K-1), B(s+1,K-1)), (A(s,K-1), B(s+1,K-1), A(s+1,K-1))
 *   Start cap (s=0, -e_θ): (A(0,k), B(0,k), B(0,k+1)), (A(0,k), B(0,k+1), A(0,k+1))
 *   End cap (s=M, +e_θ): (A(M,k), A(M,k+1), B(M,k+1)), (A(M,k), B(M,k+1), B(M,k))
 *
 * @param {object} Instance - Initialized manifold-3d module
 * @param {Tool} tool - Threadmill Tool instance
 * @param {object} segment - Helical segment metadata in local patch coords
 * @param {number} pitch - Thread pitch in mm
 * @param {number} stockZ - Stock height in mm (used to clip excess upper shank)
 * @returns {Manifold}
 */
export function buildHelicalCutterSegment(Instance, tool, segment, pitch, stockZ) {
    const {
        cx,
        cy,
        pathRadius,
        startAngle,
        endAngle,
        zStart,
        zEnd,
        interior
    } = segment;

    // Order sweep so theta increases monotonically; keeps winding strictly outward.
    let theta0 = startAngle;
    let theta1 = endAngle;
    let z0 = zStart;
    let z1 = zEnd;
    if (theta1 < theta0) {
        theta0 = endAngle;
        theta1 = startAngle;
        z0 = zEnd;
        z1 = zStart;
    }

    const sweep = theta1 - theta0;
    if (sweep < 1e-5) {
        // Degenerate zero-sweep fallback: place a revolved cutter at (theta0, z0).
        const toolSolid = buildToolManifold(Instance, tool, pitch, 24);
        const moved = toolSolid.translate(
            cx + Math.cos(theta0) * pathRadius,
            cy + Math.sin(theta0) * pathRadius,
            z0
        );
        toolSolid.delete();
        return moved;
    }

    const maxToothZ = Math.max(tool.threadCuttingLength(pitch) + 2, stockZ + 4 - Math.min(z0, z1));
    const strip = tool.generateThreadToothStrip(pitch, maxToothZ);
    const levelCount = strip.length;
    const sliceCount = Math.max(2, Math.ceil(sweep / (Math.PI / 18))); // <= 10° per loft slice
    const neckRadius = tool.neckDiameter() / 2;

    // Compute radial inner (R_min) and outer (R_max) profiles so R_min < R_max everywhere.
    const innerRadii = new Float64Array(levelCount);
    const outerRadii = new Float64Array(levelCount);
    if (interior) {
        const innerWall = Math.max(0.02, pathRadius - Math.min(neckRadius * 0.5, pathRadius * 0.85));
        for (let k = 0; k < levelCount; k++) {
            innerRadii[k] = innerWall;
            outerRadii[k] = pathRadius + strip[k][0];
        }
    } else {
        // Cover the full outer swept envelope (flute teeth, neck, and shank) outside the boss.
        for (let k = 0; k < levelCount; k++) {
            innerRadii[k] = Math.max(0.02, pathRadius - strip[k][0]);
            outerRadii[k] = pathRadius + strip[k][0];
        }
    }

    const ringStride = 2 * levelCount; // [inner(0..K-1), outer(0..K-1)] per angular slice
    const totalVerts = (sliceCount + 1) * ringStride;
    const vertProperties = new Float32Array(totalVerts * 3);

    const innerIdx = (s, k) => s * ringStride + k;
    const outerIdx = (s, k) => s * ringStride + levelCount + k;

    for (let s = 0; s <= sliceCount; s++) {
        const frac = s / sliceCount;
        const theta = theta0 + sweep * frac;
        const baseZ = z0 + (z1 - z0) * frac;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        for (let k = 0; k < levelCount; k++) {
            const zVal = baseZ + strip[k][1];
            const ai = innerIdx(s, k) * 3;
            vertProperties[ai] = cx + cosT * innerRadii[k];
            vertProperties[ai + 1] = cy + sinT * innerRadii[k];
            vertProperties[ai + 2] = zVal;

            const bi = outerIdx(s, k) * 3;
            vertProperties[bi] = cx + cosT * outerRadii[k];
            vertProperties[bi + 1] = cy + sinT * outerRadii[k];
            vertProperties[bi + 2] = zVal;
        }
    }

    // Triangle count:
    //   outer + inner walls: 2 * sliceCount * (levelCount - 1) quads
    //   bottom + top caps:   2 * sliceCount quads
    //   start + end caps:    2 * (levelCount - 1) quads
    const totalQuads = 2 * sliceCount * (levelCount - 1) + 2 * sliceCount + 2 * (levelCount - 1);
    const triVerts = new Uint32Array(totalQuads * 6);
    let write = 0;
    const pushQuad = (a, b, c, d) => {
        triVerts[write++] = a;
        triVerts[write++] = b;
        triVerts[write++] = c;
        triVerts[write++] = a;
        triVerts[write++] = c;
        triVerts[write++] = d;
    };

    for (let s = 0; s < sliceCount; s++) {
        for (let k = 0; k < levelCount - 1; k++) {
            // Outer wall (+e_r)
            pushQuad(outerIdx(s, k), outerIdx(s + 1, k), outerIdx(s + 1, k + 1), outerIdx(s, k + 1));
            // Inner wall (-e_r)
            pushQuad(innerIdx(s, k), innerIdx(s, k + 1), innerIdx(s + 1, k + 1), innerIdx(s + 1, k));
        }
        // Bottom cap (k = 0, -e_z)
        pushQuad(innerIdx(s, 0), innerIdx(s + 1, 0), outerIdx(s + 1, 0), outerIdx(s, 0));
        // Top cap (k = K - 1, +e_z)
        const topK = levelCount - 1;
        pushQuad(innerIdx(s, topK), outerIdx(s, topK), outerIdx(s + 1, topK), innerIdx(s + 1, topK));
    }

    // Start cap (s = 0, -e_θ) and end cap (s = sliceCount, +e_θ)
    for (let k = 0; k < levelCount - 1; k++) {
        pushQuad(innerIdx(0, k), outerIdx(0, k), outerIdx(0, k + 1), innerIdx(0, k + 1));
        pushQuad(innerIdx(sliceCount, k), innerIdx(sliceCount, k + 1), outerIdx(sliceCount, k + 1), outerIdx(sliceCount, k));
    }

    const mesh = new Instance.Mesh({ numProp: 3, vertProperties, triVerts });
    return new Instance.Manifold(mesh);
}

/**
 * Convert a rectangular sub-grid [gx0..gx1, gy0..gy1] of the anim-2d heightmap
 * into a closed, watertight Manifold solid in the exact same local coordinate
 * frame as the heightmap mesh.
 *
 * When any cell in the sub-grid has Z <= 0.001 (e.g., a pre-drilled through-hole),
 * the prism floor is placed strictly below minZ and intersected with a clip box
 * covering [0, stock.z + 10] so through-holes open cleanly with zero-thickness
 * skins eliminated.
 *
 * @param {object} Instance - Initialized manifold-3d module
 * @param {object} params
 * @returns {Manifold}
 */
export function buildHeightmapPatchManifold(Instance, { grid, gridX, gridY, rez, stock, gx0, gx1, gy0, gy1 }) {
    const nx = gx1 - gx0 + 1;
    const ny = gy1 - gy0 + 1;
    const topCount = nx * ny;
    const vertProperties = new Float32Array(topCount * 2 * 3);

    let minZ = Infinity;
    let maxZ = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < nx; i++) {
        const gx = gx0 + i;
        for (let j = 0; j < ny; j++) {
            const gy = gy0 + j;
            const src = (gx * gridY + gy) * 3;
            const vx = grid[src];
            const vy = grid[src + 1];
            const vz = grid[src + 2];
            if (vx < minX) minX = vx;
            if (vx > maxX) maxX = vx;
            if (vy < minY) minY = vy;
            if (vy > maxY) maxY = vy;
            if (vz < minZ) minZ = vz;
            if (vz > maxZ) maxZ = vz;
        }
    }

    const zFloor = Math.min(0, minZ) - 1.0;

    for (let i = 0; i < nx; i++) {
        const gx = gx0 + i;
        for (let j = 0; j < ny; j++) {
            const gy = gy0 + j;
            const src = (gx * gridY + gy) * 3;
            const topOut = (i * ny + j) * 3;
            vertProperties[topOut] = grid[src];
            vertProperties[topOut + 1] = grid[src + 1];
            vertProperties[topOut + 2] = grid[src + 2];

            const botOut = (topCount + i * ny + j) * 3;
            vertProperties[botOut] = grid[src];
            vertProperties[botOut + 1] = grid[src + 1];
            vertProperties[botOut + 2] = zFloor;
        }
    }

    const topIdx = (i, j) => i * ny + j;
    const botIdx = (i, j) => topCount + i * ny + j;

    const topQuads = (nx - 1) * (ny - 1);
    const sideQuads = 2 * (nx - 1) + 2 * (ny - 1);
    const triVerts = new Uint32Array((topQuads * 2 + sideQuads) * 6);
    let write = 0;
    const pushQuad = (a, b, c, d) => {
        triVerts[write++] = a;
        triVerts[write++] = b;
        triVerts[write++] = c;
        triVerts[write++] = a;
        triVerts[write++] = c;
        triVerts[write++] = d;
    };

    // Top (+Z) and bottom (-Z) surfaces matching anim-2d createGrid diagonal split.
    for (let i = 0; i < nx - 1; i++) {
        for (let j = 0; j < ny - 1; j++) {
            pushQuad(topIdx(i, j), topIdx(i + 1, j), topIdx(i + 1, j + 1), topIdx(i, j + 1));
            pushQuad(botIdx(i, j), botIdx(i, j + 1), botIdx(i + 1, j + 1), botIdx(i + 1, j));
        }
    }

    // Perimeter vertical walls (outward CCW).
    for (let i = 0; i < nx - 1; i++) {
        // j = 0 (-Y face)
        pushQuad(botIdx(i, 0), botIdx(i + 1, 0), topIdx(i + 1, 0), topIdx(i, 0));
        // j = ny - 1 (+Y face)
        pushQuad(botIdx(i, ny - 1), topIdx(i, ny - 1), topIdx(i + 1, ny - 1), botIdx(i + 1, ny - 1));
    }
    for (let j = 0; j < ny - 1; j++) {
        // i = 0 (-X face)
        pushQuad(botIdx(0, j), topIdx(0, j), topIdx(0, j + 1), botIdx(0, j + 1));
        // i = nx - 1 (+X face)
        pushQuad(botIdx(nx - 1, j), botIdx(nx - 1, j + 1), topIdx(nx - 1, j + 1), topIdx(nx - 1, j));
    }

    const mesh = new Instance.Mesh({ numProp: 3, vertProperties, triVerts });
    const prism = new Instance.Manifold(mesh);

    // Clip bottom cleanly to Z = 0 so pre-drilled through-holes become open bores.
    const clipX = (maxX - minX) + 4;
    const clipY = (maxY - minY) + 4;
    const clipHeight = Math.max(stock?.z || maxZ, maxZ, 1) + 10;
    const clipBox = Instance.Manifold.cube([clipX, clipY, clipHeight], false)
        .translate(minX - 2, minY - 2, 0);
    const clipped = Instance.Manifold.intersection(prism, clipBox);
    prism.delete();
    clipBox.delete();
    return clipped;
}

/**
 * Zero out the heightmap triangle indices inside [gx0..gx1, gy0..gy1] so the
 * local Manifold patch replaces that rectangular cutout seamlessly.
 *
 * @param {Uint32Array} gridInd - Heightmap index array for mesh id 0
 * @param {number} gridY - Heightmap Y sample count
 * @param {object} rect - { gx0, gx1, gy0, gy1 }
 */
export function punchHeightmapCutout(gridInd, gridY, { gx0, gx1, gy0, gy1 }) {
    const quadsY = gridY - 1;
    for (let gx = gx0 + 1; gx <= gx1; gx++) {
        for (let gy = gy0 + 1; gy <= gy1; gy++) {
            const base = ((gx - 1) * quadsY + (gy - 1)) * 6;
            gridInd[base] = 0;
            gridInd[base + 1] = 0;
            gridInd[base + 2] = 0;
            gridInd[base + 3] = 0;
            gridInd[base + 4] = 0;
            gridInd[base + 5] = 0;
        }
    }
}

/**
 * Merge overlapping or touching grid-aligned rectangles iteratively until all
 * remaining rectangles are strictly disjoint.
 */
function mergeGridRects(rects) {
    const merged = rects.map(rect => ({ ...rect }));
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < merged.length; i++) {
            for (let j = i + 1; j < merged.length; j++) {
                const a = merged[i];
                const b = merged[j];
                const overlaps = !(
                    a.gx1 + 1 < b.gx0 ||
                    b.gx1 + 1 < a.gx0 ||
                    a.gy1 + 1 < b.gy0 ||
                    b.gy1 + 1 < a.gy0
                );
                if (overlaps) {
                    a.gx0 = Math.min(a.gx0, b.gx0);
                    a.gx1 = Math.max(a.gx1, b.gx1);
                    a.gy0 = Math.min(a.gy0, b.gy0);
                    a.gy1 = Math.max(a.gy1, b.gy1);
                    merged.splice(j, 1);
                    changed = true;
                    break;
                }
            }
            if (changed) break;
        }
    }
    return merged;
}

/**
 * Manages dormant and active local Manifold patches for anim-2d hybrid simulation.
 */
export class ThreadPatchManager {
    constructor(Instance, { gridX, gridY, rez, stock, center }) {
        this.Instance = Instance;
        this.gridX = gridX;
        this.gridY = gridY;
        this.rez = rez;
        this.stock = stock;
        this.center = center;
        this.patches = [];
        this.toolCache = new Map();
        this.nextMeshId = 1000;
    }

    /**
     * Scan a flattened animation path for thread metadata or threadmill moves,
     * compute grid-aligned bounding rectangles with a 2-cell margin, merge
     * overlapping regions, and initialize dormant ThreadPatch records.
     */
    planPatches(path, toolLookup) {
        const rawRects = [];
        const { gridX, gridY, rez, stock, center } = this;
        const worldToGridX = (wx) => Math.floor((wx - center.x + stock.x / 2) / rez);
        const worldToGridY = (wy) => Math.floor((wy - center.y + stock.y / 2) / rez);
        const clampX = (gx) => Math.max(1, Math.min(gridX - 2, gx));
        const clampY = (gy) => Math.max(1, Math.min(gridY - 2, gy));

        const addCircleRect = (cx, cy, radius) => {
            const gx0 = clampX(worldToGridX(cx - radius) - 2);
            const gx1 = clampX(worldToGridX(cx + radius) + 2);
            const gy0 = clampY(worldToGridY(cy - radius) - 2);
            const gy1 = clampY(worldToGridY(cy + radius) + 2);
            if (gx1 > gx0 && gy1 > gy0) {
                rawRects.push({ gx0, gx1, gy0, gy1 });
            }
        };

        for (const rec of path) {
            if (!rec) continue;
            const tool = rec.tool ? toolLookup(rec.tool) : null;
            if (rec.thread) {
                const { cx, cy, pathRadius, wallRadius, targetRadius } = rec.thread;
                const toolRad = tool ? tool.fluteDiameter() / 2 : 0;
                const maxExtent = Math.max(
                    wallRadius || 0,
                    targetRadius || 0,
                    (pathRadius || 0) + toolRad
                ) + 1.0;
                addCircleRect(cx, cy, maxExtent);
            } else if (tool && tool.isThreadMill() && rec.point) {
                const radius = tool.fluteDiameter() / 2 + 1.5;
                addCircleRect(rec.point.x, rec.point.y, radius);
            }
        }

        const merged = mergeGridRects(rawRects);
        this.patches = merged.map(rect => ({
            id: this.nextMeshId++,
            ...rect,
            active: false,
            dirty: false,
            mesh: null,
            pendingCutters: [],
            lastStampPos: null,
            lastStampToolId: null,
            vbuf: null,
            ibuf: null,
            plen: 0,
            ilen: 0,
            newbuf: true,
            minX: rect.gx0 * rez - stock.x / 2 + rez / 2,
            maxX: rect.gx1 * rez - stock.x / 2 + rez / 2,
            minY: rect.gy0 * rez - stock.y / 2 + rez / 2,
            maxY: rect.gy1 * rez - stock.y / 2 + rez / 2,
        }));

        return this.patches;
    }

    /**
     * Find all patches whose XY bounding box (expanded by radius) overlaps a world XY point.
     */
    findPatchesNear(worldX, worldY, radius = 0, activeOnly = false) {
        const localX = worldX - this.center.x;
        const localY = worldY - this.center.y;
        return this.patches.filter(patch => {
            if (activeOnly && !patch.active) return false;
            return (
                localX + radius >= patch.minX &&
                localX - radius <= patch.maxX &&
                localY + radius >= patch.minY &&
                localY - radius <= patch.maxY
            );
        });
    }

    /**
     * Check whether a heightmap cell (gx, gy) falls strictly inside an active patch.
     */
    isCellInsideActivePatch(gx, gy) {
        for (const patch of this.patches) {
            if (patch.active && gx > patch.gx0 && gx < patch.gx1 && gy > patch.gy0 && gy < patch.gy1) {
                return true;
            }
        }
        return false;
    }

    /**
     * Lazily activate a dormant patch by capturing its current heightmap sub-grid
     * into a Manifold solid, punching out the heightmap quads, and emitting mesh_add.
     */
    activatePatch(patch, grid, gridInd, send) {
        if (patch.active) {
            return;
        }
        patch.mesh = buildHeightmapPatchManifold(this.Instance, {
            grid,
            gridX: this.gridX,
            gridY: this.gridY,
            rez: this.rez,
            stock: this.stock,
            gx0: patch.gx0,
            gx1: patch.gx1,
            gy0: patch.gy0,
            gy1: patch.gy1
        });
        patch.active = true;
        punchHeightmapCutout(gridInd, this.gridY, patch);
        this._writePatchBuffers(patch);

        if (send) {
            // Send only the compact cutout rectangle descriptor (~40 bytes) rather than
            // cloning the entire heightmap gridInd buffer on every patch activation.
            send.data({
                mesh_index_update: {
                    id: 0,
                    cutout: {
                        gx0: patch.gx0,
                        gx1: patch.gx1,
                        gy0: patch.gy0,
                        gy1: patch.gy1,
                        gridY: this.gridY
                    }
                }
            });
            send.data({
                mesh_add: {
                    id: patch.id,
                    ind: patch.ibuf,
                    pos: patch.vbuf,
                    ilen: patch.ilen,
                    plen: patch.plen
                }
            });
            send.data({ mesh_move: { id: patch.id, pos: this.center } });
        }
        patch.newbuf = false;
    }

    /**
     * Retrieve or build a cached base Manifold tool solid (tip at z = 0).
     */
    _getCachedTool(tool, pitch) {
        const key = `${tool.getID()}:${tool.isThreadMill() ? Number(pitch || 0).toFixed(4) : 'std'}`;
        let cached = this.toolCache.get(key);
        if (!cached) {
            cached = buildToolManifold(this.Instance, tool, pitch, 24);
            this.toolCache.set(key, cached);
        }
        return cached;
    }

    /**
     * Queue a swept helical threadmill cutter chunk for subtraction from a patch.
     */
    queueHelicalCut(patch, tool, threadSeg, pitch) {
        if (!patch.active) {
            return;
        }
        const localSeg = {
            ...threadSeg,
            cx: threadSeg.cx - this.center.x,
            cy: threadSeg.cy - this.center.y,
            zStart: threadSeg.zStart - this.center.z,
            zEnd: threadSeg.zEnd - this.center.z
        };
        const chunk = buildHelicalCutterSegment(this.Instance, tool, localSeg, pitch, this.stock.z);
        patch.pendingCutters.push(chunk);
        patch.dirty = true;
    }

    /**
     * Queue a revolved tool stamp at a world XYZ coordinate for subtraction from a patch.
     * Throttles redundant overlapping stamps when the same tool has barely moved in XY and Z,
     * keeping real-time WASM Manifold unions fast on finely subdivided paths.
     */
    queueToolStamp(patch, tool, worldPos, pitch = 0) {
        if (!patch.active || !worldPos) {
            return;
        }
        const toolId = tool.getID();
        const toolDiam = Math.max(0.2, tool.fluteDiameter());
        const minXYStep = Math.max(0.4, toolDiam * 0.22);
        const minZStep = Math.max(0.4, (pitch || toolDiam * 0.25) * 0.4);
        if (patch.lastStampToolId === toolId && patch.lastStampPos) {
            const dx = worldPos.x - patch.lastStampPos.x;
            const dy = worldPos.y - patch.lastStampPos.y;
            const dz = worldPos.z - patch.lastStampPos.z;
            if (Math.hypot(dx, dy) < minXYStep && Math.abs(dz) < minZStep) {
                return;
            }
        }
        patch.lastStampToolId = toolId;
        patch.lastStampPos = { x: worldPos.x, y: worldPos.y, z: worldPos.z };

        const base = this._getCachedTool(tool, pitch);
        const translated = base.translate(
            worldPos.x - this.center.x,
            worldPos.y - this.center.y,
            worldPos.z - this.center.z
        );
        patch.pendingCutters.push(translated);
        patch.dirty = true;
    }

    /**
     * Queue a single lightweight cylindrical swept volume for a purely vertical
     * threadmill plunge or retract (dx === 0, dy === 0), avoiding stacking dozens
     * of redundant toothed revolutions along the hole center or clearance axis.
     */
    queueVerticalPlunge(patch, tool, worldX, worldY, zTop, zBot) {
        if (!patch.active) {
            return;
        }
        // Convert world Z coordinates into patch-local stock Z [0, stock.z] before bounds checks.
        const localZBot = zBot - this.center.z;
        const localZTop = zTop - this.center.z;
        if (localZBot > this.stock.z + 0.05) {
            return;
        }
        const fluteRad = Math.max(0.05, tool.fluteDiameter() / 2);
        const shaftRad = Math.max(fluteRad, tool.shaftDiameter() / 2 || fluteRad);
        const fluteLen = tool.fluteLength() || 15;
        const clampedTop = Math.min(this.stock.z + 1.0, Math.max(localZTop, localZBot) + fluteLen);
        const height = Math.max(0.05, clampedTop - localZBot);
        const localX = worldX - this.center.x;
        const localY = worldY - this.center.y;
        const fluteCyl = this.Instance.Manifold.cylinder(height, fluteRad, fluteRad, 20, false)
            .translate(localX, localY, localZBot);

        // Include the larger shank cylinder above fluteLen so short-flute shaft collisions
        // are faithfully reflected in the simulation solid.
        const shaftStartZ = localZBot + fluteLen;
        if (shaftRad > fluteRad + 1e-4 && clampedTop > shaftStartZ + 1e-4) {
            const shaftHeight = clampedTop - shaftStartZ;
            const shaftCyl = this.Instance.Manifold.cylinder(shaftHeight, shaftRad, shaftRad, 20, false)
                .translate(localX, localY, shaftStartZ);
            const combined = this.Instance.Manifold.union([fluteCyl, shaftCyl]);
            fluteCyl.delete();
            shaftCyl.delete();
            patch.pendingCutters.push(combined);
        } else {
            patch.pendingCutters.push(fluteCyl);
        }
        patch.dirty = true;
    }

    /**
     * Subtract any post-threading non-thread tool overlapping an active patch.
     */
    handlePostThreadCut(tool, worldPos) {
        if (!worldPos || !this.patches.some(p => p.active)) {
            return;
        }
        const radius = tool.maxDiameter() / 2;
        const hitPatches = this.findPatchesNear(worldPos.x, worldPos.y, radius, true);
        for (const patch of hitPatches) {
            this.queueToolStamp(patch, tool, worldPos, 0);
        }
    }

    /**
     * Batch-union queued cutters and subtract them from each dirty patch once per frame.
     * Subtracts in chunks of up to 16 solids so Manifold.union never handles huge arrays at once.
     */
    flushUpdates(send) {
        const BATCH_SIZE = 16;
        for (const patch of this.patches) {
            if (!patch.active || !patch.dirty || !patch.pendingCutters.length) {
                continue;
            }
            const cutters = patch.pendingCutters;
            patch.pendingCutters = [];
            patch.dirty = false;

            for (let start = 0; start < cutters.length; start += BATCH_SIZE) {
                const slice = cutters.slice(start, start + BATCH_SIZE);
                const combined = slice.length === 1
                    ? slice[0]
                    : this.Instance.Manifold.union(slice);
                const previous = patch.mesh;
                patch.mesh = previous.subtract(combined);
                previous.delete();
                if (slice.length > 1) {
                    combined.delete();
                }
                for (const cutter of slice) {
                    cutter.delete();
                }
            }

            this._writePatchBuffers(patch);
            if (send) {
                // Without SharedArrayBuffer, postMessage structured-clones buffers, so resend
                // pos/ind on every flush instead of only when buffers reallocate.
                const hasSab = typeof SharedArrayBuffer !== 'undefined';
                const isSharedVert = hasSab && patch.vbuf?.buffer instanceof SharedArrayBuffer;
                const isSharedInd = hasSab && patch.ibuf?.buffer instanceof SharedArrayBuffer;
                send.data({
                    mesh_update: {
                        id: patch.id,
                        ind: (patch.newbuf || !isSharedInd) ? patch.ibuf : undefined,
                        pos: (patch.newbuf || !isSharedVert) ? patch.vbuf : undefined,
                        ilen: patch.ilen,
                        plen: patch.plen
                    }
                });
            }
            patch.newbuf = false;
        }
    }

    /**
     * Copy a patch Manifold's triangle mesh into reusable typed buffers.
     */
    _writePatchBuffers(patch) {
        const raw = patch.mesh.getMesh();
        const vertCount = raw.numVert * 3;
        const indCount = raw.numTri * 3;
        patch.plen = raw.numVert;
        patch.ilen = indCount;

        if (!patch.vbuf || patch.vbuf.length < vertCount) {
            const alloc = vertCount * 4 + 256 * 1024;
            patch.vbuf = new Float32Array(new BufferCtor(alloc));
            patch.newbuf = true;
        }
        if (!patch.ibuf || patch.ibuf.length < indCount) {
            const alloc = indCount * 4 + 256 * 1024;
            patch.ibuf = new Uint32Array(new BufferCtor(alloc));
            patch.newbuf = true;
        }
        patch.vbuf.set(raw.vertProperties);
        patch.ibuf.set(raw.triVerts);
    }

    /**
     * Release all WASM Manifold objects owned by this manager.
     */
    dispose() {
        for (const patch of this.patches) {
            for (const cutter of patch.pendingCutters) {
                cutter.delete();
            }
            patch.pendingCutters = [];
            if (patch.mesh) {
                patch.mesh.delete();
                patch.mesh = null;
            }
            patch.active = false;
        }
        for (const toolSolid of this.toolCache.values()) {
            toolSolid.delete();
        }
        this.toolCache.clear();
        this.patches = [];
    }
}
