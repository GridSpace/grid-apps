const { subscribe } = require('node:diagnostics_channel');
const fs = require('node:fs/promises');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const HISTORY_SECONDS = 60;
const CAPTURE_SECONDS = 30;
const SLOW_MS = 5000;
const SAMPLE_LIMIT = 24;
const TRACKED_LIMIT = 1024;
const SLOW_DETAIL_LIMIT = 32;
const REPORT_LIMIT = 4;
const recorder = Symbol.for('gridspace.traffic-audit');

module.exports = function startTrafficAudit(logDir) {
    if (globalThis[recorder]) return;
    globalThis[recorder] = true;

    const directory = path.resolve(logDir, 'traffic-audit');
    const instance = /^\d{1,9}$/.test(process.env.NODE_APP_INSTANCE) ? process.env.NODE_APP_INSTANCE : '0';
    const timeline = new Map();
    const tracked = new Map();
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();

    let inFlight = 0;
    let incident;
    let writing = false;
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
        const report = { ...incident, pid: process.pid, ...summarize(incident.seconds) };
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

    function markSlow(entry, now) {
        entry.reported = true;
        const bucket = getBucket(now);
        if (incident && bucket.second > incident.triggerSecond + CAPTURE_SECONDS) finishIncident();
        if (!incident) {
            incident = {
                triggerSecond: bucket.second,
                inFlightAtTrigger: inFlight,
                oldestAtTrigger: Array.from(tracked.values()).slice(0, 16).map(item => ({
                    ...item.details, ageMs: Math.round(now - item.started)
                })),
                slowCount: 0,
                slowRequests: [],
                seconds: Array.from(timeline.values())
            };
        }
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

    setInterval(() => {
        const now = performance.now();
        const bucket = getBucket(now);
        const cpu = process.cpuUsage();
        bucket.process = {
            intervalMs: Math.round(now - lastTick),
            cpuUserMs: (cpu.user - lastCpu.user) / 1000,
            cpuSystemMs: (cpu.system - lastCpu.system) / 1000,
            eventLoopP99Ms: loopDelay.count ? loopDelay.percentile(99) / 1e6 : null,
            eventLoopMaxMs: loopDelay.count ? loopDelay.max / 1e6 : null
        };
        loopDelay.reset();
        lastTick = now;
        lastCpu = cpu;

        if (incident && bucket.second > incident.triggerSecond + CAPTURE_SECONDS) {
            finishIncident();
        }

        for (const entry of tracked.values()) {
            if (now - entry.started < SLOW_MS) break;
            if (!entry.reported) markSlow(entry, now);
        }
    }, 1000).unref();
};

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
    console.log(`[traffic-audit] ${report.slowCount} slow request(s) recorded in ${file}`);
}
