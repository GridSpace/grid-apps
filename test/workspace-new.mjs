// Run with: node --experimental-vm-modules test/workspace-new.mjs
// Verify File -> New, workspace clearing, platform selection/deletion cleanup,
// and CAM popped-op reset behavior without modifying app runtime files.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

// Provide Object.clone for defaults.js when running outside full app bootstrap.
if (!Object.clone) {
    Object.clone = (value) => structuredClone(value);
}

/**
 * Load an ES module source file into a VM context with explicit import mocks.
 *
 * @param {string} relativePath - Path relative to this test file
 * @param {Record<string, Record<string, unknown>>} mocks - Export maps by import specifier
 * @param {vm.Context} [context] - Optional isolated VM context
 * @returns {Promise<Record<string, any>>} Evaluated module namespace
 */
async function loadModuleWithMocks(relativePath, mocks, context) {
    const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
    const module = new vm.SourceTextModule(source, context ? { context } : undefined);
    await module.link(specifier => {
        const exportedValues = mocks[specifier];
        assert.ok(exportedValues, `unexpected import "${specifier}" in ${relativePath}`);
        return new vm.SyntheticModule(Object.keys(exportedValues), function () {
            for (const [exportName, exportValue] of Object.entries(exportedValues)) {
                this.setExport(exportName, exportValue);
            }
        }, context ? { context } : undefined);
    });
    await module.evaluate();
    return module.namespace;
}

/**
 * Create a lightweight in-memory event bus matching api.event.
 */
function createEventBus() {
    const listenersByTopic = new Map();
    return {
        on(topics, handler) {
            const topicList = Array.isArray(topics) ? topics : [topics];
            for (const topic of topicList) {
                if (!listenersByTopic.has(topic)) {
                    listenersByTopic.set(topic, []);
                }
                listenersByTopic.get(topic).push(handler);
            }
            return this;
        },
        emit(topic, payload) {
            for (const handler of listenersByTopic.get(topic) || []) {
                handler(payload);
            }
        },
    };
}

/**
 * Build a minimal widget stub suitable for platform and workspace tests.
 */
function createWidgetStub(id, { visible = true, saveTimer = undefined } = {}) {
    const getBoundingBox = () => ({
        min: { x: 0, y: 0, z: 0 },
        max: { x: 10, y: 10, z: 10 },
        clone() {
            return {
                min: { ...this.min },
                max: { ...this.max },
            };
        },
    });
    const widget = {
        id,
        mesh: { id: `mesh-${id}`, widget: null, getBoundingBox },
        group: [],
        meta: { file: `${id}.stl` },
        anno: {},
        track: { pos: { x: 0, y: 0, z: 0 }, synth: false },
        _save_timer: saveTimer,
        isVisible() { return visible; },
        getBoundingBox,
        setColor() {},
        getColor() { return 0xffffff; },
        saveState() {},
        setTopZ() {},
    };
    widget.mesh.widget = widget;
    return widget;
}

/**
 * Build a minimal classList stub for testing element hide/show toggles.
 */
function createClassList(initialClasses = []) {
    const classSet = new Set(initialClasses);
    return {
        add(name) { classSet.add(name); },
        remove(name) { classSet.delete(name); },
        contains(name) { return classSet.has(name); },
    };
}

/**
 * Test platform.select_all() and platform.delete() cleanup behavior.
 */
