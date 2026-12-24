// Regression test suite for GridSpace/grid-apps PR #548 ("[WIP] Add threading op").
// Run with:
//   node --test --experimental-vm-modules test/cam-thread-regressions.mjs
//
// Each test asserts the CORRECT (fixed) behavior for one finding (or sub-issue)
// documented in the PR #548 code review. On the unfixed PR #548 head
// (4a142dc8e1ab71bca85daa88ecb15920e9dee50f), every test is expected to fail
// cleanly with an AssertionError pointing directly at the defect.
//
// All paths are resolved relative to this file via import.meta.url so the suite
// is completely portable across machines and checkouts.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

globalThis.self = globalThis;
// Load Kiri:Moto's prototype extensions and THREE global before importing geo/cam modules.
await import('../src/add/array.js');
const { THREE } = await import('../src/add/three.js');
const { newPoint } = await import('../src/geo/point.js');
const { newPolygon } = await import('../src/geo/polygon.js');
const { polygons: POLY } = await import('../src/geo/polygons.js');
const { tip2tipEmit, poly2polyEmit } = await import('../src/geo/paths.js');
const { Tool } = await import('../src/kiri/mode/cam/core/tool.js');
const threads = await import('../src/kiri/mode/cam/core/threads.js');
const animThread = await import('../src/kiri/mode/cam/work/anim-thread.js');
const { conf } = await import('../src/kiri/app/conf/defaults.js');
const manifoldFactory = (await import('manifold-3d')).default;

// Initialize a shared real manifold-3d WASM instance for CSG regression checks.
const ManifoldInstance = await manifoldFactory({
    locateFile: () => path.resolve(repoRoot, 'src/wasm/manifold.wasm')
});
ManifoldInstance.setup();

/**
 * Load an ESM source file inside a Node VM with synthetic dependency stubs.
 * Optionally accepts an isolated VM context (e.g., to simulate missing SharedArrayBuffer).
 */
async function loadVmModule(relativePath, mocks, { context = undefined } = {}) {
    const absPath = path.resolve(repoRoot, relativePath);
    const source = await readFile(absPath, 'utf8');
    const mod = new vm.SourceTextModule(source, {
        identifier: absPath,
        context
    });
    await mod.link(specifier => {
        const exportsObj = mocks[specifier];
        assert.ok(exportsObj, `unexpected import "${specifier}" in ${relativePath}`);
        return new vm.SyntheticModule(
            Object.keys(exportsObj),
            function () {
                for (const [key, value] of Object.entries(exportsObj)) {
                    this.setExport(key, value);
                }
            },
            { context }
        );
    });
    await mod.evaluate();
    return mod.namespace;
}

// ---------------------------------------------------------------------------
// Minimal shared stubs for loading real op-thread.js, prepare.js, export.js
// ---------------------------------------------------------------------------

class MockCamOp {
    constructor(state, op) {
        this.state = state;
        this.op = op;
    }
    type() {
        return this.op.type;
    }
    weight() {
        return 1;
    }
}

/**
 * Track the last layer name passed to slice.output().setLayer(...) for Finding 14b.
 */
function createTrackingNewSlice() {
    const layerNames = [];
    const newSlice = (z) => ({
        z,
        camLines: [],
        camTrace: null,
        output() {
            return {
                setLayer(name) {
                    layerNames.push(name);
                    return this;
                },
                addPolys() {
                    return this;
                }
            };
        }
    });
    return { newSlice, layerNames };
}

class MockOutput {
    constructor(point, emit, speed, tool, options = {}) {
        const { type, center, arcPoints, clockwise, distance, helical, thread } = options;
        this.point = point;
        this.emit = Number(emit);
        this.speed = speed;
        this.tool = tool;
        this.type = type;
        this.center = center;
        this.arcPoints = arcPoints;
        this.clockwise = clockwise;
        this.distance = distance;
        this.helical = helical;
        this.thread = thread;
    }
}

function createMockPrint(settings, widgets) {
    return {
        settings,
        widgets,
        output: [],
        tools: {},
        async ready() {},
        // Replace {tool} / {speed} placeholders so exported M6/M3 lines carry actual numbers.
        constReplace(line, consts) {
            return String(line).replace(/\{(\w+)\}/g, (_, key) =>
                consts && consts[key] !== undefined ? String(consts[key]) : `{${key}}`
            );
        },
        addOutput(array, point, emit, speed, tool, opts = {}) {
            const record = new MockOutput(point, emit, speed, tool, opts);
            if (tool !== undefined) {
                this.tools[tool] = true;
            }
            array.push(record);
            return record;
        }
    };
}

let activeCylinderRegistry = new Map();
const sliceTracker = createTrackingNewSlice();

const opThreadMod = await loadVmModule('src/kiri/mode/cam/work/op-thread.js', {
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon },
    '../../../core/slice.js': { newSlice: sliceTracker.newSlice },
    '../core/op.js': { CamOp: MockCamOp },
    '../core/tool.js': { Tool },
    '../core/threads.js': threads,
    './slice.js': {
        cylinder_poly_find(widget, faceId) {
            const entry = activeCylinderRegistry.get(`${widget.id}:${faceId}`);
            if (!entry) {
                throw `missing cylinder ${widget.id}:${faceId}`;
            }
            return entry;
        }
    }
});
const { OpThread, computeAxialZones } = opThreadMod;

const exportMod = await loadVmModule('src/kiri/mode/cam/work/export.js', {
    '../../../../geo/base.js': {
        base: {
            config: { gcode_decimals: 3 },
            util: { round: (value, digits) => Number(value.toFixed(digits)) }
        }
    },
    '../../../../moto/license.js': { version: 'regression-test' }
});
const { cam_export } = exportMod;

const prepareMod = await loadVmModule('src/kiri/mode/cam/work/prepare.js', {
    '../../../../geo/paths.js': { tip2tipEmit, poly2polyEmit },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygons.js': { polygons: POLY },
    '../../../core/render.js': { render: { path: async () => [] } },
    '../../../core/print.js': { newPrint: createMockPrint },
    '../core/tool.js': { Tool },
    '../../../../geo/polygon.js': { newPolygon }
});
const { prepare_one } = prepareMod;

