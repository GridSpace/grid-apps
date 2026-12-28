---
description: Using variables, math expressions, tool properties, and G-code templates in CAM mode
---

# Variables & Expressions

CAM mode supports user-defined variables and safe mathematical expressions across operation numeric fields, contour/lathe filters, and custom G-code macros. Variables let you parameterize stepdowns, stepovers, feeds, stock clearances, and tool-relative cuts in one place instead of editing every operation individually.

![CAM Variables pane and Rough operation popup showing live expression previews](/img/CAM/variables/hero-overview.png)

In the example above, `step_z` references `tool.diam` so it displays `(per-op)` in the **Variables** pane, while `feed_base` evaluates to `→ 1200` and `finish_feed` evaluates to `→ 900`. Inside the open **Rough** operation, `Step Down` (`=step_z`) previews `→ 3` for the selected 6 mm endmill and `Feed Rate` (`=feed_base`) previews `→ 1200`, while **Outline** reuses `=step_z` and `=finish_feed` with no warnings or errors.

---

## Variables Pane

In CAM mode, the collapsible **variables** pane appears in the right-hand panel between **objects** and **operation list**.

![CAM Variables pane showing plain values, expressions, per-op tool expressions, an unused warning, and an error](/img/CAM/variables/variables-pane.png)

- **Add a variable**: Click the **+** button at the bottom of the pane to append a new `name = val / =expr` row.
- **Edit inline**: Type directly into the name or value/expression field. Changes validate live and save when you click away.
- **Keyboard navigation**: Press `Tab` from a variable name to jump to its value, and `Tab` from a value to jump to the next variable's name (or the **+** button on the last row). Press `Shift+Tab` to move backward, and `Enter` or `Space` on the **+** button to add a new variable.
- **Remove a variable**: Click the **×** button on the right side of the row.
- **Live preview**: When a variable's value is an expression, the evaluated value appears underneath the row (e.g., `→ 1200`). Expressions that reference `tool.*` display `(per-op)` because they evaluate separately for each operation's selected tool.
- **Unused variable warnings**: Valid variables that are not referenced directly or transitively by any operation highlight in **yellow** with an `unused` caption (for example, `spare_gap = 1.5` above). You can turn this off under **Preferences → Display → warn on unused variables** (enabled by default).
- **Header buttons**: Click the **?** icon next to **variables** to open this documentation, the upload icon to **Import** variables from JSON, or the download icon to **Export** variables as pretty-printed JSON.

### Importing & Exporting Variables

- **Export**: Opens a read-only, pretty-printed JSON dialog with a one-click **Copy** button (content is pre-selected for quick copying). Plain numeric values export as JSON numbers and expressions export as strings:

![Export variables JSON dialog with pre-selected output and Copy button](/img/CAM/variables/export-dialog.png)

```json
{
  "doc_frac": 0.5,
  "step_z": "=tool.diam * doc_frac",
  "safe_z": "=step_z + 5",
  "feed_base": "=1000 + 200"
}
```

- **Import**: Opens a JSON text entry dialog with live validation accepting the same `{ "name": value }` JSON object format produced by **Export**:
  - **Merge**: Updates existing variables with matching names in place and appends any new ones, keeping untouched variables intact.
  - **Replace**: Replaces the entire variable list for the current profile with the imported entries.
  - Invalid JSON, unsupported value types, or invalid/reserved/duplicate names highlight red and disable importing. Unresolved expressions warn in yellow (for example, if you plan to define or fix a dependency right afterward).

![Import variables JSON dialog with live validation status and Merge/Replace buttons](/img/CAM/variables/import-dialog.png)

### Naming Rules

