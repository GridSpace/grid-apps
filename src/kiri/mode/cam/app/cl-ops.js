/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $, h } from '../../../../moto/webui.js';
import { api } from '../../../app/api.js';
import { env, opRender, refreshOpStatuses } from './init-ui.js';
import { Tool } from '../core/tool.js';
import {
    OP_FIELD_META,
    analyzeGCodeLines,
    evalOpNumeric,
    evaluateFilter,
    evaluateOpField,
    formatNumber,
    getPrecedingToolId,
    isExpression,
    parsePlainOpInput,
} from '../core/vars.js';
import { opFlip } from './cl-flip.js';
import { selectHoles } from './cl-hole.js';
import { selectHelical } from './cl-helical.js';
import { surfaceAdd } from './cl-surface.js';
import { traceAdd, traceClear, traceLoad } from './cl-trace.js';
import { startFaceUp } from '../../../app/face-tool.js';
import { showZBottom, showZTop, updateStock } from './cl-stock.js';

const { MODES } = api.const;
const { uc: UC } = api;
const { alerts, conf } = api;
const { current: LANG } = api.language;
const { toInt, toFloat, toFloatArray } = UC;

const units = true;
let seed = Date.now();

function hasIndexing() {
    return env.isIndexed;
}

function hasSpindle() {
    return env.current.device.spindleMax > 0;
}

function isWebGPU() {
    return api.conf.get().controller.webGPU;
}

function zTop() {
    return api.conf.get().process.camZTop > 0;
}

function zBottom() {
    return api.conf.get().process.camZBottom > 0;
}

// create custom gcode editor function
function gcodeEditor(label, field) {
    return function () {
        opGCode(label, field);
    }
}

function opGCode(label, field = 'gcode') {
    api.dialog.show('any');
    const { c_gcode, c_gcode_status } = h.bind(
        $('mod-any'), h.div({ id: "camop_dialog" }, [
            h.label(label || 'custom gcode operation'),
            h.textarea({ id: "c_gcode", rows: 15, cols: 50 }),
            h.div({ id: "c_gcode_status", class: "cam-gcode-status" }),
            h.button({
                _: 'done', onclick: () => {
                    api.dialog.hide();
                    api.conf.save();
                    refreshOpStatuses();
                }
            })
        ])
    );
    const updateModalValidation = () => {
        const settings = conf.get();
        const opRec = env.poppedRec;
        const lines = c_gcode.value.trim() ? c_gcode.value.trim().split('\n') : [];
        let result;
        if (field === 'filter') {
            result = evaluateFilter(lines, settings, opRec);
            c_gcode.classList.toggle('expr-error', !result.valid);
            c_gcode.classList.toggle('expr-warn', result.valid && Boolean(result.warning));
            if (!result.valid) {
                c_gcode_status.textContent = result.error;
                c_gcode_status.className = 'cam-gcode-status expr-error';
            } else if (result.empty) {
                c_gcode_status.textContent = '';
                c_gcode_status.className = 'cam-gcode-status';
            } else if (result.warning) {
                c_gcode_status.textContent = `${result.warning} → ${result.preview || JSON.stringify(result.displayObj)}`;
                c_gcode_status.className = 'cam-gcode-status expr-warn';
            } else {
                c_gcode_status.textContent = `→ ${result.preview || JSON.stringify(result.displayObj)}`;
                c_gcode_status.className = 'cam-gcode-status';
            }
        } else {
            const ops = env.current?.process?.ops || [];
            const opIndex = ops.indexOf(opRec);
            const prevToolId = getPrecedingToolId(ops, opIndex);
            result = analyzeGCodeLines(lines, settings, prevToolId);
            c_gcode.classList.toggle('expr-error', !result.valid);
            c_gcode.classList.toggle('expr-warn', result.valid && Boolean(result.warning));
            if (!result.valid) {
                c_gcode_status.textContent = result.error;
                c_gcode_status.className = 'cam-gcode-status expr-error';
            } else if (result.warning) {
                c_gcode_status.textContent = result.warning;
                c_gcode_status.className = 'cam-gcode-status expr-warn';
            } else {
                c_gcode_status.textContent = '';
                c_gcode_status.className = 'cam-gcode-status';
            }
        }
    };
    let av = env.poppedRec[field] || [];
    c_gcode.value = typeof (av) === 'string' ? av : av.join('\n');
    c_gcode.oninput = () => {
        env.poppedRec[field] = c_gcode.value.trim() ? c_gcode.value.trim().split('\n') : [];
        api.function.clear_progress();
        updateModalValidation();
        refreshOpStatuses();
    };
    updateModalValidation();
    c_gcode.focus();
}

/**
 * Re-run live expression validation and preview updates on whichever pop-op is currently open.
 */
export function refreshActivePopOp() {
    const rec = env.poppedRec;
    if (!rec) {
        return;
    }
    const popOp = env.popOp[rec.type];
    if (popOp && popOp.using(rec)) {
        popOp.validateAll();
    }
}

/**
 * Create a new popup operation (popOp) for a given type.
 * @param {string} type - the name of the popOp to create
 * @param {object} map - an object mapping popOp keys to either a string
 * (representing a key in current.process) or a value (to be used as the default).
 * @returns {object} the newly created popOp.
 */
