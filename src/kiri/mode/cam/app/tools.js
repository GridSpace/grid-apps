/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $ } from '../../../../moto/webui.js';
import { api } from '../../../app/api.js';
import { consts } from '../../../app/consts.js';
import { settings as setconf } from '../../../app/conf/manager.js';
import { Tool, calcTaperAngle, calcTaperBallExtent, calcTaperLength } from '../core/tool.js';

const DEG2RAD = Math.PI / 180;

let { MODES } = consts,
    DOC = document,
    selectedTool = null,
    editTools = null,
    maxTool = 0;

function settings() {
    return api.conf.get();
}

function renderTools() {
    api.ui.toolSelect.innerHTML = '';
    maxTool = 0;
    editTools.forEach(function(tool, index) {
        maxTool = Math.max(maxTool, tool.number);
        tool.order = index;
        let opt = DOC.createElement('option');
        opt.appendChild(DOC.createTextNode(tool.name));
        opt.onclick = function() { selectTool(tool) };
        api.ui.toolSelect.appendChild(opt);
    });
}

/**
 * Toggle taper vs threadmill parameter groups in the tool editor dialog so
 * only relevant geometry fields are shown for the selected cutter type.
 */
function updateToolFieldVisibility(toolType) {
    const { ui } = api;
    const isThreadMill = toolType === 'threadmill';
    const isTaper = toolType === 'tapermill' || toolType === 'taperball';

    // Hide/show individual input rows and their immediately preceding group header.
    const showGroup = (inputs, visible) => {
        if (!inputs.length) return;
        const display = visible ? '' : 'none';
        const firstRow = inputs[0]?.parentNode;
        if (firstRow?.previousElementSibling?.classList?.contains('set-header')) {
            firstRow.previousElementSibling.style.display = display;
        }
        for (const input of inputs) {
            if (input?.parentNode) {
                input.parentNode.style.display = display;
            }
        }
    };

    showGroup([ui.toolTaperAngle, ui.toolTaperTip], isTaper);
    showGroup([ui.toolNeckDiam, ui.toolThreadAngle, ui.toolThreadTeeth, ui.toolThreadPitch], isThreadMill);
}

/**
 * Populate sensible default threadmill dimensions when a tool is switched to
 * or opened as type "threadmill" with missing properties.
 */
function ensureThreadToolDefaults(tool) {
    if (tool.type !== 'threadmill') {
        return;
    }
    if (!Number.isFinite(tool.neck_diam) || tool.neck_diam <= 0) {
        tool.neck_diam = Number(((tool.flute_diam || 4) * 0.6).toFixed(4));
    }
    if (!Number.isFinite(tool.thread_angle) || tool.thread_angle <= 0 || tool.thread_angle >= 180) {
        tool.thread_angle = 60;
    }
    if (!Number.isFinite(tool.thread_teeth) || tool.thread_teeth < 1) {
        tool.thread_teeth = 1;
    }
    if (!Number.isFinite(tool.thread_pitch) || tool.thread_pitch < 0) {
        tool.thread_pitch = 0;
    }
}

function selectTool(tool) {
    const { ui } = api;
    selectedTool = tool;
    ensureThreadToolDefaults(selectedTool);

    api.util.rec2ui({
        toolName: selectedTool.name,
        toolType: selectedTool.type,
        toolNum: selectedTool.number,
        toolMetric: selectedTool.metric,
        toolShaftDiam: selectedTool.shaft_diam,
        toolShaftLen: selectedTool.shaft_len,
        toolFluteDiam: selectedTool.flute_diam,
        toolFluteLen: selectedTool.flute_len,
        toolTaperAngle: selectedTool.taper_angle,
        toolTaperTip: selectedTool.taper_tip,
        toolNeckDiam: selectedTool.neck_diam ?? 0,
        toolThreadAngle: selectedTool.thread_angle ?? 60,
        toolThreadTeeth: selectedTool.thread_teeth ?? 1,
        toolThreadPitch: selectedTool.thread_pitch ?? 0,
    },{
        toolName: ui.toolName,
        toolType: ui.toolType,
        toolNum: ui.toolNum,
        toolMetric: ui.toolMetric,
        toolShaftDiam: ui.toolShaftDiam,
        toolShaftLen: ui.toolShaftLen,
        toolFluteDiam: ui.toolFluteDiam,
        toolFluteLen: ui.toolFluteLen,
        toolTaperAngle: ui.toolTaperAngle,
        toolTaperTip: ui.toolTaperTip,
        toolNeckDiam: ui.toolNeckDiam,
        toolThreadAngle: ui.toolThreadAngle,
        toolThreadTeeth: ui.toolThreadTeeth,
        toolThreadPitch: ui.toolThreadPitch,
    });

    if (tool.type === 'tapermill' || tool.type === 'taperball') {
        const taperLen = tool.flute_len;
        ui.toolTaperAngle.value =
            selectedTool.taper_angle =
            calcTaperAngle( (tool.flute_diam - tool.taper_tip) / 2, taperLen ).round(1);
    } else if (tool === 'drill') {
        ui.toolTaperAngle.value = selectedTool.taper_angle = 90;
    } else {
        ui.toolTaperAngle.value = selectedTool.taper_angle = 0;
    }

    updateToolFieldVisibility(selectedTool.type);
    renderTool(tool);
}