// Standard test tool catalog covering endmill, single-point, multi-form, large OD, short-flute, and 55-deg cutters.
const TEST_TOOLS = [
    {
        id: 1000, number: 1, type: 'endmill', name: 'end 6mm',
        metric: true, shaft_diam: 6, shaft_len: 15, flute_diam: 6, flute_len: 15, taper_tip: 0
    },
    {
        id: 1007, number: 8, type: 'threadmill', name: 'thread M6 4mm',
        metric: true, shaft_diam: 6, shaft_len: 20, flute_diam: 4, flute_len: 16,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1009, number: 10, type: 'threadmill', name: 'thread M6 6mm',
        metric: true, shaft_diam: 6, shaft_len: 20, flute_diam: 6, flute_len: 16,
        taper_tip: 0, neck_diam: 3.6, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1010, number: 11, type: 'threadmill', name: 'multi 3T M6x1.0',
        metric: true, shaft_diam: 6, shaft_len: 20, flute_diam: 4, flute_len: 16,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 60, thread_teeth: 3, thread_pitch: 1.0
    },
    {
        id: 1011, number: 12, type: 'threadmill', name: 'bspt 55deg',
        metric: true, shaft_diam: 6, shaft_len: 20, flute_diam: 4, flute_len: 16,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 55, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1012, number: 13, type: 'threadmill', name: 'thread 8mm',
        metric: true, shaft_diam: 8, shaft_len: 20, flute_diam: 8, flute_len: 16,
        taper_tip: 0, neck_diam: 4.8, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1013, number: 14, type: 'threadmill', name: 'short flute 4mm shank 6mm',
        metric: true, shaft_diam: 6, shaft_len: 20, flute_diam: 4, flute_len: 4,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
];

function createSettings(processOverrides = {}, deviceOverrides = {}, controllerOverrides = {}) {
    return {
        mode: 'CAM',
        filter: { CAM: 'regression-test' },
        controller: { units: 'mm', alignTop: false, ...controllerOverrides },
        stock: { x: 40, y: 40, z: 14, center: { x: 0, y: 0, z: 7 } },
        origin: { x: 0, y: 0, z: 0 },
        tools: structuredClone(TEST_TOOLS),
        device: {
            spindleMax: 12000, bedWidth: 200, bedDepth: 200, gcodeSpace: true,
            gcodePre: ['G21', 'G90'], gcodePost: ['M5', 'M30'],
            gcodeChange: ['M6 T{tool}'], gcodeSpindle: ['M3 S{speed}'],
            ...deviceOverrides
        },
        process: {
            camStockX: 40, camStockY: 40, camStockZ: 14,
            camStockIndexed: false, camStockOffset: false,
            camOriginCenter: true, camOriginTop: false,
            camOriginOffX: 0, camOriginOffY: 0, camOriginOffZ: 0,
            camZClearance: 2, camZTop: 0, camZBottom: 0,
            camFastFeed: 3000, camFastFeedZ: 500,
            camArcEnabled: true, camArcResolution: 5, camArcTolerance: 0.05,
            camDepthFirst: false, camEaseAngle: 10, camEaseDown: false,
            camForceZMax: false, camFullEngage: 0.8, camInnerFirst: false,
            camToolInit: true, camFirstZMax: true,
            outputInvertX: false, outputInvertY: false,
            ...processOverrides
        }
    };
}

function createWidget({ id = 'w1', dimZ = 14, maxZ = 14, pos = { x: 0, y: 0, z: 7 }, top = undefined, camops = [] } = {}) {
    return {
        id,
        track: { pos, top: top ?? dimZ, ignore: false, box: { d: dimZ } },
        meta: { disabled: false },
        isSynth: () => false,
        getBoundingBox: () => ({
            dim: { x: 30, y: 30, z: dimZ },
            min: { x: -15, y: -15, z: maxZ - dimZ },
            max: { x: 15, y: 15, z: maxZ }
        }),
        camops
    };
}

function createThreadOpRecord(overrides = {}) {
    return {
        type: 'thread',
        tool: 1007,
        standard: 'metric',
        metricPreset: 'M6x1.0',
        uncPreset: '1/4-20',
        unfPreset: '1/4-28',
        pitch: 1.0,
        radialDepth: 0,
        refDiam: 'minor',
        pitchOffset: 0,
        hand: 'right',
        direction: 'climb',
        passes: 2,
        stepMode: 'constant-area',
        springPasses: 0,
        fromTop: false,
        topOffset: 0,
        threadDepth: 0,
        bottomClear: 0.5,
        thru: 0,
        spindle: 2000,
        feed: 600,
        rate: 200,
        feedComp: true,
        allowAnyTool: false,
        ...overrides
    };
}

/**
 * Parse G-code motion lines into modal move records with start/end coordinates
 * and arc radius error |R_start - R_end|.
 */
function parseGcodeMoves(lines) {
    let curX = 0;
    let curY = 0;
    let curZ = 0;
    let curFeed = null;
    const moves = [];
    for (const line of lines) {
        const cmdMatch = line.match(/^(G[0123])\b/);
        if (!cmdMatch) {
            continue;
        }
        const cmd = cmdMatch[1];
        const xMatch = line.match(/\bX(-?[\d.]+)/);
        const yMatch = line.match(/\bY(-?[\d.]+)/);
        const zMatch = line.match(/\bZ(-?[\d.]+)/);
        const fMatch = line.match(/\bF(-?[\d.]+)/);
        const iMatch = line.match(/\bI(-?[\d.]+)/);
        const jMatch = line.match(/\bJ(-?[\d.]+)/);
        const nextX = xMatch ? parseFloat(xMatch[1]) : curX;
        const nextY = yMatch ? parseFloat(yMatch[1]) : curY;
        const nextZ = zMatch ? parseFloat(zMatch[1]) : curZ;
        if (fMatch) {
            curFeed = parseFloat(fMatch[1]);
        }
        let arcRadiusError = 0;
        if ((cmd === 'G2' || cmd === 'G3') && iMatch && jMatch) {
            const relI = parseFloat(iMatch[1]);
            const relJ = parseFloat(jMatch[1]);
            const rStart = Math.hypot(relI, relJ);
            const rEnd = Math.hypot(nextX - (curX + relI), nextY - (curY + relJ));
            arcRadiusError = Math.abs(rStart - rEnd);
        }
        moves.push({
            cmd,
            line,
            from: { x: curX, y: curY, z: curZ },
            to: { x: nextX, y: nextY, z: nextZ },
            hasXY: Boolean(xMatch || yMatch),
            hasZ: Boolean(zMatch),
            feed: curFeed,
            arcRadiusError
        });
        curX = nextX;
        curY = nextY;
        curZ = nextZ;
    }
    return moves;
}

/**
 * Compute minimum 2D distance from origin (0, 0) to line segment [a, b].
 */
function segmentMinDistToOrigin2D(a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-12) {
        return Math.hypot(a.x, a.y);
    }
    const t = Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / lenSq));
    return Math.hypot(a.x + dx * t, a.y + dy * t);
}

/**
 * Execute the real OpThread.slice() -> prepare_one() -> cam_export() pipeline.
 */
async function runRealPipeline({ settings, widget, op, cylinders, stateOverrides = {} }) {
    activeCylinderRegistry = new Map();
    if (!op.cylinders) {
        op.cylinders = { [widget.id]: cylinders.map(c => c.face) };
    }
    for (const cyl of cylinders) {
        activeCylinderRegistry.set(`${widget.id}:${cyl.face}`, {
            faces: [cyl.face],
            zmin: cyl.zmin,
            zmax: cyl.zmax,
            diam: cyl.diam,
            center: newPoint(cyl.cx, cyl.cy, (cyl.zmin + cyl.zmax) / 2),
            interior: cyl.interior
        });
    }
    const alerts = [];
    sliceTracker.layerNames.length = 0;
    const state = {
        settings,
        widget,
        color: 0xff0000,
        alert: msg => alerts.push(msg),
        addSlices: () => {},
        updateToolDiams: () => {},
        zTop: widget.getBoundingBox().max.z,
        zBottom: 0,
        isIndexed: false,
        axisIndex: 0,
        layername: 'thread',
        ...stateOverrides
    };
    const threadOp = new OpThread(state, op);
    await threadOp.slice(() => {});
    widget.camops = [...(widget.camops || []), threadOp];
    const print = createMockPrint(settings, [widget]);
    await prepare_one(widget, settings, print, undefined, () => {});
    const chunks = [];
    cam_export(print, chunk => {
        if (typeof chunk === 'string') {
            chunks.push(chunk);
        }
    });
    const gcode = chunks.join('\n');
    const lines = gcode.split(/\r?\n/).filter(Boolean);
    const moves = parseGcodeMoves(lines);
    return {
        alerts,
        threadOp,
        print,
        gcode,
        lines,
        moves,
        layerNames: [...sliceTracker.layerNames]
    };
}

/**
 * Helper to construct a synthetic heightmap grid centered at (0, 0) in [0, stock.z].
 */
function makeHeightmapGrid(stepsX, stepsY, stock, heightFn) {
    const rez = stock.x / stepsX;
    const grid = new Float32Array(stepsX * stepsY * 3);
    const ind = [];
    const halfX = stock.x / 2;
    const halfY = stock.y / 2;
    for (let x = 0, write = 0; x < stepsX; x++) {
        for (let y = 0; y < stepsY; y++) {
            const px = grid[write++] = x * rez - halfX + rez / 2;
            const py = grid[write++] = y * rez - halfY + rez / 2;
            grid[write++] = heightFn(px, py);
            if (x > 0 && y > 0) {
                const v0 = stepsY * (x - 1) + y - 1;
                const v1 = stepsY * x + y - 1;
                const v2 = stepsY * x + y;
                const v3 = stepsY * (x - 1) + y;
                ind.push(v0, v1, v2, v0, v2, v3);
            }
        }
    }
    return { grid, gridInd: new Uint32Array(ind), gridX: stepsX, gridY: stepsY, rez };
}

/**
 * Recursively collect file paths matching a predicate under rootDir.
 */
function walkFiles(rootDir, predicate, out = []) {
    if (!existsSync(rootDir)) {
        return out;
    }
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        const fullPath = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            walkFiles(fullPath, predicate, out);
        } else if (predicate(fullPath)) {
            out.push(fullPath);
        }
    }
    return out;
}

// ===========================================================================
// CRITICAL — Findings #1–#4
// ===========================================================================

