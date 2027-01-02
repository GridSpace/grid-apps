/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

// WORKER BACK END ANIMATION CODE for 2D

import { Tool } from '../core/tool.js';
import { CSG } from '../../../../geo/csg.js';
import { ThreadPatchManager, buildToolManifold } from './anim-thread.js';

const asPoints = false;
const asLines = false;

let stock, center, grid, gridInd, gridX, gridY, rez;
let path, pathIndex, tool, tools, last, toolID = 1;
let settings;
let patchManager = null;
let manifoldInstance = null;
let activeToolPitch = 0;
let queuedHelixKeys = new Set();
// Monotonic session token used to cancel in-flight async animate_setup calls
// if animate_cleanup or a newer animate_setup runs while awaiting CSG.ready.
let setupGeneration = 0;

function lookupTool(toolRef) {
    const id = getToolID(toolRef);
    return hasToolID(id) ? new Tool(settings, id) : null;
}

export function init(worker) {
    const { dispatch } = worker;

    dispatch.animate_setup = async function(data, send) {
        const myGeneration = ++setupGeneration;
        const { print } = worker.current;
        settings = data.fromPrint && print?.settings ? print.settings : data.settings;

        const { process } = settings;
        const density = parseInt(settings.controller.animesh) * 1000;

        // Clean up any previous animation's WASM Manifold resources.
        if (patchManager) {
            patchManager.dispose();
            patchManager = null;
        }
        activeToolPitch = 0;
        queuedHelixKeys.clear();

        pathIndex = 0;
        path = print.output.flat().map(clonePathRecord);
        tools = settings.tools;
        stock = settings.stock;
        rez = 1/Math.sqrt(density/(stock.x * stock.y));

        // destructure arcs into path points
        path = path.map(o =>
            o.arcPoints ? [ ...o.arcPoints.map(point => ({ ...o, point: clonePoint(point) })), o ] : [ o ]
        ).flat();

        const step = rez;
        const stepsX = Math.floor(stock.x / step);
        const stepsY = Math.floor(stock.y / step);
        const { pos, ind, sab } = createGrid(stepsX, stepsY, stock, step, true);
        const offset = {
            x: process.camOriginCenter ? 0 : stock.x / 2,
            y: process.camOriginCenter ? 0 : stock.y / 2,
            z: process.camOriginTop ? -stock.z : 0
        }

        grid = pos;
        gridInd = new Uint32Array(ind);
        gridX = stepsX;
        gridY = stepsY;

        tool = null;
        last = null;
        animating = false;
        animateClear = false;

        center = Object.assign({}, stock.center);
        center.z -= stock.z / 2;

        // Only initialize Manifold WASM when a threading path or threadmill tool is present.
        const needsThreadPatches = path.some(rec => {
            if (!rec) return false;
            if (rec.thread) return true;
            const candidate = lookupTool(rec.tool);
            return candidate?.isThreadMill();
        });
        if (needsThreadPatches) {
            manifoldInstance = await CSG.ready;
            // Abort cleanly if animate_cleanup or a newer setup superseded this session during await.
            if (myGeneration !== setupGeneration) {
                send.done();
                return;
            }
            patchManager = new ThreadPatchManager(manifoldInstance, {
                gridX,
                gridY,
                rez,
                stock,
                center
            });
            patchManager.planPatches(path, lookupTool);
        }

        send.data({ mesh_add: { id: 0, ind, offset, sab } }, [ ]); // sab not transferrable
        send.data({ mesh_move: { id: 0, pos: center } });
        send.done();
    };

    dispatch.animate = function(data, send) {
        renderPause = data.pause || renderPause;
        renderSpeed = data.speed || 0;
        if (animating) {
            // Allow Play / Pause clicks arriving mid-step to update remaining step budget.
            if (data.steps !== undefined) {
                renderSteps = data.steps;
            }
            return send.done();
        }
        renderSteps = data.steps || 1;
        renderDone = false;
        animating = renderSpeed > 0;
        renderPath(send);
    };

    dispatch.animate_cleanup = function(data, send) {
        setupGeneration++;
        if (animating) {
            animateClear = true;
        }
        if (patchManager) {
            patchManager.dispose();
            patchManager = null;
        }
        queuedHelixKeys.clear();
        send.done();
    };
}

