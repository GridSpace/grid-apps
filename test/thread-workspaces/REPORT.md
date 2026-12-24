# Kiri:Moto CAM Thread Milling — 14-Case E2E Test & Visual Verification Report

**Branch:** `feature/threading` (off `rel-next` at `b5858e7e`, uncommitted)  
**Test Run:** `2026-12-24T02:27:26Z`  
**Environment:** Headless Google Chrome 156 (SwiftShader WebGL), `gs-app-server` with COOP/COEP headers (`crossOriginIsolated: true`, `SharedArrayBuffer: true`)  
**Result:** **14 / 14 PASS** — 0 console errors, 0 page errors, 14 round-trip-verified `.kmz` workspaces, 27 visually inspected screenshots

---

## How to Load Any Test Workspace

1. Start the dev server in `/home/jeff/code/grid-apps`:
   ```bash
   npm run dev
   ```
2. Open Kiri:Moto in a Chromium browser (`http://localhost:8080/kiri/`).
3. Drag and drop any `.kmz` workspace in this directory onto the viewport (or **File → Import**).
4. Leave all **Workspace Import** checkboxes checked and click **Import**.
5. Click **Slice** → **Preview** → **Animate** → **Export** to inspect toolpaths, 3D thread animation, and G-code.

> Note: Upstream `export.js` mutates `print.output` points in place when `camOriginTop` or `outputInvertX` is enabled. For Case 13 (or any origin-top / axis-inverted job), run **Animate before Export**, or re-slice between repeated exports.

---

## Bugs Caught & Fixed During Live E2E Verification

1. **Premature `patchManager` disposal on Animate (`src/kiri/mode/cam/app/init-ui.js`)**: `animate()` called `animFn().animate(api)` before `api.view.set_animate()`, which fired `view.set` → `animate_clear()` → `animate_cleanup`, disposing `patchManager` immediately while leaving `manifoldInstance` set. Fixed with `if (!env.isAnimate) animFn().animate_clear(api);` and defensive guards in `work/anim-2d.js`.
2. **Vertical-plunge tool-stamp explosion (`src/kiri/mode/cam/work/anim-thread.js` & `work/anim-2d.js`)**: Added per-patch stamp throttling, lightweight `queueVerticalPlunge` cylinder stamps, batched `flushUpdates` (chunks of 16), `index + 1` resume, and mid-step `renderSteps` updates.
3. **Internal `refDiam === 'major'` rejection (`src/kiri/mode/cam/work/op-thread.js`)**: Holes modeled at nominal major diameter have `targetDiam === wallDiam`, so the guard `targetDiam <= wallDiam` erroneously skipped them. Fixed to compute `impliedMinorDiam = targetDiam - 2 * radialDepth`, check tool clearance against `impliedMinorDiam`, and step outward from minor → major.

---

## Summary Table

| # | Case | Workspace | G2 | G3 | G1 | G1+I/J | Min..Max Z (mm) | Arc Feeds (mm/min) | Status |
|---|---|---|---|---|---|---|---|---|---|
| 01 | Tool Editor SVG (Single & 3T) | [01-tool-editor.kmz](./01-tool-editor.kmz) | — | — | — | — | — | — | PASS |
| 02 | Internal Blind M6×1.0 (3+1 Passes) | [02-internal-blind-m6.kmz](./02-internal-blind-m6.kmz) | 0 | 152 | 8 | 0 | `4.75..14` | `250` (base `750`) | PASS |
| 03 | Internal Through-Hole M8×1.25 | [03-internal-through-m8.kmz](./03-internal-through-m8.kmz) | 0 | 84 | 7 | 0 | `-0.6875..12` | `300` | PASS |
| 04 | External Boss M8×1.25 (Top-Down) | [04-external-boss-m8.kmz](./04-external-boss-m8.kmz) | 110 | 6 | 127 | 0 | `4.5..13.6875` | `647.43` (base `400`)* | PASS |
| 05 | Left-Hand Internal Conventional | [05-left-hand-internal-conv.kmz](./05-left-hand-internal-conv.kmz) | 62 | 0 | 6 | 0 | `4.8125..14` | `300` | PASS |
| 06 | Multi-Form 8T Single-Turn M6×1.0 | [06-multiform-single-turn.kmz](./06-multiform-single-turn.kmz) | 0 | 12 | 6 | 0 | `4.625..5.75` | `200` | PASS |
| 07 | Multi-Form 3T Deep Phased M6×1.0 | [07-multiform-deep-phased.kmz](./07-multiform-deep-phased.kmz) | 0 | 30 | 6 | 0 | `5.625..14.75` | `200` | PASS |
| 08 | Imperial 1/4-20 UNC & 1/4-28 UNF | [08-imperial-unc-unf.kmz](./08-imperial-unc-unf.kmz) | 0 | 144 | 12 | 0 | `4.7268..14` | `173.37, 168` | PASS |
| 09 | Custom Major-Ref / Equal / G1 | [09-custom-major-equal-g1.kmz](./09-custom-major-equal-g1.kmz) | 0 | 0 | 1249 | 0 | linear | — | PASS |
| 10 | Multi-Hole Match & Patch Merge | [10-multi-hole-match-merge.kmz](./10-multi-hole-match-merge.kmz) | 0 | 136 | 20 | 0 | `3.75..12` | `200` | PASS |
| 11 | Counterbore + Post-Thread Level | [11-counterbore-post-chamfer.kmz](./11-counterbore-post-chamfer.kmz) | 0 | 44 | 631 | 0 | `5.75..11` | `200` | PASS |
| 12 | Safety Guards (Fit/Pitch/Tool/Reach) | [12-safety-guards.kmz](./12-safety-guards.kmz) | — | — | — | — | — | — | PASS |
| 13 | Origin Top (Z < 0) & Invert-X | [13-origin-top-and-invert-x.kmz](./13-origin-top-and-invert-x.kmz) | 0 (76 inv) | 76 (0 inv) | 6 | 0 | `-9.26..-0.01` | `200` | PASS |
| 14 | Indexed 4th-Axis / `anim-3d` | [14-indexed-anim3d-threadmill.kmz](./14-indexed-anim3d-threadmill.kmz) | 0 | 38 | 4 | 0 | `2.75..12` | `200` | PASS |

