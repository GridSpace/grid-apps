/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Thread standards database, radial geometry formulas, kinematics,
 * multi-pass stepover schedules, and centerline feedrate compensation
 * for CAM thread milling.
 *
 * All linear dimensions in this module are stored and returned in millimeters.
 * ISO 68-1 / ASME B1.1 fundamental thread triangle height is:
 *   H = (pitch / 2) / tan(angle / 2)
 * For a 60-degree thread profile:
 *   H = (sqrt(3) / 2) * pitch ≈ 0.8660254 * pitch
 *   Internal thread radial engagement (5/8 * H) ≈ 0.5412659 * pitch
 *   External thread radial engagement for universal P/8-flat cutters (3/4 * H) ≈ 0.6495191 * pitch
 */

const MILLIMETERS_PER_INCH = 25.4;
const DEGREES_TO_RADIANS = Math.PI / 180;

/**
 * Compute fundamental triangle height H for a symmetric V-thread form.
 *
 * @param {number} pitch - Thread pitch in mm
 * @param {number} angleDegrees - Included thread angle in degrees (default 60)
 * @returns {number} Fundamental triangle height H in mm
 */
export function computeTriangleHeight(pitch, angleDegrees = 60) {
    if (!Number.isFinite(pitch) || pitch <= 0) {
        return 0;
    }
    const clampedAngle = Number.isFinite(angleDegrees) && angleDegrees > 0 && angleDegrees < 180
        ? angleDegrees
        : 60;
    return (pitch / 2) / Math.tan((clampedAngle / 2) * DEGREES_TO_RADIANS);
}

/**
 * Compute the nominal radial thread depth from crest to root.
 * Uses ISO 68-1 / ASME B1.1 proportions adjusted for universal P/8-flat cutters:
 *   - internal: 5/8 * H (flat crest truncated by H/4 on minor, H/8 on major)
 *   - external: 3/4 * H (ensures a P/8-truncated universal threadmill tooth cuts
 *     the exact ISO 68-1 / ASME B1.1 pitch diameter d2 = major - 2 * (3/8) * H,
 *     giving groove width P/8 + 2 * (3/8 * H) * tan(30°) = 0.5 * P)
 *
 * @param {number} pitch - Thread pitch in mm
 * @param {number} angleDegrees - Included thread angle in degrees (default 60)
 * @param {boolean} interior - True for internal (nut/hole) threads, false for external (boss/bolt)
 * @returns {number} Radial depth per side in mm
 */
export function computeThreadRadialDepth(pitch, angleDegrees = 60, interior = true) {
    const triangleHeight = computeTriangleHeight(pitch, angleDegrees);
    return interior ? triangleHeight * (5 / 8) : triangleHeight * (3 / 4);
}

/**
 * Construct a normalized ISO Metric thread preset record.
 * Minor diameters are calculated directly from ISO 68-1 formulas so
 * thread depth matches the physical 60-degree engagement height.
 *
 * @param {string} id - Stable preset identifier (e.g. "M6x1.0")
 * @param {number} major - Nominal major diameter in mm
 * @param {number} pitch - Pitch in mm
 * @param {number} tapDrill - Recommended tap-drill / starting hole diameter in mm
 * @returns {object} Preset descriptor
 */
function makeMetricPreset(id, major, pitch, tapDrill) {
    const angle = 60;
    const minorInternal = Number((major - 2 * computeThreadRadialDepth(pitch, angle, true)).toFixed(4));
    const minorExternal = Number((major - 2 * computeThreadRadialDepth(pitch, angle, false)).toFixed(4));
    return {
        id,
        name: id,
        standard: 'metric',
        major,
        pitch,
        angle,
        tapDrill,
        minorInternal,
        minorExternal
    };
}

