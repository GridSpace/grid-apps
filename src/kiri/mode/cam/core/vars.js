/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { Tool } from './tool.js';
import jsep from '../../../../ext/jsep.js';

// Configure shared jsep parser once at module load:
//   - Add `^` as right-associative exponentiation matching `**` precedence.
//   - Tag parenthesized expressions with `_grouped = true` and reject empty `()`, so exponentiation
//     can distinguish `-2^2` (`-(2^2) = -4`) and `-(2)^2` (`-4`) from `(-2)^2` (`4`).
jsep.addBinaryOp('^', 11, true);
jsep.plugins.register({
    name: 'cam-group-flag',
    init(jsepInstance) {
        jsepInstance.hooks.add('gobble-token', function markGrouped(env) {
            if (this.code === jsepInstance.OPAREN_CODE) {
                const grouped = this.gobbleGroup();
                if (!grouped) {
                    this.throwError('Empty parentheses "()"');
                }
                grouped._grouped = true;
                env.node = this.gobbleTokenProperty(grouped);
            }
        });
    },
});

// Valid variable identifier: ASCII letter or underscore followed by alphanumerics or underscores.
const IDENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Strict plain numeric literal (integer, decimal, optional exponent) with no trailing junk.
const PLAIN_NUMBER_REGEX = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

// Epsilon used when checking whether rounding, clamping, or angle normalization altered a value.
// Prevents spurious yellow warnings for values like 1.0 or floating-point noise like 1.00000000001.
const COERCE_EPSILON = 1e-9;

// Built-in math constants exposed in expressions.
const MATH_CONSTANTS = Object.freeze({
    PI: Math.PI,
    E: Math.E,
});

// Built-in math functions with explicit min_params/max_params arity checks for safe evaluation.
const MATH_FUNCTIONS = Object.freeze({
    abs: { min_params: 1, max_params: 1, fn: (x) => Math.abs(x) },
    round: { min_params: 1, max_params: 1, fn: (x) => Math.round(x) },
    floor: { min_params: 1, max_params: 1, fn: (x) => Math.floor(x) },
    ceil: { min_params: 1, max_params: 1, fn: (x) => Math.ceil(x) },
    sqrt: { min_params: 1, max_params: 1, fn: (x) => Math.sqrt(x) },
    sin: { min_params: 1, max_params: 1, fn: (x) => Math.sin(x) },
    cos: { min_params: 1, max_params: 1, fn: (x) => Math.cos(x) },
    tan: { min_params: 1, max_params: 1, fn: (x) => Math.tan(x) },
    deg: { min_params: 1, max_params: 1, fn: (x) => (x * 180) / Math.PI },
    rad: { min_params: 1, max_params: 1, fn: (x) => (x * Math.PI) / 180 },
    pow: { min_params: 2, max_params: 2, fn: (base, exponent) => Math.pow(base, exponent) },
    atan2: { min_params: 2, max_params: 2, fn: (y, x) => Math.atan2(y, x) },
    clamp: { min_params: 3, max_params: 3, fn: (value, low, high) => Math.min(Math.max(value, low), high) },
    min: { min_params: 1, max_params: Infinity, fn: (...args) => Math.min(...args) },
    max: { min_params: 1, max_params: Infinity, fn: (...args) => Math.max(...args) },
});

// Names that cannot be used as user-defined CAM variable names.
export const RESERVED_VAR_NAMES = new Set([
    'tool',
    'last_tool',
    'vars',
    'PI',
    'E',
    'Infinity',
    'NaN',
    'true',
    'false',
    ...Object.keys(MATH_FUNCTIONS),
]);

// Known tool properties exposed on `tool.*` (and `last_tool.*` in custom gcode).
export const TOOL_PROP_NAMES = new Set([
    'flute_diam',
    'diam',
    'diameter',
    'radius',
    'flute_len',
    'shaft_diam',
    'shaft_len',
    'taper_tip',
    'tip_diam',
    'taper_angle',
    'drill_tip_len',
    'number',
]);

// Dummy valid tool properties used to dry-run `tool.*`-dependent variables in the Variables pane
// so syntax errors, unknown properties, undefined vars, and division by zero are caught immediately.
const DUMMY_TOOL_PROPS = Object.freeze({
    flute_diam: 6,
    diam: 6,
    diameter: 6,
    radius: 3,
    flute_len: 20,
    shaft_diam: 6,
    shaft_len: 30,
    taper_tip: 1,
    tip_diam: 1,
    taper_angle: 15,
    drill_tip_len: 1.8,
    number: 1,
});

// Built-in identifiers permitted inside `{...}` G-code macros (in addition to user variables).
const GCODE_BUILTIN_NAMES = new Set([
    'tool',
    'tool_name',
    'top',
    'left',
    'right',
    'bottom',
    'time',
    'time_sec',
    'time_ms',
    'stock_z',
    'pos_x',
    'pos_y',
    'pos_z',
    'pos_a',
    'feed',
    'speed',
    'spindle',
    'rpm',
    'vars',
    'op_vars',
    'op_type',
    'op_name',
    'box',
    'Math',
    'Number',
    'range',
    'PI',
    'E',
    'Infinity',
    'NaN',
    'true',
    'false',
    ...Object.keys(MATH_FUNCTIONS),
]);

// Operations that carry an active `tool` selection for evaluating `tool.*`.
export const TOOL_BEARING_OPS = new Set([
    'level',
    'rough',
    'outline',
    'contour',
    'lathe',
    'trace',
    'pocket',
    'drill',
    'register',
    'helical',
    'area',
]);

// Operations that expose a JavaScript `filter` box (`box` / `slices(slice, index)`).
export const FILTER_OPS = new Set([
    'contour',
    'lathe',
]);

// Operations that expose editable G-code macro script fields.
export const SCRIPT_OP_FIELDS = Object.freeze({
    gcode: Object.freeze(['gcode']),
    'laser on': Object.freeze(['enable', 'on', 'off']),
    'laser off': Object.freeze(['disable']),
});