export function updateTool(ev) {
    const { ui } = api;
    const prevType = selectedTool.type;

    let changed = {
        toolName: selectedTool.name,
        toolType: selectedTool.type,
        toolNum: selectedTool.number,
        toolMetric: selectedTool.metric,
        toolShaftDiam: selectedTool.shaft_diam,
        toolShaftLen: selectedTool.shaft_len,
        toolFluteDiam: selectedTool.flute_diam,
        toolFluteLen: selectedTool.flute_len,
        toolTaperAngle: selectedTool.taper_angle,
        toolTaperTip: selectedTool.taper_tip,
        toolNeckDiam: selectedTool.neck_diam ?? 0,
        toolThreadAngle: selectedTool.thread_angle ?? 60,
        toolThreadTeeth: selectedTool.thread_teeth ?? 1,
        toolThreadPitch: selectedTool.thread_pitch ?? 0,
    };

    api.util.ui2rec(changed,{
        toolName: ui.toolName,
        toolType: ui.toolType,
        toolNum: ui.toolNum,
        toolMetric: ui.toolMetric,
        toolShaftDiam: ui.toolShaftDiam,
        toolShaftLen: ui.toolShaftLen,
        toolFluteDiam: ui.toolFluteDiam,
        toolFluteLen: ui.toolFluteLen,
        toolTaperAngle: ui.toolTaperAngle,
        toolTaperTip: ui.toolTaperTip,
        toolNeckDiam: ui.toolNeckDiam,
        toolThreadAngle: ui.toolThreadAngle,
        toolThreadTeeth: ui.toolThreadTeeth,
        toolThreadPitch: ui.toolThreadPitch,
    });

    selectedTool.name = changed.toolName;
    selectedTool.type = changed.toolType;
    selectedTool.number = changed.toolNum;
    selectedTool.metric = changed.toolMetric;
    selectedTool.shaft_diam = changed.toolShaftDiam;
    selectedTool.shaft_len = changed.toolShaftLen;
    selectedTool.flute_diam = changed.toolFluteDiam;
    selectedTool.flute_len = changed.toolFluteLen;
    selectedTool.taper_angle = changed.toolTaperAngle;
    selectedTool.taper_tip = changed.toolTaperTip;
    selectedTool.neck_diam = changed.toolNeckDiam;
    // Keep included thread angle strictly inside (0, 180) degrees so tan(angle/2) stays positive.
    if (selectedTool.type === 'threadmill') {
        const parsedAngle = Number(changed.toolThreadAngle);
        const clampedAngle = Number.isFinite(parsedAngle)
            ? Math.min(179, Math.max(1, parsedAngle))
            : 60;
        selectedTool.thread_angle = clampedAngle;
        ui.toolThreadAngle.value = clampedAngle;
    } else {
        selectedTool.thread_angle = changed.toolThreadAngle;
    }
    selectedTool.thread_teeth = Math.max(1, Math.round(changed.toolThreadTeeth || 1));
    selectedTool.thread_pitch = Math.max(0, changed.toolThreadPitch || 0);

    // Populate threadmill defaults immediately when switching cutter type.
    if (selectedTool.type === 'threadmill' && prevType !== 'threadmill') {
        ensureThreadToolDefaults(selectedTool);
        ui.toolNeckDiam.value = selectedTool.neck_diam;
        ui.toolThreadAngle.value = selectedTool.thread_angle;
        ui.toolThreadTeeth.value = selectedTool.thread_teeth;
        ui.toolThreadPitch.value = selectedTool.thread_pitch;
    }

    if (selectedTool.type === 'tapermill' || selectedTool.type === 'taperball') {
        const rad = (selectedTool.flute_diam - selectedTool.taper_tip) / 2;
        const ballRadius = selectedTool.type === 'taperball' ? selectedTool.taper_tip / 2 : 0;

        if (ev && ev.target === ui.toolTaperAngle) {
            const angle = parseFloat(ev.target.value || 5);
            const len = calcTaperLength(rad, angle * DEG2RAD);
            selectedTool.flute_len = len + ballRadius;
            ui.toolTaperAngle.value = angle.round(1);
            ui.toolFluteLen.value = selectedTool.flute_len.round(4);
        } else {
            const taperLen = selectedTool.flute_len - ballRadius;
            ui.toolTaperAngle.value =
                selectedTool.taper_angle =
                calcTaperAngle(rad, taperLen).round(1);
        }
    } else {
        ui.toolTaperAngle.value = selectedTool.taper_angle = 0;
    }

    updateToolFieldVisibility(selectedTool.type);
    renderTools();
    setToolChanged(true);
    renderTool(selectedTool);
}

