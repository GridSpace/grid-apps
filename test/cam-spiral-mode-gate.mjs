// Run with: node --experimental-vm-modules test/cam-spiral-mode-gate.mjs
// Verifies OpArea.prepare() only takes the spiral clearing emission path when
// op.mode === 'clear' && op.clearing === 'spiral', preventing trace/area ops
// in trace mode that inherit a hidden clearing='spiral' process default from
// retracting to safeZWidget after every Z layer.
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

/**
 * Minimal 3D point stub supporting the subset of geo/point.js used by OpArea.
 */
class MockPoint {
    constructor(x = 0, y = 0, z = 0) {
        this.x = x;
        this.y = y;
        this.z = z;
    }
    clone() {
        return new MockPoint(this.x, this.y, this.z);
    }
    setZ(nextZ) {
        this.z = nextZ;
        return this;
    }
    distTo2D(other) {
        return Math.hypot(this.x - other.x, this.y - other.y);
    }
}

const newPoint = (x = 0, y = 0, z = 0) => new MockPoint(x, y, z);

/**
 * Minimal polygon stub supporting closed loops, bounds, and cloning for OpArea.
 */
class MockPolygon {
    constructor(points = [], open = false) {
        this.points = points;
        this.open = open;
    }
    get length() {
        return this.points.length;
    }
    fromArray(rawArray) {
        // Format matches workspace serialized polygons: [flag, x0, y0, z0, ...].
        const flag = rawArray[0];
        this.open = flag === 1;
        this.points = [];
        for (let i = 1; i + 2 < rawArray.length; i += 3) {
            this.points.push(new MockPoint(rawArray[i], rawArray[i + 1], rawArray[i + 2]));
        }
        return this;
    }
    clone() {
        return new MockPolygon(this.points.map(pt => pt.clone()), this.open);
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
    fluteDiameter() {
        return 3.175;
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
            const offsetCopy = poly.clone();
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

function createSquarePoly(minX, minY, size, z) {
    return new MockPolygon([
        new MockPoint(minX, minY, z),
        new MockPoint(minX + size, minY, z),
        new MockPoint(minX + size, minY + size, z),
        new MockPoint(minX, minY + size, z),
    ], false);
}

function createMockState(topStock = 6.35, topZ = 6.35, clearance = 10) {
    return {
        settings: {
            controller: { devel: false, edgeangle: 15 },
            process: {
                camDepthFirst: true,
                camRoundCorners: false,
                camZClearance: clearance,
                easeDown: false,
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

    const ops = {
        printPoint: initialPoint.clone(),
        newLayer() {},
        setContouring() {},
        setNextIsMove() {},
        setTolerance() {},
        setTravelBoundary() {},
        tip2tipEmit() {},
        getLastPoint() {
            return lastPoint.clone();
        },
        camOut(point, emit) {
            camOutCalls.push({ point: point.clone(), emit });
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
            lastPoint = poly.points[0].clone();
            return lastPoint.clone();
        },
    };

    return { ops, pocketCalls, camOutCalls, polyEmitCalls };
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

// Test 3: OpArea in clear mode with clearing='spiral' must keep explicit safeZWidget retracts.
{
    const state = createMockState(6.35, 6.35, 10);
    const expectedSafeZ = 6.35 + 10;
    const spiralClearOp = new opAreaModule.OpArea(state, {
        mode: 'clear',
        clearing: 'spiral',
        down: 2,
    });
    // Feature branch initializes surfaces/fillets inside slice(), so seed them for direct prepare() calls.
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
    assert.equal(
        recorder.camOutCalls.length,
        2,
        'clear mode spiral must retract between Z slices and between disconnected spirals on the same slice'
    );
    for (const retractCall of recorder.camOutCalls) {
        assert.equal(retractCall.emit, 0, 'spiral retract must be a rapid move (emit=0)');
        assert.ok(
            Math.abs(retractCall.point.z - expectedSafeZ) < 1e-6,
            `expected retract Z=${expectedSafeZ}, got ${retractCall.point.z}`
        );
    }
}

console.log('cam-spiral-mode-gate: all 3 assertions passed');
