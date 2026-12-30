/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

// todo: surface offset pattern
// todo: trace dogbones, merge overlap

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { newSlice } from '../../../core/slice.js';
import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { polygons as POLY } from '../../../../geo/polygons.js';
import { util as base_util } from '../../../../geo/base.js';
import { tip2tipJoin } from '../../../../geo/paths.js';
import { CAM } from './init-work.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const clib = self.ClipperLib;
const ctyp = clib.ClipType;
const ptyp = clib.PolyType;
const cfil = clib.PolyFillType;
const ts_eps = 0.01;
const linearClearWallGap = 0.05;
const linearClearWallGapToolFactor = 0.05;
// TODO: bound accumulated 3D deviation before merging; slope comparisons can flatten curves.
const surfaceSlopeMerge = false;
const surfaceSlopeMergeEps = 0.01;
const surfaceSlopeMergeFlatEps = 0.05;
const surfaceSlopeMergeColinearEps = 0.01;
const surfaceSlopeMergePointEps = 0.00001;

class OpArea extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { direction, down, expand, flats, flatOff, follow } = op;
        let { mode, outline, over, rename, smooth, tool } = op;
        let { addSlices, axisIndex, color, cutTabs, settings } = state;
        let { shadowAt, setToolDiam, tabs, widget, workarea } = state;

        let areaTool = new Tool(settings, tool);
        let smoothVal = (smooth ?? 0) / 10;
        let toolDiam = areaTool.fluteDiameter();
        let toolOver = this.toolOver = areaTool.getStepSize(over);
        let zTop = workarea.top_z;
        let zBottom = workarea.bottom_z;
        let shadowBase = state.shadow.base;
        let thruHoles = state.shadow.holes;
        let roundSharps = settings.process.camRoundCorners;

        // get these once and re-use for each area
        let vertices = mode === 'surface' ?
            widget.getGeoVertices({ unroll: true, translate: true }) :
            undefined;

        if (vertices && tabs?.length) {
            // Include tab tops in terrain so tool collision protects the full footprint.
            let tabVertices = [];
            for (let tab of tabs) {
                for (let triangle of tab.poly.earcut()) {
                    triangle.setCounterClockwise();
                    for (let point of triangle.points) {
                        tabVertices.push(point.x, point.y, tab.top);
                    }
                }
            }
            let terrain = new Float32Array(vertices.length + tabVertices.length);
            terrain.set(vertices);
            terrain.set(tabVertices, vertices.length);
            vertices = terrain;
        }

        // also updates tab offsets
        setToolDiam(toolDiam);

        // selected area polygons: surfaces and edges
        let { devel, edgeangle } = settings.controller;
        let polys = [];
        let stack = [];
        let surfaces = this.surfaces = [];
        let areas = this.areas = [ stack ];
        let aminz = Infinity;

        function newArea() {
            if (stack.length) {
                stack = [];
                areas.push(stack);
            }
        }

        function newLayer(z) {
            stack.push(newSlice(z));
            return stack.peek();
        }

        // gather area selections
        if (!op.shadow)
        for (let arr of (op.areas[widget.id] ?? [])) {
            let poly = newPolygon().fromArray(arr);
            aminz = Math.min(aminz, poly.minZ());
            polys.push(poly);
            // user-selected traces are not rotated
            // those based on shadow (outline, rough) are
            if (!op.rotated && axisIndex) {
                // traces come from unrotatead widget edges
                poly.applyRotations(axisIndex);
            }
        }

        // connect open poly edge segments into closed loops (when possible)
        // surface and edge selections produce open polygons by default
        polys = POLY.reconnect(polys, false);
        polys = [ ...polys.filter(p => p.isOpen()), ...POLY.nest(polys.filter(p => p.isClosed())) ];

        // gather surface selections per connected seed so pockets at different Z heights stay separate
        if (!op.shadow) {
            let seedFaces = op.surfaces?.[widget.id] ?? [];
            if (seedFaces.length) {
                let vert = widget.getGeoVertices({ unroll: true, translate: true }).map(v => v.round(4));
                let followRadians = (follow ?? edgeangle ?? 5) * DEG2RAD;
                let visitedFaces = new Set();
                let surfacePolys = [];
                for (let seedFace of seedFaces) {
                    // Skip seeds already absorbed by an earlier connected surface flood-fill
                    if (visitedFaces.has(seedFace)) {
                        continue;
                    }
                    let groupFaces = CAM.surface_find(widget, [ seedFace ], followRadians);
                    let uniqueFaces = [];
                    for (let face of groupFaces) {
                        if (!visitedFaces.has(face)) {
                            visitedFaces.add(face);
                            uniqueFaces.push(face);
                        }
                    }
                    let facePolys = [];
                    for (let face of uniqueFaces) {
                        let i = face * 9;
                        facePolys.push(newPolygon()
                            .add(vert[i++], vert[i++], vert[i++])
                            .add(vert[i++], vert[i++], vert[i++])
                            .add(vert[i++], vert[i++], vert[i++])
                        );
                    }
                    // Reject only degenerate zero-area triangles (e.g. vertical wall slivers) before unioning
                    // and before computing group Z bounds so tiny valid corner facets stay intact to bridge
                    // adjacent faces without vertical slivers pulling the pocket floor Z downward.
                    facePolys = facePolys.filter(facePoly => facePoly.area() > 1e-6);
                    if (!facePolys.length) {
                        continue;
                    }
                    let groupMinZ = Infinity;
                    let groupMaxZ = -Infinity;
                    for (let facePoly of facePolys) {
                        for (let pt of facePoly.points) {
                            if (pt.z < groupMinZ) groupMinZ = pt.z;
                            if (pt.z > groupMaxZ) groupMaxZ = pt.z;
                        }
                    }
                    if (Number.isFinite(groupMinZ)) {
                        aminz = Math.min(aminz, groupMinZ);
                    }
                    // Union triangles belonging to this connected surface and stamp its own floor/ceiling Z bounds
                    let groupPolys = POLY.union(facePolys, 0.001, true);
                    if (Number.isFinite(groupMinZ)) {
                        POLY.setZ(groupPolys, groupMinZ);
                    }
                    for (let groupPoly of groupPolys) {
                        groupPoly._fromSurface = true;
                        if (Number.isFinite(groupMaxZ)) {
                            groupPoly._surfaceMaxZ = groupMaxZ;
                        }
                    }
                    surfacePolys.push(...groupPolys);
                }
                if (surfacePolys.length) {
                    if (mode === 'surface') {
                        // Keep 3D contour mode unioned in XY so drop-cutting spans seamlessly across adjacent patches
                        let mergedSurfaces = POLY.union(surfacePolys, 0.001, true);
                        if (Number.isFinite(aminz)) {
                            POLY.setZ(mergedSurfaces, aminz);
                        }
                        for (let surfacePoly of mergedSurfaces) {
                            surfacePoly._fromSurface = true;
                        }
                        polys.push(...mergedSurfaces);
                    } else {
                        // Merge only coplanar/matching-Z surface regions so pockets at different heights remain separate
                        polys.push(...unionPolysByZ(surfacePolys, 0.001));
                    }
                }
            }
        }

        // use part shadow instead of areas or surfaces
        if (op.shadow) {
            polys.push(...shadowBase.clone(true));
        }

        // smoothing for jaggies usually caused by vertical walls
        if (smoothVal) {
            let open = polys.filter(p => p.isOpen());
            let closed = polys.filter(p => p.isClosed())
                .map(poly => {
                    let polyMinZ = poly.minZ();
                    let smoothed = POLY.offset(POLY.offset([ poly ], smoothVal), -smoothVal);
                    // Preserve each polygon's own finite Z (avoiding Infinity on empty/invalid polys).
                    if (Number.isFinite(polyMinZ)) {
                        POLY.setZ(smoothed, polyMinZ);
                    }
                    if (poly._fromSurface) {
                        for (let smoothedPoly of smoothed) {
                            smoothedPoly._fromSurface = true;
                            smoothedPoly._surfaceMaxZ = poly._surfaceMaxZ;
                        }
                    }
                    return smoothed;
                }).flat();
            polys = [ ...open, ...closed ];
        }

        // expand selections (flattens z variable polys)
        if (Math.abs(expand) > 0) {
            let open = polys.filter(p => p.isOpen());
            let expandedPolys = [];
            for (let poly of polys.filter(p => !p.open)) {
                let polyMinZ = poly.minZ();
                let expanded = POLY.expand([ poly ], expand);
                if (expanded) {
                    let flatExpanded = expanded.flat().filter(Boolean);
                    if (Number.isFinite(polyMinZ)) {
                        POLY.setZ(flatExpanded, polyMinZ);
                    }
                    if (poly._fromSurface) {
                        for (let expandedPoly of flatExpanded) {
                            expandedPoly._fromSurface = true;
                            expandedPoly._surfaceMaxZ = poly._surfaceMaxZ;
                        }
                    }
                    expandedPolys.push(...flatExpanded);
                }
            }
            // re-merge after expansion in case it produces overlap, keeping distinct surface Z heights separate outside contour mode
            let mergedExpanded = mode === 'surface'
                ? POLY.union(expandedPolys, 0.00001, true)
                : unionPolysByZ(expandedPolys, 0.00001);
            polys = [ ...open, ...mergedExpanded ];
        }

        // filter out invalid polys
        polys = polys.filter(p => p && p.length >= (p.isOpen() && mode === 'trace' ? 2 : 3));

        // process each area separately
        let proc = 0;
        let pinc = 1 / polys.length;
        for (let area of polys) {
            let bounds = area.getBounds3D();
            let ts_off = toolDiam / 2 + (op.leave_xy ?? 0) + ts_eps;
            let offopt = {
                arc: 250,
                join: roundSharps ? ClipperLib.JoinType.jtRound : undefined,
                clean: true,
                simple: false,
                cleanDist: 10,
                minArea: 0.01,
            };

            if (outline) {
                // remove inner voids when processing outline only
                area.inner = undefined;
            }

            newLayer().output()
                .setLayer("area", { line: 0xff8800 }, false)
                .addPolys([ area ]);

            newArea();

            if (mode === 'clear') {
                let zMov = flatOff ?? 0;
                const fromSurface = Boolean(area._fromSurface);
                const areaMinZ = bounds.min.z;
                let zs;
                if (flats) {
                    zs = flats.filter(z => z <= zTop && z >= zBottom).map(v => v + zMov);
                } else if (fromSurface) {
                    // For surface-selected pockets, stop at this pocket's own floor Z clamped to [zBottom, zTop]
                    // and skip pockets sitting strictly above zTop (e.g. excluded by ov_topz).
                    if (!Number.isFinite(areaMinZ) || areaMinZ > zTop + 1e-5) {
                        zs = [];
                    } else {
                        let zTarget = Math.max(zBottom, Math.min(zTop, areaMinZ));
                        if (down) {
                            if (zTop - zTarget > 1e-5) {
                                zs = base_util.lerp(zTop, zTarget, down);
                                // Snap final pass to exact zTarget to eliminate floating-point drift from lerp
                                if (zs.length) {
                                    zs[zs.length - 1] = zTarget;
                                }
                            } else {
                                // Emit a single facing pass when the pocket floor coincides with zTop
                                zs = [ zTarget ];
                            }
                        } else {
                            zs = [ zTarget ];
                        }
                    }
                } else {
                    zs = down ? base_util.lerp(zTop, zBottom, down) : [ bounds.min.z ];
                }
                let zroc = 0;
                let zinc = 1 / zs.length;
                let lzo;

                if (!zs.length) {
                    proc += pinc;
                    progress(proc, 'clear');
                    continue;
                }

                outer: for (;;)
                for (let z of zs) {
                    let slice = newLayer(z);
                    let layers = slice.output();
                    let shadow = await shadowAt(z + 0.01);
                    let tool_shadow = [
                        ...POLY.offset(shadow, [  ts_off ], { count: 1, z, ...offopt }),
                        ...POLY.offset(shadow, [ -ts_off ], { count: 1, z, ...offopt }),
                    ];
                    // for roughing/outline backward compatability
                    if (op.omitthru) {
                        shadow = omitMatching(shadow, thruHoles);
                    }
                    // progressive offset of polygons inside area clipped to the shadow
                    let outs = [];
                    let clip = [];
                    let firstOff = -(toolDiam / 2 + (op.leave_xy ?? 0));
                    // remove shadow from area
                    if (op.ignore) {
                        clip = [ area ];
                    } else {
                        POLY.subtract([ area ], shadow, clip, undefined, undefined, 0);
                    }
                    if (op.clearing === 'linear') {
                        let perimeter = outs;
                        POLY.offset(clip, [ firstOff ], {
                            count: 1, outs: perimeter, flat: true, z: z - zMov, ...offopt
                        });
                        if (!op.walls && perimeter.length) {
                            let fillArea = [],
                                fillGap = Math.max(linearClearWallGap, toolDiam * linearClearWallGapToolFactor);
                            POLY.offset(perimeter, [ -fillGap ], {
                                count: 1, outs: fillArea, flat: true, z: z - zMov, ...offopt
                            });
                            let fill = linearClear(fillArea, toolOver, toolDiam);
                            let linearClearRoute = {
                                boundary: fillArea,
                                tolerance: fillGap * 1.1
                            };
                            perimeter.forEach(poly => poly.linearClearRoute = linearClearRoute);
                            fill.forEach(poly => poly.linearClearRoute = linearClearRoute);
                            alignPerimeterToFill(perimeter, fill);
                            outs.push(...fill);
                        }
                    } else {
                        //generate offsets to use
                        let offsets = [ firstOff ];
                        //if we need a finish cut, add it
                        let finish_cut = op.finish_cut ?? 0;
                        if (finish_cut != 0) { //todo: this should check for camInnerFirst and warn if it is not true
                            offsets.push(-finish_cut);
                        }
                        //everything else uses the tool stepover
                        offsets.push(-toolOver);
                        //actually offset the walls inwards
                        POLY.offset(clip, offsets, {
                            count: op.walls ? 1 : (op.steps ?? 999), outs, flat: true, z: z - zMov, ...offopt
                        });
                    }
                    // if we see no offsets, re-check the mesh bottom Z then exit
                    if (outs.length === 0) {
                        if (!fromSurface && bounds && lzo > bounds.min.z && Math.abs(z - bounds.min.z) > 1e-6) {
                            // try a bottom layer matching bottom of selection
                            zs = [ bounds.min.z ];
                            bounds = undefined;
                            continue outer;
                        }
                        // terminate z descent when no further output possible
                        break outer;
                    }
                    // support legacy outline features
                    if (op.omitouter) {
                        outs = omitOuter(outs);
                    } else if (op.omitinner) {
                        outs = omitInner(outs);
                    }
                    // cut tabs when present
                    if (tabs.length) outs = cutTabs(tabs, outs);
                    // for roughing backward compatability
                    if (op.leave_z) {
                        for (let out of outs)
                            for (let p of out.points)
                                p.z += op.leave_z;
                    }
                    // add tabs to travel boundaries
                    if (tabs.length) {
                        let tab_shadows = tabs.filter(t => t.top >= z).map(t => t.poly);
                        if (tab_shadows) tool_shadow.push(...tab_shadows);
                    }
                    POLY.setWinding(outs.filter(poly => !poly.isOpen()), direction === 'climb');
                    // store travel boundary that triggers up and over moves
                    slice.tool_shadow = [ area, ...shadow, ...tool_shadow ];
                    slice.camLines = outs;
                    zroc += zinc;
                    lzo = z;
                    progress(proc + (pinc * zroc), 'clear');
                    if (devel) layers
                        .setLayer("base", { line: 0xff0000 }, false)
                        .addPolys(shadowBase)
                        .setLayer("shadow", { line: 0x00ff00 }, false)
                        .addPolys(shadow)
                        .setLayer("tool shadow", { line: 0x44ff88 }, false)
                        .addPolys(tool_shadow);
                    layers
                        .setLayer(rename ?? "clear", { line: color }, false)
                        .addPolys(outs);
                    // of the last output still cuts, we need an escape
                    if (z === zs.peek()) {
                        break outer;
                    }
                }
                proc += pinc;
                progress(proc, 'clear');
            } else
            if (mode === 'trace') {
                let { tr_over, tr_offz, tr_type  } = op;
                let zs = down ? base_util.lerp(zTop, op.thru ? zBottom : Math.max(zBottom, area.minZ()), down) : [ bounds.min.z ];
                let zroc = 0;
                let zinc = 1 / zs.length;
                if (tr_offz) zs = zs.map(z => z - tr_offz);
                for (let z of zs) {
                    let slice = newLayer(z);
                    let layers = slice.output();
                    let shadow = op.base ? state.shadow.base : await shadowAt(z);
                    let outs = [];
                    if (tr_type === 'none') {
                        // todo: move this out of the zs loop and only setZ when needed
                        area = area.clone(true);
                        outs = [ zs.length > 1 || op.thru ? area.setZ(z) : clampZ(area, zTop, zBottom) ];
                    } else {
                        // drape is legacy outline
                        let offit = op.drape ? shadow : [ area ];
                        if (op.omitthru && op.drape) {
                            offit = omitMatching(offit, thruHoles);
                        }
                        // todo: move this out of the zs loop
                        let stepping = tr_type === 'inside' ?
                            ( tr_over ? -tr_over : [ -toolDiam / 2, -toolOver ] ) :
                            ( tr_over ? tr_over : [ toolDiam / 2, toolOver ] );
                        POLY.offset(offit, stepping, {
                            count: op.steps ?? 1, outs, flat: true, z, minArea: 0, open: true
                        });
                    }
                    if (outs.length === 0 && !op.drape) {
                        // terminate z descent when no further output possible
                        break;
                    }
                    // add dogbones when specified
                    if (op.dogbones) outs.forEach(out => out.addDogbones(toolDiam / 5, op.revbones));
                    // support legacy outline features
                    if (op.omitouter) {
                        outs = omitOuter(outs);
                    } else if (op.omitinner) {
                        outs = omitInner(outs);
                    }
                    // cut tabs when present
                    if (tabs.length) outs = cutTabs(tabs, outs);
                    slice.camLines = outs;
                    POLY.setWinding(outs, direction === 'climb');
                    // store travel boundary that triggers up and over moves
                    let tool_shadow = slice.tool_shadow = shadow.clone(true);
                    if (area.isOpen()) {
                        tool_shadow.push(...outs[0].clone().setZ(z).offset_open(toolDiam / 2, 'round'));
                    } else {
                        tool_shadow.push(
                            area,
                            ...POLY.offset(shadow, [  ts_off ], { count: 1, z, ...offopt }),
                            ...POLY.offset(shadow, [ -ts_off ], { count: 1, z, ...offopt }),
                        );
                    }
                    // add tabs to travel boundaries
                    if (tabs) {
                        let tab_shadows = tabs.filter(t => t.top >= z).map(t => t.poly);
                        if (tab_shadows) slice.tool_shadow.push(...tab_shadows);
                    }
                    zroc += zinc;
                    progress(proc + (pinc * zroc), 'trace');
                    if (devel) layers
                        .setLayer("base", { line: 0xff0000 }, false)
                        .addPolys(shadowBase)
                        .setLayer("shadow", { line: 0x00ff00 }, false)
                        .addPolys(shadow)
                        .setLayer("tool shadow", { line: 0x44ff88 }, false)
                        .addPolys(tool_shadow);
                    layers
                        .setLayer(rename ?? "trace", { line: color }, false)
                        .addPolys(outs);
                }
                proc += pinc;
                progress(proc, 'trace');
                // legacy outline early termination b/c use of
                // shadow will cause duplicate output with area
                if (tr_type === 'outside' && op.drape) {
                    break;
                }
            } else
            if (mode === 'surface') {
                let { sr_type, sr_angle, sr_alter, sr_slope_min, sr_slope_max, tolerance } = op;

                let resolution = tolerance || 0.05;
                let raster = await self.get_raster_gpu({ mode: "tracing", resolution });
                let surface = [];
                let paths = [];

                // prepare paths
                if (sr_type === 'linear') {
                    // scan the area bounding box with rays at defined angle
                    let scan = scanBoxAtAngle(bounds, sr_angle * DEG2RAD, toolOver);
                    let lines = scan.map(line => {
                        let { a, b } = line;
                        return [ newPoint(a.x, a.y, 0).toClipper(), newPoint(b.x, b.y, 0).toClipper() ]
                    });
                    // use clipper to clip lines to the area polygon
                    let clip = new clib.Clipper();
                    let ctre = new clib.PolyTree();
                    clip.AddPaths(lines, ptyp.ptSubject, false);
                    clip.AddPaths(POLY.toClipper([ area ]), ptyp.ptClip, true);
                    if (clip.Execute(ctyp.ctIntersection, ctre, cfil.pftNonZero, cfil.pftEvenOdd)) {
                        for (let node of ctre.m_AllPolys) {
                            paths.push(POLY.fromClipperNode(node, 0));
                        }
                    }
                    // in surfacing mode, direction is simply reversal
                    if (direction === 'climb') {
                        paths.forEach(path => path.reverse());
                    }
                    // optional alternating paths
                    if (paths.length && sr_alter) {
                        paths = tip2tipJoin(paths, paths[0].first(), toolOver * 10);
                    }
                } else
                if (sr_type === 'offset') {
                    // progressive inset from perimeter
                    POLY.offset([ area ], [ -toolDiam / 2, -toolOver ], {
                        count: 999, outs: paths, flat: true, z: 0, minArea: 0
                    });
                    paths.forEach(poly => poly.isClosed() && poly.push(poly.first()));
                    POLY.setWinding(paths.filter(p => p.isClosed()), direction === 'climb');
                }

                // retain the selected boundary for safe travel routing
                let coastPaths = POLY.flatten([ area ]).map(poly => {
                    let points = [ ...poly.points, poly.first() ];
                    return points.map(p => [ p.x, p.y ]).flat().toFloat32();
                });

                // convert resulting poly lines to raster float32 array groups
                paths = paths.map(poly => poly.points.map(p => [ p.x, p.y ]).flat().toFloat32());

                // prepare tool mesh points
                let toolBounds = new THREE.Box3()
                    .expandByPoint({ x: -toolDiam/2, y: -toolDiam/2, z: 0 })
                    .expandByPoint({ x: toolDiam/2, y: toolDiam/2, z: 0 });
                let toolPos = areaTool.generateProfile(resolution).profile.slice();
                for (let i=0; i<toolPos.length; i+= 3) {
                    toolBounds.expandByPoint({ x: toolPos[i], y: toolPos[i+1], z: toolPos[i+2] });
                }
                let toolData = { positions: toolPos, bounds: toolBounds };

                // prepare terrain and raster paths over terrain
                let wbounds = bounds.clone().expandByVector({ x: toolDiam/2, y: toolDiam/2, z: 0 });
                wbounds.min.z = zBottom;
                wbounds.max.z = zTop;
                // Tab tops are already in the terrain. Distant tabs must not
                // enlarge the XY grid beyond the area and its tool margin.
                for (let tab of tabs ?? []) {
                    wbounds.min.z = Math.min(wbounds.min.z, tab.top);
                    wbounds.max.z = Math.max(wbounds.max.z, tab.top);
                }
                await raster.loadTool({
                    sparseData: toolData
                });
                await raster.loadTerrain({
                    triangles: vertices,
                    boundsOverride: wbounds
                });
                if (paths.length === 0) {
                    // skip raster if no output generated
                    continue;
                }
                let zFloor = zBottom - 1;
                let output = await raster.generateToolpaths({
                    paths,
                    step: toolOver / 2,
                    zFloor,
                    onProgress: pct => progress(proc + (pinc * (pct/100)))
                });
                let coastOutput = await raster.generateToolpaths({
                    paths: coastPaths,
                    step: toolOver / 2,
                    zFloor
                });
                raster.terminate();

                let slopeMin = sr_slope_min ?? 0;
                let slopeMax = sr_slope_max ?? 90;
                output.paths = filterSlopePaths(output.paths, slopeMin, slopeMax, toolDiam/2, zFloor);

                // convert terrain raster output back to open polylines
                // todo: add leave_z support
                for (let path of output.paths) {
                    path = newPolygon().fromArray([1, ...path]);
                    if (op.refine) path.refine(op.refine);
                    surface.push(path);
                    let slice = newLayer();
                    slice.camLines = [ path ];
                    slice.output()
                        .setLayer(rename ?? "linear", { line: color }, false)
                        .addPolys([ path ]);
                }

                // output this surface
                surface.coastline = coastOutput.paths.map(path => {
                    let poly = newPolygon().fromArray([ 0, ...path ]);
                    if (poly.length > 1 && poly.first().isEqual2D(poly.last())) {
                        poly.points.pop();
                    }
                    return poly;
                }).filter(poly => poly.points.every(point => point.z > zFloor + 0.00001));
                surfaces.push(surface);

                proc += pinc;
                progress(proc);
            }
        }
        // filter out empty slices
        this.areas = areas = areas.map(area => {
            return area.filter(slice => slice.camLines && slice.camLines.length);
        }).filter(a => a.length);

        // only render slices containing ares to mill
        addSlices(areas.flat().filter(s => s.camLines && s.camLines.length));
    }

    prepare(ops, progress) {
        let { op, state, areas, surfaces, toolOver } = this;
        let { newLayer, pocket, polyEmit, printPoint, tip2tipEmit } = ops;
        let { setContouring, setNextIsMove } = ops;
        let { process } = state.settings;

        // process surface paths
        if (surfaces.length) {
            for (let surfaceIdx = 0; surfaceIdx < surfaces.length; surfaceIdx++) {
                let surface = surfaces[surfaceIdx];
                setContouring(true, toolOver * 2, surface.coastline);
                for (let polyIdx = 0; polyIdx < surface.length; polyIdx++) {
                    let poly = surface[polyIdx];
                    // Force a clearance retract when transitioning between separate selected 3D surfaces.
                    setNextIsMove(surfaceIdx > 0 && polyIdx === 0);
                    printPoint = polyEmit(poly);
                    newLayer();
                }
            }
            setContouring(false);
            // skip areas when processing surfaces
            return;
        }

        // process areas as pockets
        let areaIndex = 0;
        while (areas?.length) {
            let min = {
                dist: Infinity,
                area: undefined,
                point: undefined
            };

            let candidates = [];
            for (let area of areas.filter(p => !p.used)) {
                // skip devel / debug only areas
                let topPolys = area[0].camLines;
                if (!topPolys) continue;
                // select poly with largest area
                let poly = topPolys.slice().sort((a,b) => b.area() - a.area())[0];
                if (!poly) continue;
                candidates.push({
                    area,
                    poly,
                    floorZ: getAreaFloorZ(area),
                });
            }

            if (!candidates.length) {
                break;
            }

            // Machine higher-floor pockets before deeper ones so upper shelves/counterbores
            // clear before lower cavities; tie-break by 2D distance within the same elevation tier.
            let maxFloorZ = -Infinity;
            for (let candidate of candidates) {
                if (candidate.floorZ !== undefined && candidate.floorZ > maxFloorZ) {
                    maxFloorZ = candidate.floorZ;
                }
            }
            let eligible = Number.isFinite(maxFloorZ)
                ? candidates.filter(candidate => candidate.floorZ !== undefined && candidate.floorZ >= maxFloorZ - 1e-3)
                : candidates;

            for (let candidate of eligible) {
                // compute move distance to top poly for efficient routing
                let find = candidate.poly.findClosestPointTo(printPoint);
                if (find.distance < min.dist) {
                    min.area = candidate.area;
                    min.dist = find.distance;
                    min.point = find.point;
                }
            }

            // if we have a next-closest top poly, pocket that
            if (min.area) {
                min.area.used = true;
                printPoint = min.point;
                // Force a clearance retract whenever transitioning between separate selected areas/pockets.
                if (areaIndex++ > 0) {
                    setNextIsMove?.(true);
                }
                pocket({
                    cutdir: op.ov_conv,
                    depthFirst: process.camDepthFirst,
                    easeDown: op.down && process.easeDown ? op.down : 0,
                    outline: op.drape || op.mode === 'trace',
                    progress: (n,m) => progress(n/m, "area"),
                    slices: min.area.filter(slice => slice.camLines)
                });
            } else {
                break;
            }
        }
    }
}