*\*Case 04 includes a preceding `rough` op at `F800`; the thread op's upscaled centerline feed is `647.4329 mm/min`.*

---

## Case-by-Case Screenshots & Verification

### 01 — Tool Editor (Single-Point & Multi-Form Threadmills)
- Workspace: [01-tool-editor.kmz](./01-tool-editor.kmz)
- Verified `thread` group visible, `taper` group hidden, 2 mirrored SVG `<polygon>` shapes rendered for both single-point (`thread M6 4mm`) and multi-form (`multi 3T M6x1.0`, `teeth=3`, `pitch=1`).

![Single-point threadmill in Tool Editor](./screenshots/01-tool-editor-single.png)
![Multi-form 3T threadmill in Tool Editor](./screenshots/01-tool-editor-multiform.png)

### 02 — Internal Blind Hole: ISO Metric M6×1.0 (RH Climb, 3+1 Passes)
- Workspace: [02-internal-blind-m6.kmz](./02-internal-blind-m6.kmz)
- Verified `152` CCW `G3` helical arcs (`0` `G1+I/J`), `minArcZ = 4.75 mm` (`bottomClear = 0.5`), centerline feed compensated `750 → 250 mm/min`, crisp 3D threads inside blind hole.

![M6 blind hole preview](./screenshots/02-internal-blind-m6-preview.png)
![M6 blind hole 3D animation](./screenshots/02-internal-blind-m6-anim.png)

### 03 — Internal Through-Hole: ISO Metric M8×1.25 (Open Bore at Z = 0)
- Workspace: [03-internal-through-m8.kmz](./03-internal-through-m8.kmz)
- Verified `84` `G3` arcs extending to `Z = -0.6875 mm` (`thru = 1.0`), clean open bore clipped at `Z = 0`.

![M8 through-hole preview](./screenshots/03-internal-through-m8-preview.png)
![M8 through-hole 3D animation](./screenshots/03-internal-through-m8-anim.png)

### 04 — External Boss: ISO Metric M8×1.25 (RH Climb, Top-Down G2)
- Workspace: [04-external-boss-m8.kmz](./04-external-boss-m8.kmz)
- Verified `110` top-down CW `G2` helical arcs (`dz < 0` preserved), `6` opposite-winding CCW `G3` C¹ external lead-in/out arcs, upscaled feed `647.4329 mm/min`, crisp external threads around boss.

![M8 external boss preview](./screenshots/04-external-boss-m8-preview.png)
![M8 external boss 3D animation](./screenshots/04-external-boss-m8-anim.png)

### 05 — Left-Hand Internal Conventional: M8×1.25 (CW G2 Bottom-Up)
- Workspace: [05-left-hand-internal-conv.kmz](./05-left-hand-internal-conv.kmz)
- Verified `62` CW `G2` bottom-up arcs (`0` `G3`), `minArcZ = 4.8125 mm`.

![Left-hand internal conventional preview](./screenshots/05-left-hand-internal-conv-preview.png)
![Left-hand internal conventional 3D animation](./screenshots/05-left-hand-internal-conv-anim.png)

### 06 — Multi-Form 8-Tooth Single-Turn: M6×1.0
- Workspace: [06-multiform-single-turn.kmz](./06-multiform-single-turn.kmz)
- Verified exactly `12` `G3` arcs (`2 passes × [lead-in + 4×90° helix + lead-out]`), `Z = 4.625..5.75 mm`, all 8 thread ridges carved simultaneously.

![Multi-form 8T single-turn preview](./screenshots/06-multiform-single-turn-preview.png)
![Multi-form 8T single-turn 3D animation](./screenshots/06-multiform-single-turn-anim.png)

