/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { Tool } from './tool.js';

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

// Built-in math functions with explicit min/max arity checks for safe evaluation.
const MATH_FUNCTIONS = Object.freeze({
    abs: { min: 1, max: 1, fn: (x) => Math.abs(x) },
    round: { min: 1, max: 1, fn: (x) => Math.round(x) },
    floor: { min: 1, max: 1, fn: (x) => Math.floor(x) },
    ceil: { min: 1, max: 1, fn: (x) => Math.ceil(x) },
    sqrt: { min: 1, max: 1, fn: (x) => Math.sqrt(x) },
    sin: { min: 1, max: 1, fn: (x) => Math.sin(x) },
    cos: { min: 1, max: 1, fn: (x) => Math.cos(x) },
    tan: { min: 1, max: 1, fn: (x) => Math.tan(x) },
    deg: { min: 1, max: 1, fn: (x) => (x * 180) / Math.PI },
    rad: { min: 1, max: 1, fn: (x) => (x * Math.PI) / 180 },
    pow: { min: 2, max: 2, fn: (base, exponent) => Math.pow(base, exponent) },
    atan2: { min: 2, max: 2, fn: (y, x) => Math.atan2(y, x) },
    clamp: { min: 3, max: 3, fn: (value, low, high) => Math.min(Math.max(value, low), high) },
    min: { min: 1, max: Infinity, fn: (...args) => Math.min(...args) },
    max: { min: 1, max: Infinity, fn: (...args) => Math.max(...args) },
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
    'neck_diam',
    'thread_angle',
    'thread_teeth',
    'thread_pitch',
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
    neck_diam: 4,
    thread_angle: 60,
    thread_teeth: 1,
    thread_pitch: 1,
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
    'thread',
]);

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
        leave: { type: 'float', units: true },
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
        fillet_len: { type: 'float', units: true, min: 0.1, max: 100.0 },
        fillet_ang: { type: 'float', units: false, min: 1, max: 89.0 },
        fillet_min_ang: { type: 'float', units: false, min: 0, max: 88.0 },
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
        ov_topz: { type: 'float', units: true },
        ov_botz: { type: 'float', units: true },
    },
    register: {
        spindle: { type: 'int', units: false },
        rate: { type: 'int', units: true },
        feed: { type: 'int', units: true },
        down: { type: 'float', units: true, min: 0, max: Infinity },
        dwell: { type: 'float', units: false },
        lift: { type: 'float', units: true },
        offset: { type: 'float', units: true },
        thru: { type: 'float', units: true },
    },
    helical: {
        spindle: { type: 'int', units: false },
        rate: { type: 'float', units: true },
        feed: { type: 'float', units: true },
        down: { type: 'float', units: true, min: 0, max: Infinity },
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
    // Forward-compatible entries for thread milling operations on jeffs-working-branch.
    thread: {
        pitch: { type: 'float', units: true, min: 0, max: Infinity },
        radialDepth: { type: 'float', units: true, min: 0, max: Infinity },
        pitchOffset: { type: 'float', units: true },
        passes: { type: 'int', units: false, min: 1, max: 50 },
        springPasses: { type: 'int', units: false, min: 0, max: 10 },
        spindle: { type: 'int', units: false },
        feed: { type: 'float', units: true },
        rate: { type: 'float', units: true },
        topOffset: { type: 'float', units: true },
        threadDepth: { type: 'float', units: true, min: 0, max: Infinity },
        bottomClear: { type: 'float', units: true, min: 0, max: Infinity },
        thru: { type: 'float', units: true, min: 0, max: Infinity },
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
    // Support threadmill helpers when present (jeffs-working-branch) and raw fields on rel-next.
    const neckDiamMm = typeof toolInstance.neckDiameter === 'function'
        ? safeFinite(toolInstance.neckDiameter())
        : safeFinite((rawTool.neck_diam ?? 0) * toolInstance.unitScale());
    const threadAngle = typeof toolInstance.threadAngle === 'function'
        ? safeFinite(toolInstance.threadAngle())
        : safeFinite(rawTool.thread_angle ?? 0);
    const threadTeeth = typeof toolInstance.threadTeeth === 'function'
        ? safeFinite(toolInstance.threadTeeth())
        : safeFinite(rawTool.thread_teeth ?? 0);
    const threadPitchMm = typeof toolInstance.threadPitch === 'function'
        ? safeFinite(toolInstance.threadPitch())
        : safeFinite((rawTool.thread_pitch ?? 0) * toolInstance.unitScale());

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
        neck_diam: neckDiamMm / scale,
        thread_angle: threadAngle,
        thread_teeth: threadTeeth,
        thread_pitch: threadPitchMm / scale,
        number: safeFinite(toolInstance.getNumber()),
    };
}

