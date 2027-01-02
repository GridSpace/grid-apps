# CAM Thread Milling Technical Reference

**Branch:** `feature/threading` (branched from `rel-next` / `b5858e7e`)

## Overview

Adds full CAM thread-milling support to Kiri:Moto across internal holes and external bosses, right-hand and left-hand threads, single-point and multi-form thread mills, true 3D helical `G2`/`G3` G-code export, and hybrid local 3D Manifold patch simulation inside the heightmap-based `anim-2d` animator (plus toothed cutter geometry in `anim-3d`).

## Module Map

### New Source Modules

| File                                    | Purpose                                                                                                                                                                                                                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/kiri/mode/cam/core/threads.js`     | ISO Metric / UNC / UNF preset tables, `computeTriangleHeight`, `computeThreadRadialDepth`, `computeThreadKinematics`, `computePassFractions`, `computeCenterlineFeed`, `getThreadSelectLists`.                                                                                |
| `src/kiri/mode/cam/app/cl-thread.js`    | Slice-based cylinder picker mirroring `cl-hole.js` with clickable `InstancedMesh` overlays, inch/metric unit alerts, indexed angle forwarding, op isolation, and unconditional cleanup (`selectThread`, `selectMatchingThreads`, `clearThreadRec`, `threadDone`, `threadOn`). |
| `src/kiri/mode/cam/work/op-thread.js`   | `OpThread` slicing and path preparation (`resolveThreadSpec`, `sampleHelicalArc`, `buildThreadPassSegments`, `computeAxialZones`).                                                                                                                                            |
| `src/kiri/mode/cam/work/anim-thread.js` | Hybrid local Manifold patch CSG engine (`buildToolManifold`, `buildHelicalCutterSegment`, `buildHeightmapPatchManifold`, `punchHeightmapCutout`, `ThreadPatchManager`).                                                                                                       |

### Modified Integration Files

| File                                  | Role in Threading Integration                                                                                                                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/kiri/app/consts.js`              | Registers `{ name: "thread mill", id: "threadmill" }` and merges `getThreadSelectLists()` into global `LISTS`.                                                                                                                    |
| `src/kiri/app/conf/defaults.js`       | Default `camThread*` process keys, sample thread mills `id: 1007` (`thread M6 4mm`) and `id: 1008` (`thread 1/4-20`), and legacy `normalize()` migration ensuring `camThreadTool` resolves to a threadmill.                       |
| `src/kiri/app/init/input.js`          | Binds thread-mill tool editor fields.                                                                                                                                                                                             |
| `src/kiri/app/selected.js`            | Adds Enter/blur `updateTool` bindings for `ui.toolNeckDiam`, `ui.toolThreadAngle`, `ui.toolThreadTeeth`, and `ui.toolThreadPitch`.                                                                                                |
| `src/kiri/mode/cam/core/tool.js`      | Adds `isThreadMill()`, `neckDiameter()`, `threadAngle()`, `threadTeeth()`, `threadPitch()`, `effectiveThreadPitch()`, `threadCrestOffset()`, `threadCuttingLength()`, `_buildThreadOuterContour()`, and 2D tooth profile helpers. |
| `src/kiri/mode/cam/core/ops.js`       | Registers `"thread": OpThread` in the CAM operation map.                                                                                                                                                                          |
| `src/kiri/mode/cam/app/init-menu.js`  | Adds the Thread Mill input group (`toolNeckDiam`, `toolThreadAngle`, `toolThreadTeeth`, `toolThreadPitch`) to the Tool Editor menu definition.                                                                                    |
| `src/kiri/mode/cam/app/tools.js`      | Clones tools before editing, clamps `thread_angle` into `[1, 179]`, toggles threadmill vs taper editor groups, initializes defaults on type switch, and renders live mirrored SVG V-tooth previews.                               |
| `src/kiri/mode/cam/app/cl-ops.js`     | Defines the `createPopOp('thread', ...)` dialog and validates threadmill tool warnings.                                                                                                                                           |
| `src/kiri/mode/cam/app/dispatch.js`   | Adds `threadCylinders`, `cylinderFind`, `cylinderMatch`, and `cylinder_show` client RPC helpers for thread cylinder selection and matching.                                                                                       |
| `src/kiri/mode/cam/app/init-ui.js`    | Adds `opAddThread`, calls `threadDone()` unconditionally on clear/deselect and widget transform events, calls `clearThreadRec(widget)` on mirror/rotate, and avoids calling `animate_clear` while entering Animate view.          |
| `src/kiri/mode/cam/app/anim-2d.js`    | Receives and renders dynamic local Manifold patch meshes alongside the stock heightmap mesh, applies compact `cutout` descriptors in-place, and skips redundant vertex-normal recomputation on flat-shaded patch updates.         |
| `src/kiri/mode/cam/work/slice.js`     | Adds horizontal Z-slice `thread_cylinders()` detector (internal holes & external bosses) and updates `cylinder_find_matching()` to delegate to it; retains `cylinder_poly_find` (with optional cache) for `helical`.              |
| `src/kiri/mode/cam/work/init-work.js` | Registers `cam_thread_cylinders` and async `cam_cylinder_match` worker RPC handlers with indexed-orientation parity.                                                                                                              |
| `src/kiri/mode/cam/work/prepare.js`   | Exposes `arcEnabled` and `toWidgetCoords`, preserves `helical` and work-coordinate-translated `thread` metadata, skips plunge-safety override on helical arcs and `emit = -1` samples, and reverts tool state on zero-output ops. |
| `src/kiri/mode/cam/work/export.js`    | Emits 3D helical `G2`/`G3` with incremental `I`/`J` offsets, computes exact swept arc/helical distance, enforces `camFastFeedZ`, bumps `G20` inch precision to at least 5 decimals, and flips `G2` ↔ `G3` for odd XY sign flips.  |
| `src/kiri/mode/cam/work/anim-2d.js`   | Initializes and drives `ThreadPatchManager` during 2D heightmap animation, guards async `animate_setup` against `animate_cleanup` races, updates `renderSteps` mid-animation, and compares stock-local Z bounds.                  |
| `src/kiri/mode/cam/work/anim-3d.js`   | Preserves `thread` metadata and passes active thread pitch override to `buildToolManifold` so indexed/3D animation renders accurately pitched toothed thread mills.                                                               |
| `src/kiri/core/print.js`              | Stores `helical` and `thread` metadata on print output records.                                                                                                                                                                   |
| `src/kiri/run/worker.js`              | Copies `helical` and `thread` metadata across `exportAnimationRecord` / `importAnimationRecord` worker transfers.                                                                                                                 |
| `src/geo/csg.js`                      | Exposes `CSG.ready` promise resolving to the initialized Manifold WASM module instance.                                                                                                                                           |
| `web/kiri/index.html`                 | Adds the `thread` operation tile to the CAM operation picker menu.                                                                                                                                                                |
| `web/kiri/lang/en.js`                 | Canonical English localization file (`src/kiri/app/lang-en.js` symlinks to it); adds `td_thrd`/`td_neck`/`td_tang`/`td_tcnt`/`td_tpit` and `ct_*` strings.                                                                        |