// Metadata for every numeric field on every CAM operation.
// `type`: 'int' | 'float' | 'degs'
// `units`: whether the field scales from active workspace units to internal mm before slicing.
// `min`/`max`: optional clamp bounds matching cl-ops.js UC.bound(min, max).
export const OP_FIELD_META = Object.freeze({
    level: {
        spindle: { type: 'int', units: false },
        step: { type: 'float', units: false, min: 0.01, max: 1.0 },
        stepz: { type: 'float', units: true, min: 0, max: 100.0 },
        rate: { type: 'int', units: true },
        down: { type: 'float', units: true },
        inset: { type: 'float', units: true },
    },
    rough: {
        step: { type: 'float', units: false, min: 0.01, max: 1.0 },
        down: { type: 'float', units: true },
        leave: { type: 'float', units: true },
        leavez: { type: 'float', units: true, min: 0, max: 10 },
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        plunge: { type: 'int', units: true },
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
    outline: {
        down: { type: 'float', units: true },
        step: { type: 'float', units: false, min: 0.01, max: 1.0 },
        steps: { type: 'int', units: false, min: 1, max: 500 },
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        plunge: { type: 'int', units: true },
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
    contour: {
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        step: { type: 'float', units: false, min: 0.01, max: 10.0 },
        leave: { type: 'float', units: false, min: 0, max: 100 },
        angle: { type: 'float', units: false, min: 45, max: 90 },
        flatness: { type: 'float', units: false, min: 0, max: 1.0 },
        tolerance: { type: 'float', units: true, min: 0, max: 10.0 },
        reduction: { type: 'int', units: false, min: 0, max: 10 },
    },
    lathe: {
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        angle: { type: 'float', units: false, min: 0.01, max: 180.0 },
        step: { type: 'float', units: false, min: 0.01, max: 100.0 },
        down: { type: 'float', units: true },
        expand: { type: 'float', units: true },
        offStart: { type: 'float', units: false },
        offEnd: { type: 'float', units: false },
        tolerance: { type: 'float', units: true, min: 0, max: 10.0 },
        leave: { type: 'float', units: false, min: 0, max: 100 },
    },
    trace: {
        step: { type: 'float', units: false, min: 0.01, max: 1.0 },
        down: { type: 'float', units: true },
        offover: { type: 'float', units: true },
        offz: { type: 'float', units: true },
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        plunge: { type: 'int', units: true },
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
    pocket: {
        step: { type: 'float', units: false, min: 0.01, max: 1.0 },
        down: { type: 'float', units: true },
        expand: { type: 'float', units: true },
        refine: { type: 'int', units: false },
        smooth: { type: 'int', units: false },
        tolerance: { type: 'float', units: true, min: 0, max: 10.0 },
        follow: { type: 'float', units: false },
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        plunge: { type: 'int', units: true },
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
    drill: {
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        down: { type: 'float', units: true },
        dwell: { type: 'float', units: false },
        lift: { type: 'float', units: true },
        thru: { type: 'float', units: true },
        precision: { type: 'float', units: true },
    },
    register: {
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        feed: { type: 'int', units: true },
        down: { type: 'float', units: true },
        dwell: { type: 'float', units: false },
        lift: { type: 'float', units: true },
        offset: { type: 'float', units: true },
        thru: { type: 'float', units: true },
    },
    helical: {
        spindle: { type: 'int', units: false },
        rate: { type: 'float', units: true },
        feed: { type: 'float', units: true },
        down: { type: 'float', units: true },
        startAng: { type: 'degs', units: false, min: -360, max: 360 },
        offOver: { type: 'float', units: true, min: 0, max: Infinity },
        entryOffset: { type: 'float', units: true },
        thru: { type: 'float', units: true },
    },
    index: {
        degrees: { type: 'float', units: false, min: -360, max: 360.0 },
    },
    'laser on': {
        power: { type: 'float', units: false, min: 0, max: 1.0 },
        maxp: { type: 'float', units: false, min: 0, max: 1.0 },
        minp: { type: 'float', units: false, min: 0, max: 1.0 },
        maxz: { type: 'float', units: false },
        minz: { type: 'float', units: false },
        flatz: { type: 'float', units: false },
    },
    loop: {
        repeat: { type: 'int', units: false, min: 1, max: 100 },
        count: { type: 'int', units: false, min: 1, max: 20 },
    },
    area: {
        expand: { type: 'float', units: true },
        smooth: { type: 'int', units: false },
        follow: { type: 'float', units: false },
        tolerance: { type: 'float', units: true, min: 0, max: 10.0 },
        sr_angle: { type: 'float', units: false, min: 0, max: 360 },
        over: { type: 'float', units: false, min: 0.001, max: 100.0 },
        down: { type: 'float', units: true, min: 0, max: 100.0 },
        finish_cut: { type: 'float', units: true, min: 0, max: 10.0 },
        refine: { type: 'int', units: false },
        sr_slope_min: { type: 'float', units: false, min: 0, max: 90 },
        sr_slope_max: { type: 'float', units: false, min: 0, max: 90 },
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        plunge: { type: 'int', units: true },
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
});

/**
 * Return the active workspace unit scale factor (mm per display unit).
 * Millimeter mode returns 1; inch mode returns 25.4.
 */
export function getUnitScale(settings) {
    return settings?.controller?.units === 'in' ? 25.4 : 1;
}

/**
 * Return true if the value is an expression string marked with a leading `=`.
 */
export function isExpression(value) {
    return typeof value === 'string' && value.trimStart().startsWith('=');
}

/**
 * Convert raw stored `camVars` (array of `{name, value}` or plain object)
 * into a normalized array of `{ name: string, value: string }` rows.
 */
export function normalizeVars(camVars) {
    if (!camVars) {
        return [];
    }
    if (Array.isArray(camVars)) {
        return camVars.map(entry => ({
            name: String(entry?.name ?? ''),
            value: String(entry?.value ?? ''),
        }));
    }
    if (typeof camVars === 'object') {
        return Object.entries(camVars).map(([name, value]) => ({
            name: String(name),
            value: String(value ?? ''),
        }));
    }
    return [];
}

/**
 * Format a numeric value cleanly for UI previews and G-code comments,
 * normalizing `-0` to `0` and stripping trailing floating-point noise.
 */
export function formatNumber(value, maxDecimals = 4) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return String(value);
    }
    const normalized = Object.is(value, -0) || Math.abs(value) < 1e-12 ? 0 : value;
    return Number(normalized.toFixed(maxDecimals)).toString();
}

function safeFinite(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Build the `tool.*` / `last_tool.*` property map for a given tool ID,
 * with all length dimensions expressed in active workspace units.
 * Returns null if no tools are configured in `settings`.
 */
export function getToolProps(settings, toolId, unitScale = getUnitScale(settings)) {
    if (!settings?.tools?.length) {
        return null;
    }
    const scale = unitScale > 0 ? unitScale : 1;
    const toolInstance = new Tool(settings, toolId);
    const rawTool = toolInstance.tool || {};
    const fluteDiamMm = safeFinite(toolInstance.fluteDiameter());
    const fluteDiam = fluteDiamMm / scale;
    const tipDiamMm = safeFinite(toolInstance.tipDiameter());
    const tipDiam = tipDiamMm / scale;
    const fluteLenMm = safeFinite(toolInstance.fluteLength());
    const shaftDiamMm = safeFinite(toolInstance.shaftDiameter());
    const shaftLenMm = safeFinite(toolInstance.shaftLength());
    const drillTipLenMm = safeFinite(toolInstance.drillTipLength());
    const taperAngle = toolInstance.hasTaper()
        ? safeFinite(toolInstance.getTaperAngle())
        : safeFinite(rawTool.taper_angle ?? 0);

    return {
        flute_diam: fluteDiam,
        diam: fluteDiam,
        diameter: fluteDiam,
        radius: fluteDiam / 2,
        flute_len: fluteLenMm / scale,
        shaft_diam: shaftDiamMm / scale,
        shaft_len: shaftLenMm / scale,
        taper_tip: tipDiam,
        tip_diam: tipDiam,
        taper_angle: taperAngle,
        drill_tip_len: drillTipLenMm / scale,
        number: safeFinite(toolInstance.getNumber()),
    };
}

// ---------- Safe jsep-Backed Expression Parser & Evaluator ----------

// Allowed operators inside numeric math expressions.
const ALLOWED_BINARY_OPS = new Set(['+', '-', '*', '/', '%', '^', '**']);
const ALLOWED_UNARY_OPS = new Set(['+', '-']);

/**
 * Parse a math expression string (without leading `=`) into a jsep AST.
 * Rejects empty input and `Compound` multi-expression inputs (e.g. `1 2`).
 */
function parseExpressionAst(rawExpr) {
    const trimmed = String(rawExpr ?? '').trim();
    if (!trimmed) {
        throw new Error('Expression is empty');
    }
    const ast = jsep(trimmed);
    if (!ast || ast.type === 'Compound') {
        throw new Error(`Unexpected expression syntax in "${trimmed}"`);
    }
    return ast;
}

/**
 * Evaluate a jsep AST node against a strict math-only grammar (no JS eval, no prototype access,
 * no ternary/array/object/sequence/computed-member syntax).
 *
 * @param {Object} node - jsep AST node
 * @param {Object} context
 * @param {Function} context.resolveVar - `(name) => number` resolver for user variables
 * @param {Object|null} [context.toolProps] - Properties exposed on `tool.*`
 * @param {Object|null} [context.lastToolProps] - Properties exposed on `last_tool.*`
 * @param {boolean} [context.allowVarsPrefix=false] - Allow `vars.<name>` member access (filter box)
 * @param {boolean} [context.allowLastTool=false] - Permit `last_tool.*` (custom gcode)
 * @param {boolean} [context.disallowToolMember=false] - Forbid `tool.*` and direct users to `last_tool.*`
 * @param {boolean} [context.allowMissingTool=false] - Defer missing-tool errors while tracking `usesTool`/`usesLastTool`
 * @param {Set<string>} [context.usedVars] - Accumulates referenced variable names
 * @param {{usesTool:boolean, usesLastTool:boolean}} [context.flags] - Tracks tool/last_tool usage
 * @returns {number} Evaluated finite number
 */
function evaluateMathAst(node, context) {
    const usedVars = context.usedVars || new Set();
    const flags = context.flags || { usesTool: false, usesLastTool: false };

    function readToolProperty(objectName, propName, propsObject) {
        if (!TOOL_PROP_NAMES.has(propName)) {
            throw new Error(`Unknown tool property "${objectName}.${propName}"`);
        }
        if (!propsObject) {
            if (context.allowMissingTool) {
                return DUMMY_TOOL_PROPS[propName];
            }
            if (objectName === 'last_tool') {
                throw new Error('No tool has been defined before this gcode operation (cannot evaluate last_tool)');
            }
            throw new Error('Operation has no tool; cannot reference tool properties');
        }
        const value = propsObject[propName];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new Error(`Tool property "${objectName}.${propName}" is not a valid number`);
        }
        return value;
    }

    function evalNode(curr) {
        if (!curr) {
            throw new Error('Unexpected end of expression');
        }

        switch (curr.type) {
            case 'Literal': {
                if (typeof curr.value !== 'number' || !Number.isFinite(curr.value)) {
                    throw new Error(`Literal "${curr.raw ?? curr.value}" is not allowed in expressions`);
                }
                return curr.value;
            }

            case 'UnaryExpression': {
                if (!ALLOWED_UNARY_OPS.has(curr.operator)) {
                    throw new Error(`Unsupported unary operator "${curr.operator}"`);
                }
                const operand = evalNode(curr.argument);
                return curr.operator === '-' ? -operand : operand;
            }

            case 'BinaryExpression': {
                if (!ALLOWED_BINARY_OPS.has(curr.operator)) {
                    throw new Error(`Unsupported operator "${curr.operator}"`);
                }
                // jsep binds unary `+`/`-` tighter than `^`/`**`; unwrap ungrouped leading unary
                // signs on the left operand so `-2^2 = -4`, `-(2)^2 = -4`, `--2^2 = 4`, and
                // `(-2)^2 = 4` (stopping at `_grouped`).
                if (curr.operator === '^' || curr.operator === '**') {
                    const unarySigns = [];
                    let baseNode = curr.left;
                    while (
                        baseNode &&
                        baseNode.type === 'UnaryExpression' &&
                        ALLOWED_UNARY_OPS.has(baseNode.operator) &&
                        !baseNode._grouped
                    ) {
                        unarySigns.push(baseNode.operator);
                        baseNode = baseNode.argument;
                    }
                    const baseValue = evalNode(baseNode);
                    const exponentValue = evalNode(curr.right);
                    let powered = Math.pow(baseValue, exponentValue);
                    for (let i = unarySigns.length - 1; i >= 0; i--) {
                        if (unarySigns[i] === '-') {
                            powered = -powered;
                        }
                    }
                    return powered;
                }

                const left = evalNode(curr.left);
                const right = evalNode(curr.right);
                if (curr.operator === '+') return left + right;
                if (curr.operator === '-') return left - right;
                if (curr.operator === '*') return left * right;
                if (curr.operator === '/') {
                    if (right === 0) {
                        throw new Error('Division by zero');
                    }
                    return left / right;
                }
                if (right === 0) {
                    throw new Error('Modulo by zero');
                }
                return left % right;
            }

            case 'CallExpression': {
                if (!curr.callee || curr.callee.type !== 'Identifier') {
                    throw new Error('Only built-in math functions may be called in expressions');
                }
                const funcName = curr.callee.name;
                if (!IDENT_REGEX.test(funcName)) {
                    throw new Error(`Invalid function name "${funcName}"`);
                }
                const funcSpec = Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, funcName)
                    ? MATH_FUNCTIONS[funcName]
                    : null;
                if (!funcSpec) {
                    throw new Error(`Unknown function "${funcName}"`);
                }
                const args = (curr.arguments || []).map(arg => evalNode(arg));
                if (args.length < funcSpec.min_params || args.length > funcSpec.max_params) {
                    const expected = funcSpec.min_params === funcSpec.max_params
                        ? `${funcSpec.min_params}`
                        : funcSpec.max_params === Infinity
                            ? `at least ${funcSpec.min_params}`
                            : `${funcSpec.min_params} to ${funcSpec.max_params}`;
                    throw new Error(`Function "${funcName}" expects ${expected} argument(s), got ${args.length}`);
                }
                const result = funcSpec.fn(...args);
                if (!Number.isFinite(result)) {
                    throw new Error(`Function "${funcName}" produced a non-finite value`);
                }
                return result;
            }

            case 'MemberExpression': {
                if (curr.computed || curr.optional) {
                    throw new Error('Computed and optional member access are not allowed in expressions');
                }
                if (curr.object?.type !== 'Identifier' || curr.property?.type !== 'Identifier') {
                    throw new Error('Invalid property access in expression');
                }
                const objectName = curr.object.name;
                const propName = curr.property.name;
                if (!IDENT_REGEX.test(objectName) || !IDENT_REGEX.test(propName)) {
                    throw new Error(`Invalid identifier in "${objectName}.${propName}"`);
                }
                if (objectName === 'tool') {
                    if (context.disallowToolMember) {
                        throw new Error(`Use "last_tool.${propName}" instead of "tool.${propName}" in custom gcode`);
                    }
                    flags.usesTool = true;
                    return readToolProperty('tool', propName, context.toolProps);
                }
                if (objectName === 'last_tool') {
                    if (!context.allowLastTool) {
                        throw new Error(`"last_tool.${propName}" is only valid in custom gcode; use "tool.${propName}"`);
                    }
                    flags.usesLastTool = true;
                    return readToolProperty('last_tool', propName, context.lastToolProps);
                }
                if (objectName === 'vars' && context.allowVarsPrefix) {
                    if (RESERVED_VAR_NAMES.has(propName)) {
                        throw new Error(`"${propName}" is reserved and cannot be used as a variable name`);
                    }
                    usedVars.add(propName);
                    return context.resolveVar(propName);
                }
                throw new Error(`Unknown object "${objectName}" in "${objectName}.${propName}"`);
            }

            case 'Identifier': {
                const name = curr.name;
                if (!IDENT_REGEX.test(name)) {
                    throw new Error(`Invalid identifier "${name}"`);
                }
                if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, name)) {
                    return MATH_CONSTANTS[name];
                }
                if (name === 'tool') {
                    throw new Error('Use a property on "tool", e.g. "tool.diam" or "tool.radius"');
                }
                if (name === 'last_tool') {
                    throw new Error('Use a property on "last_tool", e.g. "last_tool.diam" or "last_tool.radius"');
                }
                if (name === 'vars') {
                    throw new Error('Use a property on "vars", e.g. "vars.depth"');
                }
                if (Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, name)) {
                    throw new Error(`"${name}" is a function; call it as ${name}(...)`);
                }
                if (name === 'Infinity' || name === 'NaN' || name === 'true' || name === 'false') {
                    throw new Error(`"${name}" is not allowed in expressions`);
                }
                usedVars.add(name);
                return context.resolveVar(name);
            }

            default:
                throw new Error(`Unsupported syntax "${curr.type}" in expression`);
        }
    }

    const result = evalNode(node);
    if (!Number.isFinite(result)) {
        throw new Error('Expression evaluated to a non-finite number');
    }
    return Object.is(result, -0) ? 0 : result;
}