// ---------- Safe Recursive-Descent Expression Tokenizer & Evaluator ----------

/**
 * Tokenize an arithmetic expression string (without leading `=`).
 * Throws an Error with a user-friendly message on any unexpected character or malformed number.
 */
function tokenizeExpression(source) {
    const tokens = [];
    let index = 0;
    const length = source.length;

    while (index < length) {
        const ch = source[index];
        // Skip whitespace.
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            index++;
            continue;
        }
        // Number literal (integer, decimal, optional scientific notation).
        if ((ch >= '0' && ch <= '9') || (ch === '.' && source[index + 1] >= '0' && source[index + 1] <= '9')) {
            const start = index;
            let seenDot = false;
            while (index < length) {
                const c = source[index];
                if (c >= '0' && c <= '9') {
                    index++;
                } else if (c === '.' && !seenDot) {
                    seenDot = true;
                    index++;
                } else {
                    break;
                }
            }
            if (index < length && (source[index] === 'e' || source[index] === 'E')) {
                index++;
                if (index < length && (source[index] === '+' || source[index] === '-')) {
                    index++;
                }
                const expStart = index;
                while (index < length && source[index] >= '0' && source[index] <= '9') {
                    index++;
                }
                if (index === expStart) {
                    throw new Error(`Invalid number literal "${source.slice(start, index)}"`);
                }
            }
            const raw = source.slice(start, index);
            const numericValue = Number(raw);
            if (!Number.isFinite(numericValue)) {
                throw new Error(`Invalid number literal "${raw}"`);
            }
            tokens.push({ type: 'number', value: numericValue, pos: start });
            continue;
        }
        // Identifier.
        if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
            const start = index;
            while (
                index < length &&
                ((source[index] >= 'A' && source[index] <= 'Z') ||
                    (source[index] >= 'a' && source[index] <= 'z') ||
                    (source[index] >= '0' && source[index] <= '9') ||
                    source[index] === '_')
            ) {
                index++;
            }
            tokens.push({ type: 'ident', value: source.slice(start, index), pos: start });
            continue;
        }
        // Two-character exponent operator `**`.
        if (ch === '*' && source[index + 1] === '*') {
            tokens.push({ type: 'op', value: '^', pos: index });
            index += 2;
            continue;
        }
        // Single-character operators and punctuation.
        if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
            tokens.push({ type: 'op', value: ch, pos: index });
            index++;
            continue;
        }
        if (ch === '(' || ch === ')' || ch === ',' || ch === '.') {
            tokens.push({ type: 'punct', value: ch, pos: index });
            index++;
            continue;
        }
        throw new Error(`Unexpected character "${ch}" at position ${index + 1}`);
    }
    return tokens;
}