## Thread Geometry, Standards, and Formulas

All internal calculations in `threads.js` and `op-thread.js` operate in millimeters.

### Fundamental Triangle & Radial Engagement

For a symmetric V-thread with pitch `P` and included angle `θ` (default `60°`):

- Fundamental triangle height: `H = (P / 2) / tan(θ / 2)` (for `60°`, `H ≈ 0.8660254 * P`).
- Internal radial engagement (ISO 68-1 / ASME B1.1): `d_int = (5 / 8) * H` (`≈ 0.5412659 * P`).
- External radial engagement (universal `P/8`-flat cutter): `d_ext = (3 / 4) * H` (`≈ 0.6495191 * P`), ensuring the tooth flanks hit the nominal pitch diameter `d2 = major - 2 * (3/8) * H` with groove width `0.5 * P`.

Preset tables in `THREAD_PRESETS` cover:

- **ISO Metric (`metric`)**: 18 presets from `M2x0.4` through `M24x3.0` (standard 75% tap-drill chart values).
- **Unified Coarse (`unc`)**: 14 presets from `#4-40` through `1-8`.
- **Unified Fine (`unf`)**: 13 presets from `#4-48` through `1-12`.

### Tool Profile & Tool Zero

`_buildThreadOuterContour` in `src/kiri/mode/cam/core/tool.js` builds the monotonic `(radius, z)` outer contour starting at `z = 0` (bottom edge of the lowest tooth):

- Crest flat width: `pitch / 8`.
- Each tooth `i` spans `[i * pitch, (i + 1) * pitch]` with crest centered at `(i + 0.5) * pitch`.
- Lowest crest offset: `threadCrestOffset = 0.5 * effectiveThreadPitch`.
- If pitch is too fine for a full flank down to `neckRadius`, flank rise is clamped so adjacent teeth meet at a root radius above `neckRadius`.

### Diameter Reference (`refDiam`) & Fit Allowance (`pitchOffset`)