function clonePathRecord(rec) {
    return rec ? {
        ...rec,
        point: clonePoint(rec.point),
        center: clonePoint(rec.center),
        thread: rec.thread ? { ...rec.thread } : rec.thread,
        arcPoints: rec.arcPoints?.map(clonePoint)
    } : rec;
}

function clonePoint(point) {
    return point ? { ...point } : point;
}

function createGrid(stepsX, stepsY, size, step, stock) {
    const gridPoints = stepsX * stepsY;
    const sab = new SharedArrayBuffer(gridPoints * 3 * 4)
    const pos = new Float32Array(sab);
    const ind = [];
    const ox = size.x / 2;
    const oy = size.y / 2;
    let ex = stepsX - 1;
    let ey = stepsY - 1;

    // initialize grid points
    for (let x=0, ai=0; x<stepsX; x++) {
        for (let y=0; y<stepsY; y++) {
            let px = pos[ai++] = x * step - ox + step / 2;
            let py = pos[ai++] = y * step - oy + step / 2;
            pos[ai++] = stock && (x * y === 0 || x === ex || y === ey) ? 0 : size.z;
            if (asPoints) {
                continue;
            }
            if (asLines) {
                if (y > 0) ind.appendAll([
                    (stepsY * x) + (y - 1),
                    (stepsY * x) + (y    )
                ]);
                if (x > 0) ind.appendAll([
                    (stepsY * (x - 1)) + y,
                    (stepsY * (x    )) + y
                ]);
            } else {
                if (x > 0 && y > 0) {
                    let v0 = stepsY * (x - 1) + y - 1;
                    let v1 = stepsY * (x - 0) + y - 1;
                    let v2 = stepsY * (x - 0) + y;
                    let v3 = stepsY * (x - 1) + y;
                    ind.appendAll([
                        v0, v1, v2, v0, v2, v3
                    ]);
                }
            }
        }
    }

    return { pos, ind, sab };
}

function getToolID(tool) {
    return tool?.getID ? tool.getID() : tool;
}

function hasToolID(toolID) {
    return toolID !== undefined && toolID !== null;
}

let animateClear = false;
let animating = false;
let renderDist = 0;
let renderDone = false;
let renderPause = 10;
let renderSteps = 0;
let renderSpeed = 0;
let skipMove = null;
let toolUpdate;
let depth = 0;

// send latest tool position, Manifold thread patch deltas, and progress bar
function renderUpdate(send) {
    if (patchManager) {
        patchManager.flushUpdates(send);
    }
    if (toolUpdate) {
        send.data(toolUpdate);
    }
    send.data({ progress: pathIndex / path.length, id: 0, mesh_update: 1 });
}

