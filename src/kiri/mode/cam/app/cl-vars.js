/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $, h } from '../../../../moto/webui.js';
import { api } from '../../../app/api.js';
import { env, refreshOpStatuses } from './init-ui.js';
import { refreshActivePopOp } from './cl-ops.js';
import {
    exportVarsToJSON,
    formatNumber,
    getUsedVariableNames,
    isExpression,
    mergeVars,
    parseVarsFromJSON,
    validateVarTable,
} from '../core/vars.js';

let initialized = false;

/**
 * Ensure `env.current.process.camVars` exists as an array and return it.
 */
function ensureCamVars() {
    const proc = env.current?.process;
    if (!proc) {
        return null;
    }
    if (!Array.isArray(proc.camVars)) {
        proc.camVars = [];
    }
    return proc.camVars;
}

/**
 * Update error/warning highlights and live evaluated preview captions on every row
 * in `#varlist` without replacing DOM nodes (preserving focus and cursor position).
 */
export function refreshVarStates() {
    const listEl = $('varlist');
    const camVars = env.current?.process?.camVars;
    if (!listEl || !Array.isArray(camVars)) {
        return;
    }
    const statuses = validateVarTable(camVars);
    // Respect the Preferences -> Display -> "warn on unused variables" toggle (enabled by default).
    const warnUnused = env.current?.controller?.warnUnusedVars !== false;
    const usedVars = warnUnused ? getUsedVariableNames(env.current) : null;
    const rows = listEl.querySelectorAll('.cam-var-row');

    rows.forEach((rowEl, index) => {
        const status = statuses[index];
        if (!status) return;

        const nameInput = rowEl.querySelector('.cam-var-name');
        const valueInput = rowEl.querySelector('.cam-var-val');
        const evalEl = rowEl.querySelector('.cam-var-eval');
        const trimmedName = String(camVars[index]?.name ?? '').trim();
        const rawValue = camVars[index]?.value ?? '';
        // Only warn as unused when the row itself is valid so error highlighting takes priority.
        const isUnused = Boolean(warnUnused && status.nameValid && status.valueValid && !usedVars.has(trimmedName));
        const unusedTip = isUnused ? `Variable "${trimmedName}" is not used in any operation` : '';

        if (nameInput) {
            nameInput.classList.toggle('expr-error', !status.nameValid);
            nameInput.classList.toggle('expr-warn', status.nameValid && isUnused);
            nameInput.title = status.nameError || unusedTip || '';
        }
        if (valueInput) {
            valueInput.classList.toggle('expr-error', !status.valueValid);
            valueInput.classList.toggle('expr-warn', status.valueValid && isUnused);
            valueInput.title = status.valueError || unusedTip || '';
        }
        if (evalEl) {
            if (!status.valueValid) {
                evalEl.textContent = status.valueError || 'invalid';
                evalEl.title = status.valueError || '';
                evalEl.classList.remove('hide', 'expr-warn');
                evalEl.classList.add('expr-error');
            } else if (status.perOp) {
                evalEl.textContent = isUnused ? '(per-op) · unused' : '(per-op)';
                evalEl.title = isUnused
                    ? `Evaluated per operation using that operation's tool. ${unusedTip}`
                    : 'Evaluated per operation using that operation\'s tool';
                evalEl.classList.remove('hide', 'expr-error');
                evalEl.classList.toggle('expr-warn', isUnused);
            } else if (isExpression(rawValue) && typeof status.value === 'number') {
                evalEl.textContent = isUnused
                    ? `→ ${formatNumber(status.value)} · unused`
                    : `→ ${formatNumber(status.value)}`;
                evalEl.title = unusedTip;
                evalEl.classList.remove('hide', 'expr-error');
                evalEl.classList.toggle('expr-warn', isUnused);
            } else if (isUnused) {
                evalEl.textContent = 'unused';
                evalEl.title = unusedTip;
                evalEl.classList.remove('hide', 'expr-error');
                evalEl.classList.add('expr-warn');
            } else {
                evalEl.textContent = '';
                evalEl.title = '';
                evalEl.classList.add('hide');
                evalEl.classList.remove('expr-error', 'expr-warn');
            }
        }
    });
}

