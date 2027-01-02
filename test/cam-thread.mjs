// Run with: node --experimental-vm-modules test/cam-thread.mjs
// End-to-end tests for Kiri:Moto CAM thread milling:
//   1. Thread standards tables, kinematics, stepovers, and feedrate compensation
//   2. Threadmill Tool methods and 2D/strip tooth profile generation
//   3. OpThread.slice() + prepare() + cam_export() (internal, external, multi-form, LH, guards, G2/G3)
//   4. Real manifold-3d WASM tests for anim-thread.js (tools, blind/through/boss patches, helical cuts)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.self = globalThis;
await import('../src/add/array.js');
const { THREE } = await import('../src/add/three.js');
const { util } = await import('../src/geo/base.js');
const { newPoint } = await import('../src/geo/point.js');
const { newPolygon } = await import('../src/geo/polygon.js');
const manifoldFactory = (await import('manifold-3d')).default;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const EPSILON = 1e-3;
function assertClose(actual, expected, message, tol = EPSILON) {
    assert.ok(
        Math.abs(actual - expected) <= tol,
        `${message}: expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`
    );
}

/**
 * Helper to load an ESM source file inside a Node VM with synthetic dependency stubs.
 */
async function loadVmModule(relativePath, mocks) {
    const absPath = path.resolve(repoRoot, relativePath);
    const source = await readFile(absPath, 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: absPath });
    await mod.link(specifier => {
        const exportsObj = mocks[specifier];
        assert.ok(exportsObj, `unexpected import "${specifier}" in ${relativePath}`);
        return new vm.SyntheticModule(Object.keys(exportsObj), function () {
            for (const [key, value] of Object.entries(exportsObj)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

// --- Load real core modules ---
const threads = await import('../src/kiri/mode/cam/core/threads.js');
const { Tool } = await import('../src/kiri/mode/cam/core/tool.js');
const animThread = await import('../src/kiri/mode/cam/work/anim-thread.js');

// Stub minimal CamOp and newSlice for OpThread testing.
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
function mockNewSlice(z) {
    return {
        z,
        camLines: [],
        camTrace: null,
        output() {
            return {
                setLayer() { return this; },
                addPolys() { return this; }
            };
        }
    };
}

// Dynamic map of cylinder definitions indexed by widget.id:faceId.
let cylinderRegistry = new Map();
const opThreadMod = await loadVmModule('src/kiri/mode/cam/work/op-thread.js', {
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon },
    '../../../core/slice.js': { newSlice: mockNewSlice },
    '../core/op.js': { CamOp: MockCamOp },
    '../core/tool.js': { Tool },
    '../core/threads.js': threads,
    './slice.js': {
        cylinder_poly_find(widget, faceId) {
            const entry = cylinderRegistry.get(`${widget.id}:${faceId}`);
            if (!entry) throw `missing cylinder ${widget.id}:${faceId}`;
            return entry;
        }
    }
});
const { OpThread, resolveThreadSpec, buildThreadPassSegments, computeAxialZones } = opThreadMod;

// Load real cam_export from src/kiri/mode/cam/work/export.js.
const exportMod = await loadVmModule('src/kiri/mode/cam/work/export.js', {
    '../../../../geo/base.js': {
        base: {
            config: { gcode_decimals: 3 },
            util: { round: (n, digits) => Number(n.toFixed(digits)) }
        }
    },
    '../../../../moto/license.js': { version: 'test' }
});
const { cam_export } = exportMod;

// =========================================================================
// 1. Thread standards tables, kinematics, stepovers, feed compensation
// =========================================================================
console.log('1) Testing threads.js standards & kinematics...');
{
    const m6 = threads.getThreadPreset('metric', 'M6x1.0');
    assert.ok(m6, 'M6x1.0 preset exists');
    assertClose(m6.major, 6.0, 'M6 major');
    assertClose(m6.pitch, 1.0, 'M6 pitch');
    assertClose(m6.tapDrill, 5.0, 'M6 tap drill');
    assertClose(m6.minorInternal, 6.0 - 2 * 0.5412659, 'M6 internal minor', 1e-3);
    assertClose(m6.minorExternal, 6.0 - 2 * 0.6495191, 'M6 external minor (3/4*H for P/8-flat cutter)', 1e-3);

    const uncQuarter = threads.getThreadPreset('unc', '1/4-20');
    assert.ok(uncQuarter, '1/4-20 UNC preset exists');
    assertClose(uncQuarter.major, 6.35, '1/4-20 major mm', 1e-3);
    assertClose(uncQuarter.pitch, 25.4 / 20, '1/4-20 pitch mm', 1e-3);

    const unfQuarter = threads.getThreadPreset('unf', '1/4-28');
    assert.ok(unfQuarter, '1/4-28 UNF preset exists');
    assertClose(unfQuarter.pitch, 25.4 / 28, '1/4-28 pitch mm', 1e-3);

    const lists = threads.getThreadSelectLists();
    for (const key of ['threadstd', 'threadmetric', 'threadunc', 'threadunf', 'threadhand', 'threaddir', 'threadref', 'threadstep']) {
        assert.ok(Array.isArray(lists[key]) && lists[key].length >= 2, `LISTS.${key} populated`);
    }

    // Verify all 8 combinations of interior/exterior x right/left x climb/conventional.
    const cases = [
        { interior: true,  hand: 'right', direction: 'climb',        clockwise: false, bottomUp: true },
        { interior: true,  hand: 'right', direction: 'conventional', clockwise: true,  bottomUp: false },
        { interior: true,  hand: 'left',  direction: 'climb',        clockwise: false, bottomUp: false },
        { interior: true,  hand: 'left',  direction: 'conventional', clockwise: true,  bottomUp: true },
        { interior: false, hand: 'right', direction: 'climb',        clockwise: true,  bottomUp: false },
        { interior: false, hand: 'right', direction: 'conventional', clockwise: false, bottomUp: true },
        { interior: false, hand: 'left',  direction: 'climb',        clockwise: true,  bottomUp: true },
        { interior: false, hand: 'left',  direction: 'conventional', clockwise: false, bottomUp: false },
    ];
    for (const c of cases) {
        const res = threads.computeThreadKinematics(c);
        assert.equal(res.clockwise, c.clockwise, `clockwise for ${JSON.stringify(c)}`);
        assert.equal(res.bottomUp, c.bottomUp, `bottomUp for ${JSON.stringify(c)}`);
    }

    // Stepovers
    const constArea = threads.computePassFractions(4, 'constant-area');
    assert.equal(constArea.length, 4);
    assertClose(constArea[0], 0.5, 'sqrt(1/4)');
    assertClose(constArea[1], Math.SQRT1_2, 'sqrt(2/4)');
    assertClose(constArea[3], 1.0, 'final pass fraction');

    const equal = threads.computePassFractions(4, 'equal');
    assertClose(equal[0], 0.25, 'equal 1/4');
    assertClose(equal[1], 0.50, 'equal 2/4');
    assertClose(equal[3], 1.0, 'equal 4/4');

    // Centerline feed compensation
    assertClose(
        threads.computeCenterlineFeed(600, { interior: true, targetDiam: 6, toolDiam: 4 }),
        200,
        'internal feed comp (6-4)/6'
    );
    assertClose(
        threads.computeCenterlineFeed(400, { interior: false, targetDiam: 8, toolDiam: 4 }),
        600,
        'external feed comp (8+4)/8'
    );
}

// =========================================================================
// 2. Tool threadmill methods & profile geometry
// =========================================================================
console.log('2) Testing Tool threadmill methods & profile generation...');
const baseTools = [
    {
        id: 1007, number: 8, type: 'threadmill', name: 'thread M6 4mm',
        metric: true, shaft_diam: 6, shaft_len: 15, flute_diam: 4, flute_len: 12,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1009, number: 9, type: 'threadmill', name: 'multi 3T M6x1.0',
        metric: true, shaft_diam: 6, shaft_len: 15, flute_diam: 4, flute_len: 12,
        taper_tip: 0, neck_diam: 2.4, thread_angle: 60, thread_teeth: 3, thread_pitch: 1.0
    },
    {
        id: 1010, number: 10, type: 'threadmill', name: 'imp 1/4-20',
        metric: false, shaft_diam: 0.25, shaft_len: 1, flute_diam: 0.16, flute_len: 0.6,
        taper_tip: 0, neck_diam: 0.1, thread_angle: 60, thread_teeth: 1, thread_pitch: 0
    },
    {
        id: 1000, number: 1, type: 'endmill', name: 'end 6mm',
        metric: true, shaft_diam: 6, shaft_len: 15, flute_diam: 6, flute_len: 15, taper_tip: 0
    }
];
const baseSettings = {
    mode: 'CAM',
    filter: { CAM: 'test' },
    controller: { units: 'mm' },
    stock: { x: 40, y: 40, z: 20, center: { x: 0, y: 0, z: 10 } },
    origin: { x: 0, y: 0, z: 0 },
    tools: baseTools,
    device: {
        spindleMax: 12000, bedWidth: 200, bedDepth: 200, gcodeSpace: true,
        gcodePre: ['G21', 'G90'], gcodePost: ['M5', 'M30'],
        gcodeChange: ['M6 T{tool}'], gcodeSpindle: ['M3 S{speed}']
    },
    process: {
        camFastFeed: 3000, camFastFeedZ: 500, camToolInit: true, camFirstZMax: true,
        camOriginTop: false, outputInvertX: false, outputInvertY: false
    }
};
{
    const single = new Tool(baseSettings, 1007);
    assert.equal(single.isThreadMill(), true);
    assertClose(single.neckDiameter(), 2.4, 'single neck diam');
    assertClose(single.threadTeeth(), 1, 'single teeth');
    assertClose(single.threadPitch(), 0, 'single variable pitch');
    assertClose(single.effectiveThreadPitch(1.0), 1.0, 'single effective pitch override');
    assertClose(single.threadCrestOffset(1.0), 0.5, 'single crest offset');

    const profile = single.generateThreadProfile2D(1.0);
    assert.ok(profile.length >= 8, 'profile has vertices');
    assert.equal(profile[0][0], 0);
    assert.equal(profile[0][1], 0);
    assert.equal(profile[profile.length - 1][0], 0);
    // Verify CCW positive signed area in (r, z).
    let twiceArea = 0;
    for (let i = 0; i < profile.length; i++) {
        const [x1, y1] = profile[i];
        const [x2, y2] = profile[(i + 1) % profile.length];
        twiceArea += (x1 * y2 - x2 * y1);
    }
    assert.ok(twiceArea > 0, `profile must be CCW positive area, got ${twiceArea}`);

    const multi = new Tool(baseSettings, 1009);
    assertClose(multi.threadCuttingLength(), 3.0, 'multi 3T cutting length');
    const strip = multi.generateThreadToothStrip(1.0, 15);
    for (let i = 1; i < strip.length; i++) {
        assert.ok(strip[i][1] > strip[i - 1][1], `strip Z strictly increasing at index ${i}`);
    }

    const imp = new Tool(baseSettings, 1010);
    assertClose(imp.fluteDiameter(), 0.16 * 25.4, 'imperial flute diam in mm');
    assertClose(imp.neckDiameter(), 0.1 * 25.4, 'imperial neck diam in mm');
}

// =========================================================================
// 3. OpThread.slice() + prepare() + cam_export() end-to-end
// =========================================================================
console.log('3) Testing OpThread + export.js end-to-end...');

/**
 * Run OpThread slice + prepare (mimicking prepare.js camOut rules) + cam_export.
 */
async function runThreadPipeline(op, cylinders, { arcEnabled = true, invertX = false, invertY = false } = {}) {
    cylinderRegistry = new Map();
    const widget = { id: 'w1' };
    op.cylinders = { w1: cylinders.map(c => c.face) };
    for (const cyl of cylinders) {
        cylinderRegistry.set(`w1:${cyl.face}`, {
            faces: [cyl.face],
            zmin: cyl.zmin,
            zmax: cyl.zmax,
            diam: cyl.diam,
            center: newPoint(cyl.cx, cyl.cy, (cyl.zmin + cyl.zmax) / 2),
            interior: cyl.interior
        });
    }

    const alerts = [];
    const slices = [];
    const state = {
        settings: {
            ...baseSettings,
            process: { ...baseSettings.process, outputInvertX: invertX, outputInvertY: invertY }
        },
        widget,
        color: 0xff0000,
        alerts,
        alert(msg) { alerts.push(msg); },
        addSlices(s) { slices.push(s); },
        updateToolDiams() {}
    };

    const instance = new OpThread(state, op);
    await instance.slice(() => {});

    const tool = new Tool(state.settings, op.tool);
    const layer = [];
    layer.mode = op;
    layer.spindle = op.spindle || 1000;
    const output = [layer];
    let printPoint = newPoint(0, 0, 25);
    let activeTool = tool;
    let currentFeed = op.feed || 400;
    let currentPlunge = op.rate || 200;

    const ops = {
        arcEnabled,
        printPoint,
        zSafe: 25,
        clearTravelBounds() {},
        newLayer() {},
        setNextIsMove() {},
        setTool(toolId, feed, plunge) {
            activeTool = new Tool(state.settings, toolId);
            currentFeed = feed;
            currentPlunge = plunge;
        },
        camOut(point, emit = 1, opts = {}) {
            const rate = opts.feed ?? currentFeed;
            // Mirror prepare.js plunge safety check (skip for helical or G2/G3/-1).
            const dz = point.z - printPoint.z;
            let outEmit = emit;
            let outRate = rate;
            if (dz < 0 && !opts.helical && emit !== 2 && emit !== 3 && emit !== -1) {
                outEmit = 1;
                outRate = currentPlunge;
            }
            layer.push({
                point: point.clone(),
                emit: Number(outEmit),
                speed: outRate,
                tool: activeTool,
                center: opts.center ? opts.center.clone() : undefined,
                helical: opts.helical,
                thread: opts.thread
            });
            printPoint = point.clone();
            return point;
        }
    };

    await instance.prepare(ops, () => {});

    const gcodeChunks = [];
    const print = {
        widgets: [widget],
        settings: state.settings,
        output,
        constReplace: line => line
    };
    cam_export(print, chunk => {
        if (typeof chunk === 'string') gcodeChunks.push(chunk);
    });
    const gcode = gcodeChunks.join('\n');
    return { instance, alerts, slices, layer, gcode };
}

// 3a. Internal blind M6x1.0 (RH climb -> CCW G3 bottom-up, 2 passes + 1 spring, bottomClear=0.5)
{
    const res = await runThreadPipeline({
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M6x1.0',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 2, stepMode: 'constant-area', springPasses: 1,
        fromTop: false, topOffset: 0, threadDepth: 0, bottomClear: 0.5, thru: 0,
        spindle: 2000, feed: 600, rate: 200, feedComp: true, allowAnyTool: false
    }, [{ face: 10, cx: 5, cy: 5, diam: 5.0, zmin: 10, zmax: 16, interior: true }], { arcEnabled: true });

    assert.equal(res.alerts.length, 0, `unexpected alerts: ${res.alerts.join('; ')}`);
    assert.equal(res.instance.threadJobs.length, 1);
    const job = res.instance.threadJobs[0];
    assert.equal(job.clockwise, false, 'internal RH climb is CCW');
    assert.equal(job.bottomUp, true, 'internal RH climb is bottom-up');
    assert.equal(job.passes.length, 3, '2 cutting passes + 1 spring pass');

    // Bottom clearance strictly honored across every emitted point.
    for (const rec of res.layer) {
        if (rec.thread) {
            assert.ok(rec.point.z >= 10.5 - 1e-4, `blind hole Z=${rec.point.z} violated bottomClear 10.5`);
        }
    }

    // Check G-code: G3 arcs present, zero G1 with I/J, centerline feedrate = 200.
    const lines = res.gcode.split(/\r?\n/);
    const g3Lines = lines.filter(l => l.startsWith('G3 '));
    const g1WithIJ = lines.filter(l => l.startsWith('G1 ') && (l.includes(' I') || l.includes(' J')));
    assert.ok(g3Lines.length >= 6, `expected G3 helical lines, got ${g3Lines.length}`);
    assert.equal(g1WithIJ.length, 0, 'G1 must never carry I/J');
    assert.ok(g3Lines.every(l => l.includes('I') && l.includes('J')), 'every G3 has I and J');
    assert.ok(g3Lines.some(l => l.includes('F200')), `expected centerline feed F200 in G3: ${g3Lines[0]}`);

    // Fallback when camArcEnabled is false: pure G1, zero G2/G3.
    const linear = await runThreadPipeline({
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M6x1.0',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, stepMode: 'constant-area', springPasses: 0,
        fromTop: false, topOffset: 0, threadDepth: 0, bottomClear: 0.5, thru: 0,
        spindle: 2000, feed: 600, rate: 200, feedComp: true, allowAnyTool: false
    }, [{ face: 10, cx: 5, cy: 5, diam: 5.0, zmin: 10, zmax: 16, interior: true }], { arcEnabled: false });
    const linearLines = linear.gcode.split(/\r?\n/);
    assert.equal(linearLines.filter(l => l.startsWith('G2 ') || l.startsWith('G3 ')).length, 0, 'no G2/G3 when arcs off');
    assert.ok(linearLines.filter(l => l.startsWith('G1 ')).length > 20, 'linearized G1 points emitted');
}

// 3b. External boss M8x1.25 (RH climb -> CW G2 top-down with negative dz preserved!)
{
    const res = await runThreadPipeline({
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M8x1.25',
        refDiam: 'major', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 2, stepMode: 'constant-area', springPasses: 0,
        fromTop: false, topOffset: 0, threadDepth: 0, bottomClear: 0, thru: 0,
        spindle: 2000, feed: 400, rate: 150, feedComp: true, allowAnyTool: false
    }, [{ face: 20, cx: -6, cy: 4, diam: 8.0, zmin: 10, zmax: 18, interior: false }], { arcEnabled: true });

    assert.equal(res.alerts.length, 0, `unexpected alerts: ${res.alerts.join('; ')}`);
    const job = res.instance.threadJobs[0];
    assert.equal(job.clockwise, true, 'external RH climb is CW');
    assert.equal(job.bottomUp, false, 'external RH climb is top-down');

    // Verify external lead-in is opposite winding (CCW G3) to CW G2 cutting helix.
    const leadIn = job.passes[0].segments.find(s => s.kind === 'lead-in');
    const helix0 = job.passes[0].segments.find(s => s.kind === 'helix');
    assert.equal(leadIn.clockwise, false, 'external lead-in must be CCW for CW helix tangency');
    assert.equal(helix0.clockwise, true);
    // Verify approach clears the boss OD + tool radius.
    assert.ok(job.passes[0].approach.x > -6 + 4.0 + 2.0, 'external approach clears boss OD + tool radius');

    // Verify negative dz G2 helical moves are NOT downgraded to G1 or clamped to plungeRate 150!
    const g2Lines = res.gcode.split(/\r?\n/).filter(l => l.startsWith('G2 '));
    assert.ok(g2Lines.length >= 6, `expected G2 helical lines for external RH climb, got ${g2Lines.length}`);
    // External feed compensation scales UP: minorExternal ~ 6.466 -> feed > 450
    // (emitted modally on the G3 lead-in arc immediately preceding the G2 helix).
    const fMatch = res.gcode.match(/G[23] .*F([\d.]+)/);
    assert.ok(fMatch && parseFloat(fMatch[1]) > 450, `expected upscaled external feed > 450, got ${fMatch?.[0]}\n${res.gcode}`);

    // Verify axis inversion flips G2 -> G3 on invertX alone.
    const inv = await runThreadPipeline({
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M8x1.25',
        refDiam: 'major', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, stepMode: 'constant-area', springPasses: 0,
        fromTop: false, topOffset: 0, threadDepth: 0, bottomClear: 0, thru: 0,
        spindle: 2000, feed: 400, rate: 150, feedComp: false, allowAnyTool: false
    }, [{ face: 20, cx: -6, cy: 4, diam: 8.0, zmin: 10, zmax: 18, interior: false }], { arcEnabled: true, invertX: true });
    const invG3 = inv.gcode.split(/\r?\n/).filter(l => l.startsWith('G3 '));
    assert.ok(invG3.length >= 6, 'single-axis X inversion flips helical G2 -> G3');
}

// 3c. Multi-form axial zones (1 turn when <= teeth * pitch; phased zones when deeper)
{
    const shallow = computeAxialZones({ zFloor: 10, zCeiling: 12.8, pitch: 1.0, teeth: 3, bottomUp: true });
    assert.equal(shallow.length, 1, 'shallow multi-form thread uses 1 turn');
    assertClose(shallow[0].zHelixEnd - shallow[0].zHelixStart, 1.0, 'multi-form turn advances exactly 1 pitch');

    const deep = computeAxialZones({ zFloor: 10, zCeiling: 17.0, pitch: 1.0, teeth: 3, bottomUp: true });
    assert.ok(deep.length >= 2, 'deep multi-form thread splits into phased zones');
    const phaseDiff = deep[1].zHelixStart - deep[0].zHelixStart;
    assertClose(phaseDiff, 2.0, 'phased zones step by integer (teeth - 1) * pitch');
}

// 3d. Safety guards: oversized tool, multi-form pitch mismatch, non-threadmill
{
    const oversized = await runThreadPipeline({
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M4x0.7',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, springPasses: 0, allowAnyTool: false
    }, [{ face: 1, cx: 0, cy: 0, diam: 3.3, zmin: 10, zmax: 16, interior: true }]);
    assert.equal(oversized.instance.threadJobs.length, 0, 'oversized tool skipped');
    assert.ok(oversized.alerts.some(a => a.includes('does not fit')), 'oversized alert emitted');

    const mismatch = await runThreadPipeline({
        type: 'thread', tool: 1009, standard: 'metric', metricPreset: 'M8x1.25',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, springPasses: 0, allowAnyTool: false
    }, [{ face: 1, cx: 0, cy: 0, diam: 6.8, zmin: 10, zmax: 16, interior: true }]);
    assert.equal(mismatch.instance.threadJobs.length, 0, 'multi-form pitch mismatch skipped');
    assert.ok(mismatch.alerts.some(a => a.includes('mismatches')), 'pitch mismatch alert emitted');

    const wrongTool = await runThreadPipeline({
        type: 'thread', tool: 1000, standard: 'metric', metricPreset: 'M8x1.25',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, springPasses: 0, allowAnyTool: false
    }, [{ face: 1, cx: 0, cy: 0, diam: 6.8, zmin: 10, zmax: 16, interior: true }]);
    assert.equal(wrongTool.instance.threadJobs.length, 0, 'non-threadmill blocked by default');

    const allowed = await runThreadPipeline({
        type: 'thread', tool: 1000, standard: 'metric', metricPreset: 'M8x1.25',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, springPasses: 0, allowAnyTool: true
    }, [{ face: 1, cx: 0, cy: 0, diam: 6.8, zmin: 10, zmax: 16, interior: true }]);
    assert.equal(allowed.instance.threadJobs.length, 1, 'non-threadmill allowed with override');
}

// =========================================================================
// 4. Real manifold-3d WASM tests for anim-thread.js
// =========================================================================
console.log('4) Testing anim-thread.js with real manifold-3d WASM...');
const Instance = await manifoldFactory({
    locateFile: () => path.resolve(repoRoot, 'src/wasm/manifold.wasm')
});
Instance.setup();

{
    const singleTool = new Tool(baseSettings, 1007);
    const multiTool = new Tool(baseSettings, 1009);
    const endTool = new Tool(baseSettings, 1000);

    // 4a. Watertight tool manifolds with tip at z = 0
    for (const [label, t, p] of [['single', singleTool, 1.0], ['multi', multiTool, 1.0], ['endmill', endTool, 0]]) {
        const m = animThread.buildToolManifold(Instance, t, p, 24);
        assert.equal(m.status(), 'NoError', `${label} tool manifold valid`);
        const bb = m.boundingBox();
        assertClose(bb.min[2], 0, `${label} tool tip at z = 0`, 1e-2);
        assert.ok(m.volume() > 0, `${label} tool positive volume`);
        m.delete();
    }

    // Helper: build a synthetic anim-2d heightmap grid centered at (0, 0) with z in [0, stockZ].
    const makeGrid = (stepsX, stepsY, size, heightFn) => {
        const step = size.x / stepsX;
        const pos = new Float32Array(stepsX * stepsY * 3);
        const ind = [];
        const ox = size.x / 2;
        const oy = size.y / 2;
        for (let x = 0, ai = 0; x < stepsX; x++) {
            for (let y = 0; y < stepsY; y++) {
                const px = pos[ai++] = x * step - ox + step / 2;
                const py = pos[ai++] = y * step - oy + step / 2;
                pos[ai++] = heightFn(px, py);
                if (x > 0 && y > 0) {
                    const v0 = stepsY * (x - 1) + y - 1;
                    const v1 = stepsY * x + y - 1;
                    const v2 = stepsY * x + y;
                    const v3 = stepsY * (x - 1) + y;
                    ind.push(v0, v1, v2, v0, v2, v3);
                }
            }
        }
        return { grid: pos, gridInd: new Uint32Array(ind), gridX: stepsX, gridY: stepsY, rez: step };
    };

    // 4b. Through-hole patch opens cleanly at z = 0!
    const stock = { x: 20, y: 20, z: 10, center: { x: 0, y: 0, z: 5 } };
    const thruMap = makeGrid(40, 40, stock, (x, y) => Math.hypot(x, y) <= 2.5 ? 0 : 10);
    const thruPatch = animThread.buildHeightmapPatchManifold(Instance, {
        ...thruMap, stock, gx0: 10, gx1: 30, gy0: 10, gy1: 30
    });
    assert.equal(thruPatch.status(), 'NoError', 'through-hole patch watertight');
    // Subtract a tiny cylinder down the center: volume removed must be 0 if truly open!
    const probe = Instance.Manifold.cylinder(12, 1.5, 1.5, 16, false).translate(0, 0, -1);
    const overlap = Instance.Manifold.intersection(thruPatch, probe);
    assertClose(overlap.volume(), 0, 'through-hole bore is cleanly open through z=0', 1e-2);
    overlap.delete();
    probe.delete();
    thruPatch.delete();

    // 4c. Internal blind M6x1.0 helical subtraction cuts real threads at exact pitch spacing!
    const blindMap = makeGrid(40, 40, stock, (x, y) => Math.hypot(x, y) <= 2.5 ? 2 : 10);
    const manager = new animThread.ThreadPatchManager(Instance, {
        gridX: blindMap.gridX, gridY: blindMap.gridY, rez: blindMap.rez,
        stock, center: { x: 0, y: 0, z: 0 }
    });
    const passData = buildThreadPassSegments({
        featureId: 'w1:10', centerX: 0, centerY: 0, interior: true,
        wallRadius: 2.5, cutRadius: 3.0, targetRadius: 3.0, pathRadius: 1.0,
        clearRadius: 0, pitch: 1.0,
        zApproach: 2.5, zHelixStart: 2.75, zHelixEnd: 8.75, zExit: 9.0,
        clockwise: false, bottomUp: true, startAngle: 0
    });
    const syntheticPath = passData.segments
        .filter(s => s.kind === 'helix')
        .map(s => ({ point: s.end, tool: 1007, thread: s.thread }));
    const patches = manager.planPatches(syntheticPath, id => new Tool(baseSettings, id));
    assert.equal(patches.length, 1, 'planned 1 merged patch');

    const messages = [];
    const send = { data(msg) { messages.push(msg); } };
    manager.activatePatch(patches[0], blindMap.grid, blindMap.gridInd, send);
    const initialVol = patches[0].mesh.volume();
    assert.ok(messages.some(m => m.mesh_index_update), 'emitted heightmap cutout update');
    assert.ok(messages.some(m => m.mesh_add?.id === patches[0].id), 'emitted patch mesh_add');

    for (const seg of passData.segments.filter(s => s.kind === 'helix')) {
        manager.queueHelicalCut(patches[0], singleTool, seg.thread, 1.0);
    }
    manager.flushUpdates(send);
    assert.equal(patches[0].mesh.status(), 'NoError', 'threaded internal patch watertight');
    const threadedVol = patches[0].mesh.volume();
    assert.ok(threadedVol < initialVol - 1.0, `internal thread cut material: ${initialVol.toFixed(2)} -> ${threadedVol.toFixed(2)}`);

    // Verify helical undercut grooves along +X wall (x in [2.5, 3.0], z in [3.2, 8.2])
    // by checking solid intersection volume at alternating crest/root elevations.
    const sampleRing = (zCenter) => {
        const ring = Instance.Manifold.cube([0.6, 0.3, 0.12], true).translate(2.75, 0, zCenter);
        const hit = Instance.Manifold.intersection(patches[0].mesh, ring);
        const vol = hit.volume();
        hit.delete();
        ring.delete();
        return vol;
    };
    const rootSamples = [];
    const crestSamples = [];
    for (let k = 0; k < 4; k++) {
        // Tooth crest at baseZ + 0.5 -> cuts deepest (smallest remaining material)
        rootSamples.push(sampleRing(3.75 + k * 1.0 + 0.5));
        // Uncut land halfway between crests -> largest remaining material
        crestSamples.push(sampleRing(3.75 + k * 1.0 + 0.0));
    }
    const avgRootMaterial = rootSamples.reduce((a, b) => a + b, 0) / rootSamples.length;
    const avgCrestMaterial = crestSamples.reduce((a, b) => a + b, 0) / crestSamples.length;
    assert.ok(
        avgCrestMaterial > avgRootMaterial * 1.5,
        `expected periodic thread ridges/grooves: crest=${avgCrestMaterial.toFixed(5)} vs groove=${avgRootMaterial.toFixed(5)}`
    );

    // 4d. Post-thread non-thread tool subtraction on active patch
    const beforePost = patches[0].mesh.volume();
    manager.handlePostThreadCut(endTool, { x: 0, y: 0, z: 7.0 });
    manager.flushUpdates(send);
    const afterPost = patches[0].mesh.volume();
    assert.ok(afterPost < beforePost - 5.0, `post-thread endmill cut active patch: ${beforePost.toFixed(2)} -> ${afterPost.toFixed(2)}`);
    manager.dispose();

    // 4e. External boss M8x1.25 helical thread subtraction
    const bossMap = makeGrid(40, 40, stock, (x, y) => Math.hypot(x, y) <= 4.0 ? 10 : 2);
    const bossManager = new animThread.ThreadPatchManager(Instance, {
        gridX: bossMap.gridX, gridY: bossMap.gridY, rez: bossMap.rez,
        stock, center: { x: 0, y: 0, z: 0 }
    });
    const bossPass = buildThreadPassSegments({
        featureId: 'w1:20', centerX: 0, centerY: 0, interior: false,
        wallRadius: 4.0, cutRadius: 3.233, targetRadius: 3.233, pathRadius: 5.233,
        clearRadius: 7.25, pitch: 1.25,
        zApproach: 9.5, zHelixStart: 9.2, zHelixEnd: 3.2, zExit: 2.9,
        clockwise: true, bottomUp: false, startAngle: 0
    });
    const bossPath = bossPass.segments
        .filter(s => s.kind === 'helix')
        .map(s => ({ point: s.end, tool: 1007, thread: s.thread }));
    const bossPatches = bossManager.planPatches(bossPath, id => new Tool(baseSettings, id));
    bossManager.activatePatch(bossPatches[0], bossMap.grid, bossMap.gridInd, send);
    const bossVol0 = bossPatches[0].mesh.volume();
    for (const seg of bossPass.segments.filter(s => s.kind === 'helix')) {
        bossManager.queueHelicalCut(bossPatches[0], singleTool, seg.thread, 1.25);
    }
    bossManager.flushUpdates(send);
    assert.equal(bossPatches[0].mesh.status(), 'NoError', 'threaded external boss patch watertight');
    const bossVol1 = bossPatches[0].mesh.volume();
    assert.ok(bossVol1 < bossVol0 - 2.0, `external boss thread cut material: ${bossVol0.toFixed(2)} -> ${bossVol1.toFixed(2)}`);
    bossManager.dispose();
}

// =========================================================================
// 5. Descriptor inputs, legacy compatibility, and slice-based detection
// =========================================================================
console.log('5) Testing OpThread descriptor objects & thread_cylinders()...');
{
    // 5a. OpThread accepts slice-based descriptor objects (skipping selected=false)
    // without calling cylinder_poly_find, and still accepts legacy face IDs.
    cylinderRegistry = new Map();
    const widget = { id: 'w_desc' };
    const descAlerts = [];
    const state = {
        settings: baseSettings,
        widget,
        color: 0x00ff00,
        alerts: descAlerts,
        alert(msg) { descAlerts.push(msg); },
        addSlices() {},
        updateToolDiams() {}
    };
    const descOp = {
        type: 'thread', tool: 1007, standard: 'metric', metricPreset: 'M6x1.0',
        refDiam: 'minor', pitchOffset: 0, hand: 'right', direction: 'climb',
        passes: 1, stepMode: 'constant-area', springPasses: 0,
        fromTop: false, topOffset: 0, threadDepth: 0, bottomClear: 0.5, thru: 0,
        spindle: 2000, feed: 600, rate: 200, feedComp: true, allowAnyTool: false,
        cylinders: {
            w_desc: [
                { x: -10, y: 0, z: 14, depth: 10, diam: 5.0, area: Math.PI * 6.25, interior: true, selected: true },
                { x: 0, y: 0, z: 14, depth: 10, diam: 5.0, area: Math.PI * 6.25, interior: true, selected: false },
                { x: 10, y: 0, z: 14, depth: 10, diam: 8.0, area: Math.PI * 16, interior: false, selected: true }
            ]
        }
    };
    const opInst = new OpThread(state, descOp);
    await opInst.slice(() => {});
    // Note: M8 external boss skips against M6 preset tolerance (PR #548 preset guard),
    // so check M6 internal hole succeeds and selected=false descriptor is ignored.
    assert.equal(opInst.threadJobs.length, 1, 'only selected matching M6 internal descriptor generates a job');
    assert.equal(opInst.threadJobs[0].interior, true);

    // 5b. Real slice-based thread_cylinders() tests using cam_slicer + manifold-3d
    const { newLine } = await import('../src/geo/line.js');
    const { polygons: POLY } = await import('../src/geo/polygons.js');
    const geoSlicer = await import('../src/geo/slicer.js');
    const { newSlice } = await import('../src/kiri/core/slice.js');
    const slicerMod = await loadVmModule('src/kiri/mode/cam/work/slicer-cam.js', {
        '../../../../geo/base.js': { util },
        '../../../core/codec.js': { decode: x => x, decodePointArray: x => x },
        '../../../../geo/line.js': { newLine },
        '../../../../geo/point.js': { newPoint },
        '../../../core/slice.js': { newSlice },
        '../../../../geo/polygons.js': { polygons: POLY },
        '../../../../geo/slicer.js': geoSlicer
    });
    const sliceMod = await loadVmModule('src/kiri/mode/cam/work/slice.js', {
        './init-work.js': { CAM: { surface_prep() {} } },
        '../../../../geo/line.js': { newLine },
        '../../../../geo/point.js': { newPoint },
        '../../../../geo/polygon.js': { newPolygon },
        '../core/ops.js': { ops: {} },
        '../../../../geo/polygons.js': { polygons: POLY },
        '../../../core/slice.js': { setSliceTracker() {} },
        './slicer-cam.js': { Slicer: slicerMod.Slicer },
        '../core/tool.js': { Tool },
        '../../../../geo/base.js': { util },
        '../core/vars.js': { resolveOpsForRun: ops => ops }
    });

    const extractFlatVerts = (solid) => {
        const raw = solid.getMesh();
        const { vertProperties, triVerts, numProp } = raw;
        const out = new Float32Array(triVerts.length * 3);
        for (let i = 0; i < triVerts.length; i++) {
            const vi = triVerts[i] * numProp;
            out[i * 3] = vertProperties[vi];
            out[i * 3 + 1] = vertProperties[vi + 1];
            out[i * 3 + 2] = vertProperties[vi + 2];
        }
        return out;
    };
    const makeShimWidget = (verts) => ({
        getGeoVertices: () => verts,
        async shadowAt() { return []; },
        track: { top: 14, indexed: false, indexRad: 0, box: { d: 14 } }
    });

    // Imperfect hole-wall mesh: perturb intermediate Z rings slightly (simulating CAD tessellation
    // where triangles span 3 distinct Z values and |normal.z| ~ 0.02, breaking findCylinderSurface).
    {
        const block = Instance.Manifold.cube([24, 24, 14], true).translate(0, 0, 7);
        const bore = Instance.Manifold.cylinder(11, 2.5, 2.5, 48, false).translate(0, 0, 4);
        const part = Instance.Manifold.difference(block, bore).refine(3);
        const verts = extractFlatVerts(part);
        for (let i = 0; i < verts.length; i += 3) {
            const x = verts[i], y = verts[i + 1], z = verts[i + 2];
            const r = Math.hypot(x, y);
            if (Math.abs(r - 2.5) < 0.05 && z > 4.5 && z < 13.5) {
                const angle = Math.atan2(y, x);
                verts[i + 2] = z + 0.06 * Math.sin(angle * 3);
                const radialScale = (2.5 + 0.004 * Math.cos(angle * 5)) / r;
                verts[i] = x * radialScale;
                verts[i + 1] = y * radialScale;
            }
        }
        const detected = await sliceMod.thread_cylinders(baseSettings, makeShimWidget(verts), { precision: 1 });
        const hole = detected.find(c => c.interior && Math.abs(c.diam - 5.0) < 0.15);
        assert.ok(hole, `expected imperfect Ø5.0 hole to be detected, got: ${JSON.stringify(detected)}`);
        assertClose(hole.diam, 5.0, 'imperfect hole diam', 0.1);
        assertClose(hole.z, 14.0, 'imperfect hole top Z', 0.05);
        assertClose(hole.depth, 10.0, 'imperfect hole depth', 0.15);
        bore.delete(); block.delete(); part.delete();
    }

    // Stepped counterbore with shallow chamfer mouth (wafer < 0.1 mm must be filtered out).
    {
        const block = Instance.Manifold.cube([26, 26, 14], true).translate(0, 0, 7);
        const cbore = Instance.Manifold.cylinder(4.5, 5.0, 5.0, 48, false).translate(0, 0, 10);
        const bore = Instance.Manifold.cylinder(9.0, 2.5, 2.5, 48, false).translate(0, 0, 2);
        const chamfer = Instance.Manifold.cylinder(0.6, 5.0, 5.6, 48, false).translate(0, 0, 13.45);
        const part = Instance.Manifold.difference(Instance.Manifold.difference(Instance.Manifold.difference(block, cbore), bore), chamfer);
        const detected = await sliceMod.thread_cylinders(baseSettings, makeShimWidget(extractFlatVerts(part)), { precision: 1 });
        assert.ok(detected.every(c => c.depth >= 0.1), `wafer leaked into detected cylinders: ${JSON.stringify(detected)}`);
        const upper = detected.find(c => c.interior && Math.abs(c.diam - 10.0) < 0.25);
        const lower = detected.find(c => c.interior && Math.abs(c.diam - 5.0) < 0.2);
        assert.ok(upper && lower, `expected both counterbore and bore, got: ${JSON.stringify(detected)}`);
        assert.ok(upper.z > lower.z + 2.0, 'counterbore sits above lower bore');
        block.delete(); cbore.delete(); bore.delete(); chamfer.delete(); part.delete();
    }

    // Concentric hollow boss (internal Ø5.0 hole inside external Ø10.0 boss on a base plate).
    {
        const plate = Instance.Manifold.cube([30, 30, 4], true).translate(0, 0, 2);
        const boss = Instance.Manifold.cylinder(10, 5.0, 5.0, 48, false).translate(0, 0, 4);
        const bore = Instance.Manifold.cylinder(12, 2.5, 2.5, 48, false).translate(0, 0, 3);
        const part = Instance.Manifold.difference(Instance.Manifold.union(plate, boss), bore);
        const detected = await sliceMod.thread_cylinders(baseSettings, makeShimWidget(extractFlatVerts(part)), { precision: 1 });
        const inner = detected.find(c => c.interior && Math.abs(c.diam - 5.0) < 0.2);
        const outer = detected.find(c => !c.interior && Math.abs(c.diam - 10.0) < 0.25);
        assert.ok(inner && outer, `expected separate internal hole and external boss, got: ${JSON.stringify(detected)}`);
        assertClose(outer.depth, 10.0, 'external boss height', 0.15);
        assertClose(inner.z, 14.0, 'hollow boss bore top Z', 0.05);
        plate.delete(); boss.delete(); bore.delete(); part.delete();
    }

    // Real Widget.shadowAt() regression tests for blind-hole depth and overhang shadowing.
    // Stub codec.decode because importing core/codec.js starts a background timer that keeps Node alive.
    const stubDecode = x => x;
    const widgetMod = await loadVmModule('src/kiri/core/widget.js', {
        '../core/codec.js': { decode: stubDecode },
        '../../mesh/util.js': { util: {} },
        '../../mesh/tool.js': { tool: {} },
        '../../geo/points.js': { verticesToPoints: () => [] },
        '../../geo/point.js': { newPoint },
        '../../geo/polygon.js': { newPolygon },
        '../../geo/polygons.js': { polygons: POLY },
        '../../geo/slicer.js': geoSlicer
    });
    const makeRealShadowWidget = (verts) => {
        const widget = new widgetMod.Widget();
        widget.cache = {};
        widget.getGeoVertices = () => verts;
        const bounds = new THREE.Box3();
        for (let i = 0; i < verts.length; i += 3) {
            bounds.expandByPoint(new THREE.Vector3(verts[i], verts[i + 1], verts[i + 2]));
        }
        widget.getBoundingBox = () => bounds;
        widget.track = {
            top: bounds.max.z,
            indexed: false,
            indexRad: 0,
            box: { d: bounds.max.z - bounds.min.z }
        };
        return widget;
    };

    // Blind hole on integer flats (Z in [2, 10], Ø2.5 mm, depth 8.0 mm) with real shadowAt().
    {
        const block = Instance.Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
        const bore = Instance.Manifold.cylinder(9, 1.25, 1.25, 48, false).translate(0, 0, 2);
        const part = Instance.Manifold.difference(block, bore);
        const verts = extractFlatVerts(part);
        for (const precision of [1, 0]) {
            const widget = makeRealShadowWidget(verts);
            const detected = await sliceMod.thread_cylinders(baseSettings, widget, { precision });
            const hole = detected.find(c => c.interior && Math.abs(c.diam - 2.5) < 0.1);
            assert.ok(hole, `real-shadow integer blind hole precision=${precision}: ${JSON.stringify(detected)}`);
            assertClose(hole.diam, 2.5, `real-shadow integer blind hole diam precision=${precision}`, 0.1);
            assertClose(hole.z, 10.0, `real-shadow integer blind hole top Z precision=${precision}`, 0.01);
            assertClose(hole.depth, 8.0, `real-shadow integer blind hole depth precision=${precision}`, 0.01);
            assert.equal(hole.interior, true);
            assert.equal(widget.shadowedThreadCylinders, false, `integer blind hole precision=${precision} must not self-shadow`);
        }
        part.delete(); bore.delete(); block.delete();
    }

    // Blind hole on fractional/imperial non-0.01-aligned flats (Z in [4.7625, 9.526], depth 4.7635 mm).
    {
        const block = Instance.Manifold.cube([15, 15, 9.526], false).translate(-7.5, -7.5, 0);
        const bore = Instance.Manifold.cylinder(6, 1.25, 1.25, 48, false).translate(0, 0, 4.7625);
        const part = Instance.Manifold.difference(block, bore);
        const verts = extractFlatVerts(part);
        for (const precision of [1, 0]) {
            const widget = makeRealShadowWidget(verts);
            const detected = await sliceMod.thread_cylinders(baseSettings, widget, { precision });
            const hole = detected.find(c => c.interior && Math.abs(c.diam - 2.5) < 0.1);
            assert.ok(hole, `real-shadow fractional blind hole precision=${precision}: ${JSON.stringify(detected)}`);
            assertClose(hole.depth, 4.7635, `real-shadow fractional blind hole depth precision=${precision}`, 0.015);
            assert.equal(widget.shadowedThreadCylinders, false, `fractional blind hole precision=${precision} must not self-shadow`);
        }
        part.delete(); bore.delete(); block.delete();
    }

    // Truly shadowed underside blind hole (bottom-open cavity Z in [0, 6] capped to Z=10).
    {
        const block = Instance.Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
        const cavity = Instance.Manifold.cylinder(7, 1.25, 1.25, 48, false).translate(0, 0, -1);
        const part = Instance.Manifold.difference(block, cavity);
        const verts = extractFlatVerts(part);
        for (const precision of [1, 0]) {
            const widget = makeRealShadowWidget(verts);
            const detected = await sliceMod.thread_cylinders(baseSettings, widget, { precision });
            assert.equal(detected.length, 0, `capped underside cavity precision=${precision} must be shadowed: ${JSON.stringify(detected)}`);
            assert.equal(widget.shadowedThreadCylinders, true, `capped underside cavity precision=${precision} must set shadowedThreadCylinders`);
        }
        part.delete(); cavity.delete(); block.delete();
    }
}

console.log('ALL THREADING TESTS PASSED!');
