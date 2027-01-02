// Run with: node --experimental-vm-modules test/cam-hole-depth.mjs
// Verifies Slicer.interval() flat bracketing and holes() depth/shadow detection
// against real Widget.shadowAt(), real CAM Slicer, and real manifold-3d geometry.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

globalThis.self = globalThis;
await import('../src/add/array.js');
const { THREE } = await import('../src/add/three.js');
const { util } = await import('../src/geo/base.js');
const { newLine } = await import('../src/geo/line.js');
const { newPoint } = await import('../src/geo/point.js');
const { newPolygon } = await import('../src/geo/polygon.js');
const { polygons: POLY } = await import('../src/geo/polygons.js');
const geoSlicer = await import('../src/geo/slicer.js');
const { newSlice } = await import('../src/kiri/core/slice.js');
const { Tool } = await import('../src/kiri/mode/cam/core/tool.js');
const manifoldFactory = (await import('manifold-3d')).default;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

/**
 * Load an ES module from the repository into a Node VM with explicit dependency stubs.
 *
 * @param {string} relativePath - Repo-relative module path
 * @param {Record<string, object>} mocks - Map of import specifiers to export objects
 * @returns {Promise<object>} Evaluated module namespace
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

// Load real production Widget (with real shadowAt), CAM Slicer, and CAM slice.js holes().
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
    '../../geo/slicer.js': geoSlicer,
});
const slicerMod = await loadVmModule('src/kiri/mode/cam/work/slicer-cam.js', {
    '../../../../geo/base.js': { util },
    '../../../core/codec.js': { decode: stubDecode, decodePointArray: stubDecode },
    '../../../../geo/line.js': { newLine },
    '../../../../geo/point.js': { newPoint },
    '../../../core/slice.js': { newSlice },
    '../../../../geo/polygons.js': { polygons: POLY },
    '../../../../geo/slicer.js': geoSlicer,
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
});

const { Widget } = widgetMod;
const { Slicer: CamSlicer } = slicerMod;
const { holes } = sliceMod;

const manifold = await manifoldFactory();
manifold.setup();
const { Manifold } = manifold;

/**
 * Convert a Manifold solid into an unrolled flat Float32Array of triangle vertices.
 *
 * @param {object} solid - Manifold solid instance
 * @returns {Float32Array} Flat [x, y, z, ...] triangle vertex buffer
 */
function extractFlatVerts(solid) {
    const { vertProperties, triVerts, numProp } = solid.getMesh();
    const verts = new Float32Array(triVerts.length * 3);
    for (let i = 0; i < triVerts.length; i++) {
        const srcOffset = triVerts[i] * numProp;
        verts[i * 3] = vertProperties[srcOffset];
        verts[i * 3 + 1] = vertProperties[srcOffset + 1];
        verts[i * 3 + 2] = vertProperties[srcOffset + 2];
    }
    return verts;
}

/**
 * Build a real Widget instance backed by the given flat triangle vertices so
 * shadowAt() and Slicer operate on authentic mesh geometry.
 *
 * @param {Float32Array} verts - Unrolled triangle vertices
 * @returns {object} Real Widget instance with populated cache and bounds
 */
function makeRealWidget(verts) {
    const widget = new Widget();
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
        box: { d: bounds.max.z - bounds.min.z },
    };
    return widget;
}

function makeSettings(stockHeight = 10) {
    return {
        controller: { units: 'mm' },
        stock: { x: 20, y: 20, z: stockHeight },
        process: { camStockIndexed: false, camZBottom: 0 },
        tools: [
            {
                id: 1,
                number: 1,
                type: 'drill',
                name: 'T1 Drill 2.5mm',
                metric: true,
                flute_diam: 2.5,
                flute_len: 15,
                shaft_diam: 3.175,
                shaft_len: 20,
                taper_tip: 0,
            },
        ],
    };
}