function linearClear(polys, spacing, toolDiam) {
    if (!(polys && polys.length)) {
        return [];
    }

    let best;
    for (let angle of [ 0, 90, 45, -45, 30, -30, 60, -60 ]) {
        let points = [];
        POLY.fillArea(polys, angle, spacing, points, toolDiam);
        let lines = pointPairsToLines(points);
        if (!lines.length) {
            continue;
        }
        let score = scoreLinearClear(lines);
        if (!best || score > best.score) {
            best = { angle, lines, score };
        }
    }

    return best ? routeLinearLines(best.lines) : [];
}

function alignPerimeterToFill(perimeter, fill) {
    let start = fill?.[0]?.first();
    if (!start) {
        return;
    }

    let closest;
    for (let poly of perimeter) {
        if (poly.isOpen()) {
            continue;
        }
        let find = poly.findClosestPointTo(start);
        if (!closest || find.distance < closest.distance) {
            closest = find;
        }
    }

    if (!(closest && closest.index)) {
        return;
    }

    let poly = closest.poly;
    poly.points = [
        ...poly.points.slice(closest.index),
        ...poly.points.slice(0, closest.index)
    ];
}

function pointPairsToLines(points) {
    let lines = [];
    for (let i = 0; i < points.length; i += 2) {
        let p1 = points[i],
            p2 = points[i + 1];
        if (p1 && p2) {
            lines.push({ p1, p2, len: p1.distTo2D(p2) });
        }
    }
    return lines;
}

