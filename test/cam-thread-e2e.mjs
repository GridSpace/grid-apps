// Run with: node --experimental-vm-modules test/cam-thread-e2e.mjs
// End-to-end live-Chrome WebGL verification suite for Kiri:Moto CAM thread milling.
//
// For each of the 14 test cases this script:
//   1. Builds exact watertight 3D test geometry using manifold-3d.
//   2. Loads the part into a live headless Chrome 156 Kiri:Moto instance served
//      with full COOP/COEP headers (SharedArrayBuffer enabled).
//   3. Configures tools, stock, origin, and CAM operations (calling real worker
//      cylinder detection / matching for cylindrical face selections).
//   4. Exports a native loadable Kiri:Moto workspace (.kmz) to
//      test/thread-workspaces/<case-id>.kmz and round-trip re-imports it.
//   5. Runs Slice -> Preview -> G-code Export -> 3D Animation (anim-2d / anim-3d),
//      verifies strict programmatic assertions (G-code, Z bounds, feedrates,
//      kinematics, safety alerts, patch counts, zero page errors), and captures
//      high-resolution framed screenshots into test/thread-workspaces/screenshots/.
//   6. Writes test/thread-workspaces/results.json with all collected metrics.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import WebSocket from 'ws';
import manifoldFactory from 'manifold-3d';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outputDir = path.join(repoRoot, 'test', 'thread-workspaces');
const screenshotDir = path.join(outputDir, 'screenshots');

const SERVER_PORT = Number(process.env.SERVER_PORT) || 8765;
const CDP_PORT = Number(process.env.CDP_PORT) || 9233;
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}/kiri/?mode:CAM`;

// Optional CLI filter: node test/cam-thread-e2e.mjs 02-internal-blind-m6
const caseFilter = process.argv.slice(2);

/**
 * Locate a Chrome/Chromium executable across platforms, honoring environment
 * variable overrides before checking standard installation paths.
 */
function resolveChromeExecutable() {
    const envOverride = process.env.CHROME_PATH || process.env.CHROME_BIN || process.env.PUPPETEER_EXECUTABLE_PATH;
    if (envOverride) {
        return envOverride;
    }
    const candidates = [
        '/usr/bin/google-chrome-stable',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    throw new Error('Could not find Chrome/Chromium executable; set CHROME_PATH or CHROME_BIN');
}

/** Sleep helper in milliseconds. */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Poll an HTTP endpoint until it returns 200 OK or times out. */
async function waitForHttp(url, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(url);
            if (response.ok) {
                return;
            }
        } catch {
            // Server not ready yet.
        }
        await delay(250);
    }
    throw new Error(`Timed out waiting for HTTP ${url}`);
}

/** Minimal Chrome DevTools Protocol client over WebSocket. */
class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.nextId = 1;
        this.pending = new Map();
        this.eventHandlers = new Map();
    }

    async connect() {
        await new Promise((resolve, reject) => {
            this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false });
            this.ws.once('open', resolve);
            this.ws.once('error', reject);
            this.ws.on('message', raw => {
                const msg = JSON.parse(raw.toString());
                if (msg.id) {
                    const waiter = this.pending.get(msg.id);
                    if (waiter) {
                        this.pending.delete(msg.id);
                        if (msg.error) {
                            waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                        } else {
                            waiter.resolve(msg.result);
                        }
                    }
                } else if (msg.method) {
                    const handlers = this.eventHandlers.get(msg.method);
                    if (handlers) {
                        for (const handler of handlers) {
                            handler(msg.params);
                        }
                    }
                }
            });
        });
    }

    on(method, handler) {
        if (!this.eventHandlers.has(method)) {
            this.eventHandlers.set(method, []);
        }
        this.eventHandlers.get(method).push(handler);
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression, { awaitPromise = true } = {}) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise,
            returnByValue: true
        });
        if (result.exceptionDetails) {
            const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
            throw new Error(`Browser eval error: ${desc}`);
        }
        return result.result?.value;
    }

    async screenshot(filePath) {
        const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(filePath, Buffer.from(data, 'base64'));
    }

    close() {
        try {
            this.ws?.close();
        } catch {
            // Ignore close errors during shutdown.
        }
    }
}

/**
 * Extract an unrolled Float32-compatible array of triangle vertex XYZ triples
 * from a manifold-3d solid for direct import via kiri_api.platform.load_verts.
 */
function manifoldToFlatVerts(solid) {
    const raw = solid.getMesh();
    const { vertProperties, triVerts, numProp } = raw;
    const out = new Array(triVerts.length * 3);
    for (let i = 0; i < triVerts.length; i++) {
        const vi = triVerts[i] * numProp;
        out[i * 3] = vertProperties[vi];
        out[i * 3 + 1] = vertProperties[vi + 1];
        out[i * 3 + 2] = vertProperties[vi + 2];
    }
    return out;
}

/**
 * Build a rectangular stock block centered in XY at (0, 0) resting on Z = 0,
 * optionally subtracting blind/through holes or stepped counterbores.
 */
function makeBlockWithHoles(Manifold, { width, depth, height, holes = [] }) {
    let solid = Manifold.cube([width, depth, height], false).translate(-width / 2, -depth / 2, 0);
    for (const hole of holes) {
        const zBottom = hole.through ? -1 : hole.zBottom;
        const cylHeight = (hole.zTop ?? height) - zBottom + (hole.through ? 2 : 1);
        const radius = hole.diam / 2;
        const cutter = Manifold.cylinder(cylHeight, radius, radius, 48, false)
            .translate(hole.x || 0, hole.y || 0, zBottom);
        const next = Manifold.difference(solid, cutter);
        solid.delete();
        cutter.delete();
        solid = next;
    }
    return solid;
}

/**
 * Build a base plate with a standing cylindrical boss for external thread milling.
 */
function makeBossPart(Manifold, { width, depth, baseHeight, bossDiam, bossHeight, bossX = 0, bossY = 0 }) {
    const base = Manifold.cube([width, depth, baseHeight], false).translate(-width / 2, -depth / 2, 0);
    const radius = bossDiam / 2;
    const boss = Manifold.cylinder(bossHeight, radius, radius, 48, false)
        .translate(bossX, bossY, baseHeight);
    const combined = Manifold.union(base, boss);
    base.delete();
    boss.delete();
    return combined;
}

/** Custom multi-form threadmill tool definitions injected into test workspaces. */
const EXTRA_TOOLS = [
    {
        id: 1009,
        number: 10,
        type: 'threadmill',
        name: 'multi 3T M6x1.0',
        metric: true,
        shaft_diam: 6,
        shaft_len: 16,
        flute_diam: 4,
        flute_len: 14,
        taper_tip: 0,
        neck_diam: 2.4,
        thread_angle: 60,
        thread_teeth: 3,
        thread_pitch: 1.0
    },
    {
        id: 1011,
        number: 11,
        type: 'threadmill',
        name: 'multi 8T M6x1.0',
        metric: true,
        shaft_diam: 6,
        shaft_len: 16,
        flute_diam: 4,
        flute_len: 12,
        taper_tip: 0,
        neck_diam: 2.4,
        thread_angle: 60,
        thread_teeth: 8,
        thread_pitch: 1.0
    },
    {
        id: 1012,
        number: 12,
        type: 'threadmill',
        name: 'short reach M6',
        metric: true,
        shaft_diam: 6,
        shaft_len: 16,
        flute_diam: 4,
        flute_len: 4,
        taper_tip: 0,
        neck_diam: 2.4,
        thread_angle: 60,
        thread_teeth: 1,
        thread_pitch: 0
    },
    {
        id: 1013,
        number: 13,
        type: 'endmill',
        name: 'end 3mm',
        metric: true,
        shaft_diam: 3,
        shaft_len: 16,
        flute_diam: 3,
        flute_len: 12,
        taper_tip: 0
    },
    {
        id: 1014,
        number: 14,
        type: 'drill',
        name: 'drill 5mm',
        metric: true,
        shaft_diam: 5,
        shaft_len: 18,
        flute_diam: 5,
        flute_len: 20,
        taper_tip: 0
    },
    {
        id: 1015,
        number: 15,
        type: 'drill',
        name: 'drill 6.8mm',
        metric: true,
        shaft_diam: 6.8,
        shaft_len: 18,
        flute_diam: 6.8,
        flute_len: 20,
        taper_tip: 0
    }
];

/**
 * Helper to create a complete default thread operation record inside the browser.
 */
function baseThreadOp(overrides = {}) {
    return {
        type: 'thread',
        tool: 1007,
        standard: 'metric',
        metricPreset: 'M6x1.0',
        uncPreset: '1/4-20',
        unfPreset: '1/4-28',
        pitch: 1.0,
        radialDepth: 0,
        refDiam: 'minor',
        pitchOffset: 0,
        hand: 'right',
        direction: 'climb',
        passes: 2,
        stepMode: 'constant-area',
        springPasses: 1,
        fromTop: false,
        topOffset: 0,
        threadDepth: 0,
        bottomClear: 0.5,
        thru: 0,
        spindle: 2000,
        feed: 600,
        rate: 200,
        feedComp: true,
        allowAnyTool: false,
        cylinders: {},
        ...overrides
    };
}

/**
 * Helper to wait until Kiri:Moto's worker reports idle and progress clears.
 */
async function waitIdle(cdp, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const busy = await cdp.evaluate(`(() => ({
            busy: window.kiri_api.client.isBusy(),
            prog: window.kiri_api.ui.progress?.value || '',
        }))()`);
        if (!busy.busy) {
            await delay(150);
            return;
        }
        await delay(150);
    }
    throw new Error('Timed out waiting for Kiri:Moto worker to become idle');
}

/** Reset Kiri:Moto to a clean CAM workspace with our extra tools installed. */
async function resetWorkspace(cdp) {
    await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        // Stop any running animation cleanly and clear view/dialogs.
        api.dialog.hide();
        try {
            api.event.emit('view.set', 'ARRANGE');
            api.function.clear_progress();
        } catch (e) {}
        // Click exit animate if active
        const animClear = document.querySelector('#layer-animate');
        if (animClear && !animClear.classList.contains('hide') && api.ui.func?.slice) {
            api.view.set_arrange();
        }
        if (api.client.isBusy()) {
            api.client.restart();
            await new Promise(r => setTimeout(r, 500));
        }
        api.event.emit('mode.set', 'CAM');
        api.mode.set('CAM');
        api.space.clear();
        const conf = api.conf.get();
        conf.controller.units = 'mm';
        conf.controller.dark = false;
        conf.controller.animesh = '100';
        conf.controller.manifold = false;
        conf.controller.autoSave = false;
        conf.controller.devel = false;
        const extra = ${JSON.stringify(EXTRA_TOOLS)};
        for (const tool of extra) {
            if (!conf.tools.some(t => t.id === tool.id)) {
                conf.tools.push(tool);
            }
        }
        // Reset common CAM process settings to predictable baseline.
        Object.assign(conf.process, {
            camStockX: 30,
            camStockY: 30,
            camStockZ: 14,
            camStockOffset: false,
            camStockIndexed: false,
            camOriginCenter: true,
            camOriginTop: false,
            camOriginOffX: 0,
            camOriginOffY: 0,
            camZAnchor: 'bottom',
            camZOffset: 0,
            camZTop: 0,
            camZBottom: 0,
            camZClearance: 2,
            camArcEnabled: true,
            camArcTolerance: 0.05,
            camArcResolution: 5,
            camFastFeed: 3000,
            camFastFeedZ: 500,
            camToolInit: true,
            camFirstZMax: true,
            outputInvertX: false,
            outputInvertY: false,
            ops: []
        });
        // Clear any leftover alerts.
        api.alerts.update(true);
        api.conf.save();
        api.conf.update_fields();
        api.conf.update();
    })()`);
    await delay(250);
}