describe('Critical — CNC Crash, Wrong Cut, & Safety', () => {
    test('1a: external boss bottom-up multi-pass must retract to zSafe before rapid XY', async () => {
        // Bug: op-thread.js calls setNextIsMove(false) (which sets nextIsMove = true, forcing emit = 0)
        // and never retracts to zSafe between external passes, so prepare.js emits a horizontal G0
        // across the boss at z = 12.0 (below boss top z = 14.0).
        const settings = createSettings();
        const widget = createWidget();
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({
                tool: 1012,
                metricPreset: 'M5x0.8',
                refDiam: 'major',
                direction: 'conventional', // external + RH + conventional => bottomUp = true
                topOffset: -2,
                passes: 2,
                feed: 400,
                rate: 150
            }),
            cylinders: [{ face: 22, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: false }]
        });

        const zSafe = 16.0;
        const unsafeRapids = res.moves.filter(move =>
            move.cmd === 'G0' &&
            move.hasXY &&
            (move.from.z < zSafe - 1e-3 || move.to.z < zSafe - 1e-3) &&
            !(move.from.x === 0 && move.from.y === 0 && move.from.z === 0)
        );
        // Ignore the initial move above stock at zSafe; only flag moves actually cutting below boss top.
        const belowBossRapids = unsafeRapids.filter(move => move.from.z < 14.0 || move.to.z < 14.0);
        assert.equal(
            belowBossRapids.length,
            0,
            `expected no G0 XY rapid below boss top (14.0 mm), found: ${belowBossRapids.map(m => `${m.line} (from z=${m.from.z})`).join('; ')}`
        );
    });

    test('1b: short external boss top-down multi-pass must not rapid diagonally through the boss', async () => {
        // Bug: when deltaXY <= 2*toolDiam and absDeltaZ <= toolDiam/2, prepare.js skips upAndOver
        // and emits G0 X7.0 Y0.0 Z12.250 straight through the Ø6 mm boss.
        const settings = createSettings();
        const widget = createWidget();
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({
                tool: 1009,
                metricPreset: 'M6x1.0',
                refDiam: 'major',
                direction: 'climb', // external + RH + climb => bottomUp = false
                passes: 2,
                feed: 400,
                rate: 150
            }),
            cylinders: [{ face: 21, cx: 0, cy: 0, diam: 6.0, zmin: 10, zmax: 12.25, interior: false }]
        });

        const bossClearanceRadius = 3.0 + 3.0; // wallRadius (3) + toolRadius (3)
        const bossTopZ = 12.25;
        const collisions = res.moves.filter(move =>
            move.cmd === 'G0' &&
            move.hasXY &&
            Math.min(move.from.z, move.to.z) < bossTopZ &&
            segmentMinDistToOrigin2D(move.from, move.to) < bossClearanceRadius - 0.1
        );
        // Filter out the initial setup move from (0,0,16) before plunging.
        const interPassCollisions = collisions.filter(move => move.from.z < 14.0);
        assert.equal(
            interPassCollisions.length,
            0,
            `expected no G0 rapid through boss clearance cylinder, found: ${interPassCollisions.map(m => `${m.line} (from ${m.from.x},${m.from.y},${m.from.z})`).join('; ')}`
        );
    });

    test('1c: multi-zone internal transitions must use controlled G1 feed, not forced G0 rapid', async () => {
        // Bug: op-thread.js calls setNextIsMove(false), which sets nextIsMove = true in prepare.js
        // and turns pIndex > 0 emit=1 plunges into G0 rapids inside the hole.
        const settings = createSettings({ camStockZ: 16 });
        const widget = createWidget({ dimZ: 16, maxZ: 16, pos: { x: 0, y: 0, z: 8 } });
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({
                tool: 1010, // 3-tooth M6x1.0 multi-form
                metricPreset: 'M6x1.0',
                passes: 1
            }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 5, zmax: 16, interior: true }]
        });

        const internalRapids = res.moves.filter(move =>
            move.cmd === 'G0' &&
            !move.hasXY &&
            move.hasZ &&
            move.to.z < 16.0 - 1e-3
        );
        assert.equal(
            internalRapids.length,
            0,
            `expected G1 plunge feeds between multi-form zones inside hole, found G0 rapids: ${internalRapids.map(m => m.line).join(', ')}`
        );
    });

    test('2a: multi-form top-down axial zones must cover full depth without cutting air above zCeiling', () => {
        // Bug: computeAxialZones breaks when (z - bandLength <= zFloor) assuming teeth extend downward,
        // even though tool zero z=0 is at the bottom tooth so teeth span [z, z + bandLength].
        const cases = [
            { zFloor: 4, zCeiling: 16, pitch: 1.0, teeth: 8 },
            { zFloor: 5, zCeiling: 16, pitch: 1.0, teeth: 3 }
        ];
        for (const spec of cases) {
            const zones = computeAxialZones({ ...spec, bottomUp: false });
            const lastZone = zones.at(-1);
            const firstZone = zones[0];
            const firstBandTop = firstZone.zHelixStart + (spec.teeth - 1) * spec.pitch;
            assert.ok(
                lastZone.zHelixEnd <= spec.zFloor + 0.25,
                `${spec.teeth}T [${spec.zFloor},${spec.zCeiling}] stopped early at zHelixEnd=${lastZone.zHelixEnd}, leaving ${(lastZone.zHelixEnd - spec.zFloor).toFixed(3)} mm unthreaded`
            );
            assert.ok(
                firstBandTop <= spec.zCeiling + spec.pitch + 1e-4,
                `${spec.teeth}T [${spec.zFloor},${spec.zCeiling}] Zone 0 top tooth starts at ${firstBandTop} (cutting air above zCeiling)`
            );
        }
    });

    test('3a: internal preset mismatch / neck-over-engagement (M12x1.75 in Ø5.0 mm hole) must be blocked', async () => {
        // Bug: preset mode ignores wallDiam vs preset.tapDrill and never checks radial cut depth <= fluteRadius - neckRadius.
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M12x1.75', refDiam: 'minor', passes: 1 }),
            cylinders: [{ face: 1, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }]
        });
        assert.equal(res.threadOp.threadJobs.length, 0, 'oversized radial cut (3.5 mm on 0.8 mm tooth) should be blocked');
        assert.ok(res.alerts.length > 0, 'expected safety alert for preset/hole mismatch or neck clearance violation');
    });

    test('3b: external preset mismatch / neck-over-engagement (M6x1.0 on Ø10.0 mm boss) must be blocked', async () => {
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M6x1.0', refDiam: 'major', passes: 1 }),
            cylinders: [{ face: 2, cx: 0, cy: 0, diam: 10.0, zmin: 4, zmax: 14, interior: false }]
        });
        assert.equal(res.threadOp.threadJobs.length, 0, 'excessive external cut (2.613 mm on 0.8 mm tooth) should be blocked');
        assert.ok(res.alerts.length > 0, 'expected safety alert for external preset/boss diameter mismatch');
    });

    test('4a: multi-form internal lead-in/out 3D helix slope must match cutting helix slope', async () => {
        // Bug: multi-form uses hardcoded dzLead = pitch / 8, giving 0.5x Z slope during engagement.
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1010, metricPreset: 'M6x1.0', passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }]
        });
        const job = res.threadOp.threadJobs[0];
        const pass = job.passes[0];
        const leadIn = pass.segments.find(s => s.kind === 'lead-in');
        const helix = pass.segments.find(s => s.kind === 'helix');
        const leadSlope = Math.abs(leadIn.end.z - leadIn.start.z) / (Math.abs(leadIn.endAngle - leadIn.startAngle) * leadIn.radius);
        const helixSlope = helix.pitch / (2 * Math.PI * helix.radius);
        const ratio = leadSlope / helixSlope;
        assert.ok(
            Math.abs(ratio - 1.0) <= 0.05,
            `expected multi-form lead-in slope ratio ~1.0, got ${ratio.toFixed(3)}x`
        );
    });

    test('4b: external boss lead-in/out 3D helix slope must match cutting helix slope', async () => {
        // Bug: external lead-in uses hardcoded dzLead = pitch / 4, yielding ~2.594x steeper 3D slope.
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M8x1.25', refDiam: 'major', passes: 1 }),
            cylinders: [{ face: 20, cx: 0, cy: 0, diam: 8.0, zmin: 4, zmax: 14, interior: false }]
        });
        const job = res.threadOp.threadJobs[0];
        const pass = job.passes[0];
        const leadIn = pass.segments.find(s => s.kind === 'lead-in');
        const helix = pass.segments.find(s => s.kind === 'helix');
        const leadSlope = Math.abs(leadIn.end.z - leadIn.start.z) / (Math.abs(leadIn.endAngle - leadIn.startAngle) * leadIn.radius);
        const helixSlope = helix.pitch / (2 * Math.PI * helix.radius);
        const ratio = leadSlope / helixSlope;
        assert.ok(
            Math.abs(ratio - 1.0) <= 0.05,
            `expected external lead-in slope ratio ~1.0, got ${ratio.toFixed(3)}x`
        );
    });

    test('4c: all helical arc segments (including lead-in and lead-out) must be split <= 90 degrees', async () => {
        // Bug: docs claim all helical arcs are <= 90°, but lead-in and lead-out emit single 180° semicircles.
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M6x1.0', passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }]
        });
        const oversizeArcs = res.threadOp.threadJobs[0].passes[0].segments.filter(
            seg => Math.abs(seg.endAngle - seg.startAngle) > Math.PI / 2 + 1e-6
        );
        assert.equal(
            oversizeArcs.length,
            0,
            `expected every arc segment sweep <= 90°, found: ${oversizeArcs.map(s => `${s.kind}=${(Math.abs(s.endAngle - s.startAngle) * 180 / Math.PI).toFixed(1)}°`).join(', ')}`
        );
    });
});

// ===========================================================================
// HIGH — Findings #5–#10
// ===========================================================================

