/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { generate as topo4_generate } from './topo4.js';
import { newPoint } from '../../../../geo/point.js';
import { evaluateFilter } from '../core/vars.js';

function createFilter(op, settings) {
    let filter = slices => slices;
    const resolved = op._resolvedFilter ?? (op.filter?.length ? evaluateFilter(op.filter, settings, op).obj : null);
    if (!resolved) {
        return filter;
    }
    if (Array.isArray(resolved?.slices)) {
        const allowed = new Set(resolved.slices.filter(v => Number.isInteger(v)));
        filter = slices => slices.filter((_slice, index) => allowed.has(index));
    } else {
        console.log('unsupported lathe filter (legacy JS slice callbacks are disabled)', op.filter);
    }
    return filter;
}

class OpLathe extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { addSlices, color, settings } = state;
        let filter = createFilter(op, settings);
        this.topo = await topo4_generate({
            op,
            state,
            onupdate: (pct, msg) => {
                progress(pct, msg);
            },
            ondone: (slices) => {
                slices = filter(slices);
                this.slices = slices;
                addSlices(slices, false);
            }
        });
    }

    prepare(ops, progress) {
        let { slices, state, topo } = this;
        let { camOut, newLayer, setContouring, setNextIsMove, zSafe } = ops;
        let { gcodeResetA } = state.settings.device;

        // start top center, X = 0, Y = 0 closest to 4th axis chuck
        camOut(newPoint(0, 0, zSafe).setA(0), 0);
        setContouring(true);
        setNextIsMove();

        for (let slice of slices) {
            // ignore debug slices
            if (!slice.camLines) {
                continue;
            }

            for (let path of slice.camLines) {
                for (let point of path.points) {
                    camOut(point);
                }
            }

            newLayer();
        }

        // move to safe height and reset A axis
        newLayer();
        ops.addGCode([`G0 Z${zSafe.round(2)}`, gcodeResetA.join('\n') ?? "G92.4 A0 R0"]);
    }
}

export { OpLathe };