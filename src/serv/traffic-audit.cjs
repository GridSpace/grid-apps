const { subscribe } = require('node:diagnostics_channel');
const fs = require('node:fs/promises');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const HISTORY_SECONDS = 60;
const CAPTURE_SECONDS = 30;
const SLOW_MS = 5000;
const STALL_MS = 500;
const TICK_MS = 1000;
const SAMPLE_LIMIT = 24;
const TRACKED_LIMIT = 1024;
const SLOW_DETAIL_LIMIT = 32;
const WS_SENDER_LIMIT = 64;
const SCAN_LIMIT = 64;
const REPORT_LIMIT = 4;
const recorder = Symbol.for('gridspace.traffic-audit');
const pong = Buffer.from('pong');
const scanPrefixes = {
    'app-oshp': ['session/'],
    'cam-anim': ['/cam-anim/'],
    'ext-sync': ['/mail/', '/pend/']
};

module.exports = function startTrafficAudit(logDir) {
    if (globalThis[recorder]) return globalThis[recorder];

    const directory = path.resolve(logDir, 'traffic-audit');
    const instance = /^\d{1,9}$/.test(process.env.NODE_APP_INSTANCE) ? process.env.NODE_APP_INSTANCE : '0';
    const timeline = new Map();
    const tracked = new Map();
    const activeScans = new Map();
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();

    let inFlight = 0;
    let activeSockets = 0;
    let webSocket = socketCounters();
    const senders = new Map();
    let incident;
    let writing = false;
    let nextScanId = 0;
    let lastTick = performance.now();
    let lastCpu = process.cpuUsage();

    function getSecond(now) {
        return Math.floor((performance.timeOrigin + now) / 1000);
    }

    function getBucket(now) {
        const second = getSecond(now);
        if (!timeline.has(second)) {
            const bucket = {
                second, started: 0, finished: 0, disconnected: 0, untracked: 0,
                inFlight, peakInFlight: inFlight, samples: []
            };
            timeline.set(second, bucket);
            if (incident && second <= incident.triggerSecond + CAPTURE_SECONDS) {
                incident.seconds.push(bucket);
            }
            for (const oldest of timeline.keys()) {
                if (oldest >= second - HISTORY_SECONDS) break;
                timeline.delete(oldest);
            }
        }
        return timeline.get(second);
    }

    function finishIncident() {
        const report = {
            ...incident,
            pid: process.pid,
            netDbScansAtSave: snapshotScans(performance.now()),
            ...summarize(incident.seconds)
        };
        incident = undefined;
        if (writing) {
            console.error('[traffic-audit] Skipped an incident while the previous report was still being written');
            return;
        }
        writing = true;
        saveReport(directory, instance, report)
            .catch(error => console.error('[traffic-audit]', error.message))
            .finally(() => { writing = false });
    }

    function captureIncident(trigger, now) {
        const bucket = getBucket(now);
        if (incident && bucket.second > incident.triggerSecond + CAPTURE_SECONDS) finishIncident();
        if (!incident) {
            incident = {
                trigger,
                triggerSecond: bucket.second,
                inFlightAtTrigger: inFlight,
                activeSocketsAtTrigger: activeSockets,
                netDbScansAtTrigger: snapshotScans(now),
                oldestAtTrigger: Array.from(tracked.values()).slice(0, 16).map(item => ({
                    ...item.details, ageMs: Math.round(now - item.started)
                })),
                slowCount: 0,
                stallCount: 0,
                slowRequests: [],
                seconds: Array.from(timeline.values())
            };
        }
    }

    function markSlow(entry, now) {
        entry.reported = true;
        captureIncident('slow-http', now);
        incident.slowCount++;
        if (incident.slowRequests.length < SLOW_DETAIL_LIMIT) {
            entry.slow = {
                ...entry.details,
                startedAt: new Date(performance.timeOrigin + entry.started).toISOString(),
                ageAtDetectionMs: Math.round(now - entry.started),
                outcome: 'in-flight'
            };
            incident.slowRequests.push(entry.slow);
        }
    }

    subscribe('http.server.request.start', ({ request, response, socket }) => {
        const now = performance.now();
        const bucket = getBucket(now);
        inFlight++;
        bucket.inFlight = inFlight;
        bucket.peakInFlight = Math.max(bucket.peakInFlight, inFlight);
        bucket.started++;

        // Reservoir sampling gives late arrivals in a busy second a chance to appear.
        const sampleIndex = bucket.started <= SAMPLE_LIMIT ? bucket.samples.length :
            Math.floor(Math.random() * bucket.started);
        const track = tracked.size < TRACKED_LIMIT;
        const details = track || sampleIndex < SAMPLE_LIMIT ? describeRequest(request, socket) : null;
        if (sampleIndex < SAMPLE_LIMIT) bucket.samples[sampleIndex] = details;
        const entry = track ? { details, started: now } : null;
        if (entry) tracked.set(response, entry);
        else bucket.untracked++;

        function complete() {
            response.removeListener('finish', complete);
            response.removeListener('close', complete);
            const now = performance.now();
            const bucket = getBucket(now);
            const finished = response.writableFinished;
            if (entry) {
                if (!entry.reported && now - entry.started >= SLOW_MS) markSlow(entry, now);
                tracked.delete(response);
                if (entry.slow) {
                    entry.slow.outcome = finished ? 'finished' : 'disconnected';
                    entry.slow.durationMs = Math.round(now - entry.started);
                    entry.slow.status = response.headersSent ? response.statusCode : null;
                }
            }
            if (finished) bucket.finished++;
            else bucket.disconnected++;
            bucket.inFlight = --inFlight;
        }

        response.once('finish', complete);
        response.once('close', complete);
    });

    function observeWebSocket(handler) {
        return (ws, request) => {
            const sender = describeRequest(request, request.socket);
            const key = JSON.stringify([sender.host, sender.path, sender.peer, sender.cfConnectingIp]);
            activeSockets++;
            webSocket.opened++;

            ws.once('close', () => {
                activeSockets--;
                webSocket.closed++;
            });
            ws.on('message', (data, isBinary) => {
                const bytes = Array.isArray(data) ? data.reduce((size, fragment) => size + fragment.length, 0) :
                    data.byteLength ?? data.size;
                webSocket.messages++;
                webSocket.bytes += bytes;
                // ws delivers text messages as Buffers. Site telemetry sends an application-level pong.
                if (!isBinary && bytes === pong.length && data.equals(pong)) {
                    webSocket.heartbeats++;
                    return;
                }
                if (!isBinary && data[0] === 123) webSocket.jsonMessages++;

                let count = senders.get(key);
                if (!count) {
                    if (senders.size >= WS_SENDER_LIMIT) {
                        webSocket.unattributedMessages++;
                        webSocket.unattributedBytes += bytes;
                        return;
                    }
                    count = { ...sender, messages: 0, bytes: 0 };
                    senders.set(key, count);
                }
                count.messages++;
                count.bytes += bytes;
            });
            return handler(ws, request);
        };
    }

    function snapshotScans(now) {
        return Array.from(activeScans.values(), scan => ({
            ...scan.details,
            elapsedMs: Math.round(now - scan.started),
            records: scan.records
        }));
    }

    function observeNetDbScans(client, app, moduleName) {
        const { list } = client;
        const prefixes = scanPrefixes[moduleName];

        client.list = function(options, onRecord, flags) {
            const prefix = options?.pre;
            if (typeof onRecord !== 'function' || !prefixes.includes(prefix)) {
                return list.apply(this, arguments);
            }

            const started = performance.now();
            if (activeScans.size >= SCAN_LIMIT) {
                const bucket = getBucket(started);
                bucket.netDbScansUntracked = (bucket.netDbScansUntracked || 0) + 1;
                return list.apply(this, arguments);
            }

            const id = ++nextScanId;
            const details = { id, app, module: moduleName, prefix, startedAtMs: Math.round(performance.timeOrigin + started) };
            const scan = { details, started, records: 0 };
            activeScans.set(id, scan);
            addScanEvent(started, { ...details, phase: 'started' });

            const finish = phase => {
                const now = performance.now();
                activeScans.delete(id);
                addScanEvent(now, {
                    ...details,
                    phase,
                    finishedAtMs: Math.round(performance.timeOrigin + now),
                    elapsedMs: Math.round(now - started),
                    records: scan.records
                });
            };

            let result;
            try {
                result = list.call(this, options, function() {
                    scan.records++;
                    return onRecord.apply(this, arguments);
                }, flags);
            } catch (error) {
                finish('failed');
                throw error;
            }
            return result.then(value => {
                finish('finished');
                return value;
            }, error => {
                finish('failed');
                throw error;
            });
        };
    }

    function addScanEvent(now, event) {
        const bucket = getBucket(now);
        bucket.netDbScans ??= [];
        if (bucket.netDbScans.length < SCAN_LIMIT) {
            bucket.netDbScans.push(event);
        } else {
            bucket.netDbScanEventsDropped = (bucket.netDbScanEventsDropped || 0) + 1;
        }
    }

    setInterval(() => {
        const now = performance.now();
        const bucket = getBucket(now);
        const cpu = process.cpuUsage();
        const intervalMs = Math.round(now - lastTick);
        const timerDelayMs = Math.max(0, intervalMs - TICK_MS);
        bucket.process = {
            intervalMs,
            timerDelayMs,
            cpuUserMs: (cpu.user - lastCpu.user) / 1000,
            cpuSystemMs: (cpu.system - lastCpu.system) / 1000,
            eventLoopP99Ms: loopDelay.count ? loopDelay.percentile(99) / 1e6 : null,
            eventLoopMaxMs: loopDelay.count ? loopDelay.max / 1e6 : null
        };
        const sources = [...senders.values()];
        bucket.webSocket ??= [];
        bucket.webSocket.push({
            ...webSocket,
            active: activeSockets,
            topByMessages: sources.sort((a, b) => b.messages - a.messages).slice(0, 5),
            topByBytes: sources.sort((a, b) => b.bytes - a.bytes).slice(0, 5)
        });
        webSocket = socketCounters();
        senders.clear();
        loopDelay.reset();
        lastTick = now;
        lastCpu = cpu;

        if (incident && bucket.second > incident.triggerSecond + CAPTURE_SECONDS) {
            finishIncident();
        }

        if (timerDelayMs >= STALL_MS || bucket.process.eventLoopMaxMs >= STALL_MS) {
            captureIncident('event-loop-stall', now);
            incident.stallCount++;
        }

        for (const entry of tracked.values()) {
            if (now - entry.started < SLOW_MS) break;
            if (!entry.reported) markSlow(entry, now);
        }
    }, TICK_MS).unref();

    return globalThis[recorder] = { observeWebSocket, observeNetDbScans };
};