/**
 * Parse and evaluate an expression string (without leading `=`) using a safe recursive-descent parser.
 *
 * Precedence (lowest to highest):
 *   addSub : mulDiv (('+' | '-') mulDiv)*
 *   mulDiv : unary (('*' | '/' | '%') unary)*
 *   unary  : ('+' | '-') unary | power
 *   power  : primary ('^' unary)?     (right-associative; -2^2 evaluates as -(2^2) = -4, 2^-3 = 0.125)
 *   primary: number | '(' addSub ')' | ident '(' args ')' | ident '.' ident | ident
 *
 * @param {string} rawExpr - Expression text without leading `=`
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
function evaluateMathExpression(rawExpr, context) {
    const trimmed = String(rawExpr ?? '').trim();
    if (!trimmed) {
        throw new Error('Expression is empty');
    }
    const tokens = tokenizeExpression(trimmed);
    let cursor = 0;
    const usedVars = context.usedVars || new Set();
    const flags = context.flags || { usesTool: false, usesLastTool: false };

    function peek() {
        return tokens[cursor];
    }

    function consume() {
        return tokens[cursor++];
    }

    function parseAddSub() {
        let left = parseMulDiv();
        while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
            const operator = consume().value;
            const right = parseMulDiv();
            left = operator === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseMulDiv() {
        let left = parseUnary();
        while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
            const operator = consume().value;
            const right = parseUnary();
            if (operator === '*') {
                left = left * right;
            } else if (operator === '/') {
                if (right === 0) {
                    throw new Error('Division by zero');
                }
                left = left / right;
            } else {
                if (right === 0) {
                    throw new Error('Modulo by zero');
                }
                left = left % right;
            }
        }
        return left;
    }

    function parseUnary() {
        if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
            const operator = consume().value;
            const operand = parseUnary();
            return operator === '-' ? -operand : operand;
        }
        return parsePower();
    }

    function parsePower() {
        const base = parsePrimary();
        if (peek()?.type === 'op' && peek().value === '^') {
            consume();
            const exponent = parseUnary();
            return Math.pow(base, exponent);
        }
        return base;
    }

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

    function parsePrimary() {
        const token = peek();
        if (!token) {
            throw new Error('Unexpected end of expression');
        }
        if (token.type === 'number') {
            consume();
            return token.value;
        }
        if (token.type === 'punct' && token.value === '(') {
            consume();
            const value = parseAddSub();
            const close = consume();
            if (!close || close.type !== 'punct' || close.value !== ')') {
                throw new Error('Missing closing parenthesis ")"');
            }
            return value;
        }
        if (token.type === 'ident') {
            consume();
            const name = token.value;

            // Function call: ident(arg1, arg2, ...)
            if (peek()?.type === 'punct' && peek().value === '(') {
                const funcSpec = Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, name)
                    ? MATH_FUNCTIONS[name]
                    : null;
                if (!funcSpec) {
                    throw new Error(`Unknown function "${name}"`);
                }
                consume(); // '('
                const args = [];
                if (!(peek()?.type === 'punct' && peek().value === ')')) {
                    while (true) {
                        args.push(parseAddSub());
                        if (peek()?.type === 'punct' && peek().value === ',') {
                            consume();
                            continue;
                        }
                        break;
                    }
                }
                const close = consume();
                if (!close || close.type !== 'punct' || close.value !== ')') {
                    throw new Error(`Missing closing parenthesis ")" in call to ${name}()`);
                }
                if (args.length < funcSpec.min || args.length > funcSpec.max) {
                    const expected = funcSpec.min === funcSpec.max
                        ? `${funcSpec.min}`
                        : funcSpec.max === Infinity
                            ? `at least ${funcSpec.min}`
                            : `${funcSpec.min} to ${funcSpec.max}`;
                    throw new Error(`Function "${name}" expects ${expected} argument(s), got ${args.length}`);
                }
                const result = funcSpec.fn(...args);
                if (!Number.isFinite(result)) {
                    throw new Error(`Function "${name}" produced a non-finite value`);
                }
                return result;
            }

            // Member access: ident.prop
            if (peek()?.type === 'punct' && peek().value === '.') {
                consume(); // '.'
                const propToken = consume();
                if (!propToken || propToken.type !== 'ident') {
                    throw new Error(`Expected property name after "${name}."`);
                }
                const propName = propToken.value;
                if (name === 'tool') {
                    if (context.disallowToolMember) {
                        throw new Error(`Use "last_tool.${propName}" instead of "tool.${propName}" in custom gcode`);
                    }
                    flags.usesTool = true;
                    return readToolProperty('tool', propName, context.toolProps);
                }
                if (name === 'last_tool') {
                    if (!context.allowLastTool) {
                        throw new Error(`"last_tool.${propName}" is only valid in custom gcode; use "tool.${propName}"`);
                    }
                    flags.usesLastTool = true;
                    return readToolProperty('last_tool', propName, context.lastToolProps);
                }
                if (name === 'vars' && context.allowVarsPrefix) {
                    if (RESERVED_VAR_NAMES.has(propName)) {
                        throw new Error(`"${propName}" is reserved and cannot be used as a variable name`);
                    }
                    usedVars.add(propName);
                    return context.resolveVar(propName);
                }
                throw new Error(`Unknown object "${name}" in "${name}.${propName}"`);
            }

            // Bare identifier: constant, disallowed bare object, or user variable.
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

        throw new Error(`Unexpected token "${token.value}" at position ${token.pos + 1}`);
    }

    const result = parseAddSub();
    if (cursor < tokens.length) {
        const extra = tokens[cursor];
        throw new Error(`Unexpected token "${extra.value}" at position ${extra.pos + 1}`);
    }
    if (!Number.isFinite(result)) {
        throw new Error('Expression evaluated to a non-finite number');
    }
    return Object.is(result, -0) ? 0 : result;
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

// ---------- Declarative Filter Box Parser & Evaluator (NO eval) ----------

/**
 * Parse and evaluate a declarative contour/lathe filter object:
 *   `{ box: { x: [min, max], y: [min, max], z: [min, max] } }`
 *   `{ slices: [0, 2, ...] }`
 *
 * Inside arrays, entries may be plain numbers (kept in raw mm for `box`), `null`/`undefined`/
 * `Infinity`/`-Infinity`, quoted `"=..."` expression strings, or unquoted safe math expressions
 * supporting `vars.<name>`, bare `<name>`, and `tool.<prop>`.
 *
 * Never executes `eval()` or `new Function()`.
 */
