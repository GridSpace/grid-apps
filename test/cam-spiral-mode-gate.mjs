// Run with: node --experimental-vm-modules test/cam-spiral-mode-gate.mjs
// Verifies:
//   1-2. OpArea.prepare() only takes the spiral clearing emission path when
//        op.mode === 'clear' && op.clearing === 'spiral', keeping trace/follow ops
//        routed through ops.pocket().
//   3-6. Spiral clearing transitions stay low (0.1 mm above prior cleared floor)
//        via direct rapid moves when the 2D chord stays inside prior
//        spiralClearedBounds, and fall back to setNextIsMove(true) when crossing
//        islands, concave walls, sliceIdx===0 multi-spiral jumps, missing bounds,
//        or camForceZMax.
//   7.   Real prepare.js honors { direct: true } when !camForceZMax, enforces
//        zSafe retract when camForceZMax is true, and routes setNextIsMove(true)
//        through upAndOver with a rapid approach to stockZ + 0.1 before plunge.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = globalThis;
globalThis.self.ClipperLib = {
    ClipType: {},
    PolyType: {},
    PolyFillType: {},
};

const EPS = 1e-6;

function pointToSegmentDistSq2D(point, segStart, segEnd) {
    const dx = segEnd.x - segStart.x;
    const dy = segEnd.y - segStart.y;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq > 0 ? ((point.x - segStart.x) * dx + (point.y - segStart.y) * dy) / lenSq : 0;
    t = Math.max(0, Math.min(1, t));
    const projX = segStart.x + dx * t;
    const projY = segStart.y + dy * t;
    const diffX = point.x - projX;
    const diffY = point.y - projY;
    return diffX * diffX + diffY * diffY;
}

function segmentIntersection2D(p1, p2, p3, p4) {
    const s1x = p2.x - p1.x;
    const s1y = p2.y - p1.y;
    const s2x = p4.x - p3.x;
    const s2y = p4.y - p3.y;
    const denom = -s2x * s1y + s1x * s2y;
    if (Math.abs(denom) <= 1e-12) {
        return null;
    }
    const s = (-s1y * (p1.x - p3.x) + s1x * (p1.y - p3.y)) / denom;
    const t = (s2x * (p1.y - p3.y) - s2y * (p1.x - p3.x)) / denom;
    if (s >= 0 && s <= 1 && t >= 0 && t <= 1) {
        return new MockPoint(p1.x + t * s1x, p1.y + t * s1y, p1.z + t * (p2.z - p1.z));
    }
    return null;
}

/**
 * Minimal 3D point stub supporting OpArea and prepare.js checks.
 */
class MockPoint {
    constructor(x = 0, y = 0, z = 0, a) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.a = a;
    }
    clone() {
        return new MockPoint(this.x, this.y, this.z, this.a);
    }
    setZ(nextZ) {
        this.z = nextZ;
        return this;
    }
    setA(nextA) {
        this.a = nextA;
        return this;
    }
    annotate() {
        return this;
    }
    move(delta) {
        this.x += delta.x || 0;
        this.y += delta.y || 0;
        this.z += delta.z || 0;
        return this;
    }
    distTo2D(other) {
        return Math.hypot(this.x - other.x, this.y - other.y);
    }
    distTo3D(other) {
        return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z);
    }
    distToPolySegments(poly) {
        let minDistSq = Infinity;
        const pts = poly.points;
        for (let i = 0; i < pts.length; i++) {
            const distSq = pointToSegmentDistSq2D(this, pts[i], pts[(i + 1) % pts.length]);
            if (distSq < minDistSq) {
                minDistSq = distSq;
            }
        }
        return Math.sqrt(minDistSq);
    }
    inPolygon(poly) {
        const pts = poly.points;
        let inside = false;
        for (let i = 0; i < pts.length; i++) {
            const p1 = pts[i];
            const p2 = pts[(i + 1) % pts.length];
            if ((p1.y >= this.y) !== (p2.y >= this.y) &&
                this.x <= (p2.x - p1.x) * (this.y - p1.y) / (p2.y - p1.y) + p1.x) {
                inside = !inside;
            }
        }
        return inside;
    }
    nearPolygon(poly, maxDistSq) {
        const pts = poly.points;
        for (let i = 0; i < pts.length; i++) {
            if (pointToSegmentDistSq2D(this, pts[i], pts[(i + 1) % pts.length]) <= maxDistSq) {
                return true;
            }
        }
        return false;
    }
    isInPolygon(poly) {
        if (Array.isArray(poly)) {
            return poly.some(item => this.isInPolygon(item));
        }
        if (this.inPolygon(poly) || this.nearPolygon(poly, 1e-6)) {
            if (poly.inner) {
                for (const hole of poly.inner) {
                    if (this.inPolygon(hole) && !this.nearPolygon(hole, 1e-6)) {
                        return false;
                    }
                }
            }
            return true;
        }
        return false;
    }
}

