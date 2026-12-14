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
        let {
          // clipToBottomProfile: when true (set by OpPocket), restricts higher
          // Z slices to the footprint of the pocket bottom profile
          clipToBottomProfile,
          // limitPart: when true, restricts tool motion to stay within outer part footprint
          limitPart,
          // limitPocket: when true, restricts tool motion to stay within selected pocket bounds
          limitPocket,
          // mode: clearing mode ('clear', 'trace', or 'surface')
          mode,
          // outline: when true, ignores interior voids and processes perimeter outline only
          outline,
          // over: tool stepover distance override or fraction of tool diameter
          over,
          // rename: custom layer label or operation name override
          rename,
          // smooth: smoothing factor for polygon contour jaggies
          smooth,
          // tool: tool configuration ID or object
          tool
        } = op;
        let { addSlices, axisIndex, color, cutTabs, settings } = state;
        let { shadowAt, setToolDiam, tabs, widget, workarea } = state;

        let areaTool = new Tool(settings, tool);
        let smoothVal = (smooth ?? 0) / 10;
        let toolDiam = areaTool.fluteDiameter();
        let toolOver = this.toolOver = areaTool.getStepSize(over);
        let zTop = workarea.top_z;
        let zBottom = workarea.bottom_z;
        let shadowBase = state.shadow.base;
        // Outer part shadow profiles (ignoring any interior holes) for part bounds limiting
        let shadowBaseOuter = shadowBase ? shadowBase.map(p => {
            let outer = p.clone(true);
            outer.inner = undefined;
            return outer;
        }) : [];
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

        // gather surface selections
        if (!op.shadow) {
            let vert = widget.getGeoVertices({ unroll: true, translate: true }).map(v => v.round(4));
            let faces = CAM.surface_find(widget, (op.surfaces[widget.id] ?? []), (follow ?? edgeangle ?? 5) * DEG2RAD);
            let fpoly = [];
            for (let face of faces) {
                let i = face * 9;
                fpoly.push(newPolygon()
                    .add(vert[i++], vert[i++], aminz = Math.min(aminz, vert[i++]))
                    .add(vert[i++], vert[i++], aminz = Math.min(aminz, vert[i++]))
                    .add(vert[i++], vert[i++], aminz = Math.min(aminz, vert[i++]))
                );
            }
            // remove invalid edges (eg. when vertical walls are the only selection)
            fpoly = fpoly.filter(p => p.area() > 0.001);

            // add in unioned surface areas
            polys.push(...POLY.setZ(POLY.union(fpoly, 0.00001, true), aminz));
        }

        // use part shadow instead of areas or surfaces
        if (op.shadow) {
            polys.push(...shadowBase.clone(true));
        }

        // smoothing for jaggies usually caused by vertical walls
        if (smoothVal) {
            let open = polys.filter(p => p.isOpen());
            let closed = polys.filter(p => p.isClosed())
                .map(poly => POLY.offset(POLY.offset([ poly ], smoothVal), -smoothVal)).flat();
            POLY.setZ(closed, aminz);
            polys = [ ...open, ...closed ];
        }

        // expand selections (flattens z variable polys)
        if (Math.abs(expand) > 0) {
            let open = polys.filter(p => p.isOpen());
            let nupolys = [];
            for (let p of polys.filter(p => !p.open)) {
                let expanded = POLY.expand([ p ], expand);
                if (expanded) {
                    POLY.setZ(expanded, p.minZ());
                    nupolys.push(...expanded.flat());
                }
            }
            // polys = nupolys;
            // re-merge after expansion in case it produces overlap
            polys = [ ...open, ...POLY.union(nupolys, 0.00001, true) ];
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
                /**
                 * Area Clearing Algorithm Overview:
                 * Generates 2D toolpaths for area, pocket, rough, and flat clearing operations
                 * across a series of Z slice depths.
                 *
                 * The algorithm for this isn't complicated, but there are a few non-obvious bits so
                 * I've done my best to explain it here. The goal is to compute the "allowed" area for
                 * the tool to go, then clear as much of the selected area as we can without leaving
                 * that safe area. What "allowed" means is modified based on the input flags
                 * (limitPocket, limitPart, clipToBottomProfile, ignore, omitthru). This may seem a
                 * little overcomplicated at first: a simpler approach would just be to take the
                 * input pocket, clip it to the walls, then inset it by the tool radius. However,
                 * that approach misses a few important cases: by taking the approach detailed
                 * below, we allow the center of the tool to move outside of the input pocket when
                 * it's safe to do so, which can clear sections narrower than the tool which are
                 * adjacent to empty space.
                 *
                 * This is what happens at each z-slice:
                 *
                 * We start with the area to be cleared. This might just be the selected pocket, or
                 * it might be one profile from a rough operation. It may also have been modified by
                 * a setting like "leave stock xy" by the time we get here.
                 *
                 * First, we offset the area by the tool radius. In most cases, we offset *out*
                 * (expand the area). If we could move the center of the tool around the outer
                 * perimeter of that offset shape, the edge of the tool would trace around the
                 * outside of the desired clearing area. 
                 *
                 * The one exception is when the `limitPocket` flag is set to true. This means that
                 * we should restrict the tool's movement so that it never leaves the input area, so
                 * we *shrink* the area by the tool radius.  If we move the center of the tool
                 * around the perimeter of this inset area, the edge of the tool traces along the
                 * *inside* edge of the desired clearing area. This is effectively a "shortcut" to
                 * limiting the movement of the tool to stay within the pocket. Note that if the
                 * area has sections narrower than the tool diameter, this can result in multiple
                 * disjoint regions to be cleared. For simplicity, I've explained the rest of this
                 * algorithm as if we're left with one contiguous region, but the logic (and code)
                 * work just as well for multiple regions.
                 *
                 * If the `ignore` flag is set, we're done, and move on to generating the clearing
                 * toolpath to clear this entire area. Otherwise, we continue.
                 *
                 * Next, we slice the part at the current working z-height plus a small positive
                 * epsilon. This gives us the boundaries that the tool must stay within. (The
                 * upward shift is to account for any plane surfaces at exactly our current Z; we
                 * can safely move over those). If the `limitPart` flag is set, we also include the
                 * base shadow (the global part outline, shifted up to our current height) as a
                 * "wall" in this computation. We take those walls and *inset* them by the tool
                 * radius, which gives us the safe region that the tool center can occupy without
                 * colliding with any walls (or, if `limitPart` was set, moving outside of the part
                 * boundary). The `omitthru` flag drops any interior contours from the base shadow
                 * (which represent the outlines of holes that extend all the way through the part),
                 * which we can do safely because they don't represent "walls" like the part outline
                 * does.
                 *
                 * Finally, we clip the "desired" region from the first step so that it stays within
                 * the "walls" region from the second step. The result is the region which is both
                 * desired to be cleared and can be safely cleared. If `clipToBottomProfile` is set,
                 * we make one last modification: we look ahead to see what gets cleared at the
                 * lowest level of our cut, then clip the resulting path to that. This is set
                 * implicitly by the `pocket` operation, so that we don't waste time clearing an
                 * expanded version of the profile above what we're ultimately going to want to cut.
                 *
                 * Finally, we pass the generated contour(s) on to toolpath generation, where the
                 * `walls` and `clearing` flags dictate what toolpath is generated.
                 *
                 * All Flags:
                 * - limitPocket: Restricts tool center to remain strictly within selected pocket boundary (insets by tool radius).
                 * - limitPart: Clips toolpath area to stay inside outer part footprint (shadowBaseOuter inset by tool radius).
                 * - clipToBottomProfile: Constrains upper Z slices to the bottom pocket footprint (set by OpPocket).
                 * - ignore: Bypasses shadow wall obstacle subtraction, cutting through interior model walls.
                 * - omitthru: Filters thru-hole shadows so tool motion ignores thru-holes and cuts continuously.
                 * - clearing: 'pocket' for concentric stepover offsets; 'linear' for parallel scanline clearing.
                 * - walls: Restricts output to boundary perimeter passes without inward stepover fill.
                 */
                let zMov = flatOff ?? 0;
                let zs = flats ?
                    flats.filter(z => z <= zTop && z >= zBottom).map(v => v + zMov) :
                    down ? base_util.lerp(zTop, zBottom, down) : [ bounds.min.z ];
                let zroc = 0;
                let zinc = 1 / zs.length;
                let lzo;

                let toolRadius = toolDiam / 2 + (op.leave_xy ?? 0);

                if (!zs.length) break;

                /**
                 * Helper function to compute the clipped area-to-be-machined for a given target Z height.
                 * Applied uniformly across clearing operations (pocket, rough, flats).
                 *
                 * @param {Polygon} targetArea - 2D/3D polygon representing the target boundary selection
                 * @param {number} targetZ - target Z plane height for slicing and clipping
                 * @returns {Promise<Polygon[]>} clipped clearable toolpath boundary polygons at targetZ
                 */
                async function computeAreaToBeMachined(targetArea, targetZ) {
                    let expandedArea;
                    if (op.limitPocket) {
                        // Limit the whole tool to stay within selected pocket bounds: inset pocket boundary by tool radius
                        expandedArea = POLY.offset([ targetArea ], -toolRadius, { z: targetZ, ...offopt });
                    } else {
                        // Expand selected area by tool radius to allow tool center to extend into open air boundaries
                        expandedArea = POLY.offset([ targetArea ], toolRadius, { z: targetZ, ...offopt });

                        if (op.limitPart && shadowBaseOuter && shadowBaseOuter.length) {
                            // Limit tool to stay within part bounds: trim to outer part footprint (shadowBaseOuter) inset by tool radius
                            let partLimit = POLY.offset(shadowBaseOuter.map(p => p.clone(true)), -toolRadius, { z: targetZ, ...offopt });
                            expandedArea = POLY.trimTo(expandedArea, partLimit) || [];
                        }
                    }

                    // When op.ignore is set, bypass shadow clipping entirely
                    let shadow = (op.ignore) ? [] : await shadowAt(targetZ + 0.01);
                    if (op.omitthru && shadow.length) {
                        shadow = omitMatching(shadow, thruHoles);
                    }

                    // Subtract solid part wall obstacles (offset by tool radius) from clearable area
                    let clip = [];
                    let wallObstacles = shadow && shadow.length ?
                        POLY.offset(shadow, toolRadius, { z: targetZ, ...offopt }) : [];
                    if (wallObstacles.length) {
                        POLY.subtract(expandedArea, wallObstacles, clip, undefined, undefined, 0);
                    } else {
                        clip = expandedArea;
                    }

                    POLY.setZ(clip, targetZ);
                    return clip;
                }

                // Identify the z-plane of the pocket (maximum Z height of points in the pocket polygon)
                let pocketZ = area.maxZ();

                /**
                 * pocketBottomArea: Pre-computed milling boundary calculated at pocketZ (the pocket floor/bottom depth).
                 * When clipToBottomProfile is enabled (e.g. for pocket ops), this bounding area ensures that slices at higher
                 * Z planes (z > pocketZ) are strictly constrained/trimmed to the footprint of the target pocket feature,
                 * preventing toolpaths from expanding into unrelated open-air regions above surrounding geometry.
                 */
                let pocketBottomArea = clipToBottomProfile ? await computeAreaToBeMachined(area, pocketZ) : undefined;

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
                    let outs = [];
                    let targetZ = z - zMov;

                    // Compute clipped area-to-be-machined at current slice Z height
                    let clip = await computeAreaToBeMachined(area, targetZ);

                    // When clipToBottomProfile is enabled (pocket ops), restrict the slice's clearable area to pocketBottomArea.
                    // This constrains machining at higher Z levels to the footprint of the pocket feature floor.
                    if (clipToBottomProfile && pocketBottomArea && pocketBottomArea.length && clip && clip.length) {
                        let pocketBottomAtZ = pocketBottomArea.map(p => p.clone(true));
                        POLY.setZ(pocketBottomAtZ, targetZ);
                        clip = POLY.trimTo(clip, pocketBottomAtZ) || [];
                        POLY.setZ(clip, targetZ);
                    }

                    if (op.clearing === 'linear') {
                        let perimeter = outs;
                        perimeter.push(...clip);
                        if (!op.walls && perimeter.length) {
                            let fillArea = [],
                                fillGap = Math.max(linearClearWallGap, toolDiam * linearClearWallGapToolFactor);
                            POLY.offset(perimeter, [ -fillGap ], {
                                count: 1, outs: fillArea, flat: true, z: targetZ, ...offopt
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
                        // The clip polygon represents the outermost safe tool-center boundary.
                        // Add initial boundary pass to output.
                        outs.push(...clip);

                        // Generate inward concentric offsets using stepover
                        let offsets = [];
                        let finish_cut = op.finish_cut ?? 0;
                        if (finish_cut != 0) {
                            offsets.push(-finish_cut);
                        }
                        offsets.push(-toolOver);

                        // Offset inwards from the safe boundary
                        if (clip.length) {
                            POLY.offset(clip, offsets, {
                                count: op.walls ? 0 : (op.steps ?? 999), outs, flat: true, z: targetZ, ...offopt
                            });
                        }
                    }
                    // if we see no offsets, re-check the mesh bottom Z then exit
                    if (outs.length === 0) {
                        if (bounds && lzo > bounds.min.z) {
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
                    // store travel boundary that triggers up and over moves.
                    // Only include the raw `area` polygon when `limitPocket` restricts all
                    // toolpaths strictly inside `area`; otherwise toolpaths expand outside
                    // `area` into open air by toolRadius and concentric stepovers legitimately
                    // cross `area`'s open-air edges (solid walls remain in `shadow` and `tool_shadow`).
                    slice.tool_shadow = op.limitPocket
                        ? [ area, ...shadow, ...tool_shadow ]
                        : [ ...shadow, ...tool_shadow ];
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
            for (let surface of surfaces) {
                setContouring(true, toolOver * 2, surface.coastline);
                for (let poly of surface) {
                    setNextIsMove();
                    printPoint = polyEmit(poly);
                    newLayer();
                }
            }
            setContouring(false);
            // skip areas when processing surfaces
            return;
        }

        // process areas as pockets
        while (areas?.length) {
            let min = {
                dist: Infinity,
                area: undefined,
                point: undefined
            };

            for (let area of areas.filter(p => !p.used)) {
                // skip devel / debug only areas
                let topPolys = area[0].camLines;
                if (!topPolys) continue;
                // select poly with largest area
                let poly = topPolys.slice().sort((a,b) => b.area() - a.area())[0];
                if (!poly) continue;
                // compute move distance to top poly for efficient routing
                let find = poly.findClosestPointTo(printPoint);
                if (find.distance < min.dist) {
                    min.area = area;
                    min.dist = find.distance;
                    min.point = find.point
                }
            }

            // if we have a next-closest top poly, pocket that
            if (min.area) {
                min.area.used = true;
                printPoint = min.point;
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