function otag(o) {
    if (Array.isArray(o)) {
        let out = []
        o.forEach(oe => out.push(otag(oe)));
        return out.join('');
    }
    let tags = [];
    Object.keys(o).forEach(key => {
        let val = o[key];
        let att = [];
        Object.keys(val).forEach(tk => {
            let tv = val[tk];
            att.push(`${tk.replace(/_/g,'-')}="${tv}"`);
        });
        tags.push(`<${key} ${att.join(' ')}></${key}>`);
    });
    return tags.join('');
}

function renderTool(tool) {
    const { ui } = api;
    $('tool-view').innerHTML = '<svg id="tool-svg" width="100%" height="100%"></svg>';
    setTimeout(() => {
        let svg = $('tool-svg');
        let pad = 10;
        let dim = { w: svg.clientWidth, h: svg.clientHeight };
        let max = { w: dim.w - pad * 2, h: dim.h - pad * 2 };
        let off = { x: pad, y: pad };

        // Build Tool instance from the live edited tool object so unsaved edits
        // immediately update the preview silhouette.
        const toolInst = new Tool({ tools: [tool], controller: settings().controller }, tool.id);

        // Render threadmills as mirrored SVG polygons showing actual V-teeth, neck, and shank.
        if (toolInst.isThreadMill()) {
            const profile = toolInst.generateThreadProfile2D();
            const fluteTopZ = Math.max(toolInst.fluteLength(), toolInst.threadCuttingLength() + 0.25);
            const maxRadius = Math.max(...profile.map(pt => pt[0]), 0.1);
            const maxZ = Math.max(...profile.map(pt => pt[1]), 0.1);
            const scale = Math.min(max.h / maxZ, max.w / (maxRadius * 2));
            const centerX = dim.w / 2;
            const mapPoint = (radius, z) => `${(centerX + radius * scale).toFixed(2)},${(dim.h - off.y - z * scale).toFixed(2)}`;

            // Split outer silhouette at fluteTopZ so cutting flute/neck and shank get distinct shades.
            const fluteRight = [];
            const shankRight = [];
            for (const [radius, z] of profile) {
                if (radius === 0 && (z === 0 || z === maxZ)) continue;
                if (z <= fluteTopZ + 1e-4) {
                    fluteRight.push([radius, z]);
                }
                if (z >= fluteTopZ - 1e-4) {
                    shankRight.push([radius, z]);
                }
            }

            const buildMirroredPolygon = (sidePoints) => {
                const right = sidePoints.map(([r, z]) => mapPoint(r, z));
                const left = sidePoints.slice().reverse().map(([r, z]) => mapPoint(-r, z));
                return right.concat(left).join(' ');
            };

            const parts = [];
            if (fluteRight.length >= 2) {
                parts.push({ polygon: { points: buildMirroredPolygon(fluteRight), fill: '#999999' } });
            }
            if (shankRight.length >= 2) {
                parts.push({ polygon: { points: buildMirroredPolygon(shankRight), fill: '#666666' } });
            }
            svg.innerHTML = otag(parts);
            return;
        }

        const resolution = (toolInst.maxDiameter() / toolInst.unitScale()) / 100;
        toolInst.generateProfile(resolution);

        const profile = toolInst.profile;
        const { pix } = toolInst.profileDim;

        // Extract cross-section at y=0 (center line)
        // Profile is stored as [dx, dy, z_offset, dx, dy, z_offset, ...]
        let crossSection = [];
        for (let i = 0; i < profile.length; i += 3) {
            let dx = profile[i];
            let dy = profile[i + 1];
            let  z = profile[i + 2];
            // Only take points where dy is approximately 0 (center line)
            if (Math.abs(dy) < 0.01) {
                crossSection.push({ x: dx * resolution, z });
            }
        }

        // Section lengths
        let slen = toolInst.shaftLength();
        let flen = toolInst.fluteLength();

        // Find bounds
        let minZ = Math.min(...crossSection.map(p => p.z), -(slen + flen));
        let maxZ = Math.max(...crossSection.map(p => p.z), 0);
        let minX = Math.min(...crossSection.map(p => p.x));
        let maxX = Math.max(...crossSection.map(p => p.x));
        let zRange = maxZ - minZ;
        let xRange = maxX - minX;

        // Scale to fit
        let scale = Math.min(max.h / zRange, max.w / xRange);

        // Center horizontally if tool is narrower than viewport
        let xOffset = off.x + (max.w - xRange * scale) / 2;

        // Draw vertical lines for each point
        let parts = [];
        let stroke_width = 1;

        crossSection.forEach(p => {
            let x  = xOffset + (p.x - minX) * scale;
            let y1 = dim.h - off.y - (maxZ - p.z) * scale;   // tip point
            let y2 = dim.h - off.y - (flen) * scale;         // top flute
            let y3 = dim.h - off.y - (slen + flen) * scale;  // top shaft

            // flute
            parts.push({ line: {
                x1: x,
                x2: x,
                y1: y1,
                y2: y2,
                stroke: "#999999",
                stroke_width
            }});

            // shaft
            parts.push({ line: {
                x1: x,
                x2: x,
                y1: y2,
                y2: y3,
                stroke: "#666666",
                stroke_width
            }});

        });

        svg.innerHTML = otag(parts);
    }, 10);
}

