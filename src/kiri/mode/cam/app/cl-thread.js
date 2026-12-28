/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Client-side cylinder detection, selection, and matching UI for the CAM
 * threading operation. Mirrors the Drill op's InstancedMesh picker (cl-hole.js)
 * backed by the worker's horizontal Z-slice detector (thread_cylinders),
 * supporting both internal holes and external circular bosses while tolerating
 * real-world CAD mesh tessellation imperfections.
 *
 * Preserves PR #548 review behaviors:
 *   - Indexed-mode angle forwarding to the worker detector
 *   - Inch/metric workspace unit formatting on selection alerts
 *   - Unconditional overlay cleanup & op isolation on threadDone()
 *   - Null/invalid raycast intersection guarding
 *   - Immediate api.conf.save() persistence on selection and match
 */

import { api } from '../../../app/api.js';
import { CAM } from './dispatch.js';
import { clearPops, env } from './init-ui.js';
import { getThreadPreset } from '../core/threads.js';

const COLOR_SELECTED = 0xff0000;
const COLOR_INTERNAL = 0x39e366;
const COLOR_EXTERNAL = 0x38bdf8;
const EXTERNAL_RADIUS_PAD = 0.15; // Prevent z-fighting against external boss walls

let cylGeo;
let cylMaterial;
let activeAlert;
let activeRec;
export let threadOn = false;
// Track every widget whose thread overlay mesh was created by select OR match
// so threadDone() always cleans them up even in match-only workflows.
const highlightedWidgets = new Set();

/**
 * Convert the currently active indexed rotation angle (radians) to degrees for
 * CAM.threadCylinders, returning false when not in indexed mode.
 */
function getSurfacePrepIndex() {
    return Number.isFinite(env.currentIndex) ? env.currentIndex * (180 / Math.PI) : false;
}

/**
 * Return true when an op.cylinders entry is already a cached array of
 * slice-based cylinder descriptor objects (as opposed to missing or legacy
 * numeric face IDs).
 */
function isDescriptorCache(list) {
    return (
        Array.isArray(list) &&
        list.every(item => item && typeof item === 'object' && Number.isFinite(item.diam))
    );
}

/**
 * Format a diameter in mm according to the active workspace unit setting.
 */
function formatDiameter(diamMm) {
    const useInches = api.conf.get()?.controller?.units === 'in';
    return useInches
        ? `${(diamMm / 25.4).toFixed(4)} in`
        : `${diamMm.toFixed(3)} mm`;
}

/**
 * Build or replace the clickable InstancedMesh overlay representing all
 * detected threadable cylinders on a widget.
 */
function createThreadMesh(widget, cylinders) {
    if (!cylGeo) {
        cylGeo = new THREE.CylinderGeometry(1, 1, 1, 24);
        cylMaterial = new THREE.MeshPhongMaterial();
    }
    if (widget.threadMesh) {
        widget.mesh?.remove?.(widget.threadMesh);
        if (widget.adds) {
            widget.adds.remove(widget.threadMesh);
        }
        widget.threadMesh.dispose?.();
        widget.threadMesh = null;
    }
    if (!cylinders?.length) {
        return null;
    }

    widget.threadMesh = new THREE.InstancedMesh(cylGeo, cylMaterial, cylinders.length);
    const baseMatrix = new THREE.Matrix4();

    for (let [i, cyl] of cylinders.entries()) {
        const isInternal = cyl.interior !== false;
        const color = cyl.selected
            ? COLOR_SELECTED
            : (isInternal ? COLOR_INTERNAL : COLOR_EXTERNAL);
        // Slightly expand external boss overlays so they render cleanly above the
        // part surface without z-fighting and remain easy to click.
        const renderRadius = isInternal ? cyl.diam / 2 : cyl.diam / 2 + EXTERNAL_RADIUS_PAD;
        const matrix = new THREE.Matrix4()
            .copy(baseMatrix)
            .multiply(new THREE.Matrix4().makeTranslation(cyl.x, cyl.y, cyl.z - cyl.depth / 2))
            .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2))
            .multiply(new THREE.Matrix4().makeScale(renderRadius, cyl.depth, renderRadius));
        widget.threadMesh.setMatrixAt(i, matrix);
        widget.threadMesh.setColorAt(i, new THREE.Color(color));
        cyl.widgetID = widget.id;
    }

    widget.mesh?.add?.(widget.threadMesh);
    if (widget.adds) {
        widget.adds.push(widget.threadMesh); // enable raycast click detection
    }
    highlightedWidgets.add(widget);
    return widget.threadMesh;
}

/**
 * Remove and dispose only the thread overlay mesh from a widget while keeping
 * tabs, traces, and drill hole overlays in widget.adds intact.
 */