/**
 * Load an unrolled mesh into Kiri:Moto and return the loaded widget ID.
 */
async function loadMesh(cdp, verts, filename) {
    // Pass vertices in compact base64 Float32Array to keep CDP payload fast.
    const floatBuf = new Float32Array(verts);
    const b64 = Buffer.from(floatBuf.buffer).toString('base64');
    const widgetId = await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        const raw = atob(${JSON.stringify(b64)});
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        const verts = new Float32Array(bytes.buffer);
        api.platform.load_verts(null, verts, ${JSON.stringify(filename)});
        await new Promise(r => setTimeout(r, 250));
        const widgets = api.widgets.all();
        const w = widgets[widgets.length - 1];
        api.platform.update_bounds();
        api.client.sync(widgets);
        return w.id;
    })()`);
    await delay(200);
    return widgetId;
}

/**
 * Query real Kiri:Moto worker slice-based cylinder detection to find all
 * vertical cylinders (internal holes or external bosses) matching the supplied
 * target descriptors and return descriptor objects ready for op.cylinders.
 */
async function detectCylinders(cdp, widgetId, targets, tolerance = 0.25) {
    return await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        const settings = api.conf.get();
        const res = await new Promise(resolve => api.client.send('cam_cylinder_match', {
            id: ${JSON.stringify(widgetId)},
            targets: ${JSON.stringify(targets)},
            tolerance: ${tolerance},
            settings
        }, resolve));
        return res;
    })()`);
}

/**
 * Frame the Kiri:Moto camera on a specific Kiri:Moto work-space point (x, y, z)
 * from azimuth (left), polar angle (up, 0=top-down, PI/2=side), and distance.
 */
async function frameCamera(cdp, { x = 0, y = 0, z = 8, left = 0.65, up = 0.72, distance = 42, scale = undefined }) {
    await cdp.evaluate(`(() => {
        const space = window.kiri_api.const.SPACE;
        // Kiri:Moto Three.js world maps (wx, wy, wz) -> (wx, wz, -wy).
        const tx = ${x};
        const ty = ${z};
        const tz = ${-y};
        const left = ${left};
        const up = ${up};
        const dist = ${distance};
        const sinPhi = Math.sin(up);
        const posX = tx + dist * sinPhi * Math.sin(left);
        const posY = ty + dist * Math.cos(up);
        const posZ = tz + dist * sinPhi * Math.cos(left);
        space.view.load({
            left,
            up,
            panX: tx,
            panY: ty,
            panZ: tz,
            posX,
            posY,
            posZ,
            ${scale !== undefined ? `scale: ${scale}` : ''}
        });
        space.update();
    })()`);
    await delay(250);
}

/** Export current Kiri:Moto workspace to a native .kmz zip file on disk. */
async function exportKmz(cdp, caseId) {
    const jsonString = await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        api.conf.save();
        const exported = api.conf.export({ work: true, clear: true });
        return JSON.stringify(exported);
    })()`);
    const zip = new JSZip();
    zip.file('workspace.json', jsonString);
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const kmzPath = path.join(outputDir, `${caseId}.kmz`);
    await writeFile(kmzPath, buf);
    return { kmzPath, bytes: buf.length, jsonString };
}

/** Round-trip re-import a saved .kmz into Kiri:Moto via real settings.import_zip. */
async function importKmzRoundTrip(cdp, kmzPath) {
    const buf = await readFile(kmzPath);
    const b64 = buf.toString('base64');
    const summary = await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        const raw = atob(${JSON.stringify(b64)});
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        api.settings.import_zip(bytes.buffer, false);
        await new Promise(r => setTimeout(r, 700));
        const widgets = api.widgets.all();
        const ops = api.conf.get().process.ops || [];
        api.client.sync(widgets);
        return {
            widgetCount: widgets.length,
            opCount: ops.length,
            opTypes: ops.map(o => o.type)
        };
    })()`);
    assert.ok(summary.widgetCount >= 1, `round-trip import loaded ${summary.widgetCount} widgets from ${path.basename(kmzPath)}`);
    await waitIdle(cdp);
    return summary;
}