/**
 * Parse and evaluate an arithmetic expression string (without leading `=`) via jsep.
 */
function evaluateMathExpression(rawExpr, context) {
    const ast = parseExpressionAst(rawExpr);
    return evaluateMathAst(ast, context);
}

/**
 * Build a variable map and recursive resolver from normalized `camVars` rows.
 * Tracks duplicates, cycles, and transitive `usedVars` / `usesTool` / `usesLastTool`.
 */
function createVarResolver(camVars, options = {}) {
    const rows = normalizeVars(camVars);
    const byName = new Map();
    const duplicates = new Set();

    for (const row of rows) {
        const name = row.name.trim();
        if (!name) continue;
        if (byName.has(name)) {
            duplicates.add(name);
        } else {
            byName.set(name, row.value);
        }
    }

    const memo = new Map();
    const visiting = [];

    function resolve(name, usedVarsOut, flagsOut) {
        if (duplicates.has(name)) {
            throw new Error(`Duplicate variable name "${name}"`);
        }
        if (!byName.has(name)) {
            throw new Error(`Undefined variable "${name}"`);
        }
        if (visiting.includes(name)) {
            const cycleStart = visiting.indexOf(name);
            const cyclePath = [...visiting.slice(cycleStart), name].join(' -> ');
            throw new Error(`Circular variable reference: ${cyclePath}`);
        }
        if (memo.has(name)) {
            const cached = memo.get(name);
            if (usedVarsOut) {
                for (const dep of cached.deps) usedVarsOut.add(dep);
            }
            if (flagsOut) {
                if (cached.usesTool) flagsOut.usesTool = true;
                if (cached.usesLastTool) flagsOut.usesLastTool = true;
            }
            return cached.value;
        }

        const rawValue = String(byName.get(name) ?? '').trim();
        if (!rawValue) {
            throw new Error(`Variable "${name}" has an empty value`);
        }

        visiting.push(name);
        try {
            let value;
            const localDeps = new Set();
            const localFlags = { usesTool: false, usesLastTool: false };

            if (isExpression(rawValue)) {
                const exprBody = rawValue.trimStart().slice(1);
                value = evaluateMathExpression(exprBody, {
                    toolProps: options.toolProps ?? null,
                    lastToolProps: options.lastToolProps ?? null,
                    allowVarsPrefix: false,
                    allowLastTool: false,
                    disallowToolMember: false,
                    allowMissingTool: Boolean(options.allowMissingTool),
                    usedVars: localDeps,
                    flags: localFlags,
                    resolveVar: (depName) => resolve(depName, localDeps, localFlags),
                });
            } else {
                if (!PLAIN_NUMBER_REGEX.test(rawValue)) {
                    throw new Error(`Invalid number "${rawValue}" (prefix expressions with "=")`);
                }
                value = Number(rawValue);
                if (!Number.isFinite(value)) {
                    throw new Error(`Invalid number "${rawValue}"`);
                }
                if (Object.is(value, -0)) {
                    value = 0;
                }
            }

            const entry = { value, deps: localDeps, usesTool: localFlags.usesTool, usesLastTool: localFlags.usesLastTool };
            memo.set(name, entry);
            if (usedVarsOut) {
                for (const dep of localDeps) usedVarsOut.add(dep);
            }
            if (flagsOut) {
                if (localFlags.usesTool) flagsOut.usesTool = true;
                if (localFlags.usesLastTool) flagsOut.usesLastTool = true;
            }
            return value;
        } finally {
            visiting.pop();
        }
    }

    return { rows, byName, duplicates, resolve };
}

/**
 * Validate every row in `camVars` for display in the Variables pane.
 * Uses `DUMMY_TOOL_PROPS` to dry-run `tool.*`-dependent variables so syntax errors,
 * unknown tool properties, undefined references, and `/ 0` are flagged immediately.
 *
 * @returns {Array<{nameValid:boolean, nameError:string|null, valueValid:boolean, valueError:string|null, value:number|null, perOp:boolean}>}
 */
