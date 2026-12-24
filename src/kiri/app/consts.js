/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { getThreadSelectLists } from '../mode/cam/core/threads.js';

// COLOR table has been migrated to src/kiri/app/color/ scheme system

const LISTS = {
    shell: [
        { name: "in-out" },
        { name: "out-in" },
        { name: "alternate" }
    ],
    support: [
        { name: "disabled" },
        { name: "automatic" },
        { name: "manual" },
    ],
    start: [
        { name: "last" },
        { name: "center" },
        { name: "origin" },
        { name: "random" },
        { name: "spiral" },
    ],
    infill: [
        { name: "none" },
        { name: "hex" },
        { name: "grid" },
        // { name: "cubic" },
        { name: "linear" },
        { name: "triangle" },
        { name: "gyroid" },
        { name: "vase" }
    ],
    units: [
        { name: "mm" },
        { name: "in" }
    ],
    antialias: [
        { name: "1", id: 1 },
        { name: "2", id: 2 },
        { name: "4", id: 4 },
        { name: "8", id: 8 }
    ],
    detail: [
        { name: "100" },
        { name: "75" },
        { name: "50" },
        { name: "25" },
    ],
    linetype: [
        { name: "path" },
        { name: "flat" },
        { name: "line" }
    ],
    animesh: [
        { name: "100" },
        { name: "200" },
        { name: "300" },
        { name: "400" },
        { name: "500" },
        { name: "600" },
        { name: "700" },
        { name: "800" },
        { name: "900" },
        { name: "1000" },
        { name: "1500" },
        { name: "2000" },
        { name: "2500" },
        { name: "3000" },
        { name: "4000" },
    ],
    select: [
        { name: "loops" },
        { name: "lines" },
        // { name: "surface" }
    ],
    trace: [
        { name: "follow" },
        { name: "clear" }
    ],
    traceoff: [
        { name: "none" },
        { name: "inside" },
        { name: "outside" }
    ],
    helicaloff:[
        { name: "auto" },
        { name: "inside" },
        { name: "outside" },
    ],
    helicalentry:[
        { name: "neutral" },
        { name: "center" },
        { name: "inside" },
        { name: "outside" },
    ],
    helicalexit:[
        { name: "neutral" },
        { name: "inside" },
        { name: "outside" },
    ],
    zanchor: [
        { name: "top" },
        { name: "middle" },
        { name: "bottom" }
    ],
    xyaxis: [
        { name: "X" },
        { name: "Y" }
    ],
    regaxis: [
        { name: "X" },
        { name: "Y" },
        { name: "-" },
        { name: "=" }
    ],
    regpoints: [
        { name: "2" },
        { name: "3" }
    ],
    thin: [
        { name: "off" },
        { name: "basic" },
        { name: "adaptive" },
        { name: "legacy 1" },
        { name: "legacy 2" }
    ],
    roughclear: [
        { name: "offset" },
        { name: "linear" }
    ],
    opmode: [
        { name: "clear" },
        { name: "trace" },
        { name: "surface" }
    ],
    surftyp: [
        { name: "linear" },
        { name: "offset" },
    ],
    direction: [
        { name: "climb" },
        { name: "conventional" },
        // { name: "alternating" },
    ],
    camtool: [
        { name: "flat end",    id: "endmill" },
        { name: "ball end",    id: "ballmill" },
        { name: "taper tip",   id: "tapermill" },
        { name: "taper ball",  id: "taperball" },
        { name: "drill bit",   id: "drill" },
        { name: "thread mill", id: "threadmill" },
    ],
    // Merge thread standard, preset, handedness, direction, and stepover lists.
    ...getThreadSelectLists()
};

// primary device mode
const MODES = {
    FDM:   1,  // fused deposition modeling (also FFF)
    LASER: 2,  // laser cutters (base for all 2d device types)
    CAM:   3,  // 3 axis milling/machining
    SLA:   4,  // cured resin printers
    DRAG:  5,  // drag knife (a variation on laser / 2d)
    WJET:  6,  // waterjet (a varation on laser / 2d)
    WEDM:  7   // wire-edm (a variation on laser / 2d)
};

// view mode within device mode
const VIEWS = {
    ARRANGE: 1,
    SLICE:   2,
    PREVIEW: 3,
    ANIMATE: 4
};

// preview modes
const PMODES = {
    SPEED: 1,
    TOOLS: 2
};

const LAST = 'kiri-last';
const SEED = 'kiri-seed';

export let consts = {
    LAST,
    LISTS,
    MODES,
    PMODES,
    VIEWS,
    SEED,
    beltfact: Math.cos(Math.PI / 4)
};

export { LAST, LISTS, MODES, VIEWS, PMODES, SEED };