/**
 * Construct a normalized Unified (UNC / UNF) thread preset record.
 * Converts nominal inch major diameter and threads-per-inch into mm.
 *
 * @param {string} id - Stable preset identifier (e.g. "1/4-20")
 * @param {'unc'|'unf'} standard - Unified thread series
 * @param {number} majorInches - Nominal major diameter in inches
 * @param {number} threadsPerInch - Threads per inch (TPI)
 * @param {number} tapDrillInches - Recommended tap-drill diameter in inches
 * @returns {object} Preset descriptor
 */
function makeUnifiedPreset(id, standard, majorInches, threadsPerInch, tapDrillInches) {
    const angle = 60;
    const major = Number((majorInches * MILLIMETERS_PER_INCH).toFixed(4));
    const pitch = Number((MILLIMETERS_PER_INCH / threadsPerInch).toFixed(5));
    const tapDrill = Number((tapDrillInches * MILLIMETERS_PER_INCH).toFixed(4));
    const minorInternal = Number((major - 2 * computeThreadRadialDepth(pitch, angle, true)).toFixed(4));
    const minorExternal = Number((major - 2 * computeThreadRadialDepth(pitch, angle, false)).toFixed(4));
    return {
        id,
        name: id,
        standard,
        major,
        pitch,
        angle,
        tapDrill,
        minorInternal,
        minorExternal
    };
}

/**
 * Standard thread preset tables grouped by standard key.
 * Tap-drill sizes follow standard 75% thread engagement charts.
 */
export const THREAD_PRESETS = {
    metric: [
        makeMetricPreset('M2x0.4',     2.0,  0.40,  1.6),
        makeMetricPreset('M2.5x0.45',  2.5,  0.45,  2.05),
        makeMetricPreset('M3x0.5',     3.0,  0.50,  2.5),
        makeMetricPreset('M3.5x0.6',   3.5,  0.60,  2.9),
        makeMetricPreset('M4x0.7',     4.0,  0.70,  3.3),
        makeMetricPreset('M5x0.8',     5.0,  0.80,  4.2),
        makeMetricPreset('M6x1.0',     6.0,  1.00,  5.0),
        makeMetricPreset('M8x1.25',    8.0,  1.25,  6.8),
        makeMetricPreset('M8x1.0',     8.0,  1.00,  7.0),
        makeMetricPreset('M10x1.5',   10.0,  1.50,  8.5),
        makeMetricPreset('M10x1.25',  10.0,  1.25,  8.8),
        makeMetricPreset('M12x1.75',  12.0,  1.75, 10.2),
        makeMetricPreset('M12x1.5',   12.0,  1.50, 10.5),
        makeMetricPreset('M14x2.0',   14.0,  2.00, 12.0),
        makeMetricPreset('M16x2.0',   16.0,  2.00, 14.0),
        makeMetricPreset('M18x2.5',   18.0,  2.50, 15.5),
        makeMetricPreset('M20x2.5',   20.0,  2.50, 17.5),
        makeMetricPreset('M24x3.0',   24.0,  3.00, 21.0),
    ],
    unc: [
        makeUnifiedPreset('#4-40',   'unc', 0.1120, 40, 0.0890),
        makeUnifiedPreset('#6-32',   'unc', 0.1380, 32, 0.1065),
        makeUnifiedPreset('#8-32',   'unc', 0.1640, 32, 0.1360),
        makeUnifiedPreset('#10-24',  'unc', 0.1900, 24, 0.1495),
        makeUnifiedPreset('#12-24',  'unc', 0.2160, 24, 0.1770),
        makeUnifiedPreset('1/4-20',  'unc', 0.2500, 20, 0.2010),
        makeUnifiedPreset('5/16-18', 'unc', 0.3125, 18, 0.2570),
        makeUnifiedPreset('3/8-16',  'unc', 0.3750, 16, 0.3125),
        makeUnifiedPreset('7/16-14', 'unc', 0.4375, 14, 0.3680),
        makeUnifiedPreset('1/2-13',  'unc', 0.5000, 13, 0.4219),
        makeUnifiedPreset('5/8-11',  'unc', 0.6250, 11, 0.5313),
        makeUnifiedPreset('3/4-10',  'unc', 0.7500, 10, 0.6563),
        makeUnifiedPreset('7/8-9',   'unc', 0.8750,  9, 0.7656),
        makeUnifiedPreset('1-8',     'unc', 1.0000,  8, 0.8750),
    ],
    unf: [
        makeUnifiedPreset('#4-48',   'unf', 0.1120, 48, 0.0935),
        makeUnifiedPreset('#6-40',   'unf', 0.1380, 40, 0.1130),
        makeUnifiedPreset('#8-36',   'unf', 0.1640, 36, 0.1360),
        makeUnifiedPreset('#10-32',  'unf', 0.1900, 32, 0.1590),
        makeUnifiedPreset('1/4-28',  'unf', 0.2500, 28, 0.2130),
        makeUnifiedPreset('5/16-24', 'unf', 0.3125, 24, 0.2720),
        makeUnifiedPreset('3/8-24',  'unf', 0.3750, 24, 0.3320),
        makeUnifiedPreset('7/16-20', 'unf', 0.4375, 20, 0.3906),
        makeUnifiedPreset('1/2-20',  'unf', 0.5000, 20, 0.4531),
        makeUnifiedPreset('5/8-18',  'unf', 0.6250, 18, 0.5781),
        makeUnifiedPreset('3/4-16',  'unf', 0.7500, 16, 0.6875),
        makeUnifiedPreset('7/8-14',  'unf', 0.8750, 14, 0.8125),
        makeUnifiedPreset('1-12',    'unf', 1.0000, 12, 0.9219),
    ]
};

