// Run with: node --experimental-vm-modules test/3mf-units.mjs
// Import small 3MF files in every unit the format knows and check the size in millimeters.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import JSZip from 'jszip';
import '../src/add/array.js';

// node has no DOMParser, this one reads just enough xml for a 3MF model
globalThis.DOMParser = class {
    parseFromString(xml) {
        const doc = { childNodes: [] };
        const stack = [ doc ];
        for (const [, close, tagName, attrs, empty] of xml.matchAll(/<(\/?)([\w:]+)([^>]*?)(\/?)>/g)) {
            if (close) {
                stack.pop();
                continue;
            }
            const attributes = [...attrs.matchAll(/([\w:]+)="([^"]*)"/g)].map(([, name, value]) => {
                return { name, localName: name.split(':').pop(), value };
            });
            const getAttribute = name => attributes.find(a => a.name === name)?.value ?? null;
            const node = { tagName, attributes, getAttribute, childNodes: [] };
            stack.at(-1).childNodes.push(node);
            if (!empty) stack.push(node);
        }
        return doc;
    }
};

const source = await readFile(new URL('../src/load/3mf.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../ext/three.js': { THREE },
    '../ext/jszip-esm.js': { JSZip },
};
await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await module.evaluate();
const { parseAsync } = module.namespace;

// one triangle with corners at 0,0,0 1,0,0 0,2,0 (model units)
const triangle = `
    <object id="1" type="model"><mesh>
        <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="2" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
    </mesh></object>`;

async function load(unit, objects, item) {
    const zip = new JSZip();
    zip.file('3D/3dmodel.model', `<model${unit ? ` unit="${unit}"` : ''}>
        <resources>${objects}</resources><build>${item}</build></model>`);
    const items = await parseAsync(await zip.generateAsync({ type: 'uint8array' }));
    assert.equal(items.length, 1);
    return Array.from(items[0].faces);
}

function check(actual, expected, message) {
    assert.equal(actual.length, expected.length, message);
    actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 0.001, `${message}: ${actual} expected ${expected}`));
}

const units = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000, '': 1 };

for (const [unit, mm] of Object.entries(units)) {
    const name = unit || 'no unit';

    check(await load(unit, triangle, '<item objectid="1"/>'),
        [0, 0, 0, 1, 0, 0, 0, 2, 0].map(v => v * mm), `${name}, plain`);

    // the translation is in model units, too
    check(await load(unit, triangle, '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 3 4 5"/>'),
        [3, 4, 5, 4, 4, 5, 3, 6, 5].map(v => v * mm), `${name}, moved item`);

    // component moved by 3,0,0 inside an item that is turned by 90 degrees and moved by 0,0,5
    check(await load(unit, `${triangle}
        <object id="2" type="model"><components>
            <component objectid="1" transform="1 0 0 0 1 0 0 0 1 3 0 0"/>
        </components></object>`, '<item objectid="2" transform="0 1 0 -1 0 0 0 0 1 0 0 5"/>'),
        [0, 3, 5, 0, 4, 5, -2, 3, 5].map(v => v * mm), `${name}, moved component`);
}

console.log('3mf units: ok');
