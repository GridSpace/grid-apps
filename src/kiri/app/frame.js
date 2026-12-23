/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Frame Message API for iframe integration.
 *
 * Enables parent windows to control embedded Kiri:Moto instances via postMessage.
 * Controlled by api.feature.frame flag.
 *
 * Supported message types:
 * - connect: Set parent window origin for cross-domain messaging.
 * - mode: Set operating mode (FDM, CAM, SLA, LASER, etc.)
 * - view: Set view mode (ARRANGE, SLICE, PREVIEW, etc.)
 * - function: Call api.function methods (slice, print, export, etc.)
 * - event: Subscribe to events
 * - emit: Emit events
 * - get: Query state (mode, device, process, widgets)
 * - set: Update state
 * - features: Update feature flags
 * - device/process/controller: Update settings
 * - parse: Parse and load file data (STL, OBJ, 3MF, SVG)
 * - load: Load URL
 * - clear: Clear platform
 * - alert: Show alert
 * - progress: Update progress bar
 */

import { api } from './api.js';
import { load } from '../../load/file.js';
import { newWidget } from './widget.js';
import { VIEWS } from './consts.js';
import { widgets } from './widgets.js';

/**
 * Frame message API listener.
 * Handles postMessage communication between parent window and embedded Kiri:Moto.
 */

let kiriMotoTargetOrigin = null

// commands received during startup wait here until the app has loaded
let loaded = false;
const held = [];

api.event.on('load-done', () => {
    loaded = true;
    // one microtask each so that a failing command does not drop the rest
    held.splice(0).forEach(queueMicrotask);
});

window.addEventListener('message', msg => {
    const { event, feature } = api;

    if (!feature.frame) return;

    const { origin, source, target, data } = msg;

    if (source.window === target.window) return;

    const send = (message) => {
      try {
        source.window.postMessage(message, kiriMotoTargetOrigin);
      } catch (error) {
        if (error.name !== 'DataCloneError') throw error;
        // Some message data can't be sent via postMessage; for instance `init-done` carries a Stats object with it.
        // In that case, just send the event name with no data
        source.window.postMessage({event: message.event}, kiriMotoTargetOrigin);
      }
    }

    if (data.connect) {
      kiriMotoTargetOrigin = data.connect
      send({event: 'connected', data: 'OK'});
    }

    // subscribe right away so a parent can listen for startup events
    if (data.event) {
        event.on(data.event, (evd) => {
            send({event: data.event, data: evd});
        });
    }

    // set flags right away because startup reads some of them (e.g. seed)
    if (data.features) {
        Object.assign(feature, data.features);
    }

    if (loaded) {
        handleCommands(data, send);
    } else {
        held.push(() => handleCommands(data, send));
    }
});

function handleCommands(data, send) {
    const { conf, event, platform, settings, show } = api;

    if (data.mode) {
        api.mode.set(data.mode.toUpperCase());
    }

    if (data.view) {
        api.view.set(VIEWS[data.view.toUpperCase()]);
    }

    if (data.function) {
        const cb = data.callback ? (output) => {
            send({event:`${data.function}.done`, data: output});
        } : undefined;
        api.function[data.function.toLowerCase()](cb);
    }

    if (data.emit) {
        event.emit(data.emit, data.message)
    }

    if (data.get) switch (data.get) {
        case "mode": send({mode: settings.mode()}); break;
        case "device": send({device: settings.dev()}); break;
        case "process": send({process: settings.proc()}); break;
        case "widgets": send({widgets: widgets.all().map(w => {
            return {
                id: w.id,
                meta: w.meta,
                track: w.track,
            }
        })}); break;
        default: send({all: settings}); break;

    }

    if (data.set) switch (data.set) {
        case "":
            break;
    }

    if (data.features) {
        api.show.controls(api.feature.controls);
    }

    if (data.device) {
        Object.assign(settings.dev(), data.device);
        conf.save();
    }

    if (data.process){
        Object.assign(settings.proc(), data.process);
        conf.save();
    }

    if (data.controller){
        let ctrl = settings.ctrl();
        Object.assign(ctrl, data.controller);
        api.event.emit("set.threaded", ctrl.threaded);
        conf.save();
    }

    if (data.parse) {
        let bin = data.parse;
        let widget;
        switch ((data.type || 'stl').toLowerCase()) {
            case 'gcode':
                api.function.parse(bin, 'gcode');
                break;
            case 'stl':
                if (!bin.buffer) bin = new Float32Array(bin).buffer;
                new load.STL().parse(bin, vertices => {
                    platform.add(widget = newWidget().loadVertices(vertices));
                    send({event: "parsed", data: [ widget.id ]});
                });
                break;
            case 'obj':
                // todo
                break;
            case '3mf':
                // todo
                break;
            case 'svg':
                let wid = [];
                for (let svg of load.SVG.parse(bin)) {
                    if (!(svg && svg.length)) continue;
                    platform.add(widget = newWidget().loadVertices(svg.toFloat32()));
                    wid.push(widget.id);
                }
                send({event: "parsed", data: wid});
                break;
        }
    }

    if (data.load) {
        platform.load(data.load, (verts, widget) => {
            send({event: "loaded", data: [ widget.id ]});
        })
    };

    if (data.clear) {
        platform.clear();
    }

    if (data.alert) {
        show.alert(data.alert, data.time);
    }

    if (data.progress >= 0) {
        show.progress(data.progress, data.message);
    }
}