function scoreLinearClear(lines) {
    let cut = 0,
        travel = 0,
        last;

    for (let line of lines) {
        cut += line.len;
        if (last) {
            travel += Math.min(last.distTo2D(line.p1), last.distTo2D(line.p2));
        }
        last = line.p2;
    }

    return (cut / lines.length) - (travel / lines.length) * 0.5;
}

function routeLinearLines(lines) {
    let routed = [],
        last;

    while (lines.length) {
        let best,
            bestIndex = 0,
            bestReverse = false,
            bestDist = Infinity;

        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            if (!last) {
                best = line;
                bestIndex = i;
                break;
            }
            let d1 = last.distTo2D(line.p1),
                d2 = last.distTo2D(line.p2);
            if (d1 < bestDist) {
                best = line;
                bestIndex = i;
                bestReverse = false;
                bestDist = d1;
            }
            if (d2 < bestDist) {
                best = line;
                bestIndex = i;
                bestReverse = true;
                bestDist = d2;
            }
        }

        lines.splice(bestIndex, 1);
        let points = bestReverse ? [ best.p2, best.p1 ] : [ best.p1, best.p2 ];
        last = points[1];
        routed.push(newPolygon().setOpen().addPoints(points));
    }

    return routed;
}

function filterSlopePaths(paths, min, max, minRunLength = 0, zFloor) {
    min = Math.max(0, Math.min(90, min));
    max = Math.max(0, Math.min(90, max));
    if (min > max) {
        let swap = min;
        min = max;
        max = swap;
    }
    if (!surfaceSlopeMerge && min <= 0 && max >= 90) {
        return paths;
    }

    const out = [];
    const eps = 0.00001;
    const avoidVoid = max < 90;
    for (let path of paths) {
        let run;
        let lastAngle;
        let resumeZ;
        for (let i = 3; i < path.length; i += 3) {
            let x0 = path[i - 3],
                y0 = path[i - 2],
                z0 = path[i - 1],
                x1 = path[i],
                y1 = path[i + 1],
                z1 = path[i + 2],
                dxy = Math.hypot(x1 - x0, y1 - y0),
                dz = z1 - z0,
                angle = Math.atan2(Math.abs(dz), dxy) * RAD2DEG,
                signedAngle = normalizeSlopeAngle(Math.atan2(dz, dxy) * RAD2DEG);

            if (resumeZ !== undefined) {
                if (z1 >= resumeZ - eps) {
                    resumeZ = undefined;
                }
                continue;
            }

            if (avoidVoid && (z0 <= zFloor + eps || z1 <= zFloor + eps)) {
                if (run) emitSlopeRun(out, run, minRunLength);
                run = undefined;
                lastAngle = undefined;
                resumeZ = zFloor + 1;
                continue;
            }

            if (run && Math.hypot(dxy, dz) <= surfaceSlopeMergePointEps) {
                run[run.length - 3] = x1;
                run[run.length - 2] = y1;
                run[run.length - 1] = z1;
                continue;
            }

            if (angle + eps >= min && angle - eps <= max) {
                if (!run) {
                    run = [ x0, y0, z0 ];
                } else if (surfaceSlopeMerge && canMergeSlope(run, x1, y1, signedAngle, lastAngle)) {
                    run[run.length - 3] = x1;
                    run[run.length - 2] = y1;
                    run[run.length - 1] = z1;
                    lastAngle = signedAngle;
                    continue;
                }
                run.push(x1, y1, z1);
                lastAngle = signedAngle;
            } else if (run) {
                emitSlopeRun(out, run, minRunLength);
                run = undefined;
                lastAngle = undefined;
            }
            if (dz < 0 && angle > max + eps && reachesVoidFloor(path, i, z0, zFloor, eps)) {
                resumeZ = z0;
            }
        }
        if (run) emitSlopeRun(out, run, minRunLength);
    }
    return out;
}