function renderPath(send) {
    if (renderDone) {
        return;
    }

    if (renderSteps-- === 0) {
        animating = false;
        renderPath(send);
        return;
    }

    if (animating === false || animateClear || renderSpeed === 0) {
        renderUpdate(send);
        renderDone = true;
        animating = false;
        animateClear = false;
        send.done();
        return;
    }

    let next = path[pathIndex];
    while (next && next.type === 'laser') {
        last = next;
        next = path[++pathIndex];
    }

    if (!next) {
        animating = false;
        renderPath(send);
        return;
    }
    pathIndex++;

    const nextToolID = getToolID(next.tool);
    const firstTool = !tool && hasToolID(nextToolID);
    const toolChange = !firstTool && (tool.getID() !== nextToolID);
    if (firstTool || toolChange) {
        // on real tool change, go to safe Z first
        if (tool && last.point) {
            let pos = last.point = {
                x: last.point.x,
                y: last.point.y,
                z: stock.z
            };
            send.data({ mesh_move: { toolID, pos }});
        }
        updateTool(nextToolID, send, next.thread?.pitch || 0);
    }

    const id = toolID;
    const rezstep = rez;
    if (last) {
        const lp = last.point, np = next.point;
        const threadMeta = next.thread;
        last = next;
        // dwell ops have no point
        if (!np || !lp) {
            return renderPath(send);
        }

        // Threadmill helical segment handling via local Manifold patch manager.
        if (patchManager && tool?.isThreadMill() && threadMeta?.isHelix) {
            const pitch = threadMeta.pitch || activeToolPitch || tool.effectiveThreadPitch();
            // Deduplicate so linearized samples (both emit=-1 arc samples and G1 fallback)
            // queue each swept helical arc chunk once instead of redundantly per sub-point,
            // while including tool ID, pitch, and zEnd so distinct ops never collide.
            const helixKey = `${threadMeta.featureId}:${tool.getID()}:${pitch.toFixed(4)}:${threadMeta.pathRadius.toFixed(4)}:${threadMeta.startAngle.toFixed(4)}:${threadMeta.endAngle.toFixed(4)}:${threadMeta.zStart.toFixed(4)}:${threadMeta.zEnd.toFixed(4)}`;
            if (!queuedHelixKeys.has(helixKey)) {
                queuedHelixKeys.add(helixKey);
                const hits = patchManager.findPatchesNear(threadMeta.cx, threadMeta.cy, threadMeta.pathRadius + tool.fluteDiameter() / 2);
                for (const patch of hits) {
                    patchManager.activatePatch(patch, grid, gridInd, send);
                    patchManager.queueHelicalCut(patch, tool, threadMeta, pitch);
                }
            }
            tool.pos = np;
            toolUpdate = { mesh_move: { id, pos: np } };
            const dx = np.x - lp.x, dy = np.y - lp.y, dz = np.z - lp.z;
            renderDist += Math.sqrt(dx * dx + dy * dy + dz * dz);
            if ((renderSpeed && renderDist >= renderSpeed) || (depth > 600)) {
                renderDist = depth = 0;
                renderUpdate(send);
                setTimeout(() => renderPath(send), renderPause);
                return;
            }
            depth++;
            renderPath(send);
            return;
        }

        const dx = np.x - lp.x, dy = np.y - lp.y, dz = np.z - lp.z;
        const dist = Math.sqrt(dx*dx  + dy*dy + dz*dz);
        renderDist += dist;

        // Fast path for pure vertical threadmill plunges/retracts: stamp one lightweight
        // cylinder instead of subdividing into 100+ overlapping toothed revolutions.
        if (patchManager && tool?.isThreadMill() && !threadMeta?.isHelix && Math.hypot(dx, dy) < 1e-4) {
            const zLow = Math.min(lp.z, np.z);
            const zHigh = Math.max(lp.z, np.z);
            // Compare stock-local Z (world Z minus center.z) against stock height.
            if (zLow - center.z <= stock.z + 0.05) {
                const hits = patchManager.findPatchesNear(np.x, np.y, tool.fluteDiameter() / 2);
                for (const patch of hits) {
                    patchManager.activatePatch(patch, grid, gridInd, send);
                    patchManager.queueVerticalPlunge(patch, tool, np.x, np.y, zHigh, zLow);
                }
            }
            tool.pos = np;
            toolUpdate = { mesh_move: { id, pos: np } };
            if ((renderSpeed && renderDist >= renderSpeed) || (depth > 600)) {
                renderDist = depth = 0;
                renderUpdate(send);
                setTimeout(() => renderPath(send), renderPause);
                return;
            }
            depth++;
            renderPath(send);
            return;
        }

        // skip moves that are less than grid resolution
        if (renderDist < rezstep) {
            renderPath(send);
            return;
        }

        const md = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));
        const st = Math.ceil(md / rezstep);
        const mx = dx / st, my = dy / st, mz = dz / st;
        const moves = [];
        for (let i=0, x=lp.x, y=lp.y, z=lp.z; i<st; i++) {
            moves.push({x,y,z});
            x += mx;
            y += my;
            z += mz;
        }
        moves.push(next.point);
        renderMoves(id, moves, send, 0, threadMeta);
    } else {
        last = next;
        if (tool) {
            tool.pos = next.point;
            toolUpdate = { mesh_move: { id, pos: next.point }};
        }
        renderPath(send);
    }
}

