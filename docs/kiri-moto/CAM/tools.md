---
description: Tool options for the CAM mode
---

# Tools

The Tool menu can be accessed from the top-right corner dropdown.

![](/img/CAM/toolsTab.png)

Once selected, the Tool menu provides options to create, copy, edit, and delete tools.  
Additionally, tools can be imported and exported as `.km` files. The file format is binary-encoded and not human-readable, so don't try to edit it with a text editor.

![](/img/CAM/toolMenu.png)

Kiri:Moto currently supports six types of tools:

- End Mills (`flat end`)
- Ball Mills (`ball end`)
- Taper Mills (`taper tip`)
- Taper Ball Mills (`taper ball`)
- Drills (`drill bit`)
- Thread Mills (`thread mill`)

## Thread Mills

Thread mills are dedicated cutters for the [Thread](./ops#thread) operation. They support both single-point (`teeth = 1`) and multi-form (`teeth > 1`) profiles, and the Tool Editor renders a live V-tooth silhouette preview showing the teeth, reduced relief neck, and shank as you edit values.

![Single-point threadmill in the Tool Editor](/img/CAM/threadmill-single.png)

![Multi-form threadmill in the Tool Editor](/img/CAM/threadmill-multiform.png)

### Thread Mill Parameters

| Parameter    | Description                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flute diam` | Outer cutting diameter of the teeth (also used for radial clearance checks inside internal holes).                                                                              |
| `flute len`  | Total cutter reach from the tip to the shank transition. Used for non-blocking reach warnings if thread depth exceeds flute length.                                             |
| `neck diam`  | Reduced relief neck diameter behind the cutting teeth (defaults to `0.6 × flute diam`).                                                                                         |
| `angle`      | Included V-tooth angle in degrees (defaults to `60°` for ISO Metric and Unified UNC/UNF).                                                                                       |
| `teeth`      | Number of axial cutting teeth (`1` for single-point, `> 1` for multi-form).                                                                                                     |
| `pitch`      | Fixed tooth spacing on the cutter. Leave at `0` for single-point tools so the operation pitch governs tooth spacing; set `> 0` for multi-form tools (checked within `0.01 mm`). |

### Tool Zero Convention

`Z = 0` is located at the flat bottom tip of the threadmill. The lowest V-tooth crest sits `0.5 × pitch` above `Z = 0` with an ISO/ASME `pitch / 8` crest flat.

### Built-In Sample Tools

New default workspaces include two ready-to-use single-point thread mills:

- **`thread M6 4mm`** (T8, metric) — 4 mm cutting diameter, 2.4 mm neck, 16 mm reach, 60° angle, 1 tooth, variable pitch (`0`).
- **`thread 1/4-20`** (T9, imperial) — 0.18 in cutting diameter, 0.11 in neck, 0.65 in reach, 60° angle, 1 tooth, variable pitch (`0`).