function assertClose(actual, expected, tolerance, message) {
    assert.ok(
        Math.abs(actual - expected) <= tolerance,
        `${message}: expected ${expected} (+/-${tolerance}), got ${actual}`
    );
}

function assertIncludesValue(values, target, label, tolerance = 1e-6) {
    assert.ok(
        values.some(value => Math.abs(value - target) <= tolerance),
        `${label}: expected ${JSON.stringify(values)} to include ${target}`
    );
}

function assertExcludesValue(values, target, label, tolerance = 1e-6) {
    assert.ok(
        values.every(value => Math.abs(value - target) > tolerance),
        `${label}: expected ${JSON.stringify(values)} not to include ${target}`
    );
}

// Helper to run holes() cleanly on a freshly cleared shadow cache.
async function detectHoles(verts, precision, stockHeight = 10) {
    const widget = makeRealWidget(verts);
    const settings = makeSettings(stockHeight);
    const rec = { tool: 1, precision, fromTop: false };
    const detected = await holes(settings, widget, false, rec, () => {});
    return { detected, shadowedDrills: widget.shadowedDrills };
}

// 1. Slicer.interval() flat bracketing (must keep zmin/zmax immutable across loop).
{
    const block = Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
    const bore = Manifold.cylinder(9, 1.25, 1.25, 48, false).translate(0, 0, 2);
    const part = Manifold.difference(block, bore);
    const widget = makeRealWidget(extractFlatVerts(part));
    const slicer = new CamSlicer(widget, { flatoff: 0.001 });

    // Negative offset ascending: opt.flats must emit both z - 0.01 (1.99) and z + 0.01 (2.01),
    // plus 0.01 above Z=0 and 9.99 below Z=10.
    const negAsc = slicer.interval(1, { fit: false, off: -0.01, flats: true });
    assertIncludesValue(negAsc, 1.99, 'ascending off=-0.01 below flat');
    assertIncludesValue(negAsc, 2.01, 'ascending off=-0.01 above flat');
    assertIncludesValue(negAsc, 0.01, 'ascending off=-0.01 above bottom');
    assertIncludesValue(negAsc, 9.99, 'ascending off=-0.01 below top');

    // Positive offset ascending: opt.flats must include 1.99, 2.01, 0.01, 9.99 and exclude -0.01.
    const posAsc = slicer.interval(1, { fit: false, off: 0.01, flats: true });
    assertIncludesValue(posAsc, 1.99, 'ascending off=+0.01 below flat');
    assertIncludesValue(posAsc, 2.01, 'ascending off=+0.01 above flat');
    assertIncludesValue(posAsc, 0.01, 'ascending off=+0.01 above bottom');
    assertIncludesValue(posAsc, 9.99, 'ascending off=+0.01 below top');
    assertExcludesValue(posAsc, -0.01, 'ascending off=+0.01 excludes below min');

    // Negative offset descending: must also emit both 1.99 and 2.01.
    const negDesc = slicer.interval(1, { fit: false, off: -0.01, flats: true, down: true });
    assertIncludesValue(negDesc, 1.99, 'descending off=-0.01 below flat');
    assertIncludesValue(negDesc, 2.01, 'descending off=-0.01 above flat');

    part.delete();
    bore.delete();
    block.delete();
}

// 2. Blind hole on integer flats (Z in [2, 10], Ø2.5 mm, depth 8.0 mm).
{
    const block = Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
    const bore = Manifold.cylinder(9, 1.25, 1.25, 48, false).translate(0, 0, 2);
    const part = Manifold.difference(block, bore);
    const verts = extractFlatVerts(part);

    for (const precision of [1, 0, 2]) {
        const { detected, shadowedDrills } = await detectHoles(verts, precision, 10);
        assert.equal(detected.length, 1, `integer blind hole precision=${precision} count`);
        assertClose(detected[0].z, 10.0, 0.01, `integer blind hole precision=${precision} top Z`);
        assertClose(detected[0].depth, 8.0, 0.01, `integer blind hole precision=${precision} depth`);
        assert.equal(shadowedDrills, false, `integer blind hole precision=${precision} must not self-shadow`);
    }

    part.delete();
    bore.delete();
    block.delete();
}