describe('High — Export, UI State, Surface Perf, Upgrade, Animation, & Coordinates', () => {
    test('5a: export.js must compute true arc length (not R*PI/2) for shallow 2D arcs', () => {
        // Bug: export.js:318 assumes every G2/G3 sweeps 90°, inflating a 5° R=200mm arc time by ~18x.
        const radius = 200;
        const sweep = (5 * Math.PI) / 180;
        const trueArcLength = radius * sweep;
        const feedRate = 600;
        const expectedSeconds = (trueArcLength / feedRate) * 60;

        const settings = createSettings();
        const print = createMockPrint(settings, [{ id: 'w1' }]);
        const toolObj = new Tool(settings, 1000);
        const layer = [
            new MockOutput(newPoint(radius, 0, 10), 0, feedRate, toolObj),
            new MockOutput(
                newPoint(radius * Math.cos(sweep), radius * Math.sin(sweep), 10),
                3,
                feedRate,
                toolObj,
                { center: newPoint(-radius, 0, 0) }
            )
        ];
        layer.mode = { type: 'rough' };
        layer.spindle = 2000;
        print.output = [layer];

        cam_export(print, () => {});
        assert.ok(
            Math.abs(print.time - expectedSeconds) <= 0.2,
            `expected time ~${expectedSeconds.toFixed(3)} s, got ${print.time.toFixed(3)} s`
        );
    });

    test('5b: export.js must still enforce camFastFeedZ on steep downward helical arcs', () => {
        // Bug: zDown = dz < 0 && dist > 0 && !out.helical bypasses Z feed limiting completely.
        const maxZFeed = 50;
        const settings = createSettings({ camFastFeedZ: maxZFeed });
        const print = createMockPrint(settings, [{ id: 'w1' }]);
        const toolObj = new Tool(settings, 1007);
        const layer = [
            new MockOutput(newPoint(0.3, 0, 10), 0, 600, toolObj),
            new MockOutput(newPoint(0, 0.3, 9.5), 3, 600, toolObj, {
                center: newPoint(-0.3, 0, 0),
                helical: true
            })
        ];
        layer.mode = { type: 'thread' };
        layer.spindle = 2000;
        print.output = [layer];

        const chunks = [];
        cam_export(print, chunk => {
            if (typeof chunk === 'string') {
                chunks.push(chunk);
            }
        });
        const moves = parseGcodeMoves(chunks.join('\n').split(/\r?\n/).filter(Boolean));
        const helicalMove = moves.find(move => move.cmd === 'G3');
        const arcLength = 0.3 * (Math.PI / 2);
        const helicalDist = Math.hypot(arcLength, 0.5);
        const verticalFeed = helicalMove.feed * (0.5 / helicalDist);
        assert.ok(
            verticalFeed <= maxZFeed + 1.0,
            `expected Z feed component <= ${maxZFeed} mm/min, got ${verticalFeed.toFixed(1)} mm/min (${helicalMove.line})`
        );
    });

    test('5c: export.js G20 inch-mode helical arcs must stay within 0.005 mm GRBL radius tolerance', async () => {
        // Bug: default gcode_decimals = 3 rounds inch X/Y/I/J to 0.001 in (0.0254 mm), violating GRBL error:33.
        const res = await runRealPipeline({
            settings: createSettings({}, { gcodePre: ['G20', 'G90'] }),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M6x1.0', passes: 2 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }]
        });
        let maxErrorMm = 0;
        let worstLine = '';
        for (const move of res.moves) {
            if (move.cmd === 'G2' || move.cmd === 'G3') {
                const errMm = move.arcRadiusError * 25.4;
                if (errMm > maxErrorMm) {
                    maxErrorMm = errMm;
                    worstLine = move.line;
                }
            }
        }
        assert.ok(
            maxErrorMm <= 0.005,
            `expected G20 |R_start - R_end| <= 0.005 mm, got ${maxErrorMm.toFixed(4)} mm on ${worstLine}`
        );
    });

    test('6a: cl-thread match without select must clear highlights on threadDone and isolate ops', async () => {
        // Bug: threadDone() returns early when threadOn is false, leaving widget._cylinders and highlights stuck
        // and contaminating subsequent Thread ops' match selections.
        const widget = {
            id: 'w1',
            _cylinders: undefined,
            selectedFaces: [],
            selectFaces(faces) {
                this.selectedFaces = faces;
            }
        };
        const catalog = [
            { face: 10, faces: [10, 11], diam: 5.0, interior: true },
            { face: 20, faces: [20, 21], diam: 6.8, interior: true }
        ];
        const env = {
            poppedRec: createThreadOpRecord({ metricPreset: 'M6x1.0', cylinders: {} }),
            hoveredOp: { classList: { add() {}, remove() {} } }
        };
        const api = {
            conf: { save() {}, get: () => ({ controller: { units: 'mm' } }) },
            show: { alert() { return 1; } },
            hide: { alert() {} },
            widgets: { all: () => [widget], forid: id => (id === 'w1' ? widget : null) },
            feature: {},
            client: {
                sync() {},
                send(cmd, payload, cb) {
                    if (cmd === 'cam_surfaces') return cb({});
                    if (cmd === 'cam_cylinder_find') {
                        return cb(catalog.find(c => c.faces.includes(payload.face)) || { error: 'not found' });
                    }
                    if (cmd === 'cam_cylinder_match') {
                        const hits = catalog.filter(c =>
                            payload.targets.some(t => Math.abs(t.diam - c.diam) <= payload.tolerance && (t.interior === null || t.interior === c.interior))
                        );
                        return cb(hits);
                    }
                    return cb({});
                }
            }
        };
        const dispatchMod = await loadVmModule('src/kiri/mode/cam/app/dispatch.js', {
            '../../../app/api.js': { api },
            '../../../core/codec.js': { codec: { decode: v => v } }
        });
        const clThreadMod = await loadVmModule('src/kiri/mode/cam/app/cl-thread.js', {
            '../../../app/api.js': { api },
            './dispatch.js': { CAM: dispatchMod.CAM },
            './init-ui.js': { clearPops() {}, env },
            '../core/threads.js': threads
        });

        // Match Op 1 (M6x1.0 -> face 10) without entering select mode.
        await clThreadMod.selectMatchingThreads();
        assert.deepEqual(env.poppedRec.cylinders.w1, [10]);
        clThreadMod.threadDone();
        assert.equal(widget.selectedFaces.length, 0, 'highlights must clear on threadDone even after match-only workflow');

        // Switch to Op 2 (M8x1.25 -> face 20) and click match.
        env.poppedRec = createThreadOpRecord({ metricPreset: 'M8x1.25', cylinders: {} });
        await clThreadMod.selectMatchingThreads();
        assert.deepEqual(
            env.poppedRec.cylinders.w1,
            [20],
            `Op 2 match must not inherit Op 1 cylinders from stale widget._cylinders, got ${JSON.stringify(env.poppedRec.cylinders.w1)}`
        );
    });

    test('6b: cl-thread must persist selections with api.conf.save and guard null intersections', async () => {
        let saveCount = 0;
        const widget = {
            id: 'w1',
            selectedFaces: [],
            selectFaces(faces) {
                this.selectedFaces = faces;
            }
        };
        const entry = { face: 10, faces: [10, 11], diam: 5.0, interior: true };
        const env = {
            poppedRec: createThreadOpRecord({ metricPreset: 'M6x1.0', cylinders: {} }),
            hoveredOp: { classList: { add() {}, remove() {} } }
        };
        const api = {
            conf: { save() { saveCount++; }, get: () => ({ controller: { units: 'mm' } }) },
            show: { alert() { return 1; } },
            hide: { alert() {} },
            widgets: { all: () => [widget], forid: id => (id === 'w1' ? widget : null) },
            feature: {},
            client: {
                sync() {},
                send(cmd, payload, cb) {
                    if (cmd === 'cam_surfaces') return cb({});
                    if (cmd === 'cam_cylinder_match') return cb([entry]);
                    if (cmd === 'cam_cylinder_find') return cb(entry);
                    return cb({});
                }
            }
        };
        const dispatchMod = await loadVmModule('src/kiri/mode/cam/app/dispatch.js', {
            '../../../app/api.js': { api },
            '../../../core/codec.js': { codec: { decode: v => v } }
        });
        const clThreadMod = await loadVmModule('src/kiri/mode/cam/app/cl-thread.js', {
            '../../../app/api.js': { api },
            './dispatch.js': { CAM: dispatchMod.CAM },
            './init-ui.js': { clearPops() {}, env },
            '../core/threads.js': threads
        });

        await clThreadMod.selectMatchingThreads();
        assert.ok(saveCount >= 1, 'selectMatchingThreads must call api.conf.save() to persist selections');

        // Also verify reopening selectThread after match does not toggle matched faces OFF,
        // and clicking empty space (null intersection) does not throw.
        clThreadMod.selectThread();
        assert.doesNotThrow(
            () => api.feature.on_mouse_up(null),
            'on_mouse_up must safely ignore empty-space clicks with null intersection'
        );
        clThreadMod.threadDone();
    });

    test('7: cylinder_find_matching must mark connected non-circular vertical walls visited once', async () => {
        // Bug: slice.js only marks the single thrown faceId visited when cylinder_poly_find throws
        // "faces must be circular", triggering O(N^2) full-mesh vertex unrolling + cam_slicer instantiation.
        const wallFaceCount = 200;
        const faceData = new Float32Array(wallFaceCount * 6);
        const connectedFaces = Array.from({ length: wallFaceCount }, (_, idx) => idx);
        // Leave normals at (0, 0, 0) so every face passes |normalZ| <= 1e-4.
        for (let i = 0; i < wallFaceCount; i++) {
            faceData[i * 6] = 1;
        }
        const dummyVerts = new Float32Array(wallFaceCount * 9);
        let findCylinderCalls = 0;
        let getGeoVerticesCalls = 0;

        const sliceMod = await loadVmModule('src/kiri/mode/cam/work/slice.js', {
            './init-work.js': { CAM: { surface_prep() {} } },
            '../../../../geo/line.js': { newLine: () => ({}) },
            '../../../../geo/point.js': { newPoint },
            '../../../../geo/polygon.js': { newPolygon },
            '../core/ops.js': { ops: {} },
            '../../../../geo/polygons.js': { polygons: POLY },
            '../../../core/slice.js': { setSliceTracker() {} },
            './slicer-cam.js': {
                Slicer: class MockSlicer {
                    sliceZ() {
                        return {
                            polys: [{
                                circularity: () => 0.5, // forces "faces must be circular" throw
                                area: () => 10,
                                calcCircleCenter: () => newPoint(0, 0, 0)
                            }]
                        };
                    }
                }
            },
            '../core/tool.js': { Tool },
            '../../../../geo/base.js': { util: { round: v => v } }
        });

        const fakeWidget = {
            getGeoVertices() {
                getGeoVerticesCalls++;
                return dummyVerts;
            },
            tool: {
                getIndex: () => ({ faces: faceData }),
                findCylinderSurface() {
                    findCylinderCalls++;
                    return connectedFaces;
                }
            }
        };
        const matches = sliceMod.cylinder_find_matching(fakeWidget, [{ diam: 5.0, interior: true }], 0.15);
        assert.equal(matches.length, 0);
        assert.ok(
            findCylinderCalls <= 1 && getGeoVerticesCalls <= 2,
            `expected O(1) visits per connected non-circular wall, got findCylinderSurface=${findCylinderCalls}, getGeoVertices=${getGeoVerticesCalls}`
        );
    });

    test('8: conf.normalize must ensure legacy users get a valid threadmill tool for camThreadTool', () => {
        // Bug: defaults.js adds camThreadTool: 1007 without migrating tools 1007/1008 into legacy
        // users' settings.tools, causing new Tool(legacy, 1007) to silently return an endmill.
        const legacySettings = {
            mode: 'CAM',
            tools: structuredClone(conf.template.tools.filter(t => t.id < 1007)),
            device: structuredClone(conf.defaults.cam.d),
            process: structuredClone(conf.defaults.cam.p),
            controller: structuredClone(conf.template.controller),
            cdev: structuredClone(conf.template.cdev),
            cproc: structuredClone(conf.template.cproc),
            sproc: structuredClone(conf.template.sproc),
            defaults: structuredClone(conf.template.defaults)
        };
        delete legacySettings.process.camThreadTool;
        conf.normalize(legacySettings);

        const resolvedTool = new Tool(legacySettings, legacySettings.process.camThreadTool);
        assert.ok(
            legacySettings.tools.some(t => t.id === legacySettings.process.camThreadTool),
            `legacy settings.tools is missing camThreadTool id=${legacySettings.process.camThreadTool}`
        );
        assert.equal(
            resolvedTool.isThreadMill(),
            true,
            `expected camThreadTool to resolve to a threadmill, got ${resolvedTool.getType()} ("${resolvedTool.getName()}")`
        );
    });

    test('9a: ThreadPatchManager must resend pos/ind buffers when SharedArrayBuffer is unavailable', async () => {
        // Bug: without SharedArrayBuffer, flushUpdates omits pos/ind whenever the buffer did not grow,
        // leaving the main thread displaying the stale initial copy.
        const context = vm.createContext({
            SharedArrayBuffer: undefined,
            ArrayBuffer,
            Float32Array,
            Uint32Array,
            Float64Array,
            Map,
            Set,
            Math,
            Number,
            Object,
            Array,
            Infinity,
            globalThis: null
        });
        context.globalThis = context;
        const noSabMod = await loadVmModule('src/kiri/mode/cam/work/anim-thread.js', {}, { context });

        // Initialize a Manifold instance inside the same VM realm so cross-realm Array checks
        // in embind ("Missing field: x") pass cleanly.
        const noSabManifold = await manifoldFactory({
            locateFile: () => path.resolve(repoRoot, 'src/wasm/manifold.wasm')
        });
        noSabManifold.setup();
        const stock = { x: 20, y: 20, z: 10, center: { x: 0, y: 0, z: 5 } };
        const map = makeHeightmapGrid(20, 20, stock, () => 10);
        const tool = new Tool(createSettings(), 1007);
        // Adapt manifold.cube/new Mesh to accept cross-realm arrays in the simulated no-SAB context.
        const origCube = noSabManifold.Manifold.cube.bind(noSabManifold.Manifold);
        const origMesh = noSabManifold.Mesh;
        const patchedInstance = {
            ...noSabManifold,
            Mesh: function CrossRealmMesh(opts) {
                return new origMesh({
                    ...opts,
                    vertProperties: new Float32Array(opts.vertProperties),
                    triVerts: new Uint32Array(opts.triVerts)
                });
            },
            Manifold: Object.assign(function CrossRealmManifold(mesh) {
                return new noSabManifold.Manifold(mesh);
            }, noSabManifold.Manifold, {
                cube: (size, center) => origCube(Array.from(size), center),
                intersection: noSabManifold.Manifold.intersection.bind(noSabManifold.Manifold),
                union: noSabManifold.Manifold.union.bind(noSabManifold.Manifold),
                cylinder: noSabManifold.Manifold.cylinder.bind(noSabManifold.Manifold),
                sphere: noSabManifold.Manifold.sphere.bind(noSabManifold.Manifold),
                revolve: noSabManifold.Manifold.revolve.bind(noSabManifold.Manifold)
            })
        };
        const manager = new noSabMod.ThreadPatchManager(patchedInstance, {
            gridX: map.gridX, gridY: map.gridY, rez: map.rez, stock, center: { x: 0, y: 0, z: 0 }
        });
        const patches = manager.planPatches([{ point: { x: 0, y: 0, z: 5 }, tool: 1007 }], () => tool);
        const messages = [];
        const send = { data: msg => messages.push(msg) };
        manager.activatePatch(patches[0], map.grid, map.gridInd, send);
        manager.queueVerticalPlunge(patches[0], tool, 0, 0, 10, 5);
        manager.flushUpdates(send);
        manager.dispose();

        const updateMsg = messages.find(m => m.mesh_update)?.mesh_update;
        assert.ok(updateMsg, 'expected mesh_update message');
        assert.ok(
            updateMsg.pos !== undefined && updateMsg.ind !== undefined,
            'non-SharedArrayBuffer fallback must send updated pos and ind buffers on every flush'
        );
    });

    test('9b: ThreadPatchManager.activatePatch must not clone the entire unshared gridInd per patch', () => {
        // Bug: activatePatch sends the entire heightmap gridInd Uint32Array (up to ~19 MB at animesh=800)
        // on every patch activation instead of sharing it or sending an incremental range.
        const stock = { x: 40, y: 40, z: 10, center: { x: 0, y: 0, z: 5 } };
        const map = makeHeightmapGrid(60, 60, stock, () => 10);
        const tool = new Tool(createSettings(), 1007);
        const manager = new animThread.ThreadPatchManager(ManifoldInstance, {
            gridX: map.gridX, gridY: map.gridY, rez: map.rez, stock, center: { x: 0, y: 0, z: 0 }
        });
        const patches = manager.planPatches([{ point: { x: 0, y: 0, z: 5 }, tool: 1007 }], () => tool);
        const messages = [];
        manager.activatePatch(patches[0], map.grid, map.gridInd, { data: msg => messages.push(msg) });
        manager.dispose();

        const idxUpdate = messages.find(m => m.mesh_index_update)?.mesh_index_update;
        const sendsFullUnshared = Boolean(
            idxUpdate?.ind &&
            idxUpdate.ind.length === map.gridInd.length &&
            !(idxUpdate.ind.buffer instanceof SharedArrayBuffer)
        );
        assert.equal(
            sendsFullUnshared,
            false,
            `activatePatch cloned the full unshared gridInd (${idxUpdate?.ind?.length} indices) for a single patch`
        );
    });

    test('9c: work/anim-2d animate_setup must abort cleanly if animate_cleanup fires while awaiting CSG.ready', async () => {
        // Bug: animate_setup awaits CSG.ready without re-checking whether animate_cleanup cancelled
        // the session during the await, leaking a live patchManager and emitting mesh_add afterward.
        let resolveReady;
        const deferredReady = new Promise(resolve => { resolveReady = resolve; });
        const settings = createSettings();
        const dispatch = {};
        const worker = {
            dispatch,
            current: {
                print: {
                    settings,
                    output: [[
                        { point: { x: 0, y: 0, z: 14 }, tool: 1007 },
                        { point: { x: 0, y: 0, z: 6 }, tool: 1007, thread: { featureId: 'w1:1', cx: 0, cy: 0, pathRadius: 1, wallRadius: 2.5, targetRadius: 3 } }
                    ]]
                }
            }
        };
        const anim2dMod = await loadVmModule('src/kiri/mode/cam/work/anim-2d.js', {
            '../core/tool.js': { Tool },
            '../../../../geo/csg.js': { CSG: { ready: deferredReady } },
            './anim-thread.js': animThread
        });
        anim2dMod.init(worker);

        const emitted = [];
        const setupPromise = dispatch.animate_setup(
            { fromPrint: true, settings },
            { data: msg => emitted.push(msg), done() {} }
        );
        // Cancel immediately while CSG.ready is still pending.
        dispatch.animate_cleanup({}, { done() {} });
        resolveReady(ManifoldInstance);
        await setupPromise;

        assert.equal(
            emitted.some(msg => msg.mesh_add),
            false,
            'animate_setup emitted mesh_add after animate_cleanup already cancelled the session'
        );
    });

    test('10a: fromTop must use state.zTop and final retract must convert zSafe to widget space', async () => {
        // Bug: op-thread.js uses settings.stock.z (instead of state.zTop) for fromTop and passes
        // work-space zSafe straight into widget-space camOut(), adding wmz twice.
        const settings = createSettings({ camStockZ: 14, camZClearance: 2 });
        // track.top (14) - bounds.max.z (10) => wmz = +4, state.zTop = 10, zSafe = 16
        const widget = createWidget({ dimZ: 10, maxZ: 10, top: 14, pos: { x: 0, y: 0, z: 5 } });
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({ fromTop: true, passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 0, zmax: 10, interior: true }],
            stateOverrides: { zTop: 10 }
        });

        const maxArcZ = Math.max(...res.moves.filter(m => m.cmd === 'G2' || m.cmd === 'G3').map(m => m.to.z));
        const maxG0Z = Math.max(...res.moves.filter(m => m.cmd === 'G0' && m.hasZ).map(m => m.to.z));
        assert.ok(maxArcZ <= 14.0 + 1e-3, `expected max helical cutting Z <= 14.0 (stock top), got ${maxArcZ}`);
        assert.ok(maxG0Z <= 16.0 + 1e-3, `expected max retract G0 Z <= 16.0 (zSafe), got ${maxG0Z}`);
    });

    test('10b: indexed mode fromTop must use state.zTop (half stock height), not full stock.z', async () => {
        const settings = createSettings({ camStockIndexed: true, camStockZ: 24 });
        settings.stock.z = 24;
        const widget = createWidget({ dimZ: 20, maxZ: 10, top: 10, pos: { x: 0, y: 0, z: 0 } });
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({ fromTop: true, passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 0, zmax: 10, interior: true }],
            stateOverrides: { isIndexed: true, zTop: 12 }
        });
        const maxPassZ = Math.max(...res.threadOp.threadJobs[0].passes[0].segments.map(s => s.end.z));
        assert.ok(maxPassZ <= 12.0 + 1e-3, `expected indexed fromTop Z <= state.zTop (12.0), got ${maxPassZ}`);
    });

    test('10c: indexed mode with non-zero axisIndex must propagate A angle onto thread job points', async () => {
        const settings = createSettings({ camStockIndexed: true, camStockZ: 24 });
        settings.stock.z = 24;
        const widget = createWidget({ dimZ: 20, maxZ: 10, top: 10, pos: { x: 0, y: 0, z: 0 } });
        const res = await runRealPipeline({
            settings,
            widget,
            op: createThreadOpRecord({ passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 0, zmax: 10, interior: true }],
            stateOverrides: { isIndexed: true, axisIndex: 90, zTop: 12 }
        });
        const pass = res.threadOp.threadJobs[0].passes[0];
        assert.equal(pass.approach.a, -90, `expected approach.a === -90 for axisIndex=90, got ${pass.approach.a}`);
        assert.equal(pass.segments[1].end.a, -90, `expected helical segment end.a === -90, got ${pass.segments[1].end.a}`);
    });

    test('10d: work/anim-3d must pass active thread pitch override to buildToolManifold', async () => {
        // Bug: anim-3d.js:332 hardcodes pitchOverride = 0 for single-point threadmills.
        const recordedPitches = [];
        const spyBuildToolManifold = (inst, tool, pitchOverride, segments) => {
            recordedPitches.push(pitchOverride);
            return animThread.buildToolManifold(inst, tool, pitchOverride, segments);
        };
        const settings = createSettings({ camStockIndexed: true });
        settings.controller.manifold = true;
        settings.controller.animesh = '200';
        const dispatch = {};
        const worker = {
            dispatch,
            minions: null,
            current: {
                print: {
                    settings,
                    output: [[
                        { point: { x: 0, y: 0, z: 10 }, tool: 1007, thread: { pitch: 1.75 } },
                        { point: { x: 0, y: 0, z: 8 }, tool: 1007, thread: { pitch: 1.75 } }
                    ]]
                }
            }
        };
        const anim3dMod = await loadVmModule('src/kiri/mode/cam/work/anim-3d.js', {
            '../../../../geo/csg.js': { CSG: { Instance: () => ManifoldInstance, toBox3: () => ({ intersectsBox: () => false }) } },
            '../core/tool.js': { Tool },
            './anim-thread.js': { buildToolManifold: spyBuildToolManifold }
        });
        anim3dMod.init(worker);
        dispatch.animate_setup2({ fromPrint: true, settings }, { data() {}, done() {} });
        await new Promise(resolve => {
            dispatch.animate2({ speed: 32, steps: 1 }, { data() {}, done: resolve });
        });
        assert.ok(
            recordedPitches.includes(1.75),
            `expected anim-3d to pass active thread pitch 1.75 to buildToolManifold, got ${JSON.stringify(recordedPitches)}`
        );
    });
});