/**
 * Look up a thread preset record by standard and preset id.
 *
 * @param {'metric'|'unc'|'unf'} standard - Thread standard table name
 * @param {string} presetId - Identifier such as "M6x1.0" or "1/4-20"
 * @returns {object|null} Matching preset descriptor or null if not found
 */
export function getThreadPreset(standard, presetId) {
    const table = THREAD_PRESETS[standard];
    if (!table) {
        return null;
    }
    return table.find(entry => entry.id === presetId) ?? null;
}

/**
 * Build dropdown option lists merged into Kiri:Moto's global LISTS map
 * in src/kiri/app/consts.js.
 *
 * @returns {object} Map of select source keys to option arrays
 */
export function getThreadSelectLists() {
    return {
        threadstd: [
            { name: 'ISO metric', id: 'metric' },
            { name: 'UNC',        id: 'unc' },
            { name: 'UNF',        id: 'unf' },
            { name: 'custom',     id: 'custom' },
        ],
        threadmetric: THREAD_PRESETS.metric.map(entry => ({ name: entry.name, id: entry.id })),
        threadunc:    THREAD_PRESETS.unc.map(entry => ({ name: entry.name, id: entry.id })),
        threadunf:    THREAD_PRESETS.unf.map(entry => ({ name: entry.name, id: entry.id })),
        threadhand: [
            { name: 'right hand', id: 'right' },
            { name: 'left hand',  id: 'left' },
        ],
        threaddir: [
            { name: 'climb',        id: 'climb' },
            { name: 'conventional', id: 'conventional' },
        ],
        threadref: [
            { name: 'minor (tap drill)', id: 'minor' },
            { name: 'major (nominal)',   id: 'major' },
        ],
        threadstep: [
            { name: 'constant area', id: 'constant-area' },
            { name: 'equal',         id: 'equal' },
        ]
    };
}

