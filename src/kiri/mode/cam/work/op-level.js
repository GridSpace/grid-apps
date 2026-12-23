/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { polygons as POLY } from '../../../../geo/polygons.js';
import { newSlice } from '../../../core/slice.js';
import { util } from '../../../../geo/base.js';
import { spiralizeLoops } from './spiral.js';

class OpLevel extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { addSlices, color, settings, shadow } = state;
        let { share, updateToolDiams, zMax, ztOff } = state;
        let { down, tool, step, stepz, inset, sr_type } = op;
        let { stock } = settings;
        let { center } = stock;

        let toolDiam = new Tool(settings, tool).fluteDiameter();
        let stepOver = this.stepOver = toolDiam * step;
        let wpos = state.widget.track.pos;
        let zTop = zMax + ztOff;
        let zBot = zTop - down;
        let zList = stepz && down ? util.lerp(zTop, zBot, stepz) : [ zBot ];

        // ensure zList is descending
        zList.sort((a,b) => b - a);

        if (share.ran) {
            console.log('skip');
            this.skip = true;
            return;
        } else if (op.stock) {
            share.ran = true;
        }

        updateToolDiams(toolDiam);

        let points = [];
        let clear = op.stock ?
            [ newPolygon().centerRectangle({
                x: -wpos.x + center.x,
                y: -wpos.y + center.y,
                z:  wpos.z + center.z
            }, stock.x + toolDiam/2, stock.y) ] :
            POLY.outer(POLY.offset(shadow.base, toolDiam * (inset || 0)));

        let level_polys = [];
        let pattern = sr_type || 'linear';
        if (pattern === 'offset') {
            // Progressive inward offsets plus outer perimeter pass
            POLY.offset(clear, -stepOver, { count: 999, outs: level_polys, flat: true, z: 0, minArea: 0.01 });
            level_polys.push(...clear.map(poly => poly.clone(true)));
        } else if (pattern === 'spiral') {
            // Progressive inward offsets chained into safe continuous spiral passes
            let offsetLoops = [];
            POLY.offset(clear, -stepOver, { count: 999, outs: offsetLoops, flat: true, z: 0, minArea: 0.01 });
            offsetLoops.push(...clear.map(poly => poly.clone(true)));
            level_polys = spiralizeLoops(offsetLoops, {
                stepOver,
                boundary: clear,
                closeAsOpen: true
            });
        } else {
            let points = [];
            POLY.fillArea(clear, 1090, stepOver, points);
            for (let i = 0; i < points.length; i += 2) {
                level_polys.push(newPolygon().setOpen().addPoints([ points[i], points[i + 1] ]));
            }
        }

        let layers = this.layers = [];

        for (let z of zList) {
            let lines = [];
            layers.push(lines);
            let slice = newSlice(z);
            for (let poly of level_polys) {
                let polyAtZ = poly.clone(true).setZ(z);
                if (!polyAtZ.isOpen() && polyAtZ.points.length > 0) {
                    polyAtZ.push(polyAtZ.first().clone());
                }
                lines.push(polyAtZ);
            }
            slice.output()
                .setLayer("level", { face: color, line: color })
                .addPolys(lines);
            addSlices(slice);
        }
    }

    prepare(ops, progress) {
        let { layers, op, skip, state, stepOver } = this;
        let { printPoint } = ops;
        let { newLayer, tip2tipEmit, camOut, getLastPoint } = ops;

        if (skip) {
            return;
        }

        let pattern = op.sr_type || 'linear';
        let isRingPattern = pattern === 'offset' || pattern === 'spiral';
        // Compute widget-space safe retract height without touching prepare.js
        let safeZWidget = Math.max(state.workarea.top_stock, state.workarea.top_z) + state.settings.process.camZClearance;

        for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
            let lines = layers[layerIndex].map(p => { return { first: p.first(), last: p.last(), poly: p } });
            // Retract safely between Z levels for multi-pass offset/spiral leveling
            if (isRingPattern && layerIndex > 0) {
                camOut(getLastPoint().setZ(safeZWidget), 0);
                newLayer();
            }
            printPoint = tip2tipEmit(lines, printPoint, (el, point, count) => {
                let poly = el.poly;
                if (poly.last() === point) {
                    poly.reverse();
                }
                poly.forEachPoint((point, pidx) => {
                    // Use rapid travel to move to the start of each ring/spiral rather than cutting through stock
                    camOut(point.clone(), isRingPattern && pidx === 0 ? 0 : true, stepOver);
                }, false);
            });
            newLayer();
        }
    }
}

export { OpLevel };
