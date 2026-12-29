// Run with: node --experimental-vm-modules test/cam-variables.mjs
// Verifies the CAM variables/expression engine, gcode/last_tool rules, declarative filter box,
// op resolution, and end-to-end cam_export {vars} / gcodeOp / {op_vars} emission.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

import {
    FILTER_OPS,
    OP_FIELD_META,
    SCRIPT_OP_FIELDS,
    TOOL_BEARING_OPS,
    analyzeGCodeLines,
    evalExportVarsForOp,
    evalOpNumeric,
    evaluateFilter,
    evaluateOpField,
    exportVarsToJSON,
    formatGlobalVarsComment,
    formatOpVarsComment,
    getPrecedingToolId,
    getToolProps,
    getUnitScale,
    getUsedVariableNames,
    mergeVars,
    parsePlainOpInput,
    parseVarsFromJSON,
    resolveOpsForRun,
    validateOp,
    validateVarTable,
} from '../src/kiri/mode/cam/core/vars.js';

function approx(actual, expected, eps = 1e-6, label = '') {
    assert.ok(
        Math.abs(actual - expected) <= eps,
        `${label ? label + ': ' : ''}expected ${expected}, got ${actual}`
    );
}

function makeSettings({ units = 'mm', camVars = [], ops = [], device = {}, tools } = {}) {
    return {
        mode: 'CAM',
        controller: { units },
        filter: { CAM: 'Test Device' },
        origin: { x: 0, y: 0, z: 0 },
        stock: { x: 100, y: 100, z: 20 },
        tools: tools ?? [
            {
                id: 1000,
                number: 1,
                name: 'Endmill 6mm',
                type: 'endmill',
                metric: true,
                flute_diam: 6,
                flute_len: 20,
                shaft_diam: 6,
                shaft_len: 30,
                taper_tip: 0,
                taper_angle: 0,
            },
            {
                id: 1001,
                number: 2,
                name: 'Endmill 1/4in',
                type: 'endmill',
                metric: false,
                flute_diam: 0.25,
                flute_len: 0.75,
                shaft_diam: 0.25,
                shaft_len: 1.5,
                taper_tip: 0,
                taper_angle: 0,
            },
        ],
        device: {
            bedWidth: 300,
            bedDepth: 200,
            spindleMax: 18000,
            gcodeSpace: true,
            gcodeStrip: false,
            gcodePre: ['{vars}', 'G21', 'G90'],
            gcodeOp: ['; starting {op_type} op', '{op_vars}'],
            gcodePost: ['M30'],
            gcodeChange: ['M6 T{tool}'],
            gcodeSpindle: ['M3 S{speed}'],
            gcodeDwell: ['G4 P{time}'],
            ...device,
        },
        process: {
            camFastFeed: 3000,
            camFastFeedZ: 500,
            camOriginTop: true,
            camOriginCenter: false,
            camToolInit: true,
            camVars,
            ops,
        },
    };
}