export function createPopOp(type, map) {
    let op = env.popOp[type] = {
        div: UC.newElement('div', { id: `${type}-op`, class: "cam-pop-op" }),
        use: (rec) => {
            op.rec = rec;
            const numericMeta = OP_FIELD_META[rec.type] || {};
            for (let [key, val] of Object.entries(op.inputs)) {
                let type = val.type;
                let from = map[key];
                let rval = rec[key];
                // fill undef entries older defines
                if (type && (rval === null || rval === undefined)) {
                    if (typeof (from) === 'string') {
                        rec[key] = env.current.process[from];
                    } else if (from !== undefined) {
                        rec[key] = from;
                    } else {
                        console.log('error', { key, val, type, from });
                    }
                }
                // Sanitize stale non-'=' strings left on numeric op fields by older saves.
                if (key in numericMeta && typeof rec[key] === 'string' && !isExpression(rec[key])) {
                    const trimmed = rec[key].trim();
                    const parsed = trimmed === '' ? 0 : Number(trimmed);
                    let sanitized = Number.isFinite(parsed)
                        ? (numericMeta[key].type === 'int' ? Math.round(parsed) : parsed)
                        : 0;
                    if (val.bound) {
                        sanitized = val.bound(sanitized);
                    }
                    rec[key] = Object.is(sanitized, -0) ? 0 : sanitized;
                }
            }
            api.util.rec2ui(rec, op.inputs);
            op.hideshow();
            op.validateAll();
        },
        using: (rec) => {
            return op.rec === rec;
        },
        validateInput: (fieldName, inp) => {
            if (!inp || inp.dataset?.expr !== '1' || !op.rec) {
                return;
            }
            const rawVal = inp.value;
            const preview = inp.exprPreview;
            if (!isExpression(rawVal)) {
                const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
                const isPartialNumeric = trimmed === '' || /^[-+]?(?:\d*\.?\d*)$/.test(trimmed);
                if (!isPartialNumeric) {
                    const msg = 'Enter a number or an expression starting with "="';
                    inp.classList.remove('expr-active', 'expr-warn');
                    inp.classList.add('expr-error');
                    inp.title = msg;
                    if (preview) {
                        preview.textContent = msg;
                        preview.title = msg;
                        preview.classList.remove('hide', 'expr-warn');
                        preview.classList.add('expr-error');
                    }
                } else {
                    inp.classList.remove('expr-active', 'expr-error', 'expr-warn');
                    inp.title = '';
                    if (preview) {
                        preview.textContent = '';
                        preview.title = '';
                        preview.classList.add('hide');
                        preview.classList.remove('expr-error', 'expr-warn');
                    }
                }
                return;
            }
            inp.classList.add('expr-active');
            const res = evaluateOpField(op.rec, fieldName, rawVal, conf.get());
            if (!res.valid) {
                inp.classList.add('expr-error');
                inp.classList.remove('expr-warn');
                inp.title = res.error || 'Invalid expression';
                if (preview) {
                    preview.textContent = res.error || 'Invalid expression';
                    preview.title = res.error || '';
                    preview.classList.remove('hide', 'expr-warn');
                    preview.classList.add('expr-error');
                }
            } else if (res.warning) {
                inp.classList.remove('expr-error');
                inp.classList.add('expr-warn');
                inp.title = res.warning;
                if (preview) {
                    preview.textContent = `→ ${formatNumber(res.displayValue)}`;
                    preview.title = res.warning;
                    preview.classList.remove('hide', 'expr-error');
                    preview.classList.add('expr-warn');
                }
            } else {
                inp.classList.remove('expr-error', 'expr-warn');
                inp.title = '';
                if (preview) {
                    preview.textContent = `→ ${formatNumber(res.displayValue)}`;
                    preview.title = '';
                    preview.classList.remove('hide', 'expr-error', 'expr-warn');
                }
            }
        },
        validateInputByEl: (inp) => {
            if (!op.inputs || !op.rec) {
                return;
            }
            for (const [key, el] of Object.entries(op.inputs)) {
                if (el === inp) {
                    if (isExpression(inp.value)) {
                        op.rec[key] = inp.value;
                    } else {
                        // Never store a raw non-'=' string on numeric op fields.
                        const parsed = parsePlainOpInput(op.rec.type, key, inp.value, conf.get(), el.bound);
                        if (parsed !== undefined) {
                            op.rec[key] = parsed;
                        } else if (typeof op.rec[key] === 'string') {
                            op.rec[key] = el.bound ? el.bound(0) : 0;
                        }
                    }
                    op.validateInput(key, inp);
                    api.function.clear_progress();
                    refreshOpStatuses();
                    return;
                }
            }
        },
        validateAll: () => {
            if (!op.inputs || !op.rec) {
                return;
            }
            for (const [key, el] of Object.entries(op.inputs)) {
                if (el?.dataset?.expr === '1') {
                    op.validateInput(key, el);
                }
            }
        },
        bind: (ev) => {
            api.util.ui2rec(op.rec, op.inputs);

            const settings = conf.get();
            const { tool } = new Tool(settings, op.rec.tool); //get tool by id
            const opType = op.rec.type
            const drillingOp = opType == "drill" || ( opType == "register" && op.rec.axis != "-" )

            if (!drillingOp && tool.type == "drill") {
                alerts.show(`Warning: Drills should not be used for non-drilling operations.`)
            }
            else if (drillingOp && tool.type != "drill") {
                alerts.show(`Warning: Only drills should be used for drilling operations.`)
            }

            for (let [key, val] of Object.entries(op.rec)) {
                let saveTo = map[key];
                if (saveTo && typeof (key) === 'string' && !key.startsWith("~")) {
                    // Do not propagate invalid expression strings back into process defaults.
                    if (isExpression(val) && !evaluateOpField(op.rec, key, val, settings).valid) {
                        continue;
                    }
                    env.current.process[saveTo] = val;
                }
            }
            api.conf.save();
            op.hideshow();
            op.validateAll();
            refreshOpStatuses();
        },
        new: () => {
            let rec = { type };
            for (let [key, src] of Object.entries(map)) {
                rec[key] = typeof (src) === 'string'
                    ? env.current.process[src.replace('~', '')]
                    : src;
            }
            return rec;
        },
        hideshow: () => {
            let conf = api.conf.get();
            for (let inp of Object.values(op.inputs)) {
                // Support expression-wrapped inputs where inp.parentElement is .expr-field instead of .var-row.
                let parent = inp._row || inp.parentElement;
                if (parent && parent.setVisible && parent.__opt.show) {
                    // for normal inputs
                    parent.setVisible(parent.__opt.show(op, conf));
                } else if (inp.__opt?.show) {
                    // for blanks
                    inp.setVisible(inp.__opt.show(op, conf));
                } else if (inp.children) {
                    for (let c of inp.children) {
                        if (c.__opt?.show) {
                            c.setVisible(c.__opt.show(op, conf));
                        }
                    }
                }
            }
        },
        addNote: () => {
            if (!op.note && type !== 'flip' && !op.rec.deprecated) {
                const divid = `div-${++seed}`;
                const noteid = `note-${++seed}`;
                const div = document.createElement('div');
                div.setAttribute('id', divid);
                div.classList.add('pop-tics')
                op.div.appendChild(div);
                div.innerHTML = h.build(
                    h.div([h.label({ id: noteid })])
                );
                op.note = { divid, noteid };
            }
            if (op.note) {
                const { divid, noteid } = op.note;
                const div = $(divid);
                if (div) div.onclick = () => {
                    api.uc.prompt('Edit Note for Operation', env.poppedRec.note || '').then(note => {
                        if (note !== undefined && note !== null) {
                            env.poppedRec.note = op.x = note;
                            api.conf.save();
                        }
                        opRender();
                    });
                };
                const note = $(noteid);
                if (note) note.innerText = env.poppedRec.note || '';
            }
        },
        group: [],
    };

    /**
     * @function createRecordGetter
     * @description Creates a getter function for the current record.
     *              The getter will bind the current record to the op before returning it.
     *              This is useful for passing a record to a pre-slice function
     * @returns {function} A getter function for the current record.
     */
    op.createRecordGetter = () => {
        return () => {
            op.bind();
            return op.rec;
        }
    }

    UC.restore({
        addTo: op.div,
        bindTo: op.bind,
        lastDiv: op.div,
        lastGroup: op.group,
        expr: true,
        onExprInput: (ip) => op.validateInputByEl(ip),
    });
    return op;
}