async function testPlatformSelectAllAndDelete() {
    const eventBus = createEventBus();
    const widgetList = [];
    const selectedWidgets = new Set();
    const clearedTimers = [];
    const scheduledTimers = new Map();
    const removedMeshes = [];
    const calls = [];
    let nextTimerId = 1;
    let currentView = 'ARRANGE';

    const fakeTimerGlobals = {
        setTimeout(callback) {
            const timerId = nextTimerId++;
            scheduledTimers.set(timerId, callback);
            return timerId;
        },
        clearTimeout(timerId) {
            clearedTimers.push(timerId);
            scheduledTimers.delete(timerId);
        },
    };

    const currentSettings = {
        mode: 'FDM',
        device: { bedWidth: 200, bedDepth: 200, bedHeight: 5, maxHeight: 200, extruders: [{}] },
        process: {},
        controller: { autoLayout: false, showRulers: false, showOrigin: false },
        stock: {},
        bounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
    };

    const api = {
        event: eventBus,
        mode: { get_id: () => 1 },
        conf: { get: () => currentSettings },
        space: { is_dark: () => false, auto_save: () => calls.push('auto_save') },
        view: {
            is_arrange: () => currentView === 'ARRANGE',
            unit_scale: () => 1,
            update_slider_max: () => calls.push('update_slider_max'),
        },
        feature: { drop_layout: false },
        client: { clear: (widget) => calls.push(`client.clear:${widget?.id ?? 'all'}`) },
        visuals: { apply_visual_state: () => {} },
        widgets: {
            add: (widget) => widgetList.push(widget),
            remove: (widget) => {
                const index = widgetList.indexOf(widget);
                if (index >= 0) widgetList.splice(index, 1);
            },
            all: () => widgetList.slice(),
            each: (callback) => widgetList.slice().forEach(callback),
            annotate: (id) => widgetList.find(widget => widget.id === id)?.anno || {},
            count: () => widgetList.length,
        },
        selection: {
            contains: (widget) => selectedWidgets.has(widget),
            add: (widget) => selectedWidgets.add(widget),
            remove: (widget) => selectedWidgets.delete(widget),
            count: () => selectedWidgets.size,
            for_widgets: (callback) => selectedWidgets.forEach(callback),
            update_info: () => calls.push('selection.update_info'),
        },
    };

    class Box3Stub {
        constructor() {
            this.min = { x: Infinity, y: Infinity, z: Infinity };
            this.max = { x: -Infinity, y: -Infinity, z: -Infinity };
        }
        union(other) {
            this.min.x = Math.min(this.min.x, other.min.x);
            this.min.y = Math.min(this.min.y, other.min.y);
            this.min.z = Math.min(this.min.z, other.min.z);
            this.max.x = Math.max(this.max.x, other.max.x);
            this.max.y = Math.max(this.max.y, other.max.y);
            this.max.z = Math.max(this.max.z, other.max.z);
            return this;
        }
        isEmpty() { return this.min.x === Infinity; }
        set(minPoint, maxPoint) {
            this.min = { ...minPoint };
            this.max = { ...maxPoint };
        }
    }

    class Vector3Stub {
        constructor(x = 0, y = 0, z = 0) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    }

    const platformContext = vm.createContext({
        ...fakeTimerGlobals,
        console,
    });
    // Install Kiri's Array prototype helpers (e.g. contains) inside the isolated VM realm.
    await loadModuleWithMocks('../src/add/array.js', {}, platformContext);

    const { platform } = await loadModuleWithMocks('../src/kiri/app/platform.js', {
        '../../moto/webui.js': {
            $: () => ({ classList: createClassList(), innerHTML: '' }),
            h: { bind: () => {}, div: () => ({}), button: () => ({}), i: () => ({}) },
        },
        '../core/utils.js': { ajax: () => {}, js2o: (value) => value },
        './api.js': { api },
        './consts.js': { MODES: { FDM: 1, CAM: 3, SLA: 2, LASER: 4, DRAG: 5, WJET: 6, WEDM: 7 } },
        './color/schemes.js': {
            colorSchemeRegistry: {
                getScheme: () => ({ widget: { selected: 0x00ff00, deselected: 0xcccccc } }),
            },
        },
        '../../load/file.js': { load: {} },
        '../../load/url.js': { load_url: () => Promise.resolve([]) },
        '../../geo/bounds.js': { newBounds: () => ({ set() {}, overlaps() { return false; } }) },
        './pack.js': { Packer: class {} },
        '../../moto/space.js': {
            space: {
                platform: {
                    setRulers() {},
                    setOrigin() {},
                    setMaxZ() {},
                    update() {},
                },
                world: {
                    add() {},
                    remove: (mesh) => removedMeshes.push(mesh),
                },
                update() {},
            },
        },
        '../../ext/three.js': { THREE: { Vector3: Vector3Stub, Box3: Box3Stub } },
        './widget.js': {
            Widget: { Groups: { remove() {}, loadDone() {} } },
            newWidget: () => createWidgetStub('new'),
        },
    }, platformContext);

    // 1. select_all() must keep already-selected widgets selected and remain idempotent.
    const widgetA = createWidgetStub('a');
    const widgetB = createWidgetStub('b');
    widgetList.push(widgetA, widgetB);
    selectedWidgets.add(widgetA);

    platform.select_all();
    assert.deepEqual([...selectedWidgets].map(widget => widget.id), ['a', 'b'], 'mixed selection selects all');

    platform.select_all();
    assert.deepEqual([...selectedWidgets].map(widget => widget.id), ['a', 'b'], 'repeated select_all is idempotent');

    // 2. delete() cancels widget._save_timer, drops deleted widget from deferred queue,
    // cancels deferTimeout when the queue empties, and calls selection.update_info().
    const widgetC = createWidgetStub('c', { saveTimer: 901 });
    platform.add(widgetC, false, true, true);
    assert.equal(scheduledTimers.size, 1, 'deferred add scheduled a timer');
    const [deferTimerId] = [...scheduledTimers.keys()];

    calls.length = 0;
    clearedTimers.length = 0;
    platform.delete(widgetC);

    assert.equal(widgetC._save_timer, undefined, 'deleted widget save timer reference cleared');
    assert.ok(clearedTimers.includes(901), 'deleted widget _save_timer was cancelled');
    assert.ok(clearedTimers.includes(deferTimerId), 'empty deferred batch timeout was cancelled');
    assert.ok(removedMeshes.includes(widgetC.mesh), 'deleted widget mesh removed from world');
    assert.ok(calls.includes('selection.update_info'), 'delete_post refreshes selection info');
    assert.equal(scheduledTimers.size, 0, 'no dangling deferred timer remains');

    // Also verify deleting one widget out of two deferred widgets keeps the other queued.
    const widgetD = createWidgetStub('d', { saveTimer: 902 });
    const widgetE = createWidgetStub('e');
    platform.add(widgetD, false, true, true);
    platform.add(widgetE, false, true, true);
    const [secondDeferTimerId, secondDeferCallback] = [...scheduledTimers.entries()][0];
    platform.delete(widgetD);
    assert.ok(clearedTimers.includes(902), 'first deferred widget save timer cancelled');
    assert.ok(!clearedTimers.includes(secondDeferTimerId), 'batch timer stays active for remaining widget');
    const emittedAdded = [];
    eventBus.on('widget.add', (payload) => emittedAdded.push(payload));
    secondDeferCallback();
    assert.deepEqual(Array.from(emittedAdded[0], widget => widget.id), ['e'], 'only surviving widget is processed');

    currentView = 'PREVIEW';
    assert.equal(widgetList.includes(widgetE), true, 'surviving widget present before test exit');
}