function reachesVoidFloor(path, start, entryZ, zFloor, eps) {
    for (let i = start; i < path.length; i += 3) {
        let z = path[i + 2];
        if (z <= zFloor + eps) return true;
        if (z >= entryZ - eps) return false;
    }
    return false;
}

function emitSlopeRun(out, run, minRunLength) {
    if (run.length >= 6 && pathLength(run) >= minRunLength) {
        out.push(run);
    }
}

function pathLength(path) {
    let length = 0;
    for (let i = 3; i < path.length; i += 3) {
        length += Math.hypot(path[i] - path[i - 3], path[i + 1] - path[i - 2]);
    }
    return length;
}

function canMergeSlope(run, x1, y1, angle, lastAngle) {
    if (lastAngle === undefined || Math.abs(angle - lastAngle) > surfaceSlopeMergeEps || run.length < 6) {
        return false;
    }
    let i = run.length;
    let x0 = run[i - 6],
        y0 = run[i - 5],
        xm = run[i - 3],
        ym = run[i - 2],
        dx0 = xm - x0,
        dy0 = ym - y0,
        dx1 = x1 - xm,
        dy1 = y1 - ym,
        len = Math.hypot(dx0, dy0) * Math.hypot(dx1, dy1);

    if (len === 0) {
        return false;
    }

    let cross = Math.abs(dx0 * dy1 - dy0 * dx1) / len,
        dot = dx0 * dx1 + dy0 * dy1;
    return dot >= 0 && cross <= surfaceSlopeMergeColinearEps;
}