function removeThreadMesh(widget) {
    if (!widget?.threadMesh) {
        return;
    }
    widget.threadMesh.visible = false;
    widget.mesh?.remove?.(widget.threadMesh);
    if (widget.adds) {
        widget.adds.remove(widget.threadMesh);
    }
    widget.threadMesh.dispose?.();
    widget.threadMesh = null;
}

/**
 * Show or refresh the interactive cylinder overlay across all widgets using
 * the cached descriptors stored on `rec.cylinders`.
 */
function activateOverlay(rec) {
    activeRec = rec;
    if (!threadOn) {
        clearPops();
        threadOn = env.hoveredOp;
        if (threadOn && typeof threadOn === 'object' && threadOn.classList) {
            threadOn.classList.add('editing');
        } else {
            // Allow programmatic/match invocations even when no op row is hovered.
            threadOn = true;
        }
    }
    api.feature.hover = true;
    api.feature.hoverAdds = true;
    env.hover = selectThreadHover;
    env.hoverUp = selectThreadHoverUp;

    api.widgets.for(widget => {
        // Clear any leftover overlay from a previous Thread op before rendering this op.
        removeThreadMesh(widget);
        if (widget.adds) {
            const list = rec.cylinders?.[widget.id] || [];
            createThreadMesh(widget, list);
        }
    });
    highlightedWidgets.clear();
    api.widgets.for(widget => {
        if (widget.threadMesh) {
            highlightedWidgets.add(widget);
        }
    });
    api.widgets.setOpacity?.(0.8);
}

/**
 * Ensure `rec.cylinders` contains slice-based cylinder descriptors for every
 * loaded widget, running the worker detector with progress feedback if needed.
 *
 * @returns {Promise<boolean>} True if at least one cylinder was detected
 */
async function ensureDetectedCylinders(rec) {
    const widgets = api.widgets.all();
    rec.cylinders = rec.cylinders || {};
    const allCached = widgets.length > 0 && widgets.every(w => isDescriptorCache(rec.cylinders[w.id]));

    if (allCached) {
        return widgets.some(w => rec.cylinders[w.id].length > 0);
    }

    const analyzeAlert = api.show.alert('analyzing cylinders...');
    let totalFound = 0;
    let anyShadowed = false;

    const results = await CAM.threadCylinders(
        rec,
        (progress, msg) => {
            if (Array.isArray(analyzeAlert)) {
                analyzeAlert[0] = msg || 'analyzing cylinders...';
            }
            api.show.progress?.(progress, msg);
        },
        decoded => {
            api.show.progress?.(0);
            if (!Array.isArray(decoded)) {
                console.log('worker returned a malformed thread cylinders response');
                return;
            }
            anyShadowed = decoded.some(entry => entry.shadowed);
            for (const widget of widgets) {
                const match = decoded.find(entry => entry.id == widget.id);
                if (!match) {
                    rec.cylinders[widget.id] = [];
                    continue;
                }
                const list = Array.isArray(match.cylinders) ? match.cylinders : [];
                rec.cylinders[widget.id] = list;
                totalFound += list.length;
            }
        },
        getSurfacePrepIndex()
    );

    api.hide.alert(analyzeAlert);
    if (anyShadowed) {
        api.show.alert('Some cylinders are shadowed by overhanging geometry and are not shown.', 4000);
    }
    if (!Array.isArray(results) || totalFound === 0) {
        return false;
    }
    return true;
}

/**
 * Enter interactive cylinder selection mode for the currently popped thread
 * operation. Uses the slice-based detector (shared in approach with Drill) and
 * displays clickable InstancedMesh overlays (red = selected, green = internal
 * hole, cyan = external boss).
 */
export async function selectThread() {
    if (threadOn) {
        return threadDone();
    }
    const rec = env.poppedRec;
    if (!rec) {
        return;
    }
    const found = await ensureDetectedCylinders(rec);
    if (!found) {
        api.show.alert('no threadable cylinders found', 3000);
        return;
    }

    activateOverlay(rec);
    const escAlert = api.show.alert('[esc] cancels cylinder selection', 1000);
    activeAlert = escAlert;
    setTimeout(() => {
        api.hide.alert(escAlert);
    }, 5000);
}

export function selectThreadHover() {
    // Reserved for future hover highlighting.
}

export function selectThreadHoverUp(intersection) {
    if (!intersection) {
        return;
    }
    const { instanceId, object } = intersection;
    const widget = object?.parent?.widget;
    if (!widget || object !== widget.threadMesh || instanceId === undefined) {
        return;
    }
    const rec = activeRec || env.poppedRec;
    const list = rec?.cylinders?.[widget.id];
    const cyl = list?.[instanceId];
    if (!cyl) {
        return;
    }
    cyl.selected = !cyl.selected;
    const isInternal = cyl.interior !== false;
    const color = cyl.selected
        ? COLOR_SELECTED
        : (isInternal ? COLOR_INTERNAL : COLOR_EXTERNAL);
    widget.threadMesh.setColorAt(instanceId, new THREE.Color(color));
    if (widget.threadMesh.instanceColor) {
        widget.threadMesh.instanceColor.needsUpdate = true;
    }
    api.conf.save();
    const kind = isInternal ? 'internal hole' : 'external boss';
    const verb = cyl.selected ? 'selected' : 'deselected';
    api.show.alert(`${verb} ${kind}: Ø${formatDiameter(cyl.diam)}`, 2500);
}