/**
 * Re-render the CAM `variables` pane list from `env.current.process.camVars`.
 * Skips re-rendering while focus is inside `#varlist` unless `force` is true
 * so live typing is never interrupted by `settings.saved` events.
 */
export function varsRender(force = false) {
    const listEl = $('varlist');
    if (!listEl || !env.isCamMode) {
        return;
    }
    if (!force && listEl.contains(document.activeElement)) {
        refreshVarStates();
        return;
    }
    const camVars = ensureCamVars() || [];
    listEl.innerHTML = '';

    camVars.forEach((entry, index) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'cam-var-row f-col';

        const inputsEl = document.createElement('div');
        inputsEl.className = 'cam-var-inputs f-row a-center';

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'cam-var-name';
        nameInput.placeholder = 'name';
        nameInput.spellcheck = false;
        nameInput.value = entry?.name ?? '';

        const eqSpan = document.createElement('span');
        eqSpan.className = 'cam-var-eq';
        eqSpan.textContent = '=';

        const valueInput = document.createElement('input');
        valueInput.type = 'text';
        valueInput.className = 'cam-var-val';
        valueInput.placeholder = 'val / =expr';
        valueInput.spellcheck = false;
        valueInput.value = entry?.value ?? '';

        const delBtn = document.createElement('label');
        delBtn.className = 'del';
        delBtn.title = 'remove variable';
        delBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';

        const evalEl = document.createElement('div');
        evalEl.className = 'cam-var-eval hide';

        // Stop keydown propagation so Kiri:Moto global shortcuts do not fire while typing variable names/expressions.
        const stopShortcuts = (event) => {
            if (event.key !== 'Escape') {
                event.stopPropagation();
            }
            if (event.key === 'Enter') {
                event.target.blur();
            }
        };

        // Tab moves name -> value -> next row's name -> `#var-add`, skipping the remove button; Shift+Tab reverses.
        const handleNameKeydown = (event) => {
            stopShortcuts(event);
            if (event.key !== 'Tab') {
                return;
            }
            if (!event.shiftKey) {
                event.preventDefault();
                valueInput.focus();
                valueInput.select();
            } else if (index > 0) {
                const prevValues = listEl.querySelectorAll('.cam-var-val');
                const prevValueInput = prevValues[index - 1];
                if (prevValueInput) {
                    event.preventDefault();
                    prevValueInput.focus();
                    prevValueInput.select();
                }
            }
        };

        const handleValueKeydown = (event) => {
            stopShortcuts(event);
            if (event.key !== 'Tab') {
                return;
            }
            if (event.shiftKey) {
                event.preventDefault();
                nameInput.focus();
                nameInput.select();
            } else {
                event.preventDefault();
                const allNames = listEl.querySelectorAll('.cam-var-name');
                const nextNameInput = allNames[index + 1];
                if (nextNameInput) {
                    nextNameInput.focus();
                    nextNameInput.select();
                } else {
                    const addBtn = $('var-add');
                    if (addBtn) {
                        addBtn.focus();
                    }
                }
            }
        };

        const handleLiveEdit = () => {
            // Mutate the variable entry in place without rewriting references across other vars or ops.
            camVars[index] = {
                name: nameInput.value,
                value: valueInput.value,
            };
            refreshVarStates();
            api.function.clear_progress();
            refreshActivePopOp();
            refreshOpStatuses();
        };

        const handleSave = () => {
            api.conf.save();
            refreshVarStates();
            refreshActivePopOp();
            refreshOpStatuses();
        };

        nameInput.addEventListener('keydown', handleNameKeydown);
        nameInput.addEventListener('input', handleLiveEdit);
        nameInput.addEventListener('blur', handleSave);

        valueInput.addEventListener('keydown', handleValueKeydown);
        valueInput.addEventListener('input', handleLiveEdit);
        valueInput.addEventListener('blur', handleSave);

        delBtn.onmousedown = (event) => {
            event.preventDefault();
            event.stopPropagation();
            camVars.splice(index, 1);
            api.function.clear_progress();
            api.conf.save();
            varsRender(true);
            refreshActivePopOp();
            refreshOpStatuses();
        };

        inputsEl.appendChild(nameInput);
        inputsEl.appendChild(eqSpan);
        inputsEl.appendChild(valueInput);
        inputsEl.appendChild(delBtn);

        rowEl.appendChild(inputsEl);
        rowEl.appendChild(evalEl);
        listEl.appendChild(rowEl);
    });

    refreshVarStates();
}