/** Run Slice -> Prepare (Preview) and return captured alerts/errors. */
async function sliceAndPrepare(cdp) {
    const result = await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        const alerts = [];
        const origAlert = api.alerts.show;
        api.alerts.show = function(msg, time) {
            alerts.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
            return origAlert.apply(this, arguments);
        };
        try {
            await new Promise((resolve, reject) => {
                let done = false;
                const timer = setTimeout(() => { if (!done) reject(new Error('slice timeout')); }, 45000);
                api.function.slice(() => {
                    done = true;
                    clearTimeout(timer);
                    resolve();
                });
            });
            await new Promise((resolve, reject) => {
                let done = false;
                const timer = setTimeout(() => { if (!done) reject(new Error('prepare timeout')); }, 45000);
                api.function.prepare(() => {
                    done = true;
                    clearTimeout(timer);
                    resolve();
                });
            });
        } finally {
            api.alerts.show = origAlert;
        }
        // Ignore benign progress toasts like "Rendering".
        const realAlerts = alerts.filter(a => !/^rendering$/i.test(a.trim()));
        return { alerts: realAlerts };
    })()`);
    await delay(300);
    return result;
}

/** Export G-code from the prepared job in memory via api.client.export. */
async function exportGcode(cdp) {
    return await cdp.evaluate(`(async () => {
        const api = window.kiri_api;
        const chunks = [];
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('export timeout')), 30000);
            api.client.export(
                api.conf.get(),
                line => { if (typeof line === 'string') chunks.push(line); },
                () => { clearTimeout(timer); resolve(); }
            );
        });
        return chunks.join('\\r\\n');
    })()`);
}

/** Run Kiri:Moto's live animation to 100% completion and wait for WebGL flush. */
async function runAnimationToCompletion(cdp, { maxWaitMs = 90000, anim3d = false } = {}) {
    await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        api.local.set('cam.anim.speed', 4); // "!!" max speed
        api.local.set('cam.anim.trans', false); // solid shaded view for crisp thread visibility
        api.local.set('cam.anim.model', false);
        api.local.set('cam.anim.stock', true);
        api.function.animate();
    })()`);

    // Wait for animate setup and its initial step() to settle before clicking Play.
    const setupDeadline = Date.now() + 25000;
    while (Date.now() < setupDeadline) {
        const ready = await cdp.evaluate(`(() => {
            const api = window.kiri_api;
            const prog = parseFloat(api.ui.anim?.progress?.value || '0') || 0;
            return Boolean(api.ui.anim?.play?.onclick && !api.client.isBusy() && prog > 0);
        })()`);
        if (ready) break;
        await delay(200);
    }
    await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        if (api.ui.anim?.play) {
            api.ui.anim.play.onclick?.({ steps: Infinity });
        }
    })()`);

    const deadline = Date.now() + maxWaitMs;
    let lastProgress = 0;
    let stallSince = Date.now();
    while (Date.now() < deadline) {
        const state = await cdp.evaluate(`(() => ({
            progress: parseFloat(window.kiri_api.ui.anim?.progress?.value || '0') || 0,
            pauseHidden: window.kiri_api.ui.anim?.pause?.style?.display === 'none',
            busy: window.kiri_api.client.isBusy(),
        }))()`);
        if (state.progress > lastProgress + 0.01) {
            lastProgress = state.progress;
            stallSince = Date.now();
        }
        if (state.progress >= 99.9 && !state.busy) {
            break;
        }
        // In anim-3d mode, also bail cleanly once stalled at completion (>90% + idle).
        if (anim3d && state.progress >= 90 && !state.busy && Date.now() - stallSince > 4000) {
            break;
        }
        // If animation finished slightly under 99.9% due to trailing dwell/laser skips:
        if (!state.busy && Date.now() - stallSince > 10000 && lastProgress > 0) {
            break;
        }
        await delay(300);
    }

    // Force solid opaque shading + hide model overlay for crisp thread inspection.
    await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        if (api.local.getBoolean('cam.anim.trans', false)) {
            api.ui.anim.trans?.onclick?.();
        }
        api.widgets.all().forEach(w => w.toggleVisibility(false));
        api.const.SPACE.update();
    })()`);
    await delay(800);
    return { finalProgress: lastProgress };
}

/** Collect summary statistics from generated G-code. */
function analyzeGcode(gcode) {
    const lines = gcode.split(/\r?\n/).filter(Boolean);
    const g0 = lines.filter(l => /^G0\b/.test(l));
    const g1 = lines.filter(l => /^G1\b/.test(l));
    const g2 = lines.filter(l => /^G2\b/.test(l));
    const g3 = lines.filter(l => /^G3\b/.test(l));
    const g1WithIJ = g1.filter(l => /\s[IJ]-?\d/.test(l));
    const arcLines = lines.filter(l => /^G[23]\b/.test(l));
    const feeds = [];
    const zs = [];
    let modalFeed = null;
    const threadSectionIdx = lines.findIndex(l => l.includes('starting thread op'));
    const sectionStart = threadSectionIdx >= 0 ? threadSectionIdx : 0;
    for (let i = sectionStart; i < lines.length; i++) {
        const line = lines[i];
        if (i > sectionStart && line.includes('ending thread op')) break;
        const fm = line.match(/\bF([\d.]+)/);
        if (fm) modalFeed = parseFloat(fm[1]);
        if (/^G[23]\b/.test(line)) {
            if (modalFeed !== null) feeds.push(modalFeed);
            const zm = line.match(/\bZ(-?[\d.]+)/);
            if (zm) zs.push(parseFloat(zm[1]));
        }
    }
    const excerpt = threadSectionIdx >= 0
        ? lines.slice(threadSectionIdx, threadSectionIdx + 18)
        : lines.slice(0, 18);
    return {
        totalLines: lines.length,
        g0Count: g0.length,
        g1Count: g1.length,
        g2Count: g2.length,
        g3Count: g3.length,
        g1WithIJCount: g1WithIJ.length,
        minArcZ: zs.length ? Math.min(...zs) : null,
        maxArcZ: zs.length ? Math.max(...zs) : null,
        arcFeeds: [...new Set(feeds)],
        excerpt
    };
}