export function validateVarTable(camVars) {
    const rows = normalizeVars(camVars);
    const counts = new Map();
    for (const row of rows) {
        const trimmedName = row.name.trim();
        if (trimmedName) {
            counts.set(trimmedName, (counts.get(trimmedName) || 0) + 1);
        }
    }

    const dryResolver = createVarResolver(rows, {
        toolProps: DUMMY_TOOL_PROPS,
        allowMissingTool: false,
    });

    return rows.map((row) => {
        const trimmedName = row.name.trim();
        const trimmedValue = row.value.trim();
        let nameValid = true;
        let nameError = null;

        if (!trimmedName) {
            nameValid = false;
            nameError = 'Variable name is required';
        } else if (!IDENT_REGEX.test(trimmedName)) {
            nameValid = false;
            nameError = 'Name must start with a letter or underscore and contain only letters, numbers, and underscores';
        } else if (RESERVED_VAR_NAMES.has(trimmedName)) {
            nameValid = false;
            nameError = `"${trimmedName}" is a reserved name`;
        } else if ((counts.get(trimmedName) || 0) > 1) {
            nameValid = false;
            nameError = `Duplicate variable name "${trimmedName}"`;
        }

        let valueValid = true;
        let valueError = null;
        let value = null;
        let perOp = false;

        if (!trimmedValue) {
            valueValid = false;
            valueError = 'Value is required';
        } else if (!isExpression(trimmedValue)) {
            if (!PLAIN_NUMBER_REGEX.test(trimmedValue)) {
                valueValid = false;
                valueError = 'Enter a number or an expression starting with "="';
            } else {
                const parsed = Number(trimmedValue);
                if (!Number.isFinite(parsed)) {
                    valueValid = false;
                    valueError = 'Value must be a finite number';
                } else {
                    value = Object.is(parsed, -0) ? 0 : parsed;
                }
            }
        } else {
            try {
                // If the name itself is valid and unique, resolve via dryResolver to catch cycles cleanly.
                if (nameValid) {
                    const flags = { usesTool: false, usesLastTool: false };
                    const evaluated = dryResolver.resolve(trimmedName, new Set(), flags);
                    if (flags.usesTool) {
                        perOp = true;
                        value = null;
                    } else {
                        value = evaluated;
                    }
                } else {
                    // Still validate the expression text even if the variable name is currently invalid/duplicate.
                    const flags = { usesTool: false, usesLastTool: false };
                    const evaluated = evaluateMathExpression(trimmedValue.trimStart().slice(1), {
                        toolProps: DUMMY_TOOL_PROPS,
                        allowVarsPrefix: false,
                        allowLastTool: false,
                        disallowToolMember: false,
                        usedVars: new Set(),
                        flags,
                        resolveVar: (depName) => dryResolver.resolve(depName, new Set(), flags),
                    });
                    if (flags.usesTool) {
                        perOp = true;
                        value = null;
                    } else {
                        value = evaluated;
                    }
                }
            } catch (error) {
                valueValid = false;
                valueError = error.message || String(error);
            }
        }

        return {
            nameValid,
            nameError,
            valueValid,
            valueError,
            value,
            perOp,
        };
    });
}

/**
 * Evaluate a single numeric field on a CAM operation.
 * Returns metadata for both UI live previews/warnings and worker slice resolution.
 */
export function evaluateOpField(op, fieldName, rawVal, settings, fieldSpecOverride) {
    if (!isExpression(rawVal)) {
        return {
            isExpr: false,
            valid: true,
            displayValue: rawVal,
            internalValue: rawVal,
            warning: null,
            error: null,
            usedVars: new Set(),
        };
    }

    const opType = op?.type;
    const fieldSpec = fieldSpecOverride || OP_FIELD_META[opType]?.[fieldName] || { type: 'float', units: false };
    const unitScale = getUnitScale(settings);
    const hasTool = TOOL_BEARING_OPS.has(opType) && op?.tool !== undefined && op?.tool !== null;
    const toolProps = hasTool ? getToolProps(settings, op.tool, unitScale) : null;
    const resolver = createVarResolver(settings?.process?.camVars, { toolProps });
    const usedVars = new Set();
    const flags = { usesTool: false, usesLastTool: false };

    let rawResult;
    try {
        const exprBody = rawVal.trimStart().slice(1);
        rawResult = evaluateMathExpression(exprBody, {
            toolProps,
            lastToolProps: null,
            allowVarsPrefix: false,
            allowLastTool: false,
            disallowToolMember: false,
            usedVars,
            flags,
            resolveVar: (depName) => resolver.resolve(depName, usedVars, flags),
        });
    } catch (error) {
        return {
            isExpr: true,
            valid: false,
            displayValue: null,
            internalValue: null,
            warning: null,
            error: error.message || String(error),
            usedVars,
        };
    }

    let effective = rawResult;
    const warnings = [];

    // Apply integer rounding before bounds checking (matching inputs.js toInt ordering).
    if (fieldSpec.type === 'int') {
        const rounded = Math.round(effective);
        if (Math.abs(rounded - effective) > COERCE_EPSILON) {
            warnings.push(`rounded ${formatNumber(effective)} → ${rounded}`);
        }
        effective = rounded;
    }

    // Clamp to declared field bounds and warn only when clamping actually changes the value.
    const hasMin = typeof fieldSpec.min === 'number';
    const hasMax = typeof fieldSpec.max === 'number';
    if (hasMin || hasMax) {
        const lo = hasMin ? fieldSpec.min : -Infinity;
        const hi = hasMax ? fieldSpec.max : Infinity;
        const clamped = Math.min(hi, Math.max(lo, effective));
        if (Math.abs(clamped - effective) > COERCE_EPSILON) {
            const rangeText = hasMax && Number.isFinite(hi) ? `${lo}..${hi}` : `≥ ${lo}`;
            warnings.push(`clamped ${formatNumber(effective)} → ${formatNumber(clamped)} (range ${rangeText})`);
        }
        effective = clamped;
    }

    // Normalize degree fields to [0, 360) (matching inputs.js toDegsFloat semantics).
    if (fieldSpec.type === 'degs') {
        const normalized = ((effective % 360) + 360) % 360;
        if (Math.abs(normalized - effective) > COERCE_EPSILON) {
            warnings.push(`normalized ${formatNumber(effective)} → ${formatNumber(normalized)}`);
        }
        effective = normalized;
    }

    // Scale workspace-unit fields back into internal millimeters.
    const internalValue = fieldSpec.units
        ? (fieldSpec.type === 'int' ? Math.round(effective * unitScale) : effective * unitScale)
        : effective;

    return {
        isExpr: true,
        valid: true,
        rawDisplayValue: rawResult,
        displayValue: effective,
        internalValue,
        warning: warnings.length ? warnings.join('; ') : null,
        error: null,
        usedVars,
    };
}

/**
 * Coerce a legacy non-expression string already stored on an op record (in internal mm)
 * into a validated number without rescaling by display units.
 */
function coerceNonExprNumericField(rawVal, fieldSpec = { type: 'float', units: false }) {
    const trimmed = rawVal.trim();
    let parsed;
    if (trimmed === '') {
        parsed = 0;
    } else if (PLAIN_NUMBER_REGEX.test(trimmed)) {
        parsed = Number(trimmed);
    } else {
        return {
            isExpr: false,
            valid: false,
            displayValue: null,
            internalValue: null,
            warning: null,
            error: 'Enter a number or an expression starting with "="',
            usedVars: new Set(),
        };
    }

    if (!Number.isFinite(parsed)) {
        return {
            isExpr: false,
            valid: false,
            displayValue: null,
            internalValue: null,
            warning: null,
            error: 'Enter a number or an expression starting with "="',
            usedVars: new Set(),
        };
    }

    let effective = fieldSpec.type === 'int' ? Math.round(parsed) : parsed;
    const hasMin = typeof fieldSpec.min === 'number';
    const hasMax = typeof fieldSpec.max === 'number';
    if (hasMin || hasMax) {
        const lo = hasMin ? fieldSpec.min : -Infinity;
        const hi = hasMax ? fieldSpec.max : Infinity;
        effective = Math.min(hi, Math.max(lo, effective));
    }
    if (fieldSpec.type === 'degs') {
        effective = ((effective % 360) + 360) % 360;
    }
    if (Object.is(effective, -0)) {
        effective = 0;
    }

    return {
        isExpr: false,
        valid: true,
        displayValue: effective,
        internalValue: effective,
        warning: null,
        error: null,
        usedVars: new Set(),
    };
}

/**
 * Parse a live plain-numeric UI input string (in workspace display units) into an
 * internal-mm number for an op field. Returns `undefined` when empty or incomplete/invalid.
 */
export function parsePlainOpInput(opType, fieldName, rawText, settings, boundFn) {
    if (typeof rawText !== 'string') {
        return undefined;
    }
    const trimmed = rawText.trim();
    if (!trimmed || !PLAIN_NUMBER_REGEX.test(trimmed)) {
        return undefined;
    }
    const fieldSpec = OP_FIELD_META[opType]?.[fieldName] || { type: 'float', units: false };
    let effective = fieldSpec.type === 'int' ? parseInt(trimmed, 10) : Number(trimmed);
    if (!Number.isFinite(effective)) {
        return undefined;
    }
    if (typeof boundFn === 'function') {
        effective = boundFn(effective);
    } else {
        const hasMin = typeof fieldSpec.min === 'number';
        const hasMax = typeof fieldSpec.max === 'number';
        if (hasMin || hasMax) {
            const lo = hasMin ? fieldSpec.min : -Infinity;
            const hi = hasMax ? fieldSpec.max : Infinity;
            effective = Math.min(hi, Math.max(lo, effective));
        }
    }
    if (fieldSpec.type === 'degs') {
        effective = ((effective % 360) + 360) % 360;
    }
    const unitScale = getUnitScale(settings);
    const internalValue = fieldSpec.units
        ? (fieldSpec.type === 'int' ? Math.round(effective * unitScale) : effective * unitScale)
        : effective;
    if (!Number.isFinite(internalValue)) {
        return undefined;
    }
    return Object.is(internalValue, -0) ? 0 : internalValue;
}