export function evaluateFilter(filterLines, settings, op) {
    const rawText = Array.isArray(filterLines)
        ? filterLines.map(line => String(line ?? '')).join('\n')
        : String(filterLines ?? '');
    const stripped = rawText.replace(/\/\/[^\n]*/g, '').trim();

    if (!stripped) {
        return {
            valid: true,
            empty: true,
            obj: null,
            displayObj: null,
            warning: null,
            error: null,
            usedVars: new Set(),
        };
    }

    const unitScale = getUnitScale(settings);
    const hasTool = TOOL_BEARING_OPS.has(op?.type) && op?.tool !== undefined && op?.tool !== null;
    const toolProps = hasTool ? getToolProps(settings, op.tool, unitScale) : null;
    const resolver = createVarResolver(settings?.process?.camVars, { toolProps });
    const usedVars = new Set();
    const warnings = [];

    let cursor = 0;
    const length = stripped.length;

    function skipWS() {
        while (cursor < length && /\s/.test(stripped[cursor])) {
            cursor++;
        }
    }

    function parseStringLiteral() {
        const quote = stripped[cursor++];
        let value = '';
        while (cursor < length) {
            const ch = stripped[cursor++];
            if (ch === '\\') {
                if (cursor >= length) {
                    throw new Error('Unterminated escape sequence in filter string');
                }
                value += stripped[cursor++];
            } else if (ch === quote) {
                return value;
            } else {
                value += ch;
            }
        }
        throw new Error('Unterminated string literal in filter');
    }

    function parseKey() {
        skipWS();
        const ch = stripped[cursor];
        if (ch === '"' || ch === "'") {
            return parseStringLiteral();
        }
        const start = cursor;
        while (cursor < length && /[A-Za-z0-9_$]/.test(stripped[cursor])) {
            cursor++;
        }
        if (cursor === start || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(stripped.slice(start, cursor))) {
            throw new Error(`Expected object key at position ${cursor + 1}`);
        }
        return stripped.slice(start, cursor);
    }

    // Read a raw array element expression up to the next top-level `,` or `]`.
    function readArrayElementText() {
        skipWS();
        const start = cursor;
        let parenDepth = 0;
        while (cursor < length) {
            const ch = stripped[cursor];
            if (ch === '"' || ch === "'") {
                parseStringLiteral();
                continue;
            }
            if (ch === '(') {
                parenDepth++;
                cursor++;
                continue;
            }
            if (ch === ')') {
                if (parenDepth === 0) {
                    throw new Error('Unexpected closing parenthesis ")" in filter');
                }
                parenDepth--;
                cursor++;
                continue;
            }
            if (parenDepth === 0 && (ch === ',' || ch === ']')) {
                break;
            }
            if (ch === '{' || ch === '}' || ch === '[' || ch === ';') {
                throw new Error(`Unexpected "${ch}" in filter expression`);
            }
            cursor++;
        }
        if (parenDepth !== 0) {
            throw new Error('Unclosed parenthesis "(" in filter expression');
        }
        return stripped.slice(start, cursor).trim();
    }

    function evaluateFilterScalar(elemText, section) {
        if (!elemText) {
            throw new Error('Empty element in filter array');
        }
        if (elemText === 'null' || elemText === 'undefined') {
            return { isLiteral: true, display: null, internal: null };
        }
        if (elemText === 'Infinity' || elemText === '+Infinity') {
            return { isLiteral: true, display: Infinity, internal: Infinity };
        }
        if (elemText === '-Infinity') {
            return { isLiteral: true, display: -Infinity, internal: -Infinity };
        }

        // Quoted `"=..."` expression strings are evaluated via the safe math parser.
        let exprText = elemText;
        let isQuotedExpr = false;
        if (
            (elemText.startsWith('"') && elemText.endsWith('"')) ||
            (elemText.startsWith("'") && elemText.endsWith("'"))
        ) {
            const inner = elemText.slice(1, -1).trim();
            if (!isExpression(inner)) {
                throw new Error(`Filter string "${inner}" must be a "=..." expression`);
            }
            exprText = inner.slice(1);
            isQuotedExpr = true;
        } else if (isExpression(elemText)) {
            exprText = elemText.slice(1);
            isQuotedExpr = true;
        }

        // Plain numeric literals in `box` stay in raw mm (matching historical Kiri:Moto behavior).
        if (!isQuotedExpr && PLAIN_NUMBER_REGEX.test(elemText)) {
            const num = Number(elemText);
            if (!Number.isFinite(num)) {
                throw new Error(`Invalid number "${elemText}" in filter`);
            }
            const clean = Object.is(num, -0) ? 0 : num;
            return { isLiteral: true, display: clean, internal: clean };
        }

        const flags = { usesTool: false, usesLastTool: false };
        const value = evaluateMathExpression(exprText, {
            toolProps,
            lastToolProps: null,
            allowVarsPrefix: true,
            allowLastTool: false,
            disallowToolMember: false,
            usedVars,
            flags,
            resolveVar: (depName) => resolver.resolve(depName, usedVars, flags),
        });

        // Box expression values scale from active workspace units to internal mm.
        const internal = section === 'box' ? value * unitScale : value;
        return { isLiteral: false, display: value, internal };
    }

    function parseArray(section) {
        skipWS();
        if (stripped[cursor] !== '[') {
            throw new Error(`Expected "[" for filter "${section}"`);
        }
        cursor++; // '['
        const items = [];
        skipWS();
        while (cursor < length && stripped[cursor] !== ']') {
            const elemText = readArrayElementText();
            items.push(evaluateFilterScalar(elemText, section));
            skipWS();
            if (stripped[cursor] === ',') {
                cursor++;
                skipWS();
                // Allow trailing comma before ']'.
                if (stripped[cursor] === ']') {
                    break;
                }
            } else if (stripped[cursor] !== ']') {
                throw new Error(`Expected "," or "]" at position ${cursor + 1}`);
            }
        }
        if (stripped[cursor] !== ']') {
            throw new Error('Unterminated array "[" in filter');
        }
        cursor++; // ']'
        return items;
    }

    function parseObject() {
        skipWS();
        if (stripped[cursor] !== '{') {
            throw new Error('Filter must be an object like { box: { z: [0, 10] } } or { slices: [0, 2] }');
        }
        cursor++; // '{'
        const displayObj = {};
        const internalObj = {};
        skipWS();
        while (cursor < length && stripped[cursor] !== '}') {
            const key = parseKey();
            skipWS();
            if (stripped[cursor] !== ':') {
                throw new Error(`Expected ":" after key "${key}"`);
            }
            cursor++; // ':'
            skipWS();
            if (key === 'box') {
                if (stripped[cursor] !== '{') {
                    throw new Error('Filter "box" must be an object with x, y, and/or z ranges');
                }
                cursor++; // '{'
                const boxDisplay = {};
                const boxInternal = {};
                skipWS();
                while (cursor < length && stripped[cursor] !== '}') {
                    const axisKey = parseKey();
                    if (axisKey !== 'x' && axisKey !== 'y' && axisKey !== 'z') {
                        throw new Error(`Unknown box axis "${axisKey}" (expected x, y, or z)`);
                    }
                    skipWS();
                    if (stripped[cursor] !== ':') {
                        throw new Error(`Expected ":" after box axis "${axisKey}"`);
                    }
                    cursor++; // ':'
                    const items = parseArray('box');
                    if (items.length !== 2) {
                        throw new Error(`Filter "box.${axisKey}" must be a 2-element [min, max] array`);
                    }
                    boxDisplay[axisKey] = items.map(item => item.display);
                    boxInternal[axisKey] = items.map(item => item.internal);
                    skipWS();
                    if (stripped[cursor] === ',') {
                        cursor++;
                        skipWS();
                        if (stripped[cursor] === '}') break;
                    } else if (stripped[cursor] !== '}') {
                        throw new Error(`Expected "," or "}" in box at position ${cursor + 1}`);
                    }
                }
                if (stripped[cursor] !== '}') {
                    throw new Error('Unterminated "box" object in filter');
                }
                cursor++; // '}'
                displayObj.box = boxDisplay;
                internalObj.box = boxInternal;
            } else if (key === 'slices') {
                const items = parseArray('slices');
                const sliceDisplay = [];
                const sliceInternal = [];
                for (const item of items) {
                    if (typeof item.internal !== 'number' || !Number.isFinite(item.internal)) {
                        throw new Error('Filter "slices" entries must evaluate to finite numbers');
                    }
                    const rounded = Math.round(item.internal);
                    if (Math.abs(rounded - item.internal) > COERCE_EPSILON) {
                        warnings.push(`slices rounded ${formatNumber(item.internal)} → ${rounded}`);
                    }
                    sliceDisplay.push(rounded);
                    sliceInternal.push(rounded);
                }
                displayObj.slices = sliceDisplay;
                internalObj.slices = sliceInternal;
            } else {
                throw new Error(`Unsupported filter key "${key}" (expected "box" or "slices")`);
            }
            skipWS();
            if (stripped[cursor] === ',') {
                cursor++;
                skipWS();
                if (stripped[cursor] === '}') break;
            } else if (stripped[cursor] !== '}') {
                throw new Error(`Expected "," or "}" at position ${cursor + 1}`);
            }
        }
        if (stripped[cursor] !== '}') {
            throw new Error('Unterminated object "{" in filter');
        }
        cursor++; // '}'
        skipWS();
        if (cursor < length) {
            throw new Error(`Unexpected trailing text "${stripped.slice(cursor, cursor + 16)}" in filter`);
        }
        if (!('box' in internalObj) && !('slices' in internalObj)) {
            throw new Error('Filter must define "box" or "slices"');
        }
        return { displayObj, internalObj };
    }

    try {
        const { displayObj, internalObj } = parseObject();
        return {
            valid: true,
            empty: false,
            obj: internalObj,
            displayObj,
            warning: warnings.length ? warnings.join('; ') : null,
            error: null,
            usedVars,
        };
    } catch (error) {
        return {
            valid: false,
            empty: false,
            obj: null,
            displayObj: null,
            warning: null,
            error: error.message || String(error),
            usedVars,
        };
    }
}