/**
 * Compute helical milling kinematics (arc rotation direction and axial travel
 * direction) for a standard right-hand spinning cutter (M3 CW spindle viewed
 * from +Z looking down toward the workpiece).
 *
 * Derivation:
 *   1. Cutting direction around the thread axis (viewed from +Z):
 *      - Internal hole wall lies outside the cutter; cutter moving CCW rolls
 *        along the wall with teeth biting full-to-zero (climb milling).
 *        Therefore: internal + climb => CCW; internal + conventional => CW.
 *      - External boss wall lies inside the cutter; cutter moving CW gives
 *        climb milling against the boss OD.
 *        Therefore: external + climb => CW; external + conventional => CCW.
 *   2. Thread handedness maps orbital direction to Z motion:
 *      - Right-hand helix climbs toward +Z when orbiting CCW (right-hand rule),
 *        and descends toward -Z when orbiting CW.
 *      - Left-hand helix climbs toward +Z when orbiting CW,
 *        and descends toward -Z when orbiting CCW.
 *
 * @param {object} options
 * @param {boolean} options.interior - True for internal thread, false for external
 * @param {'right'|'left'} [options.hand='right'] - Thread handedness
 * @param {'climb'|'conventional'} [options.direction='climb'] - Milling engagement direction
 * @returns {{ clockwise: boolean, bottomUp: boolean }}
 */
export function computeThreadKinematics({ interior, hand = 'right', direction = 'climb' }) {
    const isClimb = direction !== 'conventional';
    const isRightHand = hand !== 'left';

    // Internal climb = CCW (clockwise: false); external climb = CW (clockwise: true).
    const clockwise = interior ? !isClimb : isClimb;

    // Right-hand helix ascends (+Z, bottomUp: true) when orbiting CCW.
    // Left-hand helix ascends (+Z, bottomUp: true) when orbiting CW.
    const bottomUp = isRightHand ? !clockwise : clockwise;

    return { clockwise, bottomUp };
}

/**
 * Compute cumulative radial depth fractions in (0, 1] for multi-pass threading.
 *
 * - 'constant-area': sqrt(pass / passCount) keeps chip cross-sectional area
 *   approximately constant for a triangular V-tooth, reducing radial load on deep passes.
 * - 'equal': pass / passCount distributes radial depth evenly across passes.
 *
 * @param {number} passCount - Number of cutting passes (>= 1)
 * @param {'constant-area'|'equal'} [stepMode='constant-area'] - Stepover schedule
 * @returns {number[]} Ordered cumulative fractions ending at 1.0
 */
export function computePassFractions(passCount, stepMode = 'constant-area') {
    const count = Math.max(1, Math.round(passCount || 1));
    const fractions = [];
    for (let i = 1; i <= count; i++) {
        const linearRatio = i / count;
        const fraction = stepMode === 'equal' ? linearRatio : Math.sqrt(linearRatio);
        fractions.push(i === count ? 1 : fraction);
    }
    return fractions;
}

/**
 * Adjust the programmed spindle-centerline feedrate so the outer cutting teeth
 * travel at the requested peripheral feedrate along the thread wall.
 *
 * - Internal threads: tool center orbits a smaller circle (targetDiam - toolDiam),
 *   so centerline feed is scaled DOWN (clamped to >= 0.1 * feedRate).
 * - External threads: tool center orbits a larger circle (targetDiam + toolDiam),
 *   so centerline feed is scaled UP (clamped to <= 2.5 * feedRate).
 *
 * @param {number} feedRate - Requested surface feedrate at the thread diameter
 * @param {object} options
 * @param {boolean} options.interior - True for internal thread, false for external
 * @param {number} options.targetDiam - Thread major/effective diameter in mm
 * @param {number} options.toolDiam - Cutter outer diameter in mm
 * @returns {number} Adjusted centerline feedrate
 */
export function computeCenterlineFeed(feedRate, { interior, targetDiam, toolDiam }) {
    if (!Number.isFinite(feedRate) || feedRate <= 0) {
        return feedRate;
    }
    if (!Number.isFinite(targetDiam) || targetDiam <= 0 || !Number.isFinite(toolDiam) || toolDiam <= 0) {
        return feedRate;
    }
    if (interior) {
        const ratio = Math.max(0.1, (targetDiam - toolDiam) / targetDiam);
        return feedRate * ratio;
    }
    const ratio = Math.min(2.5, (targetDiam + toolDiam) / targetDiam);
    return feedRate * ratio;
}