/**
 * Resolve an operation field to a plain number for UI helpers (`updateIndex`, loop labels,
 * z-plane overlays, etc.). Returns `fallback` if the field is missing or invalid.
 */
export function evalOpNumeric(op, fieldName, settings, fallback = 0) {
    if (!op) {
        return fallback;
    }
    const rawVal = op[fieldName];
    if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
        return rawVal;
    }
    if (isExpression(rawVal)) {
        const result = evaluateOpField(op, fieldName, rawVal, settings);
        if (result.valid && typeof result.internalValue === 'number' && Number.isFinite(result.internalValue)) {
            return result.internalValue;
        }
        return fallback;
    }
    const parsed = parseFloat(rawVal);
    return Number.isFinite(parsed) ? parsed : fallback;
}

// ---------- JavaScript Filter Box Evaluator (supports `box` & `slices(slice, index)`) ----------

// JavaScript reserved words (plus `vars`, `tool`, `eval`, `arguments`) that must not be injected
// as bare `new Function` parameter names. Variables with these names remain accessible via `vars.<name>`.
const JS_RESERVED_WORDS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
    'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
    'import', 'in', 'instanceof', 'let', 'new', 'null', 'return', 'super', 'switch', 'this',
    'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'await',
    'implements', 'interface', 'package', 'private', 'protected', 'public', 'static',
    'arguments', 'eval', 'vars', 'tool',
]);

/**
 * Format a numeric `box` bound for the Layer Filter modal preview without turning `±Infinity` into `null`.
 */
function formatFilterBound(value) {
    if (value === null || value === undefined) return 'null';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return formatNumber(value);
}

/**
 * Format a concise live preview string for an evaluated contour/lathe filter object.
 */
function formatFilterPreview(obj) {
    const parts = [];
    if (obj.box) {
        const axes = Object.entries(obj.box)
            .map(([axis, range]) => `"${axis}":[${formatFilterBound(range[0])},${formatFilterBound(range[1])}]`)
            .join(',');
        parts.push(`{"box":{${axes}}}`);
    }
    if (typeof obj.slices === 'function') {
        parts.push('slices(slice, index) function');
    }
    return parts.join(' + ');
}

/**
 * Evaluate a contour/lathe JavaScript filter object using `new Function(...)` (matching historical
 * Kiri:Moto `eval()` semantics so `slices(slice, index)` callback functions work as intended),
 * with `vars`, `tool`, and valid non-keyword CAM variables injected in active workspace units.
 */
export function evaluateFilter(filterLines, settings, op) {
    const rawText = Array.isArray(filterLines)
        ? filterLines.map(line => String(line ?? '')).join('\n')
        : String(filterLines ?? '');
    const filterString = rawText.trim();

    if (!filterString) {
        return {
            valid: true,
            empty: true,
            obj: null,
            displayObj: null,
            preview: '',
            warning: null,
            error: null,
            usedVars: new Set(),
        };
    }

    const camVars = settings?.process?.camVars;
    const rows = normalizeVars(camVars);
    const knownNames = new Set();
    for (const row of rows) {
        const trimmedName = row.name.trim();
        if (trimmedName) {
            knownNames.add(trimmedName);
        }
    }

    const unitScale = getUnitScale(settings);
    const hasTool = TOOL_BEARING_OPS.has(op?.type) && op?.tool !== undefined && op?.tool !== null;
    const toolProps = hasTool ? getToolProps(settings, op.tool, unitScale) : null;
    const resolver = createVarResolver(camVars, { toolProps });
    const usedVars = new Set();

    try {
        // Statically collect and resolve referenced CAM variables first so errors surface immediately
        // and references inside lazy `slices(slice, index)` function bodies are tracked as used.
        const staticRefs = extractFilterVarRefs(filterString, knownNames);
        for (const varName of staticRefs) {
            usedVars.add(varName);
            resolver.resolve(varName, usedVars);
        }

        // Evaluate all valid non-error variables for this op's tool; unrelated broken variables are skipped
        // so they do not prevent an otherwise valid filter from evaluating.
        const varsRaw = {};
        for (const row of rows) {
            const name = row.name.trim();
            if (!name || !IDENT_REGEX.test(name) || RESERVED_VAR_NAMES.has(name) || resolver.duplicates.has(name)) {
                continue;
            }
            try {
                varsRaw[name] = resolver.resolve(name);
            } catch {
                // Referenced broken variables were already rejected in the staticRefs loop above.
            }
        }

        // Wrap `vars` in a Proxy so runtime reads during top-level evaluation also record `usedVars`.
        const varsProxy = new Proxy(varsRaw, {
            get(target, prop) {
                if (typeof prop === 'string' && knownNames.has(prop)) {
                    usedVars.add(prop);
                    return resolver.resolve(prop, usedVars);
                }
                return target[prop];
            },
        });

        const bareVarNames = Object.keys(varsRaw).filter(name => !JS_RESERVED_WORDS.has(name));
        const paramNames = ['vars', 'tool', ...bareVarNames];
        const paramValues = [
            varsProxy,
            toolProps ?? undefined,
            ...bareVarNames.map(name => varsRaw[name]),
        ];

        const filterFactory = new Function(...paramNames, `return (\n${filterString}\n);`);
        const obj = filterFactory(...paramValues);

        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            throw new Error('Filter must return an object with "box" and/or "slices"');
        }
        if (!('box' in obj) && !('slices' in obj)) {
            throw new Error('Filter must return an object with "box" and/or "slices"');
        }
        if (obj.slices !== undefined && typeof obj.slices !== 'function') {
            throw new Error('Filter "slices" must be a function, e.g. slices(slice, index) { return ... }');
        }
        if (obj.box !== undefined) {
            if (!obj.box || typeof obj.box !== 'object' || Array.isArray(obj.box)) {
                throw new Error('Filter "box" must be an object with x, y, and/or z ranges');
            }
            for (const [axisKey, range] of Object.entries(obj.box)) {
                if (axisKey !== 'x' && axisKey !== 'y' && axisKey !== 'z') {
                    throw new Error(`Unknown box axis "${axisKey}" (expected x, y, or z)`);
                }
                if (!Array.isArray(range) || range.length !== 2) {
                    throw new Error(`Filter "box.${axisKey}" must be a 2-element [min, max] array`);
                }
                for (const bound of range) {
                    if (bound !== null && bound !== undefined && (typeof bound !== 'number' || Number.isNaN(bound))) {
                        throw new Error(`Filter "box.${axisKey}" bounds must be numbers, null, undefined, or ±Infinity`);
                    }
                }
            }
        }

        const preview = formatFilterPreview(obj);
        return {
            valid: true,
            empty: false,
            obj,
            displayObj: obj.box ? { box: obj.box } : null,
            preview,
            warning: null,
            error: null,
            usedVars,
        };
    } catch (error) {
        return {
            valid: false,
            empty: false,
            obj: null,
            displayObj: null,
            preview: '',
            warning: null,
            error: error.message || String(error),
            usedVars,
        };
    }
}

// ---------- Custom G-Code Macro Analyzer (jsep, NO eval) ----------

/**
 * Recursively inspect a jsep AST parsed from a `{...}` G-code macro block,
 * enforcing `tool.<prop>` -> `last_tool.<prop>` rules and validating user variables.
 */
