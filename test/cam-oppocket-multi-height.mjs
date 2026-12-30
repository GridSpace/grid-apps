// Run with: node --experimental-vm-modules test/cam-oppocket-multi-height.mjs
// Verifies OpPocket / surface-selected OpArea handling of pockets at multiple Z heights on rel-next:
// per-surface connected flood-fill, Z-bucketed unioning, per-polygon smooth/expand Z
// preservation, per-pocket Z stepping and clamping, elevation-tier execution order in
// prepare_one, clearing modes (offset via OpPocket, linear via OpArea), contour/surface
// mode XY unioning and inter-surface retracts, and degenerate vertical sliver filtering.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
await import('../src/add/array.js');
const { THREE } = await import('../src/add/three.js');
globalThis.THREE = THREE;
const { ClipperLib } = await import('../src/ext/clip2.esm.js');
globalThis.self.ClipperLib = ClipperLib;

const realBase = await import('../src/geo/base.js');
const realPaths = await import('../src/geo/paths.js');
const realPoint = await import('../src/geo/point.js');
const realPolygon = await import('../src/geo/polygon.js');
const realPolygons = await import('../src/geo/polygons.js');
const { tool: MeshTool } = await import('../src/mesh/tool.js');

const { newPoint } = realPoint;
const { newPolygon } = realPolygon;
const { polygons: POLY } = realPolygons;

const EPS = 1e-3;
const TOOL_DIAM = 3;
const TOOL_RADIUS = TOOL_DIAM / 2;

function assertClose(actual, expected, message, eps = EPS) {
    assert.ok(
        Math.abs(actual - expected) <= eps,
        `${message}: expected ${expected}, got ${actual}`
    );
}