const newPoint = (x = 0, y = 0, z = 0, a) => new MockPoint(x, y, z, a);

/**
 * Minimal polygon stub supporting closed loops, holes, bounds, and intersections.
 */
class MockPolygon {
    constructor(points = [], open = false) {
        this.points = points;
        this.open = open;
        this.inner = undefined;
    }
    get length() {
        return this.points.length;
    }
    get bounds() {
        const box = this.getBounds3D();
        return {
            minx: box.min.x,
            miny: box.min.y,
            maxx: box.max.x,
            maxy: box.max.y,
            containsXY: (x, y) => x >= box.min.x && x <= box.max.x && y >= box.min.y && y <= box.max.y,
        };
    }
    fromArray(rawArray) {
        // Format matches src/geo/polygon.js: flag === 1 is open, flag === 0 is closed.
        const flag = rawArray[0];
        this.open = flag === 1;
        this.points = [];
        for (let i = 1; i + 2 < rawArray.length; i += 3) {
            this.points.push(new MockPoint(rawArray[i], rawArray[i + 1], rawArray[i + 2]));
        }
        return this;
    }
    clone(deep = false) {
        const copy = new MockPolygon(this.points.map(pt => pt.clone()), this.open);
        if (deep && this.inner) {
            copy.inner = this.inner.map(hole => hole.clone(true));
        }
        return copy;
    }
    isOpen() {
        return this.open;
    }
    isClosed() {
        return !this.open;
    }
    setOpen(isOpen = true) {
        this.open = isOpen;
        return this;
    }
    setZ(nextZ) {
        for (const pt of this.points) {
            pt.z = nextZ;
        }
        if (this.inner) {
            for (const hole of this.inner) {
                hole.setZ(nextZ);
            }
        }
        return this;
    }
    minZ() {
        return this.points.reduce((minVal, pt) => Math.min(minVal, pt.z), Infinity);
    }
    maxZ() {
        return this.points.reduce((maxVal, pt) => Math.max(maxVal, pt.z), -Infinity);
    }
    avgZ() {
        if (!this.points.length) {
            return 0;
        }
        return this.points.reduce((sum, pt) => sum + pt.z, 0) / this.points.length;
    }
    onZ(targetZ, tolerance = 1e-4) {
        return this.points.every(pt => Math.abs(pt.z - targetZ) <= tolerance);
    }
    getBounds3D() {
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        for (const pt of this.points) {
            minX = Math.min(minX, pt.x);
            minY = Math.min(minY, pt.y);
            minZ = Math.min(minZ, pt.z);
            maxX = Math.max(maxX, pt.x);
            maxY = Math.max(maxY, pt.y);
            maxZ = Math.max(maxZ, pt.z);
        }
        return {
            min: new MockPoint(minX, minY, minZ),
            max: new MockPoint(maxX, maxY, maxZ),
        };
    }
    area() {
        let signedArea = 0;
        const pointCount = this.points.length;
        for (let i = 0; i < pointCount; i++) {
            const current = this.points[i];
            const next = this.points[(i + 1) % pointCount];
            signedArea += current.x * next.y - next.x * current.y;
        }
        return Math.abs(signedArea) * 0.5;
    }
    intersections(lineStart, lineEnd, deep = false) {
        const hits = [];
        const pts = this.points;
        for (let i = 0; i < pts.length; i++) {
            const hit = segmentIntersection2D(lineStart, lineEnd, pts[i], pts[(i + 1) % pts.length]);
            if (hit) {
                hits.push(hit);
            }
        }
        if (deep && this.inner) {
            for (const hole of this.inner) {
                hits.push(...hole.intersections(lineStart, lineEnd, false));
            }
        }
        return hits;
    }
    findClosestPointTo(targetPoint) {
        let closestIndex = 0;
        let closestDistance = Infinity;
        for (let i = 0; i < this.points.length; i++) {
            const dist = this.points[i].distTo2D(targetPoint);
            if (dist < closestDistance) {
                closestDistance = dist;
                closestIndex = i;
            }
        }
        return {
            poly: this,
            index: closestIndex,
            point: this.points[closestIndex],
            distance: closestDistance,
        };
    }
}