function normalizeSlopeAngle(angle) {
    return Math.abs(angle) <= surfaceSlopeMergeFlatEps ? 0 : angle;
}

function omitOuter(polys) {
    let inner = [];
    for (let poly of polys) {
        if (poly.inner) inner.push(...poly.inner);
    }
    return inner;
}

function omitInner(polys) {
    for (let poly of polys) {
        poly.inner = undefined;
    }
    return polys;
}

function omitMatching(target, matches) {
    target = target.clone(true);
    for (let poly of target.filter(p => p.inner)) {
        poly.inner = poly.inner.filter(inner => {
            for (let ho of matches) {
                if (inner.isEquivalent(ho)) {
                    return false;
                }
            }
            return true;
        });
    }
    return target;
}

/**
 * Group closed polygons by matching Z elevation (and surface min/max bounds for
 * surface-selected polygons) and union each bucket independently so pockets at
 * different heights never merge in XY.
 *
 * @param {Polygon[]} inputPolys - Closed polygons to merge per elevation bucket
 * @param {number} minArea - Minimum polygon area passed to POLY.union
 * @param {number} [zEps=0.001] - Tolerance for grouping matching Z heights
 * @returns {Polygon[]} Merged polygons with preserved Z and surface metadata
 */
function unionPolysByZ(inputPolys, minArea, zEps = 0.001) {
    let buckets = [];
    for (let poly of inputPolys) {
        if (!poly) {
            continue;
        }
        let fromSurface = Boolean(poly._fromSurface);
        let polyMinZ = poly.minZ();
        let hasFiniteZ = Number.isFinite(polyMinZ);
        let polyMaxZ = poly._surfaceMaxZ ?? (hasFiniteZ ? poly.maxZ() : polyMinZ);

        // Match both minZ and maxZ for surface polygons so a sloped patch cannot
        // merge with a disjoint flat surface that happens to share the same minZ.
        let bucket = buckets.find(existing => {
            if (existing.fromSurface !== fromSurface || existing.hasFiniteZ !== hasFiniteZ) {
                return false;
            }
            if (!hasFiniteZ) {
                return true;
            }
            if (Math.abs(existing.refMinZ - polyMinZ) > zEps) {
                return false;
            }
            if (fromSurface && Math.abs(existing.refMaxZ - polyMaxZ) > zEps) {
                return false;
            }
            return true;
        });

        if (!bucket) {
            bucket = {
                fromSurface,
                hasFiniteZ,
                refMinZ: polyMinZ,
                refMaxZ: polyMaxZ,
                minZ: polyMinZ,
                maxZ: polyMaxZ,
                polys: [],
            };
            buckets.push(bucket);
        } else if (hasFiniteZ) {
            bucket.minZ = Math.min(bucket.minZ, polyMinZ);
            bucket.maxZ = Math.max(bucket.maxZ, polyMaxZ);
        }
        bucket.polys.push(poly);
    }

    let mergedResult = [];
    for (let bucket of buckets) {
        let merged = POLY.union(bucket.polys, minArea, true);
        // Re-stamp bucket Z and surface metadata after Clipper unioning (poly.union stamps only one source Z).
        if (bucket.hasFiniteZ) {
            POLY.setZ(merged, bucket.minZ);
        }
        if (bucket.fromSurface) {
            for (let mergedPoly of merged) {
                mergedPoly._fromSurface = true;
                if (Number.isFinite(bucket.maxZ)) {
                    mergedPoly._surfaceMaxZ = bucket.maxZ;
                }
            }
        }
        mergedResult.push(...merged);
    }
    return mergedResult;
}

