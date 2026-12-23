/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { generate as Topo } from './topo3.js';
import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { tip2tipEmit } from '../../../../geo/paths.js';

function createFilter(op, origin, axis) {
    // console.log({ origin, axis });
    let ok = () => true;
    let filter = slices => slices;
    let filterString = op.filter?.map(l => l.trim()).join('\n');
    if (filterString) {
        try {
            const obj = eval(`( ${filterString} )`);
            let box = obj?.box;
            let slice_fn = obj?.slices;
            let index = 0;
            const accept = [];
            filter = function (slices) {
                for (let slice of slices.filter(s => s.camLines)) {
                    if (slice_fn && slice_fn(slice, index++)) {
                        accept.push(slice);
                    } else if (box) {
                        // slice.z = x when axis = y
                        // slice.z = y when axis = x
                        let { x, y, z } = box;
                        x = x ?? [ -Infinity, Infinity ];
                        y = y ?? [ -Infinity, Infinity ];
                        z = z ?? [ -Infinity, Infinity ];
                        let ok = false;
                        if (axis === 'x') {
                            let sy = slice.z + origin.y;
                            if (sy >= y[0] && sy <= y[1]) {
                                ok = true;
                                for (let p of slice.camLines) {
                                    p.points = p.points.filter(p =>
                                        p.x - origin.x >= x[0] && p.x - origin.x <= x[1] &&
                                        p.z - origin.z >= z[0] && p.z - origin.z <= z[1]
                                    );
                                }
                            }
                        } else if (axis === 'y') {
                            let sx = slice.z - origin.x;
                            if (sx >= x[0] && sx <= x[1]) {
                                ok = true;
                                for (let p of slice.camLines) {
                                    p.points = p.points.filter(p =>
                                        p.y + origin.y >= y[0] && p.y + origin.y <= y[1] &&
                                        p.z - origin.z >= z[0] && p.z - origin.z <= z[1]
                                    );
                                }
                            }
                        } else if (axis === 'radial') {
                            ok = true;
                            for (let p of slice.camLines) {
                                p.points = p.points.filter(p =>
                                    p.x - origin.x >= x[0] && p.x - origin.x <= x[1] &&
                                    p.y - origin.y >= y[0] && p.y - origin.y <= y[1] &&
                                    p.z - origin.z >= z[0] && p.z - origin.z <= z[1]
                                );
                            }
                        }
                        if (ok) {
                            slice.camLines = slice.camLines.map(p => {
                                if (p.points.length > 1) {
                                    return newPolygon(p.points).setOpen(true);
                                } else {
                                    return undefined;
                                }
                            }).filter(p => p);
                            accept.push(slice);
                        }
                    }
                }
                return accept;
            };
        } catch (e) {
            console.log('filter parse error', e, op.filter);
        }
    }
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
        let filter = createFilter(op, settings.origin, op.axis.toLowerCase());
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

        let isRadial = op.axis.toLowerCase() === 'radial';
        let normalizedShape = (op.shape || 'concentric').toLowerCase();
        let isSpiral = isRadial && normalizedShape === 'spiral';

        setTool(op.tool, op.rate, process.camFastFeedZ);
        // Radial contouring benefits from allowing contouring step-moves up to tool diameter locally
        setContouring(true, isRadial ? Math.max(toolStep * 1.5, this.toolDiam) : toolStep * 1.5, topo.coastline);
        setTolerance(this.tolerance);

        let printPoint = newPoint(bounds.min.x, bounds.min.y, zmax);

        const sliceToPolys = (slice) => {
            let polys = [];
            slice.camLines.forEach((poly) => {
                poly = poly.clone(true).annotate({ slice: slice.index + 1 });
                polys.push({ first: poly.first(), last: poly.last(), poly: poly });
            });
            return polys;
        };

        const emitSegment = (el, point) => {
            let poly = el.poly;
            if (poly.isClosed()) {
                // Close concentric loops explicitly as open polylines so prepare.js needs no changes
                poly.setCounterClockwise();
                let closest = poly.findClosestPointTo(printPoint);
                let startIdx = closest?.index ?? 0;
                let closedPts = [
                    ...poly.points.slice(startIdx),
                    ...poly.points.slice(0, startIdx),
                    poly.points[startIdx].clone()
                ];
                let loopPoly = newPolygon(closedPts).setOpen();
                printPoint = polyEmit(loopPoly) || printPoint;
            } else {
                if (poly.last() === point) {
                    poly.reverse();
                }
                printPoint = polyEmit(poly) || printPoint;
            }
            newLayer();
        };

        if (isSpiral) {
            // Stitch per-revolution spiral preview slices sharing `spiralId` back into continuous paths
            let groups = new Map();
            for (let slice of sliceOut) {
                if (!slice.camLines) continue;
                for (let poly of slice.camLines) {
                    let id = poly.spiralId ?? 0;
                    if (!groups.has(id)) groups.set(id, []);
                    groups.get(id).push(poly);
                }
            }
            let mergedPolys = [];
            for (let [ id, polys ] of groups.entries()) {
                let mergedPoints = [];
                for (let poly of polys) {
                    for (let pt of poly.points) {
                        if (mergedPoints.length > 0 && mergedPoints[mergedPoints.length - 1].distTo2D(pt) < 0.0001) {
                            continue;
                        }
                        mergedPoints.push(pt);
                    }
                }
                if (mergedPoints.length > 1) {
                    let mergedPoly = newPolygon(mergedPoints).setOpen();
                    mergedPoly.spiralId = id;
                    mergedPolys.push({ first: mergedPoly.first(), last: mergedPoly.last(), poly: mergedPoly });
                }
            }
            tip2tipEmit(mergedPolys, printPoint, emitSegment);
        } else if (isRadial) {
            // Emit concentric radial rings slice-by-slice (inside-to-outside)
            for (let slice of sliceOut) {
                if (!slice.camLines) continue;
                printPoint = tip2tipEmit(sliceToPolys(slice), printPoint, emitSegment);
            }
        } else {
            for (let slice of sliceOut) {
                // ignore debug slices
                if (!slice.camLines) {
                    continue;
                }
                depthData.appendAll(sliceToPolys(slice));
            }
            tip2tipEmit(depthData, printPoint, emitSegment);
        }
    }
}

export { OpContour };