/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $ } from '../../../moto/webui.js';
import { api } from '../api.js';
import { conf } from './defaults.js';
import { settings as set_ctrl } from './manager.js';

/**
 * Process fields tied to the active part/workspace rather than machine,
 * tool, or material preferences. Reset to mode defaults on File -> New.
 */
const WORKSPACE_RESET_KEYS = {
    CAM: [
        'ops',
        'op2',
        'camOriginOffX',
        'camOriginOffY',
        'camOriginOffZ',
        'camZTop',
        'camZBottom',
        'camZOffset',
        'camZAnchor',
        'camStockX',
        'camStockY',
        'camStockZ',
        'camStockOffset',
        'camStockIndexed',
    ],
    FDM: [
        'ranges',
    ],
    WEDM: [
        'ctOriginOffX',
        'ctOriginOffY',
    ],
};

function export_device(exp, name) {
    name = (name || "device")
        .toLowerCase()
        .replace(/ /g,'_')
        .replace(/\./g,'_');
    api.uc.prompt("Export Device Filename", name).then(name => {
        if (name) {
            api.util.download(exp, `${name}.km`);
        }
    });
}

function export_objects(format = "stl") {
    // return selection.export();
    api.uc.confirm("Export Filename", {ok:true, cancel: false}, `selected.${format}`).then(name => {
        if (!name) return;
        if (name.toLowerCase().indexOf(`.${format}`) < 0) {
            name = `${name}.${format}`;
        }
        api.util.download(api.selection.export(format), name);
    });
}

function export_profile() {
    const opt = {pre: [
        "<div class='f-col a-center gap5 mlr10'>",
        "  <h3>Workspace Export</h3>",
        "  <label>This will create a backup of your</label>",
        "  <label>workspace, devices, and settings</label>",
        "  <span class='mt10'><input id='excwork' type='checkbox'>&nbsp;Exclude meshes</span>",
        "</div>"
    ]};
    let suggestion = "workspace";
    let file = api.widgets.all()[0]?.meta.file || '';
    if (file) {
        suggestion = `${suggestion}_${file.split('.')[0]}`.replaceAll(' ','_');
    };
    api.uc.confirm("Filename", {ok:true, cancel: false}, suggestion, opt).then(name => {
        if (!name) return;

        let work = !$('excwork').checked;
        let json = api.conf.export({work, clear:true});

        api.client.zip([
            {name:"workspace.json", data:JSON.stringify(json)}
        ], progress => {
            api.show.progress(progress.percent/100, "compressing workspace");
        }, output => {
            api.show.progress(0);
            api.util.download(output, `${name}.kmz`);
        });
    });
}

/**
 * Reset part/workspace-specific process fields and transient workspace maps
 * back to the current mode's defaults while preserving machine, tool, speed,
 * origin-top/center, and application preference settings.
 */
function reset_workspace_settings() {
    const currentSettings = set_ctrl.get();
    const activeProcess = set_ctrl.proc();
    const activeMode = set_ctrl.mode();
    const resetKeys = WORKSPACE_RESET_KEYS[activeMode] || [];
    const modeDefaults = conf.defaults[activeMode?.toLowerCase()]?.p;

    if (activeProcess && modeDefaults) {
        for (const fieldKey of resetKeys) {
            if (!Object.prototype.hasOwnProperty.call(modeDefaults, fieldKey)) {
                continue;
            }
            const defaultValue = modeDefaults[fieldKey];
            if (Array.isArray(defaultValue)) {
                // Clear existing arrays in place to preserve any references held elsewhere.
                if (Array.isArray(activeProcess[fieldKey])) {
                    activeProcess[fieldKey].length = 0;
                } else {
                    activeProcess[fieldKey] = [];
                }
            } else if (defaultValue && typeof defaultValue === 'object') {
                activeProcess[fieldKey] = Object.clone ? Object.clone(defaultValue) : structuredClone(defaultValue);
            } else {
                activeProcess[fieldKey] = defaultValue;
            }
        }
    }

    // Clear transient per-workspace widget and synthesis metadata maps.
    if (currentSettings) {
        currentSettings.widget = {};
        currentSettings.synth = {};
    }
}

function new_workspace() {
    api.uc.confirm("Clear Workspace?", {ok:true, cancel: false}).then(value => {
        if (value === true) {
            // Cancel active hover/selection tools before resetting settings so no
            // in-progress interaction mutates process state mid-reset.
            api.event.emit('key.esc');
            reset_workspace_settings();
            // Sync bound DOM inputs and conditional field visibility (e.g. camZAnchor /
            // camStockIndexGrid when camStockIndexed resets) before platform.clear()
            // recalculates bounds/stock/origin and persists settings.
            api.conf.update_fields(set_ctrl.proc());
            api.uc.refresh();
            // Clear all widgets, return to arrange view, refresh bounds/stock/origin,
            // and persist the clean workspace state (emitting settings.saved).
            api.platform.clear();
            // Hide floating selection panels if open.
            $('panel-rotate')?.classList.add('hide');
            $('panel-scale')?.classList.add('hide');
        }
    });
}

function settings_save(ev, name) {
    if (ev) {
        ev.stopPropagation();
        ev.preventDefault();
    }

    api.dialog.hide();
    let mode = api.mode.get(),
        s = api.conf.get(),
        def = "default",
        cp = s.process,
        pl = s.sproc[mode],
        lp = s.cproc[mode],
        saveAs = (name) => {
            if (!name) {
                return;
            }
            let np = pl[name] = {};
            cp.processName = name;
            pl[name] = Object.clone(cp);
            for (let k in cp) {
                if (!cp.hasOwnProperty(k)) continue;
                np[k] = cp[k];
            }
            s.cproc[mode] = name;
            s.devproc[s.device.deviceName] = name;
            api.conf.save();
            api.conf.update();
            api.event.settings();
            api.settings.sync.put();
        };

    if (name) {
        saveAs(name);
    } else {
        api.uc.prompt("Save Settings As", cp ? lp || def : def).then(saveAs);
    }
}

function settings_load() {
    api.conf.show();
}

function update_platform_size() {
    api.conf.update();
    api.platform.update_size();
    api.platform.update_origin();
}

export const settingsOps = {
    export_device,
    export_objects,
    export_profile,
    new_workspace,
    settings_save,
    settings_load,
    update_device: update_platform_size,
};