/**
 * Open the pretty-printed copyable JSON export dialog for the active profile's variables.
 */
function openExportDialog() {
    api.dialog.show('any');
    const jsonText = exportVarsToJSON(ensureCamVars() || []);
    const { vars_json_out, vars_copy_btn } = h.bind(
        $('mod-any'), h.div({ id: 'camvars_dialog', class: 'f-col' }, [
            h.label('export variables (json)'),
            h.textarea({ id: 'vars_json_out', rows: 14, cols: 48, readonly: true, spellcheck: false }),
            h.div({ class: 'f-row cam-vars-dialog-actions' }, [
                h.button({ id: 'vars_copy_btn', _: 'copy' }),
                h.button({ _: 'done', onclick: () => api.dialog.hide() }),
            ]),
        ])
    );
    vars_json_out.value = jsonText;
    vars_json_out.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') {
            event.stopPropagation();
        }
    });
    vars_copy_btn.onclick = async () => {
        let copied = false;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(vars_json_out.value);
                copied = true;
            }
        } catch {
            // Fall through to execCommand fallback below when clipboard API is unavailable.
        }
        if (!copied) {
            vars_json_out.focus();
            vars_json_out.select();
            try {
                copied = document.execCommand('copy');
            } catch {
                copied = false;
            }
        }
        if (copied) {
            vars_copy_btn.textContent = 'copied';
            api.show.alert('variables copied to clipboard', 2);
            setTimeout(() => {
                if (vars_copy_btn.isConnected) {
                    vars_copy_btn.textContent = 'copy';
                }
            }, 1500);
        } else {
            api.show.alert('select text and press Ctrl+C to copy', 3);
        }
    };
    vars_json_out.focus();
    vars_json_out.select();
}

/**
 * Open the JSON import dialog with live validation and Merge / Replace actions.
 */