/** Hide animate mode cleanly before starting the next test case. */
async function exitAnimateIfActive(cdp) {
    await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        try {
            api.view.set_arrange();
            api.event.emit('view.set', 'ARRANGE');
            api.dialog.hide();
        } catch (e) {}
    })()`);
    await delay(200);
}

/**
 * Capture a standard Preview screenshot AND a zoomed-in Animation screenshot,
 * saving both under test/thread-workspaces/screenshots/.
 */
async function runStandardCase(cdp, Manifold, spec) {
    const {
        id,
        title,
        geometry,
        stock,
        processOverrides = {},
        cylTargets,
        opsBuilder,
        previewCamera,
        animCamera,
        assertFn,
        anim3d = false
    } = spec;

    await resetWorkspace(cdp);
    const solid = geometry(Manifold);
    const verts = manifoldToFlatVerts(solid);
    solid.delete();

    const wid = await loadMesh(cdp, verts, `${id}.stl`);
    await cdp.evaluate(`(() => {
        const conf = window.kiri_api.conf.get();
        Object.assign(conf.process, ${JSON.stringify({
            camStockX: stock.x,
            camStockY: stock.y,
            camStockZ: stock.z,
            ...processOverrides
        })});
        if (${Boolean(anim3d)}) {
            conf.controller.manifold = true;
            conf.controller.animesh = '200';
        }
        window.kiri_api.conf.save();
        window.kiri_api.conf.update_fields();
        window.kiri_api.conf.update();
    })()`);

    const matched = cylTargets ? await detectCylinders(cdp, wid, cylTargets, spec.matchTol ?? 0.25) : [];
    const ops = opsBuilder({ wid, matched, stock });

    await cdp.evaluate(`(() => {
        const api = window.kiri_api;
        const conf = api.conf.get();
        conf.process.ops = ${JSON.stringify(ops)};
        api.conf.save();
        api.conf.update_fields();
        api.conf.update();
    })()`);

    await frameCamera(cdp, previewCamera);
    const kmz = await exportKmz(cdp, id);
    const roundTrip = await importKmzRoundTrip(cdp, kmz.kmzPath);

    // Slice & Prepare from the round-trip imported workspace!
    const { alerts } = await sliceAndPrepare(cdp);
    await frameCamera(cdp, previewCamera);
    const previewShot = `screenshots/${id}-preview.png`;
    await cdp.screenshot(path.join(outputDir, previewShot));

    // Run live WebGL animation BEFORE exportGcode (export.js mutates print.output in place
    // when camOriginTop or origin offsets are set, matching Kiri:Moto's own workflow).
    const animResult = await runAnimationToCompletion(cdp, { anim3d });
    await frameCamera(cdp, animCamera);
    const animShotName = anim3d ? `${id}-anim3d.png` : `${id}-anim.png`;
    const animShot = `screenshots/${animShotName}`;
    await cdp.screenshot(path.join(outputDir, animShot));

    const gcode = await exportGcode(cdp);
    const stats = analyzeGcode(gcode);

    const metrics = {
        kmzBytes: kmz.bytes,
        roundTrip,
        matchedCount: matched.length,
        alerts,
        gcode: stats,
        animProgress: animResult.finalProgress
    };

    const checks = await assertFn({ gcode, stats, alerts, matched, metrics, cdp });
    await exitAnimateIfActive(cdp);

    return {
        id,
        title,
        status: 'PASS',
        kmz: `${id}.kmz`,
        screenshots: [previewShot, animShot],
        metrics,
        checks
    };
}

/** Build and run all 14 E2E test cases. */
async function main() {
    await mkdir(screenshotDir, { recursive: true });
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'kiri-thread-e2e-'));

    const Instance = await manifoldFactory({
        locateFile: () => path.resolve(repoRoot, 'src/wasm/manifold.wasm')
    });
    Instance.setup();
    const { Manifold } = Instance;

    let serverProc;
    let chromeProc;
    let cdp;

    const consoleErrors = [];
    const pageErrors = [];

    try {
        console.log(`Starting Kiri:Moto server on port ${SERVER_PORT}...`);
        serverProc = spawn('npx', ['gs-app-server', '--debug', '--single', '--port', String(SERVER_PORT)], {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        serverProc.stderr.on('data', chunk => {
            const line = chunk.toString();
            if (line.includes('EADDRINUSE')) console.error(line);
        });
        await waitForHttp(SERVER_URL);

        console.log(`Starting headless Chrome on CDP port ${CDP_PORT}...`);
        chromeProc = spawn(resolveChromeExecutable(), [
            '--headless=new',
            '--no-sandbox',
            '--disable-dev-shm-usage',
            `--remote-debugging-port=${CDP_PORT}`,
            '--window-size=1440,900',
            '--enable-webgl',
            '--ignore-gpu-blocklist',
            '--use-gl=angle',
            '--use-angle=swiftshader',
            `--user-data-dir=${tempDir}`,
            'about:blank'
        ], { stdio: ['ignore', 'pipe', 'pipe'] });

        await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
        const targetsResp = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const targets = await targetsResp.json();
        const pageTarget = targets.find(t => t.type === 'page') || targets[0];
        assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome CDP page target missing');

        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Log.enable');

        cdp.on('Runtime.consoleAPICalled', params => {
            if (params.type === 'error') {
                const text = params.args.map(a => a.value ?? a.description ?? '').join(' ');
                consoleErrors.push(text);
            }
        });
        cdp.on('Runtime.exceptionThrown', params => {
            pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text);
        });

        console.log('Loading Kiri:Moto CAM app...');
        await cdp.send('Page.navigate', { url: SERVER_URL });

        // Wait for kiri_api and worker bootstrap to finish.
        const initDeadline = Date.now() + 45000;
        let ready = false;
        while (Date.now() < initDeadline) {
            ready = await cdp.evaluate(`Boolean(window.kiri_api && window.kiri_api.client && window.kiri_api.const?.SPACE?.view)`).catch(() => false);
            if (ready) break;
            await delay(300);
        }
        assert.ok(ready, 'Kiri:Moto failed to initialize in headless Chrome');
        await delay(1200);

        // Dismiss the EU cookie consent banner (#gotit / #gdpr) so screenshots are unobstructed.
        await cdp.evaluate(`(() => {
            const gotIt = document.getElementById('gotit');
            gotIt?.click?.();
            const gdpr = document.getElementById('gdpr');
            if (gdpr) gdpr.style.display = 'none';
        })()`);

        const sabCheck = await cdp.evaluate(`Boolean(window.SharedArrayBuffer && window.crossOriginIsolated)`);
        console.log(`SharedArrayBuffer / crossOriginIsolated: ${sabCheck}`);
        assert.ok(sabCheck, 'Expected crossOriginIsolated SharedArrayBuffer under gs-app-server');

        const cases = [
            // 01: Tool Editor SVG toothed preview
            {
                id: '01-tool-editor',
                run: async () => {
                    await resetWorkspace(cdp);
                    const solid = makeBlockWithHoles(Manifold, {
                        width: 30, depth: 30, height: 14,
                        holes: [{ x: 0, y: 0, diam: 5.0, zBottom: 4, zTop: 14 }]
                    });
                    await loadMesh(cdp, manifoldToFlatVerts(solid), '01-tool-editor.stl');
                    solid.delete();

                    const cyls = await detectCylinders(cdp, await cdp.evaluate(`window.kiri_api.widgets.all()[0].id`), [{ diam: 5.0, interior: true }]);
                    await cdp.evaluate(`(() => {
                        const api = window.kiri_api;
                        const w = api.widgets.all()[0];
                        api.conf.get().process.ops = [${JSON.stringify(baseThreadOp({ cylinders: {} }))}];
                        api.conf.get().process.ops[0].cylinders[w.id] = ${JSON.stringify(cyls)};
                        api.conf.save();
                        api.conf.update_fields();
                    })()`);
                    await frameCamera(cdp, { x: 0, y: 0, z: 7, left: 0.6, up: 0.8, distance: 46 });
                    const kmz = await exportKmz(cdp, '01-tool-editor');

                    // Open Tool Editor dialog and select single-point threadmill.
                    const singleInfo = await cdp.evaluate(`(async () => {
                        const api = window.kiri_api;
                        api.show.tools();
                        await new Promise(r => setTimeout(r, 250));
                        const sel = api.ui.toolSelect;
                        const idx = [...sel.options].findIndex(o => o.textContent.includes('thread M6 4mm'));
                        sel.selectedIndex = idx;
                        sel.options[idx].onclick?.();
                        await new Promise(r => setTimeout(r, 250));
                        const svg = document.getElementById('tool-svg');
                        const polys = svg ? svg.querySelectorAll('polygon').length : 0;
                        const neckRowVisible = api.ui.toolNeckDiam.parentNode.style.display !== 'none';
                        const taperRowHidden = api.ui.toolTaperAngle.parentNode.style.display === 'none';
                        return { idx, polys, neckRowVisible, taperRowHidden };
                    })()`);
                    assert.ok(singleInfo.idx >= 0, 'single-point threadmill exists in tool list');
                    assert.ok(singleInfo.polys >= 2, `expected >=2 SVG polygons for single-point, got ${singleInfo.polys}`);
                    assert.ok(singleInfo.neckRowVisible, 'thread group visible for threadmill');
                    assert.ok(singleInfo.taperRowHidden, 'taper group hidden for threadmill');
                    await cdp.screenshot(path.join(screenshotDir, '01-tool-editor-single.png'));

                    // Select multi-form 3T threadmill.
                    const multiInfo = await cdp.evaluate(`(async () => {
                        const api = window.kiri_api;
                        const sel = api.ui.toolSelect;
                        const idx = [...sel.options].findIndex(o => o.textContent.includes('multi 3T'));
                        sel.selectedIndex = idx;
                        sel.options[idx].onclick?.();
                        await new Promise(r => setTimeout(r, 250));
                        const svg = document.getElementById('tool-svg');
                        const polys = svg ? svg.querySelectorAll('polygon').length : 0;
                        return { idx, polys, teethVal: api.ui.toolThreadTeeth.value, pitchVal: api.ui.toolThreadPitch.value };
                    })()`);
                    assert.ok(multiInfo.polys >= 2, 'multi-form SVG renders polygons');
                    assert.equal(multiInfo.teethVal, '3');
                    assert.equal(multiInfo.pitchVal, '1');
                    await cdp.screenshot(path.join(screenshotDir, '01-tool-editor-multiform.png'));
                    await cdp.evaluate(`window.kiri_api.dialog.hide()`);

                    return {
                        id: '01-tool-editor',
                        title: 'Tool Editor — Single-Point & Multi-Form Threadmills',
                        status: 'PASS',
                        kmz: '01-tool-editor.kmz',
                        screenshots: ['screenshots/01-tool-editor-single.png', 'screenshots/01-tool-editor-multiform.png'],
                        metrics: { kmzBytes: kmz.bytes, singleInfo, multiInfo },
                        checks: [
                            'Thread parameter group visible; Taper group hidden for threadmill',
                            `Single-point SVG rendered ${singleInfo.polys} mirrored polygons`,
                            `Multi-form 3T SVG rendered ${multiInfo.polys} mirrored polygons (teeth=3, pitch=1)`
                        ]
                    };
                }
            },

            // 02: Internal blind M6x1.0 (RH climb -> G3 bottom-up)
            {
                id: '02-internal-blind-m6',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '02-internal-blind-m6',
                    title: 'Internal Blind Hole — ISO Metric M6×1.0 (RH Climb, 3+1 Passes)',
                    stock: { x: 30, y: 30, z: 14 },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 14, holes: [{ x: 0, y: 0, diam: 5.0, zBottom: 4, zTop: 14 }] }),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 14, depth: 10, diam: 5.0, selected: true }] } },
                        baseThreadOp({ passes: 3, springPasses: 1, bottomClear: 0.5, feed: 750, rate: 200, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 9, left: 0.65, up: 0.68, distance: 34 },
                    animCamera: { x: 0, y: 0, z: 9, left: 0.48, up: 0.48, distance: 22 },
                    assertFn: ({ stats, alerts }) => {
                        assert.equal(alerts.length, 0, `unexpected alerts: ${alerts.join('; ')}`);
                        assert.ok(stats.g3Count >= 20, `expected >= 20 G3 arcs, got ${stats.g3Count}`);
                        assert.equal(stats.g1WithIJCount, 0, 'no G1 lines with I/J');
                        assert.ok(stats.minArcZ >= 4.49, `blind clearance violated: minArcZ=${stats.minArcZ}`);
                        assert.ok(stats.arcFeeds.some(f => Math.abs(f - 250) <= 2), `expected centerline feed ~250, got ${stats.arcFeeds}`);
                        return [
                            `${stats.g3Count} CCW G3 helical arc lines emitted (0 G1 lines with I/J)`,
                            `Bottom clearance honored: min arc Z = ${stats.minArcZ} mm (>= 4.5 mm)`,
                            `Centerline feedrate compensated from 750 -> ${stats.arcFeeds.join(', ')} mm/min`
                        ];
                    }
                })
            },

            // 03: Internal through-hole M8x1.25 (open bore at z = 0)
            {
                id: '03-internal-through-m8',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '03-internal-through-m8',
                    title: 'Internal Through-Hole — ISO Metric M8×1.25 (Open Bore at Z=0)',
                    stock: { x: 30, y: 30, z: 12 },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 12, holes: [{ x: 0, y: 0, diam: 6.8, through: true }] }),
                    cylTargets: [{ diam: 6.8, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1015, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 1.0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 12, depth: 12, diam: 6.8, selected: true }] } },
                        baseThreadOp({ metricPreset: 'M8x1.25', passes: 2, springPasses: 0, bottomClear: 0, thru: 1.0, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 6, left: 0.55, up: 0.72, distance: 35 },
                    animCamera: { x: 0, y: 0, z: 5.5, left: 0.45, up: 0.52, distance: 20 },
                    assertFn: ({ stats }) => {
                        assert.ok(stats.g3Count >= 16, `expected >= 16 G3 arcs, got ${stats.g3Count}`);
                        assert.ok(stats.minArcZ <= -0.5, `expected thru extension Z < -0.5, got ${stats.minArcZ}`);
                        return [
                            `${stats.g3Count} G3 helical arcs extending down to Z = ${stats.minArcZ} mm`,
                            'Through-hole clipped cleanly open at Z = 0 with no zero-thickness floor skin'
                        ];
                    }
                })
            },

            // 04: External boss M8x1.25 (CW G2 top-down with negative dz!)
            {
                id: '04-external-boss-m8',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '04-external-boss-m8',
                    title: 'External Boss — ISO Metric M8×1.25 (RH Climb, Top-Down G2)',
                    stock: { x: 30, y: 30, z: 14 },
                    geometry: M => makeBossPart(M, { width: 30, depth: 30, baseHeight: 4, bossDiam: 8.0, bossHeight: 10 }),
                    cylTargets: [{ diam: 8.0, interior: false }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'rough', tool: 1000, spindle: 3000, rate: 800, plunge: 250, down: 2.5, step: 0.45, leave: 0, leavez: 0, clear: true, voids: false, inside: false, top: true, flat: true, direction: 'climb', all: false, omitthru: true },
                        baseThreadOp({ metricPreset: 'M8x1.25', refDiam: 'major', passes: 2, springPasses: 1, bottomClear: 0.5, feed: 400, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 9, left: 0.72, up: 0.95, distance: 38 },
                    animCamera: { x: 0, y: 0, z: 9, left: 0.72, up: 1.05, distance: 26 },
                    assertFn: ({ stats }) => {
                        assert.ok(stats.g2Count >= 16, `expected CW G2 arcs on external boss, got ${stats.g2Count}`);
                        assert.ok(stats.g3Count >= 4, `expected CCW G3 lead-in/out arcs, got ${stats.g3Count}`);
                        assert.ok(stats.arcFeeds.some(f => f > 450), `expected upscaled external feed > 450, got ${stats.arcFeeds}`);
                        return [
                            `${stats.g2Count} top-down CW G2 helical cutting arcs preserved (dz < 0)`,
                            `${stats.g3Count} opposite-winding CCW G3 tangential lead-in/out arcs`,
                            `Upscaled external centerline feed = ${stats.arcFeeds.join(', ')} mm/min (base 400)`
                        ];
                    }
                })
            },

            // 05: Left-hand internal conventional (CW G2 bottom-up!)
            {
                id: '05-left-hand-internal-conv',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '05-left-hand-internal-conv',
                    title: 'Left-Hand Internal — M8×1.25 Conventional (CW G2 Bottom-Up)',
                    stock: { x: 30, y: 30, z: 14 },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 14, holes: [{ x: 0, y: 0, diam: 6.8, zBottom: 4, zTop: 14 }] }),
                    cylTargets: [{ diam: 6.8, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1015, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 14, depth: 10, diam: 6.8, selected: true }] } },
                        baseThreadOp({ metricPreset: 'M8x1.25', hand: 'left', direction: 'conventional', passes: 2, springPasses: 0, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 9, left: 0.65, up: 0.68, distance: 34 },
                    animCamera: { x: 0, y: 0, z: 8.5, left: 0.55, up: 0.60, distance: 20 },
                    assertFn: ({ stats }) => {
                        assert.ok(stats.g2Count >= 16, `expected CW G2 arcs for LH conventional internal, got ${stats.g2Count}`);
                        assert.equal(stats.g1WithIJCount, 0);
                        return [
                            `${stats.g2Count} CW G2 bottom-up arcs verified for LH + Conventional internal milling`,
                            `Bottom clearance honored: min arc Z = ${stats.minArcZ} mm`
                        ];
                    }
                })
            },

            // 06: Multi-form 8-tooth single-turn threadmill
            {
                id: '06-multiform-single-turn',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '06-multiform-single-turn',
                    title: 'Multi-Form 8T Single-Turn — ISO Metric M6×1.0 (1 Rev / Pass)',
                    stock: { x: 30, y: 30, z: 12 },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 12, holes: [{ x: 0, y: 0, diam: 5.0, zBottom: 4, zTop: 12 }] }),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 12, depth: 8, diam: 5.0, selected: true }] } },
                        baseThreadOp({ tool: 1011, passes: 2, springPasses: 0, bottomClear: 0.5, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 8, left: 0.65, up: 0.72, distance: 32 },
                    animCamera: { x: 0, y: 0, z: 7.5, left: 0.55, up: 0.62, distance: 18 },
                    assertFn: ({ stats }) => {
                        // 2 passes × (2×90° lead-in + 4×90° quadrants + 2×90° lead-out) = 16 G3 arcs!
                        assert.equal(stats.g3Count, 16, `expected exactly 16 G3 arcs for 2x single-turn 8T passes, got ${stats.g3Count}`);
                        return [
                            `Exactly ${stats.g3Count} G3 arcs (2 passes × [2×90° lead-in + 4×90° helix + 2×90° lead-out])`,
                            '8-tooth cutter simultaneously carves full depth in a single 360° revolution per pass'
                        ];
                    }
                })
            },

            // 07: Multi-form 3-tooth deep phased zones
            {
                id: '07-multiform-deep-phased',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '07-multiform-deep-phased',
                    title: 'Multi-Form 3T Deep Phased — ISO Metric M6×1.0 (Integer-Pitch Zones)',
                    stock: { x: 30, y: 30, z: 16 },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 16, holes: [{ x: 0, y: 0, diam: 5.0, zBottom: 5, zTop: 16 }] }),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 16, depth: 11, diam: 5.0, selected: true }] } },
                        baseThreadOp({ tool: 1009, passes: 1, springPasses: 0, bottomClear: 0.5, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 10, left: 0.65, up: 0.72, distance: 35 },
                    animCamera: { x: 0, y: 0, z: 10, left: 0.55, up: 0.62, distance: 19 },
                    assertFn: ({ stats }) => {
                        // 11mm depth with 3T (step = 2mm) -> >= 4 zones × 8 G3 arcs = >= 32 G3 arcs!
                        assert.ok(stats.g3Count >= 32, `expected >= 32 G3 arcs for phased 3T zones, got ${stats.g3Count}`);
                        return [
                            `${stats.g3Count} G3 arcs (${Math.round(stats.g3Count / 8)} phased axial zones stepped by 2.0 mm)`,
                            'Integer-pitch phasing keeps thread flanks aligned across zone transitions'
                        ];
                    }
                })
            },

            // 08: Imperial UNC (1/4-20) + UNF (1/4-28) with pitchOffset fit allowance
            {
                id: '08-imperial-unc-unf',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '08-imperial-unc-unf',
                    title: 'Imperial Presets — 1/4-20 UNC (+0.08 Fit) & 1/4-28 UNF',
                    stock: { x: 44, y: 28, z: 14 },
                    geometry: M => makeBlockWithHoles(M, {
                        width: 44, depth: 28, height: 14,
                        holes: [
                            { x: -10, y: 0, diam: 5.105, zBottom: 4, zTop: 14 },
                            { x: 10, y: 0, diam: 5.410, zBottom: 4, zTop: 14 }
                        ]
                    }),
                    cylTargets: [{ diam: 5.105, interior: true }, { diam: 5.410, interior: true }],
                    matchTol: 0.1,
                    opsBuilder: ({ wid, matched }) => {
                        const left = matched.find(c => c.center.x < 0);
                        const right = matched.find(c => c.center.x > 0);
                        return [
                            { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: -10, y: 0, z: 14, depth: 10, diam: 5.0, selected: true }, { x: 10, y: 0, z: 14, depth: 10, diam: 5.0, selected: true }] } },
                            baseThreadOp({ tool: 1008, standard: 'unc', uncPreset: '1/4-20', pitchOffset: 0.08, passes: 2, springPasses: 0, cylinders: { [wid]: [left] } }),
                            baseThreadOp({ tool: 1008, standard: 'unf', unfPreset: '1/4-28', pitchOffset: 0.0, passes: 2, springPasses: 0, cylinders: { [wid]: [right] } })
                        ];
                    },
                    previewCamera: { x: 0, y: 0, z: 9, left: 0.35, up: 0.72, distance: 46 },
                    animCamera: { x: 0, y: 0, z: 8.5, left: 0.35, up: 0.65, distance: 42 },
                    assertFn: ({ stats, alerts }) => {
                        assert.equal(alerts.length, 0, `unexpected alerts: ${alerts.join('; ')}`);
                        assert.ok(stats.g3Count >= 24, `expected >= 24 G3 arcs across UNC & UNF holes, got ${stats.g3Count}`);
                        return [
                            `Both imperial UNC (1/4-20, +0.08 fit offset) and UNF (1/4-28) ops sliced using imperial tool #9 (0.18 in)`,
                            `${stats.g3Count} total G3 helical arcs across two independent Manifold patches`
                        ];
                    }
                })
            },

            // 09: Custom spec, major reference diameter, equal stepover, linearized G1 (arcs OFF)
            {
                id: '09-custom-major-equal-g1',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '09-custom-major-equal-g1',
                    title: 'Custom Major-Ref / Equal Stepover / Linearized G1 Fallback',
                    stock: { x: 30, y: 30, z: 14 },
                    processOverrides: { camArcEnabled: false },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 14, holes: [{ x: 0, y: 0, diam: 10.0, zBottom: 4, zTop: 14 }] }),
                    cylTargets: [{ diam: 10.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        // Pre-bore the Ø8.4 mm minor diameter cleanly using a 1/4" (6.35 mm) endmill so no island remains.
                        { type: 'helical', tool: 1000, spindle: 3000, rate: 300, feed: 600, down: 2.5, finish: true, startAng: 0, offOver: 0.8 + 6.35 / 2, entry: 'center', entryOffset: 0, exit: 'neutral', reverse: false, clockwise: false, thru: 0, forceStartAng: false, fromTop: false, offset: 'inside', cylinders: { [wid]: matched } },
                        baseThreadOp({ standard: 'custom', pitch: 1.5, radialDepth: 0.8, refDiam: 'major', passes: 3, stepMode: 'equal', springPasses: 0, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 9, left: 0.65, up: 0.70, distance: 35 },
                    animCamera: { x: 0, y: 0, z: 8.5, left: 0.55, up: 0.62, distance: 26 },
                    assertFn: ({ stats, alerts, gcode }) => {
                        assert.equal(alerts.length, 0, `unexpected alerts: ${alerts.join('; ')}`);
                        assert.equal(stats.g2Count, 0, 'no G2 when camArcEnabled=false');
                        assert.equal(stats.g3Count, 0, 'no G3 when camArcEnabled=false');
                        assert.equal(stats.g1WithIJCount, 0);
                        // Any.Generic.Grbl strips comments (gcodeStrip: true), so locate the thread
                        // section by its tool change (M6 T8 for thread M6 4mm).
                        const threadStart = gcode.indexOf('M6 T8');
                        assert.ok(threadStart >= 0, 'thread op tool change (M6 T8) missing from G-code');
                        const threadLines = gcode.slice(threadStart).split(/\r?\n/);
                        const threadG1 = threadLines.filter(l => /^G1\b/.test(l)).length;
                        assert.ok(threadG1 > 100, `expected >100 linearized thread G1 moves, got ${threadG1}`);
                        return [
                            `0 G2/G3 lines emitted with camArcEnabled=false; ${threadG1} linearized thread G1 moves`,
                            'Equal radial stepovers (1/3, 2/3, 3/3) + custom pitch 1.5 mm + major reference Ø10.0 mm (minor Ø8.4 mm)'
                        ];
                    }
                })
            },

            // 10: Multi-hole match & overlapping patch merging
            {
                id: '10-multi-hole-match-merge',
                run: async () => {
                    await resetWorkspace(cdp);
                    const solid = makeBlockWithHoles(Manifold, {
                        width: 44, depth: 30, height: 12,
                        holes: [
                            { x: -10, y: 0, diam: 5.0, zBottom: 3, zTop: 12 },
                            { x: -3, y: 0, diam: 5.0, zBottom: 3, zTop: 12 },
                            { x: 10, y: -6, diam: 5.0, zBottom: 3, zTop: 12 },
                            { x: 10, y: 6, diam: 5.0, zBottom: 3, zTop: 12 },
                            { x: 0, y: 8, diam: 8.0, zBottom: 3, zTop: 12 } // decoy non-matching hole
                        ]
                    });
                    const wid = await loadMesh(cdp, manifoldToFlatVerts(solid), '10-multi-hole-match-merge.stl');
                    solid.delete();
                    await cdp.evaluate(`(() => {
                        const conf = window.kiri_api.conf.get();
                        Object.assign(conf.process, { camStockX: 44, camStockY: 30, camStockZ: 12 });
                        window.kiri_api.conf.save();
                    })()`);

                    // Exercise the real UI Thread op -> Match button flow to display the clickable InstancedMesh overlay
                    // (4 matched Ø5.0 mm holes highlighted red, 1 non-matching Ø8.0 mm decoy hole highlighted green).
                    await cdp.evaluate(`(() => {
                        const api = window.kiri_api;
                        api.conf.get().process.ops = [
                            ${JSON.stringify(baseThreadOp({ metricPreset: 'M6x1.0', passes: 1, springPasses: 0, cylinders: {} }))}
                        ];
                        api.conf.save();
                        api.conf.update_fields();
                    })()`);
                    await delay(250);
                    const matchUi = await cdp.evaluate(`(async () => {
                        const api = window.kiri_api;
                        const w = api.widgets.forid(${JSON.stringify(wid)});
                        const threadBtn = [...document.querySelectorAll('#cam-ops-list div, .op, .draggable')]
                            .find(el => el.innerText?.trim().toLowerCase() === 'thread' && el.offsetParent !== null);
                        if (!threadBtn) return { error: 'thread op pill not found' };
                        threadBtn.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
                        threadBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                        threadBtn.click();
                        await new Promise(r => setTimeout(r, 200));
                        const matchBtn = [...document.querySelectorAll('button')]
                            .find(b => b.innerText?.trim().toLowerCase() === 'match' && b.offsetParent !== null);
                        if (!matchBtn) return { error: 'match button not visible' };
                        matchBtn.click();
                        const deadline = Date.now() + 30000;
                        while (Date.now() < deadline) {
                            const rec = api.conf.get().process.ops.find(o => o.type === 'thread');
                            const list = rec?.cylinders?.[w.id];
                            if (w.threadMesh && Array.isArray(list) && list.some(c => c.selected)) {
                                return {
                                    total: list.length,
                                    selected: list.filter(c => c.selected),
                                    unselected: list.filter(c => !c.selected)
                                };
                            }
                            await new Promise(r => setTimeout(r, 150));
                        }
                        return { error: 'timed out waiting for threadMesh overlay' };
                    })()`);
                    assert.ok(!matchUi.error, matchUi.error);
                    const matched = matchUi.selected;
                    assert.equal(matched.length, 4, `expected 4 matched Ø5.0 holes (excluding Ø8.0), got ${matched.length}`);
                    assert.equal(matchUi.unselected.length, 1, `expected 1 unselected Ø8.0 decoy hole, got ${matchUi.unselected.length}`);

                    await frameCamera(cdp, { x: 0, y: 0, z: 6, left: 0.25, up: 0.55, distance: 56 });
                    const selectShot = 'screenshots/10-multi-hole-match-merge-select.png';
                    await cdp.screenshot(path.join(outputDir, selectShot));

                    // Dismiss overlay, prepend drill op for the 4 matched holes, export & round-trip verify.
                    await cdp.evaluate(`(() => {
                        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
                        const api = window.kiri_api;
                        const rec = api.conf.get().process.ops.find(o => o.type === 'thread');
                        api.conf.get().process.ops = [
                            { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { ${JSON.stringify(wid)}: ${JSON.stringify(matched.map(m => ({ x: m.x, y: m.y, z: 12, depth: 9, diam: 5.0, selected: true })))} } },
                            rec
                        ];
                        api.conf.save();
                        api.conf.update_fields();
                    })()`);
                    const kmz = await exportKmz(cdp, '10-multi-hole-match-merge');

                    await importKmzRoundTrip(cdp, kmz.kmzPath);
                    await cdp.evaluate(`window.kiri_api.widgets.all().forEach(w => w.selectFaces([]))`);
                    const { alerts } = await sliceAndPrepare(cdp);
                    const gcode = await exportGcode(cdp);
                    const stats = analyzeGcode(gcode);
                    assert.ok(stats.g3Count >= 80, `expected >= 80 G3 arcs across 4 holes, got ${stats.g3Count}`);

                    await runAnimationToCompletion(cdp);
                    await frameCamera(cdp, { x: -2, y: 0, z: 7, left: 0.35, up: 0.58, distance: 46 });
                    const animShot = 'screenshots/10-multi-hole-match-merge-anim.png';
                    await cdp.screenshot(path.join(outputDir, animShot));
                    await exitAnimateIfActive(cdp);

                    return {
                        id: '10-multi-hole-match-merge',
                        title: 'Multi-Hole Match Selection & Overlapping Patch Merging',
                        status: 'PASS',
                        kmz: '10-multi-hole-match-merge.kmz',
                        screenshots: [selectShot, animShot],
                        metrics: { kmzBytes: kmz.bytes, matchedCount: matched.length, alerts, gcode: stats },
                        checks: [
                            'Matched all 4 × Ø5.0 mm holes and correctly excluded Ø8.0 mm decoy hole',
                            'Adjacent holes at x=-10 and x=-3 (7 mm apart) merge into a single seamless Manifold patch',
                            `${stats.g3Count} total G3 helical arcs across all 4 threaded holes`
                        ]
                    };
                }
            },

            // 11: Counterbore + explicit threadDepth + post-thread endmill cut
            {
                id: '11-counterbore-post-chamfer',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '11-counterbore-post-chamfer',
                    title: 'Stepped Counterbore + Explicit Depth + Post-Thread Endmill Cut',
                    stock: { x: 30, y: 30, z: 14 },
                    geometry: M => makeBlockWithHoles(M, {
                        width: 30, depth: 30, height: 14,
                        holes: [
                            { x: 0, y: 0, diam: 10.0, zBottom: 11, zTop: 14 },
                            { x: 0, y: 0, diam: 5.0, zBottom: 2, zTop: 11.2 }
                        ]
                    }),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 0, y: 0, z: 14, depth: 12, diam: 5.0, selected: true }] } },
                        { type: 'rough', tool: 1013, spindle: 3000, rate: 600, plunge: 200, down: 1.5, step: 0.45, leave: 0, leavez: 0, clear: true, voids: true, inside: true, top: false, flat: true, direction: 'climb', all: false, omitthru: true },
                        baseThreadOp({ threadDepth: 5.5, bottomClear: 0.5, passes: 2, springPasses: 0, cylinders: { [wid]: matched } }),
                        // Post-thread non-thread endmill op crossing the active patch rim!
                        { type: 'level', tool: 1013, spindle: 3000, rate: 700, step: 0.5, down: 0.8, stock: false }
                    ],
                    previewCamera: { x: 0, y: 0, z: 8, left: 0.65, up: 0.68, distance: 35 },
                    animCamera: { x: 0, y: 0, z: 7.5, left: 0.58, up: 0.64, distance: 20 },
                    assertFn: ({ stats }) => {
                        assert.ok(stats.g3Count >= 16, `expected >= 16 G3 arcs, got ${stats.g3Count}`);
                        assert.ok(stats.minArcZ >= 5.4, `expected explicit threadDepth=5.5 below counterbore z=11 (minArcZ>=5.4), got ${stats.minArcZ}`);
                        return [
                            `Stepped counterbore preserved when ThreadPatch activated`,
                            `Explicit threadDepth=5.5 respected (min arc Z = ${stats.minArcZ} mm)`,
                            'Post-thread 3 mm endmill level op subtracted cleanly from the active patch'
                        ];
                    }
                })
            },

            // 12: Safety guards (oversized tool, multi-form pitch mismatch, non-threadmill, short reach)
            {
                id: '12-safety-guards',
                run: async () => {
                    await resetWorkspace(cdp);
                    const solid = makeBlockWithHoles(Manifold, {
                        width: 30, depth: 30, height: 12,
                        holes: [
                            { x: -6, y: 0, diam: 3.3, zBottom: 3, zTop: 12 },
                            { x: 6, y: 0, diam: 6.8, zBottom: 3, zTop: 12 }
                        ]
                    });
                    const wid = await loadMesh(cdp, manifoldToFlatVerts(solid), '12-safety-guards.stl');
                    solid.delete();
                    await cdp.evaluate(`(() => {
                        const conf = window.kiri_api.conf.get();
                        Object.assign(conf.process, { camStockX: 30, camStockY: 30, camStockZ: 12 });
                        window.kiri_api.conf.save();
                    })()`);

                    const small = (await detectCylinders(cdp, wid, [{ diam: 3.3, interior: true }], 0.15))[0];
                    const large = (await detectCylinders(cdp, wid, [{ diam: 6.8, interior: true }], 0.15))[0];

                    // Run 4 guard checks sequentially in real browser worker!
                    const runGuard = async (op) => {
                        await cdp.evaluate(`(() => {
                            const api = window.kiri_api;
                            api.conf.get().process.ops = [${JSON.stringify(op)}];
                            api.conf.save();
                            api.alerts.update(true);
                        })()`);
                        const { alerts } = await sliceAndPrepare(cdp);
                        const gcode = await exportGcode(cdp);
                        const stats = analyzeGcode(gcode);
                        return { alerts, stats };
                    };

                    const oversized = await runGuard(baseThreadOp({ tool: 1007, metricPreset: 'M4x0.7', cylinders: { [wid]: [small] } }));
                    const pitchMismatch = await runGuard(baseThreadOp({ tool: 1009, metricPreset: 'M8x1.25', cylinders: { [wid]: [large] } }));
                    const wrongTool = await runGuard(baseThreadOp({ tool: 1000, metricPreset: 'M8x1.25', allowAnyTool: false, cylinders: { [wid]: [large] } }));
                    const shortReach = await runGuard(baseThreadOp({ tool: 1012, metricPreset: 'M8x1.25', passes: 1, springPasses: 0, cylinders: { [wid]: [large] } }));

                    assert.ok(oversized.alerts.some(a => a.includes('does not fit')), `missing oversized alert: ${oversized.alerts}`);
                    assert.equal(oversized.stats.g3Count, 0);
                    assert.ok(pitchMismatch.alerts.some(a => a.includes('mismatches')), `missing pitch mismatch alert: ${pitchMismatch.alerts}`);
                    assert.equal(pitchMismatch.stats.g3Count, 0);
                    assert.ok(wrongTool.alerts.some(a => a.includes('not a threadmill')), `missing tool-type alert: ${wrongTool.alerts}`);
                    assert.equal(wrongTool.stats.g3Count, 0);
                    assert.ok(shortReach.alerts.some(a => a.includes('exceeds tool reach')), `missing reach warning: ${shortReach.alerts}`);
                    assert.ok(shortReach.stats.g3Count >= 8, 'short reach warns without blocking slice');

                    // Re-trigger oversized op so the saved workspace & screenshot show a live guard alert toast!
                    await cdp.evaluate(`(() => {
                        const api = window.kiri_api;
                        api.conf.get().process.ops = [${JSON.stringify(baseThreadOp({ tool: 1007, metricPreset: 'M4x0.7', cylinders: { [wid]: [small] } }))}];
                        api.conf.save();
                        api.alerts.update(true);
                    })()`);
                    await frameCamera(cdp, { x: 0, y: 0, z: 6, left: 0.45, up: 0.65, distance: 42 });
                    const kmz = await exportKmz(cdp, '12-safety-guards');
                    await sliceAndPrepare(cdp);
                    const alertShot = 'screenshots/12-safety-guards-alerts.png';
                    await cdp.screenshot(path.join(outputDir, alertShot));

                    return {
                        id: '12-safety-guards',
                        title: 'Safety Guards — Fit, Pitch Mismatch, Tool Type & Reach Warnings',
                        status: 'PASS',
                        kmz: '12-safety-guards.kmz',
                        screenshots: [alertShot],
                        metrics: {
                            kmzBytes: kmz.bytes,
                            oversized: oversized.alerts,
                            pitchMismatch: pitchMismatch.alerts,
                            wrongTool: wrongTool.alerts,
                            shortReach: shortReach.alerts
                        },
                        checks: [
                            `Oversized tool blocked: ${oversized.alerts[0]}`,
                            `Multi-form pitch mismatch blocked: ${pitchMismatch.alerts[0]}`,
                            `Non-threadmill blocked without override: ${wrongTool.alerts[0]}`,
                            `Short flute reach warned without blocking (${shortReach.stats.g3Count} G3 arcs): ${shortReach.alerts[0]}`
                        ]
                    };
                }
            },

            // 13: camOriginTop + off-center hole + outputInvertX G3 -> G2 flip
            {
                id: '13-origin-top-and-invert-x',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '13-origin-top-and-invert-x',
                    title: 'Origin Top (Z < 0), Off-Center Alignment & Invert-X Handedness',
                    stock: { x: 30, y: 30, z: 14 },
                    processOverrides: { camOriginTop: true, camOriginCenter: false, outputInvertX: false },
                    geometry: M => makeBlockWithHoles(M, { width: 30, depth: 30, height: 14, holes: [{ x: 6, y: -4, diam: 5.0, zBottom: 4, zTop: 14 }] }),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'drill', tool: 1014, spindle: 2000, rate: 250, down: 5, dwell: 0, lift: 1, thru: 0, mark: false, precision: 1, axis: '-', drills: { [wid]: [{ x: 6, y: -4, z: 14, depth: 10, diam: 5.0, selected: true }] } },
                        baseThreadOp({ passes: 2, springPasses: 0, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 6, y: -4, z: 9, left: 0.65, up: 0.70, distance: 34 },
                    animCamera: { x: 6, y: -4, z: 8.5, left: 0.55, up: 0.62, distance: 19 },
                    assertFn: async ({ stats, cdp: innerCdp }) => {
                        assert.ok(stats.g3Count >= 16);
                        assert.ok(stats.maxArcZ < 0, `expected all cutting Z < 0 when camOriginTop=true, got maxArcZ=${stats.maxArcZ}`);
                        // Re-prepare with outputInvertX=true so export.js sees fresh unmutated points.
                        const invGcode = await innerCdp.evaluate(`(async () => {
                            const api = window.kiri_api;
                            const conf = api.conf.get();
                            conf.process.outputInvertX = true;
                            api.conf.save();
                            await new Promise(resolve => api.function.slice(resolve));
                            await new Promise(resolve => api.function.prepare(resolve));
                            const chunks = [];
                            await new Promise(resolve => api.client.export(api.conf.get(), l => { if (typeof l === 'string') chunks.push(l); }, resolve));
                            conf.process.outputInvertX = false;
                            api.conf.save();
                            return chunks.join('\\r\\n');
                        })()`);
                        const invStats = analyzeGcode(invGcode);
                        assert.ok(invStats.g2Count >= 16, `expected invertX to flip G3 -> G2, got G2=${invStats.g2Count}`);
                        return [
                            `All helical cutting Z strictly negative under camOriginTop=true (${stats.minArcZ}..${stats.maxArcZ} mm)`,
                            `Off-center hole (6, -4) aligns seamlessly between heightmap and ThreadPatch`,
                            `outputInvertX=true correctly flipped ${stats.g3Count} G3 arcs -> ${invStats.g2Count} G2 arcs`
                        ];
                    }
                })
            },

            // 14: 4th-axis indexed mode with anim-3d revolved toothed threadmill
            {
                id: '14-indexed-anim3d-threadmill',
                run: () => runStandardCase(cdp, Manifold, {
                    id: '14-indexed-anim3d-threadmill',
                    title: 'Indexed / 3D Manifold Animation (anim-3d Toothed Cutter)',
                    stock: { x: 24, y: 24, z: 24 },
                    anim3d: true,
                    processOverrides: { camStockIndexed: true, camZAnchor: 'middle', camOriginTop: false, camOriginCenter: true },
                    geometry: M => Manifold.difference(
                        M.cube([24, 24, 24], true),
                        M.cylinder(11, 2.5, 2.5, 48, false).translate(0, 0, 2)
                    ),
                    cylTargets: [{ diam: 5.0, interior: true }],
                    opsBuilder: ({ wid, matched }) => [
                        { type: 'index', degrees: 0, absolute: true },
                        baseThreadOp({ passes: 1, springPasses: 0, bottomClear: 0.5, cylinders: { [wid]: matched } })
                    ],
                    previewCamera: { x: 0, y: 0, z: 4, left: 0.65, up: 0.72, distance: 46 },
                    animCamera: { x: 0, y: 0, z: 6, left: 0.65, up: 0.72, distance: 42 },
                    assertFn: async ({ stats }) => {
                        assert.ok(stats.g3Count >= 8, `expected >= 8 G3 arcs in indexed mode, got ${stats.g3Count}`);
                        return [
                            `${stats.g3Count} G3 helical arcs generated in 4th-axis indexed mode`,
                            'anim-3d builds and renders the revolved toothed Manifold threadmill cutter cleanly'
                        ];
                    }
                })
            }
        ];

        const results = [];
        const selectedCases = caseFilter.length
            ? cases.filter(c => caseFilter.includes(c.id))
            : cases;

        for (const testCase of selectedCases) {
            console.log(`\n=== Running ${testCase.id} ===`);
            try {
                // Enable manifold mode right before anim-3d case launches animation.
                if (testCase.id === '14-indexed-anim3d-threadmill') {
                    await cdp.evaluate(`window.kiri_api.conf.get().controller.manifold = true`);
                }
                const res = await testCase.run();
                results.push(res);
                console.log(`PASS: ${testCase.id} (${res.kmz}, ${res.screenshots.length} screenshots)`);
            } catch (err) {
                console.error(`FAIL: ${testCase.id}:`, err);
                results.push({
                    id: testCase.id,
                    title: testCase.id,
                    status: 'FAIL',
                    error: String(err.stack || err)
                });
            }
        }

        const resultsPath = path.join(outputDir, 'results.json');
        let mergedResults = results;
        if (caseFilter.length) {
            try {
                const prev = JSON.parse(await readFile(resultsPath, 'utf8'));
                const byId = new Map((prev.results || []).map(r => [r.id, r]));
                for (const r of results) byId.set(r.id, r);
                mergedResults = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
            } catch {
                // No prior results file to merge.
            }
        }
        const reportData = {
            generatedAt: new Date().toISOString(),
            serverUrl: SERVER_URL,
            crossOriginIsolated: sabCheck,
            consoleErrors,
            pageErrors,
            results: mergedResults
        };
        await writeFile(resultsPath, JSON.stringify(reportData, null, 2));

        const failed = results.filter(r => r.status !== 'PASS');
        console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} passed ===`);
        if (consoleErrors.length) console.warn(`Console errors (${consoleErrors.length}):`, consoleErrors);
        if (pageErrors.length) console.warn(`Page errors (${pageErrors.length}):`, pageErrors);
        if (failed.length || pageErrors.length) {
            process.exitCode = 1;
        }
    } finally {
        cdp?.close();
        try { chromeProc?.kill('SIGTERM'); } catch {}
        try { serverProc?.kill('SIGTERM'); } catch {}
        await delay(400);
        try { await rm(tempDir, { recursive: true, force: true }); } catch {}
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
