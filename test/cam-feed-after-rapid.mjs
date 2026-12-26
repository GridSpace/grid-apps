// Run with: node --experimental-vm-modules test/cam-feed-after-rapid.mjs
// Exercise the CAM exporter with synthetic tool paths and small dependency stubs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

const source = await readFile(new URL('../src/kiri/mode/cam/work/export.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../../../../geo/base.js': {
        base: { config: {}, util: { round: (n, digits) => Number(n.toFixed(digits)) } },
    },
    '../../../../moto/license.js': { version: 'test' },
};
await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await module.evaluate();
const { cam_export } = module.namespace;

const tool = {
    getID: () => 1, getNumber: () => 1, getName: () => 'end',
    fluteDiameter: () => 3, fluteLength: () => 10, isMetric: () => true,
};

// moves are [x, y, z, emit, speed], where emit 0 is a rapid and 1 is a cut
function exportMoves(moves) {
    const layer = moves.map(([x, y, z, emit, speed]) => ({ point: { x, y, z }, emit, speed, tool }));
    layer.mode = { type: 'helical' };
    layer.spindle = 1000;
    const device = {
        bedWidth: 200, bedDepth: 200, spindleMax: 12000, gcodeSpace: true, gcodeStrip: true,
        gcodePre: [], gcodePost: [],
    };
    const print = {
        widgets: [{}], output: [layer],
        constReplace: line => line,
        settings: {
            device, process: { camFastFeed: 6000, camFastFeedZ: 1000 }, stock: { x: 10, y: 10, z: 5 },
            filter: { CAM: 'test' }, mode: 'CAM',
        },
    };
    const chunks = [];
    cam_export(print, chunk => typeof chunk === 'string' && chunks.push(chunk));
    return chunks.join('\n').split(/\r?\n/).filter(line => /^G[01] /.test(line));
}

// Track speeds the way Smoothieware and the Carvera do: F on a G0 sets the
// rapid speed only, and F on a G1 sets the cutting speed only.
function cutSpeeds(lines) {
    let feed;
    return lines.filter(line => line.startsWith('G1')).map(line => {
        const f = line.match(/ F([\d.]+)/);
        if (f) feed = Number(f[1]);
        return feed;
    });
}

// rapid and cut at the same speed, as the helical op does when plunge and feed match
let lines = exportMoves([
    [0, 0, 6, 0, 400], [8, 0, 6, 0, 400], [8, 0, 5, 0, 400],
    [7, 1, 5, 1, 400], [6, 2, 5, 1, 400],
]);
console.log(lines.join('\n'));
const speeds = cutSpeeds(lines);
assert.ok(speeds.length >= 2, 'has cutting moves');
assert.equal(speeds.at(-1), 400, 'cut after a rapid at the same speed states its speed');

// a speed already given on a cut is not repeated
lines = exportMoves([
    [0, 0, 6, 0, 0], [8, 0, 6, 0, 0],
    [7, 1, 6, 1, 400], [6, 2, 6, 1, 400], [5, 2, 6, 1, 400],
]);
console.log(lines.join('\n'));
assert.equal(lines.filter(line => line.includes(' F400')).length, 1, 'speed is stated once per run of cuts');