- Variable names must match `[A-Za-z_][A-Za-z0-9_]*` (start with a letter or underscore, followed by letters, digits, or underscores).
- Names are **case-sensitive** (`doc` and `DOC` are distinct).
- Duplicate variable names are invalid and highlight all conflicting rows in red.
- The following reserved names cannot be used as variable names:
  - Objects & keywords: `tool`, `last_tool`, `vars`, `Infinity`, `NaN`, `true`, `false`
  - Constants: `PI`, `E`
  - Built-in functions: `abs`, `round`, `floor`, `ceil`, `sqrt`, `pow`, `sin`, `cos`, `tan`, `atan2`, `clamp`, `min`, `max`, `deg`, `rad`

Examples:

- Valid: `doc_frac`, `StepOver2`, `_clearance`
- Invalid: `2step` (starts with a digit), `feed-rate` (contains `-`), `tool` (reserved), `PI` (reserved constant)

### Scope & Persistence

- Variables are stored per profile.
- They are automatically saved and loaded with **Settings** profiles, included in `.kmz` workspace exports/imports, and preserved across `flip` operations.
- Renaming or deleting a variable does **not** automatically rewrite references in other variables or operations. Any variable or operation still referencing the old name highlights red as undefined so you can update references explicitly.

---

## Expression Syntax (`=...`)

Prefix any expression with a leading `=` in either a variable's value box or any numeric field of any CAM operation (including `top & bottom` overrides, `index`, `loop` (the 4th-axis operation repeater), and `laser on` numeric fields).

- Plain numbers (without `=`) continue to work normally.
- Left-sidebar CAM settings (Stock, Limits, Tabs, Origin, Output, Expert) remain plain numbers.
- Expressions are evaluated by a safe math expression parser (powered by `jsep`, with no JavaScript `eval()`).

### Operators & Precedence

Listed from highest precedence to lowest:

| Precedence | Operators | Description | Associativity |
| --- | --- | --- | --- |
| 1 | `( ... )` | Grouping parentheses | — |
| 2 | `^`, `**` | Exponentiation (`2 ^ 3 ^ 2 = 512`) | Right |
| 3 | `+`, `-` | Unary plus / minus (wraps power: `-2^2 = -4`, `2^-3 = 0.125`) | Right |
| 4 | `*`, `/`, `%` | Multiplication, division, modulo | Left |
| 5 | `+`, `-` | Addition, subtraction | Left |

### Constants

| Constant | Value |
| --- | --- |
| `PI` | `3.141592653589793` |
| `E` | `2.718281828459045` |

### Built-In Functions

Trigonometric functions operate in **radians**; use `rad()` and `deg()` to convert to and from degrees.

| Function | Arguments | Description |
| --- | --- | --- |
| `abs(x)` | 1 | Absolute value |
| `round(x)` | 1 | Round to nearest integer |
| `floor(x)` | 1 | Round down toward `-Infinity` |
| `ceil(x)` | 1 | Round up toward `+Infinity` |
| `sqrt(x)` | 1 | Square root |
| `sin(x)` | 1 | Sine (radians) |
| `cos(x)` | 1 | Cosine (radians) |
| `tan(x)` | 1 | Tangent (radians) |
| `deg(x)` | 1 | Convert radians to degrees |
| `rad(x)` | 1 | Convert degrees to radians |
| `pow(base, exp)` | 2 | Exponentiation |
| `atan2(y, x)` | 2 | Four-quadrant arctangent (radians) |
| `clamp(x, min, max)` | 3 | Clamp `x` into `[min, max]` |
| `min(a, ...)` | 1 or more | Minimum value |
| `max(a, ...)` | 1 or more | Maximum value |

Quick expression examples:

```text
=2 + 3 * 4              → 14
=(2 + 3) * 4            → 20
=clamp(feed_base, 400, 1500)
=round(rpm_base * 0.8)
=sin(rad(30)) * 10      → 5
```

### Variable Chaining & Cycles

Variables may reference other variables (e.g., `doc_frac = 0.5`, `step_down = =tool.diam * doc_frac`, `retract_z = =step_down + 5`). Circular references (such as `a = =b + 1` and `b = =a + 1`) are detected and highlighted red with the cycle path.