// ---------- Custom G-Code Macro Analyzer (NO eval) ----------

/**
 * Scan a JavaScript-like macro token inside `{...}` in a G-code line, stripping string literals
 * and checking identifiers and `tool.*` / `last_tool.*` member accesses.
 */
function analyzeMacroBlock(blockText, resolver, prevToolProps, usedVars, flags) {
    const trimmed = blockText.trim();
    if (!trimmed) {
        throw new Error('Empty gcode macro "{}"');
    }

    let index = 0;
    const length = trimmed.length;
    while (index < length) {
        const ch = trimmed[index];
        // Skip quoted string literals inside `{...}` (e.g. `{op_type === "rough" ? ... : ...}`).
        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            index++;
            while (index < length) {
                if (trimmed[index] === '\\') {
                    index += 2;
                    continue;
                }
                if (trimmed[index] === quote) {
                    index++;
                    break;
                }
                index++;
            }
            continue;
        }
        if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
            // Check whether this identifier is preceded by `.` (property name on another object).
            let prevCursor = index - 1;
            while (prevCursor >= 0 && /\s/.test(trimmed[prevCursor])) prevCursor--;
            const isPropertyAccess = prevCursor >= 0 && trimmed[prevCursor] === '.';

            const start = index;
            while (
                index < length &&
                ((trimmed[index] >= 'A' && trimmed[index] <= 'Z') ||
                    (trimmed[index] >= 'a' && trimmed[index] <= 'z') ||
                    (trimmed[index] >= '0' && trimmed[index] <= '9') ||
                    trimmed[index] === '_')
            ) {
                index++;
            }
            const ident = trimmed.slice(start, index);

            if (isPropertyAccess) {
                continue;
            }

            // Look ahead for `.prop` member access on `tool` or `last_tool`.
            let nextCursor = index;
            while (nextCursor < length && /\s/.test(trimmed[nextCursor])) nextCursor++;
            let memberProp = null;
            if (nextCursor < length && trimmed[nextCursor] === '.') {
                let propStart = nextCursor + 1;
                while (propStart < length && /\s/.test(trimmed[propStart])) propStart++;
                let propEnd = propStart;
                while (
                    propEnd < length &&
                    ((trimmed[propEnd] >= 'A' && trimmed[propEnd] <= 'Z') ||
                        (trimmed[propEnd] >= 'a' && trimmed[propEnd] <= 'z') ||
                        (trimmed[propEnd] >= '0' && trimmed[propEnd] <= '9') ||
                        trimmed[propEnd] === '_')
                ) {
                    propEnd++;
                }
                if (propEnd > propStart) {
                    memberProp = trimmed.slice(propStart, propEnd);
                }
            }

            if (ident === 'tool' && memberProp !== null) {
                throw new Error(`Use "last_tool.${memberProp}" instead of "tool.${memberProp}" in custom gcode`);
            }

            if (ident === 'last_tool') {
                if (!memberProp) {
                    throw new Error('Use a property on "last_tool", e.g. "last_tool.diam" or "last_tool.radius"');
                }
                if (!TOOL_PROP_NAMES.has(memberProp)) {
                    throw new Error(`Unknown tool property "last_tool.${memberProp}"`);
                }
                flags.usesLastTool = true;
                continue;
            }

            // Bare `{tool}` or any other built-in G-code macro identifier is allowed.
            if (GCODE_BUILTIN_NAMES.has(ident)) {
                continue;
            }

            // User-defined variable: resolve to verify validity and capture transitive deps.
            if (resolver.byName.has(ident) || resolver.duplicates.has(ident)) {
                usedVars.add(ident);
                const depFlags = { usesTool: false, usesLastTool: false };
                resolver.resolve(ident, usedVars, depFlags);
                if (depFlags.usesTool || depFlags.usesLastTool) {
                    flags.usesLastTool = true;
                }
                continue;
            }

            throw new Error(`Undefined variable "${ident}" in gcode macro`);
        }
        index++;
    }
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
 * Extract identifier names referenced directly as variables inside a math expression string
 * (without leading `=`), skipping constants, function calls, and `.prop` member names
 * (except `vars.<name>` when `allowVarsPrefix` is true).
 * Falls back to a safe token/regex scan if strict tokenization fails on an incomplete edit.
 */