// 1. Safe recursive-descent math expressions: precedence, unary, exponentiation, constants, functions
{
    const settings = makeSettings({
        camVars: [
            { name: 'base', value: '10' },
            { name: 'half', value: '=base / 2' },
        ],
    });
    const op = { type: 'rough', tool: 1000 };

    approx(evaluateOpField(op, 'down', '=2 + 3 * 4', settings).displayValue, 14, 1e-9, 'mul precedence');
    approx(evaluateOpField(op, 'down', '=(2 + 3) * 4', settings).displayValue, 20, 1e-9, 'parens');
    approx(evaluateOpField(op, 'down', '=2 ^ 3 ^ 2', settings).displayValue, 512, 1e-9, 'right-assoc ^');
    approx(evaluateOpField(op, 'down', '=2 ** 3', settings).displayValue, 8, 1e-9, '** operator');
    approx(evaluateOpField(op, 'down', '=-2^2', settings).displayValue, -4, 1e-9, 'unary minus wraps power');
    approx(evaluateOpField(op, 'down', '=(-2)^2', settings).displayValue, 4, 1e-9, 'grouped negative base');
    approx(evaluateOpField(op, 'down', '=-(2)^2', settings).displayValue, -4, 1e-9, 'unary minus wraps grouped power');
    approx(evaluateOpField(op, 'down', '=-2^3^2', settings).displayValue, -512, 1e-9, 'unary minus wraps right-assoc ^');
    approx(evaluateOpField(op, 'down', '=--2^2', settings).displayValue, 4, 1e-9, 'double unary minus wraps power');
    approx(evaluateOpField(op, 'down', '=2^-3', settings).displayValue, 0.125, 1e-9, 'unary minus exponent');
    approx(evaluateOpField(op, 'down', '=17 % 5', settings).displayValue, 2, 1e-9, 'modulo');
    approx(evaluateOpField(op, 'down', '=PI', settings).displayValue, Math.PI, 1e-9, 'PI');
    approx(evaluateOpField(op, 'down', '=E', settings).displayValue, Math.E, 1e-9, 'E');
    approx(evaluateOpField(op, 'down', '=abs(-4.5)', settings).displayValue, 4.5, 1e-9, 'abs');
    approx(evaluateOpField(op, 'down', '=round(1.6)', settings).displayValue, 2, 1e-9, 'round');
    approx(evaluateOpField(op, 'down', '=floor(1.9)', settings).displayValue, 1, 1e-9, 'floor');
    approx(evaluateOpField(op, 'down', '=ceil(1.1)', settings).displayValue, 2, 1e-9, 'ceil');
    approx(evaluateOpField(op, 'down', '=sqrt(16)', settings).displayValue, 4, 1e-9, 'sqrt');
    approx(evaluateOpField(op, 'down', '=pow(3, 2)', settings).displayValue, 9, 1e-9, 'pow');
    approx(evaluateOpField(op, 'down', '=sin(rad(90))', settings).displayValue, 1, 1e-9, 'sin/rad');
    approx(evaluateOpField(op, 'down', '=deg(atan2(1, 1))', settings).displayValue, 45, 1e-9, 'deg/atan2');
    approx(evaluateOpField(op, 'down', '=cos(0) + tan(0)', settings).displayValue, 1, 1e-9, 'cos/tan');
    approx(evaluateOpField(op, 'down', '=clamp(15, 0, 10)', settings).displayValue, 10, 1e-9, 'clamp');
    approx(evaluateOpField(op, 'down', '=min(5, 2, 9) + max(1, 4, 3)', settings).displayValue, 6, 1e-9, 'min/max');
    approx(evaluateOpField(op, 'down', '=half * 3', settings).displayValue, 15, 1e-9, 'var chain');

    // Errors: division by zero, bad arity, unknown function, syntax error, modulo by zero
    assert.equal(evaluateOpField(op, 'down', '=1 / 0', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=5 % 0', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=pow(2)', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=clamp(1, 2)', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=unknown(1)', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=(1 + 2', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=()', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=1 2', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=(1, 2)', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=1 ? 2 : 3', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=tool["diam"]', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=$foo', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=1 +', settings).valid, false);
    assert.equal(evaluateOpField(op, 'down', '=', settings).valid, false);
}

// 2. Variable table validation: invalid/reserved/duplicate names, cycles, per-op dry-run
{
    const statuses = validateVarTable([
        { name: 'ok_var', value: '5' },
        { name: '1bad', value: '2' },
        { name: 'tool', value: '3' },
        { name: 'PI', value: '3.14' },
        { name: 'dup', value: '1' },
        { name: 'dup', value: '2' },
        { name: 'use_dup', value: '=dup + 1' },
        { name: 'cycA', value: '=cycB + 1' },
        { name: 'cycB', value: '=cycA + 1' },
        { name: 'doc_per_op', value: '=tool.diam * 0.5' },
        { name: 'bad_tool_prop', value: '=tool.nonexistent + 1' },
        { name: 'bad_div0_tool', value: '=tool.diam / 0' },
        { name: 'bad_plain', value: 'ok_var + 1' },
    ]);

    assert.equal(statuses[0].nameValid, true);
    assert.equal(statuses[0].valueValid, true);
    assert.equal(statuses[0].value, 5);

    assert.equal(statuses[1].nameValid, false, 'leading digit invalid');
    assert.equal(statuses[2].nameValid, false, 'reserved tool invalid');
    assert.equal(statuses[3].nameValid, false, 'reserved PI invalid');
    assert.equal(statuses[4].nameValid, false, 'first duplicate flagged');
    assert.equal(statuses[5].nameValid, false, 'second duplicate flagged');
    assert.equal(statuses[6].valueValid, false, 'ref to duplicate fails');
    assert.equal(statuses[7].valueValid, false, 'cycle A fails');
    assert.match(statuses[7].valueError, /Circular/i);
    assert.equal(statuses[8].valueValid, false, 'cycle B fails');

    assert.equal(statuses[9].valueValid, true, 'valid tool.* var passes dry-run');
    assert.equal(statuses[9].perOp, true, 'tool.* var marked perOp');
    assert.equal(statuses[10].valueValid, false, 'unknown tool prop caught in dry-run');
    assert.equal(statuses[11].valueValid, false, 'div-by-zero inside tool.* var caught in dry-run');
    assert.equal(statuses[12].valueValid, false, 'unprefixed expression rejected');
}

// 3. Tool properties & workspace unit scaling (mm vs in × metric vs imperial tools)
{
    const mmSettings = makeSettings({ units: 'mm' });
    const inSettings = makeSettings({ units: 'in' });

    const metricInMm = getToolProps(mmSettings, 1000);
    approx(metricInMm.diam, 6, 1e-9, '6mm tool in mm');
    approx(metricInMm.radius, 3, 1e-9, '6mm radius in mm');

    const imperialInMm = getToolProps(mmSettings, 1001);
    approx(imperialInMm.diam, 6.35, 1e-6, '1/4in tool in mm');

    const imperialInIn = getToolProps(inSettings, 1001);
    approx(imperialInIn.diam, 0.25, 1e-6, '1/4in tool in in');

    const metricInIn = getToolProps(inSettings, 1000);
    approx(metricInIn.diam, 6 / 25.4, 1e-6, '6mm tool in in');

    // `units: true` fields scale display value back to internal mm on evaluation
    const roughIn = { type: 'rough', tool: 1001 };
    const downRes = evaluateOpField(roughIn, 'down', '=tool.diam * 0.5', inSettings);
    assert.equal(downRes.valid, true);
    approx(downRes.displayValue, 0.125, 1e-6, 'display value in inches');
    approx(downRes.internalValue, 3.175, 1e-6, 'internal value in mm');

    // Referencing tool.* on a tool-less op is a blocking error
    const indexRes = evaluateOpField({ type: 'index' }, 'degrees', '=tool.diam * 10', mmSettings);
    assert.equal(indexRes.valid, false);
    assert.match(indexRes.error, /no tool/i);

    // Unknown tool property fails cleanly
    const badPropRes = evaluateOpField({ type: 'rough', tool: 1000 }, 'down', '=tool.flute_bogus', mmSettings);
    assert.equal(badPropRes.valid, false);
    assert.match(badPropRes.error, /Unknown tool property/);
}

// 4. Coercion & yellow warning rules (warn if value changes, no warn if unchanged)
{
    const settings = makeSettings();
    const rough = { type: 'rough', tool: 1000 };

    const intExact = evaluateOpField(rough, 'spindle', '=1000.0', settings);
    assert.equal(intExact.valid, true);
    assert.equal(intExact.displayValue, 1000);
    assert.equal(intExact.warning, null, '1000.0 -> 1000 must not warn');

    const intRound = evaluateOpField(rough, 'spindle', '=1000.2', settings);
    assert.equal(intRound.valid, true);
    assert.equal(intRound.displayValue, 1000);
    assert.ok(intRound.warning && intRound.warning.includes('rounded'), '1000.2 -> 1000 must warn');

    const boundExact = evaluateOpField(rough, 'step', '=1.0', settings);
    assert.equal(boundExact.valid, true);
    assert.equal(boundExact.warning, null, '1.0 in [0.01..1.0] must not warn');

    const boundClamp = evaluateOpField(rough, 'step', '=1.5', settings);
    assert.equal(boundClamp.valid, true);
    assert.equal(boundClamp.displayValue, 1.0);
    assert.ok(boundClamp.warning && boundClamp.warning.includes('clamped'), '1.5 -> 1.0 must warn');

    const helical = { type: 'helical', tool: 1000 };
    const degNorm = evaluateOpField(helical, 'startAng', '=-90', settings);
    assert.equal(degNorm.valid, true);
    assert.equal(degNorm.displayValue, 270);
    assert.ok(degNorm.warning && degNorm.warning.includes('normalized'), '-90 -> 270 must warn');

    assert.equal(evalOpNumeric({ type: 'index', degrees: '=45 * 2' }, 'degrees', settings), 90);
}

// 5. gcode op rules: user vars, bare {tool}, {tool.<prop>} error, {last_tool.<prop>} warn/error
{
    const settings = makeSettings({
        camVars: [
            { name: 'safe_z', value: '12' },
            { name: 'step_d', value: '=tool.diam * 0.5' },
            { name: 'double_d', value: '=step_d * 2' },
        ],
    });

    // Bare {tool} + static user var with no preceding tool op: valid, no warning
    const okNoTool = analyzeGCodeLines(['M6 T{tool}', 'G0 Z{safe_z}'], settings, null);
    assert.equal(okNoTool.valid, true);
    assert.equal(okNoTool.warning, null);
    assert.deepEqual([...okNoTool.usedVars], ['safe_z']);

    // Direct {tool.diam} in gcode op: error telling user to use last_tool
    const directToolErr = analyzeGCodeLines(['; diam={tool.diam}'], settings, 1000);
    assert.equal(directToolErr.valid, false);
    assert.match(directToolErr.error, /last_tool\.diam/);

    // {last_tool.diam} with NO preceding tool op: blocking error
    const lastToolNoPrev = analyzeGCodeLines(['G0 Z{last_tool.diam}'], settings, null);
    assert.equal(lastToolNoPrev.valid, false);
    assert.match(lastToolNoPrev.error, /no tool has been defined/i);

    // tool.*-dependent user variable with NO preceding tool op: blocking error
    const toolVarNoPrev = analyzeGCodeLines(['G0 Z{double_d}'], settings, null);
    assert.equal(toolVarNoPrev.valid, false);
    assert.match(toolVarNoPrev.error, /no tool has been defined/i);

    // {last_tool.diam} and tool.*-dependent var WITH preceding tool op: valid + yellow warning
    const toolVarWithPrev = analyzeGCodeLines(['G0 Z{double_d + last_tool.radius}'], settings, 1000);
    assert.equal(toolVarWithPrev.valid, true);
    assert.ok(toolVarWithPrev.warning && /not tracked/i.test(toolVarWithPrev.warning));
    assert.ok(toolVarWithPrev.usedVars.has('double_d'));
    assert.ok(toolVarWithPrev.usedVars.has('step_d'));

    // Undefined variable inside { ... } is rejected
    const undefErr = analyzeGCodeLines(['G0 X{missing_var}'], settings, 1000);
    assert.equal(undefErr.valid, false);
    assert.match(undefErr.error, /Undefined variable/);

    // Ternary macro expression referencing built-ins and user vars is supported
    const ternaryOk = analyzeGCodeLines(['G0 Z{op_type === "rough" ? safe_z : 0}'], settings, null);
    assert.equal(ternaryOk.valid, true, ternaryOk.error);
    assert.ok(ternaryOk.usedVars.has('safe_z'));

    // Helper getPrecedingToolId skips disabled ops and gcode ops
    const ops = [
        { type: 'rough', tool: 1000 },
        { type: 'gcode', gcode: ['G0 Z10'] },
        { type: 'outline', tool: 1001, disabled: true },
        { type: 'gcode', gcode: ['; d={last_tool.diam}'] },
    ];
    assert.equal(getPrecedingToolId(ops, 1), 1000);
    assert.equal(getPrecedingToolId(ops, 3), 1000);
    assert.equal(getPrecedingToolId(ops, 0), null);
}

// 6. JavaScript filter box & slices(slice, index) rules (vars.*, bare name, tool.*, error checks)
{
    const settingsMm = makeSettings({
        units: 'mm',
        camVars: [
            { name: 'xmin', value: '10' },
            { name: 'xmax', value: '=xmin + 30' },
            { name: 'min_slice', value: '2' },
            { name: 'max_slice', value: '=min_slice + 4' },
            { name: 'broken_unused', value: '=no_such_var' },
            { name: 'default', value: '7' }, // JS keyword — still accessible via `vars.default`
        ],
    });
    const contourOp = { type: 'contour', tool: 1000 }; // 6mm endmill

    // `box` object supports JS expressions, vars.*, bare vars, and tool.*
    const boxRes = evaluateFilter(
        ['{ box: { x: [vars.xmin, xmax + tool.radius], z: [-10, null] } }'],
        settingsMm,
        contourOp
    );
    assert.equal(boxRes.valid, true, boxRes.error);
    assert.deepEqual(boxRes.obj.box.x, [10, 43]);
    assert.deepEqual(boxRes.obj.box.z, [-10, null]);
    assert.equal(boxRes.preview, '{"box":{"x":[10,43],"z":[-10,null]}}');
    assert.ok(boxRes.usedVars.has('xmin'));
    assert.ok(boxRes.usedVars.has('xmax'));

    // `slices(slice, index)` callback works and records static + transitive vars even before invocation
    const latheRes = evaluateFilter(
        ['{ slices(slice, index) { return index >= min_slice && index <= max_slice && tool.diam > 0; } }'],
        settingsMm,
        { type: 'lathe', tool: 1000 }
    );
    assert.equal(latheRes.valid, true, latheRes.error);
    assert.equal(typeof latheRes.obj.slices, 'function');
    assert.equal(latheRes.preview, 'slices(slice, index) function');
    assert.equal(latheRes.obj.slices({}, 1), false);
    assert.equal(latheRes.obj.slices({}, 3), true);
    assert.equal(latheRes.obj.slices({}, 6), true);
    assert.equal(latheRes.obj.slices({}, 7), false);
    assert.ok(latheRes.usedVars.has('min_slice'));
    assert.ok(latheRes.usedVars.has('max_slice'));

    // Variables named like JS reserved words do not break `new Function` and remain accessible via `vars.*`
    const kwRes = evaluateFilter(['{ box: { x: [vars.default, 20] } }'], settingsMm, contourOp);
    assert.equal(kwRes.valid, true, kwRes.error);
    assert.deepEqual(kwRes.obj.box.x, [7, 20]);

    // Invalid syntax, non-object returns, non-function slices, invalid box axes/ranges, and referenced broken vars fail
    assert.equal(evaluateFilter(['{ box: '], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['42'], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['{ slices: [0, 2] }'], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['{ box: { w: [0, 1] } }'], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['{ box: { x: [0] } }'], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['{ box: { x: [broken_unused, 10] } }'], settingsMm, contourOp).valid, false);
    assert.equal(evaluateFilter(['{ foo: 1 }'], settingsMm, contourOp).valid, false);
}

// 7. resolveOpsForRun does not mutate proc.ops and tracks transitive _opVarValues
{
    const rawOp1 = { type: 'rough', tool: 1000, down: '=step_z', step: 0.4, spindle: 12000, rate: 1000, plunge: 300 };
    const rawOp2 = { type: 'gcode', gcode: ['G0 Z{safe_z}', '; prev_d={last_tool.diam}'] };
    const rawOp3 = { type: 'outline', tool: 1001, down: '=undefined_var', disabled: true };
    const rawOp4 = { type: '|' };
    const rawOp5 = { type: 'outline', tool: 1001, down: '=undefined_var' }; // after '|'

    const settings = makeSettings({
        camVars: [
            { name: 'doc_frac', value: '0.5' },
            { name: 'step_z', value: '=tool.diam * doc_frac' },
            { name: 'safe_z', value: '=step_z + 5' },
        ],
        ops: [rawOp1, rawOp2, rawOp3, rawOp4, rawOp5],
    });

    const run = resolveOpsForRun(settings);
    assert.equal(run.ok, true, JSON.stringify(run.errors));
    assert.equal(run.resolvedOps.length, 2, 'disabled and post-| ops skipped');
    assert.equal(rawOp1.down, '=step_z', 'original op must not be mutated');
    assert.equal(run.resolvedOps[0].down, 3);
    assert.deepEqual(
        run.resolvedOps[0]._opVarValues,
        [{ name: 'step_z', value: 3 }, { name: 'doc_frac', value: 0.5 }],
        'transitive vars included in evaluated display values'
    );
    assert.equal(run.resolvedOps[1]._gcodeLastToolId, 1000);
    assert.deepEqual(
        run.resolvedOps[1]._opVarValues,
        [{ name: 'safe_z', value: 8 }, { name: 'step_z', value: 3 }, { name: 'doc_frac', value: 0.5 }]
    );
    assert.equal(run.warnings.length, 1, 'gcode last_tool warning emitted');
}

// Minimal Kiri:Moto runtime prototype helpers used by cam_export.
if (!Array.prototype.append) {
    Array.prototype.append = function (value) { this.push(value); return this; };
}
if (!Number.prototype.round) {
    Number.prototype.round = function (digits = 0) {
        const factor = Math.pow(10, digits);
        return Math.round(this * factor) / factor;
    };
}

// 8. End-to-end cam_export test for {vars}, gcodeOp, {op_vars}, last_tool, gcodeStrip, REWRITE-COMMENTS-PARENS, RML
async function loadExportModule() {
    const source = await readFile(new URL('../src/kiri/mode/cam/work/export.js', import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        if (specifier === '../../../../geo/base.js') {
            return new vm.SyntheticModule(['base'], function () {
                this.setExport('base', {
                    config: { gcode_decimals: 3 },
                    util: { round: (v, d = 3) => Number(v.toFixed(d)) },
                });
            });
        }
        if (specifier === '../../../../moto/license.js') {
            return new vm.SyntheticModule(['version'], function () {
                this.setExport('version', 'test-ver');
            });
        }
        if (specifier === '../core/vars.js') {
            const exports = {
                evalExportVarsForOp,
                formatGlobalVarsComment,
                formatOpVarsComment,
                getToolProps,
                getUnitScale,
            };
            return new vm.SyntheticModule(Object.keys(exports), function () {
                for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
            });
        }
        throw new Error(`unexpected import ${specifier}`);
    });
    await mod.evaluate();
    return mod.namespace.cam_export;
}

// Minimal stub matching Print.constReplace without needing WASM QuickJS in unit test.
function makeMockPrint(settings, output) {
    return {
        settings,
        widgets: [{ id: 1 }],
        output,
        constReplace(str, consts) {
            return String(str).replace(/\{([^}]+)\}/g, (_m, expr) => {
                const fn = new Function(...Object.keys(consts), `return (${expr});`);
                return fn(...Object.values(consts));
            });
        },
    };
}