---

## Tool Properties (`tool.*`)

Expressions in operation fields and global variable definitions can read geometry properties from the operation's selected tool via `tool.<property>`. All length properties are automatically converted into the active workspace units (`mm` or `in`).

| Property | Units | Description |
| --- | --- | --- |
| `tool.flute_diam` | length | Cutting flute diameter |
| `tool.diam`, `tool.diameter` | length | Aliases for `tool.flute_diam` |
| `tool.radius` | length | Half of `tool.flute_diam` |
| `tool.flute_len` | length | Cutting flute length |
| `tool.shaft_diam` | length | Shank / shaft diameter |
| `tool.shaft_len` | length | Shank / shaft length |
| `tool.taper_tip`, `tool.tip_diam` | length | Tapered tool tip diameter |
| `tool.taper_angle` | degrees | Taper angle (when tapered) |
| `tool.drill_tip_len` | length | Drill point tip length |
| `tool.number` | integer | Tool number (`T#`) |

### Per-Op Evaluation

- Global variables may reference `tool.*`. In the **variables** pane they show `(per-op)` and are dry-run against a sample tool immediately so syntax errors, unknown property names, undefined variable references, and division by zero are caught right away.
- At slice/preview/export time, each `tool.*`-dependent variable evaluates against that operation's own selected tool.
- Referencing `tool.*` directly (or via a variable) inside a tool-less operation (`index`, `loop` — the 4th-axis operation repeater — or `laser on`) is a blocking error.

Examples (with a 6 mm endmill in a millimeter workspace):

```text
=tool.diam * 0.5         → 3        (50% diameter stepdown)
=min(tool.flute_len, 12) → 12       (cap depth at flute length or 12 mm)
=tool.radius + 0.25      → 3.25     (radius plus stock allowance)
```

---

## Units Behavior

- Expressions, variables, and `tool.*` length properties always evaluate in the active workspace display units (**mm** or **in**, set in Preferences → Units).
- Tool geometry converts automatically between metric/imperial tools and metric/imperial workspaces (for example, a 1/4″ imperial tool reports `tool.diam = 6.35` in a millimeter workspace and `0.25` in an inch workspace).
- Operation fields representing lengths or feeds (e.g., `step down`, `leave`, `feed`, `plunge`, `tolerance`, `top`/`bottom`) scale the evaluated display value to internal millimeters before slicing, matching plain numeric inputs.
- Unitless fields (`step` fraction, `spindle`, `angle`, `steps`, `repeat`, `count`, `dwell`, `power`) are not scaled.

Example comparing the same expression (`=tool.diam * 0.5`) on a `rough` operation using a 1/4″ imperial endmill:

| Workspace Units | `tool.diam` | Evaluated Preview | Internal Value Sent to Slicer |
| --- | --- | --- | --- |
| `mm` | `6.35` | `→ 3.175` | `3.175 mm` |
| `in` | `0.25` | `→ 0.125` | `3.175 mm` (`0.125 × 25.4`) |

---

## Live Validation, Previews, Errors & Warnings

When an operation input contains a leading `=`:

- The input box widens automatically and displays the evaluated result (`→ value`) underneath, updating live whenever variables, tools, or workspace units change.
- Raw expressions remain intact on the operation record; Kiri:Moto evaluates them onto a resolved copy before slicing, previewing, or exporting.

![Rough operation popup and operation list showing valid expressions, yellow clamping and rounding warnings, and a red undefined-variable error](/img/CAM/variables/op-validation.png)

In the screenshot above:

- **Step Over** (`=1.25`) is clamped into `[0.01..1.0]` → yellow border, previews `→ 1`.
- **Step Down** (`=step_z`) evaluates cleanly → previews `→ 3`.
- **Leave Stock** (`=no_such_var`) fails → red border and red left indicator on **Rough** in **Operation List**.
- **Spindle Rpm** (`=12000.4`) rounds to an integer → yellow border, previews `→ 12000`.
- **Feed Rate** (`=feed_base`) evaluates cleanly → previews `→ 1200`.
- **Gcode** shows a yellow left indicator in **Operation List** because it uses `last_tool.diam`.