/**
 * Find the lowest finite slice Z height within a prepared area slice stack.
 *
 * @param {Slice[]} areaSlices - Slices belonging to a single area/pocket stack
 * @returns {number|undefined} Minimum finite slice Z, or undefined if none present
 */
function getAreaFloorZ(areaSlices) {
    let minFloorZ = Infinity;
    for (let slice of areaSlices) {
        if (Number.isFinite(slice?.z) && slice.z < minFloorZ) {
            minFloorZ = slice.z;
        }
    }
    return Number.isFinite(minFloorZ) ? minFloorZ : undefined;
}

function clampZ(poly, max, min) {
    for (let p of poly.points) {
        if (p.z < min) p.z = min;
        else if (p.z > max) p.z = max;
    }
    if (poly.inner) {
        for (let p of poly.inner) {
            clampZ(p, max, min);
        }
    }
    return poly;
}

// box2: THREE.Box2
// angle: radians (direction of each scan ray)
// step: spacing between parallel rays (world units)
function scanBoxAtAngle(box2, angle, step) {
    const cx = (box2.min.x + box2.max.x) * 0.5;
    const cy = (box2.min.y + box2.max.y) * 0.5;
    const w = box2.max.x - box2.min.x;
    const h = box2.max.y - box2.min.y;

    // ray direction
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);

    // normal between rays (perpendicular to ray dir)
    const nx = -dy;
    const ny = dx;

    // extent of the box along the normal
    const extentN = Math.abs(nx) * w + Math.abs(ny) * h;

    // length of each ray across the box (along ray dir)
    const extentD = Math.abs(dx) * w + Math.abs(dy) * h;

    // how many rays to cover the box; +1 so edges are covered
    const count = Math.max(1, Math.ceil(extentN / step) + 1);

    const halfSpan = step * (count - 1) * 0.5;
    const halfD = extentD * 0.5;
    const rays = [];

    for (let i = 0; i < count; i++) {
        // offset along normal
        const o = -halfSpan + i * step;
        const ox = cx + nx * o;
        const oy = cy + ny * o;

        // segment endpoints for this ray inside (or slightly outside) the box
        const ax = ox - dx * halfD;
        const ay = oy - dy * halfD;
        const bx = ox + dx * halfD;
        const by = oy + dy * halfD;

        rays.push({
            a: new THREE.Vector2(ax, ay),
            b: new THREE.Vector2(bx, by),
        });
    }

    return rays;
}

export { OpArea };
