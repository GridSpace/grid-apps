// Run with: node --experimental-vm-modules test/frame-startup.mjs
// Post frame API messages while the app is still starting up.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const bus = {};
const event = {
    on: (name, fn) => (bus[name] ??= []).push(fn),
    emit: (name, data) => bus[name]?.forEach(fn => fn(data)),
};

const calls = [];
const errors = [];
const sent = [];
let started = false;

// these only work once startup has built the slider, platform and workspace
const needsStartup = name => (...args) => {
    assert.ok(started, `${name} called during startup`);
    calls.push(name);
};

const api = {
    event,
    feature: { frame: true, seed: true, controls: true },
    platform: { clear: needsStartup('clear'), add: needsStartup('add') },
    mode: { set: needsStartup('mode') },
    view: { set: needsStartup('view') },
    show: { controls: needsStartup('controls') },
};

let onMessage;
const context = vm.createContext({
    window: { addEventListener: (type, fn) => onMessage = fn },
    queueMicrotask: fn => queueMicrotask(() => {
        try {
            fn();
        } catch (error) {
            errors.push(error.message);
        }
    }),
});

const source = await readFile(new URL('../src/kiri/app/frame.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source, { context });
const mocks = {
    './api.js': { api },
    '../../load/file.js': { load: {} },
    './widget.js': { newWidget: () => ({}) },
    './consts.js': { VIEWS: {} },
    './widgets.js': { widgets: { all: () => [] } },
};
await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
});
await module.evaluate();

const parent = { postMessage: message => sent.push(message.event) };
parent.window = parent;

function post(data) {
    try {
        onMessage({ data, source: parent, target: { window: {} } });
    } catch (error) {
        errors.push(error.message);
    }
}

// the handshake and event subscriptions are answered right away
post({ connect: 'https://example.com' });
post({ event: 'load-done' });
assert.deepEqual(sent, ['connected']);

// startup reads some feature flags, so they are set right away
post({ features: { seed: false } });
assert.equal(api.feature.seed, false);

// commands wait for startup to finish
post({ mode: 'cam' });
post({ clear: true });
assert.deepEqual(errors, []);
assert.deepEqual(calls, []);

started = true;
event.emit('load-done');
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(errors, []);
assert.deepEqual(calls, ['controls', 'mode', 'clear']);
assert.deepEqual(sent, ['connected', 'load-done']);

// after startup, commands run as they arrive
post({ clear: true });
assert.deepEqual(calls, ['controls', 'mode', 'clear', 'clear']);

console.log('frame startup: ok');
