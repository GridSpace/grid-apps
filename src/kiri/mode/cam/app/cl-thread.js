/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Client-side cylinder selection and matching helpers for the CAM threading
 * operation. Reuses the worker's cylindrical surface detector (shared with
 * helical) and adds diameter/orientation matching across all widgets.
 */

import { api } from '../../../app/api.js';
import { CAM } from './dispatch.js';
import { clearPops, env } from './init-ui.js';
import { getThreadPreset } from '../core/threads.js';

let activeAlert;
export let threadOn = false;
// Track every widget whose cylinder highlights were touched by select OR match
// so threadDone() always cleans them up even in match-only workflows.
const highlightedWidgets = new Set();

/**
 * Convert the currently active indexed rotation angle (radians) to degrees for
 * CAM.surface_prep, returning false when not in indexed mode.
 */
function getSurfacePrepIndex() {
    return Number.isFinite(env.currentIndex) ? env.currentIndex * (180 / Math.PI) : false;
}

/**
 * Enter interactive cylinder face selection mode for the currently popped
 * thread operation. Clicking a hole wall or boss wall toggles that cylinder
 * and displays its detected diameter and orientation (internal vs external).
 */
export function selectThread() {
    if (threadOn) {
        return threadDone();
    }
    clearPops();
    activeAlert = api.show.alert('analyzing surfaces...', 1000);
    const cylinders = env.poppedRec.cylinders = env.poppedRec.cylinders || {};

    CAM.surface_prep(getSurfacePrepIndex(), () => {
        api.hide.alert(activeAlert);
        activeAlert = api.show.alert('[esc] cancels cylinder selection');
        // Clear any leftover highlight state from a prior match or op before restoring
        // this op's cylinders so toggling never inadvertently turns matched faces OFF.
        for (const widget of api.widgets.all()) {
            CAM.cylinderClear(widget);
        }
        highlightedWidgets.clear();
        // Restore highlight for any cylinders already attached to this op.
        for (const [widgetId, faceRoots] of Object.entries(cylinders)) {
            const widget = api.widgets.forid(widgetId);
            if (widget && faceRoots?.length) {
                highlightedWidgets.add(widget);
                for (const faceId of faceRoots) {
                    CAM.cylinderToggle(widget, faceId, () => {});
                }
            }
        }
    });

    threadOn = env.hoveredOp;
    threadOn.classList.add('editing');
    api.feature.on_mouse_up = (intersection) => {
        if (!intersection?.face || !intersection?.object?.widget) {
            return;
        }
        const { face } = intersection;
        const minVertexIndex = Math.min(face.a, face.b, face.c);
        const faceId = minVertexIndex / 3;
        const widget = intersection.object.widget;
        CAM.cylinderToggle(widget, faceId, (result) => {
            if (result?.error) {
                api.show.alert(result.error, 3000);
                console.log(result.error);
                return;
            }
            highlightedWidgets.add(widget);
            if (Array.isArray(result)) {
                cylinders[widget.id] = result;
                api.conf.save();
                return;
            }
            cylinders[widget.id] = result.faces;
            api.conf.save();
            if (result.diam) {
                const kind = result.interior ? 'internal hole' : 'external boss';
                const useInches = api.conf.get()?.controller?.units === 'in';
                const diamLabel = useInches
                    ? `${(result.diam / 25.4).toFixed(4)} in`
                    : `${result.diam.toFixed(3)} mm`;
                api.show.alert(`selected ${kind}: Ø${diamLabel}`, 2500);
            }
        });
    };
}

/**
 * Resolve matching cylinders across all widgets for the active thread operation.
 *
 * Strategy:
 *   1. If one or more cylinders are already selected, inspect their diameter
 *      and internal/external orientation and select all matching cylinders.
 *   2. Otherwise, if a standard preset (metric/unc/unf) is active, match
 *      cylinders matching either the preset's internal starting diameter
 *      (tapDrill / minorInternal when refDiam="minor", or major when refDiam="major")
 *      or external major diameter.
 *   3. Otherwise, alert the user to pick a sample cylinder first.
 */