- **Internal, `refDiam = 'minor'`**: `startRadius = wallDiam / 2`; `targetDiam = preset ? preset.major + pitchOffset : wallDiam + 2 * radialDepth + pitchOffset`. Clearance is verified against `wallDiam - 0.05 mm`.
- **Internal, `refDiam = 'major'`**: `targetDiam = wallDiam + pitchOffset`; `impliedMinorDiam = targetDiam - 2 * radialDepth`; `startRadius = impliedMinorDiam / 2`. Clearance is verified against `impliedMinorDiam - 0.05 mm`.
- **External boss**: `startRadius = wallDiam / 2`; `targetDiam = preset ? preset.minorExternal - pitchOffset : wallDiam - 2 * radialDepth - pitchOffset`.

### Multi-Pass Radial Stepovers & Feedrate Compensation

`computePassFractions(passCount, stepMode)` returns cumulative fractions ending at `1`:

- `constant-area` (default): `sqrt(i / N)` for even triangular V-tooth chip cross-sectional area.
- `equal`: `i / N` linear radial increments.
- Spring passes append `springPasses` extra entries of `1`.

`computeCenterlineFeed` adjusts the programmed centerline feedrate relative to thread diameter `D` and cutter diameter `d`:

- Internal: `feed * max(0.1, (D - d) / D)`.
- External: `feed * min(2.5, (D + d) / D)`.

### Kinematics Derivation

`computeThreadKinematics` assumes a clockwise (`M3`) spindle viewed from `+Z`:

```js
const clockwise = interior ? !isClimb : isClimb;
const bottomUp = isRightHand ? !clockwise : clockwise;
```

- Internal climb = CCW (`G3`), external climb = CW (`G2`).
- Right-hand helix climbs toward `+Z` when orbiting CCW; left-hand climbs toward `+Z` when orbiting CW.

### Lead-In, Lead-Out, and Axial Zoning

- **Tangential C¹ lead-in / lead-out**: 180° helical semicircles (each split into two `≤ 90°` arc segments) between the safe centerline (`pathRadius / 2` internal) or external clearance radius (`wallRadius + toolRadius + max(pitch, 1.0)`) and the cutting helix start/end point, using exact slope-matched `dzLead = (leadRadius / (2 * pathRadius)) * pitch`.
- **Single-point (`teeth === 1`)**: one continuous axial zone over `[zFloor, zCeiling]` with `leadZ = min(dzLead, span / 4)`.
- **Multi-form (`teeth > 1`)**:
  - Tool zero (`z = 0`) is always at the bottom tooth, so teeth span upward across `[z, z + teeth * pitch]`.
  - When `span <= teeth * pitch`, cuts one 360° turn advancing by `pitch`.
  - When deeper, steps axially by `max(1, teeth - 1) * pitch` so consecutive passes stay in exact thread phase; top-down zones anchor the lowest zone at `zFloor + pitch + leadZ` and step upward so the top tooth engages `zCeiling` without cutting air above it.

### Safety Checks

`OpThread.slice()` alerts and skips when:

- Tool is not `threadmill` and `allowAnyTool` is false.
- No cylinders are selected on any widget in the operation.
- Pitch is `<= 0`.
- Multi-form tool fixed pitch (`thread_pitch > 0`) differs from operation pitch by more than `0.01 mm`.
- Modeled hole/boss diameter deviates from the selected preset beyond `max(0.5 mm, 0.75 * pitch)`.
- Tool diameter fails internal hole or implied minor clearance (`0.05 mm` margin).
- Radial cut depth exceeds the cutter's tooth-to-neck clearance (`fluteRadius - neckRadius + 0.05 mm`).
- Axial span `< 0.25 * pitch`.

If thread depth exceeds `tool.fluteLength()`, or if the cutter's `thread_angle` differs from the thread spec by more than `0.5°`, a non-blocking warning is emitted.

## Helical G2/G3 Pipeline

1. **`OpThread.prepare()`**:
   - Orders jobs nearest-neighbor by 2D center distance.
   - Splits cutting helices into arcs of `≤ 90°` (`MAX_ARC_SWEEP = Math.PI / 2`) for broad CNC controller compatibility.
   - When `arcEnabled` (`camArcEnabled`) is true, emits intermediate linearized samples (`7.5°` spacing) with `emit = -1` (used for preview/animation, skipped during G-code export) followed by the true arc endpoint with `emit = 2` (CW) or `3` (CCW), relative `{ center }`, `helical: true`, and `thread` metadata.
   - When `arcEnabled` is false, emits linearized `emit = 1` moves.