function renderMoves(id, moves, send, seed = 0, threadMeta = null) {
    for (let index = seed; index<moves.length; index++) {
        const pos = moves[index];
        if (!pos) {
            throw `no pos @ ${index} of ${moves.length}`;
        }
        tool.pos = pos;
        if (patchManager && tool.isThreadMill()) {
            // Skip air moves above the top of stock (in stock-local Z) to avoid unnecessary Manifold unions.
            if (pos.z - center.z <= stock.z + 0.05) {
                const pitch = threadMeta?.pitch || activeToolPitch || tool.effectiveThreadPitch();
                const hits = patchManager.findPatchesNear(pos.x, pos.y, tool.fluteDiameter() / 2);
                for (const patch of hits) {
                    patchManager.activatePatch(patch, grid, gridInd, send);
                    patchManager.queueToolStamp(patch, tool, pos, pitch);
                }
            }
        } else {
            deformMesh(pos, send);
            if (patchManager) {
                patchManager.handlePostThreadCut(tool, pos);
            }
        }
        toolUpdate = { mesh_move: { id, pos }};
        // pause renderer at specified offsets
        if ((renderSpeed && renderDist >= renderSpeed) || (depth > 600)) {
            renderDist = depth = 0;
            renderUpdate(send);
            setTimeout(() => {
                renderMoves(id, moves, send, index + 1, threadMeta);
            }, renderPause);
            return;
        }
    }
    depth++;
    renderPath(send);
}

// update stock mesh to reflect tool tip geometry at given XYZ position
function deformMesh(pos, send) {
    if (!tool?.profile || !tool?.profileDim) {
        return;
    }
    const prof = tool.profile;
    const { size, pix } = tool.profileDim;
    const mid = Math.floor(pix / 2);
    const rx = Math.floor((pos.x + stock.x / 2 - size / 2 - center.x) / rez);
    const ry = Math.floor((pos.y + stock.y / 2 - size / 2 - center.y) / rez);
    let upos = 0;
    // deform mesh to lowest point on tool profile
    for (let i=0, il=prof.length; i < il; ) {
        const dx = mid + prof[i++];
        const dy = mid + prof[i++];
        const dz = prof[i++];
        const gx = rx + dx;
        const gy = ry + dy;

        if (gx < 0|| gy < 0 || gx > gridX-1 || gy > gridY-1) {
            continue;
        }
        if (patchManager && patchManager.isCellInsideActivePatch(gx, gy)) {
            continue;
        }

        const gi = gx * gridY + gy;
        const iz = gi * 3 + 2;
        const cz = grid[iz];
        const tz = tool.pos.z - dz;
        if (tz < cz) {
            upos++;
            grid[iz] = tz;
        }
    }
}

function updateTool(toolid, send, pitchOverride = 0) {
    if (tool) {
        send.data({ mesh_del: toolID });
    }
    tool = new Tool(settings, toolid);
    if (tool.isThreadMill() && manifoldInstance && patchManager) {
        activeToolPitch = pitchOverride || tool.effectiveThreadPitch();
        const solid = buildToolManifold(manifoldInstance, tool, activeToolPitch, 24);
        const raw = solid.getMesh();
        const pos = new Float32Array(raw.vertProperties);
        const ind = new Uint32Array(raw.triVerts);
        solid.delete();
        send.data({
            mesh_add: {
                id: ++toolID,
                ind,
                pos,
                ilen: ind.length,
                plen: raw.numVert
            }
        });
        return;
    }
    activeToolPitch = 0;
    tool.generateProfile(rez);
    const flen = tool.fluteLength() || 15;
    const slen = tool.shaftLength() || 15;
    // const frad = tool.fluteDiameter() / 2;
    const prof = tool.profile;
    const { size, pix } = tool.profileDim;
    const { pos, ind, sab } = createGrid(pix, pix, {x:size, y:size, z:flen+slen}, rez);
    const mid = Math.floor(pix/2);
    // deform mesh to fit tool profile
    for (let i=0, il=prof.length; i < il; ) {
        const dx = mid + prof[i++];
        const dy = mid + prof[i++];
        const dz = prof[i++];
        pos[(dx * pix + dy) * 3 + 2] = -dz;
    }
    send.data({ mesh_add: { id:++toolID, ind, sab }});
}