export async function selectMatchingThreads() {
    const rec = env.poppedRec;
    if (!rec) {
        return;
    }
    const cylinders = rec.cylinders = rec.cylinders || {};
    const widgets = api.widgets.all();
    if (!widgets.length) {
        api.show.alert('no parts loaded', 2500);
        return;
    }

    const prepAlert = api.show.alert('finding matching cylinders...');
    await new Promise(resolve => CAM.surface_prep(getSurfacePrepIndex(), resolve));

    const targets = [];
    const existingByWidget = new Map();

    // Collect diameter/orientation templates and face groups from the active op's
    // already-selected cylinders before clearing stale cross-op widget state.
    for (const [widgetId, faceRoots] of Object.entries(cylinders)) {
        const widget = api.widgets.forid(widgetId);
        if (!widget || !Array.isArray(faceRoots) || !faceRoots.length) {
            continue;
        }
        const widgetSelections = [];
        for (const faceId of faceRoots) {
            const info = await new Promise(resolve => CAM.cylinderFind(widget, faceId, resolve));
            if (info && !info.error && Number.isFinite(info.diam)) {
                if (Array.isArray(info.faces) && info.faces.length) {
                    widgetSelections.push({ faceId, faces: info.faces });
                }
                const exists = targets.some(
                    target => Math.abs(target.diam - info.diam) < 0.05 && target.interior === info.interior
                );
                if (!exists) {
                    targets.push({ diam: info.diam, interior: info.interior });
                }
            }
        }
        if (widgetSelections.length) {
            existingByWidget.set(widgetId, widgetSelections);
        }
    }

    // When nothing is selected yet, derive match targets from the active preset.
    if (!targets.length && rec.standard && rec.standard !== 'custom') {
        const presetId = rec.standard === 'metric'
            ? rec.metricPreset
            : rec.standard === 'unc'
                ? rec.uncPreset
                : rec.unfPreset;
        const preset = getThreadPreset(rec.standard, presetId);
        if (preset) {
            if (rec.refDiam === 'major') {
                // Allow either internal or external cylinders at the nominal major diameter.
                targets.push({ diam: preset.major, interior: null });
            } else {
                // Internal holes are modeled at tap drill or minor diameter; external bosses at major.
                targets.push({ diam: preset.tapDrill, interior: true });
                if (Math.abs(preset.minorInternal - preset.tapDrill) > 0.05) {
                    targets.push({ diam: preset.minorInternal, interior: true });
                }
                targets.push({ diam: preset.major, interior: false });
            }
        }
    }

    if (!targets.length) {
        api.hide.alert(prepAlert);
        api.show.alert('select a sample cylinder first (or pick a thread preset)', 3500);
        return;
    }

    // Reset stale highlights across all widgets so matching only keeps this op's
    // existing selections plus the newly matched cylinders (never a previous op's).
    for (const widget of widgets) {
        CAM.cylinderClear(widget);
    }
    highlightedWidgets.clear();

    let totalMatched = 0;
    for (const widget of widgets) {
        const existing = existingByWidget.get(widget.id);
        if (existing?.length) {
            widget._cylinders = widget._cylinders || {};
            for (const entry of existing) {
                widget._cylinders[entry.faceId] = entry.faces;
            }
        }
        const matchResult = await new Promise(resolve =>
            CAM.cylinderMatch(widget, targets, 0.15, resolve)
        );
        highlightedWidgets.add(widget);
        if (matchResult?.faces) {
            cylinders[widget.id] = matchResult.faces;
            totalMatched += matchResult.count || 0;
        }
    }

    api.conf.save();
    api.hide.alert(prepAlert);
    api.show.alert(`matched ${totalMatched} cylinder${totalMatched === 1 ? '' : 's'}`, 2500);
}

/**
 * Exit cylinder selection mode and clear temporary face highlights.
 */
export function threadDone() {
    // Always clear temporary highlights even if selectThread() was never toggled on
    // (for example, after running match-only selection and closing the popover).
    for (const widget of highlightedWidgets) {
        CAM.cylinderClear(widget);
    }
    highlightedWidgets.clear();

    const cylinders = env.poppedRec?.cylinders;
    if (cylinders) {
        for (const widgetId of Object.keys(cylinders)) {
            const widget = api.widgets.forid(widgetId);
            if (widget) {
                CAM.cylinderClear(widget);
            } else {
                delete cylinders[widgetId];
            }
        }
    }

    if (activeAlert !== undefined) {
        api.hide.alert(activeAlert);
        activeAlert = undefined;
    }
    if (threadOn) {
        api.feature.on_mouse_up = undefined;
        threadOn.classList?.remove('editing');
        threadOn = false;
    }
}