function openImportDialog() {
    api.dialog.show('any');
    const {
        vars_json_in,
        vars_json_status,
        vars_merge_btn,
        vars_replace_btn,
    } = h.bind(
        $('mod-any'), h.div({ id: 'camvars_dialog', class: 'f-col' }, [
            h.label('import variables (json)'),
            h.textarea({
                id: 'vars_json_in',
                rows: 14,
                cols: 48,
                spellcheck: false,
            }),
            h.div({ id: 'vars_json_status', class: 'cam-gcode-status' }),
            h.div({ class: 'f-row cam-vars-dialog-actions' }, [
                h.button({ id: 'vars_merge_btn', _: 'merge', disabled: true }),
                h.button({ id: 'vars_replace_btn', _: 'replace', disabled: true }),
                h.button({ _: 'cancel', onclick: () => api.dialog.hide() }),
            ]),
        ])
    );

    let lastParsed = null;

    const updateImportValidation = () => {
        const result = parseVarsFromJSON(vars_json_in.value);
        if (!result.ok) {
            lastParsed = null;
            vars_json_in.classList.add('expr-error');
            vars_json_in.classList.remove('expr-warn');
            vars_json_status.textContent = result.error;
            vars_json_status.className = 'cam-gcode-status expr-error';
            vars_merge_btn.disabled = true;
            vars_replace_btn.disabled = true;
            return;
        }
        lastParsed = result;
        vars_merge_btn.disabled = false;
        vars_replace_btn.disabled = false;
        vars_json_in.classList.remove('expr-error');

        // Validate expressions against the merged preview so references to existing variables do not falsely warn.
        const mergedPreview = mergeVars(ensureCamVars() || [], result.vars, 'merge');
        const statuses = validateVarTable(mergedPreview);
        const importedNames = new Set(result.vars.map(v => v.name));
        const unresolvedWarnings = [];
        for (let i = 0; i < mergedPreview.length; i++) {
            const name = mergedPreview[i].name.trim();
            if (importedNames.has(name) && !statuses[i].valueValid) {
                unresolvedWarnings.push(`${name}: ${statuses[i].valueError}`);
            }
        }

        if (unresolvedWarnings.length) {
            vars_json_in.classList.add('expr-warn');
            vars_json_status.textContent = `Ready (${result.vars.length} var(s)) — warning: ${unresolvedWarnings.join('; ')}`;
            vars_json_status.className = 'cam-gcode-status expr-warn';
        } else {
            vars_json_in.classList.remove('expr-warn');
            vars_json_status.textContent = `Ready to import ${result.vars.length} variable(s)`;
            vars_json_status.className = 'cam-gcode-status';
        }
    };

    const applyImport = (mode) => {
        if (!lastParsed?.ok) return;
        const proc = env.current?.process;
        if (!proc) return;
        proc.camVars = mergeVars(proc.camVars || [], lastParsed.vars, mode);
        api.function.clear_progress();
        api.conf.save();
        varsRender(true);
        refreshActivePopOp();
        refreshOpStatuses();
        api.dialog.hide();
    };

    vars_json_in.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') {
            event.stopPropagation();
        }
    });
    vars_json_in.addEventListener('input', updateImportValidation);
    vars_merge_btn.onclick = () => applyImport('merge');
    vars_replace_btn.onclick = () => applyImport('replace');

    vars_json_in.placeholder = '{\n  "doc_frac": 0.5,\n  "step_z": "=tool.diam * doc_frac"\n}';
    updateImportValidation();
    vars_json_in.focus();
}

/**
 * Initialize event listeners for the CAM `variables` pane (`+` add button and header import/export icons).
 */
export function initVars() {
    if (initialized) {
        return;
    }
    initialized = true;
    const addBtn = $('var-add');
    if (addBtn) {
        addBtn.onclick = () => {
            const camVars = ensureCamVars();
            if (!camVars) return;
            camVars.push({ name: '', value: '' });
            api.function.clear_progress();
            api.conf.save();
            varsRender(true);
            const listEl = $('varlist');
            const nameInputs = listEl?.querySelectorAll('.cam-var-name');
            if (nameInputs && nameInputs.length) {
                nameInputs[nameInputs.length - 1].focus();
            }
        };
        // Support keyboard activation and Shift+Tab back into the last variable row's value input.
        addBtn.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                addBtn.click();
            } else if (event.key === 'Tab' && event.shiftKey) {
                const valueInputs = $('varlist')?.querySelectorAll('.cam-var-val');
                if (valueInputs && valueInputs.length) {
                    event.preventDefault();
                    event.stopPropagation();
                    const lastVal = valueInputs[valueInputs.length - 1];
                    lastVal.focus();
                    lastVal.select();
                }
            }
        });
    }
    // Re-evaluate unused-variable warnings immediately when Preferences toggles change.
    api.event.on('boolean.update', () => {
        if (env.isCamMode) {
            refreshVarStates();
        }
    });
    const importBtn = $('vars-import');
    if (importBtn) {
        importBtn.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            openImportDialog();
        };
    }
    const exportBtn = $('vars-export');
    if (exportBtn) {
        exportBtn.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            openExportDialog();
        };
    }
}