// ===========================================================================
// MEDIUM — Findings #11–#14
// ===========================================================================

describe('Medium — Accuracy, Edge Cases, Animation, & UI/Tool Polish', () => {
    test('11: external M8x1.25 cut to minorExternal with P/8-flat cutter must hit nominal pitch diameter', () => {
        // Bug: cutting to minorExternal = major - 2*(17/24)*H using a P/8-flat universal tooth
        // leaves groove width 0.4583*P instead of 0.5000*P (+0.0902 mm oversize pitch diameter).
        const preset = threads.getThreadPreset('metric', 'M8x1.25');
        const tool = new Tool(createSettings(), 1007);
        const profile = tool.generateThreadProfile2D(preset.pitch);
        // Restrict to the cutting tooth band [0, teeth * pitch] so the wider Ø6 mm shank is excluded.
        const toothBandTop = tool.threadCuttingLength(preset.pitch);
        const toothPoints = profile.filter(pt => pt[1] >= 0 && pt[1] <= toothBandTop + 1e-6);
        const toothRadius = tool.fluteDiameter() / 2;
        const crestPoints = toothPoints.filter(pt => Math.abs(pt[0] - toothRadius) < 1e-4);
        const crestFlat = Math.max(...crestPoints.map(pt => pt[1])) - Math.min(...crestPoints.map(pt => pt[1]));

        const triangleHeight = threads.computeTriangleHeight(preset.pitch, 60);
        const nominalPitchDiam = preset.major - 2 * (3 / 8) * triangleHeight;
        const radialAboveTip = (nominalPitchDiam - preset.minorExternal) / 2;
        const grooveWidthAtPitchDiam = crestFlat + 2 * radialAboveTip * Math.tan(30 * Math.PI / 180);

        assert.ok(
            grooveWidthAtPitchDiam >= 0.5 * preset.pitch - 0.005,
            `expected external groove width at pitch diameter >= ${(0.5 * preset.pitch).toFixed(4)} mm, got ${grooveWidthAtPitchDiam.toFixed(4)} mm (crestFlat=${crestFlat.toFixed(4)} mm)`
        );
    });

    test('12a: blocked OpThread following rough op must not emit a spurious M6 tool change', async () => {
        const priorOp = {
            op: { type: 'rough', tool: 1000, spindle: 3000 },
            weight: () => 1,
            async prepare(ops) {
                ops.setTool(1000, 500, 200);
                ops.camOut(newPoint(0, 0, 10), 1, { feed: 500 });
            }
        };
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget({ camops: [priorOp] }),
            op: createThreadOpRecord({ tool: 1007, metricPreset: 'M4x0.7', passes: 1 }),
            cylinders: [{ face: 4, cx: 0, cy: 0, diam: 3.3, zmin: 4, zmax: 14, interior: true }]
        });
        const toolChanges = res.lines.filter(line => line.startsWith('M6 '));
        assert.equal(
            toolChanges.length,
            1,
            `expected only 1 M6 tool change (rough op T1), found ${toolChanges.length}: ${JSON.stringify(toolChanges)}`
        );
    });

    test('12b: multi-widget op must not warn "no cylinders selected" on unrelated widgets', async () => {
        const op = createThreadOpRecord({ cylinders: { w1: [10] } });
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget({ id: 'w2' }),
            op,
            cylinders: []
        });
        assert.equal(
            res.alerts.length,
            0,
            `expected no alert on widget w2 when w1 already has selected cylinders, got: ${JSON.stringify(res.alerts)}`
        );
    });

    test('12c: OpThread must respect global state.zBottom floor clamp', async () => {
        const res = await runRealPipeline({
            settings: createSettings({ camZBottom: 6.0 }),
            widget: createWidget(),
            op: createThreadOpRecord({ bottomClear: 0, passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 2, zmax: 14, interior: true }],
            stateOverrides: { zBottom: 6.0 }
        });
        const minZ = Math.min(...res.threadOp.threadJobs[0].passes[0].segments.map(s => Math.min(s.start.z, s.end.z)));
        assert.ok(minZ >= 6.0 - 1e-4, `expected thread Z >= state.zBottom (6.0), got ${minZ}`);
    });

    test('12d: thru extension on through-hole must not silently be shortened by default bottomClear', async () => {
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ bottomClear: 0.5, thru: 1.0, passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 0, zmax: 12, interior: true }]
        });
        const minZ = Math.min(...res.threadOp.threadJobs[0].passes[0].segments.map(s => Math.min(s.start.z, s.end.z)));
        assert.ok(minZ <= -1.0 + 1e-4, `expected through-hole thread to reach Z <= -1.0, got ${minZ}`);
    });

    test('13a: queueVerticalPlunge must compare local Z (not world Z) against stock.z', () => {
        // Bug: with center.z = 5 and world zBot = 11.0 (local z = 6.0 inside stock [0, 10]),
        // queueVerticalPlunge checks world zBot > stock.z + 0.05 and skips the plunge entirely.
        const stock = { x: 20, y: 20, z: 10, center: { x: 0, y: 0, z: 5 } };
        const map = makeHeightmapGrid(20, 20, stock, () => 10);
        const tool = new Tool(createSettings(), 1007);
        const manager = new animThread.ThreadPatchManager(ManifoldInstance, {
            gridX: map.gridX, gridY: map.gridY, rez: map.rez, stock, center: { x: 0, y: 0, z: 5 }
        });
        const patches = manager.planPatches([{ point: { x: 0, y: 0, z: 12 }, tool: 1007 }], () => tool);
        manager.activatePatch(patches[0], map.grid, map.gridInd, { data() {} });
        manager.queueVerticalPlunge(patches[0], tool, 0, 0, 14, 11.0);
        const queuedCount = patches[0].pendingCutters.length;
        manager.dispose();
        assert.equal(queuedCount, 1, 'plunge reaching local z=6.0 inside [0, 10] must not be skipped');
    });

    test('13b: work/anim-2d helixKey must include tool ID and pitch so second op cuts are not skipped', async () => {
        // Bug: helixKey omits toolId, pitch, and zEnd.
        let helicalCutCalls = 0;
        const fakeManager = {
            planPatches() {},
            dispose() {},
            flushUpdates() {},
            findPatchesNear: () => [{ id: 1000 }],
            activatePatch() {},
            isCellInsideActivePatch: () => false,
            handlePostThreadCut() {},
            queueVerticalPlunge() {},
            queueToolStamp() {},
            queueHelicalCut() { helicalCutCalls++; }
        };
        const settings = createSettings();
        const sharedThreadMeta = {
            featureId: 'w1:10', cx: 0, cy: 0, pathRadius: 1.0, wallRadius: 2.5, targetRadius: 3.0,
            startAngle: 0, endAngle: Math.PI / 2, zStart: 5.0, zEnd: 5.25, isHelix: true
        };
        const dispatch = {};
        const worker = {
            dispatch,
            current: {
                print: {
                    settings,
                    output: [[
                        { point: { x: 1, y: 0, z: 5.0 }, tool: 1007, thread: { ...sharedThreadMeta, pitch: 1.0 } },
                        { point: { x: 0, y: 1, z: 5.25 }, tool: 1007, thread: { ...sharedThreadMeta, pitch: 1.0 } },
                        { point: { x: 0, y: 1, z: 5.25 }, tool: 1010, thread: { ...sharedThreadMeta, pitch: 1.25 } }
                    ]]
                }
            }
        };
        const anim2dMod = await loadVmModule('src/kiri/mode/cam/work/anim-2d.js', {
            '../core/tool.js': { Tool },
            '../../../../geo/csg.js': { CSG: { ready: Promise.resolve(ManifoldInstance) } },
            './anim-thread.js': {
                ThreadPatchManager: class { constructor() { return fakeManager; } },
                buildToolManifold: animThread.buildToolManifold
            }
        });
        anim2dMod.init(worker);
        await dispatch.animate_setup({ fromPrint: true, settings }, { data() {}, done() {} });
        await new Promise(resolve => {
            dispatch.animate({ speed: 32, steps: Infinity, pause: 0 }, { data() {}, done: resolve });
        });
        assert.equal(
            helicalCutCalls,
            2,
            `expected 2 helical cuts when tool/pitch change on same arc coords, got ${helicalCutCalls}`
        );
    });

    test('13c: external buildHelicalCutterSegment must cover full outer flute radius', () => {
        // Bug: anim-thread.js:174 sets outerWall = pathRadius + neckRadius * 0.5 (< pathRadius + fluteRadius).
        const tool = new Tool(createSettings(), 1007); // fluteRadius=2.0, neckRadius=1.2
        const pathRadius = 5.233;
        const solid = animThread.buildHelicalCutterSegment(ManifoldInstance, tool, {
            cx: 0, cy: 0, pathRadius, startAngle: 0, endAngle: Math.PI / 2, zStart: 9, zEnd: 8.6875, interior: false
        }, 1.25, 14);
        const bbox = solid.boundingBox();
        solid.delete();
        const maxExtent = Math.max(bbox.max[0], bbox.max[1]);
        const expectedMinExtent = pathRadius + tool.fluteDiameter() / 2 - 0.1;
        assert.ok(
            maxExtent >= expectedMinExtent,
            `expected external helical sweep outer extent >= ${expectedMinExtent.toFixed(3)}, got ${maxExtent.toFixed(3)}`
        );
    });

    test('13d: queueVerticalPlunge must account for shaftDiameter above flute length', () => {
        // Bug: anim-thread.js:651 always stamps a fluteRad cylinder, hiding shaft collisions on short-flute tools.
        const stock = { x: 20, y: 20, z: 14, center: { x: 0, y: 0, z: 0 } };
        const map = makeHeightmapGrid(20, 20, stock, () => 14);
        const shortFluteTool = new Tool(createSettings(), 1013); // flute_diam=4, flute_len=4, shaft_diam=6
        const manager = new animThread.ThreadPatchManager(ManifoldInstance, {
            gridX: map.gridX, gridY: map.gridY, rez: map.rez, stock, center: { x: 0, y: 0, z: 0 }
        });
        const patches = manager.planPatches([{ point: { x: 0, y: 0, z: 2 }, tool: 1013 }], () => shortFluteTool);
        manager.activatePatch(patches[0], map.grid, map.gridInd, { data() {} });
        manager.queueVerticalPlunge(patches[0], shortFluteTool, 0, 0, 14, 2);
        const cutter = patches[0].pendingCutters[0];
        const bbox = cutter.boundingBox();
        const cutterWidth = Math.max(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1]);
        manager.dispose();
        assert.ok(
            cutterWidth >= shortFluteTool.shaftDiameter() - 0.1,
            `expected plunge volume width >= shaft diameter (${shortFluteTool.shaftDiameter()}), got ${cutterWidth.toFixed(3)}`
        );
    });

    test('13e: app/anim-2d meshPatchUpdate should skip redundant computeVertexNormals for flatShading material', async () => {
        let normalCalls = 0;
        let setupHandler;
        class FakeBufferGeometry {
            constructor() { this.attributes = {}; this.index = null; }
            setAttribute(name, attr) { this.attributes[name] = attr; }
            setIndex(attr) { this.index = attr; }
            computeVertexNormals() { normalCalls++; }
            dispose() {}
        }
        class FakeBufferAttribute {
            constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.needsUpdate = false; }
        }
        class FakeMesh {
            constructor(geometry, material) { this.geometry = geometry; this.material = material; this.position = { x: 0, y: 0, z: 0 }; }
        }
        class FakeMeshPhongMaterial {
            constructor(opts) { Object.assign(this, opts); }
        }
        const savedTHREE = globalThis.THREE;
        globalThis.THREE = {
            ...THREE,
            BufferGeometry: FakeBufferGeometry,
            BufferAttribute: FakeBufferAttribute,
            Mesh: FakeMesh,
            MeshPhongMaterial: FakeMeshPhongMaterial,
            DoubleSide: 2
        };
        try {
            const api = {
                client: {
                    send(cmd, payload, cb) {
                        if (cmd === 'animate_setup') setupHandler = cb;
                    }
                },
                const: { SETUP: {} },
                ui: { anim: { replay: {}, play: { style: {} }, step: {}, pause: { style: {} }, speed: {}, trans: {}, model: {}, shade: {}, progress: {}, labspd: {}, valx: {}, valy: {}, valz: {} } },
                local: { getInt: () => 0, getBoolean: () => false, set() {}, toggle: (_, b) => b },
                conf: { get: () => ({ controller: { dark: false, units: 'mm' }, origin: { x: 0, y: 0, z: 0 } }) },
                show: { busy() {} },
                event: { emit() {} },
                widgets: { all: () => [] }
            };
            const appAnim2d = await loadVmModule('src/kiri/mode/cam/app/anim-2d.js', {
                '../../../app/api.js': { api },
                '../../../../moto/space.js': { space: { world: { add() {}, remove() {} }, platform: { showGridBelow() {} }, refresh() {}, update() {} } }
            });
            appAnim2d.animate(api, 0);
            const pos = new Float32Array(9);
            const ind = new Uint32Array([0, 1, 2]);
            setupHandler({ mesh_add: { id: 1000, ind, pos, ilen: 3, plen: 3 } });
            normalCalls = 0;
            setupHandler({ mesh_update: { id: 1000, ind, pos, ilen: 3, plen: 3 } });
        } finally {
            globalThis.THREE = savedTHREE;
        }
        assert.equal(normalCalls, 0, `expected 0 computeVertexNormals calls on flatShading meshPatchUpdate, got ${normalCalls}`);
    });

    test('14a: OpThread must warn when tool thread_angle mismatches preset included angle', async () => {
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ tool: 1011, metricPreset: 'M6x1.0', passes: 1 }), // 55° vs 60°
            cylinders: [{ face: 3, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }]
        });
        assert.ok(
            res.alerts.some(alert => /angle/i.test(alert)),
            `expected angle mismatch warning for 55° tool on 60° preset, got alerts=${JSON.stringify(res.alerts)}`
        );
    });

    test('14b: OpThread must use state.layername instead of hardcoded "Thread"', async () => {
        const res = await runRealPipeline({
            settings: createSettings(),
            widget: createWidget(),
            op: createThreadOpRecord({ passes: 1 }),
            cylinders: [{ face: 10, cx: 0, cy: 0, diam: 5.0, zmin: 4, zmax: 14, interior: true }],
            stateOverrides: { layername: 'M6-mounting-holes' }
        });
        assert.ok(
            res.layerNames.includes('M6-mounting-holes'),
            `expected slice layer name "M6-mounting-holes", got ${JSON.stringify(res.layerNames)}`
        );
    });

    test('14c: tools.js must not mutate live settings.tools before Save and must clamp thread_angle', async () => {
        const originalTool = {
            id: 1000, number: 1, type: 'endmill', name: 'end 6mm',
            metric: true, shaft_diam: 6, shaft_len: 15, flute_diam: 6, flute_len: 15, taper_tip: 0
        };
        const settingsObj = createSettings();
        settingsObj.tools = [originalTool];
        const mkInput = (val = '') => ({ value: String(val), parentNode: { style: {}, previousElementSibling: null }, style: {} });
        const ui = {
            toolSelect: { innerHTML: '', appendChild() {}, selectedIndex: 0, focus() {} },
            toolsSave: { disabled: true },
            toolsClose: {}, toolAdd: {}, toolCopy: {}, toolDelete: {}, toolsImport: {}, toolsExport: {},
            toolName: mkInput('end 6mm'), toolType: mkInput('threadmill'), toolNum: mkInput('1'),
            toolMetric: { checked: true },
            toolShaftDiam: mkInput('6'), toolShaftLen: mkInput('15'),
            toolFluteDiam: mkInput('6'), toolFluteLen: mkInput('15'),
            toolTaperAngle: mkInput('0'), toolTaperTip: mkInput('0'),
            toolNeckDiam: mkInput('3.6'), toolThreadAngle: mkInput('-45'),
            toolThreadTeeth: mkInput('1'), toolThreadPitch: mkInput('0')
        };
        const api = {
            ui,
            conf: { get: () => settingsObj, save() {}, update_fields() {} },
            util: {
                rec2ui(rec, map) {
                    for (const [key, val] of Object.entries(rec)) {
                        if (map[key]) map[key].value = String(val ?? '');
                    }
                },
                ui2rec(rec, map) {
                    for (const key of Object.keys(rec)) {
                        if (!map[key]) continue;
                        const raw = map[key].value;
                        rec[key] = typeof rec[key] === 'number' ? Number(raw) : raw;
                    }
                }
            },
            dialog: { show() {}, hide() {} },
            mode: { get_id: () => 'CAM' },
            event: { settings() {}, import() {} }
        };
        const savedDocument = globalThis.document;
        const savedSetTimeout = globalThis.setTimeout;
        globalThis.document = {
            createElement: () => ({ appendChild() {}, onclick: null }),
            createTextNode: text => ({ text })
        };
        globalThis.setTimeout = () => 0;
        try {
            const toolsMod = await loadVmModule('src/kiri/mode/cam/app/tools.js', {
                '../../../../moto/webui.js': { $: () => ({ innerHTML: '' }) },
                '../../../app/api.js': { api },
                '../../../app/consts.js': { consts: { MODES: { CAM: 'CAM' } } },
                '../../../app/conf/manager.js': { settings: { sync: { get: () => Promise.resolve(), put() {} } } },
                '../core/tool.js': { Tool, calcTaperAngle: () => 0, calcTaperBallExtent: () => 0, calcTaperLength: () => 0 }
            });
            toolsMod.tools.showTools();
            await new Promise(resolve => savedSetTimeout(resolve, 0));
            // Simulate user switching type to threadmill and entering an invalid angle -45 without clicking Save.
            ui.toolType.value = 'threadmill';
            ui.toolThreadAngle.value = '-45';
            toolsMod.tools.updateTool();
        } finally {
            globalThis.document = savedDocument;
            globalThis.setTimeout = savedSetTimeout;
        }
        assert.equal(originalTool.type, 'endmill', 'live settings.tools[0] was mutated before clicking Save');
        assert.ok(
            Number(ui.toolThreadAngle.value) > 0 && Number(ui.toolThreadAngle.value) < 180,
            `expected thread_angle to be clamped inside (0, 180), got ${ui.toolThreadAngle.value}`
        );
    });

    test('14d: cl-thread selection alert must respect inch workspace units', async () => {
        const alertMessages = [];
        const widget = { id: 'w1', selectFaces() {} };
        const env = {
            poppedRec: createThreadOpRecord({ cylinders: {} }),
            hoveredOp: { classList: { add() {}, remove() {} } }
        };
        const api = {
            conf: { save() {}, get: () => ({ controller: { units: 'in' } }) },
            show: { alert(msg) { alertMessages.push(msg); return alertMessages.length; } },
            hide: { alert() {} },
            widgets: { all: () => [widget], forid: () => widget },
            feature: {},
            client: {
                sync() {},
                send(cmd, payload, cb) {
                    if (cmd === 'cam_surfaces') return cb({});
                    if (cmd === 'cam_cylinder_find') return cb({ faces: [10], diam: 6.35, interior: true });
                    return cb({});
                }
            }
        };
        const dispatchMod = await loadVmModule('src/kiri/mode/cam/app/dispatch.js', {
            '../../../app/api.js': { api },
            '../../../core/codec.js': { codec: { decode: v => v } }
        });
        const clThreadMod = await loadVmModule('src/kiri/mode/cam/app/cl-thread.js', {
            '../../../app/api.js': { api },
            './dispatch.js': { CAM: dispatchMod.CAM },
            './init-ui.js': { clearPops() {}, env },
            '../core/threads.js': threads
        });
        clThreadMod.selectThread();
        api.feature.on_mouse_up({ face: { a: 30, b: 31, c: 32 }, object: { widget } });
        const diamAlert = alertMessages.find(msg => msg.includes('selected '));
        assert.ok(
            diamAlert && diamAlert.includes('in') && !diamAlert.includes('mm'),
            `expected inch unit readout when controller.units === "in", got: "${diamAlert}"`
        );
    });

    test('14e: export.js must flip G2<->G3 when ;; SCALE mirrors a single XY axis', () => {
        const settings = createSettings({}, { gcodePre: [';; SCALE {"X":-1}', 'G21', 'G90'] });
        const print = createMockPrint(settings, [{ id: 'w1' }]);
        const toolObj = new Tool(settings, 1007);
        const layer = [
            new MockOutput(newPoint(1, 0, 10), 0, 400, toolObj),
            new MockOutput(newPoint(0, 1, 10.25), 3, 400, toolObj, {
                center: newPoint(-1, 0, 0),
                helical: true
            })
        ];
        layer.mode = { type: 'thread' };
        layer.spindle = 2000;
        print.output = [layer];

        const chunks = [];
        cam_export(print, chunk => {
            if (typeof chunk === 'string') chunks.push(chunk);
        });
        const gcode = chunks.join('\n');
        assert.ok(
            /^G2\b/m.test(gcode),
            `expected single-axis negative ;; SCALE X:-1 to flip G3 -> G2, got:\n${gcode}`
        );
    });

    test('14f: Tool.threadCrestOffset must not remain dead unused code in src/', () => {
        const srcFiles = walkFiles(
            path.join(repoRoot, 'src'),
            p => p.endsWith('.js') && !p.includes(`${path.sep}ext${path.sep}`) && existsSync(p)
        );
        let totalOccurrences = 0;
        for (const file of srcFiles) {
            const matches = readFileSync(file, 'utf8').match(/\bthreadCrestOffset\b/g);
            if (matches) {
                totalOccurrences += matches.length;
            }
        }
        assert.ok(
            totalOccurrences === 0 || totalOccurrences > 1,
            `Tool.threadCrestOffset is defined but never called anywhere in src/ (occurrences=${totalOccurrences})`
        );
    });
});