### 07 — Multi-Form 3-Tooth Deep Phased Zones: M6×1.0
- Workspace: [07-multiform-deep-phased.kmz](./07-multiform-deep-phased.kmz)
- Verified `30` `G3` arcs (`5` phased zones stepped by `2.0 mm`), seamless phase alignment across full 11 mm depth.

![Multi-form 3T deep phased preview](./screenshots/07-multiform-deep-phased-preview.png)
![Multi-form 3T deep phased 3D animation](./screenshots/07-multiform-deep-phased-anim.png)

### 08 — Imperial Presets: 1/4-20 UNC (+0.08 Fit Offset) & 1/4-28 UNF
- Workspace: [08-imperial-unc-unf.kmz](./08-imperial-unc-unf.kmz)
- Verified `144` `G3` arcs using imperial tool #9 (`0.18 in`), feeds `173.3748` and `168 mm/min`, two independent local Manifold patches.

![Imperial UNC and UNF preview](./screenshots/08-imperial-unc-unf-preview.png)
![Imperial UNC and UNF 3D animation](./screenshots/08-imperial-unc-unf-anim.png)

### 09 — Custom Mode, Major Reference Diameter, Equal Stepover & Linearized G1 Fallback
- Workspace: [09-custom-major-equal-g1.kmz](./09-custom-major-equal-g1.kmz)
- Verified `0` alerts, `0` `G2`/`G3`, `1012` linearized thread `G1` moves, custom `1.5 mm` pitch threads inside Ø10.0 mm major-ref hole with no central island.

![Custom major-ref equal G1 preview](./screenshots/09-custom-major-equal-g1-preview.png)
![Custom major-ref equal G1 3D animation](./screenshots/09-custom-major-equal-g1-anim.png)

### 10 — Multi-Hole Match Selection & Overlapping Patch Merging
- Workspace: [10-multi-hole-match-merge.kmz](./10-multi-hole-match-merge.kmz)
- Verified `cam_cylinder_match` selected all `4` Ø5.0 mm holes and excluded the Ø8.0 mm decoy hole; `136` `G3` arcs; adjacent holes at `x = -10` and `x = -3` seamlessly share one merged Manifold patch.

![Multi-hole match cylinder highlights](./screenshots/10-multi-hole-match-merge-select.png)
![Multi-hole merged patch 3D animation](./screenshots/10-multi-hole-match-merge-anim.png)

### 11 — Stepped Counterbore + Explicit `threadDepth` + Post-Thread Endmill Cut
- Workspace: [11-counterbore-post-chamfer.kmz](./11-counterbore-post-chamfer.kmz)
- Verified `44` `G3` arcs (`minArcZ = 5.75 mm` honoring `threadDepth = 5.5`), counterbore preserved, post-thread 3 mm endmill `level` op subtracted from active patch.

![Counterbore and post-thread level preview](./screenshots/11-counterbore-post-chamfer-preview.png)
![Counterbore and post-thread level 3D animation](./screenshots/11-counterbore-post-chamfer-anim.png)

### 12 — Safety Guards (Fit, Multi-Form Pitch Mismatch, Tool Type & Flute Reach)
- Workspace: [12-safety-guards.kmz](./12-safety-guards.kmz)
- Verified all 4 checks: oversized tool blocked, multi-form pitch mismatch blocked, non-threadmill blocked without override, and short flute reach warned without blocking (`28` `G3` arcs).

![Safety guard live warning alert](./screenshots/12-safety-guards-alerts.png)

### 13 — Origin Top (Z < 0), Off-Center Alignment & `outputInvertX` Handedness
- Workspace: [13-origin-top-and-invert-x.kmz](./13-origin-top-and-invert-x.kmz)
- Verified strictly negative Z (`-9.26..-0.01 mm`), `outputInvertX = true` flips `76` `G3` arcs → `76` `G2` arcs, dead-center alignment at `(6, -4)` (`X 21.00, Y 11.00, Z 1.99`).

![Origin top off-center preview](./screenshots/13-origin-top-and-invert-x-preview.png)
![Origin top off-center 3D animation](./screenshots/13-origin-top-and-invert-x-anim.png)

### 14 — 4th-Axis Indexed Mode & `anim-3d` Revolved Toothed Cutter
- Workspace: [14-indexed-anim3d-threadmill.kmz](./14-indexed-anim3d-threadmill.kmz)
- Verified `38` `G3` arcs in indexed mode and revolved toothed `threadmill` Manifold cutter rendered cleanly in `anim-3d`.

![Indexed mode preview](./screenshots/14-indexed-anim3d-threadmill-preview.png)
![Indexed mode anim-3d toothed cutter](./screenshots/14-indexed-anim3d-threadmill-anim3d.png)

---

## Re-Running the Suites

```bash
cd /home/jeff/code/grid-apps
node --experimental-vm-modules test/cam-thread.mjs
node --experimental-vm-modules test/fdm-belt-loop.mjs
node --experimental-vm-modules test/cam-thread-e2e.mjs
```