// 3. Blind hole on fractional/imperial non-0.01-aligned flats (Z in [4.7625, 9.526], depth 4.7635 mm).
{
    const block = Manifold.cube([15, 15, 9.526], false).translate(-7.5, -7.5, 0);
    const bore = Manifold.cylinder(6, 1.25, 1.25, 48, false).translate(0, 0, 4.7625);
    const part = Manifold.difference(block, bore);
    const verts = extractFlatVerts(part);

    for (const precision of [1, 0]) {
        const { detected, shadowedDrills } = await detectHoles(verts, precision, 9.526);
        assert.equal(detected.length, 1, `fractional blind hole precision=${precision} count`);
        assertClose(detected[0].depth, 4.7635, 0.015, `fractional blind hole precision=${precision} depth`);
        assert.equal(shadowedDrills, false, `fractional blind hole precision=${precision} must not self-shadow`);
    }

    part.delete();
    bore.delete();
    block.delete();
}

// 4. Through-hole (Z in [0, 10], Ø2.5 mm, depth 10.0 mm).
{
    const block = Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
    const bore = Manifold.cylinder(12, 1.25, 1.25, 48, false).translate(0, 0, -1);
    const part = Manifold.difference(block, bore);
    const verts = extractFlatVerts(part);

    const { detected, shadowedDrills } = await detectHoles(verts, 1, 10);
    assert.equal(detected.length, 1, 'through-hole count');
    assertClose(detected[0].depth, 10.0, 0.01, 'through-hole depth');
    assert.equal(shadowedDrills, false, 'through-hole must not be shadowed');

    part.delete();
    bore.delete();
    block.delete();
}

// 5a. Truly shadowed hole: bottom-open blind cavity from Z=0 to Z=6 capped by solid to Z=10.
{
    const block = Manifold.cube([15, 15, 10], false).translate(-7.5, -7.5, 0);
    const cavity = Manifold.cylinder(7, 1.25, 1.25, 48, false).translate(0, 0, -1);
    const part = Manifold.difference(block, cavity);
    const verts = extractFlatVerts(part);

    for (const precision of [1, 0]) {
        const { detected, shadowedDrills } = await detectHoles(verts, precision, 10);
        assert.equal(detected.length, 0, `capped underside hole precision=${precision} must be hidden`);
        assert.equal(shadowedDrills, true, `capped underside hole precision=${precision} must set shadowedDrills`);
    }

    part.delete();
    cavity.delete();
    block.delete();
}

// 5b. Truly shadowed hole: L-shaped overhang roof with flat top at Z=6 over hole Z in [0, 5],
// while the tall leg of the block reaches Z=10.
{
    const lowerWing = Manifold.cube([20, 15, 6], false).translate(-10, -7.5, 0);
    const tallLeg = Manifold.cube([6, 15, 10], false).translate(4, -7.5, 0);
    const lBlock = Manifold.union(lowerWing, tallLeg);
    // Cut hole underneath the Z=6 wing (bottom-open from Z=0 to Z=5, roof thickness 1 mm at Z=5..6).
    const underHole = Manifold.cylinder(6, 1.25, 1.25, 48, false).translate(-3, 0, -1);
    const part = Manifold.difference(lBlock, underHole);
    const verts = extractFlatVerts(part);

    for (const precision of [1, 0]) {
        const { detected, shadowedDrills } = await detectHoles(verts, precision, 10);
        assert.equal(detected.length, 0, `mid-height overhang hole precision=${precision} must be hidden`);
        assert.equal(shadowedDrills, true, `mid-height overhang hole precision=${precision} must set shadowedDrills`);
    }

    part.delete();
    underHole.delete();
    lBlock.delete();
    tallLeg.delete();
    lowerWing.delete();
}

console.log('cam-hole-depth: PASS');