function makeToolObj(settings, id) {
    const raw = settings.tools.find(t => t.id === id);
    return {
        tool: raw,
        getID: () => raw.id,
        getNumber: () => raw.number,
        getName: () => raw.name,
    };
}

const cam_export = await loadExportModule();

{
    const camVars = [
        { name: 'doc_frac', value: '0.5' },
        { name: 'step_z', value: '=tool.diam * doc_frac' },
        { name: 'safe_z', value: '12' },
    ];
    const settings = makeSettings({
        camVars,
        ops: [
            { type: 'rough', tool: 1000, down: '=step_z' },
            { type: 'gcode', gcode: ['G0 Z{safe_z}', '; last={last_tool.diam}'] },
        ],
    });
    const resolved = resolveOpsForRun(settings);
    assert.equal(resolved.ok, true);
    const [opRough, opGCode] = resolved.resolvedOps;
    const t1 = makeToolObj(settings, 1000);
    const layer1 = [{ point: { x: 1, y: 2, z: -3 }, emit: 1, speed: 500, tool: t1 }];
    layer1.mode = opRough;
    layer1.spindle = 12000;
    const layer2 = [{ gcode: opGCode.gcode }];
    layer2.mode = opGCode;
    layer2.spindle = 0;

    const chunks = [];
    cam_export(makeMockPrint(settings, [layer1, layer2]), (out) => {
        if (typeof out === 'string') chunks.push(out);
    });
    const lines = chunks.join('\r\n').split(/\r?\n/);

    // camVars excluded from `; --- process ---`
    assert.ok(!lines.some(l => l.startsWith('; camVars =')), 'camVars must not be dumped in process comments');
    // Global {vars} block emitted with un-evaluated expressions
    assert.ok(lines.includes('; --- variables ---'));
    assert.ok(lines.includes('; doc_frac = 0.5'));
    assert.ok(lines.includes('; step_z = =tool.diam * doc_frac'));
    assert.ok(lines.includes('; safe_z = 12'));
    // Per-op {op_vars} emitted with evaluated values (including transitive deps)
    assert.ok(lines.includes('; starting rough op'));
    assert.ok(lines.includes('; var step_z = 3'));
    assert.ok(lines.includes('; var doc_frac = 0.5'));
    assert.ok(lines.includes('; starting gcode op'));
    assert.ok(lines.includes('; var safe_z = 12'));
    assert.ok(lines.includes('G0 Z12'));
    assert.ok(lines.includes('; last=6'));
}