export function createPopOps() {

    const bottom = true;
    const open = true;
    const top = true;

    function selector(type, { input, event, opt }) {
        let which = opt?.top ? 'top' : opt?.bottom ? 'bottom' : 'unknown';
        let value = isExpression(input.value)
            ? evalOpNumeric(env.poppedRec, opt.field, conf.get(), 0)
            : parseFloat(input.value);
        switch (type) {
            case 'click':
                let rec = env.poppedRec;
                let { field } = opt;
                api.event.emit('cam.zplane.select', { which, onselect(value) {
                    rec[field] = value;
                    input.focus();
                    input.value = value;
                    input.blur();
                } } );
                break;
            case 'enter':
                api.event.emit('cam.zplane.show', { which, value });
                break;
            case 'leave':
                api.event.emit('cam.zplane.hide', { which });
                break;
        }
    }

    function isClear() {
        return env.poppedRec.mode === 'clear';
    }

    function isTrace() {
        return env.poppedRec.mode === 'trace';
    }

    function isShadow() {
        return env.poppedRec.shadow;
    }

    function isSurface() {
        return env.poppedRec.mode === 'surface';
    }

    function isSurfaceLinear() {
        return env.poppedRec.mode === 'surface' && env.poppedRec.sr_type === 'linear';
    }

    function canDogBones() {
        if (!env.poppedRec) return false;
        return env.poppedRec.mode === 'follow';
    }

    function canDogBonesRev() {
        return canDogBones() && env.poppedRec.dogbone;
    }

    function zDogSep() {
        return canDogBones() || zBottom();
    }

    const ov_topz = { title: LANG.ou_ztop_l, convert: toFloat, units, selector, top, field: "ov_topz" };

    const ov_botz = { title: LANG.ou_zbot_l, convert: toFloat, units, selector, bottom, field: "ov_botz" };

    const ov_hover = {
        hover(ie) {
            if (ie === 'enter') {
                const settings = conf.get();
                showZTop(evalOpNumeric(env.poppedRec, 'ov_topz', settings, 0));
                showZBottom(evalOpNumeric(env.poppedRec, 'ov_botz', settings, 0));
            } else {
                updateStock();
            }
        }
    };

    createPopOp('level', {
        tool: 'camLevelTool',
        spindle: 'camLevelSpindle',
        step: 'camLevelOver',
        stepz: 'camLevelStepZ',
        rate: 'camLevelSpeed',
        down: 'camLevelDown',
        inset: 'camLevelInset',
        stock: 'camLevelStock'
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        sep: UC.newBlank({ class: "pop-sep" }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 1.0) }),
        stepz: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units, bound: UC.bound(0, 100.0) }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        down: UC.newInput(LANG.cc_loff_s, { title: LANG.cc_loff_l, convert: toFloat, units }),
        inset: UC.newInput(LANG.cc_lxyo_s, { title: LANG.cc_lxyo_l, convert: toFloat, units, show: () => !env.popOp.level.rec.stock }),
        sep: UC.newBlank({ class: "pop-sep" }),
        stock: UC.newBoolean(LANG.cc_lsto_s, undefined, { title: LANG.cc_lsto_l }),
    };

    createPopOp('rough', {
        tool: 'camRoughTool',
        direction: 'camMillDirection',
        spindle: 'camRoughSpindle',
        down: 'camRoughDown',
        step: 'camRoughOver',
        rate: 'camRoughSpeed',
        plunge: 'camRoughPlunge',
        leave: 'camRoughStock',
        leavez: 'camRoughStockZ',
        clear: 'camRoughClear',
        all: 'camRoughAll',
        flats: 'camRoughFlat',
        inside: 'camRoughIn',
        omitthru: 'camRoughOmitThru',
        ov_topz: 0,
        ov_botz: 0,
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        direction: UC.newSelect(LANG.ou_dire_s, { title: LANG.ou_dire_l }, "direction"),
        sep: UC.newBlank({ class: "pop-sep" }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 1.0) }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units }),
        leave: UC.newInput(LANG.cr_lsto_s, { title: LANG.cr_lsto_l, convert: toFloat, units }),
        leavez: UC.newInput(LANG.cr_lstz_s, { title: LANG.cr_lstz_l, convert: toFloat, bound: UC.bound(0, 10), units }),
        sep: UC.newBlank({ class: "pop-sep" }),
        all: UC.newBoolean(LANG.cr_clst_s, undefined, { title: LANG.cr_clst_l, show: () => !env.poppedRec.inside || env.poppedRec.all }),
        flats: UC.newBoolean(LANG.cr_clrf_s, undefined, { title: LANG.cr_clrf_l }),
        inside: UC.newBoolean(LANG.cr_olin_s, undefined, { title: LANG.cr_olin_l, show: () => !env.poppedRec.all || env.poppedRec.inside }),
        omitthru: UC.newBoolean(LANG.co_omit_s, undefined, { title: LANG.co_omit_l }),
        clear: UC.newSelect(LANG.cr_cpat_s, { title: LANG.cr_cpat_l }, "roughclear"),
        sep: UC.newBlank({ class: "pop-sep" }),
        exp: UC.newExpand("feeds & speeds", { }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        plunge: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("top & bottom", ov_hover),
        ov_topz: UC.newInput(LANG.ou_ztop_s, ov_topz),
        ov_botz: UC.newInput(LANG.ou_zbot_s, ov_botz),
        exp_end: UC.endExpand(),
    };

    createPopOp('outline', {
        tool: 'camOutlineTool',
        direction: 'camMillDirection',
        spindle: 'camOutlineSpindle',
        step: 'camOutlineOver',
        steps: 'camOutlineOverCount',
        down: 'camOutlineDown',
        rate: 'camOutlineSpeed',
        plunge: 'camOutlinePlunge',
        dogbones: 'camOutlineDogbone',
        revbones: 'camOutlineRevbone',
        omitthru: 'camOutlineOmitThru',
        omitvoid: 'camOutlineOmitVoid',
        outside: 'camOutlineOut',
        inside: 'camOutlineIn',
        wide: 'camOutlineWide',
        ov_topz: 0,
        ov_botz: 0,
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        direction: UC.newSelect(LANG.ou_dire_s, { title: LANG.ou_dire_l }, "direction"),
        sep: UC.newBlank({ class: "pop-sep" }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 1.0), show: () => env.popOp.outline.rec.wide }),
        steps: UC.newInput(LANG.cc_sovc_s, { title: LANG.cc_sovc_l, convert: toInt, bound: UC.bound(1, 500), show: () => env.popOp.outline.rec.wide }),
        sep: UC.newBlank({ class: "pop-sep" }),
        inside: UC.newBoolean(LANG.co_olin_s, undefined, { title: LANG.co_olin_l, show: (op) => { return !op.inputs.outside.checked } }),
        outside: UC.newBoolean(LANG.co_olot_s, undefined, { title: LANG.co_olot_l, show: (op) => { return !op.inputs.inside.checked } }),
        omitthru: UC.newBoolean(LANG.co_omit_s, undefined, { title: LANG.co_omit_l, show: (op) => { return !op.inputs.outside.checked } }),
        omitvoid: UC.newBoolean(LANG.co_omvd_s, undefined, { title: LANG.co_omvd_l, xshow: (op) => { return op.inputs.outside.checked } }),
        sep: UC.newBlank({ class: "pop-sep" }),
        wide: UC.newBoolean(LANG.co_wide_s, undefined, { title: LANG.co_wide_l, show: () => env.poppedRec.outside }),
        dogbones: UC.newBoolean(LANG.co_dogb_s, undefined, { title: LANG.co_dogb_l, show: (op) => { return !op.inputs.wide.checked } }),
        revbones: UC.newBoolean(LANG.co_dogr_s, undefined, { title: LANG.co_dogr_l, show: () => env.poppedRec.dogbones }),
        sep: UC.newBlank({ class: "pop-sep" }),
        exp: UC.newExpand("feeds & speeds", { }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        plunge: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("top & bottom", ov_hover),
        ov_topz: UC.newInput(LANG.ou_ztop_s, ov_topz),
        ov_botz: UC.newInput(LANG.ou_zbot_s, ov_botz),
        exp_end: UC.endExpand(),
    };

    const contourFilter = gcodeEditor('Layer Filter', 'filter');

    createPopOp('contour', {
        tool: 'camContourTool',
        spindle: 'camContourSpindle',
        step: 'camContourOver',
        rate: 'camContourSpeed',
        angle: 'camContourAngle',
        leave: 'camContourLeave',
        tolerance: 'camTolerance',
        flatness: 'camFlatness',
        reduction: 'camContourReduce',
        bridging: 'camContourBridge',
        bottom: 'camContourBottom',
        curves: 'camContourCurves',
        inside: 'camContourIn',
        clipto: 'camStockClipTo',
        filter: 'camContourFilter',
        axis: 'X'
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        axis: UC.newSelect(LANG.cd_axis, {}, "xyaxis"),
        sep: UC.newBlank({ class: "pop-sep" }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        sep: UC.newBlank({ class: "pop-sep" }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 10.0) }),
        leave: UC.newInput(LANG.cf_leav_s, { title: LANG.cf_leav_l, convert: toFloat, bound: UC.bound(0, 100) }),
        sep: UC.newBlank({ class: "pop-sep" }),
        angle: UC.newInput(LANG.cf_angl_s, { title: LANG.cf_angl_l, convert: toFloat, bound: UC.bound(45, 90), show: (op) => op.inputs.curves.checked }),
        flatness: UC.newInput(LANG.ou_flat_s, { title: LANG.ou_flat_l, convert: toFloat, bound: UC.bound(0, 1.0), units: false, round: 4 }),
        tolerance: UC.newInput(LANG.ou_toll_s, { title: LANG.ou_toll_l, convert: toFloat, bound: UC.bound(0, 10.0), units, round: 4 }),
        reduction: UC.newInput(LANG.ou_redu_s, { title: LANG.ou_redu_l, convert: toInt, bound: UC.bound(0, 10), units: false }),
        // bridging:  UC.newInput(LANG.ou_brdg_s, {title:LANG.ou_brdg_l, convert:toFloat, bound:UC.bound(0,1000.0), units:true, round:4, show:(op) => op.inputs.curves.checked}),
        sep: UC.newBlank({ class: "pop-sep" }),
        curves: UC.newBoolean(LANG.cf_curv_s, undefined, { title: LANG.cf_curv_l }),
        inside: UC.newBoolean(LANG.cf_olin_s, undefined, { title: LANG.cf_olin_l }),
        bottom: UC.newBoolean(LANG.cf_botm_s, undefined, { title: LANG.cf_botm_l, show: (op, conf) => conf ? conf.process.camZBottom : 0 }),
        clipto: UC.newBoolean(LANG.cf_clip_s, undefined, { title:LANG.cf_clip_l, show: () => !isWebGPU() }),
        filter: UC.newRow([UC.newButton(LANG.filter, contourFilter)], { class: "ext-buttons f-row" })
    };

    createPopOp('lathe', {
        tool: 'camLatheTool',
        spindle: 'camLatheSpindle',
        angle: 'camLatheAngle',
        step: 'camLatheOver',
        down: 'camLatheDown',
        expand: 'camLatheExpand',
        rate: 'camLatheSpeed',
        tolerance: 'camTolerance',
        filter: 'camContourFilter',
        leave: 'camContourLeave',
        linear: 'camLatheLinear',
        offStart: 'camLatheOffStart',
        offEnd: 'camLatheOffEnd',
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        sep: UC.newBlank({ class: "pop-sep" }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        sep: UC.newBlank({ class: "pop-sep" }),
        angle: UC.newInput(LANG.cc_sang_s, { title: LANG.cc_sang_l, convert: toFloat, bound: UC.bound(0.01, 180.0) }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 100.0) }),
        sepDn: UC.newBlank({ class: "pop-sep", show: () => evalOpNumeric(env.poppedRec, 'down', conf.get(), 0) > 0 }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units, show: isWebGPU }),
        expand: UC.newInput(LANG.cl_xpnd_s, { title: LANG.cl_xpnd_l, convert: toFloat, units, show: () => evalOpNumeric(env.poppedRec, 'down', conf.get(), 0) > 0 }),
        sep: UC.newBlank({ class: "pop-sep" }),
        offStart: UC.newInput(LANG.ci_laso_s, { title: LANG.ci_laso_l, convert: toFloat}),
        offEnd: UC.newInput(LANG.ci_laeo_s, { title: LANG.ci_laeo_l, convert: toFloat}),
        sep: UC.newBlank({ class: "pop-sep" }),
        tolerance: UC.newInput(LANG.ou_toll_s, { title: LANG.ou_toll_l, convert: toFloat, bound: UC.bound(0, 10.0), units, round: 4 }),
        leave: UC.newInput(LANG.cf_leav_s, { title: LANG.cf_leav_l, convert: toFloat, bound: UC.bound(0, 100) }),
        sep: UC.newBlank({ class: "pop-sep" }),
        linear: UC.newBoolean(LANG.ci_line_s, undefined, { title: LANG.ci_line_l }),
    };

    createPopOp('trace', {
        mode: 'camTraceType',
        clearing: 'camAreaClear',
        offset: 'camTraceOffset',
        spindle: 'camTraceSpindle',
        direction: 'camMillDirection',
        tool: 'camTraceTool',
        step: 'camTraceOver',
        down: 'camTraceDown',
        thru: 'camTraceThru',
        rate: 'camTraceSpeed',
        plunge: 'camTracePlunge',
        offover: 'camTraceOffOver',
        offz: 'camTraceOffZ',
        dogbone: 'camTraceDogbone',
        revbone: 'camTraceDogbone',
        ignore: 'camTraceIgnore',
        merge: 'camTraceMerge',
        ov_topz: 0,
        ov_botz: 0,
        ov_conv: '~camConventional',
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        mode: UC.newSelect(LANG.cu_type_s, { title: LANG.cu_type_l }, "trace"),
        clearing: UC.newSelect(LANG.cr_cpat_s, { title: LANG.cr_cpat_l, show: () => env.poppedRec.mode === "clear" }, "roughclear"),
        offset: UC.newSelect(LANG.cc_offs_s, { title: LANG.cc_offs_l, show: () => (env.poppedRec.mode === 'follow') }, "traceoff"),
        direction: UC.newSelect(LANG.ou_dire_s, { title: LANG.ou_dire_l }, "direction"),
        sep: UC.newBlank({ class: "pop-sep" }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 1.0), show: (op) => env.popOp.trace.rec.mode === "clear" }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units }),
        offover: UC.newInput(LANG.cc_offd_s, { title: LANG.cc_offd_l, convert: toFloat, units, show: () => env.poppedRec.offset !== "none" || env.poppedRec.mode === "clear" }),
        offz: UC.newInput(LANG.cc_offz_s, { title: LANG.cc_offz_l, convert: toFloat, units, show: () => env.poppedRec.mode === "follow" }),
        sep: UC.newBlank({ class: "pop-sep", modes: MODES.CAM, xshow: zDogSep }),
        thru: UC.newBoolean(LANG.cc_thru_s, undefined, { title: LANG.cc_thru_l }),
        ignore: UC.newBoolean(LANG.co_igno_s, undefined, { title: LANG.co_igno_l, show: () => env.poppedRec.mode === 'clear' }),
        // merge: UC.newBoolean(LANG.co_merg_s, undefined, { title: LANG.co_merg_l, show: () => !env.popOp.trace.rec.down }),
        dogbone: UC.newBoolean(LANG.co_dogb_s, undefined, { title: LANG.co_dogb_l, show: canDogBones }),
        revbone: UC.newBoolean(LANG.co_dogr_s, undefined, { title: LANG.co_dogr_l, show: canDogBonesRev }),
        exp: UC.newExpand("feeds & speeds", { }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        plunge: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("top & bottom", ov_hover),
        sep: UC.newBlank({ class: "pop-sep" }),
        ov_topz: UC.newInput(LANG.ou_ztop_s, ov_topz),
        ov_botz: UC.newInput(LANG.ou_zbot_s, ov_botz),
        exp_end: UC.endExpand(),
        sep: UC.newBlank({ class: "pop-sep" }),
        menu: UC.newRow([
            UC.newButton("select", traceAdd),
            // UC.newButton("load", traceLoad, { show: () => env.poppedRec.mode === "follow" }),
            // UC.newButton("", traceClear, { icon: '<i class="fa fa-trash"></i>' }),
        ], { class: "ext-buttons f-row", row: true }),
    };

    createPopOp('pocket', {
        direction: 'camMillDirection',
        spindle: 'camPocketSpindle',
        tool: 'camPocketTool',
        step: 'camPocketOver',
        down: 'camPocketDown',
        rate: 'camPocketSpeed',
        plunge: 'camPocketPlunge',
        expand: 'camPocketExpand',
        smooth: 'camPocketSmooth',
        refine: 'camPocketRefine',
        follow: 'camPocketFollow',
        contour: 'camPocketContour',
        outline: 'camPocketOutline',
        ov_topz: 0,
        ov_botz: 0,
        ov_conv: '~camConventional',
        tolerance: 'camTolerance',
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        direction: UC.newSelect(LANG.ou_dire_s, { title: LANG.ou_dire_l }, "direction"),
        sep: UC.newBlank({ class: "pop-sep" }),
        step: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.01, 1.0) }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units, show: () => !env.poppedRec.contour }),
        sep: UC.newBlank({ class: "pop-sep" }),
        expand: UC.newInput(LANG.cp_xpnd_s, { title: LANG.cp_xpnd_l, convert: toFloat, units, xshow: () => !env.poppedRec.contour }),
        refine: UC.newInput(LANG.cp_refi_s, { title: LANG.cp_refi_l, convert: toInt, show: () => env.poppedRec.contour }),
        smooth: UC.newInput(LANG.cp_smoo_s, { title: LANG.cp_smoo_l, convert: toInt }),
        tolerance: UC.newInput(LANG.ou_toll_s, { title: LANG.ou_toll_l, convert: toFloat, bound: UC.bound(0, 10.0), units, round: 4, show: () => env.poppedRec.contour }),
        follow: UC.newInput(LANG.cp_foll_s, { title: LANG.cp_foll_l, convert: toFloat }),
        sep: UC.newBlank({ class: "pop-sep" }),
        contour: UC.newBoolean(LANG.cp_cont_s, undefined, { title: LANG.cp_cont_s }),
        outline: UC.newBoolean(LANG.cp_outl_s, undefined, { title: LANG.cp_outl_l }),
        exp: UC.newExpand("feeds & speeds", { }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        plunge: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("top & bottom", ov_hover),
        sep: UC.newBlank({ class: "pop-sep" }),
        ov_topz: UC.newInput(LANG.ou_ztop_s, ov_topz),
        ov_botz: UC.newInput(LANG.ou_zbot_s, ov_botz),
        exp_end: UC.endExpand(),
        sep: UC.newBlank({ class: "pop-sep" }),
        menu: UC.newRow([UC.newButton("select", surfaceAdd)], { class: "ext-buttons f-row" }),
    };

    createPopOp('drill', {
        tool: 'camDrillTool',
        spindle: 'camDrillSpindle',
        down: 'camDrillDown',
        rate: 'camDrillDownSpeed',
        dwell: 'camDrillDwell',
        lift: 'camDrillLift',
        mark: 'camDrillMark',
        precision: 'camDrillPrecision',
        thru: 'camDrillThru',
        fromTop: 'camDrillFromStockTop',
    }).inputs = {
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        sep: UC.newBlank({ class: "pop-sep" }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, units }),
        dwell: UC.newInput(LANG.cd_dwll_s, { title: LANG.cd_dwll_l, convert: toFloat }),
        lift: UC.newInput(LANG.cd_lift_s, { title: LANG.cd_lift_l, convert: toFloat, units, show: () => !env.poppedRec.mark }),
        mark: UC.newBoolean(LANG.cd_mark_s, undefined, { title: LANG.cd_mark_l, show: () => !env.poppedRec.fromTop }),
        fromTop: UC.newBoolean(LANG.cd_ftop_s, undefined, { title: LANG.cd_ftop_l, show: () => !env.poppedRec.mark }),
        sep: UC.newBlank({ class: "pop-sep" }),
        thru: UC.newInput(LANG.cd_dtru_s, { title: LANG.cd_dtru_l, convert: toFloat, units, show: () => !env.poppedRec.mark }),
        precision: UC.newInput(LANG.cd_prcn_s, { title: LANG.cd_prcn_l, convert: toFloat, units, show: () => !env.poppedRec.mark }),
        sep: UC.newBlank({ class: "pop-sep", show: () => !env.poppedRec.mark }),
        actions: UC.newRow([
            UC.newButton(LANG.select, () => selectHoles(true), { title: LANG.cd_seli_l }),
            UC.newButton(LANG.cd_sela_s, () => selectHoles(false), { title: LANG.cd_sela_l })
        ], { class: "ext-buttons f-col" })
    };

    createPopOp('register', {
        tool:    'camDrillTool',
        spindle: 'camDrillSpindle',
        down:    'camDrillDown',
        rate:    'camDrillDownSpeed',
        dwell:   'camDrillDwell',
        lift:    'camDrillLift',
        feed:    'camRegisterSpeed',
        offset:  'camRegisterOffset',
        thru:    'camRegisterThru',
    }).inputs = {
        tool:     UC.newSelect(LANG.cc_tool, {}, "tools"),
        axis:     UC.newSelect(LANG.cd_axis, {}, "regaxis"),
        points:   UC.newSelect(LANG.cd_points, {show:() => env.poppedRec.axis !== '-'}, "regpoints"),
        sep:      UC.newBlank({class:"pop-sep"}),
        spindle:  UC.newInput(LANG.cc_spnd_s, {title:LANG.cc_spnd_l, convert:toInt, show:hasSpindle}),
        rate:     UC.newInput(LANG.cc_plng_s, {title:LANG.cc_plng_l, convert:toInt, units:true}),
        feed:     UC.newInput(LANG.cc_feed_s, {title:LANG.cc_feed_l, convert:toInt, units:true, show:() => env.poppedRec.axis === '-'}),
        sep:      UC.newBlank({class:"pop-sep"}),
        down:     UC.newInput(LANG.cc_sdwn_s, {title:LANG.cc_sdwn_l, convert:toFloat, units:true}),
        dwell:    UC.newInput(LANG.cd_dwll_s, {title:LANG.cd_dwll_l, convert:toFloat, show:() => env.poppedRec.axis !== '-'}),
        lift:     UC.newInput(LANG.cd_lift_s, {title:LANG.cd_lift_l, convert:toFloat, units:true, show:() => env.poppedRec.axis !== '-'}),
        sep:      UC.newBlank({class:"pop-sep"}),
        offset:   UC.newInput(LANG.cd_rego_s, {title:LANG.cd_rego_l, convert:toFloat, units:true, }),
        thru:     UC.newInput(LANG.cd_thru_s, {title:LANG.cd_thru_l, convert:toFloat, units:true}),
    };

    createPopOp('helical', {
        tool:    'camHelicalTool',
        offset:  'camHelicalOffset',
        spindle: 'camHelicalSpindle',
        rate:    'camHelicalDownSpeed',
        feed:    'camHelicalSpeed',
        down:    'camHelicalDown',
        finish:  'camHelicalBottomFinish',
        startAng:'camHelicalStartAngle',
        offOver: 'camHelicalOffsetOverride',
        entry:   'camHelicalEntry',
        entryOffset: 'camHelicalEntryOffset',
        exit:    'camHelicalExit',
        reverse: 'camHelicalReverse',
        clockwise:'camHelicalClockwise',
        thru:    'camHelicalThru',
        forceStartAng:'camHelicalForceStartAngle',
        fromTop: 'camHelicalFromStockTop',
    }).inputs = {
        tool:     UC.newSelect(LANG.cc_tool, {}, "tools"),
        offset:   UC.newSelect(LANG.cc_offs_s, {title: LANG.cc_offs_l,}, "helicaloff"),
        sep:      UC.newBlank({class:"pop-sep"}),
        spindle:  UC.newInput(LANG.cc_spnd_s, {title:LANG.cc_spnd_l, convert:toInt, show:hasSpindle}),
        rate:     UC.newInput(LANG.cc_plng_s, {title:LANG.cc_plng_l, convert:toFloat, units:true}),
        feed:     UC.newInput(LANG.cc_feed_s, {title:LANG.cc_feed_l, convert:toFloat, units:true}),
        down:     UC.newInput(LANG.ch_sdwn_s, {title:LANG.ch_sdwn_l, convert:toFloat, units:true}),
        startAng: UC.newInput(LANG.ch_stra_s, {title:LANG.ch_stra_l, convert:UC.toDegsFloat, bound:UC.bound(-360,360),show:() => env.poppedRec.forceStartAng}),
        offOver:  UC.newInput(LANG.cc_offd_s, {title:LANG.cc_offd_l, convert:toFloat, units:true, bound:UC.bound(0,Infinity)}),
        sep:      UC.newBlank({class:"pop-sep"}),
        entry:    UC.newSelect(LANG.ch_entr_s, {title: LANG.ch_entr_l}, "helicalentry"),
        exit:     UC.newSelect(LANG.ch_exit_s, {title: LANG.ch_exit_l}, "helicalexit"),
        entryOffset: UC.newInput(LANG.ch_ento_s, {title:LANG.ch_ento_l, convert:toFloat, units:true, show:() => env.poppedRec.entry === "center" || env.poppedRec.entry === true}),
        reverse:  UC.newBoolean(LANG.ch_rvrs_s,undefined, {title:LANG.ch_rvrs_l}),
        clockwise:UC.newBoolean(LANG.ch_clkw_s,undefined, {title:LANG.ch_clkw_l}),
        sep:      UC.newBlank({class:"pop-sep"}),
        finish:   UC.newBoolean(LANG.ch_fini_s,undefined, { title:LANG.ch_fini_l ,show: ()=>!env.poppedRec.reverse}),
        forceStartAng: UC.newBoolean(LANG.ch_fsta_s, undefined, {title:LANG.ch_fsta_l }),
        fromTop:  UC.newBoolean(LANG.cd_ftop_s,undefined, {title:LANG.cd_ftop_l}),
        sep:      UC.newBlank({class:"pop-sep"}),
        thru:     UC.newInput(LANG.cd_thru_s, {title:LANG.cd_thru_l, convert:toFloat, units:true}),
        actions: UC.newRow([
            UC.newButton(LANG.select, selectHelical, {title:LANG.cd_seli_l}),
        ], {class:"ext-buttons f-col"})
    };

    createPopOp('flip', {
        axis: 'camFlipAxis',
        invert: 'camFlipInvert'
    }).inputs = {
        axis: UC.newSelect(LANG.cd_axis, {}, "regaxis"),
        sep: UC.newBlank({ class: "pop-sep", modes: MODES.CAM, show: zBottom }),
        invert: UC.newBoolean(LANG.cf_nvrt_s, undefined, { title: LANG.cf_nvrt_l, show: zBottom }),
        sep: UC.newBlank({ class: "pop-sep" }),
        action: UC.newRow([UC.newButton(LANG.cf_menu, opFlip)], { class: "ext-buttons f-row" })
    };

    createPopOp('gcode', {
        gcode: 'camCustomGcode',
    }).inputs = {
        action: UC.newRow([UC.newButton(LANG.edit, gcodeEditor())], { class: "ext-buttons f-row" })
    };

    createPopOp('index', {
        degrees: 'camIndexAxis',
        absolute: 'camIndexAbs'
    }).inputs = {
        degrees: UC.newInput(LANG.ci_degr_s, { title: LANG.ci_degr_l, convert: toFloat, bound: UC.bound(-360, 360.0) }),
        absolute: UC.newBoolean(LANG.ci_abso_s, undefined, { title: LANG.ci_abso_l }),
        select: UC.newRow([UC.newButton(LANG.ci_face_s, startFaceUp)], { class: "ext-buttons f-row" })
    };

    const editEnable = gcodeEditor('Laser Enable Script', 'enable');
    const editOn = gcodeEditor('Laser On Script', 'on');
    const editOff = gcodeEditor('Laser Off Script', 'off');

    createPopOp('laser on', {
        enable: 'camLaserEnable',
        on: 'camLaserOn',
        off: 'camLaserOff',
        power: 'camLaserPower',
        adapt: 'camLaserAdaptive',
        adaptrp: 'camLaserAdaptMod',
        flat: 'camLaserFlatten',
        flatz: 'camLaserFlatZ',
        minp: 'camLaserPowerMin',
        maxp: 'camLaserPowerMax',
        minz: 'camLaserZMin',
        maxz: 'camLaserZMax',
    }).inputs = {
        enable: UC.newRow([UC.newButton(LANG.enable, editEnable)], { class: "ext-buttons f-row" }),
        on: UC.newRow([UC.newButton(LANG.on, editOn)], { class: "ext-buttons f-row" }),
        off: UC.newRow([UC.newButton(LANG.off, editOff)], { class: "ext-buttons f-row" }),
        sep: UC.newBlank({ class: "pop-sep" }),
        power: UC.newInput(LANG.cl_powr_s, { title: LANG.cl_powr_l, convert: toFloat, bound: UC.bound(0, 1.0), show: () => !env.poppedRec.adapt }),
        maxp: UC.newInput(LANG.cl_maxp_s, { title: LANG.cl_maxp_l, convert: toFloat, bound: UC.bound(0, 1.0), show: () => env.poppedRec.adapt }),
        minp: UC.newInput(LANG.cl_minp_s, { title: LANG.cl_minp_l, convert: toFloat, bound: UC.bound(0, 1.0), show: () => env.poppedRec.adapt }),
        maxz: UC.newInput(LANG.cl_maxz_s, { title: LANG.cl_maxz_l, convert: toFloat, show: () => env.poppedRec.adapt }),
        minz: UC.newInput(LANG.cl_minz_s, { title: LANG.cl_minz_l, convert: toFloat, show: () => env.poppedRec.adapt }),
        flatz: UC.newInput(LANG.cl_flaz_s, { title: LANG.cl_flaz_l, convert: toFloat, show: () => env.poppedRec.flat }),
        sep: UC.newBlank({ class: "pop-sep" }),
        adapt: UC.newBoolean(LANG.cl_adap_s, undefined, { title: LANG.cl_adap_l }),
        adaptrp: UC.newBoolean(LANG.cl_adrp_s, undefined, { title: LANG.cl_adrp_l, show: () => env.poppedRec.adapt }),
        flat: UC.newBoolean(LANG.cl_flat_s, undefined, { title: LANG.cl_flat_l }),
    };

    const editDisable = gcodeEditor('Laser Disable Script', 'disable');

    createPopOp('laser off', {
        disable: 'camLaserDisable',
    }).inputs = {
        disable: UC.newRow([UC.newButton(LANG.disable, editDisable)], { class: "ext-buttons f-row" }),
    };

    createPopOp('|', {}).inputs = {};

    createPopOp('loop', {
        repeat: 2,
        count: 1
    }).inputs = {
        repeat: UC.newInput('repeat', { title: "repeat count", convert: toInt, bound: UC.bound(1, 100), post: opRender }),
        count: UC.newInput('operations', { title: "num operations", convert: toInt, bound: UC.bound(1, 20), post: opRender })
    };

    createPopOp('area', {
        spindle: 'camAreaSpindle',
        tool: 'camAreaTool',
        mode: 'camAreaMode',
        clearing: 'camAreaClear',
        direction: 'camMillDirection',
        tr_type: 'camAreaTrace',
        sr_type: 'camAreaSurface',
        sr_angle: 'camAreaAngle',
        sr_slope_min: 'camAreaSlopeMin',
        sr_slope_max: 'camAreaSlopeMax',
        sr_alter: 'camAreaZigZag',
        over: 'camAreaOver',
        down: 'camAreaDown',
        rate: 'camAreaSpeed',
        plunge: 'camAreaPlunge',
        expand: 'camAreaExpand',
        walls: 'camAreaWalls',
        smooth: 'camAreaSmooth',
        follow: 'camAreaFollow',
        refine: 'camAreaRefine',
        outline: 'camAreaOutline',
        shadow: 'camAreaShadow',
        tolerance: 'camTolerance',
        dogbones: 'camAreaDogbones',
        revbones: 'camAreaRevbones',
        ov_topz: 0,
        ov_botz: 0,
        finish_cut: 0,
    }).inputs = {
        mode: UC.newSelect(LANG.mo_menu, { post: opRender }, "opmode"),
        clearing: UC.newSelect(LANG.cr_cpat_s, { title: LANG.cr_cpat_l, show: isClear }, "roughclear"),
        tr_type: UC.newSelect(LANG.cc_offs_s, { title: LANG.cc_offs_l, show: isTrace }, "traceoff"),
        sr_type: UC.newSelect("pattern", { title: "pattern", show: isSurface }, "surftyp"),
        sep: UC.newBlank({ class: "pop-sep" }),
        exp: UC.newExpand("area selection", { open }),
        menu: UC.newRow([
            UC.newButton("edge", traceAdd),
            UC.newButton("surface", surfaceAdd),
        ], { class: "ext-buttons f-row", show: () => !isShadow() }),
        shadow: UC.newBoolean(LANG.cp_shad_s, undefined, { title: LANG.cp_shad_l }),
        outline: UC.newBoolean(LANG.cp_outl_s, undefined, { title: LANG.cp_outl_l }),
        exp_end: UC.endExpand(),
        sep: UC.newBlank({ class: "pop-sep" }),
        exp: UC.newExpand("area modifiers", { }),
        walls: UC.newBoolean(LANG.ca_wall_s, undefined, { title: LANG.ca_wall_l }),
        expand: UC.newInput(LANG.cp_xpnd_s, { title: LANG.cp_xpnd_l, convert: toFloat, units }),
        smooth: UC.newInput(LANG.cp_smoo_s, { title: LANG.cp_smoo_l, convert: toInt, xshow: isSurface }),
        follow: UC.newInput(LANG.cp_foll_s, { title: LANG.cp_foll_l, convert: toFloat }),
        tolerance: UC.newInput(LANG.ou_toll_s, { title: LANG.ou_toll_l, convert: toFloat, bound: UC.bound(0, 10.0), units, round: 4, show: isSurface }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("tool & stepping", { open }),
        tool: UC.newSelect(LANG.cc_tool, {}, "tools"),
        direction: UC.newSelect(LANG.ou_dire_s, { title: LANG.ou_dire_l }, "direction"),
        sr_angle: UC.newInput(LANG.ca_sang_s, { title: LANG.ca_sang_l, convert: toFloat, bound: UC.bound(0, 360), show: isSurfaceLinear }),
        over: UC.newInput(LANG.cc_sovr_s, { title: LANG.cc_sovr_l, convert: toFloat, bound: UC.bound(0.001, 100.0), show: () => isClear() || isSurface() }),
        down: UC.newInput(LANG.cc_sdwn_s, { title: LANG.cc_sdwn_l, convert: toFloat, bound: UC.bound(0, 100.0), units, show: () => isClear() || isTrace() }),
        finish_cut: UC.newInput(LANG.ca_fini_s, { title: LANG.ca_fini_l, convert: toFloat, bound: UC.bound(0, 10.0), units, show: () => isClear() }), //todo: needs to check camInnerFirst
        refine: UC.newInput(LANG.cp_refi_s, { title: LANG.cp_refi_l, convert: toInt, show: isSurface }),
        sr_slope_min: UC.newInput(LANG.ca_slmn_s, { title: LANG.ca_slmn_l, convert: toFloat, bound: UC.bound(0, 90), show: isSurface }),
        sr_slope_max: UC.newInput(LANG.ca_slmx_s, { title: LANG.ca_slmx_l, convert: toFloat, bound: UC.bound(0, 90), show: isSurface }),
        sr_alter: UC.newBoolean(LANG.ca_altr_s, undefined, { title: LANG.ca_altr_l, show: isSurfaceLinear }),
        dogbones: UC.newBoolean(LANG.co_dogb_s, undefined, { title: LANG.co_dogb_l, show: isTrace }),
        revbones: UC.newBoolean(LANG.co_dogr_s, undefined, { title: LANG.co_dogr_l, show: () => env.poppedRec.dogbones }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("feeds & speeds", { }),
        sep: UC.newBlank({ class: "pop-sep" }),
        spindle: UC.newInput(LANG.cc_spnd_s, { title: LANG.cc_spnd_l, convert: toInt, show: hasSpindle }),
        rate: UC.newInput(LANG.cc_feed_s, { title: LANG.cc_feed_l, convert: toInt, units }),
        plunge: UC.newInput(LANG.cc_plng_s, { title: LANG.cc_plng_l, convert: toInt, units }),
        exp_end: UC.endExpand(),
        exp: UC.newExpand("bounds", ov_hover),
        sep: UC.newBlank({ class: "pop-sep" }),
        ov_topz: UC.newInput(LANG.ou_ztop_s, ov_topz),
        ov_botz: UC.newInput(LANG.ou_zbot_s, ov_botz),
        exp_end: UC.endExpand(),
    };

    // Reset expression mode so subsequent non-CAM-op inputs keep standard numeric behavior.
    UC.restore({ expr: false, onExprInput: null });

}