function assertCloseArray(actual, expected, message, eps = EPS) {
    assert.equal(
        actual.length,
        expected.length,
        `${message}: length mismatch expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
    for (let i = 0; i < expected.length; i++) {
        assertClose(actual[i], expected[i], `${message}[${i}]`, eps);
    }
}

async function loadVmModule(relativePath, mocks) {
    const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: relativePath });
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import "${specifier}" in ${relativePath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

class StubCamOp {
    constructor(state, op) {
        this.state = state;
        this.op = op;
    }
    type() {
        return this.op.type ?? 'pocket';
    }
    weight() {
        return 1;
    }
}

class StubTool {
    constructor(_settings, id = 1) {
        this.id = id;
    }
    getID() { return this.id; }
    getNumber() { return 1; }
    getName() { return '3mm Endmill'; }
    getType() { return 'endmill'; }
    hasTaper() { return false; }
    fluteDiameter() { return TOOL_DIAM; }
    shaftDiameter() { return TOOL_DIAM; }
    getDiameter() { return TOOL_DIAM; }
    getStepSize(over) { return TOOL_DIAM * (over ?? 0.5); }
    generateProfile() { return { profile: [] }; }
}

function makeSlice(z) {
    const layers = [];
    const output = {
        setLayer(name, opts, clear) {
            layers.push({ name, opts, clear });
            return output;
        },
        addPolys() {
            return output;
        },
    };
    return {
        z,
        layers,
        camLines: undefined,
        tool_shadow: undefined,
        output() { return output; },
    };
}

let activePrint;
let surfaceFindOverride = null;

function defaultSurfaceFind(widget, faces, radians, filterZ) {
    if (!widget._meshTool) {
        const meshTool = new MeshTool();
        meshTool.index(widget.getGeoVertices({ unroll: true, translate: true }));
        widget._meshTool = meshTool;
    }
    // Pass a copy because MeshTool.findConnectedSurface mutates the seed list in place.
    return widget._meshTool.findConnectedSurface(faces.slice(), radians, filterZ);
}

const { OpArea } = await loadVmModule('../src/kiri/mode/cam/work/op-area.js', {
    '../core/op.js': { CamOp: StubCamOp },
    '../core/tool.js': { Tool: StubTool },
    '../../../core/slice.js': { newSlice: makeSlice },
    '../../../../geo/point.js': realPoint,
    '../../../../geo/polygon.js': realPolygon,
    '../../../../geo/polygons.js': realPolygons,
    '../../../../geo/base.js': realBase,
    '../../../../geo/paths.js': realPaths,
    './init-work.js': {
        CAM: {
            surface_find: (...args) =>
                surfaceFindOverride ? surfaceFindOverride(...args) : defaultSurfaceFind(...args),
        },
    },
});

const { OpPocket } = await loadVmModule('../src/kiri/mode/cam/work/op-pocket.js', {
    '../core/op.js': { CamOp: StubCamOp },
    './op-area.js': { OpArea },
});

const { prepare_one } = await loadVmModule('../src/kiri/mode/cam/work/prepare.js', {
    '../../../../geo/paths.js': realPaths,
    '../../../../geo/point.js': realPoint,
    '../../../../geo/polygons.js': realPolygons,
    '../../../../geo/polygon.js': realPolygon,
    '../../../core/render.js': { render: { path: () => [] } },
    '../../../core/print.js': { newPrint: () => activePrint },
    '../core/tool.js': { Tool: StubTool },
});

// --- Geometry construction helpers ---

function rectPoly(x0, y0, x1, y1, z = 0) {
    return newPolygon()
        .add(x0, y0, z)
        .add(x1, y0, z)
        .add(x1, y1, z)
        .add(x0, y1, z);
}

function addTri(verts, a, b, c) {
    const faceIndex = verts.length / 9;
    verts.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    return faceIndex;
}

function addHorizontalQuad(verts, x0, y0, x1, y1, z) {
    // CCW winding looking down +Z yields outward normal (0, 0, +1).
    const f0 = addTri(verts, [x0, y0, z], [x1, y0, z], [x1, y1, z]);
    const f1 = addTri(verts, [x0, y0, z], [x1, y1, z], [x0, y1, z]);
    return [f0, f1];
}

function addVerticalWall(verts, x0, y0, x1, y1, z0, z1) {
    const f0 = addTri(verts, [x0, y0, z0], [x1, y0, z0], [x1, y1, z1]);
    const f1 = addTri(verts, [x0, y0, z0], [x1, y1, z1], [x0, y1, z1]);
    return [f0, f1];
}

function addAnnulusQuad(verts, ox0, oy0, ox1, oy1, ix0, iy0, ix1, iy1, z) {
    return [
        ...addHorizontalQuad(verts, ox0, oy0, ox1, iy0, z),
        ...addHorizontalQuad(verts, ox0, iy1, ox1, oy1, z),
        ...addHorizontalQuad(verts, ox0, iy0, ix0, iy1, z),
        ...addHorizontalQuad(verts, ix1, iy0, ox1, iy1, z),
    ];
}

function polyBounds(polys) {
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    const visit = (poly) => {
        for (const pt of poly.points) {
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
            if (pt.z < minZ) minZ = pt.z;
            if (pt.z > maxZ) maxZ = pt.z;
        }
        if (poly.inner) {
            for (const inner of poly.inner) {
                visit(inner);
            }
        }
    };
    for (const poly of polys) {
        visit(poly);
    }
    return { minX, maxX, minY, maxY, minZ, maxZ };
}

function makeSettings(processOverrides = {}) {
    return {
        controller: { devel: false, edgeangle: 5, alignTop: false },
        device: { spindleMax: 24000 },
        stock: { x: 40, y: 40, z: 10, center: { x: 0, y: 0, z: 5 } },
        process: {
            camRoundCorners: false,
            camDepthFirst: false,
            camEaseAngle: 0,
            camEaseDown: false,
            camFastFeed: 3000,
            camFastFeedZ: 500,
            camZTop: 10,
            camStockX: 40,
            camStockY: 40,
            camStockZ: 10,
            camStockIndexed: false,
            camStockOffset: false,
            camForceZMax: false,
            camFullEngage: 1,
            camInnerFirst: false,
            camOriginCenter: true,
            camOriginOffX: 0,
            camOriginOffY: 0,
            camOriginOffZ: 0,
            camZClearance: 2,
            camArcEnabled: false,
            camArcResolution: 1,
            camArcTolerance: 0.01,
            ...processOverrides,
        },
    };
}

function makeState({ verts, shadowAt, zTop = 10, zBottom = 0, processOverrides = {} }) {
    const addedSlices = [];
    const widget = {
        id: 'w1',
        track: { top: zTop, pos: { x: 0, y: 0, z: 0 } },
        getGeoVertices: () => Float32Array.from(verts),
        getBoundingBox: () => ({ dim: { x: 40, y: 40, z: zTop - zBottom }, max: { x: 20, y: 20, z: zTop } }),
    };
    const state = {
        addSlices(slices) {
            addedSlices.push(...(Array.isArray(slices) ? slices : [slices]));
        },
        axisIndex: 0,
        color: 0,
        cutTabs: (_tabs, outs) => outs,
        settings: makeSettings(processOverrides),
        shadow: { base: [rectPoly(-10, -10, 40, 40, zBottom)], holes: [] },
        shadowAt,
        setToolDiam() {},
        tabs: [],
        widget,
        workarea: { top_stock: zTop, top_z: zTop, bottom_z: zBottom },
    };
    return { state, widget, addedSlices };
}

async function runPrepare(camOp, widget, processOverrides = {}, startPoint = newPoint(0, 0, 12)) {
    const records = [];
    const settings = makeSettings(processOverrides);
    activePrint = {
        output: [],
        addOutput(layer, point, emit, speed, tool) {
            const rec = {
                point: point ? { x: point.x, y: point.y, z: point.z } : null,
                emit,
                speed,
                tool,
            };
            layer.push(rec);
            records.push(rec);
        },
    };
    widget.camops = [camOp];
    await prepare_one(widget, settings, activePrint, startPoint, () => {});
    return records;
}

// Helper to summarize each sliced area stack sorted by floor Z descending.
function summarizeAreas(opArea) {
    return opArea.areas.map(area => {
        const zs = area.map(slice => slice.z);
        const floorZ = Math.min(...zs);
        const topBounds = polyBounds(area[0].camLines);
        const bottomBounds = polyBounds(area.at(-1).camLines);
        return { area, zs, floorZ, topBounds, bottomBounds };
    }).sort((a, b) => b.floorZ - a.floorZ);
}

// Build a two-cavity block shadowAt helper: cavity A and cavity B carved from outer block.
function makeMultiCavityShadow(outerBox, cavities, partTopZ = 10) {
    return async (z) => {
        if (z > partTopZ + 1e-6) {
            return [];
        }
        let region = [rectPoly(...outerBox, z)];
        for (const cav of cavities) {
            if (z > cav.floorZ + 1e-6) {
                const hole = [rectPoly(...cav.box, z)];
                const next = [];
                POLY.subtract(region, hole, next, undefined, z, 0.01);
                region = next;
            }
        }
        POLY.setZ(region, z);
        return region;
    };
}

// 1. Disjoint pockets at Z=7 and Z=3 with default smooth:1 and down:2
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const pocketBFaces = addHorizontalQuad(verts, 20, 0, 30, 10, 3);
    const { state } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow(
            [-5, -5, 35, 15],
            [
                { box: [0, 0, 10, 10], floorZ: 7 },
                { box: [20, 0, 30, 10], floorZ: 3 },
            ],
            10
        ),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        direction: 'conventional',
        step: 0.5,
        down: 2,
        smooth: 1,
        expand: 0,
        follow: 5,
        surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, 'expected two separate pocket stacks');
    assertCloseArray(summary[0].zs, [8.5, 7], 'shallow pocket slices at Z=7');
    assertCloseArray(summary[1].zs, [8.25, 6.5, 4.75, 3], 'deep pocket slices at Z=3');
    for (const s of summary) {
        for (let i = 1; i < s.zs.length; i++) {
            assert.ok(s.zs[i - 1] - s.zs[i] <= 2 + EPS, 'stepdown must not exceed down=2');
        }
    }
}

// 2. Shallow pocket shallower than down (Z=8.5 and Z=3 with down=4, zTop=10)
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 8.5);
    const pocketBFaces = addHorizontalQuad(verts, 20, 0, 30, 10, 3);
    const { state } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow(
            [-5, -5, 35, 15],
            [
                { box: [0, 0, 10, 10], floorZ: 8.5 },
                { box: [20, 0, 30, 10], floorZ: 3 },
            ],
            10
        ),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        step: 0.5,
        down: 4,
        smooth: 1,
        surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, 'shallow pocket shallower than down must not be dropped');
    assertCloseArray(summary[0].zs, [8.5], 'shallow pocket must emit single pass at exact Z=8.5');
    assertCloseArray(summary[1].zs, [6.5, 3], 'deep pocket slices with down=4');
}

// 3. Single-pass mode (down: 0) with pockets at Z=7 and Z=3
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const pocketBFaces = addHorizontalQuad(verts, 20, 0, 30, 10, 3);
    const { state } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow(
            [-5, -5, 35, 15],
            [
                { box: [0, 0, 10, 10], floorZ: 7 },
                { box: [20, 0, 30, 10], floorZ: 3 },
            ],
            10
        ),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        step: 0.5,
        down: 0,
        smooth: 1,
        surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, 'down=0 must emit both pockets separately');
    assertCloseArray(summary[0].zs, [7], 'down=0 upper pocket pass');
    assertCloseArray(summary[1].zs, [3], 'down=0 lower pocket pass');
}

// 4. Adjacent stepped pockets sharing edge x=10 (using real MeshTool.findConnectedSurface)
//    plus prepare_one ordering (Z=7 before Z=3) and safe retract between them.
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    addVerticalWall(verts, 10, 0, 10, 10, 3, 7);
    const pocketBFaces = addHorizontalQuad(verts, 10, 0, 20, 10, 3);
    const { state, widget } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow(
            [-5, -5, 25, 15],
            [
                { box: [0, 0, 10, 10], floorZ: 7 },
                { box: [10, 0, 20, 10], floorZ: 3 },
            ],
            10
        ),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        rate: 1000,
        plunge: 300,
        direction: 'conventional',
        step: 0.5,
        down: 2,
        smooth: 1,
        follow: 5,
        surfaces: { w1: [pocketBFaces[0], pocketAFaces[0]] }, // intentionally reversed seed order
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, 'adjacent stepped pockets must remain separate');
    assertCloseArray(summary[0].zs, [8.5, 7], 'upper step pocket slices');
    assertCloseArray(summary[1].zs, [8.25, 6.5, 4.75, 3], 'lower step pocket slices');
    // Verify step wall clearance for lower pocket slices below Z=7
    for (const slice of summary[1].area) {
        if (slice.z < 7 - EPS) {
            const b = polyBounds(slice.camLines);
            assert.ok(
                b.minX >= 10 + TOOL_RADIUS - 0.02,
                `lower pocket at z=${slice.z} violated step wall x=10: minX=${b.minX}`
            );
        }
    }

    // Start closer to Pocket B (x=20) to prove elevation tier wins over 2D distance.
    const records = await runPrepare(op, widget, {}, newPoint(20, 5, 12));
    const firstACut = records.findIndex(r => r.emit === 1 && r.point.x < 10 && Math.abs(r.point.z - 7) < EPS);
    const firstBCut = records.findIndex(r => r.emit === 1 && r.point.x > 10 && Math.abs(r.point.z - 3) < EPS);
    assert.ok(firstACut >= 0 && firstBCut >= 0, 'expected cuts on both pocket floors');
    assert.ok(firstACut < firstBCut, 'upper pocket (Z=7) must be machined before lower pocket (Z=3)');
    const safeBetween = records
        .slice(firstACut, firstBCut)
        .some(r => r.emit === 0 && Math.abs(r.point.z - 12) < EPS);
    assert.ok(safeBetween, 'expected retract to zSafe (12) between upper and lower stepped pockets');
}

// 5. Nested / counterbore pockets (outer annulus Z=7, inner pocket Z=3) with outline=false and outline=true
for (const outline of [false, true]) {
    const verts = [];
    const outerFaces = addAnnulusQuad(verts, 0, 0, 20, 20, 5, 5, 15, 15, 7);
    const innerFaces = addHorizontalQuad(verts, 5, 5, 15, 15, 3);
    const { state, widget } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow(
            [-5, -5, 25, 25],
            [
                { box: [0, 0, 20, 20], floorZ: 7 },
                { box: [5, 5, 15, 15], floorZ: 3 },
            ],
            10
        ),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        rate: 1000,
        plunge: 300,
        direction: 'conventional',
        step: 0.5,
        down: 2,
        smooth: 0,
        outline,
        follow: 5,
        surfaces: { w1: [innerFaces[0], outerFaces[0]] },
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, `counterbore (outline=${outline}) must keep outer and inner separate`);
    assertCloseArray(summary[0].zs, [8.5, 7], `outer shelf (outline=${outline}) must stop at Z=7`);
    assertCloseArray(summary[1].zs, [8.25, 6.5, 4.75, 3], `inner pocket (outline=${outline}) must reach Z=3`);

    const records = await runPrepare(op, widget);
    const firstOuter = records.findIndex(r => r.emit === 1 && Math.abs(r.point.z - 7) < EPS);
    const firstInner = records.findIndex(r => r.emit === 1 && Math.abs(r.point.z - 3) < EPS);
    assert.ok(firstOuter >= 0 && firstInner >= 0, `expected outer and inner cuts (outline=${outline})`);
    assert.ok(firstOuter < firstInner, `outer shelf Z=7 must run before inner pocket Z=3 (outline=${outline})`);
}

// 6. Overlapping expand > 0 keeps nearby Z=7 and Z=3 pockets separate
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const pocketBFaces = addHorizontalQuad(verts, 12, 0, 22, 10, 3); // 2mm gap overlaps even after tool-radius inset when expand=3
    const { state } = makeState({
        verts,
        shadowAt: async () => [],
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        step: 0.5,
        down: 0,
        smooth: 0,
        expand: 3,
        surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
    });
    await op.slice(() => {});
    const summary = summarizeAreas(op.op_pocket);
    assert.equal(summary.length, 2, 'expand creating XY overlap must not merge different-Z pockets');
    assertCloseArray(summary[0].zs, [7], 'expanded Z=7 pocket kept exact Z');
    assertCloseArray(summary[1].zs, [3], 'expanded Z=3 pocket kept exact Z');
    assert.ok(summary[0].topBounds.maxX > 11 && summary[1].topBounds.minX < 11, 'expected expanded footprints to overlap in XY');
}

// 7. Same-height coplanar faces merge and duplicate seed faces deduplicate
{
    const verts = [];
    const leftFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 5);
    const rightFaces = addHorizontalQuad(verts, 10, 0, 20, 10, 5);
    const { state } = makeState({
        verts,
        shadowAt: makeMultiCavityShadow([-5, -5, 25, 15], [{ box: [0, 0, 20, 10], floorZ: 5 }], 10),
        zTop: 10,
        zBottom: 0,
    });
    const op = new OpPocket(state, {
        tool: 1,
        step: 0.5,
        down: 0,
        smooth: 1,
        follow: 5,
        surfaces: { w1: [leftFaces[0], leftFaces[1], rightFaces[0], rightFaces[1]] },
    });
    await op.slice(() => {});
    assert.equal(op.op_pocket.areas.length, 1, 'coplanar faces and duplicate seeds must merge into one stack');
    assertCloseArray(op.op_pocket.areas[0].map(s => s.z), [5], 'merged coplanar pocket floor Z=5');
}

// 8. Z overrides (zTop / zBottom) and pocket floor at zTop
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const pocketBFaces = addHorizontalQuad(verts, 20, 0, 30, 10, 3);
    const shadow = makeMultiCavityShadow(
        [-5, -5, 35, 15],
        [
            { box: [0, 0, 10, 10], floorZ: 7 },
            { box: [20, 0, 30, 10], floorZ: 3 },
        ],
        10
    );

    // 8a. zTop=6 skips Z=7 pocket (continue, not break) and still cuts Z=3 pocket
    const opTopClamp = new OpPocket(makeState({ verts, shadowAt: shadow, zTop: 6, zBottom: 0 }).state, {
        tool: 1,
        step: 0.5,
        down: 2,
        smooth: 0,
        surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
    });
    await opTopClamp.slice(() => {});
    assert.equal(opTopClamp.op_pocket.areas.length, 1, 'pocket above zTop must be skipped without aborting lower pocket');
    assertCloseArray(opTopClamp.op_pocket.areas[0].map(s => s.z), [4.5, 3], 'lower pocket slices from zTop=6 down to Z=3');

    // 8b. zBottom=5 clamps Z=3 pocket to Z=5 while leaving Z=7 pocket at Z=7 (down=2 and down=0)
    for (const down of [2, 0]) {
        const opBotClamp = new OpPocket(makeState({ verts, shadowAt: shadow, zTop: 10, zBottom: 5 }).state, {
            tool: 1,
            step: 0.5,
            down,
            smooth: 0,
            surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
        });
        await opBotClamp.slice(() => {});
        const summary = summarizeAreas(opBotClamp.op_pocket);
        assert.equal(summary.length, 2, `zBottom=5 down=${down} must emit both pockets`);
        assertClose(summary[0].floorZ, 7, `zBottom=5 down=${down} upper pocket floor`);
        assertClose(summary[1].floorZ, 5, `zBottom=5 down=${down} lower pocket clamped floor`);
    }

    // 8c. Pocket floor at z=zTop=10 emits single facing pass alongside deeper pocket at z=4
    const topVerts = [];
    const faceAtTop = addHorizontalQuad(topVerts, 0, 0, 10, 10, 10);
    const faceDeep = addHorizontalQuad(topVerts, 20, 0, 30, 10, 4);
    const opAtTop = new OpPocket(
        makeState({
            verts: topVerts,
            shadowAt: makeMultiCavityShadow([-5, -5, 35, 15], [{ box: [20, 0, 30, 10], floorZ: 4 }], 10),
            zTop: 10,
            zBottom: 0,
        }).state,
        {
            tool: 1,
            step: 0.5,
            down: 2,
            smooth: 0,
            surfaces: { w1: [faceAtTop[0], faceDeep[0]] },
        }
    );
    await opAtTop.slice(() => {});
    const topSummary = summarizeAreas(opAtTop.op_pocket);
    assert.equal(topSummary.length, 2, 'facing pass at zTop and deep pocket must both emit');
    assertCloseArray(topSummary[0].zs, [10], 'pocket floor at zTop emits single facing pass at 10');
    assertCloseArray(topSummary[1].zs, [8, 6, 4], 'deep pocket steps cleanly from 10 to 4');
}

// 9. Clearing modes (offset via OpPocket, linear via OpArea) and contour:true (mode === 'surface')
{
    const verts = [];
    const pocketAFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const pocketBFaces = addHorizontalQuad(verts, 20, 0, 30, 10, 3);
    const shadow = makeMultiCavityShadow(
        [-5, -5, 35, 15],
        [
            { box: [0, 0, 10, 10], floorZ: 7 },
            { box: [20, 0, 30, 10], floorZ: 3 },
        ],
        10
    );

    // 9a. offset via OpPocket
    {
        const { state, widget } = makeState({ verts, shadowAt: shadow, zTop: 10, zBottom: 0 });
        const op = new OpPocket(state, {
            tool: 1,
            rate: 1000,
            plunge: 300,
            direction: 'conventional',
            step: 0.5,
            down: 2,
            smooth: 1,
            surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
        });
        await op.slice(() => {});
        const summary = summarizeAreas(op.op_pocket);
        assert.equal(summary.length, 2, 'OpPocket offset must produce two pocket stacks');
        assertCloseArray(summary[0].zs, [8.5, 7], 'OpPocket offset upper slices');
        assertCloseArray(summary[1].zs, [8.25, 6.5, 4.75, 3], 'OpPocket offset lower slices');

        const records = await runPrepare(op, widget);
        const firstA = records.findIndex(r => r.emit === 1 && r.point.x < 12 && Math.abs(r.point.z - 7) < EPS);
        const firstB = records.findIndex(r => r.emit === 1 && r.point.x > 18 && Math.abs(r.point.z - 3) < EPS);
        assert.ok(firstA >= 0 && firstB >= 0, 'OpPocket offset expected cuts in both pockets');
        assert.ok(firstA < firstB, 'OpPocket offset must cut Z=7 pocket before Z=3 pocket');
        const retracted = records.slice(firstA, firstB).some(r => r.emit === 0 && Math.abs(r.point.z - 12) < EPS);
        assert.ok(retracted, 'OpPocket offset must retract to zSafe (12) between pockets');
    }

    // 9b. linear via OpArea (rel-next OpPocket does not forward clearing)
    {
        const { state, widget } = makeState({ verts, shadowAt: shadow, zTop: 10, zBottom: 0 });
        const op = new OpArea(state, {
            mode: 'clear',
            clearing: 'linear',
            areas: {},
            tool: 1,
            rate: 1000,
            plunge: 300,
            direction: 'conventional',
            over: 0.5,
            down: 2,
            smooth: 1,
            surfaces: { w1: [pocketAFaces[0], pocketBFaces[0]] },
        });
        await op.slice(() => {});
        const summary = summarizeAreas(op);
        assert.equal(summary.length, 2, 'OpArea linear clear must produce two pocket stacks');
        assertCloseArray(summary[0].zs, [8.5, 7], 'OpArea linear upper slices');
        assertCloseArray(summary[1].zs, [8.25, 6.5, 4.75, 3], 'OpArea linear lower slices');

        const records = await runPrepare(op, widget);
        const firstA = records.findIndex(r => r.emit === 1 && r.point.x < 12 && Math.abs(r.point.z - 7) < EPS);
        const firstB = records.findIndex(r => r.emit === 1 && r.point.x > 18 && Math.abs(r.point.z - 3) < EPS);
        assert.ok(firstA >= 0 && firstB >= 0, 'OpArea linear expected cuts in both pockets');
        assert.ok(firstA < firstB, 'OpArea linear must cut Z=7 pocket before Z=3 pocket');
        const retracted = records.slice(firstA, firstB).some(r => r.emit === 0 && Math.abs(r.point.z - 12) < EPS);
        assert.ok(retracted, 'OpArea linear must retract to zSafe (12) between pockets');
    }

    // 9c. mode === 'surface' (contour: true) unions adjacent faces in XY and retracts between separate surfaces
    let capturedRasterPaths = 0;
    const savedGetRaster = globalThis.self.get_raster_gpu;
    globalThis.self.get_raster_gpu = async () => ({
        async loadTool() {},
        async loadTerrain() {},
        async generateToolpaths({ paths }) {
            capturedRasterPaths += paths.length;
            return { paths: paths.map(arr => [arr[0], arr[1], 5, arr[2] ?? arr[0], arr[3] ?? arr[1], 5]) };
        },
        terminate() {},
    });
    try {
        const surfVerts = [];
        const sA = addHorizontalQuad(surfVerts, 0, 0, 10, 10, 7);
        const sB = addHorizontalQuad(surfVerts, 10, 0, 20, 10, 3);
        const { state } = makeState({ verts: surfVerts, shadowAt: async () => [], zTop: 10, zBottom: 0 });
        const surfOp = new OpPocket(state, {
            tool: 1,
            contour: true,
            step: 0.5,
            smooth: 0,
            follow: 5,
            surfaces: { w1: [sA[0], sB[0]] },
        });
        await surfOp.slice(() => {});
        assert.equal(surfOp.op_pocket.surfaces.length, 1, 'contour mode must union adjacent faces in XY into one surface');
        assert.ok(capturedRasterPaths > 0, 'contour mode must send unioned paths to rasterizer');
    } finally {
        globalThis.self.get_raster_gpu = savedGetRaster;
    }

    // Direct OpArea.prepare() check for setNextIsMove(true) between disjoint surfaces
    const surfEvents = [];
    const directSurfOp = new OpArea(makeState({ verts, shadowAt: async () => [] }).state, {
        mode: 'surface',
        step: 0.5,
    });
    directSurfOp.surfaces = [
        [newPolygon().setOpen().add(0, 0, 7).add(5, 0, 7), newPolygon().setOpen().add(0, 2, 7).add(5, 2, 7)],
        [newPolygon().setOpen().add(20, 0, 3).add(25, 0, 3), newPolygon().setOpen().add(20, 2, 3).add(25, 2, 3)],
    ];
    directSurfOp.prepare({
        newLayer() {},
        pocket() {},
        polyEmit() { surfEvents.push('emit'); return newPoint(0, 0, 0); },
        printPoint: newPoint(0, 0, 12),
        tip2tipEmit() {},
        setContouring() {},
        setNextIsMove(safe) { surfEvents.push(`move:${Boolean(safe)}`); },
    }, () => {});
    assert.deepEqual(
        surfEvents,
        ['move:false', 'emit', 'move:false', 'emit', 'move:true', 'emit', 'move:false', 'emit'],
        'OpArea.prepare must pass setNextIsMove(true) only on first poly of each subsequent surface'
    );
}

// 10. Degenerate vertical sliver triangle touching Z=0 is filtered before computing groupMinZ
{
    const verts = [];
    const floorFaces = addHorizontalQuad(verts, 0, 0, 10, 10, 7);
    const sliverFace = addTri(verts, [0, 0, 7], [10, 0, 7], [5, 0, 0]); // zero XY area
    surfaceFindOverride = () => [...floorFaces, sliverFace];
    try {
        const { state } = makeState({
            verts,
            shadowAt: makeMultiCavityShadow([-5, -5, 15, 15], [{ box: [0, 0, 10, 10], floorZ: 7 }], 10),
            zTop: 10,
            zBottom: 0,
        });
        const op = new OpPocket(state, {
            tool: 1,
            step: 0.5,
            down: 0,
            smooth: 1,
            surfaces: { w1: [floorFaces[0]] },
        });
        await op.slice(() => {});
        assert.equal(op.op_pocket.areas.length, 1, 'expected one pocket stack after sliver filtering');
        assertCloseArray(op.op_pocket.areas[0].map(s => s.z), [7], 'vertical sliver must not pull pocket Z to 0');
    } finally {
        surfaceFindOverride = null;
    }
}

console.log('cam-oppocket-multi-height: PASS');