// ===========================================================================
// LOW — Findings #15–#17 (PR Hygiene, Portability, & Documentation Accuracy)
// ===========================================================================

describe('Low — PR Hygiene, Test Portability, & Documentation Accuracy', () => {
    test('15a: test/thread-workspaces must not commit generated .kmz/.png/results.json artifacts', () => {
        const artifacts = walkFiles(
            path.join(repoRoot, 'test', 'thread-workspaces'),
            p => /\.(kmz|png)$/i.test(p) || p.endsWith('results.json')
        );
        assert.equal(
            artifacts.length,
            0,
            `found ${artifacts.length} committed generated artifacts in test/thread-workspaces/`
        );
    });

    test('15b: PR #548 test/thread-workspaces/ and thread docs must not contain hardcoded user home paths', () => {
        // Scope specifically to PR #548's files (excluding pre-existing upstream docs/agents.md).
        const userHomePattern = /\/(home|Users)\/[A-Za-z0-9._-]+\//;
        const candidates = [
            ...walkFiles(path.join(repoRoot, 'test'), p => /\.(mjs|js|md|json)$/i.test(p) && p !== __filename),
            path.join(repoRoot, 'docs', 'refs', 'CAM_THREADING_REFERENCE.md'),
            path.join(repoRoot, 'docs', 'kiri-moto', 'CAM', 'ops.mdx'),
            path.join(repoRoot, 'docs', 'kiri-moto', 'CAM', 'tools.md'),
            path.join(repoRoot, 'docs', 'kiri-moto', 'CAM', 'processOpts.mdx'),
            path.join(repoRoot, 'docs', 'kiri-moto', 'CAM', 'index.md')
        ].filter(file => existsSync(file));
        const hits = [];
        for (const file of candidates) {
            const text = readFileSync(file, 'utf8');
            if (userHomePattern.test(text)) {
                hits.push(path.relative(repoRoot, file));
            }
        }
        assert.deepEqual(
            hits,
            [],
            `found hardcoded local home paths in: ${hits.join(', ')}`
        );
    });

    test('16: test/cam-thread-e2e.mjs must not hardcode /usr/bin/google-chrome-stable without override', () => {
        const e2eSource = readFileSync(path.join(repoRoot, 'test', 'cam-thread-e2e.mjs'), 'utf8');
        const hasEnvOverride = /CHROME_(BIN|PATH)|PUPPETEER_EXECUTABLE_PATH/.test(e2eSource);
        assert.ok(
            !e2eSource.includes('/usr/bin/google-chrome-stable') || hasEnvOverride,
            'test/cam-thread-e2e.mjs hardcodes /usr/bin/google-chrome-stable without an env/fallback override'
        );
    });

    test('17: docs/refs/CAM_THREADING_REFERENCE.md must accurately describe modified files', () => {
        const refDoc = readFileSync(path.join(repoRoot, 'docs', 'refs', 'CAM_THREADING_REFERENCE.md'), 'utf8');
        const staleClaims = [
            { label: 'selected.js cylinder highlighting', pattern: /selected\.js.*cylinder face selection/i },
            { label: 'init-menu.js operation picker', pattern: /init-menu\.js.*operation picker menu/i },
            { label: 'dispatch.js renderSteps/steps', pattern: /dispatch\.js.*preserves `steps`/i },
            { label: 'worker.js patch dispatch', pattern: /worker\.js.*worker dispatch integration for animation patch/i },
            { label: 'index.html Tool Editor inputs', pattern: /index\.html.*threadmill parameter inputs in the Tool Editor/i },
            { label: 'app/dispatch.js renderSteps note', pattern: /app\/dispatch\.js.*updates `renderSteps`/i }
        ];
        const found = staleClaims.filter(c => c.pattern.test(refDoc)).map(c => c.label);
        assert.deepEqual(
            found,
            [],
            `inaccurate descriptions remain in docs/refs/CAM_THREADING_REFERENCE.md: ${found.join('; ')}`
        );
    });
});