// Empty variables emit no blank/header lines; REWRITE-COMMENTS-PARENS rewrites all comment lines; gcodeStrip strips them.
{
    assert.equal(formatGlobalVarsComment([]), '');
    assert.equal(formatOpVarsComment([]), '');

    const settingsEmpty = makeSettings({ camVars: [] });
    const t1 = makeToolObj(settingsEmpty, 1000);
    const layer = [{ point: { x: 1, y: 1, z: -1 }, emit: 1, speed: 500, tool: t1 }];
    layer.mode = { type: 'rough', tool: 1000, _opVarValues: [] };
    layer.spindle = 10000;
    const chunksEmpty = [];
    cam_export(makeMockPrint(settingsEmpty, [layer]), (out) => {
        if (typeof out === 'string') chunksEmpty.push(out);
    });
    const linesEmpty = chunksEmpty.join('\r\n').split(/\r?\n/);
    assert.ok(!linesEmpty.includes('; --- variables ---'));
    assert.ok(!linesEmpty.some(l => l.startsWith('; var ')));

    const settingsParens = makeSettings({
        camVars: [{ name: 'depth', value: '4' }],
        device: { gcodePre: [';; REWRITE-COMMENTS-PARENS', '{vars}', 'G21'] },
    });
    const layerP = [{ point: { x: 1, y: 1, z: -1 }, emit: 1, speed: 500, tool: t1 }];
    layerP.mode = { type: 'rough', tool: 1000, _opVarValues: [{ name: 'depth', value: 4 }] };
    layerP.spindle = 10000;
    const chunksP = [];
    cam_export(makeMockPrint(settingsParens, [layerP]), (out) => {
        if (typeof out === 'string') chunksP.push(out);
    });
    const textP = chunksP.join('\r\n');
    assert.ok(textP.includes('(--- variables ---)'));
    assert.ok(textP.includes('(depth = 4)'));
    assert.ok(textP.includes('(var depth = 4)'));

    const settingsStrip = makeSettings({
        camVars: [{ name: 'depth', value: '4' }],
        device: { gcodeStrip: true, gcodePre: ['{vars}', 'G21'] },
    });
    const chunksS = [];
    cam_export(makeMockPrint(settingsStrip, [layerP]), (out) => {
        if (typeof out === 'string') chunksS.push(out);
    });
    const linesS = chunksS.join('\r\n').split(/\r?\n/);
    assert.ok(!linesS.some(l => l.startsWith(';')), 'gcodeStrip must strip all comments including {vars} and {op_vars}');

    // Roland MDX-50 RML profile emits no `;` comments
    const rolandRaw = JSON.parse(await readFile(new URL('../src/kiri/dev/cam/Roland.MDX-50.json', import.meta.url), 'utf8'));
    assert.ok(!rolandRaw.pre.includes('{vars}'), 'Roland RML must not include {vars}');
    assert.deepEqual(rolandRaw.op, [], 'Roland RML must have empty op script');
    const settingsRml = makeSettings({
        camVars: [{ name: 'depth', value: '4' }],
        device: {
            gcodeFExt: 'rml',
            gcodeSpace: false,
            gcodeStrip: true,
            gcodePre: rolandRaw.pre,
            gcodeOp: rolandRaw.op,
            gcodePost: rolandRaw.post,
        },
    });
    const chunksRml = [];
    cam_export(makeMockPrint(settingsRml, [layerP]), (out) => {
        if (typeof out === 'string') chunksRml.push(out);
    });
    const textRml = chunksRml.join('\r\n');
    assert.ok(!textRml.includes('variables'), 'RML output must not contain variables comment');
    assert.ok(!textRml.includes('starting rough'), 'RML output must not contain starting op comment');
}