class MockCamOp {
    constructor(state, op) {
        this.state = state;
        this.op = op;
    }
}

class MockTool {
    getType() {
        return 'endmill';
    }
    fluteDiameter() {
        return 3.175;
    }
    hasTaper() {
        return false;
    }
    getStepSize(stepFraction) {
        return this.fluteDiameter() * (stepFraction || 0.25);
    }
}

const mockPolyLib = {
    reconnect(polys) {
        return polys;
    },
    nest(polys) {
        return polys;
    },
    flatten(items) {
        if (!items) {
            return [];
        }
        return Array.isArray(items) ? items.flat(Infinity).filter(Boolean) : [items];
    },
    offset(inputPolys, distances, options = {}) {
        const result = [];
        for (const poly of inputPolys) {
            const offsetCopy = poly.clone(true);
            if (options.z !== undefined) {
                offsetCopy.setZ(options.z);
            }
            result.push(offsetCopy);
        }
        if (options.outs) {
            options.outs.push(...result);
        }
        return result;
    },
    setWinding() {},
    setZ(polys, targetZ) {
        for (const poly of polys) {
            poly.setZ(targetZ);
        }
        return polys;
    },
    union(polys) {
        return polys;
    },
};

async function loadVmModule(relativePath, mocks) {
    const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: relativePath });
    await mod.link(specifier => {
        const exportedValues = mocks[specifier];
        assert.ok(exportedValues, `unexpected import "${specifier}" in ${relativePath}`);
        return new vm.SyntheticModule(Object.keys(exportedValues), function () {
            for (const [exportName, exportValue] of Object.entries(exportedValues)) {
                this.setExport(exportName, exportValue);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const mockLayerSink = {
    setLayer() {
        return this;
    },
    addPolys() {
        return this;
    },
};

const opAreaModule = await loadVmModule('../src/kiri/mode/cam/work/op-area.js', {
    '../core/op.js': { CamOp: MockCamOp },
    '../core/tool.js': { Tool: MockTool },
    '../../../core/slice.js': {
        newSlice: (z) => ({
            z,
            output: () => mockLayerSink,
        }),
    },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon: (points, open) => new MockPolygon(points, open) },
    '../../../../geo/polygons.js': { polygons: mockPolyLib },
    '../../../../geo/base.js': {
        base: { config: { precision_merge_sq: 1e-6 } },
        util: {
            lerp(topZ, bottomZ, stepDown) {
                const levels = [];
                for (let z = topZ - stepDown; z > bottomZ + 1e-6; z -= stepDown) {
                    levels.push(z);
                }
                levels.push(bottomZ);
                return levels;
            },
        },
    },
    '../../../../geo/paths.js': { tip2tipJoin: (paths) => paths },
    './init-work.js': { CAM: { surface_find: () => [] } },
    './spiral.js': { spiralizeLoops: (loops) => loops },
    // Present on jeffs-working-branch (ignored on feature-spiral-toolpaths).
    './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
    './contour-holes.js': { prunePolysInHoles: (polys) => polys },
});

const opTraceModule = await loadVmModule('../src/kiri/mode/cam/work/op-trace.js', {
    '../core/op.js': { CamOp: MockCamOp },
    './op-area.js': { OpArea: opAreaModule.OpArea },
});

const prepareModule = await loadVmModule('../src/kiri/mode/cam/work/prepare.js', {
    '../../../../geo/paths.js': { tip2tipEmit() {}, poly2polyEmit() {} },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygons.js': { polygons: mockPolyLib },
    '../../../core/render.js': { render: { path: async () => [] } },
    '../../../core/print.js': {
        newPrint: () => ({
            output: [],
            ready: async () => {},
            addOutput(layer, point, emit, speed, tool, opts) {
                if (point) {
                    layer.push({ point: point.clone(), emit, speed, tool, opts });
                }
            },
        }),
    },
    '../core/tool.js': { Tool: MockTool },
    '../../../../geo/polygon.js': { newPolygon: (points, open) => new MockPolygon(points, open) },
});

function createRectPoly(minX, minY, maxX, maxY, z, open = false) {
    return new MockPolygon([
        new MockPoint(minX, minY, z),
        new MockPoint(maxX, minY, z),
        new MockPoint(maxX, maxY, z),
        new MockPoint(minX, maxY, z),
    ], open);
}

function createSquarePoly(minX, minY, size, z) {
    return createRectPoly(minX, minY, minX + size, minY + size, z, false);
}

function createMockState(topStock = 6.35, topZ = 6.35, clearance = 10, processOverrides = {}) {
    return {
        settings: {
            controller: { devel: false, edgeangle: 15 },
            process: {
                camDepthFirst: true,
                camForceZMax: false,
                camEaseDown: false,
                camRoundCorners: false,
                camZClearance: clearance,
                easeDown: false,
                ...processOverrides,
            },
        },
        widget: { id: 'widget-1', getGeoVertices: () => [] },
        addSlices() {},
        axisIndex: 0,
        color: 0,
        cutTabs: (_tabs, outs) => outs,
        shadow: { base: [], holes: [] },
        shadowAt: async () => [],
        setToolDiam() {},
        tabs: [],
        workarea: {
            top_stock: topStock,
            top_z: topZ,
            bottom_z: 0,
        },
    };
}

function createPrepareOpsRecorder(initialPoint = new MockPoint(0, 0, 16.35)) {
    let lastPoint = initialPoint.clone();
    const pocketCalls = [];
    const camOutCalls = [];
    const polyEmitCalls = [];
    const nextIsMoveCalls = [];

    const ops = {
        printPoint: initialPoint.clone(),
        newLayer() {},
        getTool: () => new MockTool(),
        setContouring() {},
        setNextIsMove(safe) {
            nextIsMoveCalls.push(safe);
        },
        setTolerance() {},
        setTravelBoundary() {},
        tip2tipEmit() {},
        getLastPoint() {
            return lastPoint.clone();
        },
        camOut(point, emit, opts) {
            camOutCalls.push({ point: point.clone(), emit, opts });
            lastPoint = point.clone();
            return point;
        },
        pocket(params) {
            pocketCalls.push(params);
        },
        poly2polyEmit(polys, _startPoint, emitter) {
            let emitIndex = 0;
            for (const poly of polys) {
                emitIndex += 1;
                lastPoint = emitter(poly, 0, emitIndex);
            }
        },
        polyEmit(poly, index, engage) {
            polyEmitCalls.push({ poly, index, engage });
            lastPoint = poly.points[poly.points.length - 1].clone();
            return lastPoint.clone();
        },
    };

    return { ops, pocketCalls, camOutCalls, polyEmitCalls, nextIsMoveCalls };
}

// Test 1: OpArea in trace mode with stale clearing='spiral' must delegate to pocket().
{
    const state = createMockState(6.35, 6.35, 10);
    const traceAreaOp = new opAreaModule.OpArea(state, {
        mode: 'trace',
        clearing: 'spiral',
        down: 2,
    });
    // Feature branch initializes surfaces/fillets inside slice(), so seed them for direct prepare() calls.
    traceAreaOp.surfaces = [];
    traceAreaOp.fillets = [];
    const sliceZLevels = [4.35, 2.35, 0.35];
    traceAreaOp.areas = [
        sliceZLevels.map(z => ({
            z,
            camLines: [createSquarePoly(0, 0, 6, z)],
            tool_shadow: [],
        })),
    ];

    const recorder = createPrepareOpsRecorder();
    traceAreaOp.prepare(recorder.ops, () => {});

    assert.equal(recorder.pocketCalls.length, 1, 'trace mode must delegate to ops.pocket() once');
    assert.equal(recorder.pocketCalls[0].outline, true, 'trace mode must pass outline=true to ops.pocket()');
    assert.equal(recorder.pocketCalls[0].slices.length, 3, 'trace mode must pass all 3 slices to ops.pocket()');
    assert.equal(recorder.camOutCalls.length, 0, 'trace mode must not emit spiral per-layer camOut retracts');
}

// Test 2: OpTrace in follow mode inheriting clearing='spiral' must delegate to pocket().
{
    const state = createMockState(6.35, 6.35, 10);
    const traceOp = new opTraceModule.OpTrace(state, {
        type: 'trace',
        mode: 'follow',
        clearing: 'spiral',
        offset: 'inside',
        down: 2.5,
        thru: true,
        areas: {
            'widget-1': [
                [0, 0, 0, 0, 6, 0, 0, 6, 6, 0, 0, 6, 0],
            ],
        },
    });
    await traceOp.slice(() => {});

    assert.equal(traceOp.op_trace.op.mode, 'trace', 'OpTrace follow mode must map to OpArea mode="trace"');
    assert.equal(traceOp.op_trace.op.clearing, 'spiral', 'OpTrace forwards inherited clearing="spiral"');
    assert.ok(traceOp.op_trace.areas[0].length >= 2, 'OpTrace slice must produce multiple Z layers');

    const recorder = createPrepareOpsRecorder();
    await traceOp.prepare(recorder.ops, () => {});

    assert.equal(recorder.pocketCalls.length, 1, 'OpTrace follow mode must route through ops.pocket()');
    assert.equal(recorder.camOutCalls.length, 0, 'OpTrace follow mode must not retract to safeZWidget per layer');
}

// Test 3: OpArea in clear mode with clearing='spiral' and no spiralClearedBounds falls back to setNextIsMove(true).
{
    const state = createMockState(6.35, 6.35, 10);
    const spiralClearOp = new opAreaModule.OpArea(state, {
        mode: 'clear',
        clearing: 'spiral',
        down: 2,
    });
    spiralClearOp.surfaces = [];
    spiralClearOp.fillets = [];
    const firstSpiralSlice0 = createSquarePoly(0, 0, 10, 4.35);
    const firstSpiralSlice1 = createSquarePoly(0, 0, 5, 2.35);
    const secondSpiralSlice1 = createSquarePoly(20, 0, 5, 2.35);
    spiralClearOp.areas = [[
        { z: 4.35, camLines: [firstSpiralSlice0], tool_shadow: [] },
        { z: 2.35, camLines: [firstSpiralSlice1, secondSpiralSlice1], tool_shadow: [] },
    ]];

    const recorder = createPrepareOpsRecorder();
    spiralClearOp.prepare(recorder.ops, () => {});

    assert.equal(recorder.pocketCalls.length, 0, 'clear mode spiral must bypass ops.pocket()');
    assert.equal(recorder.polyEmitCalls.length, 3, 'clear mode spiral must emit all 3 spiral polygons');
    assert.deepEqual(
        recorder.nextIsMoveCalls,
        [true, true],
        'without spiralClearedBounds, transitions between Z slices and disconnected spirals must call setNextIsMove(true)'
    );
    assert.equal(recorder.camOutCalls.length, 0, 'fallback safe retract must delegate to prepare.js instead of manual camOut');
}

// Test 4: Cleared spiral pocket uses a low 0.1 mm Z-hop + direct rapid + plunge when unobstructed.
{
    const state = createMockState(10, 10, 10);
    const spiralClearOp = new opAreaModule.OpArea(state, {
        mode: 'clear',
        clearing: 'spiral',
        down: 2,
    });
    spiralClearOp.surfaces = [];
    spiralClearOp.fillets = [];
    const clearedOuter = createRectPoly(-10, -10, 10, 10, 8);
    // Open spiral starts near center (0, 0) and ends on outer wall (0, -8).
    const spiralPass0 = new MockPolygon([new MockPoint(0, 0, 8), new MockPoint(0, -8, 8)], true);
    const spiralPass1 = new MockPolygon([new MockPoint(0, 0, 6), new MockPoint(0, -8, 6)], true);
    spiralClearOp.areas = [[
        { z: 8, camLines: [spiralPass0], tool_shadow: [], spiralFloorZ: 8, spiralClearedBounds: [clearedOuter] },
        { z: 6, camLines: [spiralPass1], tool_shadow: [], spiralFloorZ: 6, spiralClearedBounds: [clearedOuter.clone().setZ(6)] },
    ]];

    const recorder = createPrepareOpsRecorder();
    spiralClearOp.prepare(recorder.ops, () => {});

    assert.equal(recorder.nextIsMoveCalls.length, 0, 'unobstructed cleared transition must not call setNextIsMove(true)');
    assert.equal(recorder.camOutCalls.length, 3, 'expected lift, horizontal direct rapid, and plunge');
    assert.equal(recorder.camOutCalls[0].emit, 0);
    assert.ok(Math.abs(recorder.camOutCalls[0].point.x - 0) < EPS && Math.abs(recorder.camOutCalls[0].point.y - -8) < EPS);
    assert.ok(Math.abs(recorder.camOutCalls[0].point.z - 8.1) < EPS, 'expected hop lift to prevFloorZ + 0.1');
    assert.equal(recorder.camOutCalls[0].opts?.direct, true);

    assert.equal(recorder.camOutCalls[1].emit, 0);
    assert.ok(Math.abs(recorder.camOutCalls[1].point.x - 0) < EPS && Math.abs(recorder.camOutCalls[1].point.y - 0) < EPS);
    assert.ok(Math.abs(recorder.camOutCalls[1].point.z - 8.1) < EPS, 'expected direct rapid across at hopZ');
    assert.equal(recorder.camOutCalls[1].opts?.direct, true);

    assert.equal(recorder.camOutCalls[2].emit, 1);
    assert.ok(Math.abs(recorder.camOutCalls[2].point.x - 0) < EPS && Math.abs(recorder.camOutCalls[2].point.y - 0) < EPS);
    assert.ok(Math.abs(recorder.camOutCalls[2].point.z - 6) < EPS, 'expected straight plunge to next spiral start');
}

// Test 5: Island holes and concave U-shaped pockets reject low Z-hops and trigger setNextIsMove(true).
{
    const state = createMockState(10, 10, 10);

    // 5a: Central island hole blocks chord from (-10, 0, 8) to (10, 0, 6).
    const islandOp = new opAreaModule.OpArea(state, { mode: 'clear', clearing: 'spiral', down: 2 });
    islandOp.surfaces = [];
    islandOp.fillets = [];
    const outerWithIsland = createRectPoly(-15, -15, 15, 15, 8);
    outerWithIsland.inner = [createRectPoly(-4, -4, 4, 4, 8)];
    islandOp.areas = [[
        {
            z: 8,
            camLines: [new MockPolygon([new MockPoint(-10, -10, 8), new MockPoint(-10, 0, 8)], true)],
            tool_shadow: [],
            spiralFloorZ: 8,
            spiralClearedBounds: [outerWithIsland],
        },
        {
            z: 6,
            camLines: [new MockPolygon([new MockPoint(10, 0, 6), new MockPoint(10, 10, 6)], true)],
            tool_shadow: [],
            spiralFloorZ: 6,
            spiralClearedBounds: [outerWithIsland.clone(true).setZ(6)],
        },
    ]];
    const islandRec = createPrepareOpsRecorder();
    islandOp.prepare(islandRec.ops, () => {});
    assert.deepEqual(islandRec.nextIsMoveCalls, [true], 'island-crossing chord must trigger setNextIsMove(true)');
    assert.equal(islandRec.camOutCalls.length, 0, 'island-crossing chord must emit zero direct low-hop moves');

    // 5b: Concave U-shaped pocket rejects chord bridging the open slot between arms.
    const concaveOp = new opAreaModule.OpArea(state, { mode: 'clear', clearing: 'spiral', down: 2 });
    concaveOp.surfaces = [];
    concaveOp.fillets = [];
    const uShape = new MockPolygon([
        new MockPoint(0, 0, 8),
        new MockPoint(30, 0, 8),
        new MockPoint(30, 30, 8),
        new MockPoint(20, 30, 8),
        new MockPoint(20, 10, 8),
        new MockPoint(10, 10, 8),
        new MockPoint(10, 30, 8),
        new MockPoint(0, 30, 8),
    ], false);
    concaveOp.areas = [[
        {
            z: 8,
            camLines: [new MockPolygon([new MockPoint(5, 5, 8), new MockPoint(5, 25, 8)], true)],
            tool_shadow: [],
            spiralFloorZ: 8,
            spiralClearedBounds: [uShape],
        },
        {
            z: 6,
            camLines: [new MockPolygon([new MockPoint(25, 25, 6), new MockPoint(25, 5, 6)], true)],
            tool_shadow: [],
            spiralFloorZ: 6,
            spiralClearedBounds: [uShape.clone(true).setZ(6)],
        },
    ]];
    const concaveRec = createPrepareOpsRecorder();
    concaveOp.prepare(concaveRec.ops, () => {});
    assert.deepEqual(concaveRec.nextIsMoveCalls, [true], 'concave U-bridge chord must trigger setNextIsMove(true)');
    assert.equal(concaveRec.camOutCalls.length, 0, 'concave U-bridge chord must emit zero direct low-hop moves');
}

// Test 6: camForceZMax=true and sliceIdx===0 disconnected spirals both force setNextIsMove(true).
{
    const clearedOuter = createRectPoly(-10, -10, 10, 10, 8);

    // 6a: camForceZMax=true forbids low hops even when chord is unobstructed.
    const forceMaxState = createMockState(10, 10, 10, { camForceZMax: true });
    const forceMaxOp = new opAreaModule.OpArea(forceMaxState, { mode: 'clear', clearing: 'spiral', down: 2 });
    forceMaxOp.surfaces = [];
    forceMaxOp.fillets = [];
    forceMaxOp.areas = [[
        {
            z: 8,
            camLines: [new MockPolygon([new MockPoint(0, 0, 8), new MockPoint(0, -8, 8)], true)],
            tool_shadow: [],
            spiralFloorZ: 8,
            spiralClearedBounds: [clearedOuter],
        },
        {
            z: 6,
            camLines: [new MockPolygon([new MockPoint(0, 0, 6), new MockPoint(0, -8, 6)], true)],
            tool_shadow: [],
            spiralFloorZ: 6,
            spiralClearedBounds: [clearedOuter.clone().setZ(6)],
        },
    ]];
    const forceMaxRec = createPrepareOpsRecorder();
    forceMaxOp.prepare(forceMaxRec.ops, () => {});
    assert.deepEqual(forceMaxRec.nextIsMoveCalls, [true], 'camForceZMax must force setNextIsMove(true)');
    assert.equal(forceMaxRec.camOutCalls.length, 0, 'camForceZMax must not emit low Z-hop moves');

    // 6b: sliceIdx===0 && count>1 has no prior cleared slice, so it must retract safely.
    const firstSliceState = createMockState(10, 10, 10);
    const firstSliceOp = new opAreaModule.OpArea(firstSliceState, { mode: 'clear', clearing: 'spiral', down: 2 });
    firstSliceOp.surfaces = [];
    firstSliceOp.fillets = [];
    firstSliceOp.areas = [[
        {
            z: 8,
            camLines: [
                new MockPolygon([new MockPoint(-8, 0, 8), new MockPoint(-2, 0, 8)], true),
                new MockPolygon([new MockPoint(2, 0, 8), new MockPoint(8, 0, 8)], true),
            ],
            tool_shadow: [],
            spiralFloorZ: 8,
            spiralClearedBounds: [clearedOuter],
        },
    ]];
    const firstSliceRec = createPrepareOpsRecorder();
    firstSliceOp.prepare(firstSliceRec.ops, () => {});
    assert.deepEqual(firstSliceRec.nextIsMoveCalls, [true], 'sliceIdx===0 disconnected spirals must call setNextIsMove(true)');
    assert.equal(firstSliceRec.camOutCalls.length, 0, 'sliceIdx===0 disconnected spirals must not low-hop');
}

// Test 7: Real prepare.js honors { direct: true } when !camForceZMax, enforces zSafe when
// camForceZMax is true, and routes setNextIsMove(true) -> polyEmit through upAndOver rapid approach.
{
    async function runPrepareScenario(camForceZMax, actionFn) {
        const settings = {
            device: { spindleMax: 15000 },
            controller: { alignTop: false },
            stock: { x: 40, y: 40, z: 10, center: { x: 0, y: 0, z: 5 } },
            process: {
                camArcEnabled: false,
                camDepthFirst: true,
                camEaseAngle: 5,
                camEaseDown: false,
                camFastFeed: 2000,
                camFastFeedZ: 500,
                camZTop: 0,
                camZClearance: 10,
                camStockX: 0,
                camStockY: 0,
                camStockZ: 0,
                camStockIndexed: false,
                camStockOffset: true,
                camForceZMax,
                camFullEngage: 0.75,
                camInnerFirst: false,
                camOriginCenter: true,
                camOriginOffX: 0,
                camOriginOffY: 0,
                camOriginOffZ: 0,
            },
        };
        const print = {
            output: [],
            ready: async () => {},
            addOutput(layer, point, emit, speed, tool, opts) {
                if (point) {
                    layer.push({ point: point.clone(), emit, speed, tool, opts });
                }
            },
        };
        const mockOp = {
            op: { type: 'pocket', tool: 1, rate: 800, plunge: 200, spindle: 10000 },
            weight: () => 1,
            type: () => 'pocket',
            async prepare(ops) {
                actionFn(ops);
            },
        };
        const widget = {
            id: 'w1',
            track: { pos: { x: 0, y: 0, z: 0 }, top: 10 },
            getBoundingBox: () => ({
                min: newPoint(-20, -20, 0),
                max: newPoint(20, 20, 10),
                dim: newPoint(40, 40, 10),
            }),
            camops: [mockOp],
        };
        await prepareModule.prepare_one(widget, settings, print, undefined, () => {});
        const flat = [];
        for (const layer of print.output) {
            if (Array.isArray(layer)) {
                flat.push(...layer);
            }
        }
        return flat;
    }

    // 7a: direct rapid with deltaXY > 2*toolDiam inside travelBounds stays at hopZ=8.1.
    const blockingBounds = [createRectPoly(-15, -15, 15, 15, 8)];
    const directRecords = await runPrepareScenario(false, ops => {
        ops.setTravelBoundary(blockingBounds);
        ops.camOut(new MockPoint(-8, 0, 8), 1);
        ops.camOut(new MockPoint(-8, 0, 8.1), 0, { direct: true });
        ops.camOut(new MockPoint(8, 0, 8.1), 0, { direct: true });
        ops.camOut(new MockPoint(8, 0, 6), 1);
    });
    const directCrossMove = directRecords.find(
        rec => rec.emit === 0 && Math.abs(rec.point.x - 8) < EPS && Math.abs(rec.point.z - 8.1) < EPS
    );
    assert.ok(directCrossMove, 'direct rapid must move straight to (8, 0, 8.1)');
    const directIntermediateZSafe = directRecords.slice(
        directRecords.findIndex(rec => Math.abs(rec.point.x - -8) < EPS && Math.abs(rec.point.z - 8) < EPS),
        directRecords.findIndex(rec => Math.abs(rec.point.x - 8) < EPS && Math.abs(rec.point.z - 6) < EPS)
    ).some(rec => rec.point.z > 15);
    assert.equal(directIntermediateZSafe, false, 'direct rapid must not retract to zSafe when camForceZMax is false');

    // 7b: camForceZMax=true overrides { direct: true } and retracts to zSafe=20.
    const forcedZMaxRecords = await runPrepareScenario(true, ops => {
        ops.setTravelBoundary(blockingBounds);
        ops.camOut(new MockPoint(-8, 0, 8), 1);
        ops.camOut(new MockPoint(-8, 0, 8.1), 0, { direct: true });
        ops.camOut(new MockPoint(8, 0, 8.1), 0, { direct: true });
    });
    const didRetractToZSafe = forcedZMaxRecords.some(rec => rec.emit === 0 && Math.abs(rec.point.z - 20) < EPS);
    assert.equal(didRetractToZSafe, true, 'camForceZMax=true must retract to zSafe even with { direct: true }');

    // 7c: setNextIsMove(true) before polyEmit retracts to zSafe=20, rapids to stockZ+0.1=10.1, then plunges.
    const safeRetractRecords = await runPrepareScenario(false, ops => {
        ops.setTravelBoundary(blockingBounds);
        ops.camOut(new MockPoint(-8, 0, 8), 1);
        ops.setNextIsMove(true);
        ops.newLayer();
        ops.polyEmit(new MockPolygon([new MockPoint(8, 0, 6), new MockPoint(10, 0, 6)], true), 0, true);
    });
    const retractIdx = safeRetractRecords.findIndex(
        rec => rec.emit === 0 && Math.abs(rec.point.x - -8) < EPS && Math.abs(rec.point.z - 20) < EPS
    );
    const travelSafeIdx = safeRetractRecords.findIndex(
        (rec, idx) => idx > retractIdx && rec.emit === 0 && Math.abs(rec.point.x - 8) < EPS && Math.abs(rec.point.z - 20) < EPS
    );
    const rapidApproachIdx = safeRetractRecords.findIndex(
        (rec, idx) => idx > travelSafeIdx && rec.emit === 0 && Math.abs(rec.point.x - 8) < EPS && Math.abs(rec.point.z - 10.1) < EPS
    );
    const plungeIdx = safeRetractRecords.findIndex(
        (rec, idx) => idx > rapidApproachIdx && rec.emit === 1 && Math.abs(rec.point.x - 8) < EPS && Math.abs(rec.point.z - 6) < EPS
    );
    assert.ok(retractIdx >= 0, 'expected retract to zSafe=20 at (-8, 0)');
    assert.ok(travelSafeIdx > retractIdx, 'expected safe travel at zSafe=20 to (8, 0)');
    assert.ok(rapidApproachIdx > travelSafeIdx, 'expected rapid approach down to stockZ + 0.1 (10.1)');
    assert.ok(plungeIdx > rapidApproachIdx, 'expected cutting plunge from 10.1 to 6');
    assert.equal(safeRetractRecords[plungeIdx].speed, 200, 'plunge move must use plungeRate (200)');
}

console.log('cam-spiral-mode-gate: all 7 tests passed');