### Red Highlight — Blocking Error

Triggered by syntax errors, undefined variable names, duplicate variable names, circular references, non-finite results (e.g., division by zero), unknown `tool.*` properties, or using `tool.*` on a tool-less operation.

- Highlights the field (and its operation row in **operation list**) in **red** with the reason in the tooltip and caption.
- Blocks **Slice**, **Preview**, **Animate**, and **Export** if any active operation (enabled and above the blue `|` divider) has an error, displaying an alert naming the operation, field, and error.

### Yellow Highlight — Non-Blocking Warning

Triggered when automatic input coercion alters the evaluated value, when a custom `gcode` op uses `last_tool`, or when a variable is unused:

- **Integer rounding** on integer fields (e.g., `=1000.2` in `spindle` → `1000` warns `rounded 1000.2 → 1000`, whereas `=1000.0` → `1000` does **not** warn).
- **Bounds clamping** on ranged fields (e.g., `=1.5` in `step over` `[0.01..1.0]` → `1` warns `clamped 1.5 → 1 (range 0.01..1)`).
- **Degree normalization** on wrapped degree fields (e.g., `=-90` → `270` warns `normalized -90 → 270`).
- **Unused variables** in the **Variables** pane (e.g., `spare_gap = 1.5` when no operation references `spare_gap`, directly or transitively). Controlled by **Preferences → Display → warn on unused variables**.
- Hovering the input or preview caption shows the exact message. Slicing and exporting proceed using the effective value.

---

## Custom `gcode` Operations & `last_tool.*`

User-defined variables are exposed inside `{...}` macro blocks in `gcode` operations, laser enable/on/off/disable scripts, and device G-code templates (for example, `G0 Z{safe_z}` or `G1 X{x_off + 5}`).

![Custom gcode operation modal showing a yellow warning when last_tool is referenced](/img/CAM/variables/gcode-last-tool.png)

Because `gcode` operations do not have a tool selector:

- Bare `{tool}` keeps Kiri:Moto's built-in tool-number macro.
- Tool geometry properties in custom G-code must use `last_tool.<property>` instead of `tool.<property>`. Writing `{tool.diam}` directly produces an error instructing you to use `last_tool.diam`.
- When `last_tool.<property>` or a `tool.*`-dependent user variable is referenced in a `gcode` operation:
  - **With a preceding active non-`gcode` tool-bearing operation**: Kiri:Moto resolves it against that previous operation's tool and shows a **yellow warning** noting that tool changes emitted by custom G-code are not tracked.
  - **With no preceding tool-bearing operation**: Kiri:Moto shows a **red blocking error** (`No tool has been defined before this gcode operation`) and blocks Slice/Preview/Export.

The `gcode` editor modal validates macros live as you type and displays errors, warnings, and previews below the text area.

---

## Contour & Lathe `filter` Box