/**
 * Resolve matching cylinders across all widgets for the active thread operation
 * using the slice-based detector.
 *
 * Strategy:
 *   1. If one or more cylinders are already selected, match every cylinder with
 *      the same diameter (within 0.15 mm) and internal/external orientation.
 *   2. Otherwise, if a standard preset (metric/unc/unf) is active, derive match
 *      targets from the preset's tap-drill / minorInternal / major diameters.
 *   3. Otherwise, open the cylinder overlay and prompt the user to pick a sample.
 */
export async function selectMatchingThreads() {
    const rec = env.poppedRec || activeRec;
    if (!rec) {
        return;
    }
    // Switching ops during an open overlay must isolate the newly active op.
    if (activeRec && activeRec !== rec) {
        activeRec = rec;
    }
    const widgets = api.widgets.all();
    if (!widgets.length) {
        api.show.alert('no parts loaded', 2500);
        return;
    }

    const found = await ensureDetectedCylinders(rec);
    if (!found) {
        api.show.alert('no threadable cylinders found', 3000);
        return;
    }

    const targets = [];

    // Collect diameter/orientation templates from any already-selected cylinders.
    for (const widget of widgets) {
        const list = rec.cylinders?.[widget.id] || [];
        for (const cyl of list) {
            if (!cyl.selected) {
                continue;
            }
            const isInternal = cyl.interior !== false;
            const exists = targets.some(
                target => Math.abs(target.diam - cyl.diam) < 0.05 && target.interior === isInternal
            );
            if (!exists) {
                targets.push({ diam: cyl.diam, interior: isInternal });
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
                targets.push({ diam: preset.major, interior: null });
            } else {
                targets.push({ diam: preset.tapDrill, interior: true });
                if (Math.abs(preset.minorInternal - preset.tapDrill) > 0.05) {
                    targets.push({ diam: preset.minorInternal, interior: true });
                }
                targets.push({ diam: preset.major, interior: false });
            }
        }
    }

    if (!targets.length) {
        activateOverlay(rec);
        api.show.alert('select a sample cylinder first (or pick a thread preset)', 3500);
        return;
    }

    const tolerance = 0.15;
    let totalMatched = 0;
    for (const widget of widgets) {
        const list = rec.cylinders?.[widget.id] || [];
        for (const cyl of list) {
            const isInternal = cyl.interior !== false;
            const matches = targets.some(target =>
                Math.abs(cyl.diam - target.diam) <= tolerance &&
                (target.interior === null || target.interior === undefined || target.interior === isInternal)
            );
            if (matches) {
                cyl.selected = true;
                totalMatched++;
            }
        }
    }

    api.conf.save();
    activateOverlay(rec);
    api.show.alert(`matched ${totalMatched} cylinder${totalMatched === 1 ? '' : 's'}`, 2500);
}

/**
 * Clear cached thread cylinders and dispose only the thread overlay mesh on a
 * widget (called after mirror/rotate transforms invalidate cached coordinates).
 */
export function clearThreadRec(widget) {
    removeThreadMesh(widget);
    highlightedWidgets.delete(widget);
    if (env.poppedRec?.cylinders) {
        delete env.poppedRec.cylinders[widget.id];
    }
    if (activeRec?.cylinders) {
        delete activeRec.cylinders[widget.id];
    }
}

/**
 * Exit cylinder selection mode and remove temporary overlay meshes without
 * disturbing other overlays (tabs, traces, drill holes) stored in widget.adds.
 * Always cleans up widgets highlighted by match-only workflows as well.
 */
export function threadDone() {
    if (!threadOn && !highlightedWidgets.size) {
        return;
    }
    for (const widget of highlightedWidgets) {
        removeThreadMesh(widget);
    }
    highlightedWidgets.clear();
    api.widgets.for?.(widget => {
        if (widget.threadMesh) {
            removeThreadMesh(widget);
        }
    });
    api.widgets.setOpacity?.(1);
    api.hide.alert(activeAlert);
    activeAlert = undefined;
    activeRec = undefined;
    if (threadOn) {
        env.func?.unpop?.();
        if (typeof threadOn === 'object' && threadOn.classList) {
            threadOn.classList.remove('editing');
        }
        threadOn = false;
        api.feature.hover = false;
        api.feature.hoverAdds = false;
        env.hover = () => {};
        env.hoverUp = () => {};
    }
}
