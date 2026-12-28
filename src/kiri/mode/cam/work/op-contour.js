/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { generate as Topo } from './topo3.js';
import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { tip2tipEmit } from '../../../../geo/paths.js';
import { evaluateFilter } from '../core/vars.js';

function normalizeRange(range) {
    if (!Array.isArray(range)) {
        return [ -Infinity, Infinity ];
    }
    const lo = typeof range[0] === 'number' && Number.isFinite(range[0]) ? range[0] : -Infinity;
    const hi = typeof range[1] === 'number' && Number.isFinite(range[1]) ? range[1] : Infinity;
    return [ lo, hi ];
}

function splitByPredicate(points, predicate) {
    const segments = [];
    let current = [];
    for (let pt of points) {
        if (predicate(pt)) {
            current.push(pt);
        } else if (current.length) {
            if (current.length > 1) {
                segments.push(newPolygon(current).setOpen(true));
            }
            current = [];
        }
    }
    if (current.length > 1) {
        segments.push(newPolygon(current).setOpen(true));
    }
    return segments;
}

function createFilter(op, settings, origin, axis) {
    const safeOrigin = {
        x: origin?.x ?? 0,
        y: origin?.y ?? 0,
        z: origin?.z ?? 0,
    };
    let filter = slices => slices;
    const resolved = op._resolvedFilter ?? (op.filter?.length ? evaluateFilter(op.filter, settings, op).obj : null);
    if (!resolved) {
        return filter;
    }
    let box = resolved?.box;
    let slice_fn = typeof resolved?.slices === 'function' ? resolved.slices : null;
    if (!box && !slice_fn) {
        return filter;
    }
    let x = normalizeRange(box?.x);
    let y = normalizeRange(box?.y);
    let z = normalizeRange(box?.z);
    let index = 0;
    const accept = [];
    filter = function (slices) {
        for (let slice of slices.filter(s => s.camLines)) {
            if (slice_fn && slice_fn(slice, index++)) {
                accept.push(slice);
            } else if (box) {
                let nextLines = [];
                // slice.z = x when axis = y
                // slice.z = y when axis = x
                if (axis === 'x') {
                    let sy = slice.z + safeOrigin.y;
                    if (sy >= y[0] && sy <= y[1]) {
                        for (let p of slice.camLines) {
                            // Split into contiguous runs so excluded gaps are never bridged.
                            nextLines.push(...splitByPredicate(p.points, pt =>
                                pt.x - safeOrigin.x >= x[0] && pt.x - safeOrigin.x <= x[1] &&
                                pt.z - safeOrigin.z >= z[0] && pt.z - safeOrigin.z <= z[1]
                            ));
                        }
                    }
                } else {
                    let sx = slice.z - safeOrigin.x;
                    if (sx >= x[0] && sx <= x[1]) {
                        for (let p of slice.camLines) {
                            nextLines.push(...splitByPredicate(p.points, pt =>
                                pt.y + safeOrigin.y >= y[0] && pt.y + safeOrigin.y <= y[1] &&
                                pt.z - safeOrigin.z >= z[0] && pt.z - safeOrigin.z <= z[1]
                            ));
                        }
                    }
                }
                if (nextLines.length) {
                    slice.camLines = nextLines;
                    accept.push(slice);
                }
            }
        }
        return accept;
    };
    return filter;
}

class OpContour extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { color, addSlices, settings, updateToolDiams } = state;

        let conTool = new Tool(settings, op.tool);
        let filter = createFilter(op, settings, settings.origin, op.axis.toLowerCase());
        let toolDiam = this.toolDiam = conTool.fluteDiameter();
        this.toolStep = conTool.getStepSize(op.step);

        updateToolDiams(toolDiam);

        // we need topo for safe travel moves when roughing and outlining
        // not generated when drilling-only. then all z moves use bounds max.
        // also generates x and y contouring when selected
        let topo = this.topo = await Topo({
            // onupdate: (update, msg) => {
            onupdate: (index, total, msg) => {
                progress(index / total, msg);
            },
            ondone: (slices) => {
                slices = filter(slices);
                this.sliceOut = slices;
                addSlices(slices);
                for (let slice of slices) {
                    slice.output()
                        .setLayer(`contour ${op.axis}`, { face: color, line: color })
                        .addPolys(slice.camLines);
                }
            },
            contour: op,
            state
        });

        if (this.debug && topo.coastline) {
            console.log('coastline', topo.coastline);
            const dbs = newSlice(-1);
            const dbo = dbs.output();
            dbo.setLayer("coastline", { line: 0x0000dd }).addPolys(topo.coastline);
            addSlices([ dbs ])
        }

        // computed if set to 0
        this.tolerance = topo.tolerance;
    }

    prepare(ops, progress) {
        let { op, sliceOut, state, toolStep, topo } = this;
        let { settings } = state;
        let { process } = settings;

        let { polyEmit, setContouring, setTolerance, setTool } = ops;
        let { widget, newLayer, zmax } = ops;

        let bounds = widget.getBoundingBox();
        let depthData = [];

        setTool(op.tool, op.rate, process.camFastFeedZ);
        setContouring(true, toolStep * 1.5, topo.coastline);
        setTolerance(this.tolerance);

        let printPoint = newPoint(bounds.min.x, bounds.min.y, zmax);

        for (let slice of sliceOut) {
            // ignore debug slices
            if (!slice.camLines) {
                continue;
            }
            let polys = [], poly;
            slice.camLines.forEach((poly) => {
                poly = poly.clone(true).annotate({ slice: slice.index + 1 });
                polys.push({ first: poly.first(), last: poly.last(), poly: poly });
            });
            depthData.appendAll(polys);
        }

        tip2tipEmit(depthData, printPoint, (el, point) => {
            let poly = el.poly;
            if (poly.last() === point) {
                poly.reverse();
            }
            polyEmit(poly);
            newLayer();
        });
    }
}

export { OpContour };