/**
 * Test workspace.clear() order/completeness and workspace.save() auto-save cancellation.
 */
async function testWorkspaceClearAndSave() {
    const eventBus = createEventBus();
    const callOrder = [];
    const widgetList = [];
    const clearedTimers = [];
    let nextTimerId = 10;
    let activeAutoSaveTimer = null;

    const workspaceContext = vm.createContext({
        self: { location: { search: '', reload() {} } },
        console,
        setTimeout(callback) {
            const timerId = nextTimerId++;
            activeAutoSaveTimer = { timerId, callback };
            return timerId;
        },
        clearTimeout(timerId) {
            clearedTimers.push(timerId);
            if (activeAutoSaveTimer?.timerId === timerId) {
                activeAutoSaveTimer = null;
            }
        },
    });

    const api = {
        event: eventBus,
        client: { clear: () => callOrder.push('client.clear') },
        view: { set_arrange: () => callOrder.push('view.set_arrange') },
        conf: {
            get: () => ({ process: {} }),
            save: () => callOrder.push('conf.save'),
        },
        widgets: {
            all: () => widgetList.slice(),
            each: (callback) => widgetList.slice().forEach(callback),
            annotate: (id) => widgetList.find(widget => widget.id === id)?.anno || {},
        },
        show: { alert: () => {} },
        space: { save: () => callOrder.push('space.save') },
    };

    const platformMock = {
        delete(widgets) {
            callOrder.push(`platform.delete:${widgets.map(widget => widget.id).join(',')}`);
            for (const widget of widgets) {
                const index = widgetList.indexOf(widget);
                if (index >= 0) widgetList.splice(index, 1);
            }
        },
        top_z: () => 0,
        update_size() {},
        update_bounds() {},
        deselect() {},
        add() {},
    };

    eventBus.on('key.esc', () => callOrder.push('event:key.esc'));

    const { workspace } = await loadModuleWithMocks('../src/kiri/app/workspace.js', {
        '../../ext/three.js': { THREE: { Vector3: class {} } },
        './api.js': { api },
        '../../data/local.js': { local: { getItem: () => '[]', setItem: () => {} } },
        './files.js': { openFiles: () => ({ deleteFilter() {} }) },
        './platform.js': { platform: platformMock },
        './conf/manager.js': { settings: { ctrl: () => ({ autoSave: true, dark: false }) } },
        '../../moto/space.js': { space: { update() {}, platform: { setCenter() {} }, view: { setFocus() {}, reset() {}, load() {}, home() {} } } },
        '../core/utils.js': {
            utils: {
                o2js: (value) => JSON.stringify(value),
                js2o: (value, fallback) => value ? JSON.parse(value) : fallback,
                ls2o: (_key, fallback) => fallback,
                parseOpt: () => ({}),
            },
        },
        './widget.js': { Widget: { deleteFromState() {}, loadFromState() {} } },
        '../../data/index.js': { Index: class {} },
    }, workspaceContext);

    // Selected, unselected, and hidden widgets are all deleted on the first clear() call.
    const selectedWidget = createWidgetStub('sel', { visible: true });
    const unselectedWidget = createWidgetStub('unsel', { visible: true });
    const hiddenWidget = createWidgetStub('hidden', { visible: false });
    widgetList.push(selectedWidget, unselectedWidget, hiddenWidget);

    workspace.clear();
    assert.deepEqual(
        callOrder,
        ['event:key.esc', 'view.set_arrange', 'client.clear', 'platform.delete:sel,unsel,hidden'],
        'workspace.clear cancels tools, returns to arrange, clears worker, and deletes all widgets in order'
    );
    assert.equal(widgetList.length, 0, 'all widgets removed on the first clear call');

    // workspace.save(true) cancels any pending auto-save timer.
    workspace.auto_save();
    assert.ok(activeAutoSaveTimer, 'auto_save scheduled a pending timer');
    const pendingTimerId = activeAutoSaveTimer.timerId;
    workspace.save(true);
    assert.ok(clearedTimers.includes(pendingTimerId), 'workspace.save cancels pending autoSaveTimer');
    assert.equal(activeAutoSaveTimer, null, 'no auto-save timer remains after explicit save');
}