function walkGCodeAst(node, resolver, usedVars, flags) {
    if (!node) return;
    switch (node.type) {
        case 'Compound':
            throw new Error('Unexpected multiple expressions inside gcode macro');

        case 'Literal':
        case 'ThisExpression':
            return;

        case 'MemberExpression': {
            if (!node.computed && node.object?.type === 'Identifier' && node.property?.type === 'Identifier') {
                const objectName = node.object.name;
                const propName = node.property.name;
                if (objectName === 'tool') {
                    throw new Error(`Use "last_tool.${propName}" instead of "tool.${propName}" in custom gcode`);
                }
                if (objectName === 'last_tool') {
                    if (!TOOL_PROP_NAMES.has(propName)) {
                        throw new Error(`Unknown tool property "last_tool.${propName}"`);
                    }
                    flags.usesLastTool = true;
                    return;
                }
            }
            walkGCodeAst(node.object, resolver, usedVars, flags);
            if (node.computed) {
                walkGCodeAst(node.property, resolver, usedVars, flags);
            }
            return;
        }

        case 'Identifier': {
            const ident = node.name;
            if (ident === 'last_tool') {
                throw new Error('Use a property on "last_tool", e.g. "last_tool.diam" or "last_tool.radius"');
            }
            // Bare `{tool}` or any other built-in G-code macro identifier is allowed.
            if (GCODE_BUILTIN_NAMES.has(ident)) {
                return;
            }
            // User-defined variable: resolve to verify validity and capture transitive deps.
            if (resolver.byName.has(ident) || resolver.duplicates.has(ident)) {
                usedVars.add(ident);
                const depFlags = { usesTool: false, usesLastTool: false };
                resolver.resolve(ident, usedVars, depFlags);
                if (depFlags.usesTool || depFlags.usesLastTool) {
                    flags.usesLastTool = true;
                }
                return;
            }
            throw new Error(`Undefined variable "${ident}" in gcode macro`);
        }

        case 'BinaryExpression':
            walkGCodeAst(node.left, resolver, usedVars, flags);
            walkGCodeAst(node.right, resolver, usedVars, flags);
            return;

        case 'UnaryExpression':
            walkGCodeAst(node.argument, resolver, usedVars, flags);
            return;

        case 'CallExpression':
            walkGCodeAst(node.callee, resolver, usedVars, flags);
            for (const arg of node.arguments || []) {
                walkGCodeAst(arg, resolver, usedVars, flags);
            }
            return;

        case 'ConditionalExpression':
            walkGCodeAst(node.test, resolver, usedVars, flags);
            walkGCodeAst(node.consequent, resolver, usedVars, flags);
            walkGCodeAst(node.alternate, resolver, usedVars, flags);
            return;

        case 'ArrayExpression':
            for (const elem of node.elements || []) {
                walkGCodeAst(elem, resolver, usedVars, flags);
            }
            return;

        case 'ObjectExpression':
            for (const prop of node.properties || []) {
                walkGCodeAst(prop, resolver, usedVars, flags);
            }
            return;

        case 'Property':
            if (node.computed) {
                walkGCodeAst(node.key, resolver, usedVars, flags);
            }
            walkGCodeAst(node.value, resolver, usedVars, flags);
            return;

        case 'SequenceExpression':
            for (const expr of node.expressions || []) {
                walkGCodeAst(expr, resolver, usedVars, flags);
            }
            return;

        default:
            throw new Error(`Unsupported syntax "${node.type}" in gcode macro`);
    }
}

/**
 * Parse and validate a JavaScript-like macro token inside `{...}` in a G-code line using jsep.
 */
function analyzeMacroBlock(blockText, resolver, prevToolProps, usedVars, flags) {
    const trimmed = blockText.trim();
    if (!trimmed) {
        throw new Error('Empty gcode macro "{}"');
    }
    const ast = jsep(trimmed);
    walkGCodeAst(ast, resolver, usedVars, flags);
}

/**
 * Analyze `{...}` macro expressions inside custom G-code lines (`gcode` op or laser scripts).
 * Enforces the `last_tool` rule:
 *   - Direct `tool.<prop>` is rejected with an error directing users to `last_tool.<prop>`.
 *   - Using `last_tool.<prop>` or a `tool.*`-dependent user variable:
 *     - errors if no preceding tool-bearing op exists (`prevToolId == null`);
 *     - emits a yellow warning if a preceding tool exists (custom gcode tool changes are not tracked).
 */
export function analyzeGCodeLines(lines, settings, prevToolId = null, opts = {}) {
    const lineList = Array.isArray(lines)
        ? lines.map(line => String(line ?? ''))
        : typeof lines === 'string' && lines.length
            ? lines.split('\n')
            : [];

    const unitScale = getUnitScale(settings);
    const hasPrevTool = prevToolId !== undefined && prevToolId !== null;
    const prevToolProps = hasPrevTool ? getToolProps(settings, prevToolId, unitScale) : null;
    // Allow missing tool during macro scan so we can report the clearer gcode-specific error below
    // once we know whether `last_tool` or a tool-dependent variable was actually referenced.
    const resolver = createVarResolver(settings?.process?.camVars, {
        toolProps: prevToolProps,
        allowMissingTool: true,
    });
    const usedVars = new Set();
    const flags = { usesTool: false, usesLastTool: false };

    try {
        for (const line of lineList) {
            let searchFrom = 0;
            while (searchFrom < line.length) {
                const openIdx = line.indexOf('{', searchFrom);
                if (openIdx < 0) break;
                const closeIdx = line.indexOf('}', openIdx + 1);
                if (closeIdx < 0) {
                    throw new Error('Unclosed "{" in gcode macro');
                }
                const block = line.slice(openIdx + 1, closeIdx);
                analyzeMacroBlock(block, resolver, prevToolProps, usedVars, flags);
                searchFrom = closeIdx + 1;
            }
        }
    } catch (error) {
        return {
            valid: false,
            error: error.message || String(error),
            warning: null,
            usedVars,
            usesLastTool: flags.usesLastTool,
            lastToolProps: prevToolProps,
        };
    }

    if (flags.usesLastTool) {
        if (!hasPrevTool || !prevToolProps) {
            return {
                valid: false,
                error: 'No tool has been defined before this gcode operation (cannot evaluate last_tool)',
                warning: null,
                usedVars,
                usesLastTool: true,
                lastToolProps: null,
            };
        }
        return {
            valid: true,
            error: null,
            warning: 'Tool changes emitted by custom gcode are not tracked; last_tool refers to the tool from the previous operation',
            usedVars,
            usesLastTool: true,
            lastToolProps: prevToolProps,
        };
    }

    return {
        valid: true,
        error: null,
        warning: null,
        usedVars,
        usesLastTool: false,
        lastToolProps: prevToolProps,
    };
}

// ---------- Operation Variable Usage Analysis ----------

/**
 * Walk a jsep AST and collect known variable names referenced directly (skipping constants,
 * reserved names, function callees, object keys, and `.prop` member names except `vars.<name>`).
 */