// 9. JSON import / export / merge helpers
{
    const initialVars = [
        { name: 'doc_frac', value: '0.5' },
        { name: 'step_z', value: '=tool.diam * doc_frac' },
        { name: 'zero', value: '-0' },
        { name: '', value: '99' },
    ];
    const json = exportVarsToJSON(initialVars);
    assert.equal(json, '{\n  "doc_frac": 0.5,\n  "step_z": "=tool.diam * doc_frac",\n  "zero": 0\n}');

    // Round-trip object format
    const parsedObj = parseVarsFromJSON(json);
    assert.equal(parsedObj.ok, true);
    assert.deepEqual(parsedObj.vars, [
        { name: 'doc_frac', value: '0.5' },
        { name: 'step_z', value: '=tool.diam * doc_frac' },
        { name: 'zero', value: '0' },
    ]);
    assert.equal(parsedObj.warnings.length, 0);

    // Unresolved reference inside standalone import warns (not blocked, to allow merging with existing vars)
    const parsedWarn = parseVarsFromJSON('{ "extra": "=existing_var + 1" }');
    assert.equal(parsedWarn.ok, true);
    assert.equal(parsedWarn.warnings.length, 1);

    // Error cases (including unsupported array format and trimmed-duplicate keys)
    assert.equal(parseVarsFromJSON('').ok, false);
    assert.equal(parseVarsFromJSON('{bad json').ok, false);
    assert.equal(parseVarsFromJSON('42').ok, false);
    assert.equal(parseVarsFromJSON('null').ok, false);
    assert.equal(parseVarsFromJSON('{"ok": true}').ok, false);
    assert.equal(parseVarsFromJSON('{"1bad": 5}').ok, false);
    assert.equal(parseVarsFromJSON('{"tool": 5}').ok, false);
    assert.equal(parseVarsFromJSON('{"a": 1, " a ": 2}').ok, false);
    assert.equal(parseVarsFromJSON('[{"name": "feed_xy", "value": 1200}]').ok, false);
    assert.equal(parseVarsFromJSON('[]').ok, false);
    assert.equal(parseVarsFromJSON('[null]').ok, false);

    // Merge updates existing in place and appends new; replace overwrites completely
    const merged = mergeVars(
        [{ name: 'a', value: '1' }, { name: 'b', value: '2' }],
        [{ name: 'b', value: '20' }, { name: 'c', value: '30' }],
        'merge'
    );
    assert.deepEqual(merged, [
        { name: 'a', value: '1' },
        { name: 'b', value: '20' },
        { name: 'c', value: '30' },
    ]);
    const replaced = mergeVars(
        [{ name: 'a', value: '1' }, { name: 'b', value: '2' }],
        [{ name: 'c', value: '30' }],
        'replace'
    );
    assert.deepEqual(replaced, [{ name: 'c', value: '30' }]);
}