The `filter` dialog on `contour` and `lathe` operations evaluates JavaScript filter objects (via `new Function`, matching Kiri:Moto's original `eval()` behavior) so both bounding boxes and custom `slices(slice, index)` callback functions are supported:

- **`contour`**: `{ box: { x: [min, max], y: [min, max], z: [min, max] } }` (any subset of `x`, `y`, `z`, with `null`/`undefined`/`±Infinity` for open bounds) and/or `{ slices(slice, index) { return ...; } }`.
- **`lathe`**: `{ slices(slice, index) { return ...; } }`.

![Contour Layer Filter dialog showing a box filter and its live evaluated preview](/img/CAM/variables/filter-box.png)

CAM variables and tool geometry are injected into the filter scope in active workspace units:

- Access user-defined variables as `vars.<name>` or bare `<name>` (variables whose names collide with JavaScript reserved words remain accessible via `vars.<name>`).
- Access the operation's tool geometry via `tool.<property>`.
- Because Kiri:Moto's internal `box` bounds and `slice` coordinates are always in **millimeters**, multiply workspace-unit values by `25.4` when working in inches.
- The Filter modal validates syntax, referenced variables, and return shape live and displays the evaluated preview underneath (`→ {"box":{...}}` or `→ slices(slice, index) function`).

Example `slices(slice, index)` callback using CAM variables:

```javascript
{
  slices(slice, index) {
    return index >= min_slice && index <= max_slice;
  }
}
```

---

## G-Code Templates (`{vars}`, `gcodeOp`, `{op_vars}`)

CAM mode adds global and per-operation G-code templates that respect **Strip Comments**, the `;; REWRITE-COMMENTS-PARENS` directive, and RML dialect output (RML devices like Roland MDX-50 omit `;` comment templates).

See also [GCode Macros](../gcode-macros) and [Machine Setup](./machines).

### Global `{vars}` Macro

Default `gcodePre` (**Header**) on standard G-code CAM machines begins with `{vars}`. When user-defined variables exist, it emits their un-evaluated raw expressions:

```gcode
; --- variables ---
; doc_frac = 0.5
; step_z = =tool.diam * doc_frac
; safe_z = 12
```

When no variables are defined, `{vars}` emits nothing (no blank line or header). Raw `camVars` are excluded from the `; --- process ---` header dump.

### Per-Operation `gcodeOp` Macro (`{op_vars}`)

In **Machine Setup → G-code Macros**, the **operation** macro (`gcodeOp`) runs at the start of each operation and defaults to:

```gcode
; starting {op_type} op
{op_vars}
```

Available tokens in `gcodeOp`:

- `{op_type}` — operation type (e.g., `rough`, `outline`, `contour`, `gcode`).
- `{op_name}` — `#name` from the operation note, or `{op_type}` if unnamed.
- `{op_vars}` — lists every user-defined variable used **directly or transitively** by the current operation with its evaluated value in active workspace units:

```gcode
; starting rough op
; var step_z = 3
; var doc_frac = 0.5
```

If an operation uses no variables, `{op_vars}` emits nothing.

---

## Examples

### 1. Tool-Relative Depth & Retract

Define in the **variables** pane (mm workspace, 6 mm endmill on `rough`):

```text
doc_frac  = 0.5
step_z    = =tool.diam * doc_frac
safe_z    = =step_z + 5
```

Set `step down` on a `rough` operation to `=step_z`. The field displays `→ 3`, and the exported header and operation block contain:

```gcode
; --- variables ---
; doc_frac = 0.5
; step_z = =tool.diam * doc_frac
; safe_z = =step_z + 5
...
; starting rough op
; var step_z = 3
; var doc_frac = 0.5
```

### 2. Custom `gcode` Operation with `last_tool`

Placed after the `rough` op above:

```gcode
G0 Z{safe_z} ; retract above last cut
; previous tool diameter = {last_tool.diam}
```

Shows a yellow warning that custom G-code tool changes are not tracked, and emits `G0 Z8` and `; previous tool diameter = 6` (with `var safe_z`, `var step_z`, `var doc_frac` listed in `{op_vars}`).

### 3. Parametric `contour` Filter Box

Define `xmin = 10` and `xmax = 40` (millimeter workspace, 6 mm endmill), then enter in the `contour` **filter** box:

```javascript
{
  box: {
    x: [vars.xmin, xmax + tool.radius],
    z: [-10, null]
  }
}
```

Evaluates to `{"box":{"x":[10,43],"z":[-10,null]}}` (`xmax + tool.radius = 40 + 3 = 43`). If your workspace is in inches, multiply length expressions by `25.4` because Kiri:Moto's internal `box` and `slice` coordinates are in millimeters.