function socketCounters() {
    return {
        opened: 0, closed: 0, messages: 0, bytes: 0, heartbeats: 0, jsonMessages: 0,
        unattributedMessages: 0, unattributedBytes: 0
    };
}

function describeRequest(request, socket) {
    const headers = request.headers;
    const target = (request.url || '').slice(0, 256);
    const pathEnd = target.search(/[?#]/);
    const pathname = target.startsWith('/') ? (pathEnd < 0 ? target : target.slice(0, pathEnd)) :
        target === '*' ? '*' : '(non-origin-form)';
    return {
        method: (request.method || '').slice(0, 16),
        host: (headers.host || '').slice(0, 128),
        path: pathname,
        userAgent: (headers['user-agent'] || '').slice(0, 160),
        peer: socket.remoteAddress,
        cfConnectingIp: (headers['cf-connecting-ip'] || '').slice(0, 64),
        cfRay: (headers['cf-ray'] || '').slice(0, 64)
    };
}

function summarize(seconds) {
    const paths = new Map();
    const peers = new Map();
    const claimedClients = new Map();
    for (const { started, samples } of seconds) {
        if (!samples.length) continue;
        const weight = started / samples.length;
        for (const entry of samples) {
            addEstimate(paths, `${entry.host} ${entry.path}`, weight);
            addEstimate(peers, entry.peer, weight);
            addEstimate(claimedClients, entry.cfConnectingIp, weight);
        }
    }
    return {
        topPaths: topEstimates(paths),
        topPeers: topEstimates(peers),
        topClaimedCloudflareClients: topEstimates(claimedClients)
    };
}

function addEstimate(counts, key, weight) {
    if (key) counts.set(key, (counts.get(key) || 0) + weight);
}

function topEstimates(counts) {
    return Array.from(counts).sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([ value, count ]) => ({ value, estimatedRequests: Math.round(count) }));
}

async function saveReport(directory, instance, report) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const slots = await Promise.all(Array.from({ length: REPORT_LIMIT }, async (_, index) => {
        const file = path.join(directory, `incident-${instance}-${index + 1}.json`);
        const timestamp = await fs.stat(file).then(stat => stat.mtimeMs, error => {
            if (error.code === 'ENOENT') return -Infinity;
            throw error;
        });
        return { file, timestamp };
    }));
    const { file } = slots.sort((a, b) => a.timestamp - b.timestamp)[0];
    const temporary = path.join(directory, `.incident-${instance}.tmp`);
    await fs.writeFile(temporary, JSON.stringify(report), { mode: 0o600 });
    await fs.rename(temporary, file);
    console.log(`[traffic-audit] ${report.slowCount} slow request(s), ${report.stallCount} event-loop stall(s) recorded in ${file}`);
}