2. **`prepare.js`**:
   - Passes `arcEnabled` into op preparation.
   - Translates absolute `thread` coordinates (`cx`, `cy`, `zStart`, `zEnd`) by `(wmx, wmy, wmz)` into work coordinates.
   - Skips the plunge-safety override for `helical`, `emit = 2`, `emit = 3`, and `emit = -1` moves so descending helical arcs preserve their `G2`/`G3` code and compensated feedrate.
   - Preserves `{ center, helical, thread }` in `print.addOutput(...)`.
3. **`export.js`**:
   - Permits `G2`/`G3` when `dz >= 0 || out.helical`.
   - Computes exact swept arc/helical distance from start-to-center and end-to-center vectors and enforces `camFastFeedZ` on downward moves including steep helices.
   - Bumps `G20` inch coordinate/offset precision to at least 5 decimal places so rounded arcs stay within GRBL's `0.005 mm` radius tolerance.
   - Applies axis scale and `outputInvertX` / `outputInvertY` signs to incremental `I`/`J` offsets (never origin translations).
   - Flips `G2` ↔ `G3` when the combined XY sign flip parity from `;; SCALE` and `outputInvertX` / `outputInvertY` is odd.

## Hybrid Local Manifold Patch 3D Animation

Converting an entire CAM stock heightmap into a CSG solid is expensive and unnecessary for non-undercut milling. `src/kiri/mode/cam/work/anim-thread.js` implements a hybrid approach inside `anim-2d`:

1. **Patch Planning (`ThreadPatchManager.planPatches`)**:
   - Scans the flattened animation path for records containing `rec.thread` metadata or `threadmill` moves.
   - Computes grid-aligned bounding rectangles expanded by a 2-cell margin around maximum feature/tool extent.
   - Merges overlapping rectangles (`mergeGridRects`) into shared patches so closely spaced holes share one CSG solid.
   - Initializes all patches as dormant (`active: false`).
2. **Lazy Activation & Through-Hole Opening**:
   - Each patch remains dormant until the first threadmill move enters it, so all prior roughing, drilling, counterboring, chamfering, and sloped top cuts remain baked into the heightmap grid.
   - On activation, `buildHeightmapPatchManifold` converts only the sub-grid `[gx0..gx1, gy0..gy1]` into a watertight Manifold solid, `punchHeightmapCutout` zeros out that rectangle on the worker's heightmap index buffer, and a compact `{ id: 0, cutout: { gx0, gx1, gy0, gy1, gridY } }` descriptor is sent in `mesh_index_update` so the UI updates its index buffer in-place without cloning `gridInd`.
   - When any sub-grid cell has `Z <= 0.001` (e.g., pre-drilled through-hole), the prism floor extends below `Z = 0` and is intersected with `[0, stock.z + margin]` to open through-holes cleanly.
3. **Swept Helical Cuts & Performance Optimizations**:
   - `buildHelicalCutterSegment` builds watertight lofted Manifold swept solids along helical arc segments.
   - `queueVerticalPlunge` replaces purely vertical threadmill plunges/retracts (`dx === 0, dy === 0`) with a single lightweight cylinder rather than stacking overlapping toothed revolutions.
   - `queueToolStamp` throttles redundant XY/Z tool stamps per patch (`minXYStep = max(0.4, toolDiam * 0.22)`, `minZStep = max(0.4, pitch * 0.4)`).
   - `flushUpdates` unions queued cutters in chunks of `BATCH_SIZE = 16` before subtracting from the patch Manifold and streaming updated vertex/index buffers back to `app/anim-2d.js` (always resending `pos`/`ind` when `SharedArrayBuffer` is unavailable).
4. **Post-Thread Consistency & Shared Cutter Mesh**:
   - Non-thread tools entering an already-active patch (e.g., post-thread chamfers or deburring) subtract their Manifold solid from the patch.
   - `buildToolManifold` is shared with `work/anim-3d.js` so indexed/3D animation renders revolved toothed thread mills directly.
5. **UI / Worker Lifecycle Notes**:
   - `app/init-ui.js` only calls `animate_clear` when leaving Animate view (`!env.isAnimate`), preventing premature disposal of `patchManager` during `animate()` startup.
   - `work/anim-2d.js` updates `renderSteps` in `dispatch.animate` when `data.steps !== undefined` arrives while `animating` is already active (so clicking Play during initial setup does not stall at the first frame), and cancels in-flight async `animate_setup` calls if `animate_cleanup` fires while awaiting `CSG.ready`.

## Slice-Based Cylinder Detection & Selection

Early prototypes reused `findCylinderSurface` / `cylinder_poly_find` (face-normal BFS), which rejects real-world CAD meshes whose vertical hole-wall triangles span three distinct Z values or have slightly tilted normals (`|normal.z| ~ 0.01–0.02`). Threading now uses a horizontal Z-slice circularity detector modeled directly on Drill's `holes()` detector while keeping `cylinder_poly_find` intact for the `helical` operation:

1. **Worker detection (`thread_cylinders` in `src/kiri/mode/cam/work/slice.js`)**:
   - Slices at `zFlats` (`[z, z - 0.002]`), `precision` intervals (default `1 mm`), and slight end offsets (`bounds.min.z + 0.002`, `bounds.max.z - 0.002`), sorted strictly top-to-bottom.
   - Evaluates both outer loops (`interior: false`, external circular bosses) and inner loops (`interior: true`, internal holes) requiring `points.length >= 7` and `circularity() >= 0.98`.
   - Shadows internal holes via `widget.shadowAt(slice.z)` and external bosses only against strictly larger outer polygons above them (`z > sliceZ + 0.02`, `area > area * 1.05`).
   - Clusters samples by BOTH `interior` orientation AND 2D center proximity so concentric hollow bosses never merge bore and outer wall.
   - Splits runs where area changes by `>= 5%` (separating stepped counterbores and chamfers), filters wafer-thin segments (`depth < 0.1 mm`), and preserves true modeled diameters (`sqrt(avgArea / Math.PI) * 2`).
2. **Worker RPC (`src/kiri/mode/cam/work/init-work.js`)**:
   - `dispatch.cam_thread_cylinders` returns codec-encoded per-widget cylinder descriptors with progress updates.
   - `dispatch.cam_cylinder_match` delegates asynchronously to `cylinder_find_matching(widget, targets, tolerance, settings, rec)`.
   - Both handlers preserve `widget.setIndexed` and rotation angle state when `camStockIndexed` is active.
3. **Client `InstancedMesh` picker (`src/kiri/mode/cam/app/cl-thread.js`)**:
   - Renders clickable cylinders inside `widget.mesh` / `widget.adds` (red = selected, green = internal hole, cyan = external boss with `+0.15 mm` radius padding to prevent z-fighting).
   - Preserves PR #548 review fixes: indexed angle forwarding, inch/metric alert formatting, op isolation, null intersection guard, `api.conf.save()` persistence, and unconditional cleanup in `threadDone()` / `clearThreadRec()`.
4. **Descriptor storage & legacy fallback (`src/kiri/mode/cam/work/op-thread.js`)**:
   - `op.cylinders[widget.id]` stores slice-based descriptor objects (`{ x, y, z, depth, area, diam, interior, selected }`); entries with `selected === false` are skipped during slicing.
   - Numeric legacy face IDs continue to resolve via `cylinder_poly_find` for backwards compatibility with older `.kmz` workspaces.

## Testing & Verification

### Unit, G-Code & Manifold WASM Tests

```bash
node --experimental-vm-modules test/cam-thread.mjs
```

Verifies thread standards math, 8-case kinematics, pass fractions, feedrate compensation, single-point and multi-form tool paths, `G2`/`G3` vs `G1` export, `refDiam` (`minor` vs `major`), safety guards, descriptor and legacy face-ID inputs, real `thread_cylinders()` slicing on imperfect/counterbored/concentric-boss meshes, and real `manifold-3d` WASM CSG properties (watertightness, open through-hole, undercut crest/root pitch periodicity, post-thread subtraction, external boss threading).

### Regression Suite

```bash
node --test --experimental-vm-modules test/cam-thread-regressions.mjs
```

Runs 41 targeted regression tests covering multi-pass external boss retracts and internal `G1` plunges, multi-form top-down zone phasing, preset/diameter/neck safety guards, C¹ lead-in/out slope matching and `<= 90°` arc splitting, export arc length/`camFastFeedZ`/`G20` precision/scale flips, selection UI `InstancedMesh` overlay cleanup/isolation/unit formatting, slice-based `cylinder_find_matching` non-circular wall rejection, legacy `camThreadTool` migration, hybrid Manifold patch non-SAB fallback and async cleanup race safety, 4th-axis indexed coordinates, tool editor immutability/angle clamping, and E2E/doc portability.

### End-to-End Browser Suite & Loadable Workspaces

```bash
node test/cam-thread-e2e.mjs
```

Runs 14 end-to-end cases in headless Chrome against the local dev server (configurable via `SERVER_PORT`, `CDP_PORT`, and `CHROME_PATH`/`CHROME_BIN`/`PUPPETEER_EXECUTABLE_PATH`), verifies preview/animation/G-code output and zero console/page errors, captures screenshots, and exports round-trip-verified `.kmz` workspaces and `results.json` into the git-ignored `test/thread-workspaces/` directory.