// 10. Unused-variable detection (getUsedVariableNames)
{
    const settings = makeSettings({
        camVars: [
            { name: 'direct_num', value: '2' },
            { name: 'chain_base', value: '0.5' },
            { name: 'chain_mid', value: '=tool.diam * chain_base' },
            { name: 'chain_top', value: '=chain_mid + 1' },
            { name: 'disabled_var', value: '4' },
            { name: 'op2_var', value: '5' },
            { name: 'filter_var', value: '1.5' },
            { name: 'slice_cb_var', value: '3' },
            { name: 'gcode_var', value: '12' },
            { name: 'broken_expr_ref', value: '3' },
            { name: 'broken_gcode_ref', value: '7' },
            { name: 'orphan_a', value: '10' },
            { name: 'orphan_b', value: '=orphan_a * 2' },
            { name: 'x', value: '99' }, // same name as filter box axis key `x:` — must NOT count as used
        ],
        ops: [
            { type: 'rough', tool: 1000, down: '=direct_num', leave: '=chain_top' },
            { type: 'outline', tool: 1000, down: '=disabled_var', disabled: true },
            { type: 'contour', tool: 1000, filter: ['{ box: { x: [vars.filter_var, 10] } }'] },
            { type: 'lathe', tool: 1000, filter: ['{ slices(slice, index) { return index < slice_cb_var; } }'] },
            { type: 'gcode', gcode: ['G0 Z{gcode_var}'] },
            { type: 'rough', tool: 1000, down: '=broken_expr_ref + 1 / 0' },
            { type: 'gcode', gcode: ['G0 Z{missing_sym}', 'G0 X{broken_gcode_ref}'] },
            { type: '|' },
        ],
    });
    settings.process.op2 = [
        { type: 'rough', tool: 1000, down: '=op2_var' },
    ];

    const used = getUsedVariableNames(settings);
    for (const expected of [
        'direct_num',
        'chain_base',
        'chain_mid',
        'chain_top',
        'disabled_var',
        'op2_var',
        'filter_var',
        'slice_cb_var',
        'gcode_var',
        'broken_expr_ref',
        'broken_gcode_ref',
    ]) {
        assert.ok(used.has(expected), `expected "${expected}" to be marked used`);
    }
    assert.ok(!used.has('orphan_a'), 'disconnected orphan_a must remain unused');
    assert.ok(!used.has('orphan_b'), 'disconnected orphan_b must remain unused');
    assert.ok(!used.has('x'), 'filter object key "x:" must not mark variable "x" as used');
}