function collectAstVarRefs(node, knownNames, refs, { allowVarsPrefix = false, excludedNames = RESERVED_VAR_NAMES, inspectExprStrings = false } = {}) {
    if (!node) return;
    switch (node.type) {
        case 'Literal':
            if (inspectExprStrings && typeof node.value === 'string' && isExpression(node.value.trim())) {
                for (const name of extractDirectVarRefs(node.value.trim().slice(1), knownNames, allowVarsPrefix)) {
                    refs.add(name);
                }
            }
            return;
        case 'Identifier':
            if (knownNames.has(node.name) && !excludedNames.has(node.name)) {
                refs.add(node.name);
            }
            return;
        case 'MemberExpression':
            if (!node.computed && allowVarsPrefix && node.object?.type === 'Identifier' && node.object.name === 'vars' && node.property?.type === 'Identifier') {
                if (knownNames.has(node.property.name) && !excludedNames.has(node.property.name)) {
                    refs.add(node.property.name);
                }
                return;
            }
            collectAstVarRefs(node.object, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            if (node.computed) {
                collectAstVarRefs(node.property, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            return;
        case 'CallExpression':
            // Skip non-computed identifier callee (function name) and inspect arguments only.
            if (node.callee?.type !== 'Identifier') {
                collectAstVarRefs(node.callee, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            for (const arg of node.arguments || []) {
                collectAstVarRefs(arg, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            return;
        case 'BinaryExpression':
            collectAstVarRefs(node.left, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            collectAstVarRefs(node.right, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            return;
        case 'UnaryExpression':
            collectAstVarRefs(node.argument, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            return;
        case 'ConditionalExpression':
            collectAstVarRefs(node.test, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            collectAstVarRefs(node.consequent, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            collectAstVarRefs(node.alternate, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            return;
        case 'ArrayExpression':
            for (const elem of node.elements || []) {
                collectAstVarRefs(elem, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            return;
        case 'ObjectExpression':
            for (const prop of node.properties || []) {
                collectAstVarRefs(prop, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            return;
        case 'Property':
            if (node.computed) {
                collectAstVarRefs(node.key, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            collectAstVarRefs(node.value, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            return;
        case 'SequenceExpression':
        case 'Compound': {
            const list = node.expressions || node.body || [];
            for (const child of list) {
                collectAstVarRefs(child, knownNames, refs, { allowVarsPrefix, excludedNames, inspectExprStrings });
            }
            return;
        }
        default:
            return;
    }
}

/**
 * Extract identifier names referenced directly as variables inside a math expression string
 * (without leading `=`), walking the jsep AST when valid and falling back to a compact regex
 * scan if jsep throws on an incomplete/broken edit.
 */
function extractDirectVarRefs(rawExpr, knownNames, allowVarsPrefix = false) {
    const refs = new Set();
    const text = String(rawExpr ?? '').trim();
    if (!text) {
        return refs;
    }
    try {
        collectAstVarRefs(jsep(text), knownNames, refs, { allowVarsPrefix });
    } catch {
        const identMatches = text.matchAll(/(?:\bvars\s*\.\s*([A-Za-z_][A-Za-z0-9_]*))|(?<!\.)\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g);
        for (const match of identMatches) {
            const candidate = match[1] || match[2];
            if (candidate && knownNames.has(candidate) && !RESERVED_VAR_NAMES.has(candidate)) {
                refs.add(candidate);
            }
        }
    }
    return refs;
}

/**
 * Extract known variable names referenced inside a JavaScript filter string (including inside
 * `slices(slice, index)` function bodies). Strips block/line comments and quoted strings,
 * ignoring object keys (`ident:`), method headers (`ident(...) {`), and `.prop` accesses
 * other than `vars.<name>`.
 */
function extractFilterVarRefs(filterLines, knownNames) {
    const refs = new Set();
    const rawText = Array.isArray(filterLines)
        ? filterLines.map(line => String(line ?? '')).join('\n')
        : String(filterLines ?? '');
    const withoutComments = rawText
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/[^\n]*/g, ' ');
    if (!withoutComments.trim()) {
        return refs;
    }
    const withoutStrings = withoutComments.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ' ');
    const identMatches = withoutStrings.matchAll(/(?:\bvars\s*\.\s*([A-Za-z_][A-Za-z0-9_]*))|(?<!\.)\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?::|\([^)]*\)\s*\{))/g);
    for (const match of identMatches) {
        const candidate = match[1] || match[2];
        if (candidate && knownNames.has(candidate) && !RESERVED_VAR_NAMES.has(candidate)) {
            refs.add(candidate);
        }
    }
    return refs;
}

/**
 * Extract known variable names from `{...}` blocks inside custom G-code/laser scripts so
 * valid references in other blocks still count as used even when one macro block has an error.
 */
function extractGCodeVarRefs(scriptVal, knownNames) {
    const refs = new Set();
    const lineList = Array.isArray(scriptVal)
        ? scriptVal.map(line => String(line ?? ''))
        : typeof scriptVal === 'string' && scriptVal.length
            ? scriptVal.split('\n')
            : [];
    const excludedNames = new Set([...RESERVED_VAR_NAMES, ...GCODE_BUILTIN_NAMES]);
    for (const line of lineList) {
        const blockMatches = line.matchAll(/\{([^}]*)\}/g);
        for (const match of blockMatches) {
            const body = match[1].trim();
            if (!body) continue;
            try {
                collectAstVarRefs(jsep(body), knownNames, refs, { excludedNames });
            } catch {
                const stripped = body.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ' ');
                const identMatches = stripped.matchAll(/(?<!\.)\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g);
                for (const identMatch of identMatches) {
                    const ident = identMatch[1];
                    if (ident && knownNames.has(ident) && !excludedNames.has(ident)) {
                        refs.add(ident);
                    }
                }
            }
        }
    }
    return refs;
}

/**
 * Collect the set of all user-defined variable names used directly or transitively
 * by any operation in `settings.process.ops` or `settings.process.op2` (including disabled ops,
 * skipping `|` dividers and non-object/array entries).
 *
 * Disconnected variable chains (e.g. `a = 1`, `b = =a + 1` with no op referencing `a` or `b`)
 * are NOT included, so both are accurately reported as unused.
 *
 * @returns {Set<string>}
 */
export function getUsedVariableNames(settings) {
    const rows = normalizeVars(settings?.process?.camVars);
    const varValueByName = new Map();
    const knownNames = new Set();

    for (const row of rows) {
        const trimmedName = row.name.trim();
        if (!trimmedName) continue;
        knownNames.add(trimmedName);
        if (!varValueByName.has(trimmedName)) {
            varValueByName.set(trimmedName, row.value);
        }
    }

    const usedVars = new Set();
    if (knownNames.size === 0) {
        return usedVars;
    }

    const allOps = [
        ...(Array.isArray(settings?.process?.ops) ? settings.process.ops : []),
        ...(Array.isArray(settings?.process?.op2) ? settings.process.op2 : []),
    ];

    // Seed BFS queue with direct (and resolver-discovered transitive) refs from every operation.
    const queue = [];
    const enqueue = (name) => {
        if (!name || !knownNames.has(name) || usedVars.has(name)) {
            return;
        }
        usedVars.add(name);
        queue.push(name);
    };

    for (const op of allOps) {
        if (!op || typeof op !== 'object' || Array.isArray(op) || op.type === '|') {
            continue;
        }

        // 1. Numeric operation fields declared in OP_FIELD_META.
        const fieldMeta = OP_FIELD_META[op.type] || {};
        for (const fieldName of Object.keys(fieldMeta)) {
            const rawVal = op[fieldName];
            if (!isExpression(rawVal)) {
                continue;
            }
            const fieldResult = evaluateOpField(op, fieldName, rawVal, settings, fieldMeta[fieldName]);
            for (const depName of fieldResult.usedVars) {
                enqueue(depName);
            }
            // Fallback scan so valid references in broken expressions still count as used.
            if (!fieldResult.valid) {
                for (const depName of extractDirectVarRefs(rawVal.trimStart().slice(1), knownNames, false)) {
                    enqueue(depName);
                }
            }
        }

        // 2. JavaScript contour / lathe filter box or slices() callback.
        if (FILTER_OPS.has(op.type) && op.filter) {
            const filterResult = evaluateFilter(op.filter, settings, op);
            for (const depName of filterResult.usedVars) {
                enqueue(depName);
            }
            if (!filterResult.valid) {
                for (const depName of extractFilterVarRefs(op.filter, knownNames)) {
                    enqueue(depName);
                }
            }
        }

        // 3. Custom gcode and laser scripts.
        const scriptFields = SCRIPT_OP_FIELDS[op.type] || [];
        for (const scriptField of scriptFields) {
            const scriptVal = op[scriptField];
            if (!scriptVal) continue;
            const scriptResult = analyzeGCodeLines(scriptVal, settings, null);
            for (const depName of scriptResult.usedVars) {
                enqueue(depName);
            }
            if (!scriptResult.valid) {
                for (const depName of extractGCodeVarRefs(scriptVal, knownNames)) {
                    enqueue(depName);
                }
            }
        }
    }

    // Expand transitive dependencies across variable definitions (BFS terminates safely on cycles).
    while (queue.length > 0) {
        const varName = queue.shift();
        const rawValue = String(varValueByName.get(varName) ?? '').trim();
        if (!isExpression(rawValue)) {
            continue;
        }
        for (const depName of extractDirectVarRefs(rawValue.slice(1), knownNames, false)) {
            enqueue(depName);
        }
    }

    return usedVars;
}

// ---------- Full Operation Validation, Resolution & Export Formatting ----------

/**
 * Find the tool ID of the most recent active (non-disabled) non-`gcode` tool-bearing op
 * before `opIndex` (stopping at any `|` end-of-chain marker).
 */
export function getPrecedingToolId(ops, opIndex) {
    if (!Array.isArray(ops) || opIndex <= 0) {
        return null;
    }
    let lastToolId = null;
    const limit = Math.min(opIndex, ops.length);
    for (let i = 0; i < limit; i++) {
        const candidate = ops[i];
        if (!candidate || Array.isArray(candidate)) continue;
        if (candidate.type === '|') break;
        if (candidate.disabled) continue;
        if (candidate.type !== 'gcode' && TOOL_BEARING_OPS.has(candidate.type) && candidate.tool != null) {
            lastToolId = candidate.tool;
        }
    }
    return lastToolId;
}

/**
 * Validate all expression fields, `filter`, and gcode scripts on a single CAM op.
 */
export function validateOp(op, settings, prevToolId = null) {
    const errors = [];
    const warnings = [];
    const fieldResults = {};
    const usedVars = new Set();

    if (!op || op.type === '|') {
        return { valid: true, errors, warnings, fieldResults, usedVars };
    }

    const fieldMeta = OP_FIELD_META[op.type] || {};
    for (const fieldName of Object.keys(fieldMeta)) {
        const rawVal = op[fieldName];
        if (isExpression(rawVal)) {
            const result = evaluateOpField(op, fieldName, rawVal, settings, fieldMeta[fieldName]);
            fieldResults[fieldName] = result;
            for (const dep of result.usedVars) usedVars.add(dep);
            if (!result.valid) {
                errors.push({ opType: op.type, field: fieldName, message: result.error });
            } else if (result.warning) {
                warnings.push({ opType: op.type, field: fieldName, message: result.warning });
            }
        } else if (typeof rawVal === 'string') {
            // Coerce legacy numeric strings (e.g. "0") to numbers and reject non-'=' text strings
            // so string values never leak into slice math (where "0" is truthy).
            const result = coerceNonExprNumericField(rawVal, fieldMeta[fieldName]);
            fieldResults[fieldName] = result;
            if (!result.valid) {
                errors.push({ opType: op.type, field: fieldName, message: result.error });
            }
        }
    }

    if (FILTER_OPS.has(op.type) && op.filter) {
        const filterResult = evaluateFilter(op.filter, settings, op);
        fieldResults.filter = filterResult;
        for (const dep of filterResult.usedVars) usedVars.add(dep);
        if (!filterResult.valid) {
            errors.push({ opType: op.type, field: 'filter', message: filterResult.error });
        } else if (filterResult.warning) {
            warnings.push({ opType: op.type, field: 'filter', message: filterResult.warning });
        }
    }

    const scriptFields = SCRIPT_OP_FIELDS[op.type] || [];
    for (const scriptField of scriptFields) {
        const scriptVal = op[scriptField];
        if (!scriptVal) continue;
        const scriptResult = analyzeGCodeLines(scriptVal, settings, prevToolId);
        fieldResults[scriptField] = scriptResult;
        for (const dep of scriptResult.usedVars) usedVars.add(dep);
        if (!scriptResult.valid) {
            errors.push({ opType: op.type, field: scriptField, message: scriptResult.error });
        } else if (scriptResult.warning) {
            warnings.push({ opType: op.type, field: scriptField, message: scriptResult.warning });
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        fieldResults,
        usedVars,
    };
}

/**
 * Evaluate and resolve all active CAM operations (enabled, before `|`) into shallow clones
 * without mutating `settings.process.ops`.
 *
 * Each resolved op carries:
 *   - evaluated numeric field values (in internal mm where `units: true`)
 *   - `_resolvedFilter` (for `contour` / `lathe`)
 *   - `_gcodeLastToolId` (for `gcode` / laser script ops)
 *   - `_opVarValues`: ordered array `[{ name, value }]` of all direct + transitive user variables
 *     referenced by the op, evaluated in active workspace display units.
 */
export function resolveOpsForRun(settings) {
    const rawOps = settings?.process?.ops || [];
    const camVars = settings?.process?.camVars || [];
    const unitScale = getUnitScale(settings);
    const resolvedOps = [];
    const errors = [];
    const warnings = [];
    let prevToolId = null;

    for (const op of rawOps) {
        if (!op || Array.isArray(op)) continue;
        if (op.type === '|') break;
        if (op.disabled) continue;

        const validation = validateOp(op, settings, prevToolId);
        if (!validation.valid) {
            errors.push(...validation.errors);
        }
        if (validation.warnings.length) {
            warnings.push(...validation.warnings);
        }

        const cloned = { ...op };
        for (const [fieldName, result] of Object.entries(validation.fieldResults)) {
            if (fieldName === 'filter') {
                if (result.valid && !result.empty) {
                    cloned._resolvedFilter = result.obj;
                }
            } else if (SCRIPT_OP_FIELDS[op.type]?.includes(fieldName)) {
                cloned._gcodeLastToolId = prevToolId;
            } else if (result.valid) {
                cloned[fieldName] = result.internalValue;
            }
        }

        // Preserve `_gcodeLastToolId` on gcode ops even when script is empty or uses bare `{last_tool.*}`.
        if (Object.prototype.hasOwnProperty.call(SCRIPT_OP_FIELDS, op.type)) {
            cloned._gcodeLastToolId = prevToolId;
        }

        // Compute ordered evaluated display values for all direct + transitive variables used by this op.
        const opVarValues = [];
        if (validation.usedVars.size > 0) {
            const effectiveToolId = (op.type !== 'gcode' && TOOL_BEARING_OPS.has(op.type) && op.tool != null)
                ? op.tool
                : prevToolId;
            const toolProps = effectiveToolId != null ? getToolProps(settings, effectiveToolId, unitScale) : null;
            const resolver = createVarResolver(camVars, { toolProps });
            for (const varName of validation.usedVars) {
                try {
                    const value = resolver.resolve(varName);
                    opVarValues.push({ name: varName, value });
                } catch {
                    // Errors were already recorded in `validation.errors`.
                }
            }
        }
        cloned._opVarValues = opVarValues;

        resolvedOps.push(cloned);

        if (op.type !== 'gcode' && TOOL_BEARING_OPS.has(op.type) && op.tool != null) {
            prevToolId = op.tool;
        }
    }

    return {
        ok: errors.length === 0,
        resolvedOps,
        errors,
        warnings,
    };
}

/**
 * Evaluate all valid user-defined variables in active workspace display units for G-code export.
 * Tool-dependent variables are evaluated against `op.tool`, `op._gcodeLastToolId`, or `activeToolId`,
 * and cleanly skipped when no tool is active.
 */
export function evalExportVarsForOp(settings, op, activeToolId = null) {
    const camVars = settings?.process?.camVars;
    const rows = normalizeVars(camVars);
    if (!rows.length) {
        return {};
    }
    const unitScale = getUnitScale(settings);
    const effectiveToolId = (op && op.type !== 'gcode' && TOOL_BEARING_OPS.has(op.type) && op.tool != null)
        ? op.tool
        : (op?._gcodeLastToolId ?? activeToolId ?? null);
    const toolProps = effectiveToolId != null ? getToolProps(settings, effectiveToolId, unitScale) : null;
    const resolver = createVarResolver(rows, { toolProps });
    const out = {};

    for (const row of rows) {
        const name = row.name.trim();
        if (!name || !IDENT_REGEX.test(name) || RESERVED_VAR_NAMES.has(name) || GCODE_BUILTIN_NAMES.has(name)) {
            continue;
        }
        if (resolver.duplicates.has(name)) {
            continue;
        }
        try {
            out[name] = resolver.resolve(name);
        } catch {
            // Skip variables that require a tool when none is active or that have errors.
        }
    }
    return out;
}

/**
 * Format the global `{vars}` G-code comment block showing each user-defined variable's
 * un-evaluated raw expression/value. Returns an empty string when no variables are defined.
 */
export function formatGlobalVarsComment(camVars) {
    const rows = normalizeVars(camVars).filter(row => row.name.trim().length > 0);
    if (!rows.length) {
        return '';
    }
    return [
        '; --- variables ---',
        ...rows.map(row => `; ${row.name.trim()} = ${row.value.trim()}`),
    ].join('\n');
}

/**
 * Format the per-operation `{op_vars}` G-code comment block listing every variable used
 * directly or transitively by the operation with its evaluated workspace-unit value.
 * Returns an empty string when the operation uses no variables.
 */
export function formatOpVarsComment(opVarValues) {
    if (!Array.isArray(opVarValues) || opVarValues.length === 0) {
        return '';
    }
    return opVarValues
        .map(entry => `; var ${entry.name} = ${formatNumber(entry.value)}`)
        .join('\n');
}

// ---------- JSON Import / Export Helpers ----------

/**
 * Serialize `camVars` into a pretty-printed 2-space indented JSON object string.
 * Plain finite numbers serialize as JSON numbers; expressions (leading `=`) and any
 * other non-numeric values serialize as trimmed strings. Entries with empty names are skipped.
 */
export function exportVarsToJSON(camVars) {
    const rows = normalizeVars(camVars);
    const output = {};
    for (const row of rows) {
        const name = row.name.trim();
        if (!name) continue;
        const rawValue = row.value.trim();
        if (!isExpression(rawValue) && PLAIN_NUMBER_REGEX.test(rawValue)) {
            const numericValue = Number(rawValue);
            if (Number.isFinite(numericValue)) {
                output[name] = Object.is(numericValue, -0) ? 0 : numericValue;
                continue;
            }
        }
        output[name] = rawValue;
    }
    return JSON.stringify(output, null, 2);
}

/**
 * Parse and validate a JSON string representing CAM variables.
 * Accepts only a plain object `{ "name": number | string, ... }` matching the export format.
 *
 * Returns `{ ok: false, error }` for invalid JSON, unsupported shapes/value types,
 * or invalid/reserved/duplicate variable names. Expression-level diagnostics are returned
 * in `warnings` so `merge` imports can reference variables that already exist in the workspace.
 */
export function parseVarsFromJSON(jsonText) {
    const trimmed = String(jsonText ?? '').trim();
    if (!trimmed) {
        return { ok: false, error: 'Paste a JSON object of variables' };
    }

    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (error) {
        return { ok: false, error: `Invalid JSON: ${error.message}` };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'JSON must be an object { "name": value }' };
    }

    const vars = [];
    for (const [key, rawValue] of Object.entries(parsed)) {
        if (typeof rawValue === 'number') {
            if (!Number.isFinite(rawValue)) {
                return { ok: false, error: `Variable "${key}" has a non-finite number value` };
            }
        } else if (typeof rawValue !== 'string') {
            return { ok: false, error: `Variable "${key}" must have a number or string value` };
        }
        vars.push({ name: key.trim(), value: String(rawValue).trim() });
    }

    const seenNames = new Set();
    for (const entry of vars) {
        if (!entry.name) {
            return { ok: false, error: 'Variable name cannot be empty' };
        }
        if (!IDENT_REGEX.test(entry.name)) {
            return { ok: false, error: `Invalid variable name "${entry.name}"` };
        }
        if (RESERVED_VAR_NAMES.has(entry.name)) {
            return { ok: false, error: `"${entry.name}" is a reserved name` };
        }
        if (seenNames.has(entry.name)) {
            return { ok: false, error: `Duplicate variable name "${entry.name}"` };
        }
        seenNames.add(entry.name);
    }

    const statuses = validateVarTable(vars);
    const warnings = [];
    for (let i = 0; i < statuses.length; i++) {
        if (!statuses[i].valueValid) {
            warnings.push(`${vars[i].name}: ${statuses[i].valueError}`);
        }
    }

    return { ok: true, vars, warnings };
}

/**
 * Combine imported variables with existing `camVars`.
 * - `'replace'`: returns a fresh copy of `importedVars`
 * - `'merge'`: updates matching existing variables (by trimmed name) in place and appends new ones
 */
export function mergeVars(existingCamVars, importedVars, mode = 'merge') {
    const incoming = normalizeVars(importedVars).map(row => ({
        name: row.name.trim(),
        value: row.value.trim(),
    }));
    if (mode === 'replace') {
        return incoming;
    }
    const result = normalizeVars(existingCamVars).map(row => ({ ...row }));
    for (const entry of incoming) {
        const matchIndex = result.findIndex(existing => existing.name.trim() === entry.name);
        if (matchIndex >= 0) {
            result[matchIndex] = { name: entry.name, value: entry.value };
        } else {
            result.push({ name: entry.name, value: entry.value });
        }
    }
    return result;
}
