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

    CAM.surface_prep(false, () => {
        api.hide.alert(activeAlert);
        activeAlert = api.show.alert('[esc] cancels cylinder selection');
        // Restore highlight for any cylinders already attached to this op.
        for (const [widgetId, faceRoots] of Object.entries(cylinders)) {
            const widget = api.widgets.forid(widgetId);
            if (widget && faceRoots?.length) {
                for (const faceId of faceRoots) {
                    CAM.cylinderToggle(widget, faceId, () => {});
                }
            }
        }
    });

    threadOn = env.hoveredOp;
    threadOn.classList.add('editing');
    api.feature.on_mouse_up = (intersection) => {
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
            if (Array.isArray(result)) {
                cylinders[widget.id] = result;
                return;
            }
            cylinders[widget.id] = result.faces;
            if (result.diam) {
                const kind = result.interior ? 'internal hole' : 'external boss';
                api.show.alert(`selected ${kind}: Ø${result.diam.toFixed(3)} mm`, 2500);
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
    await new Promise(resolve => CAM.surface_prep(false, resolve));

    const targets = [];

    // Collect diameter/orientation templates from any already-selected cylinders.
    for (const [widgetId, faceRoots] of Object.entries(cylinders)) {
        const widget = api.widgets.forid(widgetId);
        if (!widget || !Array.isArray(faceRoots) || !faceRoots.length) {
            continue;
        }
        for (const faceId of faceRoots) {
            const info = await new Promise(resolve => CAM.cylinderFind(widget, faceId, resolve));
            if (info && !info.error && Number.isFinite(info.diam)) {
                const exists = targets.some(
                    target => Math.abs(target.diam - info.diam) < 0.05 && target.interior === info.interior
                );
                if (!exists) {
                    targets.push({ diam: info.diam, interior: info.interior });
                }
            }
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

    let totalMatched = 0;
    for (const widget of widgets) {
        const matchResult = await new Promise(resolve =>
            CAM.cylinderMatch(widget, targets, 0.15, resolve)
        );
        if (matchResult?.faces) {
            cylinders[widget.id] = matchResult.faces;
            totalMatched += matchResult.count || 0;
        }
    }

    api.hide.alert(prepAlert);
    api.show.alert(`matched ${totalMatched} cylinder${totalMatched === 1 ? '' : 's'}`, 2500);
}

/**
 * Exit cylinder selection mode and clear temporary face highlights.
 */
export function threadDone() {
    if (!(threadOn && env.poppedRec && env.poppedRec.cylinders)) {
        return;
    }
    const { cylinders } = env.poppedRec;
    for (const widgetId of Object.keys(cylinders)) {
        const widget = api.widgets.forid(widgetId);
        if (widget) {
            CAM.cylinderClear(widget);
        } else {
            delete cylinders[widgetId];
        }
    }
    api.hide.alert(activeAlert);
    api.feature.on_mouse_up = undefined;
    threadOn.classList.remove('editing');
    threadOn = false;
}