function extractDirectVarRefs(rawExpr, knownNames, allowVarsPrefix = false) {
    const refs = new Set();
    const text = String(rawExpr ?? '').trim();
    if (!text) {
        return refs;
    }

    try {
        const tokens = tokenizeExpression(text);
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.type !== 'ident') continue;

            const prev = tokens[i - 1];
            const next = tokens[i + 1];

            // Skip property names after `.` (handled by their owner token below).
            if (prev?.type === 'punct' && prev.value === '.') continue;
            // Skip function calls like `sin(...)`.
            if (next?.type === 'punct' && next.value === '(') continue;

            // Support `vars.<name>` in filter expressions.
            if (token.value === 'vars' && allowVarsPrefix && next?.type === 'punct' && next.value === '.') {
                const prop = tokens[i + 2];
                if (prop?.type === 'ident' && knownNames.has(prop.value) && !RESERVED_VAR_NAMES.has(prop.value)) {
                    refs.add(prop.value);
                }
                continue;
            }
            if (RESERVED_VAR_NAMES.has(token.value)) continue;
            if (knownNames.has(token.value)) {
                refs.add(token.value);
            }
        }
    } catch {
        // Fallback scan for partial/broken expressions (e.g. stray character after a valid ref).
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
 * Fallback scanner for declarative filter text when strict parsing fails partway through.
 * Strips `//` comments, collects quoted `"=..."` expressions, skips object keys before `:`,
 * and records any known variable names referenced inside the filter.
 */
function extractFilterVarRefs(filterLines, knownNames) {
    const refs = new Set();
    const rawText = Array.isArray(filterLines)
        ? filterLines.map(line => String(line ?? '')).join('\n')
        : String(filterLines ?? '');
    const stripped = rawText.replace(/\/\/[^\n]*/g, '');
    if (!stripped.trim()) {
        return refs;
    }

    // Replace quoted string literals: inspect `"=..."` expressions and blank out plain strings.
    const withoutStrings = stripped.replace(/(["'])(?:\\.|(?!\1).)*\1/g, (quoted) => {
        const inner = quoted.slice(1, -1).trim();
        if (isExpression(inner)) {
            for (const name of extractDirectVarRefs(inner.slice(1), knownNames, true)) {
                refs.add(name);
            }
        }
        return ' ';
    });

    // Scan remaining text, ignoring object keys (`ident:`), property names (`.ident`), and calls (`ident(`).
    const identMatches = withoutStrings.matchAll(/(?:\bvars\s*\.\s*([A-Za-z_][A-Za-z0-9_]*))|(?<!\.)\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[:(])/g);
    for (const match of identMatches) {
        const candidate = match[1] || match[2];
        if (candidate && knownNames.has(candidate) && !RESERVED_VAR_NAMES.has(candidate)) {
            refs.add(candidate);
        }
    }
    return refs;
}

/**
 * Fallback scanner for `{...}` blocks inside custom G-code/laser scripts so references
 * in other lines/blocks remain marked as used even when one macro block has an error.
 */
function extractGCodeVarRefs(scriptVal, knownNames) {
    const refs = new Set();
    const lineList = Array.isArray(scriptVal)
        ? scriptVal.map(line => String(line ?? ''))
        : typeof scriptVal === 'string' && scriptVal.length
            ? scriptVal.split('\n')
            : [];
    for (const line of lineList) {
        const blockMatches = line.matchAll(/\{([^}]*)\}/g);
        for (const match of blockMatches) {
            // Blank out quoted string literals inside `{...}` before scanning identifiers.
            const body = match[1].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ' ');
            const identMatches = body.matchAll(/(?<!\.)\b([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g);
            for (const identMatch of identMatches) {
                const ident = identMatch[1];
                if (ident && knownNames.has(ident) && !RESERVED_VAR_NAMES.has(ident) && !GCODE_BUILTIN_NAMES.has(ident)) {
                    refs.add(ident);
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

        // 2. Declarative contour / lathe filter box.
        if ((op.type === 'contour' || op.type === 'lathe') && op.filter) {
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
        const scriptFields = op.type === 'gcode'
            ? ['gcode']
            : op.type === 'laser on'
                ? ['enable', 'on', 'off']
                : op.type === 'laser off'
                    ? ['disable']
                    : [];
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
 * Validate all expression fields, declarative `filter`, and gcode scripts on a single CAM op.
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
        if (!isExpression(rawVal)) {
            continue;
        }
        const result = evaluateOpField(op, fieldName, rawVal, settings, fieldMeta[fieldName]);
        fieldResults[fieldName] = result;
        for (const dep of result.usedVars) usedVars.add(dep);
        if (!result.valid) {
            errors.push({ opType: op.type, field: fieldName, message: result.error });
        } else if (result.warning) {
            warnings.push({ opType: op.type, field: fieldName, message: result.warning });
        }
    }

    if ((op.type === 'contour' || op.type === 'lathe') && op.filter) {
        const filterResult = evaluateFilter(op.filter, settings, op);
        fieldResults.filter = filterResult;
        for (const dep of filterResult.usedVars) usedVars.add(dep);
        if (!filterResult.valid) {
            errors.push({ opType: op.type, field: 'filter', message: filterResult.error });
        } else if (filterResult.warning) {
            warnings.push({ opType: op.type, field: 'filter', message: filterResult.warning });
        }
    }

    const scriptFields = op.type === 'gcode'
        ? ['gcode']
        : op.type === 'laser on'
            ? ['enable', 'on', 'off']
            : op.type === 'laser off'
                ? ['disable']
                : [];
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
            } else if (fieldName === 'gcode' || fieldName === 'enable' || fieldName === 'on' || fieldName === 'off' || fieldName === 'disable') {
                cloned._gcodeLastToolId = prevToolId;
            } else if (result.valid) {
                cloned[fieldName] = result.internalValue;
            }
        }

        // Preserve `_gcodeLastToolId` on gcode ops even when script is empty or uses bare `{last_tool.*}`.
        if (op.type === 'gcode' || op.type === 'laser on' || op.type === 'laser off') {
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