// 11. Bidirectional op & field parity between cl-ops.js and vars.js metadata
{
    const clOpsRaw = await readFile(new URL('../src/kiri/mode/cam/app/cl-ops.js', import.meta.url), 'utf8');
    // Strip block and line comments so commented-out inputs (e.g., `// bridging:`) are ignored.
    const clOpsClean = clOpsRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

    function extractCallArgs(source, openParenIdx) {
        let depth = 0;
        for (let i = openParenIdx; i < source.length; i++) {
            if (source[i] === '(') depth++;
            else if (source[i] === ')') {
                depth--;
                if (depth === 0) return source.slice(openParenIdx + 1, i);
            }
        }
        return '';
    }

    // Collect `const alias = gcodeEditor(label, field)` declarations (default field is 'gcode').
    const editorAliases = new Map();
    for (const match of clOpsClean.matchAll(/const\s+(\w+)\s*=\s*gcodeEditor\(/g)) {
        const args = extractCallArgs(clOpsClean, match.index + match[0].length - 1);
        const fieldMatch = args.match(/,\s*['"]([^'"]+)['"]/);
        editorAliases.set(match[1], fieldMatch ? fieldMatch[1] : 'gcode');
    }

    // Parse every `createPopOp('<type>', { ... }).inputs = { ... }` entry in cl-ops.js.
    const opDefs = new Map();
    const chunks = clOpsClean.split(/createPopOp\(/).slice(1);
    for (const chunk of chunks) {
        const typeMatch = chunk.match(/^\s*['"]([^'"]+)['"]/);
        if (!typeMatch) continue;
        const opType = typeMatch[1];
        const [mapSection = '', inputsSection = ''] = chunk.split(/\.inputs\s*=/);

        const numericFields = {};
        for (const inpMatch of inputsSection.matchAll(/(\w+)\s*:\s*UC\.newInput\(/g)) {
            const fieldName = inpMatch[1];
            const args = extractCallArgs(inputsSection, inpMatch.index + inpMatch[0].length - 1);
            const isOvZ = /,\s*ov_(?:top|bot)z\b/.test(args);
            const type = /toDegsFloat/.test(args) ? 'degs' : /toInt/.test(args) ? 'int' : 'float';
            const units = isOvZ || /\bunits\s*:\s*true\b/.test(args) || (/\bunits\b/.test(args) && !/\bunits\s*:\s*false\b/.test(args));
            const boundMatch = args.match(/UC\.bound\(\s*([^,\s]+)\s*,\s*([^)\s]+)\s*\)/);
            const spec = { type, units };
            if (boundMatch) {
                spec.min = Number(boundMatch[1]);
                spec.max = Number(boundMatch[2]);
            }
            numericFields[fieldName] = spec;
        }

        const hasTool = /\btool\s*:\s*UC\.newSelect\([^)]*["']tools["']/.test(inputsSection);
        const hasFilter = /\bfilter\s*:/.test(mapSection);

        const scriptFields = [];
        for (const btnMatch of inputsSection.matchAll(/UC\.newButton\([^,]+,\s*(gcodeEditor\([^)]*\)|(\w+))\s*\)/g)) {
            let fieldName = null;
            if (btnMatch[1].startsWith('gcodeEditor(')) {
                const fieldMatch = btnMatch[1].match(/,\s*['"]([^'"]+)['"]/);
                fieldName = fieldMatch ? fieldMatch[1] : 'gcode';
            } else if (editorAliases.has(btnMatch[2])) {
                fieldName = editorAliases.get(btnMatch[2]);
            }
            if (fieldName && fieldName !== 'filter') {
                scriptFields.push(fieldName);
            }
        }

        opDefs.set(opType, { numericFields, hasTool, hasFilter, scriptFields });
    }

    const NON_EXPR_OPS = new Set(['flip', '|']);
    const uiOpTypes = new Set(opDefs.keys());

    // 1. Every op in cl-ops.js is accounted for, and no stale ops exist in vars.js.
    for (const opType of uiOpTypes) {
        assert.ok(
            opType in OP_FIELD_META || opType in SCRIPT_OP_FIELDS || FILTER_OPS.has(opType) || NON_EXPR_OPS.has(opType),
            `CAM op "${opType}" from cl-ops.js is not accounted for in vars.js`
        );
    }
    for (const opType of [...Object.keys(OP_FIELD_META), ...TOOL_BEARING_OPS, ...FILTER_OPS, ...Object.keys(SCRIPT_OP_FIELDS)]) {
        assert.ok(uiOpTypes.has(opType), `vars.js references unknown CAM op "${opType}" not present in cl-ops.js`);
    }

    // 2. Numeric field names, types, units flags, and bounds match OP_FIELD_META bidirectionally.
    const expectedNumericOps = [...opDefs.entries()]
        .filter(([, def]) => Object.keys(def.numericFields).length > 0)
        .map(([opType]) => opType)
        .sort();
    assert.deepEqual(Object.keys(OP_FIELD_META).sort(), expectedNumericOps, 'OP_FIELD_META op keys must match cl-ops.js');
    for (const opType of expectedNumericOps) {
        assert.deepEqual(
            OP_FIELD_META[opType],
            opDefs.get(opType).numericFields,
            `OP_FIELD_META["${opType}"] must match cl-ops.js UC.newInput definitions`
        );
    }

    // 3. TOOL_BEARING_OPS matches ops with a `tool` selector.
    const expectedToolOps = [...opDefs.entries()].filter(([, def]) => def.hasTool).map(([opType]) => opType).sort();
    assert.deepEqual([...TOOL_BEARING_OPS].sort(), expectedToolOps, 'TOOL_BEARING_OPS must match cl-ops.js');

    // 4. FILTER_OPS matches ops with a `filter` entry in their createPopOp map.
    const expectedFilterOps = [...opDefs.entries()].filter(([, def]) => def.hasFilter).map(([opType]) => opType).sort();
    assert.deepEqual([...FILTER_OPS].sort(), expectedFilterOps, 'FILTER_OPS must match cl-ops.js');

    // 5. SCRIPT_OP_FIELDS matches ops and field names wired to non-filter gcodeEditor() buttons.
    const expectedScriptOps = {};
    for (const [opType, def] of opDefs.entries()) {
        if (def.scriptFields.length) {
            expectedScriptOps[opType] = def.scriptFields;
        }
    }
    assert.deepEqual(SCRIPT_OP_FIELDS, expectedScriptOps, 'SCRIPT_OP_FIELDS must match cl-ops.js');
}

// 12. Strict numeric vs '=' expression discipline (prevents stale string leakage like down: "0")
{
    const settingsMm = makeSettings({
        units: 'mm',
        ops: [
            {
                type: 'pocket',
                tool: 1000,
                down: '0',
                step: '0.35',
                spindle: '11000',
                expand: '',
            },
        ],
    });
    const opVal = validateOp(settingsMm.process.ops[0], settingsMm);
    assert.equal(opVal.valid, true, 'legacy numeric strings on pocket op should coerce cleanly');
    assert.deepEqual(opVal.errors, []);

    const runRes = resolveOpsForRun(settingsMm);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.errors.length, 0);
    const resolvedPocket = runRes.resolvedOps[0];
    assert.strictEqual(resolvedPocket.down, 0);
    assert.strictEqual(resolvedPocket.step, 0.35);
    assert.strictEqual(resolvedPocket.spindle, 11000);
    assert.strictEqual(resolvedPocket.expand, 0);

    // Invalid non-'=' strings must be rejected rather than silently passed into slicers.
    for (const badVal of ['abc', 'tool.diam']) {
        const badSettings = makeSettings({
            units: 'mm',
            ops: [{ type: 'pocket', tool: 1000, down: badVal }],
        });
        const badValidation = validateOp(badSettings.process.ops[0], badSettings);
        assert.equal(badValidation.valid, false, `non-expression "${badVal}" must fail validation`);
        assert.match(badValidation.errors[0].message, /=/);
        const badRun = resolveOpsForRun(badSettings);
        assert.equal(badRun.ok, false);
    }

    // parsePlainOpInput scales unit-bearing display values to mm and ignores incomplete/invalid input.
    const settingsIn = makeSettings({ units: 'in' });
    assert.strictEqual(parsePlainOpInput('pocket', 'down', '0', settingsMm), 0);
    assert.strictEqual(parsePlainOpInput('pocket', 'down', '-0', settingsMm), 0);
    approx(parsePlainOpInput('pocket', 'down', '0.1', settingsIn), 2.54, 1e-9, 'imperial unit scaling');
    assert.strictEqual(parsePlainOpInput('pocket', 'spindle', '11000.9', settingsMm), 11000);
    assert.strictEqual(parsePlainOpInput('pocket', 'step', '5', settingsMm), 1.0);
    assert.strictEqual(parsePlainOpInput('pocket', 'step', '0', settingsMm), 0.01);
    assert.strictEqual(parsePlainOpInput('helical', 'startAng', '-90', settingsMm), 270);
    for (const partial of ['', '-', '.', '-.', 'abc', '=1+1']) {
        assert.strictEqual(parsePlainOpInput('pocket', 'down', partial, settingsMm), undefined, `expected undefined for "${partial}"`);
    }

    // Verify conf/manager.js checks strict typeof before skipping via loose areEqual("0", 0).
    const managerSrc = await readFile(new URL('../src/kiri/app/conf/manager.js', import.meta.url), 'utf8');
    assert.match(managerSrc, /typeof\s+setrec\[key\]\s*!==\s*typeof\s+nval\s*\|\|\s*!areEqual\(setrec\[key\],\s*nval\)/);

    // Verify inputs.js guards NaN in toFloat/toDegsFloat and restricts non-'=' keystrokes in allowExpr mode.
    const inputsSrc = await readFile(new URL('../src/kiri/app/inputs.js', import.meta.url), 'utf8');
    assert.match(inputsSrc, /if\s*\(nv !== null && isNaN\(nv\)\)\s*nv = 0;/);
    assert.match(inputsSrc, /if\s*\(nv === null \|\| isNaN\(nv\)\)\s*nv = 0;/);
    assert.match(inputsSrc, /ip\.value\.trimStart\(\)\.startsWith\('='\)/);
}

console.log('cam-variables: PASS');