/**
 * Test settingsOps.new_workspace() confirmation, mode-specific resets,
 * preservation of non-workspace settings, call ordering, and UI panel hiding.
 */
async function testNewWorkspaceSettingsReset() {
    const eventBus = createEventBus();
    const callOrder = [];
    const panelElements = {
        'panel-rotate': { classList: createClassList() },
        'panel-scale': { classList: createClassList() },
    };

    let confirmResult = true;
    let activeMode = 'CAM';
    let currentSettings;

    const api = {
        event: eventBus,
        uc: {
            confirm: async () => confirmResult,
            refresh: () => callOrder.push('uc.refresh'),
        },
        conf: {
            get: () => currentSettings,
            update_fields: (proc) => callOrder.push(`conf.update_fields:${proc.processName}`),
        },
        platform: {
            clear: () => callOrder.push('platform.clear'),
        },
    };

    eventBus.on('key.esc', () => callOrder.push('event:key.esc'));

    const settingsController = {
        get: () => currentSettings,
        proc: () => currentSettings.process,
        mode: () => activeMode,
    };

    const { conf } = await loadModuleWithMocks('../src/kiri/app/conf/defaults.js', {});
    const { settingsOps } = await loadModuleWithMocks('../src/kiri/app/conf/settings.js', {
        '../../../moto/webui.js': { $: (id) => panelElements[id] },
        '../api.js': { api },
        './defaults.js': { conf },
        './manager.js': { settings: settingsController },
    });

    const flushConfirmPromise = () => new Promise(resolve => setImmediate(resolve));

    // Cancelled confirm leaves settings and panels untouched.
    activeMode = 'CAM';
    currentSettings = {
        mode: 'CAM',
        device: { deviceName: 'MyCNC' },
        tools: [{ id: 1, name: '1/4 endmill' }],
        controller: { units: 'in' },
        widget: { w1: { tab: [1] } },
        synth: { flag: true },
        process: {
            processName: 'custom-cam',
            ops: [{ type: 'rough' }],
            op2: [{ type: 'outline' }],
            camOriginOffX: 12,
            camOriginOffY: -8,
            camOriginOffZ: 3,
            camOriginTop: false,
            camOriginCenter: true,
            camZTop: 9,
            camZBottom: 2,
            camZOffset: 1.5,
            camZAnchor: 'top',
            camStockX: 120,
            camStockY: 80,
            camStockZ: 25,
            camStockOffset: false,
            camStockIndexed: true,
            camFastFeed: 4500,
            camRoughSpeed: 900,
        },
    };
    confirmResult = false;
    callOrder.length = 0;
    settingsOps.new_workspace();
    await flushConfirmPromise();

    assert.deepEqual(callOrder, [], 'cancelling confirm triggers no reset or clear calls');
    assert.equal(currentSettings.process.ops.length, 1, 'ops remain intact when cancelled');
    assert.equal(panelElements['panel-rotate'].classList.contains('hide'), false, 'panels stay open when cancelled');

    // Confirmed CAM reset clears ops/op2, offsets, Z limits/anchor, stock overrides, and transient maps.
    confirmResult = true;
    const originalOpsArray = currentSettings.process.ops;
    const originalOp2Array = currentSettings.process.op2;
    settingsOps.new_workspace();
    await flushConfirmPromise();

    assert.deepEqual(
        callOrder,
        ['event:key.esc', 'conf.update_fields:custom-cam', 'uc.refresh', 'platform.clear'],
        'new_workspace emits key.esc, syncs fields/visibility, then clears platform'
    );
    assert.strictEqual(currentSettings.process.ops, originalOpsArray, 'ops array cleared in place');
    assert.strictEqual(currentSettings.process.op2, originalOp2Array, 'op2 array cleared in place');
    assert.deepEqual(currentSettings.process.ops, []);
    assert.deepEqual(currentSettings.process.op2, []);
    assert.equal(currentSettings.process.camOriginOffX, 0);
    assert.equal(currentSettings.process.camOriginOffY, 0);
    assert.equal(currentSettings.process.camOriginOffZ, 0);
    assert.equal(currentSettings.process.camZTop, 0);
    assert.equal(currentSettings.process.camZBottom, 0);
    assert.equal(currentSettings.process.camZOffset, 0);
    assert.equal(currentSettings.process.camZAnchor, conf.defaults.cam.p.camZAnchor);
    assert.equal(currentSettings.process.camStockX, conf.defaults.cam.p.camStockX);
    assert.equal(currentSettings.process.camStockY, conf.defaults.cam.p.camStockY);
    assert.equal(currentSettings.process.camStockZ, conf.defaults.cam.p.camStockZ);
    assert.equal(currentSettings.process.camStockOffset, conf.defaults.cam.p.camStockOffset);
    assert.equal(currentSettings.process.camStockIndexed, conf.defaults.cam.p.camStockIndexed);
    assert.deepEqual(currentSettings.widget, {});
    assert.deepEqual(currentSettings.synth, {});
    // Preserved CAM settings.
    assert.equal(currentSettings.process.camOriginTop, false);
    assert.equal(currentSettings.process.camOriginCenter, true);
    assert.equal(currentSettings.process.camFastFeed, 4500);
    assert.equal(currentSettings.process.camRoughSpeed, 900);
    assert.deepEqual(currentSettings.device, { deviceName: 'MyCNC' });
    assert.deepEqual(currentSettings.tools, [{ id: 1, name: '1/4 endmill' }]);
    assert.deepEqual(currentSettings.controller, { units: 'in' });
    assert.equal(panelElements['panel-rotate'].classList.contains('hide'), true, 'rotate panel hidden');
    assert.equal(panelElements['panel-scale'].classList.contains('hide'), true, 'scale panel hidden');

    // FDM reset clears ranges only and does not introduce CAM keys.
    activeMode = 'FDM';
    currentSettings = {
        mode: 'FDM',
        widget: { f1: {} },
        synth: { a: 1 },
        process: {
            processName: 'fdm-custom',
            ranges: [{ lo: 1, hi: 5, fields: { sliceHeight: 0.1 } }],
            sliceHeight: 0.16,
            outputTemp: 215,
        },
    };
    settingsOps.new_workspace();
    await flushConfirmPromise();

    assert.deepEqual(currentSettings.process.ranges, []);
    assert.equal(currentSettings.process.sliceHeight, 0.16);
    assert.equal(currentSettings.process.outputTemp, 215);
    assert.equal('camOriginOffX' in currentSettings.process, false, 'FDM process has no CAM keys added');
    assert.deepEqual(currentSettings.widget, {});
    assert.deepEqual(currentSettings.synth, {});

    // WEDM reset zeroes ctOriginOffX/Y only and does not introduce CAM keys.
    activeMode = 'WEDM';
    currentSettings = {
        mode: 'WEDM',
        widget: { e1: {} },
        synth: { b: 2 },
        process: {
            processName: 'wedm-custom',
            ctOriginOffX: 5,
            ctOriginOffY: -3,
            ctOriginBounds: true,
            ctOutSpeed: 420,
        },
    };
    settingsOps.new_workspace();
    await flushConfirmPromise();

    assert.equal(currentSettings.process.ctOriginOffX, 0);
    assert.equal(currentSettings.process.ctOriginOffY, 0);
    assert.equal(currentSettings.process.ctOriginBounds, true);
    assert.equal(currentSettings.process.ctOutSpeed, 420);
    assert.equal('camOriginOffX' in currentSettings.process, false, 'WEDM process has no CAM keys added');
    assert.deepEqual(currentSettings.widget, {});
    assert.deepEqual(currentSettings.synth, {});
}