function setToolChanged(changed) {
    editTools.changed = changed;
    api.ui.toolsSave.disabled = !changed;
}

export function showTools() {
    if (api.mode.get_id() !== MODES.CAM) return;
    setconf.sync.get().then(_showTools);
}

function _showTools() {
    const { ui } = api;

    // Clone each tool record so unsaved edits in the dialog never mutate live settings.tools.
    editTools = settings().tools.map(tool => Object.assign({}, tool)).sort((a,b) => {
        return a.name > b.name ? 1 : -1;
    });

    setToolChanged(false);

    ui.toolsClose.onclick = function() {
        if (editTools.changed && !confirm("abandon changes?")) return;
        api.dialog.hide();
    };
    ui.toolAdd.onclick = function() {
        let metric = settings().controller.units === 'mm';
        editTools.push(Object.assign({
            id: Date.now(),
            number: maxTool + 1,
            name: "new tool",
            type: "endmill",
            taper_tip: 0,
            metric
        }, metric ? {
            shaft_diam: 2,
            shaft_len: 15,
            flute_diam: 2,
            flute_len: 20,
        } : {
            shaft_diam: 0.25,
            shaft_len: 1.5,
            flute_diam: 0.25,
            flute_len: 2,
        }));
        setToolChanged(true);
        renderTools();
        ui.toolSelect.selectedIndex = editTools.length-1;
        selectTool(editTools[editTools.length-1]);
    };
    ui.toolCopy.onclick = function() {
        let clone = Object.assign({}, selectedTool);
        let { name } = clone;
        let split = name.split(' ');
        let endv = parseInt(split.pop());
        if (endv) {
            name = split.join(' ') + ' ' + (endv + 1);
        } else {
            name = `${name} 2`;
        }
        clone.id = Date.now();
        clone.number = maxTool + 1;
        clone.name = name;
        editTools.push(clone);
        setToolChanged(true);
        renderTools();
        ui.toolSelect.selectedIndex = editTools.length-1;
        selectTool(editTools[editTools.length-1]);
    };
    ui.toolDelete.onclick = function() {
        editTools.remove(selectedTool);
        setToolChanged(true);
        renderTools();
    };
    ui.toolsSave.onclick = function() {
        if (selectedTool) updateTool();
        settings().tools = editTools.sort((a,b) => {
            return a.name < b.name ? -1 : 1;
        });
        setToolChanged(false);
        api.conf.save();
        api.conf.update_fields();
        api.event.settings();
        setconf.sync.put();
    };
    ui.toolsImport.onclick = (ev) => api.event.import(ev);
    ui.toolsExport.onclick = () => {
        api.uc.prompt("Export Tools Filename", "tools").then(name => {
            if (!name) {
                return;
            }
            const record = {
                version: api.version,
                tools: api.conf.get().tools,
                time: Date.now()
            };
            api.util.download(api.util.b64enc(record), `${name}.km`);
        });
    };

    renderTools();
    if (editTools.length > 0) {
        selectTool(editTools[0]);
        ui.toolSelect.selectedIndex = 0;
    } else {
        ui.toolAdd.onclick();
    }

    api.dialog.show('tools');
    ui.toolSelect.focus();
}

export const tools = {
    updateTool,
    showTools
};