/**
 * Test CAM init-ui.js clears stale env.poppedRec / env.hoveredOp on view.set
 * and mode.set (to non-CAM), allowing settings.saved to re-render #oplist.
 */
async function testCamPoppedRecCleanup() {
    const eventBus = createEventBus();
    const opListElement = { innerHTML: '<div>stale rough op</div>' };
    const elementCache = {
        oplist: opListElement,
        'cam-index': { style: {} },
        'cam-lathe': { style: {} },
        'cam-loop': { style: {} },
        'cam-flip': { style: {} },
        'cam-reg': { style: {} },
        'layer-animate': {},
        'op-add': {},
        'op-add-list': {},
        camops: {},
    };
    const getOrCreateElement = (id) => {
        if (!elementCache[id]) {
            elementCache[id] = { classList: createClassList(), style: {} };
        }
        return elementCache[id];
    };

    const currentSettings = {
        mode: 'CAM',
        tools: [],
        process: {
            ops: [{ type: 'rough' }],
            camStockIndexed: false,
            camStockIndexGrid: true,
        },
    };

    const api = {
        event: eventBus,
        const: { VIEWS: { ARRANGE: 1, SLICE: 2, PREVIEW: 3, ANIMATE: 4 }, STACKS: {} },
        noop: () => {},
        ui: { func: { animate: { classList: createClassList() } } },
        uc: {
            setVisible() {},
            setClass() {},
        },
        widgets: {
            all: () => [],
            filter: () => {},
            setAxisIndex() {},
            setIndexed() {},
        },
        platform: {
            update_bounds() {},
        },
        conf: {
            get: () => currentSettings,
            save() {},
        },
        feature: { hover: false },
    };

    const camContext = vm.createContext({
        THREE: { BufferGeometryUtils: {} },
        document: { getElementsByClassName: () => [] },
        window: {},
        console,
        setTimeout,
        clearTimeout,
    });
    // Install Kiri's Array prototype helpers (e.g. appendAll) inside the isolated VM realm.
    await loadModuleWithMocks('../src/add/array.js', {}, camContext);

    const camUi = await loadModuleWithMocks('../src/kiri/mode/cam/app/init-ui.js', {
        '../../../../moto/webui.js': { $: getOrCreateElement },
        '../../../app/api.js': { api },
        './anim-2d.js': { animate() {}, animate_clear() {} },
        './anim-3d.js': { animate2() {}, animate_clear2() {} },
        './cl-ops.js': { createPopOps() {} },
        './cl-helical.js': { helicalOn: false, helicalDone() {} },
        './cl-hole.js': { holeSelOn: false, selectHolesDone() {}, clearHolesRec() {} },
        '../../../../load/file.js': { load: {} },
        '../../../app/layers.js': { Layers: class {} },
        './cl-origin.js': { originSelectDone() {} },
        './cl-tab.js': {
            recreateTabs() {},
            tabAdd() {},
            tabDone() {},
            tabClear() {},
            restoreTabs() {},
            rotateTabs() {},
            updateTabs() {},
            clearTabs() {},
            mirrorTabs() {},
        },
        './cl-stock.js': { showZTop() {}, showZBottom() {}, updateStock() {} },
        '../../../../moto/space.js': {
            space: {
                info: { mob: false },
                platform: { setColor() {}, setVisible() {}, showGrid2() {} },
                world: { remove() {}, newGroup: () => ({}) },
            },
        },
        '../../../app/stack.js': { Stack: class {} },
        './cl-surface.js': { surfaceOn: false, surfaceDone() {} },
        './cl-trace.js': { traceOn: false, traceDone() {}, unselectTraces() {} },
        '../../../app/widget.js': { Widget: { Groups: { remove() {} } }, newWidget: () => ({}) },
        './cl-zplane.js': { zPlaneStart() {}, zPlaneDone() {}, zPlaneSelecting: () => false },
    }, camContext);

    camUi.init();
    camUi.env.isCamMode = true;
    camUi.env.isIndexed = false;
    camUi.env.current = currentSettings;

    // Simulate user hovering an op, then clearing ops via File -> New (which triggers view.set + settings.saved).
    camUi.env.poppedRec = currentSettings.process.ops[0];
    camUi.env.hoveredOp = { id: 'hovered-op' };
    eventBus.emit('view.set', 1);

    assert.equal(camUi.env.poppedRec, undefined, 'view.set clears stale env.poppedRec');
    assert.equal(camUi.env.hoveredOp, undefined, 'view.set clears stale env.hoveredOp');

    currentSettings.process.ops.length = 0;
    opListElement.innerHTML = '<div>stale before settings.saved</div>';
    eventBus.emit('settings.saved', currentSettings);
    assert.equal(opListElement.innerHTML, '', 'settings.saved re-renders empty #oplist after view.set cleared poppedRec');

    // Switching away from CAM mode also clears stale poppedRec and hoveredOp.
    camUi.env.poppedRec = { type: 'outline' };
    camUi.env.hoveredOp = { id: 'hovered-op-2' };
    eventBus.emit('mode.set', 'FDM');
    assert.equal(camUi.env.poppedRec, undefined, 'mode.set to non-CAM clears env.poppedRec');
    assert.equal(camUi.env.hoveredOp, undefined, 'mode.set to non-CAM clears env.hoveredOp');
}

await testPlatformSelectAllAndDelete();
await testWorkspaceClearAndSave();
await testNewWorkspaceSettingsReset();
await testCamPoppedRecCleanup();
console.log('workspace new: ok');
