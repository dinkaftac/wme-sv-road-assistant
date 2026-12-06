// ==UserScript==
// @name         WME Street View Road Assistant
// @namespace    https://github.com/dinkaftac/wme-sv-road-assistant
// @version      1.0.15-beta
// @description  Manual assistance for editors: proposes draft segments over Street View coverage gaps. Every draft must be reviewed, aligned to the road centerline and checked against current imagery before the editor saves in WME. Nothing is saved automatically and no existing road is modified.
// @author       dinkaftac (https://github.com/dinkaftac)
// @license      MIT
// @homepageURL  https://github.com/dinkaftac/wme-sv-road-assistant
// @supportURL   https://github.com/dinkaftac/wme-sv-road-assistant/issues
// @copyright    2026, dinkaftac
// @match        https://www.waze.com/editor*
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/editor*
// @match        https://beta.waze.com/*/editor*
// @exclude      https://www.waze.com/editor/sdk*
// @exclude      https://www.waze.com/*/editor/sdk*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      mts0.google.com
// @connect      mts1.google.com
// @connect      mts2.google.com
// @connect      mts3.google.com
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// ==/UserScript==

/* global GM_xmlhttpRequest, unsafeWindow */

(function () {
    'use strict';

    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const SCRIPT_ID = 'wme-sv-road-assistant';
    const SCRIPT_NAME = 'WME Street View Road Assistant';
    const VERSION = '1.0.15-beta';
    const LAYER_COVERAGE = 'Street View Coverage';
    const LAYER_CANDIDATE = 'SV Candidate Roads';
    const LAYER_WME_SUGGESTIONS = 'editSuggestions';

    const TILE_FILE = 'mapslt?lyrs=svv&x=${x}&y=${y}&z=${z}&w=256&h=256&style=40';
    const TILE_SERVERS = ['https://mts0.google.com', 'https://mts1.google.com', 'https://mts2.google.com', 'https://mts3.google.com'];
    const CELL_PX = 2;
    const MAX_TILES = 40;
    const TILE_CONCURRENCY = 6;
    const PRESETS = [{
            key: 'street',
            label: 'Street',
            roadType: 1
        }, {
            key: 'primary',
            label: 'Primary Street',
            roadType: 2
        }, {
            key: 'minor',
            label: 'Minor Highway',
            roadType: 7
        }, {
            key: 'major',
            label: 'Major Highway',
            roadType: 6
        }, {
            key: 'private',
            label: 'Private Road',
            roadType: 17
        }, {
            key: 'parking',
            label: 'Parking Road',
            roadType: 20
        }
    ];

    const NEVER_CONNECT = [5, 10, 15, 16, 18, 19];
    const SAFE_PENDING_LIMIT = 30;
    const FINAL_VIEW_PAUSE_MS = 2000;
    const RESPONSIBILITY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
    const ORIENT_REACH = 6;
    const ROAD_TYPE_NAMES = {
        1: 'Street',
        2: 'Primary Street',
        3: 'Freeway',
        4: 'Ramp',
        5: 'Walking Trail',
        6: 'Major Highway',
        7: 'Minor Highway',
        8: 'Off-road',
        10: 'Pedestrian Boardwalk',
        15: 'Ferry',
        16: 'Stairway',
        17: 'Private Road',
        18: 'Railroad',
        19: 'Runway/Taxiway',
        20: 'Parking Lot Road',
        22: 'Alley'
    };
    const roadTypeName = (rt) => ROAD_TYPE_NAMES[rt] || (rt === undefined ? '?' : `type ${rt}`);

    const DEFAULT_SETTINGS = {
        detectionRadius: 20,
        minCandidateLength: 30,
        maxCandidatesStorage: 1000,
        maxDraftCreationBatch: 1,
        maxConvertPerClick: 10,
        maxPendingEdits: 30,
        unverifiedSoftStopPct: 0,
        batchPauseMs: 2000,
        convertDelayMs: 300,
        tileSettleMs: 1500,
        convertZoom: 14,
        minScanZoom: 16,
        focusZoom: 18,
        settingsRev: 17,
        highLockBuffer: 5,
        roadPreset: 'street',
        autoCoverage: true,
        splitAtJunctions: true,
        autoSampleZoom: true,
        sampleZoom: 17,
        maxSampleTiles: 40,
        cellPx: 2,
        showGuide: false,
        responsibilityAcknowledged: false,
        responsibilityAcknowledgedAt: 0,
        workflowMode: 'direct', // 'direct' | 'gated'
        forceResetConvert: false,
        debug: false, // NEW: verbose logging
        theme: 'auto', // 'auto' (follow WME / device) | 'time' | 'day' | 'dark'
        darkFrom: 19, // hours used when theme = 'time'
        darkTo: 7
    };
    let sdk = null;
    const Log = {
        _debug: (() => {
            try {
                return localStorage.getItem('wme-svra-debug') === '1';
            } catch (e) {
                return false;
            }
        })(),
        _ring: [],
        _push(level, a) {
            let line;
            try {
                line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
            } catch (e) {
                line = a.map((x) => String(x)).join(' ');
            }
            this._ring.push(`${new Date().toISOString()} [${level}] ${line}`);
            if (this._ring.length > 200)
                this._ring.shift();
        },
        get debug() {
            return !!Settings.get('debug') || this._debug;
        },
        d(...a) {
            this._push('D', a);
            if (this.debug)
                console.debug(`[${SCRIPT_NAME}]`, ...a);
        },
        i(...a) {
            this._push('I', a);
            console.info(`[${SCRIPT_NAME}]`, ...a);
        },
        w(...a) {
            this._push('W', a);
            console.warn(`[${SCRIPT_NAME}]`, ...a);
        },
        e(...a) {
            this._push('E', a);
            console.error(`[${SCRIPT_NAME}]`, ...a);
        },
        dump() {
            return this._ring.join('\n');
        }
    };
    function safe(label, fn, fallback) {
        try {
            return fn();
        } catch (err) {
            Log.e(`${label} failed`, err);
            return fallback;
        }
    }
    function isPromise(v) {
        return v && typeof v.then === 'function';
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /* ===== GEOMETRY ===== */
    const Geo = {
        R: 6378137,
        rad: (d) => (d * Math.PI) / 180,
        deg: (r) => (r * 180) / Math.PI,
        haversine(a, b) {
            const dLat = Geo.rad(b[1] - a[1]);
            const dLon = Geo.rad(b[0] - a[0]);
            const s = Math.sin(dLat / 2) ** 2 + Math.cos(Geo.rad(a[1])) * Math.cos(Geo.rad(b[1])) * Math.sin(dLon / 2) ** 2;
            return 2 * Geo.R * Math.asin(Math.min(1, Math.sqrt(s)));
        },
        length(coords) {
            let sum = 0;
            for (let i = 1; i < coords.length; i++)
                sum += Geo.haversine(coords[i - 1], coords[i]);
            return sum;
        },
        xy(c, refLat) {
            return [c[0] * 111320 * Math.cos(Geo.rad(refLat)), c[1] * 110540];
        },
        ll(p, refLat) {
            return [p[0] / (111320 * Math.cos(Geo.rad(refLat))), p[1] / 110540];
        },
        nearestOnSeg(p, a, b) {
            const dx = b[0] - a[0],
            dy = b[1] - a[1];
            const len2 = dx * dx + dy * dy;
            let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
            t = Math.max(0, Math.min(1, t));
            const q = [a[0] + t * dx, a[1] + t * dy];
            return {
                t,
                q,
                d: Math.hypot(p[0] - q[0], p[1] - q[1])
            };
        },
        nearestOnLine(coord, line) {
            const ref = coord[1];
            const p = Geo.xy(coord, ref);
            let best = null;
            for (let i = 1; i < line.length; i++) {
                const r = Geo.nearestOnSeg(p, Geo.xy(line[i - 1], ref), Geo.xy(line[i], ref));
                if (!best || r.d < best.dist)
                    best = {
                        dist: r.d,
                        point: Geo.ll(r.q, ref),
                        index: i - 1,
                        t: r.t
                    };
            }
            return best;
        },
        bbox(coords) {
            let w = 180,
            s = 90,
            e = -180,
            n = -90;
            for (const c of coords) {
                if (c[0] < w)
                    w = c[0];
                if (c[0] > e)
                    e = c[0];
                if (c[1] < s)
                    s = c[1];
                if (c[1] > n)
                    n = c[1];
            }
            return [w, s, e, n];
        },
        bboxOverlap(a, b) {
            return !(a[0] > b[2] || a[2] < b[0] || a[1] > b[3] || a[3] < b[1]);
        },
        bboxPad(b, m) {
            const dLat = m / 110540;
            const dLon = m / (111320 * Math.cos(Geo.rad((b[1] + b[3]) / 2)));
            return [b[0] - dLon, b[1] - dLat, b[2] + dLon, b[3] + dLat];
        },
        simplify(coords, eps) {
            if (coords.length < 3)
                return coords.slice();
            const ref = coords[0][1];
            const pts = coords.map((c) => Geo.xy(c, ref));
            const keep = new Array(pts.length).fill(false);
            keep[0] = keep[pts.length - 1] = true;
            const stack = [[0, pts.length - 1]];
            while (stack.length) {
                const [s, e] = stack.pop();
                let maxD = 0,
                idx = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(pts[i], pts[s], pts[e]).d;
                    if (d > maxD) {
                        maxD = d;
                        idx = i;
                    }
                }
                if (idx !== -1 && maxD > eps) {
                    keep[idx] = true;
                    stack.push([s, idx], [idx, e]);
                }
            }
            return coords.filter((_, i) => keep[i]);
        },
        densify(coords, step) {
            const out = [coords[0]];
            for (let i = 1; i < coords.length; i++) {
                const a = coords[i - 1],
                b = coords[i];
                const n = Math.max(1, Math.ceil(Geo.haversine(a, b) / step));
                for (let k = 1; k <= n; k++) {
                    const t = k / n;
                    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
                }
            }
            return out;
        },
        mercY: (lat) => Math.log(Math.tan(Math.PI / 4 + Geo.rad(lat) / 2)),
        invMercY: (y) => Geo.deg(2 * Math.atan(Math.exp(y)) - Math.PI / 2),
        pixelToLonLat(px, py, z) {
            const size = 256 * 2 ** z;
            return [(px / size) * 360 - 180, Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / size))))];
        },
        lonLatToTile(lon, lat, z) {
            const n = 2 ** z;
            const x = Math.floor(((lon + 180) / 360) * n);
            const y = Math.floor(((1 - Math.asinh(Math.tan(Geo.rad(lat))) / Math.PI) / 2) * n);
            return [x, y];
        }
    };

    /* ===== FAST ROAD PROXIMITY INDEX ===== */
    function buildRoadIndex(segs, ref, bucket) {
        const kx = 111320 * Math.cos(Geo.rad(ref[1])),
        ky = 110540;
        const K = 1 << 20,
        OFF = 524288;
        const key = (i, j) => (i + OFF) * K + (j + OFF);
        const grid = new Map();
        const edges = [];
        const edgeOwner = []; // FIX #3: owner id per edge
        for (const s of segs) {
            const c = s.coords;
            for (let i = 1; i < c.length; i++) {
                const ax = (c[i - 1][0] - ref[0]) * kx,
                ay = (c[i - 1][1] - ref[1]) * ky;
                const bx = (c[i][0] - ref[0]) * kx,
                by = (c[i][1] - ref[1]) * ky;
                const e = edges.length / 4;
                edges.push(ax, ay, bx, by);
                edgeOwner.push(s.id ?? null); // FIX #3: owner id per edge
                const i0 = Math.floor(Math.min(ax, bx) / bucket),
                i1 = Math.floor(Math.max(ax, bx) / bucket);
                const j0 = Math.floor(Math.min(ay, by) / bucket),
                j1 = Math.floor(Math.max(ay, by) / bucket);
                for (let gi = i0; gi <= i1; gi++)
                    for (let gj = j0; gj <= j1; gj++) {
                        const k = key(gi, gj);
                        let a = grid.get(k);
                        if (!a) {
                            a = [];
                            grid.set(k, a);
                        }
                        a.push(e);
                    }
            }
        }
        return {
            near(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2)
                                return true;
                        }
                    }
                return false;
            },

            // FIX #3: same as near(), but returns the owner id of the first matching
            // edge (or null). Uses the `id` field on each input segment if present.
            nearMatch(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2) {
                                return edgeOwner[a[q]] ?? null;
                            }
                        }
                    }
                return null;
            }
        };
    }
    /* ===== TILE FETCH + CACHE ===== */
    function fetchTile(x, y, z) {
        const url = `${TILE_SERVERS[x % TILE_SERVERS.length]}/${TILE_FILE}`.replace('${x}', x).replace('${y}', y).replace('${z}', z);
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    responseType: 'blob',
                    timeout: 6000,
                    onload: (r) => (r.status >= 200 && r.status < 300 && r.response && r.response.size
                         ? createImageBitmap(r.response).then(resolve, reject)
                         : reject(new Error(`empty/HTTP ${r.status}`))),
                    onerror: () => reject(new Error('network error')),
                    ontimeout: () => reject(new Error('timeout'))
                });
            } else {
                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('image load failed'));
                img.src = url;
            }
        });
    }

    const TILE_CACHE = new Map();
    const TILE_CACHE_MAX = 100;
    function closeBitmapLater(p) {
        p.then((b) => {
            try {
                if (b && typeof b.close === 'function')
                    b.close();
            } catch (e) {}
        }).catch(() => {});
    }
    function fetchTileCached(x, y, z) {
        const key = `${z}/${x}/${y}`;
        const hit = TILE_CACHE.get(key);
        if (hit)
            return hit;
        // FIX #5: don't retry automatically. A failed tile just means "unknown coverage"
        // for that cell, which is safe; the old auto-retry doubled the worst-case wait.
        const p = fetchTile(x, y, z);
        TILE_CACHE.set(key, p);
        p.catch(() => {
            if (TILE_CACHE.get(key) === p)
                TILE_CACHE.delete(key);
        });
        if (TILE_CACHE.size > Math.max(TILE_CACHE_MAX, (Settings.get('maxSampleTiles') || MAX_TILES) + 20)) {
            const oldKey = TILE_CACHE.keys().next().value;
            const old = TILE_CACHE.get(oldKey);
            TILE_CACHE.delete(oldKey);
            if (old)
                closeBitmapLater(old);
        }
        return p;
    }

    /* ===== SCAN PLAN ===== */
    function pickSampleZoom(extent, maxTiles) {
        const [w, s, e, n] = extent;
        for (let z = 20; z >= 16; z--) {
            const [x0, y1] = Geo.lonLatToTile(w, s, z);
            const [x1, y0] = Geo.lonLatToTile(e, n, z);
            const tiles = (x1 - x0 + 1) * (y1 - y0 + 1);
            if (tiles <= maxTiles)
                return {
                    zoom: z,
                    tiles
                };
        }
        return {
            zoom: 16,
            tiles: Infinity
        };
    }

    function planScan(extent) {
        const maxTiles = Settings.get('maxSampleTiles') || MAX_TILES;
        const auto = !!Settings.get('autoSampleZoom');
        const zoom = auto ? pickSampleZoom(extent, maxTiles).zoom : Math.max(16, Math.min(20, Settings.get('sampleZoom') || 17));
        let [w, s, e, n] = extent;
        let x0,
        x1,
        y0,
        y1,
        shrunk = false;
        for (let i = 0; i < 80; i++) {
            [x0, y1] = Geo.lonLatToTile(w, s, zoom);
            [x1, y0] = Geo.lonLatToTile(e, n, zoom);
            if ((x1 - x0 + 1) * (y1 - y0 + 1) <= maxTiles)
                break;
            const cx = (w + e) / 2,
            cy = (s + n) / 2,
            hw = ((e - w) / 2) * 0.93,
            hh = ((n - s) / 2) * 0.93;
            w = cx - hw;
            e = cx + hw;
            s = cy - hh;
            n = cy + hh;
            shrunk = true;
        }
        return {
            zoom,
            auto,
            extent: [w, s, e, n],
            x0,
            x1,
            y0,
            y1,
            tiles: (x1 - x0 + 1) * (y1 - y0 + 1),
            shrunk,
            maxTiles
        };
    }
    /* ===== SCAN FRAME / GUIDE OVERLAY ===== */
    const SCAN_FRAME_LAYER = 'SVRA.ScanFrame';
    let scanFrameLayerReady = false;

    function ensureScanFrameLayer() {
        if (scanFrameLayerReady)
            return;
        try {
            sdk.Map.addLayer({
                layerName: SCAN_FRAME_LAYER,
                zIndexing: true,
                styleRules: [{
                        predicate: (p) => p.featureType === 'scanFrame',
                        style: {
                            strokeColor: '#00c853',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#00c853',
                            fillOpacity: 0.08
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanGuide',
                        style: {
                            strokeColor: '#ff9800',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#ff9800',
                            fillOpacity: 0.06
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanTile',
                        style: {
                            strokeColor: '#1a73e8',
                            strokeWidth: 1,
                            strokeDashstyle: 'dot',
                            strokeOpacity: 0.6,
                            fillOpacity: 0
                        }
                    }
                ]
            });
            scanFrameLayerReady = true;
        } catch (e) {
            Log.w('scan frame layer already exists', e.message);
            scanFrameLayerReady = true;
        }
    }

    function showScanFrame(extent, tileInfo, kind = 'scanFrame') {
        if (!extent)
            return;
        ensureScanFrameLayer();
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
        const [w, s, e, n] = extent;
        const features = [{
                type: 'Feature',
                id: `svra-${kind}`,
                geometry: {
                    type: 'Polygon',
                    coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]]
                },
                properties: {
                    featureType: kind
                }
            }
        ];
        if (Log.debug && tileInfo && typeof tileInfo === 'object') {
            const { x0, x1, y0, y1, zoom } = tileInfo;
            const n2 = 2 ** zoom;
            const tileLon = (px) => (px / n2) * 360 - 180;
            const tileLat = (py) => Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / n2))));
            for (let tx = x0; tx <= x1; tx++) {
                for (let ty = y0; ty <= y1; ty++) {
                    const tw = tileLon(tx),
                    te = tileLon(tx + 1);
                    const tn = tileLat(ty),
                    ts = tileLat(ty + 1);
                    features.push({
                        type: 'Feature',
                        id: `svra-tile-${tx}-${ty}`,
                        geometry: {
                            type: 'Polygon',
                            coordinates: [[[tw, ts], [te, ts], [te, tn], [tw, tn], [tw, ts]]]
                        },
                        properties: {
                            featureType: 'scanTile'
                        }
                    });
                }
            }
        }
        try {
            sdk.Map.addFeaturesToLayer({
                layerName: SCAN_FRAME_LAYER,
                features
            });
        } catch (err) {
            Log.w('showScanFrame add failed', err);
        }
    }

    function clearScanFrame() {
        if (!scanFrameLayerReady)
            return;
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
    }

    /* ===== TRACE PROFILES ===== */
    const TRACE_PROFILES = {
        coarse: {
            label: 'Coarse - straight, fewest nodes',
            straightenTol: 3.0,
            simplifyTol: 3.0,
            maxNodes: 40
        },
        balanced: {
            label: 'Balanced (default)',
            straightenTol: 1.5,
            simplifyTol: 1.5,
            maxNodes: 90
        },
        sharp: {
            label: 'Sharp - keeps gentle curves',
            straightenTol: 0.8,
            simplifyTol: 1.0,
            maxNodes: 160
        },
        precise: {
            label: 'Precise - smooth winding roads',
            straightenTol: 0.4,
            simplifyTol: 0.6,
            maxNodes: 250
        }
    };
    const DEFAULT_TRACE_PROFILE = 'balanced';
    function traceOpts() {
        const p = TRACE_PROFILES[DEFAULT_TRACE_PROFILE];
        return {
            straightenTol: p.straightenTol,
            simplifyTol: p.simplifyTol,
            maxNodes: p.maxNodes
        };
    }

    // Removes backtracking spikes and short side-steps (usually left by joining two traces).
    function deJerk(coords) {
        if (!coords || coords.length < 3)
            return coords;
        const ref = coords[0][1];
        const pts = coords.map((c) => ({
                    c,
                    p: Geo.xy(c, ref)
                }));
        const leg = (i) => Math.hypot(pts[i + 1].p[0] - pts[i].p[0], pts[i + 1].p[1] - pts[i].p[1]);
        const turn = (i) => { // signed heading change at node i, in degrees
            const a = pts[i - 1].p,
            b = pts[i].p,
            c = pts[i + 1].p;
            const ux = b[0] - a[0],
            uy = b[1] - a[1],
            vx = c[0] - b[0],
            vy = c[1] - b[1];
            return Geo.deg(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
        };
        for (let changed = true; changed && pts.length > 2; ) {
            changed = false;
            for (let i = 1; i < pts.length - 1; i++) {
                if (Math.min(leg(i - 1), leg(i)) < 15 && (Math.abs(turn(i)) > 110 || Math.min(leg(i - 1), leg(i)) < 0.5)) {
                    pts.splice(i, 1); // spike or doubled node
                    changed = true;
                    break;
                }
                if (i < pts.length - 2 && leg(i) < 10) {
                    const t1 = turn(i),
                    t2 = turn(i + 1);
                    if (t1 * t2 < 0 && Math.abs(t1) > 35 && Math.abs(t2) > 35) {
                        const m = [(pts[i].c[0] + pts[i + 1].c[0]) / 2, (pts[i].c[1] + pts[i + 1].c[1]) / 2];
                        pts.splice(i, 2, {
                            c: m,
                            p: Geo.xy(m, ref)
                        });
                        changed = true;
                        break;
                    }
                }
            }
        }
        return pts.map((x) => x.c);
    }

    // true when two line ends point away from each other, i.e. one line continues the other
    function continues(a, aEnd, b, bEnd) {
        const heading = (line, end) => {
            const l = end ? line.slice().reverse() : line;
            let i = 1;
            while (i < l.length - 1 && Geo.haversine(l[0], l[i]) < 12)
                i++;
            const p = Geo.xy(l[0], l[0][1]),
            q = Geo.xy(l[i], l[0][1]);
            return Geo.deg(Math.atan2(p[1] - q[1], p[0] - q[0]));
        };
        let diff = Math.abs(heading(a, aEnd) - heading(b, bEnd));
        if (diff > 180)
            diff = 360 - diff;
        return diff >= 120;
    }

    function shapeLine(coords, o) {
        coords = deJerk(coords);
        if (!coords || coords.length < 3)
            return coords ? coords.map((c) => c.slice()) : coords;
        const opt = o || traceOpts();
        const straightTol = opt.straightenTol ?? 1.5;
        const simpTol = opt.simplifyTol ?? 1.5;
        const maxNodes = Math.max(2, opt.maxNodes ?? 90);
        const first = coords[0].slice(),
        last = coords[coords.length - 1].slice();
        const total = Geo.length(coords);
        if (total < 6)
            return [first, last];
        const ref = first[1];
        const P = coords.map((c) => Geo.xy(c, ref));
        const step = 2;
        const cum = [0];
        for (let i = 1; i < P.length; i++)
            cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
        const n = Math.max(2, Math.round(cum[cum.length - 1] / step));
        const R = [];
        for (let k = 0, j = 1; k <= n; k++) {
            const t = (k / n) * cum[cum.length - 1];
            while (j < P.length - 1 && cum[j] < t)
                j++;
            const f = (t - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
            R.push([P[j - 1][0] + (P[j][0] - P[j - 1][0]) * f, P[j - 1][1] + (P[j][1] - P[j - 1][1]) * f]);
        }
        let S = R;
        for (let pass = 0; pass < 2; pass++) {
            S = S.map((p, i) => {
                if (i === 0 || i === S.length - 1)
                    return p;
                const a = Math.max(0, i - 2),
                b = Math.min(S.length - 1, i + 2);
                let sx = 0,
                sy = 0,
                c = 0;
                for (let q = a; q <= b; q++) {
                    sx += S[q][0];
                    sy += S[q][1];
                    c++;
                }
                return [sx / c, sy / c];
            });
        }
        S[0] = P[0];
        S[S.length - 1] = P[P.length - 1];
        const A = S[0],
        B = S[S.length - 1];
        let maxDev = 0;
        for (const p of S)
            maxDev = Math.max(maxDev, Geo.nearestOnSeg(p, A, B).d);
        if (maxDev <= straightTol)
            return [first, last];
        const dp = (tol) => {
            const keep = new Array(S.length).fill(false);
            keep[0] = keep[S.length - 1] = true;
            const st = [[0, S.length - 1]];
            while (st.length) {
                const [s, e] = st.pop();
                let md = 0,
                ix = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(S[i], S[s], S[e]).d;
                    if (d > md) {
                        md = d;
                        ix = i;
                    }
                }
                if (ix !== -1 && md > tol) {
                    keep[ix] = true;
                    st.push([s, ix], [ix, e]);
                }
            }
            return S.filter((_, i) => keep[i]); // smoothed positions, so jitter is not copied
        };
        let tol = Math.max(0.3, simpTol),
        out = dp(tol);
        for (let g = 0; out.length > maxNodes && g < 40; g++) {
            tol *= 1.25;
            out = dp(tol);
        }
        const res = out.map((p) => Geo.ll(p, ref));
        res[0] = first;
        res[res.length - 1] = last;
        return res;
    }

    const fmtLen = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);

    /* ===== FLOW HELPERS ===== */
    function alongLine(line, pt) {
        const r = Geo.nearestOnLine(pt, line);
        if (!r)
            return 0;
        let d = 0;
        for (let i = 1; i <= r.index; i++)
            d += Geo.haversine(line[i - 1], line[i]);
        return d + r.t * Geo.haversine(line[r.index], line[r.index + 1]);
    }
    function matchFlow(joined, ref) {
        const a = alongLine(joined, ref[0]),
        b = alongLine(joined, ref[ref.length - 1]);
        return b < a ? joined.slice().reverse() : joined;
    }
    function flowChevron(coords) {
        const total = Geo.length(coords);
        if (total < 8)
            return null;
        const ref = coords[0][1];
        const target = total * 0.5;
        let cum = 0;
        for (let i = 1; i < coords.length; i++) {
            const seg = Geo.haversine(coords[i - 1], coords[i]);
            if (cum + seg >= target && seg > 0) {
                const a = Geo.xy(coords[i - 1], ref),
                b = Geo.xy(coords[i], ref);
                const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
                const ux = (b[0] - a[0]) / len,
                uy = (b[1] - a[1]) / len;
                const f = (target - cum) / seg;
                const tip = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                const L = Math.max(4, Math.min(9, total * 0.15));
                const th = Geo.rad(28);
                const wing = (s) => {
                    const bx = -ux,
                    by = -uy;
                    return [tip[0] + L * (bx * Math.cos(s * th) - by * Math.sin(s * th)), tip[1] + L * (bx * Math.sin(s * th) + by * Math.cos(s * th))];
                };
                return [Geo.ll(wing(1), ref), Geo.ll(tip, ref), Geo.ll(wing(-1), ref)];
            }
            cum += seg;
        }
        return null;
    }
    function isConnectable(rt) {
        if (NEVER_CONNECT.includes(rt))
            return false;
        try {
            return !!sdk.DataModel.Segments.isRoadTypeDrivable({
                roadType: rt
            });
        } catch (e) {
            return true;
        }
    }
    const lockOf = (s) => (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0));
    const lockLabel = (r) => `L${r + 1}`;

    /* ===== EDITABLE AREA ===== */
    // WME rejects segments drawn outside the editor's managed / drive areas.
    const EditArea = {
        polys: null, // null = unknown, so nothing is filtered
        async load() {
            try {
                let info = sdk.State.getUserInfo();
                if (isPromise(info))
                    info = await info;
                const polys = ((info && info.editableAreas) || [])
                .map((a) => a && a.geometry && a.geometry.coordinates)
                .filter((rings) => rings && rings[0] && rings[0].length > 2);
                polys.forEach((rings) => { rings.bbox = Geo.bbox(rings[0]); }); // quick rejection
                this.polys = polys.length ? polys : null;
            } catch (err) {
                this.polys = null;
                Log.w('could not read the editable area', err);
            }
            Log.i(this.polys ? `editable area: ${this.polys.length} polygon(s)` : 'editable area unknown: candidates are not limited to it');
            return !!this.polys;
        },
        _inRing([x, y], ring) {
            let inside = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i],
                [xj, yj] = ring[j];
                if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
                    inside = !inside;
            }
            return inside;
        },
        contains(p) {
            return this.polys.some((rings) => p[0] >= rings.bbox[0] && p[0] <= rings.bbox[2] && p[1] >= rings.bbox[1] && p[1] <= rings.bbox[3]
                 && this._inRing(p, rings[0]) && !rings.slice(1).some((hole) => this._inRing(p, hole)));
        },
        // inside, and at least marginM away from the boundary
        _safe(p, marginM) {
            const dy = marginM / 110540,
            dx = marginM / (111320 * Math.cos(Geo.rad(p[1])));
            return [[0, 0], [dx, 0], [-dx, 0], [0, dy], [0, -dy]].every(([a, b]) => this.contains([p[0] + a, p[1] + b]));
        },
        allows(coords) {
            return !this.polys || Geo.densify(coords, 3).every((p) => this._safe(p, 3));
        },
        // Parts of a line that lie inside. Returns the same array object when nothing is cut.
        clip(coords) {
            if (this.allows(coords))
                return [coords];
            const runs = [[]];
            for (const p of Geo.densify(coords, 3)) {
                if (this._safe(p, 5))
                    runs[runs.length - 1].push(p);
                else if (runs[runs.length - 1].length)
                    runs.push([]);
            }
            return runs.filter((r) => r.length > 1).map((r) => Geo.simplify(r, 1));
        }
    };

    /* ===== OVERLAP WITH MAPPED ROADS ===== */
    function runsAlongRoad(pts, pool, maxM, minRunM = 25) {
        const axis = (a, b) => Geo.deg(Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(Geo.rad(a[1]))));
        const parallel = pts.map((p, i) => {
            const hit = WazeData.nearest(p, maxM, pool);
            if (!hit)
                return false;
            const mine = axis(pts[Math.max(0, i - 2)], pts[Math.min(pts.length - 1, i + 2)]);
            const road = axis(hit.seg.coords[hit.index], hit.seg.coords[hit.index + 1]);
            const diff = Math.abs(mine - road) % 180;
            return Math.min(diff, 180 - diff) <= 30;
        });
        const out = pts.map(() => false);
        for (let i = 0; i < pts.length; i++) {
            if (!parallel[i])
                continue;
            let j = i;
            while (j + 1 < pts.length && parallel[j + 1])
                j++;
            if (Geo.length(pts.slice(i, j + 1)) >= minRunM)
                out.fill(true, i, j + 1);
            i = j;
        }
        return out;
    }

    /* ===== END EXTENSION ===== */
    function extendToRoads(coords, pool) {
        if (!coords || coords.length < 2 || !pool || !pool.length)
            return coords;
        const maxGap = Candidates.radiusFor() + 8;
        const out = coords.slice();
        const tryEnd = (atStart) => {
            const idx = atStart ? 0 : out.length - 1;
            const end = out[idx];
            const hit = WazeData.nearest(end, maxGap, pool);
            if (!hit || hit.dist < 2)
                return;
            const t = hit.seg;
            if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                return;
            if (lockOf(t) > State.editorRank)
                return;
            let back = atStart ? 1 : out.length - 2;
            while (back > 0 && back < out.length - 1 && Geo.haversine(end, out[back]) < 8)
                back += atStart ? 1 : -1;
            back = Math.max(1, Math.min(out.length - 2, back));
            const ref = end[1];
            const pe = Geo.xy(end, ref),
            pb = Geo.xy(out[back], ref),
            ph = Geo.xy(hit.point, ref);
            const dir = [pe[0] - pb[0], pe[1] - pb[1]],
            to = [ph[0] - pe[0], ph[1] - pe[1]];
            const ld = Math.hypot(dir[0], dir[1]),
            lt = Math.hypot(to[0], to[1]);
            if (!ld || !lt)
                return;
            if ((dir[0] * to[0] + dir[1] * to[1]) / (ld * lt) < 0.5)
                return;
            let target = hit.point;
            const nodes = [t.coords[0], t.coords[t.coords.length - 1]];
            for (const n of nodes)
                if (Geo.haversine(n, hit.point) <= 5) {
                    target = n;
                    break;
                }
            if (atStart)
                out.unshift(target);
            else
                out.push(target);
        };
        tryEnd(true);
        tryEnd(false);
        return out;
    }

    /* ===== JUNCTIONS ===== */
    const Junctions = {
        detect(coords, pool, cutRadius) {
            if (!Settings.get('splitAtJunctions') || !coords || coords.length < 3)
                return [];
            const cuts = new Set();
            const reach = Math.max(3, cutRadius || Settings.get('detectionRadius') || 20);
            const pts = Geo.densify(coords, 3);
            if (pool && pool.length) {
                for (let i = 1; i < pts.length - 1; i++) {
                    const p = pts[i];
                    const hit = WazeData.nearest(p, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst !== atLast) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    } else if (hit.dist <= 3) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    }
                }
            }
            const angles = [];
            for (let i = 1; i < coords.length - 1; i++) {
                const a = coords[i - 1],
                b = coords[i],
                c = coords[i + 1];
                const ref = b[1];
                const pa = Geo.xy(a, ref),
                pb = Geo.xy(b, ref),
                pc = Geo.xy(c, ref);
                const v1 = [pb[0] - pa[0], pb[1] - pa[1]],
                v2 = [pc[0] - pb[0], pc[1] - pb[1]];
                const l1 = Math.hypot(v1[0], v1[1]) || 1,
                l2 = Math.hypot(v2[0], v2[1]) || 1;
                const dot = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2);
                angles.push({
                    i,
                    dev: Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI
                });
            }
            for (const { i, dev } of angles) {
                    if (dev < 70)
                        continue;
                    const before = Geo.haversine(coords[Math.max(0, i - 2)], coords[i]);
                    const after = Geo.haversine(coords[i], coords[Math.min(coords.length - 1, i + 2)]);
                    if (before >= 8 && after >= 8)
                        cuts.add(i);
                }
                return [...cuts].filter((i) => i > 0 && i < coords.length - 1).sort((x, y) => x - y);
            },
            _nearestIndex(coords, pt) {
                let best = 0,
                bd = Infinity;
                for (let i = 0; i < coords.length; i++) {
                    const d = Geo.haversine(coords[i], pt);
                    if (d < bd) {
                        bd = d;
                        best = i;
                    }
                }
                return best;
            },
            split(coords, cuts) {
                if (!cuts || !cuts.length)
                    return [{
                            coords,
                            jStart: false,
                            jEnd: false
                        }
                    ];
                const out = [];
                let prev = 0;
                let jStart = false;
                for (const c of[...cuts, coords.length - 1]) {
                    const piece = coords.slice(prev, c + 1);
                    if (piece.length >= 2)
                        out.push({
                            coords: piece,
                            jStart,
                            jEnd: false
                        });
                    prev = c;
                    jStart = true;
                }
                if (out.length) {
                    out.forEach((p, i) => {
                        p.jStart = i > 0;
                        p.jEnd = i < out.length - 1;
                    });
                }
                return out.length ? out : [{
                        coords,
                        jStart: false,
                        jEnd: false
                    }
                ];
            }
        };

        /* ===== CHAIN BOUNDARY / LINKS ===== */
        const Chain = {
            boundary(pieces, pool) {
                if (!pieces.length)
                    return [];
                const reach = ORIENT_REACH;
                const out = [];
                const first = pieces[0],
                last = pieces[pieces.length - 1];
                for (const [which, idx, piece] of[['start', 0, first], ['end', last.coords.length - 1, last]]) {
                    const pt = piece.coords[idx];
                    const hit = WazeData.nearest(pt, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst === atLast)
                        continue;
                    if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                        continue;
                    if (lockOf(t) > State.editorRank)
                        continue;
                    const oldNode = atFirst ? 'A' : 'B';
                    const wantNode = oldNode === 'A' ? 'B' : 'A';
                    out.push({
                        which,
                        segId: t.id,
                        segDir: atFirst ? 'A>B' : 'B>A',
                        oldNode,
                        wantNode,
                        lock: lockOf(t),
                        roadType: t.roadType
                    });
                }
                return out;
            },
            strength(c) {
                return (c.lock || 0) * 100 + (c.roadType || 0);
            },
            solve(coords, pool) {
                const cons = this.boundary([{
                                coords
                            }
                        ], pool);
                if (!cons.length)
                    return {
                        flipped: false,
                        cons,
                        breaks: {}
                    };
                const evaluate = (flipped) => {
                    let n = 0,
                    weight = 0;
                    const breaks = {};
                    for (const c of cons) {
                        const present = c.which === 'start' ? (flipped ? 'B' : 'A') : (flipped ? 'A' : 'B');
                        if (present === c.wantNode) {
                            n++;
                            weight += this.strength(c);
                        } else
                            breaks[c.which] = c;
                    }
                    return {
                        n,
                        weight,
                        breaks
                    };
                };
                const normal = evaluate(false),
                flip = evaluate(true);
                const useFlip = flip.n > normal.n || (flip.n === normal.n && flip.weight > normal.weight);
                return {
                    flipped: useFlip,
                    cons,
                    breaks: (useFlip ? flip : normal).breaks
                };
            },
            links(cand) {
                const reach = 3;
                const out = [];
                const ends = [cand.coords[0], cand.coords[cand.coords.length - 1]];
                for (const other of State.candidates.values()) {
                    if (other === cand || other.status !== 'Candidate')
                        continue;
                    const oe = [other.coords[0], other.coords[other.coords.length - 1]];
                    const linked = ends.some((a) => oe.some((b) => Geo.haversine(a, b) <= reach));
                    if (linked)
                        out.push(other);
                }
                return out;
            }
        };
        /* ===== SETTINGS ===== */
        const Settings = {
            data: {
                ...DEFAULT_SETTINGS
            },
            load() {
                try {
                    const saved = JSON.parse(localStorage.getItem('wme-svra-settings') || '{}');
                    Object.assign(this.data, saved);
                    if (saved.settingsRev !== DEFAULT_SETTINGS.settingsRev) {
                        ['minScanZoom', 'focusZoom', 'maxDraftCreationBatch', 'convertDelayMs', 'splitAtJunctions', 'maxPendingEdits', 'unverifiedSoftStopPct', 'settingsRev']
                        .forEach((k) => {
                            this.data[k] = DEFAULT_SETTINGS[k];
                        });
                    }
                    if (this.data.roadPreset === 'service')
                        this.data.roadPreset = 'street';
                    ['traceProfile', 'smoothStraightenTol', 'smoothSimplifyTol', 'smoothMaxNodes']
                    .forEach((k) => {
                        delete this.data[k];
                    });
                    if (saved.responsibilityAcknowledged === true) {
                        const ackedAt = saved.responsibilityAcknowledgedAt || 0;
                        const age = Date.now() - ackedAt;
                        if (ackedAt === 0 || age < RESPONSIBILITY_COOLDOWN_MS) {
                            this.data.responsibilityAcknowledged = true;
                            this.data.responsibilityAcknowledgedAt = ackedAt;
                        } else {
                            this.data.responsibilityAcknowledged = false;
                            this.data.responsibilityAcknowledgedAt = 0;
                        }
                    }
                    if (!['auto', 'time', 'day', 'dark'].includes(this.data.theme))
                        this.data.theme = 'auto';
                    ['darkFrom', 'darkTo'].forEach((k) => {
                        const h = this.data[k];
                        if (!Number.isInteger(h) || h < 0 || h > 23)
                            this.data[k] = DEFAULT_SETTINGS[k];
                    });
                    this.save();
                } catch (e) { /* keep defaults */
                }
            },
            save() {
                try {
                    localStorage.setItem('wme-svra-settings', JSON.stringify(this.data));
                } catch (e) {}
            },
            get(k) {
                return this.data[k];
            },
            set(k, v) {
                this.data[k] = v;
                this.save();
            },
            async roadTypeFor(key) {
                const preset = PRESETS.find((p) => p.key === key) || PRESETS[0];

                let types = [];
                try {
                    types = sdk.DataModel.Segments.getRoadTypes();
                    if (isPromise(types))
                        types = await types;
                } catch (err) {
                    Log.w('roadTypeFor: getRoadTypes failed; using the preset directly', err);
                    return preset.roadType;
                }
                types = Array.isArray(types) ? types : [];

                const known = types.some((t) => t && (t.id === preset.roadType || t.roadType === preset.roadType));

                if (types.length && !known) {
                    Log.w(`roadTypeFor: ${preset.roadType} (${preset.label}) not in getRoadTypes(); falling back to Street.`);
                    return 1;
                }
                return preset.roadType;
            }
        };
        /* ===== STATE ===== */
        const State = {
            candidates: new Map(),
            generated: new Map(),
            counters: {
                C: 0,
                S: 0,
                seq: 0
            },
            trash: [],
            scanning: false,
            editorRank: 0,
            gatedUntilSaved: false // NEW — set after a Convert pass in 'gated' mode
        };
        const nextId = (p) => `${p}-${String(++State.counters[p]).padStart(3, '0')}`;
        const idNum = (id) => parseInt(String(id).split('-')[1], 10) || 0;

        /* ===== SEGMENT CACHE ===== */
        const SEG_CACHE = new Map();
        const SEG_CACHE_MAX = 200;

        /* ===== WAZE DATA ===== */
        const WazeData = {
            cache: null,
            drafts: [], // our own unsaved drafts: not connection targets, but they DO count for overlap
            cacheAt: 0,
            refreshing: null,
            CACHE_TTL_MS: 2 * 60 * 1000,

            all() {
                return this.cache || [];
            },
            invalidate() {
                this.cache = null;
                this.drafts = [];
                this.cacheAt = 0;
                SEG_CACHE.clear();
            },
            stale(ttlMs = 1500) {
                return !this.cache || (Date.now() - this.cacheAt) >= ttlMs;
            },

            async refresh(force = false) {
                if (!force && this.cache && this.cache.length && (Date.now() - this.cacheAt) < this.CACHE_TTL_MS)
                    return;
                if (this.refreshing)
                    return this.refreshing;
                this.refreshing = (async() => {
                    try {
                        await null;
                        let segs = sdk.DataModel.Segments.getAll();
                        if (isPromise(segs))
                            segs = await segs;
                        const ownDraftIds = new Set();
                        State.generated.forEach((g) => {
                            if (!g.saved && g.allIds && g.allIds.length)
                                g.allIds.forEach((id) => ownDraftIds.add(id));
                        });
                        const mapped = (segs || [])
                        .filter((s) => s && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1)
                        .map((s) => ({
                                id: s.id,
                                roadType: s.roadType,
                                lockRank: (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0)),
                                connectable: isConnectable(s.roadType),
                                isBtoA: !!s.isBtoA,
                                coords: s.geometry.coordinates,
                                bbox: Geo.bbox(s.geometry.coordinates)
                            }));
                        this.cache = mapped.filter((s) => !ownDraftIds.has(s.id));
                        this.drafts = mapped.filter((s) => ownDraftIds.has(s.id));
                        this.cacheAt = Date.now();
                    } catch (err) {
                        Log.e('WazeData.refresh failed', err);
                    } finally {
                        this.refreshing = null;
                    }
                })();
                return this.refreshing;
            },
            inBox(box) {
                return this.all().filter((s) => Geo.bboxOverlap(s.bbox, box));
            },
            // Mapped roads AND our own unsaved drafts. Use for "is there already a road here?".
            occupiedInBox(box) {
                return this.inBox(box).concat(this.drafts.filter((s) => Geo.bboxOverlap(s.bbox, box)));
            },

            nearest(coord, maxM, pool) {
                const box = Geo.bboxPad([coord[0], coord[1], coord[0], coord[1]], maxM);
                let best = null;
                for (const s of pool || this.inBox(box)) {
                    if (!Geo.bboxOverlap(s.bbox, box))
                        continue;
                    const r = Geo.nearestOnLine(coord, s.coords);
                    if (r && r.dist <= maxM && (!best || r.dist < best.dist))
                        best = {
                            seg: s,
                            dist: r.dist,
                            point: r.point,
                            index: r.index
                        };
                }
                return best;
            }
        };

        /* ===== MAP HELPERS ===== */
        const MapUtil = {
            async extent() {
                let e = sdk.Map.getMapExtent();
                if (isPromise(e))
                    e = await e;
                let a = Array.isArray(e) ? e : [e.left ?? e.west ?? e.minX, e.bottom ?? e.south ?? e.minY, e.right ?? e.east ?? e.maxX, e.top ?? e.north ?? e.maxY];
                if (a[0] > a[2])
                    a = [a[2], a[1], a[0], a[3]];
                if (a[1] > a[3])
                    a = [a[0], a[3], a[2], a[1]];
                return a;
            },
            viewportEl() {
                return safe('getMapViewportElement', () => sdk.Map.getMapViewportElement()) || document.querySelector('#WazeMap, .olMap');
            },
            async centerNow() {
                try {
                    let c = sdk.Map.getMapCenter();
                    if (isPromise(c))
                        c = await c;
                    return c && typeof c.lon === 'number' && typeof c.lat === 'number' ? c : null;
                } catch (err) {
                    Log.w('getMapCenter failed', err);
                    return null;
                }
            },
            async zoom() {
                try {
                    let z = sdk.Map.getZoomLevel();
                    if (isPromise(z))
                        z = await z;
                    return typeof z === 'number' ? z : null;
                } catch (err) {
                    Log.w('getZoomLevel failed', err);
                    return null;
                }
            },
            async focus(coord, zoomLevel) {
                const z = zoomLevel ?? Settings.get('focusZoom');
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        },
                        zoomLevel: z
                    });
                    return;
                } catch (err) {
                    Log.w('setMapCenter with zoomLevel failed, trying separately', err);
                }
                await this.center(coord);
                try {
                    await sdk.Map.setZoomLevel({
                        zoomLevel: z
                    });
                } catch (err) {
                    Log.w('setZoomLevel failed', err);
                }
            },
            async center(coord) {
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        }
                    });
                } catch (err) {
                    Log.e('setMapCenter failed', err);
                }
            }
        };
        /* ===== COVERAGE LAYER ===== */
        const Coverage = {
            visible: false,
            created: false,
            manual: false,
            init() {
                try {
                    sdk.Map.addTileLayer({
                        layerName: LAYER_COVERAGE,
                        layerOptions: {
                            tileHeight: 256,
                            tileWidth: 256,
                            url: {
                                fileName: TILE_FILE,
                                servers: TILE_SERVERS
                            }
                        }
                    });
                    this.created = true;
                } catch (err) {
                    Log.e('coverage tile layer', err);
                }
                safe('coverage checkbox', () => sdk.LayerSwitcher.addLayerCheckbox({
                        isChecked: false,
                        name: LAYER_COVERAGE
                    }));
                this.setVisible(false);
            },
            setVisible(v) {
                this.visible = v;
                if (this.created)
                    safe('cov vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_COVERAGE,
                            visibility: v
                        }));
                safe('cov cb', () => sdk.LayerSwitcher.setLayerCheckboxChecked({
                        isChecked: v,
                        name: LAYER_COVERAGE
                    }));
            },
            toggle() {
                this.manual = !this.visible;
                this.setVisible(!this.visible);
            },
            watchStreetView() {
                const show = () => {
                    if (Settings.get('autoCoverage'))
                        this.setVisible(true);
                };
                const hide = () => {
                    if (!Settings.get('autoCoverage') || this.manual)
                        return;
                    if (safe('svActive', () => (sdk.StreetView && typeof sdk.StreetView.isActive === 'function' ? sdk.StreetView.isActive() : sdk.Map.isStreetViewActive()), false))
                        return;
                    this.setVisible(false);
                };
                safe('sv-activated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-activated',
                        eventHandler: show
                    }));
                safe('sv-deactivated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-deactivated',
                        eventHandler: hide
                    }));
                safe('sv-visibility', () => sdk.Events.on({
                        eventName: 'wme-street-view-panel-visibility-changed',
                        eventHandler: (a) => (a.isVisible ? show() : hide())
                    }));
            }
        };

        /* ===== WME SUGGESTION (TASK) LAYER: ON during import, OFF afterwards ===== */
        const SuggestionLayer = {
            visible: false,
            active: 0,
            didWeEnableIt: false, // true when this pass switched something ON (import then waits for data)
            offBefore: new Set(), // Layer Switcher boxes that were unticked before the import
            unsupported: false, // true when the SDK rejects the call

            _toggles() {
                return [...document.querySelectorAll('[id^="layer-switcher-"]')]
                .filter((el) => typeof el.checked === 'boolean');
            },
            // boxes (e.g. the parent "Tasks" group) that were off before and are ticked now
            _turnedOn() {
                return this._toggles().filter((el) => this.offBefore.has(el.id) && el.checked && !el.disabled);
            },

            async begin() {
                if (this.active++ > 0)
                    return;
                this.offBefore = new Set(this._toggles().filter((el) => !el.checked).map((el) => el.id));
                const before = await this._read();
                // Always call it: showing the layer also switches on its parent group.
                const ok = await this._setOnce(true);
                const t0 = Date.now();
                while (ok && Date.now() - t0 < 3000) {
                    if ((await this._read()) === true)
                        break;
                    await sleep(150);
                }
                this.didWeEnableIt = ok && (before !== true || this._turnedOn().length > 0);
                Log.i(`suggestion layer before import: ${before}; switched on by script: ${this.didWeEnableIt}`);
            },

            async end() {
                this.active = Math.max(0, this.active - 1);
                if (this.active > 0)
                    return;
                this.didWeEnableIt = false;
                for (let i = 0; i < 4; i++) {
                    await this._setOnce(false); // 1. suggestion layer off
                    await sleep(400);
                    this._turnedOn().forEach((el) => { // 2. parent group back off
                        Log.i(`unticking ${el.id}`);
                        el.click();
                    });
                    await sleep(1500); // WME may re-show it when data reloads
                    if ((await this._read()) !== true && !this._turnedOn().length) {
                        Log.i('suggestion/task layer disabled after import');
                        return;
                    }
                    Log.w(`layer still ON after attempt ${i + 1}; retrying`);
                }
                UI.notify('Could not turn the task layer off. Please untick it in the layer menu.', 'warn');
            },

            async _read() {
                try {
                    let v = sdk.LayerSwitcher.getWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS
                    });
                    if (isPromise(v))
                        v = await v;
                    return typeof v === 'boolean' ? v : null;
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer read failed', err);
                    return null;
                }
            },

            // The SDK runs in 'async' mode, so the call must be awaited,
            // otherwise a rejection escapes try/catch.
            async _setOnce(want) {
                try {
                    await sdk.LayerSwitcher.setWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS,
                        isVisible: want
                    });
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer visibility change failed', err);
                    return false;
                }
                this.visible = want;
                Log.i(`WME suggestion layer ${want ? 'enabled' : 'disabled'}`);
                return true;
            },

            async init() {
                this.visible = (await this._read()) === true;
            }
        };
        /* ===== CELL / PATH EXTRACTION ===== */
        const CELL_KEY = 16777216;
        const cellKey = (gx, gy) => gx * CELL_KEY + gy;
        const cellXY = (k) => {
            const gy = k % CELL_KEY;
            return [(k - gy) / CELL_KEY, gy];
        };

        function components(set) {
            const seen = new Set(),
            out = [];
            for (const k of set) {
                if (seen.has(k))
                    continue;
                const comp = new Set();
                const stack = [k];
                seen.add(k);
                while (stack.length) {
                    const c = stack.pop();
                    comp.add(c);
                    const [gx, gy] = cellXY(c);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const nk = cellKey(gx + dx, gy + dy);
                            if (set.has(nk) && !seen.has(nk)) {
                                seen.add(nk);
                                stack.push(nk);
                            }
                        }
                }
                out.push(comp);
            }
            return out;
        }

        // Neighbour offsets, clockwise from north.
        const RING = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

        // Zhang-Suen thinning: shrink the coverage band to a one-cell centre line.
        function thin(cells) {
            const set = new Set(cells);
            for (let changed = true; changed; ) {
                changed = false;
                for (const step of[0, 1]) {
                    const drop = [];
                    for (const k of set) {
                        const [x, y] = cellXY(k);
                        const p = RING.map(([dx, dy]) => (set.has(cellKey(x + dx, y + dy)) ? 1 : 0));
                        const count = p.reduce((s, v) => s + v, 0);
                        if (count < 2 || count > 6)
                            continue;
                        let rises = 0;
                        for (let i = 0; i < 8; i++)
                            if (!p[i] && p[(i + 1) % 8])
                                rises++;
                        if (rises !== 1)
                            continue;
                        const [n, , e, , so, , w] = p;
                        if (step === 0 ? (n && e && so) || (e && so && w) : (n && e && w) || (n && so && w))
                            continue;
                        drop.push(k);
                    }
                    drop.forEach((k) => set.delete(k));
                    if (drop.length)
                        changed = true;
                }
            }
            return set;
        }

        // Turns a centre line into junctions (nodes) and the stretches between them (edges).
        function lineGraph(skel) {
            const links = new Map();
            for (const k of skel) {
                const [x, y] = cellXY(k);
                const has = (dx, dy) => skel.has(cellKey(x + dx, y + dy));
                links.set(k, RING.filter(([dx, dy]) => has(dx, dy) && !(dx && dy && (has(dx, 0) || has(0, dy))))
                    .map(([dx, dy]) => cellKey(x + dx, y + dy)));
            }
            const nodeOf = new Map(),
            nodes = [];
            const addNode = (members) => {
                const xy = members.map(cellXY);
                members.forEach((m) => nodeOf.set(m, nodes.length));
                nodes.push({
                    members,
                    p: [xy.reduce((s, q) => s + q[0], 0) / xy.length, xy.reduce((s, q) => s + q[1], 0) / xy.length]
                });
            };
            for (const [k, l] of links) {
                if (nodeOf.has(k) || l.length === 2 || !l.length)
                    continue;
                const members = [k];
                if (l.length > 2) {
                    const seen = new Set(members);
                    for (let h = 0; h < members.length; h++)
                        for (const n of links.get(members[h]))
                            if (!seen.has(n) && links.get(n).length > 2) {
                                seen.add(n);
                                members.push(n);
                            }
                }
                addNode(members);
            }
            const edges = [],
            used = new Set();
            const walk = (from, next) => {
                const a = nodeOf.get(from);
                const pts = [nodes[a].p];
                let prev = from,
                cur = next;
                while (!nodeOf.has(cur)) {
                    used.add(cur);
                    pts.push(cellXY(cur));
                    const n = links.get(cur).find((x) => x !== prev);
                    prev = cur;
                    cur = n;
                }
                const b = nodeOf.get(cur);
                pts.push(nodes[b].p);
                edges.push({
                    a,
                    b,
                    pts
                });
            };
            const direct = new Set();
            const fromNode = (node) => {
                for (const m of node.members)
                    for (const n of links.get(m)) {
                        if (!nodeOf.has(n)) {
                            if (!used.has(n))
                                walk(m, n);
                        } else if (nodeOf.get(n) !== nodeOf.get(m)) {
                            const key = [nodeOf.get(m), nodeOf.get(n)].sort().join('-');
                            if (!direct.has(key)) {
                                direct.add(key);
                                walk(m, n);
                            }
                        }
                    }
            };
            nodes.slice().forEach(fromNode);
            for (const [k, l] of links) // closed loops with no junction on them
                if (l.length === 2 && !used.has(k) && !nodeOf.has(k)) {
                    addNode([k]);
                    fromNode(nodes[nodes.length - 1]);
                }
            return {
                nodes,
                edges
            };
        }

        const runLength = (pts) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

        // Chains edges into whole streets: at each junction the straightest pair continues.
        function chainStreets({ nodes, edges }, width) {
            const degree = () => {
                const d = new Map();
                edges.forEach((e) => [e.a, e.b].forEach((n) => d.set(n, (d.get(n) || 0) + 1)));
                return d;
            };
            const deg = degree();
            // thinning leaves small whiskers on the sides of a band
            edges = edges.filter((e) => {
                const tail = (deg.get(e.a) === 1 && deg.get(e.b) > 2) || (deg.get(e.b) === 1 && deg.get(e.a) > 2);
                return !(tail && runLength(e.pts) < width * 1.5 + 2);
            });
            // a crossroads often thins to two junctions a few cells apart: join them
            const root = nodes.map((_, i) => i);
            const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
            const d2 = degree();
            edges = edges.filter((e) => {
                if (d2.get(e.a) > 2 && d2.get(e.b) > 2 && runLength(e.pts) < width + 2) {
                    root[find(e.a)] = find(e.b);
                    return false;
                }
                return true;
            });
            const groups = new Map();
            nodes.forEach((n, i) => {
                const r = find(i);
                if (!groups.has(r))
                    groups.set(r, []);
                groups.get(r).push(n.p);
            });
            edges.forEach((e) => {
                e.a = find(e.a);
                e.b = find(e.b);
                const mid = (n) => {
                    const g = groups.get(n);
                    return [g.reduce((s, p) => s + p[0], 0) / g.length, g.reduce((s, p) => s + p[1], 0) / g.length];
                };
                e.pts = [mid(e.a), ...e.pts.slice(1, -1), mid(e.b)];
            });
            const ends = new Map(); // node -> edge ends touching it
            edges.forEach((e, i) => [0, 1].forEach((side) => {
                    const n = side ? e.b : e.a;
                    const pts = side ? e.pts.slice().reverse() : e.pts;
                    const look = pts[Math.min(pts.length - 1, Math.round(width) + 6)];
                    if (!ends.has(n))
                        ends.set(n, []);
                    ends.get(n).push({
                        key: i * 2 + side,
                        angle: Math.atan2(look[1] - pts[0][1], look[0] - pts[0][0])
                    });
                }));
            const partner = new Map();
            for (const list of ends.values()) {
                const options = [];
                for (let i = 0; i < list.length; i++)
                    for (let j = i + 1; j < list.length; j++) {
                        let gap = Math.abs(list[i].angle - list[j].angle);
                        if (gap > Math.PI)
                            gap = 2 * Math.PI - gap;
                        const bend = 180 - Geo.deg(gap);
                        if (list.length === 2 || bend <= 45)
                            options.push([bend, list[i].key, list[j].key]);
                    }
                for (const [, x, y] of options.sort((p, q) => p[0] - q[0]))
                    if (!partner.has(x) && !partner.has(y)) {
                        partner.set(x, y);
                        partner.set(y, x);
                    }
            }
            const done = new Set(),
            streets = [];
            const follow = (key) => {
                let pts = [];
                for (let k = key; k !== undefined; k = partner.get(k ^ 1)) {
                    const i = k >> 1;
                    if (done.has(i))
                        break;
                    done.add(i);
                    const part = k & 1 ? edges[i].pts.slice().reverse() : edges[i].pts;
                    pts = pts.concat(pts.length ? part.slice(1) : part);
                }
                if (pts.length > 1)
                    streets.push(pts);
            };
            for (let k = 0; k < edges.length * 2; k++)
                if (!partner.has(k) && !done.has(k >> 1))
                    follow(k);
            for (let k = 0; k < edges.length * 2; k += 2) // loops
                if (!done.has(k >> 1))
                    follow(k);
            return streets;
        }

        function smoothTrace(pts) {
            const last = pts.length - 1;
            let out = pts;
            for (let pass = 0; pass < 2; pass++) {
                out = out.map((p, i) => {
                    const h = Math.min(2, i, last - i);
                    if (!h)
                        return p;
                    const win = out.slice(i - h, i + h + 1);
                    return [win.reduce((s, q) => s + q[0], 0) / win.length, win.reduce((s, q) => s + q[1], 0) / win.length];
                });
            }
            return out;
        }

        // One path per street (cell coordinates), longest first.
        function extractPaths(cells, minCells) {
            const paths = [];
            for (const comp of components(cells)) {
                if (comp.size < minCells)
                    continue;
                const skel = thin(comp);
                const width = Math.min(12, comp.size / Math.max(1, skel.size));
                for (const street of chainStreets(lineGraph(skel), width))
                    if (runLength(street) >= minCells - 1)
                        paths.push(smoothTrace(street));
            }
            return paths.sort((p, q) => runLength(q) - runLength(p));
        }

        /* ===== MAP-LOAD WAITER ===== */
        const MapLoad = {
            waiters: new Set(),
            lastAt: 0,
            async settle(quietMs = 900, maxMs = 8000) {
                const end = Date.now() + maxMs;
                while (Date.now() < end) {
                    if (Date.now() - this.lastAt >= quietMs)
                        return true;
                    await sleep(150);
                }
                return false;
            },
            notify() {
                this.lastAt = Date.now();
                this.waiters.forEach((w) => w());
            },
            wait({
                timeoutMs = 10000,
                quietMs = 600
            } = {}) {
                return new Promise((resolve) => {
                    let quiet = null,
                    hard = null,
                    done = false;
                    const finish = (v) => {
                        if (done)
                            return;
                        done = true;
                        clearTimeout(quiet);
                        clearTimeout(hard);
                        this.waiters.delete(onEvt);
                        resolve(v);
                    };
                    const onEvt = () => {
                        clearTimeout(quiet);
                        quiet = setTimeout(() => finish(true), quietMs);
                    };
                    hard = setTimeout(() => finish(false), timeoutMs);
                    this.waiters.add(onEvt);
                });
            }
        };
        /* ===== CANDIDATES ===== */
        const CITY_ZOOM = 17; // from this map zoom, Scan and Import SUG use tighter distances
        const Candidates = {
            _pass: null, // limits for the scan or import in progress
            limits(mapZoom) {
                const radius = Settings.get('detectionRadius'),
                minLen = Settings.get('minCandidateLength');
                return mapZoom >= CITY_ZOOM ? {
                    city: true,
                    radius: Math.min(radius, 8),
                    minLen: Math.min(minLen, 20),
                    cover: 6,
                    spacing: 10
                } : {
                    city: false,
                    radius,
                    minLen,
                    cover: 12,
                    spacing: Math.max(radius, 25)
                };
            },
            // each candidate keeps the radius it was created with, so later checks do not delete it
            radiusFor(c) {
                return (c && c.radius) || (this._pass ? this._pass.radius : Settings.get('detectionRadius'));
            },
            minLen() {
                return this._pass ? this._pass.minLen : Settings.get('minCandidateLength');
            },
            _canvas: null,
            _ctx: null,
            _getCanvas() {
                if (!this._canvas) {
                    this._canvas = document.createElement('canvas');
                    this._canvas.width = this._canvas.height = 256;
                    this._ctx = this._canvas.getContext('2d', {
                        willReadFrequently: true
                    });
                }
                return this._ctx;
            },

            // FIX #2: small canvas for cheap alpha readback at cell resolution.
            _getSmallCanvas(cpt) {
                if (!this._small) {
                    this._small = document.createElement('canvas');
                    this._smallCtx = this._small.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                }
                if (this._small.width !== cpt) {
                    this._small.width = this._small.height = cpt;
                }
                return this._smallCtx;
            },
            async sampleCoverage(plan) {
                const { zoom: SAMPLE_ZOOM, x0, x1, y0, y1 } = plan;
                const CPT = 256 / CELL_PX;
                this._origin = [x0 * CPT - 16, y0 * CPT - 16];
                Log.i(`scan plan: z${SAMPLE_ZOOM}, ${plan.tiles} tiles (budget ${plan.maxTiles})${plan.shrunk ? ', centre area only' : ''}`);
                if (plan.shrunk)
                    UI.notify('Viewport large: scanning the framed centre area only.', 'info');

                showScanFrame(plan.extent, {
                    x0,
                    x1,
                    y0,
                    y1,
                    zoom: SAMPLE_ZOOM
                }, 'scanFrame');
                const cells = new Set();
                let ok = 0,
                attempted = 0,
                firstFail = null;
                const queue = [];
                for (let tx = x0; tx <= x1; tx++)
                    for (let ty = y0; ty <= y1; ty++)
                        queue.push([tx, ty]);
                const tStart = performance.now();

                const worker = async() => {
                    // FIX: Each worker gets its own private small canvas to prevent drawing collisions
                    const localCanvas = document.createElement('canvas');
                    localCanvas.width = localCanvas.height = CPT;
                    const sctx = localCanvas.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                    sctx.imageSmoothingEnabled = false;

                    while (queue.length) {
                        const [tx, ty] = queue.pop();
                        attempted++;
                        let bmp;
                        try {
                            bmp = await fetchTileCached(tx, ty, SAMPLE_ZOOM);
                        } catch (err) {
                            if (!firstFail)
                                firstFail = `tile ${tx},${ty},${SAMPLE_ZOOM}: ${err.message}`;
                            Log.w('tile FAIL', tx, ty, SAMPLE_ZOOM, err.message);
                            continue;
                        }
                        let data;
                        try {
                            sctx.clearRect(0, 0, CPT, CPT);
                            sctx.drawImage(bmp, 0, 0, 256, 256, 0, 0, CPT, CPT);
                            data = sctx.getImageData(0, 0, CPT, CPT).data;
                        } catch (err) {
                            TILE_CACHE.delete(`${SAMPLE_ZOOM}/${tx}/${ty}`);
                            if (err && err.name === 'SecurityError')
                                throw new Error('Canvas tainted (CORS). Coverage cannot be sampled.');
                            continue;
                        }
                        ok++;
                        for (let cy = 0; cy < CPT; cy++) {
                            for (let cx = 0; cx < CPT; cx++) {
                                const i = (cy * CPT + cx) * 4;
                                if (data[i + 3] > 40) {
                                    cells.add(cellKey(tx * CPT + cx - this._origin[0], ty * CPT + cy - this._origin[1]));
                                }
                            }
                        }
                    }
                };
                await Promise.all(Array.from({
                        length: TILE_CONCURRENCY
                    }, worker));
                this._scanTiming = {
                    fetchMs: Math.round(performance.now() - tStart),
                    tiles: ok
                };
                if (!ok) {
                    throw new Error(
                        `No coverage tiles loaded. Attempted ${attempted} tiles at z${SAMPLE_ZOOM} ` +
`(x ${x0}-${x1}, y ${y0}-${y1}). First failure: ${firstFail || 'none reported'}`);
                }
                Log.i(`tiles loaded: ${ok}/${attempted}`);
                return cells;
            },

            async waitForRoads() {
                UI.setBusy(true, 'Waiting for WME to finish loading the roads...');
                let prevN = -1,
                stable = 0;
                const t0w = Date.now();
                let giveUp = t0w + 3000;
                while (Date.now() < giveUp) {
                    await WazeData.refresh(true);
                    const n = WazeData.inBox(await MapUtil.extent()).length;
                    if (n === 0)
                        giveUp = Math.max(giveUp, t0w + 12000); // no roads yet: WME is probably still loading them, so wait longer
                    let loading = false;
                    try {
                        let l = sdk.State.isMapLoading();
                        if (isPromise(l))
                            l = await l;
                        loading = !!l;
                    } catch (e) { /* older WME: ignore */ }
                    const quiet = Date.now() - MapLoad.lastAt >= 900 && !loading;
                    const need = (n === 0 && WazeData.all().length === 0) ? 6 : 2;
                    if (n === prevN && quiet) {
                        if (++stable >= need)
                            break;
                    } else
                        stable = 0;
                    prevN = n;
                    await sleep(500);
                }
                if (Date.now() >= giveUp)
                    Log.w('road data was still changing; continuing with what is loaded');
            },

            // Cut candidates back to the editable area; delete those entirely outside it.
            trimToEditArea() {
                const result = {
                    removed: 0,
                    trimmed: 0
                };
                for (const c of[...State.candidates.values()]) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pieces = EditArea.clip(c.coords);
                    if (pieces.length === 1 && pieces[0] === c.coords)
                        continue;
                    const minLen = Math.min(this.minLen(), c.radius && c.radius < Settings.get('detectionRadius') ? 20 : Infinity);
                    const good = pieces.filter((piece) => Geo.length(piece) >= minLen);
                    if (!good.length) {
                        State.candidates.delete(c.id);
                        result.removed++;
                        continue;
                    }
                    good.forEach((coords, i) => {
                        const part = i ? {
                            ...c,
                            id: nextId('C')
                        } : c;
                        part.coords = coords;
                        part.length = Geo.length(coords);
                        part.origStart = part.origEnd = null;
                        part.jStart = part.jEnd = false;
                        this.restampSeams(part);
                        State.candidates.set(part.id, part);
                    });
                    result.trimmed++;
                }
                return result;
            },
            areaNote(r) {
                if (!EditArea.polys)
                    return ' Your editable area could not be read, so check candidates near its edge.';
                return r.removed || r.trimmed ? ` Editable area: ${r.removed} outside removed, ${r.trimmed} trimmed at the edge.` : '';
            },

            async scan() {
                if (State.scanning) {
                    UI.notify('A scan or import is already running.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish (or stop it) before scanning again.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Scanning viewport...');
                const t0 = performance.now();
                try {
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`auto-zoom from ${zoom} to ${need} to bring every street into view`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the roads...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 3000,
                            quietMs: 700
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the auto-zoom; checking the road count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Scan again.`);
                        }
                    }
                    await this.waitForRoads();
                    let extent = await MapUtil.extent();
                    if (!WazeData.all().length) {
                        await sleep(700);
                        await WazeData.refresh(true);
                    }
                    const inView = WazeData.inBox(extent).length;
                    Log.i(`scan: ${WazeData.all().length} roads known to the script, ${inView} in view, zoom ${await MapUtil.zoom()}`);
                    if (State.candidates.size) {
                        const pruned = Candidates.pruneMapped();
                        if (pruned.removed > 0)
                            Log.i(`Removed ${pruned.removed} invalid candidate(s).`);
                    }

                    const mapZoom = await MapUtil.zoom();
                    this._pass = this.limits(mapZoom);
                    const detection = this._pass.radius;
                    const plan = planScan(extent);
                    const cells = await this.sampleCoverage(plan);
                    extent = plan.extent;
                    // Rescan: snapshot, then drop live candidates that lie fully inside the scan frame
                    // (ticked or not). They are rebuilt below from the current map.
                    const inFrame = (p) => p[0] >= extent[0] && p[0] <= extent[2] && p[1] >= extent[1] && p[1] <= extent[3];
                    const previous = [];
                    for (const old of[...State.candidates.values()]) {
                        if (old.status !== 'Candidate')
                            continue;
                        if (old.source === 'google')
                            continue;
                        // Candidates crossing the frame edge are left alone (they can't be rebuilt completely).
                        if (!old.coords.every(inFrame))
                            continue;
                        previous.push({
                            coords: old.coords,
                            selected: !!old.selected,
                            oneWay: !!old.oneWay,
                            flowLocked: !!old.flowLocked
                        });
                        State.candidates.delete(old.id);
                    }
                    const cleared = previous.length;
                    if (cleared)
                        Log.i(`rescan: cleared ${cleared} old candidate(s) in the scan area`);
                    const SAMPLE_ZOOM = plan.zoom;
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(extent, detection + 50));
                    const toLonLat = ([gx, gy]) => Geo.pixelToLonLat((gx + this._origin[0] + 0.5) * CELL_PX, (gy + this._origin[1] + 0.5) * CELL_PX, SAMPLE_ZOOM);
                    const cellCenter = (k) => toLonLat(cellXY(k));
                    const midLat = (extent[1] + extent[3]) / 2;
                    const index = wazeSegs.length ? buildRoadIndex(wazeSegs, [(extent[0] + extent[2]) / 2, midLat], Math.max(detection, 10)) : null;
                    const free = new Set();

                    const candSegs = [];
                    for (const c of State.candidates.values()) {
                        if (c.status === 'Candidate' || c.status === 'Drafted') {
                            for (let i = 1; i < c.coords.length; i++)
                                candSegs.push([c.coords[i - 1], c.coords[i]]);
                        }
                    }
                    const candIndex = candSegs.length ? buildRoadIndex(candSegs.map((e) => ({
                                    coords: e
                                })), [(extent[0] + extent[2]) / 2, midLat], this._pass.spacing) : null;

                    for (const k of cells) {
                        const c = cellCenter(k);
                        if (c[0] < extent[0] || c[0] > extent[2] || c[1] < extent[1] || c[1] > extent[3])
                            continue;
                        if (index && index.near(c[0], c[1], detection))
                            continue;
                        if (candIndex && candIndex.near(c[0], c[1], this._pass.spacing))
                            continue;
                        free.add(k);
                    }
                    const cellM = (CELL_PX * 156543.03392 * Math.cos(Geo.rad(midLat))) / 2 ** SAMPLE_ZOOM;
                    const minCells = Math.max(4, Math.ceil(this._pass.minLen / cellM));
                    const paths = extractPaths(free, minCells);
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    for (const path of paths) {
                        const coords = Geo.simplify(path.map(toLonLat), 1);
                        if (coords.length < 2 || Geo.length(coords) < this._pass.minLen)
                            continue;
                        this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();
                    this.pruneMapped(); // Run prune here so the UI reflects true state before notifying
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    // Carry ticks / 1W / flow over to rebuilt candidates that still match an old one.
                    const kept = this.carryOver(previous);

                    const t = this._scanTiming || {};
                    Log.i(`scan timings: total ${Math.round(performance.now() - t0)} ms, fetch+decode ${t.fetchMs ?? '?'} ms for ${t.tiles ?? '?'} tiles, ` +
`candidates: ${stats.added} new / ${stats.merged} merged / ${stats.split} split / ${stats.duplicate} dup`);
                    UI.notify(`${this._pass.city ? 'City mode. ' : ''}Rescan: ${cleared} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} continued, ${stats.split} split, ${stats.duplicate} dup. Candidates: ${this.liveCount()}.${this.areaNote(area)}${inView ? '' : ' WARNING: no mapped roads were loaded in view, so the existing-road check could not run. New candidates may lie on top of mapped roads. Wait for the roads to draw, then Scan again.'}}`,
                        !inView ? 'warn' : (stats.added || stats.merged ? 'ok' : 'info'));
                    UI.changed();
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('scan', err);
                    UI.notify(`Scan failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    UI.setBusy(false);
                    clearScanFrame();
                    UI.changed(); // UI.changed() already calls CandidateLayer.refresh()
                    UI.updateGuide();
                }
            },

            liveCount() {
                return [...State.candidates.values()].filter((c) => c.status === 'Candidate').length;
            },
            clearInFrame(frame, source) {
                const inFrame = (p) => p[0] >= frame[0] && p[0] <= frame[2] && p[1] >= frame[1] && p[1] <= frame[3];
                const previous = [];
                for (const old of[...State.candidates.values()]) {
                    if (old.status !== 'Candidate' || old.source !== source)
                        continue;
                    if (!old.coords.every(inFrame))
                        continue;
                    previous.push({
                        coords: old.coords,
                        selected: !!old.selected,
                        oneWay: !!old.oneWay,
                        flowLocked: !!old.flowLocked
                    });
                    State.candidates.delete(old.id);
                }
                return previous;
            },

            carryOver(previous) {
                let kept = 0;
                if (!previous.length)
                    return kept;
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pts = Geo.densify(c.coords, 8);
                    let best = null,
                    bestShare = 0;
                    for (const old of previous) {
                        const near = pts.filter((p) => {
                            const r = Geo.nearestOnLine(p, old.coords);
                            return r && r.dist <= 10;
                        }).length / pts.length;
                        if (near > bestShare) {
                            bestShare = near;
                            best = old;
                        }
                    }
                    if (!best || bestShare < 0.6)
                        continue;
                    c.selected = best.selected;
                    c.oneWay = best.oneWay;
                    if (best.flowLocked) {
                        const a = alongLine(c.coords, best.coords[0]);
                        const b = alongLine(c.coords, best.coords[best.coords.length - 1]);
                        if (b < a) {
                            c.coords = c.coords.slice().reverse();
                            [c.origStart, c.origEnd] = [c.origEnd, c.origStart];
                            [c.jStart, c.jEnd] = [!!c.jEnd, !!c.jStart];
                            this.restampSeams(c);
                        }
                        c.flowLocked = true;
                    }
                    kept++;
                }
                return kept;
            },

            async importSuggestions() {
                if (State.scanning) {
                    UI.notify('A scan is running. Let it finish, then import.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish before importing.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Reading WME segment suggestions...');
                try {
                    await SuggestionLayer.begin();
                    if (SuggestionLayer.didWeEnableIt)
                        UI.setBusy(true, 'Reading WME segment suggestions (suggestion layer is on for this pass only)...');
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`import auto-zoom from ${zoom} to ${need} to load suggestions`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the suggestions...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 8000,
                            quietMs: 900
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the import auto-zoom; checking the suggestion count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Import suggestions again.`);
                        }
                    }

                    if (SuggestionLayer.didWeEnableIt) {
                        // We just turned the suggestion layer on for this pass.
                        // Wait until WME actually produces suggestions (or times out).
                        UI.setBusy(true, 'Waiting for WME to load suggestions...');
                        let prev = -1,
                        stable = 0;
                        const startAt = Date.now();
                        const until = startAt + 20000; // up to 20s
                        while (Date.now() < until) {
                            let a = sdk.DataModel.SegmentSuggestions.getAll();
                            if (isPromise(a))
                                a = await a;
                            const n = (a || []).length;
                            const elapsed = Date.now() - startAt;

                            if (n > 0) {
                                // Seen suggestions — wait for 3 stable reads to make sure the fetch is complete
                                if (n === prev) {
                                    if (++stable >= 3)
                                        break;
                                } else
                                    stable = 0;
                            } else if (elapsed >= 15000) {
                                // 15s and still nothing → assume empty viewport
                                break;
                            }
                            prev = n;
                            await sleep(400);
                        }
                    }
                    await this.waitForRoads(); // compare against the roads as they are now
                    UI.setBusy(true, 'Reading WME segment suggestions...');
                    const api = sdk.DataModel.SegmentSuggestions;
                    if (!api || typeof api.getAll !== 'function')
                        throw new Error('This WME build has no SegmentSuggestions API.');
                    let all = api.getAll();
                    if (isPromise(all))
                        all = await all;
                    const ext = await MapUtil.extent();
                    const list = (all || []).filter((s) => s && s.status === 'OPEN' && !s.segmentId
                         && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1
                         && Geo.bboxOverlap(Geo.bbox(s.geometry.coordinates), ext));
                    // Fresh start: drop old imported candidates fully inside the view (only if WME returned some).
                    const previous = list.length ? this.clearInFrame(ext, 'google') : [];
                    if (State.candidates.size)
                        this.pruneMapped();
                    this._pass = this.limits(await MapUtil.zoom());
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(ext, this._pass.radius + 50));
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    this._importSource = 'google';
                    try {
                        for (const s of list) {
                            const coords = Geo.simplify(s.geometry.coordinates.map((c) => [c[0], c[1]]), 1);
                            if (coords.length < 2)
                                continue;
                            this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                        }
                    } finally {
                        this._importSource = null;
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();

                    this.pruneMapped();
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    const kept = this.carryOver(previous);
                    const short = list.length - stats.added - stats.merged - stats.duplicate;
                    UI.notify(`Suggestions in view: ${list.length} open. ${previous.length} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} merged, ${stats.duplicate} already listed${short > 0 ? `, ${short} skipped (shorter than ${this.minLen()} m or already on a mapped road)` : ''}. Candidates: ${this.liveCount()}.${this.areaNote(area)}`,
                        stats.added || stats.merged ? 'ok' : 'info');
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('importSuggestions', err);
                    UI.notify(`Import failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    try {
                        await SuggestionLayer.end();
                    } catch (e) {
                        Log.w('suggestion layer end failed', e);
                    }
                    UI.setBusy(false);
                }
            }, // <-- This comma must be here to separate the methods inside the Candidates object

            splitByProtection(coords) {
                const buf = Settings.get('highLockBuffer');
                const search = buf + 10;
                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), search));
                if (!pool.length)
                    return [{
                            coords,
                            review: null,
                            origStart: null,
                            origEnd: null
                        }
                    ];
                const pts = Geo.densify(coords, 3);
                const keep = [];
                let review = null;
                for (const p of pts) {
                    let blocked = false;
                    for (const s of pool) {
                        const isHigh = s.lockRank > State.editorRank;
                        const isProt = NEVER_CONNECT.includes(s.roadType);
                        if (!isHigh && !isProt)
                            continue;
                        const r = Geo.nearestOnLine(p, s.coords);
                        if (!r)
                            continue;
                        if (r.dist <= search) {
                            blocked = true;
                            if (!review)
                                review = isProt ? `near ${roadTypeName(s.roadType)} #${s.id}` : `near ${lockLabel(s.lockRank)} #${s.id}`;
                            break;
                        }
                    }
                    keep.push({
                        p,
                        blocked
                    });
                }
                const bufferCells = Math.ceil(buf / 3);
                keep.forEach((k, i) => {
                    if (!k.blocked)
                        return;
                    for (let j = Math.max(0, i - bufferCells); j <= Math.min(keep.length - 1, i + bufferCells); j++)
                        keep[j].blocked = true;
                });

                const runs = [];
                let cur = [];
                let gapBefore = null;
                for (let i = 0; i < keep.length; i++) {
                    const k = keep[i];
                    if (k.blocked) {
                        if (cur.length >= 2) {
                            runs.push({
                                coords: Geo.simplify(cur.map((x) => x.p), 1),
                                review,
                                origStart: gapBefore,
                                origEnd: k.p
                            });
                        }
                        cur = [];
                        gapBefore = k.p;
                    } else
                        cur.push(k);
                }
                if (cur.length >= 2)
                    runs.push({
                        coords: Geo.simplify(cur.map((x) => x.p), 1),
                        review,
                        origStart: gapBefore,
                        origEnd: null
                    });
                return runs.length ? runs : [{
                        coords,
                        review,
                        origStart: null,
                        origEnd: null
                    }
                ];
            },

            absorb(coords, stats, wazeSegs) {
                const COVER = this._pass ? this._pass.cover : 12;
                const pts = Geo.densify(coords, 3);
                const candSegs = [];
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate' && c.status !== 'Drafted')
                        continue;
                    const cc = c.coords;
                    for (let i = 1; i < cc.length; i++)
                        candSegs.push([cc[i - 1], cc[i]]);
                }
                const CELL = COVER;
                const grid = new Map();
                for (const [a, b] of candSegs) {
                    const ref = a[1];
                    const ax = a[0] * 111320 * Math.cos(Geo.rad(ref)),
                    ay = a[1] * 110540;
                    const bx = b[0] * 111320 * Math.cos(Geo.rad(ref)),
                    by = b[1] * 110540;
                    const i0 = Math.floor(Math.min(ax, bx) / CELL),
                    i1 = Math.floor(Math.max(ax, bx) / CELL);
                    const j0 = Math.floor(Math.min(ay, by) / CELL),
                    j1 = Math.floor(Math.max(ay, by) / CELL);
                    for (let gi = i0; gi <= i1; gi++)
                        for (let gj = j0; gj <= j1; gj++) {
                            const k = `${gi},${gj}`;
                            let a2 = grid.get(k);
                            if (!a2) {
                                a2 = [];
                                grid.set(k, a2);
                            }
                            a2.push([ax, ay, bx, by]);
                        }
                }
                const covered = pts.map((p) => {
                    const ref = p[1];
                    const px = p[0] * 111320 * Math.cos(Geo.rad(ref)),
                    py = p[1] * 110540;
                    const gi = Math.floor(px / CELL),
                    gj = Math.floor(py / CELL);
                    const r2 = COVER * COVER;
                    for (let di = -1; di <= 1; di++)
                        for (let dj = -1; dj <= 1; dj++) {
                            const a = grid.get(`${gi + di},${gj + dj}`);
                            if (!a)
                                continue;
                            for (const [ax, ay, bx, by] of a) {
                                const dx = bx - ax,
                                dy = by - ay;
                                const l2 = dx * dx + dy * dy;
                                let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                                t = t < 0 ? 0 : t > 1 ? 1 : t;
                                const ex = ax + t * dx - px,
                                ey = ay + t * dy - py;
                                if (ex * ex + ey * ey <= r2)
                                    return true;
                            }
                        }
                    return false;
                });
                if (covered.every(Boolean)) {
                    stats.duplicate++;
                    return;
                }

                const pool = wazeSegs && wazeSegs.length ? wazeSegs : WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), this.radiusFor() + 30));
                const cuts = Junctions.detect(coords, pool, this.radiusFor());
                const pieces = Junctions.split(coords, cuts);

                if (pieces.length > 1)
                    stats.split += pieces.length - 1;

                let anyPlaced = false;
                for (const piece of pieces) {
                    const sub = this._uncoveredRuns(piece.coords, covered, pts, coords, stats, piece);
                    for (const run of sub) {
                        const isProtected = this.splitByProtection(run.coords);
                        for (let ri = 0; ri < isProtected.length; ri++) {
                            const r = isProtected[ri];
                            const isFirst = ri === 0;
                            const isLast = ri === isProtected.length - 1;
                            const junctionInfo = {
                                jStart: isFirst && !!run.jStart,
                                jEnd: isLast && !!run.jEnd
                            };
                            const ok = this.place(r.coords, r.review, stats, r.origStart, r.origEnd, junctionInfo);
                            if (ok)
                                anyPlaced = true;
                        }
                    }
                }
            },

            _uncoveredRuns(pieceCoords, coveredPts, allPts, allCoords, stats, pieceJ) {
                const piecePts = Geo.densify(pieceCoords, 3);
                const KEY = 1e5;
                const cell = (lon, lat) => `${Math.round(lon * KEY)},${Math.round(lat * KEY)}`;
                const covMap = new Map();
                for (let i = 0; i < allPts.length; i++) {
                    const k = cell(allPts[i][0], allPts[i][1]);
                    if (!covMap.has(k))
                        covMap.set(k, coveredPts[i]);
                }
                const lookup = (p) => {
                    const lon0 = Math.round(p[0] * KEY),
                    lat0 = Math.round(p[1] * KEY);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const v = covMap.get(`${lon0 + dx},${lat0 + dy}`);
                            if (v !== undefined)
                                return v;
                        }
                    return false;
                };
                const isCov = piecePts.map(lookup);
                const minLen = this.minLen();
                const out = [];
                let i = 0;
                while (i < piecePts.length) {
                    if (isCov[i]) {
                        i++;
                        continue;
                    }
                    let j = i;
                    while (j + 1 < piecePts.length && !isCov[j + 1])
                        j++;
                    const slice = piecePts.slice(Math.max(0, i - 1), Math.min(piecePts.length - 1, j + 1) + 1);
                    const simp = Geo.simplify(slice, 1);
                    if (Geo.length(simp) >= minLen) {
                        out.push({
                            coords: simp,
                            jStart: i === 0 && !!(pieceJ && pieceJ.jStart),
                            jEnd: j === piecePts.length - 1 && !!(pieceJ && pieceJ.jEnd)
                        });
                    }
                    i = j + 1;
                }
                return out;
            },

            place(piece, review, stats, origStart, origEnd, junctionInfo) {
                if (!piece || piece.length < 2)
                    return false;
                if (Geo.length(piece) < this.minLen())
                    return false;

                const live = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                for (const c of live) {
                    const cJ = {
                        jStart: !!c.jStart,
                        jEnd: !!c.jEnd
                    };
                    const pJ = {
                        jStart: !!(junctionInfo && junctionInfo.jStart),
                        jEnd: !!(junctionInfo && junctionInfo.jEnd)
                    };
                    const joined = this.tryJoinJunctionAware(piece, c.coords, 15, pJ, cJ);
                    if (joined) {
                        c.coords = matchFlow(joined, c.coords);
                        c.length = Geo.length(c.coords);
                        if (review)
                            c.review = review;
                        if (origStart)
                            c.origStart = origStart;
                        if (origEnd)
                            c.origEnd = origEnd;
                        const pJm = junctionInfo || {};
                        c.jStart = !!(c.jStart || pJm.jStart);
                        c.jEnd = !!(c.jEnd || pJm.jEnd);
                        this.restampSeams(c);
                        stats.merged++;
                        return true;
                    }
                }
                if (this.liveCount() >= Settings.get('maxCandidatesStorage')) {
                    stats.full++;
                    return false;
                }

                let coords = piece,
                os = origStart || null,
                oe = origEnd || null;
                let reversed = false;
                const reverse = () => {
                    coords = coords.slice().reverse();
                    const t = os;
                    os = oe;
                    oe = t;
                    reversed = !reversed;
                };

                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), ORIENT_REACH + 20));
                if (Chain.solve(coords, pool).flipped)
                    reverse();

                Log.d(`candidate placed: ${reversed ? 'reversed' : 'as-traced'}, ${coords.length} nodes, ${Math.round(Geo.length(coords))} m`);
                const id = nextId('C');
                const c = {
                    id,
                    coords,
                    length: Geo.length(coords),
                    selected: false,
                    status: 'Candidate',
                    connected: false,
                    source: this._importSource || 'streetview',
                    radius: this.radiusFor(),
                    review: review || null,
                    origStart: os,
                    origEnd: oe,
                    oneWay: false,
                    flowLocked: false,
                    jStart: !!(junctionInfo && junctionInfo.jStart),
                    jEnd: !!(junctionInfo && junctionInfo.jEnd),
                    seamStart: {
                        state: 'clean'
                    },
                    seamEnd: {
                        state: 'clean'
                    }
                };
                this.restampSeams(c, pool);
                State.candidates.set(id, c);
                stats.added++;
                return true;
            },

            restampSeams(c, pool) {
                const p = pool || WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), ORIENT_REACH + 20));
                c.seamStart = {
                    state: 'clean'
                };
                c.seamEnd = {
                    state: 'clean'
                };
                for (const b of Chain.boundary([c], p)) {
                    const terminalIsStart = b.which === 'start';
                    const point = terminalIsStart ? c.coords[0] : c.coords[c.coords.length - 1];
                    if (!this._nodeAt(c.coords, point, b.wantNode)) {
                        const seam = {
                            state: 'break-old-locked',
                            segId: b.segId,
                            segDir: b.segDir
                        };
                        if (terminalIsStart)
                            c.seamStart = seam;
                        else
                            c.seamEnd = seam;
                    }
                }
            },
            _nodeAt(coords, point, wantNode) {
                const dFirst = Geo.haversine(point, coords[0]);
                const dLast = Geo.haversine(point, coords[coords.length - 1]);
                const present = dFirst <= dLast ? 'A' : 'B';
                return present === wantNode;
            },

            tryJoinJunctionAware(a, b, m, pJ, cJ) {
                const ea = [a[0], a[a.length - 1]],
                eb = [b[0], b[b.length - 1]];
                const flagsA = [pJ.jStart, pJ.jEnd];
                const flagsB = [cJ.jStart, cJ.jEnd];
                let best = null;
                for (let i = 0; i < 2; i++)
                    for (let k = 0; k < 2; k++) {
                        if (flagsA[i] || flagsB[k] || !continues(a, i, b, k))
                            continue;
                        const d = Geo.haversine(ea[i], eb[k]);
                        if (d <= m && (!best || d < best.d))
                            best = {
                                d,
                                i,
                                k
                            };
                    }
                if (!best)
                    return null;
                const A = best.i === 1 ? a : a.slice().reverse();
                const B = best.k === 0 ? b : b.slice().reverse();
                return Geo.simplify([...A, ...(best.d < 1 ? B.slice(1) : B)], 1);
            },

            mergeCandidates() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                let mergedCount = 0;

                // Iterate backwards so we can delete safely
                for (let i = allCands.length - 1; i >= 0; i--) {
                    const c1 = allCands[i];
                    if (c1.status !== 'Candidate')
                        continue;

                    for (let j = i - 1; j >= 0; j--) {
                        const c2 = allCands[j];
                        if (c2.status !== 'Candidate')
                            continue;

                        // Check endpoints
                        const ends1 = [c1.coords[0], c1.coords[c1.coords.length - 1]];
                        const ends2 = [c2.coords[0], c2.coords[c2.coords.length - 1]];

                        let bestDist = Infinity;
                        let matchType = null;

                        for (let e1 = 0; e1 < 2; e1++) {
                            for (let e2 = 0; e2 < 2; e2++) {
                                const d = Geo.haversine(ends1[e1], ends2[e2]);
                                if (d < bestDist) {
                                    bestDist = d;
                                    matchType = {
                                        c1End: e1,
                                        c2End: e2
                                    };
                                }
                            }
                        }

                        // never join across a junction, or swallow a ticked candidate
                        const atJunction = matchType && ((matchType.c1End ? c1.jEnd : c1.jStart) || (matchType.c2End ? c2.jEnd : c2.jStart));
                        if (bestDist <= 15 && !atJunction && !c1.selected && !c2.selected) {
                            if (continues(c1.coords, matchType.c1End, c2.coords, matchType.c2End)) {
                                // Merge them
                                let coords1 = c1.coords.slice();
                                let coords2 = c2.coords.slice();
                                if (matchType.c1End === 0)
                                    coords1.reverse();
                                if (matchType.c2End === 1)
                                    coords2.reverse();

                                const jStart = !!(matchType.c1End ? c1.jStart : c1.jEnd);
                                const jEnd = !!(matchType.c2End ? c2.jStart : c2.jEnd);
                                c1.coords = deJerk(coords1.concat(coords2));
                                c1.jStart = jStart;
                                c1.jEnd = jEnd;
                                this.restampSeams(c1);
                                c1.length = Geo.length(c1.coords);
                                c1.source = (c1.source === 'streetview' || c2.source === 'streetview') ? 'streetview' : 'google';

                                State.candidates.delete(c2.id);
                                c2.status = 'Merged';
                                mergedCount++;
                            }
                        }
                    }
                }
                return mergedCount;
            },

            // True when 60%+ of the candidate lies on a road or draft, or a stretch of it runs alongside one.
            // Crossings, side roads and end-to-end continuations do not count.
            mostlyOnMapped(c) {
                const det = this.radiusFor(c);
                const pool = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(c.coords), det));
                if (!pool.length)
                    return false;
                const pts = Geo.densify(c.coords, 6);
                let n = 0;
                for (const p of pts)
                    if (WazeData.nearest(p, det, pool))
                        n++;
                if (pts.length > 0 && n / pts.length >= 0.6)
                    return true;
                return runsAlongRoad(Geo.densify(c.coords, 3), pool, det).some(Boolean);
            },
            // After a save: remove candidates that now lie on saved roads, ticked ones included.
            async dropMapped() {
                WazeData.invalidate();
                await WazeData.refresh(true);
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate' && c.selected && this.mostlyOnMapped(c))
                        c.selected = false;
                });
                const r = this.pruneMapped();
                Log.i(`road check after save: ${r.removed} candidate(s) removed, ${r.split} trimmed`);
                UI.changed();
            },
            pruneMapped() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                if (!allCands.length)
                    return {
                        removed: 0,
                        split: 0,
                        unticked: []
                    };

                // A ticked candidate stays untouched unless it now overlaps a road or draft.
                // Then it is un-ticked so the editor can review what is left of it.
                const unticked = [];
                for (const c of allCands) {
                    if (c.selected && this.mostlyOnMapped(c)) {
                        c.selected = false;
                        unticked.push(c.id);
                    }
                }
                if (unticked.length)
                    Log.i(`overlap check: un-ticked ${unticked.join(', ')} (on a road or unsaved draft)`);

                let removed = 0;
                let split = 0;

                // ==========================================
                // B. Remove Duplicate Candidates
                // ==========================================
                const refLat = allCands[0].coords[0][1];
                const refLon = allCands[0].coords[0][0];
                // FIX #3: index returns the matched owner id directly; no inner O(n) loop.
                const index = buildRoadIndex(allCands.map(c => ({
                                coords: c.coords,
                                id: c.id
                            })), [refLon, refLat], 12);

                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const pts = Geo.densify(c.coords, 10);
                    const hitIds = new Map();
                    for (const p of pts) {
                        const id = index.nearMatch(p[0], p[1], Math.min(12, this.radiusFor(c)));
                        if (id && id !== c.id)
                            hitIds.set(id, (hitIds.get(id) || 0) + 1);
                    }
                    if (!hitIds.size)
                        continue;

                    // take the candidate we overlap most with
                    let dupId = null,
                    best = 0;
                    for (const [id, n] of hitIds) {
                        if (n > best) {
                            best = n;
                            dupId = allCands.find(x => x.id === id) || null;
                        }
                    }
                    if (!dupId)
                        continue;

                    if ((best / pts.length) >= 0.6) {
                        let shouldDelete = false;
                        if (c.source === 'google' && dupId.source === 'streetview')
                            shouldDelete = true;
                        else if (c.source === dupId.source && idNum(c.id) > idNum(dupId.id))
                            shouldDelete = true;

                        if (shouldDelete) {
                            State.candidates.delete(c.id);
                            removed++;
                            continue;
                        }
                    }
                }

                // ==========================================
                // C & D. Suppress Existing Roads & Partial Splitting
                // ==========================================
                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const det = this.radiusFor(c);
                    // Mapped roads and our own unsaved drafts. Candidates that only touch a draft
                    // (junction, continuation) survive, so later Convert clicks still work.
                    const combinedPool = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(c.coords), det));

                    if (!combinedPool.length)
                        continue;

                    const pts = Geo.densify(c.coords, 6);
                    let nearRoadCount = 0;
                    for (const p of pts) {
                        if (WazeData.nearest(p, det, combinedPool))
                            nearRoadCount++;
                    }

                    // 60% or more on a road = Delete
                    if (nearRoadCount / pts.length >= 0.6) {
                        State.candidates.delete(c.id);
                        removed++;
                        continue;
                    }

                    // Partial Split
                    const fine = Geo.densify(c.coords, 3);
                    const mappedPool = WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), det));
                    const on = fine.map((p) => !!WazeData.nearest(p, 3, mappedPool));
                    // Also cut stretches that run alongside a mapped road inside the detection radius.
                    // Crossings and side roads leaving at an angle are not "alongside".
                    runsAlongRoad(fine, combinedPool, det).forEach((v, i) => {
                        if (v)
                            on[i] = true;
                    });

                    // Ignore stubs at ends
                    for (let i = 0; i < on.length; i++) {
                        if (Geo.haversine(fine[0], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }
                    for (let i = on.length - 1; i >= 0; i--) {
                        if (Geo.haversine(fine[fine.length - 1], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }

                    if (!on.some(Boolean))
                        continue; // Fully clean

                    const minLen = c.radius && c.radius < Settings.get('detectionRadius') ? Math.min(20, Settings.get('minCandidateLength')) : this.minLen();
                    const runs = [];
                    let cur = [];
                    for (let i = 0; i < fine.length; i++) {
                        if (on[i]) {
                            if (cur.length > 1)
                                runs.push(cur);
                            cur = [];
                        } else
                            cur.push(fine[i]);
                    }
                    if (cur.length > 1)
                        runs.push(cur);

                    const keep = runs.map(r => Geo.simplify(r, 1)).filter(r => Geo.length(r) >= minLen);

                    split++;
                    if (!keep.length) {
                        State.candidates.delete(c.id);
                        removed++;
                    } else {
                        c.coords = keep[0];
                        c.length = Geo.length(keep[0]);
                        c.origStart = c.origEnd = null;

                        for (let k = 1; k < keep.length; k++) {
                            const id = nextId('C');
                            State.candidates.set(id, {
                                ...c,
                                id,
                                coords: keep[k],
                                length: Geo.length(keep[k]),
                                selected: false,
                                jStart: false,
                                jEnd: false,
                                seamStart: {
                                    state: 'clean'
                                },
                                seamEnd: {
                                    state: 'clean'
                                }
                            });
                        }
                    }
                }

                return {
                    removed,
                    split,
                    unticked
                };
            },
            selected() {
                return [...State.candidates.values()].filter((c) => c.selected && c.status === 'Candidate');
            },
            selectAll(on) {
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate')
                        c.selected = !!on;
                });
            },

            flip(c, visited) {
                visited = visited || new Set();
                if (visited.has(c.id))
                    return;
                visited.add(c.id);
                c.coords = c.coords.slice().reverse();
                const t = c.origStart;
                c.origStart = c.origEnd;
                c.origEnd = t;
                const jt = c.jStart;
                c.jStart = !!c.jEnd;
                c.jEnd = !!jt;
                c.flowLocked = true;
                try {
                    this.restampSeams(c);
                } catch (e) {
                    Log.w('restamp after flip failed', e);
                }

                const links = Chain.links(c);
                for (const nb of links) {
                    if (nb.flowLocked)
                        continue;
                    if (visited.has(nb.id))
                        continue;
                    const near = (a, b) => Geo.haversine(a, b) <= 3;
                    const cEnds = [{
                            pt: c.coords[0],
                            j: !!c.jStart
                        }, {
                            pt: c.coords[c.coords.length - 1],
                            j: !!c.jEnd
                        }
                    ];
                    const nbEnds = [{
                            pt: nb.coords[0],
                            j: !!nb.jStart
                        }, {
                            pt: nb.coords[nb.coords.length - 1],
                            j: !!nb.jEnd
                        }
                    ];
                    const junctionSeam = cEnds.some((ce) =>
                            ce.j && nbEnds.some((ne) => ne.j && near(ce.pt, ne.pt)));
                    if (junctionSeam)
                        this.flip(nb, visited);
                }
            },
            toggleOneWay(c) {
                c.oneWay = !c.oneWay;
            },

            removeSelected() {
                const list = this.selected();
                list.forEach((c) => {
                    UI.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(c.id);
                });
                return list.length;
            },
            clear() {
                State.candidates.clear();
            }
        };
        /* ===== GENERATED SEGMENTS ===== */
        async function getSeg(id) {
            try {
                let s = sdk.DataModel.Segments.getById({
                    segmentId: id
                });
                if (isPromise(s))
                    s = await s;
                return s || null;
            } catch (e) {
                return null;
            }
        }
        async function editCount() {
            try {
                let n = sdk.Editing.getUnsavedChangesCount();
                if (isPromise(n))
                    n = await n;
                return typeof n === 'number' ? n : null;
            } catch (e) {
                return null;
            }
        }

        async function editingDraft() {
            try {
                let sel = sdk.Editing.getSelection();
                if (isPromise(sel))
                    sel = await sel;
                if (!sel || sel.objectType !== 'segment' || !Array.isArray(sel.ids))
                    return false;
                const mine = new Set();
                State.generated.forEach((g) => (g.allIds || []).forEach((i) => mine.add(i)));
                return sel.ids.some((i) => mine.has(i) || (typeof i === 'number' && i < 0));
            } catch (e) {
                return false;
            }
        }

        const Generated = {
            busy: false,
            _waiting: false,
            _run: null,
            _rt: null,
            visible() {
                return [...State.generated.values()].filter((g) => g.status !== 'Undone');
            },

            // NEW — drafts from this script still pending in WME
            unverifiedCount() {
                return [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length
                     && g.status !== 'Saved'
                     && g.status !== 'Undone'
                     && g.status !== 'Error')
                .length;
            },

            // NEW — true when Flow B is active AND the user still has unsaved drafts
            gated() {
                if (Settings.get('workflowMode') !== 'gated')
                    return false;
                if (!State.gatedUntilSaved)
                    return false;
                return this.unverifiedCount() > 0;
            },

            candSnapshot(c) {
                return {
                    id: c.id,
                    coords: c.coords,
                    length: c.length,
                    review: c.review || null,
                    origStart: c.origStart || null,
                    origEnd: c.origEnd || null,
                    oneWay: !!c.oneWay,
                    flowLocked: !!c.flowLocked,
                    jStart: !!c.jStart,
                    jEnd: !!c.jEnd,
                    radius: c.radius,
                    seamStart: c.seamStart || {
                        state: 'clean'
                    },
                    seamEnd: c.seamEnd || {
                        state: 'clean'
                    }
                };
            },
            restoreCandidate(snap) {
                if (!snap || !snap.coords)
                    return false;
                const live = State.candidates.get(snap.id);
                if (live && live.status === 'Candidate')
                    return false;
                const det = Candidates.radiusFor(snap);
                const segs = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(snap.coords), det));
                if (segs.length) {
                    const pts = Geo.densify(snap.coords, 6);
                    if (pts.filter((p) => WazeData.nearest(p, det, segs)).length / pts.length >= 0.7)
                        return false;
                }
                State.candidates.set(snap.id, {
                    ...snap,
                    selected: false,
                    status: 'Candidate',
                    connected: false
                });
                return true;
            },

            async _panTo(coord, zoom) {
                const dist = async() => {
                    const c = await MapUtil.centerNow();
                    return c ? Geo.haversine([c.lon, c.lat], coord) : Infinity;
                };
                const alreadyThere = (await dist()) <= 50 && (await MapUtil.zoom()) === zoom;
                for (let attempt = 0; attempt < 2; attempt++) {
                    if (!alreadyThere || attempt > 0) {
                        const loaded = MapLoad.wait();
                        await MapUtil.focus(coord, zoom);
                        if (!(await loaded))
                            Log.d('no wme-map-data-loaded before timeout; verifying the map centre anyway');
                    }
                    await WazeData.refresh();
                    const d = await dist();
                    if (d <= 50) {
                        Log.i(`centre verified: ${Math.round(d)} m from target (attempt ${attempt + 1})`);
                        return {
                            ok: true,
                            dist: d
                        };
                    }
                    Log.w(`map centre is ${Math.round(d)} m from the target (attempt ${attempt + 1})`);
                }
                return {
                    ok: false,
                    dist: await dist()
                };
            },

            async relocate(row, tol = 2.5) {
                await WazeData.refresh();
                const mine = WazeData.all().filter((s) => {
                    if (row.segmentIds.includes(s.id))
                        return false;
                    const pts = Geo.densify(s.coords, 4);
                    return pts.filter((p) => {
                        const r = Geo.nearestOnLine(p, row.coords);
                        return r && r.dist <= tol;
                    }).length / pts.length >= 0.8;
                }).map((s) => s.id);
                if (mine.length) {
                    row.segmentIds = mine;
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                }
            },

            async pendingCount() {
                const own = [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                const wme = await editCount();
                return Math.max(own, wme === null ? 0 : wme);
            },

            _orderPicked(list, run) {
                const rest = list.filter((c) => !(run.skipped && run.skipped.has(c.id)));
                const ctr = run.savedCenter,
                ext = run.startExtent;
                if (!ctr)
                    return rest;
                const onScreen = (c) => !!ext && this._ptsInside(this._probePoints(c.coords), ext);
                const dist = (c) => {
                    const b = Geo.bbox(c.coords);
                    return Geo.haversine([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], [ctr.lon, ctr.lat]);
                };
                return rest.map((c) => ({
                        c,
                        v: onScreen(c) ? 0 : 1,
                        d: dist(c)
                    }))
                .sort((x, y) => x.v - y.v || x.d - y.d).map((x) => x.c);
            },

            _probePoints(coords) {
                return [coords[0], coords[Math.floor(coords.length / 2)], coords[coords.length - 1]];
            },
            _ptsInside(pts, ext) {
                if (!ext)
                    return false;
                const padLat = 10 / 110540;
                return pts.every((p) => p[0] >= ext[0] && p[0] <= ext[2] && p[1] >= ext[1] + padLat && p[1] <= ext[3] - padLat);
            },

            async _confirmTilesLoaded(first, mult = 1) {
                const settle = Math.min(20000, Math.max(500, Number(Settings.get('tileSettleMs')) || 1500) * mult);
                let probe = this._probePoints(first.coords);
                let why = 'timed out';

                if (!this._ptsInside(probe, await MapUtil.extent())) {
                    const zoom = (await MapUtil.zoom()) || 16;
                    const fb = Geo.bbox(first.coords);
                    const centre = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                    Log.i(`${first.id} is larger than the view: loading its ends first`);
                    for (const pt of[probe[0], probe[2], centre]) {
                        const loaded = MapLoad.wait({
                            timeoutMs: settle + 500,
                            quietMs: settle
                        });
                        await MapUtil.focus(pt, zoom);
                        await loaded;
                    }
                    probe = [probe[1]];
                }
                const t0 = Date.now();
                const limit = t0 + 8000 * mult + settle;
                while (Date.now() < limit) {
                    if (this._stop)
                        return {
                            ok: false,
                            why: 'stopped'
                        };
                    const ext = await MapUtil.extent();
                    if (!this._ptsInside(probe, ext)) {
                        why = 'the candidate is not inside the view';
                        await sleep(250);
                        continue;
                    }
                    const quietFor = Date.now() - Math.max(MapLoad.lastAt, t0);
                    if (quietFor >= settle) {
                        await WazeData.refresh(true);
                        const last = MapLoad.lastAt;
                        const ext2 = await MapUtil.extent();
                        if (last <= Math.max(0, Date.now() - settle) && this._ptsInside(probe, ext2)) {
                            return {
                                ok: true,
                                roads: WazeData.inBox(ext2).length
                            };
                        }
                    }
                    why = 'map data is still changing';
                    UI.setBusy(true, `Waiting for map data to settle (${Math.max(0, Math.ceil((settle - quietFor) / 100) / 10)} s quiet needed)...`);
                    await sleep(250);
                }
                Log.w(`tile check failed for ${first.id}: ${why}`);
                return {
                    ok: false,
                    why
                };
            },
            // What WME reports about editing right now (undefined = not available).
            async editState() {
                const read = async(name) => {
                    try {
                        let v = sdk.Editing[name]();
                        if (isPromise(v))
                            v = await v;
                        return v;
                    } catch (e) {
                        return undefined;
                    }
                };
                return {
                    editingAllowed: await read('isEditingAllowed'),
                    drawing: await read('isDrawingInProgress'),
                    selection: await read('getSelection'),
                    saveMode: await read('getCurrentSaveMode'),
                    practice: await read('isPracticeModeOn'),
                    snapshot: await read('isSnapshotModeOn'),
                    unsaved: await read('getUnsavedChangesCount')
                };
            },

            blockedReason(st) {
                if (st.drawing === true)
                    return 'a drawing is in progress in WME (finish it or press Esc)';
                if (st.snapshot === true)
                    return 'WME is in snapshot (live map) view';
                if (st.editingAllowed === false)
                    return 'WME says editing is not allowed right now';
                return null;
            },

            async convertSelected(isContinuation = false) {
                // NEW — Force reset: clear the busy/gated state immediately
                if (!isContinuation && Settings.get('forceResetConvert')) {
                    this.busy = false;
                    this._waiting = false;
                    State.gatedUntilSaved = false;
                    Settings.set('forceResetConvert', false);
                    UI.refresh();
                }

                if (this.busy || this._waiting)
                    return;

                // NEW — Flow B gate: refuse while unsaved drafts from a previous pass exist
                if (this.gated()) {
                    const n = this.unverifiedCount();
                    UI.notify(`Gated workflow: ${n} draft(s) from the previous pass are still unsaved. Save them in WME before converting again.`, 'warn');
                    UI.toast(`Save the ${n} pending draft(s) first.`, 'warn', 6000);
                    return;
                }

                let picked = Candidates.selected();
                if (!picked.length) {
                    UI.notify('Select candidate(s) first.', 'warn');
                    return;
                }

                const remindAt = Math.max(0, Number(Settings.get('maxPendingEdits')) || 0);

                if (!isContinuation) {
                    this._stop = false;
                    UI._checkpoint = null;
                    this._waiting = true;
                    try {
                        await WazeData.refresh(true);
                        // No full prune here: the safety net below un-ticks (and reports)
                        // anything lying on a mapped road or on one of our unsaved drafts.
                        picked = Candidates.selected();
                        if (!picked.length)
                            return;
                        {   // last safety net: never create a draft on top of a road that is already mapped (ticks are removed, nothing is deleted)
                            const onMapped = picked.filter((c) => Candidates.mostlyOnMapped(c));
                            if (onMapped.length) {
                                onMapped.forEach((c) => { c.selected = false; });
                                Log.i(`Convert: un-ticked ${onMapped.length} candidate(s) that lie on an already-mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                                UI.notify(`${onMapped.length} ticked candidate(s) are already on a road or unsaved draft and were un-ticked: ${onMapped.map((c) => c.id).join(', ')}.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        {   // drafts outside the editable area are rejected by WME
                            await EditArea.load();
                            const outside = picked.filter((c) => !EditArea.allows(c.coords));
                            if (outside.length) {
                                outside.forEach((c) => { c.selected = false; });
                                UI.notify(`${outside.length} ticked candidate(s) reach outside your editable area and were un-ticked: ${outside.map((c) => c.id).join(', ')}. Scan or Import again to trim them.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        const pending = await this.pendingCount();

                        const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                        const perClickCap = Math.min(50, Math.max(per, Number(Settings.get('maxConvertPerClick')) || per));
                        const autoBatch = true;

                        const toConvert = autoBatch
                             ? Math.min(picked.length, perClickCap)
                             : Math.min(picked.length, per);

                        const total = Math.ceil(toConvert / per);
                        const risk = remindAt > 0 && pending + toConvert >= remindAt;

                        const notes = [];
                        if (picked.length > perClickCap) {
                            notes.push(`You ticked ${picked.length}; the cap is ${perClickCap}. This click will attempt ${perClickCap}. ${picked.length - perClickCap} stay ticked for the next pass.`);
                        }
                        if (remindAt > 0) {
                            if (pending >= remindAt) {
                                if (!this._remindFired) {
                                    notes.push(`You have ${pending} unsaved edits in WME (reminder threshold: ${remindAt}). Align, connect and save the current drafts before adding more. This is a reminder only; Convert continues.`);
                                    this._remindFired = true;
                                }
                            } else
                                this._remindFired = false;
                        }
                        const pct = Math.max(0, Number(Settings.get('unverifiedSoftStopPct')) || 0);
                        if (pct > 0 && Settings.get('workflowMode') !== 'gated') { // NEW: skip in Gated mode
                            const unverified = [...State.generated.values()]
                            .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                            const thr = Math.ceil(perClickCap * pct / 100);
                            if (unverified >= thr) {
                                if (!this._unverFired) {
                                    notes.push(`${unverified} drafts from this script are still unsaved (reminder at ${thr}). Align and verify them, then Save, before converting more. This is a reminder only; Convert continues.`);
                                    this._unverFired = true;
                                }
                            } else
                                this._unverFired = false;
                        }
                        if (notes.length)
                            UI.checkpoint(notes);
                        const acked = !!Settings.get('responsibilityAcknowledged');
                        const preset = PRESETS.find((p) => p.key === Settings.get('roadPreset')) || PRESETS[0];
                        if (!acked) {
                            const go = await UI.confirmConvert({
                                count: toConvert,
                                ticked: picked.length,
                                per,
                                total,
                                roadLabel: preset.label,
                                limit: remindAt,
                                risk,
                                acked,
                                autoBatch
                            });
                            if (!go) {
                                UI.notify('Conversion cancelled. Nothing was created.', 'info');
                                return;
                            }
                        } else {
                            const stay = picked.length - toConvert;
                            const summary = `Converting ${toConvert} of ${picked.length} ticked as ${preset.label}${stay > 0 ? ` (${stay} stay ticked for the next pass)` : ''}. Nothing is saved until you press WME Save.`;
                            UI.notify(summary, 'info');
                            UI.toast(summary, 'info', 5000);
                        }
                        this._runCreated = 0;
                        this._run = {
                            total: autoBatch ? total : 1,
                            n: 0,
                            clickBudget: toConvert,
                            convertedThisClick: 0,
                            savedCenter: await MapUtil.centerNow(),
                            savedZoom: await MapUtil.zoom(),
                            startExtent: await MapUtil.extent(),
                            skipped: new Set(),
                            tilesConfirmed: false, // NEW: confirm tiles once per click
                            confirmedExtent: null // NEW: the extent we confirmed for
                        };
                    } finally {
                        this._waiting = false;
                    }
                }
                if (!this._run)
                    this._run = {
                        total: 1,
                        n: 0,
                        savedCenter: null,
                        savedZoom: null,
                        skipped: new Set()
                    };
                const run = this._run;
                run.n++;
                if (!run.skipped)
                    run.skipped = new Set();
                picked = this._orderPicked(picked, run);

                const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                let batch;
                if (run.clickBudget === undefined || run.clickBudget === null) {
                    batch = picked.slice(0, per);
                } else {
                    const remainingBudget = Math.max(0, run.clickBudget - (run.convertedThisClick || 0));
                    batch = picked.slice(0, Math.min(per, remainingBudget));
                }

                const lbl = () => `Batch ${run.n} (${this._runCreated || 0} created, ${Candidates.selected().filter((x) => !run.skipped.has(x.id)).length} left)`;
                const restoreView = async() => {
                    if (run.savedCenter && run.savedZoom) {
                        try {
                            await sdk.Map.setMapCenter({
                                lonLat: run.savedCenter,
                                zoomLevel: run.savedZoom
                            });
                        } catch (err) {
                            Log.w('restore view failed', err);
                        }
                    }
                    this._run = null;
                };

                const viewMoved = async() => {
                    if (!run.savedCenter)
                        return false;
                    const c = await MapUtil.centerNow();
                    const z = await MapUtil.zoom();
                    if (!c)
                        return true;
                    return Geo.haversine([c.lon, c.lat], [run.savedCenter.lon, run.savedCenter.lat]) > 20 || (!!run.savedZoom && z !== run.savedZoom);
                };
                const skippedNote = () => (run.skipped.size
                     ? ` ${run.skipped.size} skipped because WME had not finished loading the map around them (${[...run.skipped].join(', ')}); they stay ticked, so press Convert again.`
                     : '');
                const finishNow = async(lead) => {
                    if (await viewMoved()) {
                        UI.setBusy(true, 'Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    UI.setBusy(false);

                    // NEW — Flow B: gate Convert after a partial pass that still created something
                    if (Settings.get('workflowMode') === 'gated' && (this._runCreated || 0) > 0) {
                        State.gatedUntilSaved = true;
                    }

                    UI.notify(`${lead}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, run.skipped.size ? 'warn' : 'ok');
                    UI.toast(`${lead}${skippedNote()}`, run.skipped.size ? 'warn' : 'ok');
                    UI.changed();
                };
                const skipAndContinue = async(cand, why) => {
                    run.skipped.add(cand.id);
                    Log.w(`skipping ${cand.id}: ${why}`);
                    UI.setBusy(false);
                    const left = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetLeft = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    if (left > 0 && budgetLeft > 0)
                        return this.convertSelected(true);
                    return finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                };

                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!batch.length) {
                    await finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                    return;
                }

                const firstCand = batch[0];
                const fb = Geo.bbox(firstCand.coords);
                const centerCoord = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                let pan;
                this._waiting = true;
                try {
                    const ext0 = await MapUtil.extent();
                    const z0 = await MapUtil.zoom();
                    if (z0 !== null && z0 >= Settings.get('convertZoom') && this._ptsInside(this._probePoints(firstCand.coords), ext0)) {
                        pan = {
                            ok: true,
                            dist: 0,
                            stayed: true
                        };
                    } else {
                        UI.setBusy(true, `Panning to ${firstCand.id} (${lbl()})...`);
                        pan = await this._panTo(centerCoord, Math.max(10, Number(Settings.get('convertZoom')) || 14));
                    }
                } finally {
                    this._waiting = false;
                }
                if (!pan.ok)
                    return skipAndContinue(firstCand, `the map did not centre on it (off by ${Math.round(pan.dist)} m)`);

                let tiles;
                // FIX #1: only confirm tiles when the map hasn't been confirmed yet this click,
                // or when the current batch isn't fully inside the confirmed extent.
                const extNow = await MapUtil.extent();
                const batchInsideConfirmed =
                    run.tilesConfirmed &&
                    run.confirmedExtent &&
                    batch.every((c) => this._ptsInside(this._probePoints(c.coords), run.confirmedExtent));

                if (batchInsideConfirmed) {
                    // Trusted: same extent, no map move, no re-check needed.
                    // If a user ever complains about drafts appearing out of view during
                    // a multi-batch run, add a fast `_confirmTilesLoaded(firstCand, 0.3)` here.
                    tiles = {
                        ok: true,
                        roads: WazeData.inBox(extNow).length,
                        cached: true
                    };
                    Log.d(`${lbl()}: reusing previous tile confirmation (map not moved)`);
                } else {
                    this._waiting = true;
                    try {
                        UI.setBusy(true, `${lbl()}: waiting for map tiles to finish loading...`);
                        tiles = await this._confirmTilesLoaded(firstCand);
                        if (!tiles.ok) {
                            UI.setBusy(true, `${lbl()}: tiles still loading, waiting longer...`);
                            tiles = await this._confirmTilesLoaded(firstCand, 2);
                        }
                    } finally {
                        this._waiting = false;
                    }
                    if (tiles.ok) {
                        run.tilesConfirmed = true;
                        run.confirmedExtent = extNow;
                    }
                }
                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!tiles.ok)
                    return skipAndContinue(firstCand, `tiles not confirmed (${tiles.why})`);
                if (!tiles.cached)
                    Log.i(`tiles confirmed loaded (${tiles.roads} roads in view)`); {
                    const ext = await MapUtil.extent();
                    const fits = (c) => this._ptsInside(this._probePoints(c.coords), ext);
                    const keep = batch.filter((c, i) => i === 0 || fits(c));
                    if (keep.length && keep.length < batch.length) {
                        Log.i(`batch trimmed to ${keep.length}/${batch.length} candidates inside the loaded view`);
                        batch = keep;
                        // FIX #1b: a trim means a candidate was outside the confirmed extent;
                        // the next sub-batch must re-confirm rather than reuse a stale extent.
                        run.tilesConfirmed = false;
                        run.confirmedExtent = null;
                    }
                }

                {   // roads near this batch are loaded now: drop any candidate that turns out to be on a mapped road
                    await WazeData.refresh(true);
                    const onMapped = batch.filter((c) => Candidates.mostlyOnMapped(c));
                    if (onMapped.length) {
                        onMapped.forEach((c) => { c.selected = false; });
                        Log.i(`${lbl()}: skipped ${onMapped.length} candidate(s) already on a mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                        UI.changed();
                        batch = batch.filter((c) => !onMapped.includes(c));
                        if (!batch.length)
                            return skipAndContinue(firstCand, 'it is already on a mapped road');
                    }
                }

                const rt = await Settings.roadTypeFor(Settings.get('roadPreset'));
                {
                    const st = await this.editState();
                    const why = this.blockedReason(st);
                    if (why) {
                        Log.w(`Convert stopped: ${why}`, st);
                        return finishNow(`${this._runCreated || 0} draft segment(s) created. Stopped because ${why}. Candidates stay ticked.`);
                    }
                }
                let userStop = false,
                created = 0,
                failed = 0,
                consecFail = 0,
                rejected = 0,
                stoppedAt = null,
                hitLimit = false;
                const madeRows = [];

                this.busy = true;
                UI.setBusy(true, `${lbl()}: converting ${batch.length} candidate(s)...`);
                try {
                    for (const [bi, c] of batch.entries()) {
                        if (this._stop) {
                            userStop = true;
                            break;
                        }
                        run.convertedThisClick = (run.convertedThisClick || 0) + 1; // NEW: per-candidate, not per-segment

                        const before = await editCount();
                        const pendingNow = await this.pendingCount();

                        UI.setBusy(true, `${lbl()}: converting ${c.id} (${bi + 1}/${batch.length}), unsaved edits ${pendingNow}...`);

                        const coords = shapeLine(c.coords, traceOpts());
                        let segmentId;
                        const add = async() => {
                            let sid = sdk.DataModel.Segments.addSegment({
                                geometry: {
                                    type: 'LineString',
                                    coordinates: coords
                                },
                                roadType: rt
                            });
                            if (isPromise(sid))
                                sid = await sid;
                            return sid;
                        };
                        try {
                            try {
                                segmentId = await add();
                            } catch (first) {
                                if (!first || first.name !== 'InvalidStateError')
                                    throw first;
                                // one retry with nothing selected
                                Log.w(`addSegment refused ${c.id}; clearing the selection and retrying once`, await this.editState());
                                try {
                                    let cs = sdk.Editing.clearSelection();
                                    if (isPromise(cs))
                                        await cs;
                                } catch (e) { /* not available */ }
                                await sleep(800);
                                segmentId = await add();
                                Log.i(`${c.id}: created on the retry after clearing the selection`);
                            }
                        } catch (err) {
                            const st = await this.editState();
                            const ext = await MapUtil.extent();
                            Log.e('addSegment failed', c.id, `${err && err.name}: ${(err && err.message) || 'no message'}`, {
                                ...st,
                                zoom: await MapUtil.zoom(),
                                metres: Math.round(Geo.length(coords)),
                                nodes: coords.length,
                                wholeLineInView: this._ptsInside(coords, ext),
                                insideEditableArea: EditArea.polys ? EditArea.allows(coords) : 'unknown'
                            });
                            failed++;
                            if (this.blockedReason(st)) { // not the candidate's fault: leave it ticked
                                stoppedAt = c;
                                break;
                            }
                            consecFail++;
                            run.failStreak = (run.failStreak || 0) + 1;
                            c.review = `WME refused to create this draft (${(err && (err.message || err.name)) || 'unknown'})`;
                            c.selected = false;
                            if (consecFail >= 3 || run.failStreak >= 3) {
                                stoppedAt = c;
                                break;
                            }
                            continue;
                        }
                        run.failStreak = 0;
                        consecFail = 0;

                        if (c.oneWay) {
                            try {
                                let dr = sdk.DataModel.Segments.updateSegment({
                                    segmentId,
                                    direction: 'A_TO_B'
                                });
                                if (isPromise(dr))
                                    await dr;
                            } catch (derr) {
                                Log.w(`could not set one-way on #${segmentId}: ${derr.message}`);
                            }
                        }

                        const row = {
                            id: nextId('S'),
                            candId: c.id,
                            cand: this.candSnapshot(c),
                            segmentId,
                            segmentIds: [segmentId],
                            allIds: [segmentId],
                            coords,
                            status: c.review ? 'Needs Manual Review' : 'OK',
                            review: c.review || null,
                            errors: [],
                            selected: false,
                            saved: false,
                            seq: ++State.counters.seq,
                            countBefore: before,
                            countAfter: null
                        };
                        State.generated.set(row.id, row);
                        madeRows.push({
                            c,
                            row
                        });
                        c.status = 'Drafted';
                        c.selected = false;
                        created++;
                        // run.convertedThisClick = (run.convertedThisClick || 0) + 1;   // REMOVED: counted above
                        row.segmentId = row.segmentIds[0] || segmentId;
                        row.countAfter = await editCount();
                        await sleep(Settings.get('convertDelayMs'));
                    }
                } finally {
                    this.busy = false;
                    UI.setBusy(false);
                }

                if (madeRows.length) {
                    await sleep(1500);
                    for (const { c, row } of madeRows) {
                            let gone = !(await getSeg(row.segmentId));
                            if (gone) {
                                await sleep(500);
                                gone = !(await getSeg(row.segmentId));
                            }
                            if (!gone)
                                continue;
                            State.generated.delete(row.id);
                            c.status = 'Candidate';
                            c.selected = false;
                            c.review = 'WME rejected this draft';
                            created--;
                            rejected++;
                            run.convertedThisClick = Math.max(0, (run.convertedThisClick || 1) - 1);
                            Log.w(`WME dropped the draft for ${c.id}; it is back in the list, unticked`);
                        }
                    }
                    WazeData.invalidate();
                    await WazeData.refresh(true);
                    await this.validate();
                    const after = Candidates.pruneMapped();
                    if (after.removed || after.split || after.unticked.length)
                        Log.i(`${lbl()}: after drafting, ${after.removed} candidate(s) removed, ${after.split} trimmed, ${after.unticked.length} un-ticked`);
                    UI.changed();
                    this._runCreated = (this._runCreated || 0) + created;

                    const remainingCount = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetRemaining = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    const more = remainingCount > 0
                         && !stoppedAt && !hitLimit && !userStop
                         && budgetRemaining > 0;

                    let message = (run.n > 1 || more)
                     ? `${this._runCreated} draft segment(s) created so far (batch ${run.n}: ${created}).`
                     : `${created} draft segment(s) created.`;
                    if (userStop) {
                        message += ' Stopped by you.';
                        this._stop = false;
                        UI.setConverting(false);
                    }
                    if (after.unticked.length)
                        message += ` ${after.unticked.join(', ')} overlapped a road or draft: un-ticked and trimmed or removed.`;
                    if (failed)
                        message += ` ${failed} refused.`;
                    if (rejected)
                        message += ` ${rejected} dropped by WME (not allowed at that spot); they are back in the list with a review tag.`;
                    if (stoppedAt) {
                        const stoppedIdx = batch.indexOf(stoppedAt);
                        const notAttempted = stoppedIdx >= 0 ? batch.length - stoppedIdx - 1 : 0;
                        message += ` Stopped at ${stoppedAt.id}.`;
                        if (notAttempted > 0)
                            message += ` ${notAttempted} not attempted, still ticked for retry.`;
                    }
                    if (more)
                        message += ` ${remainingCount} left, continuing...`;
                    else if (remainingCount > 0)
                        message += ` ${remainingCount} still ticked.`;

                    if (more) {
                        UI.notify(message, 'warn');
                        UI.changed();
                        const pause = Math.max(0, Settings.get('batchPauseMs') || 0);
                        UI.setBusy(true, `${lbl()} done. Next batch in ${(pause / 1000).toFixed(1)} s...`);
                        await sleep(pause);
                        UI.setBusy(false);
                        return this.convertSelected(true);
                    }

                    if (await viewMoved()) {
                        UI.setBusy(true, 'Last draft created. Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    await sleep(300);
                    UI.setBusy(false);
                    UI.notify(`${message}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');
                    UI.toast(`${message}${skippedNote()}`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');

                    // NEW — Flow B: gate Convert after any successful pass
                    if (Settings.get('workflowMode') === 'gated' && created > 0) {
                        State.gatedUntilSaved = true;
                    }
                    UI.changed();
                },

                async remove(rows) {
                    if (this.busy) {
                        Log.w('remove: blocked because this.busy is true');
                        return {
                            undone: 0,
                            listed: 0,
                            refused: 'Busy, try again in a moment.'
                        };
                    }
                    this.busy = true;
                    const res = {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    try {
                        await this.reconcile(true);
                        const listOnly = rows.filter((r) => !r.segmentIds.length || r.status === 'Saved' || r.status === 'Error');
                        listOnly.forEach((r) => {
                            State.generated.delete(r.id);
                            res.listed++;
                        });

                        // Expand: if user ticks an older segment, undo it AND every newer one,
                        // because WME's undo stack only works newest-first.
                        const requested = new Set(
                                rows.filter((r) => !listOnly.includes(r) && State.generated.has(r.id)).map((r) => r.id));
                        const allUnsaved = [...State.generated.values()]
                        .filter((g) => g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error')
                        .sort((a, b) => b.seq - a.seq);
                        const toUndo = [];
                        if (requested.size > 0) {
                            let inRange = false;
                            for (const g of allUnsaved) {
                                if (requested.has(g.id))
                                    inRange = true;
                                if (inRange)
                                    toUndo.push(g);
                            }
                            toUndo.sort((a, b) => b.seq - a.seq);
                        }

                        for (const row of toUndo) {
                            if (!State.generated.has(row.id))
                                continue;
                            const now = await editCount();
                            if (now === null || row.countAfter === null) {
                                res.refused = 'WME did not report its pending-edit count, so I cannot prove nothing else would be undone. Use Ctrl+Z in WME.';
                                break;
                            }
                            if (now !== row.countAfter) {
                                res.refused = `Other edits were made after ${row.id} (WME has ${now} pending, expected ${row.countAfter}). Undo them with Ctrl+Z in WME first.`;
                                break;
                            }
                            const floor = row.countBefore;
                            let tries = 0;
                            const stillThere = async() => {
                                for (const id of row.allIds)
                                    if (await getSeg(id))
                                        return true;
                                return false;
                            };
                            while ((await stillThere()) && tries++ < 8) {
                                const c = await editCount();
                                if (c !== null && floor !== null && c <= floor)
                                    break;
                                let r = sdk.Editing.undo();
                                if (isPromise(r))
                                    await r;
                                await sleep(120);
                            }
                            if (await stillThere()) {
                                res.refused = `Could not undo ${row.id} cleanly; nothing more was changed. Use Ctrl+Z in WME.`;
                                break;
                            }
                            row.status = 'Undone';
                            row.segmentIds = [];
                            row.selected = false;
                            UI.trashCandidate(row.cand);
                            res.undone++;
                        }
                        WazeData.invalidate();
                        await WazeData.refresh(true);
                    } finally {
                        this.busy = false;
                    }
                    return res;
                },

                async removeOne(g) {
                    if (this.busy)
                        return {
                            ok: false,
                            msg: 'Busy, try again in a moment.'
                        };
                    const ids = (g.segmentIds || []).slice();
                    const unsaved = ids.filter((id) => typeof id === 'number' && id < 0);

                    // Nothing to undo: saved roads, error rows, or rows with no live segment IDs.
                    if (g.status === 'Saved' || g.status === 'Error' || !unsaved.length) {
                        State.generated.delete(g.id);
                        return {
                            ok: true,
                            listed: true
                        };
                    }

                    // Same guarded undo path as the panel's Remove button:
                    // verifies WME's pending-edit count, undoes newest-first,
                    // and only marks the row Undone once the segment is gone.
                    const res = await this.remove([g]);
                    if (res.undone)
                        return {
                            ok: true
                        };
                    return {
                        ok: false,
                        msg: res.refused || 'WME would not undo this draft. Select it in WME and press Ctrl+Z.'
                    };
                },
                async reconcile(quiet) {
                    if (this.busy && !quiet) {
                        this.again = true;
                        return;
                    }
                    let changed = false,
                    recheck = false;
                    await WazeData.refresh();
                    for (const row of[...State.generated.values()]) {
                        if (row.status === 'Error' || !row.allIds)
                            continue;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            continue;
                        }
                        const present = [];
                        for (const id of row.allIds)
                            if (await getSeg(id))
                                present.push(id);
                        if (row.status === 'Undone') {
                            if (present.length) {
                                row.segmentIds = present;
                                row.status = row.review ? 'Needs Manual Review' : 'OK';
                                changed = true;
                                const c = State.candidates.get(row.candId);
                                if (c)
                                    c.status = 'Drafted';
                                Log.i(`${row.id} came back (Redo)`);
                            }
                            continue;
                        }
                        if (present.length) {
                            row._absentSince = null;
                            if (present.join() !== row.segmentIds.join()) {
                                row.segmentIds = present;
                                row.segmentId = present[0];
                                changed = true;
                            }
                            continue;
                        }
                        const pts = Geo.densify(row.coords, 4);
                        const covered = pts.filter((p) => WazeData.nearest(p, 8)).length / pts.length >= 0.8;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            Log.i(`${row.id} is now a saved road, removed from the list`);
                            continue;
                        }
                        if (covered) {
                            await this.relocate(row, 8);
                            if (row.segmentIds.length) {
                                row.segmentId = row.segmentIds[0];
                                changed = true;
                                Log.i(`${row.id} follows its edited segment(s): ${row.segmentIds.join(',')}`);
                            }
                            continue;
                        }
                        if (await this.adoptEdited(row)) {
                            row._absentSince = null;
                            changed = true;
                            continue;
                        }
                        if (!row._absentSince) {
                            row._absentSince = Date.now();
                            recheck = true;
                            continue;
                        }
                        if (Date.now() - row._absentSince < 1000) {
                            recheck = true;
                            continue;
                        }
                        row._absentSince = null;
                        row.status = 'Undone';
                        row.segmentIds = [];
                        row.selected = false;
                        changed = true;
                        if (this.restoreCandidate(row.cand))
                            UI.notify(`${row.id} was undone in WME: candidate ${row.cand.id} is back in the list.`, 'ok');
                    }
                    if (changed)
                        UI.changed();
                    if (recheck)
                        setTimeout(() => this.reconcile().catch(() => {}), 1200);
                    if (this.again) {
                        this.again = false;
                        setTimeout(() => this.reconcile().catch(() => {}), 200);
                    }
                },

                async adoptEdited(row) {
                    await WazeData.refresh(true);
                    const claimed = new Set();
                    State.generated.forEach((g) => {
                        if (g !== row && g.allIds)
                            g.allIds.forEach((i) => claimed.add(i));
                    });
                    const rowPts = Geo.densify(row.coords, 6);
                    const mine = WazeData.all().filter((sg) => {
                        if (typeof sg.id !== 'number' || sg.id >= 0)
                            return false;
                        if (!claimed.has(sg.id)) {
                            const pts = Geo.densify(sg.coords, 6);
                            return pts.filter((p) => {
                                const r = Geo.nearestOnLine(p, row.coords);
                                return r && r.dist <= 40;
                            }).length / pts.length >= 0.6;
                        }
                        return rowPts.filter((p) => {
                            const r = Geo.nearestOnLine(p, sg.coords);
                            return r && r.dist <= 12;
                        }).length / rowPts.length >= 0.85;
                    }).map((sg) => sg.id);
                    if (!mine.length)
                        return false;
                    row.segmentIds = mine;
                    row.segmentId = mine[0];
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                    Log.d(`${row.id} follows its edited segment(s): ${mine.join(',')}`);
                    return true;
                },

                scheduleReconcile() {
                    if (![...State.generated.values()].some((g) => g.allIds && g.allIds.length))
                        return;
                    clearTimeout(this._rt);
                    this._rt = setTimeout(() => this.reconcile().catch((e) => Log.e('reconcile', e)), 300);
                },

                purgeUndone() {
                    let n = 0;
                    [...State.generated.values()].forEach((g) => {
                        if (g.status === 'Undone') {
                            State.generated.delete(g.id);
                            n++;
                        }
                    });
                    if (n)
                        Log.i(`purged ${n} undone row(s)`);
                },

                onSaved(ok) {
                    if (!ok)
                        return;
                    State.gatedUntilSaved = false; // NEW — Flow B gate lifts on save
                    UI._checkpoint = null;
                    UI.toast('Saved. Generated segments are now normal roads.', 'ok');
                    const savedCandIds = new Set();
                    State.generated.forEach((g, key) => {
                        if (g.segmentIds.length) {
                            if (g.candId)
                                savedCandIds.add(g.candId);
                            State.generated.delete(key);
                        }
                    });
                    savedCandIds.forEach((id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Drafted')
                            State.candidates.delete(id);
                    });
                    const owned = new Set([...State.generated.values()].map((g) => g.candId));
                    State.candidates.forEach((c, id) => {
                        if (c.status === 'Drafted' && !owned.has(id))
                            State.candidates.delete(id);
                    });
                    UI.notify('Saved. The generated segments are now normal roads.', 'ok');
                    UI.changed();
                    setTimeout(() => this.reconcile().catch(() => {}), 800);
                    setTimeout(() => Candidates.dropMapped().catch((e) => Log.w('post-save road check failed', e)), 1500);
                },

                onIdsChanged(list) {
                    let n = 0;
                    for (const ch of list) {
                        if (!ch || ch.oldID === undefined || ch.newID === undefined)
                            continue;
                        State.generated.forEach((g) => {
                            const i = g.segmentIds.indexOf(ch.oldID);
                            if (i >= 0) {
                                g.segmentIds[i] = ch.newID;
                                g.segmentId = g.segmentIds[0];
                                n++;
                            }
                            if (g.allIds.includes(ch.oldID) && !g.allIds.includes(ch.newID))
                                g.allIds.push(ch.newID);
                        });
                    }
                    if (n) {
                        Log.i(`ids updated after save: ${n}`);
                        UI.changed();
                    }
                },

                async validate() {
                    for (const g of State.generated.values()) {
                        if (g.status === 'Undone' || g.status === 'Error' || g.status === 'Saved' || !g.segmentIds.length)
                            continue;
                        g.errors = [];
                        g.notes = [];
                        let external = false,
                        bad = false;
                        const own = new Set(g.segmentIds);
                        for (const id of g.segmentIds) {
                            const seg = await getSeg(id);
                            if (!seg || !seg.geometry || !seg.geometry.coordinates || seg.geometry.coordinates.length < 2) {
                                bad = true;
                                continue;
                            }
                            if (lockOf(seg) > State.editorRank)
                                g.errors.push(`Locked ${lockLabel(lockOf(seg))} (you ${lockLabel(State.editorRank)})`);
                            for (const rev of[false, true]) {
                                try {
                                    let cs = sdk.DataModel.Segments.getConnectedSegments({
                                        segmentId: id,
                                        reverseDirection: rev
                                    });
                                    if (isPromise(cs))
                                        cs = await cs;
                                    if ((cs || []).some((s) => !own.has(s.id)))
                                        external = true;
                                } catch (e) { /* not available */
                                }
                            }
                        }
                        if (bad)
                            g.errors.push('Segment not found in model');
                        if (!external)
                            g.notes.push('Not connected yet (connect, or confirm a dead end)');
                        g.status = g.errors.length ? 'Warning' : (g.review ? 'Needs Manual Review' : 'OK');
                    }
                },

                async zoomTo(g) {
                    let m = null;
                    if (g.coords && g.coords.length)
                        m = g.coords[Math.floor(g.coords.length / 2)];
                    else if (g.segmentIds && g.segmentIds[0]) {
                        const seg = await getSeg(g.segmentIds[0]);
                        if (seg && seg.geometry) {
                            const cs = seg.geometry.coordinates;
                            m = cs[Math.floor(cs.length / 2)];
                        }
                    }
                    if (m)
                        await MapUtil.focus(m);
                    else
                        UI.notify('Cannot find this segment on the map.', 'warn');
                },
                async select(g) {
                    if (!g.segmentIds.length)
                        return;
                    try {
                        await sdk.Editing.setSelection({
                            selection: {
                                ids: g.segmentIds,
                                objectType: 'segment'
                            }
                        });
                    } catch (err) {
                        Log.e('setSelection failed', err);
                    }
                }
            };
            /* ===== THEME (day / dark) ===== */
            // Colours are CSS variables on .svra elements; switching theme only changes their data-svra-theme attribute.
            const Theme = {
                media: window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null,
                watching: false,
                isDark() {
                    const mode = Settings.get('theme');
                    if (mode === 'dark')
                        return true;
                    if (mode === 'day')
                        return false;
                    if (mode === 'time') {
                        const now = new Date().getHours(),
                        a = Settings.get('darkFrom'),
                        b = Settings.get('darkTo');
                        return a < b ? now >= a && now < b : a > b && (now >= a || now < b); // the second form runs past midnight
                    }
                    // auto: WME's own theme (or a dark-mode script) wins; otherwise follow the device
                    const wz = document.documentElement.getAttribute('wz-theme') || (document.body && document.body.getAttribute('wz-theme'));
                    if (wz === 'dark' || wz === 'light')
                        return wz === 'dark';
                    return !!(this.media && this.media.matches);
                },
                name() {
                    return this.isDark() ? 'dark' : 'day';
                },
                apply() {
                    const name = Theme.name();
                    document.querySelectorAll('.svra').forEach((el) => {
                        el.dataset.svraTheme = name;
                    });
                    if (UI.pane)
                        UI.pane.dataset.svraTheme = name;
                },
                watch() {
                    if (this.watching)
                        return;
                    this.watching = true;
                    if (this.media && this.media.addEventListener)
                        this.media.addEventListener('change', () => this.apply());
                    const observer = new MutationObserver(() => this.apply());
                    [document.documentElement, document.body].forEach((el) => observer.observe(el, {
                            attributes: true,
                            attributeFilter: ['wz-theme']
                        }));
                    setInterval(() => this.apply(), 60000); // for the "by time of day" choice
                    document.addEventListener('visibilitychange', () => {
                        if (!document.hidden)
                            this.apply();
                    });
                }
            };
            /* ===== UI ===== */
            const UI = {
                pane: null,
                status: null,
                busy: false,
                guide: null,
                zoom: undefined,
                importing: false,

                async init() {
                    const style = document.createElement('style');
                    style.textContent = `
        .svra{
          color-scheme:light;
          --svra-card:#ffffff; --svra-accent:#0b5cbd;
          --svra-bg:#ffffff; --svra-fg:#1f2328; --svra-fg-dim:#555b63; --svra-fg-muted:#757b83;
          --svra-border:#d5d7db; --svra-border-soft:#e0e2e6; --svra-border-row:#eaecef;
          --svra-btn-bg:#ffffff; --svra-btn-bg-hover:#eef4fc; --svra-btn-fg:#1f2328;
          --svra-btn-primary-bg:#0b5cbd; --svra-btn-primary-bg-hover:#094d9e; --svra-btn-primary-fg:#ffffff;
          --svra-btn-on-bg:#e6f7ec; --svra-btn-on-border:#00a844; --svra-btn-on-fg:#00793a;
          --svra-btn-import-bg:#fff3e0; --svra-btn-import-border:#f9a825; --svra-btn-import-fg:#7a3e00;
          --svra-btn-danger-fg:#c62828; --svra-btn-danger-border:#e57373;
          --svra-row-selected-bg:#e6f7ec;
          --svra-msg-bg:#eeeef8; --svra-msg-ok-bg:#e6f7ec; --svra-msg-err-bg:#fdeaea; --svra-msg-warn-bg:#fff6e0;
          --svra-sub:#a15c00; --svra-chip-bg:#eeeeee;
          --svra-tag-ok:#00c853; --svra-tag-warn:#ff9800; --svra-tag-err:#e53935;
          --svra-seam-clean:#00897b; --svra-seam-old:#c62828; --svra-seam-user:#6a1b9a;
          --svra-zoom-ok-bg:#e6f7ec; --svra-zoom-ok-fg:#00793a;
          --svra-zoom-bad-bg:#fff6e0; --svra-zoom-bad-fg:#a15c00;
          --svra-guide-bg:#fff3e0; --svra-guide-fg:#8a4b00;
          --svra-jdot:#1a73e8;
          font-family:Rubik,"Open Sans",system-ui,sans-serif;font-size:12px;line-height:1.35;background:var(--svra-bg);color:var(--svra-fg);
        }
        .svra:not(.svra-modal){padding:6px;border-radius:8px}
        .svra .head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;background:var(--svra-accent);color:#fff;border-radius:8px;padding:9px 10px 12px;font-size:13px;font-weight:bold}
        .svra .head .ver{font-size:10px;font-weight:normal;opacity:.85;white-space:nowrap}
        .svra .card{background:var(--svra-card);border:1px solid var(--svra-border);border-radius:8px;padding:8px;margin:8px 0}
        .svra .theme-setting{margin-bottom:6px;padding-bottom:6px;border-bottom:1px dashed var(--svra-border-soft)}
        .svra select,.svra input[type=number]{background:var(--svra-btn-bg);color:var(--svra-fg);border:1px solid var(--svra-border);border-radius:5px;padding:2px 4px}
        .svra select{max-width:100%}
        .svra input[type=checkbox]{accent-color:var(--svra-accent)}
        .svra h4{margin:6px 0 4px;font-size:13px;color:var(--svra-fg)}
        .svra button{margin:2px 2px 2px 0;padding:3px 7px;border:1px solid var(--svra-border);border-radius:5px;background:var(--svra-btn-bg);color:var(--svra-btn-fg);cursor:pointer;font-size:11px}
        .svra button:hover{background:var(--svra-btn-bg-hover)}
        .svra table{width:100%;border-collapse:collapse;margin-bottom:6px}
        .svra th,.svra td{padding:2px 1px;border-bottom:1px solid var(--svra-border-row);text-align:left;font-size:11px;color:var(--svra-fg)}
        .svra tr.sel td{background:var(--svra-row-selected-bg)}
        .svra .tag{display:inline-block;padding:0 5px;border-radius:8px;font-size:10px;color:#fff}
        .svra .t-ok{background:var(--svra-tag-ok)}.svra .t-warn{background:var(--svra-tag-warn)}.svra .t-err{background:var(--svra-tag-err)}.svra .t-cand{background:#7e57c2}
        .svra .msg{padding:4px 6px;border-radius:4px;margin:4px 0;background:var(--svra-msg-bg);color:var(--svra-fg)}
        .svra .msg.ok{background:var(--svra-msg-ok-bg)}.svra .msg.err{background:var(--svra-msg-err-bg)}.svra .msg.warn{background:var(--svra-msg-warn-bg)}
        .svra fieldset{border:1px solid var(--svra-border-soft);border-radius:4px;margin:6px 0;padding:4px 6px}
        .svra label{display:block;margin:2px 0;color:var(--svra-fg)}
        .svra input[type=number]{width:70px}
        .svra .zoom{font-size:11px;padding:3px 6px;border-radius:4px;margin-bottom:4px}
        .svra .zoom.ok{background:var(--svra-zoom-ok-bg);color:var(--svra-zoom-ok-fg)}
        .svra .zoom.bad{background:var(--svra-zoom-bad-bg);color:var(--svra-zoom-bad-fg)}
        .svra .zoom.guide{background:var(--svra-guide-bg);color:var(--svra-guide-fg);border-left:3px solid var(--svra-tag-warn)}
        .svra .top{display:flex;flex-wrap:nowrap;gap:3px;margin-bottom:4px}
        .svra .top button.wide{flex:2 1 0}
        .svra .top button{flex:1 1 0;min-width:0;margin:0;padding:6px 2px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .svra button.primary{background:var(--svra-btn-primary-bg);border-color:var(--svra-btn-primary-bg);color:var(--svra-btn-primary-fg)}
        .svra button.primary:hover{background:var(--svra-btn-primary-bg-hover)}
        .svra button.on{background:var(--svra-btn-on-bg);border-color:var(--svra-btn-on-border);color:var(--svra-btn-on-fg)}
        .svra button.busy-import{background:var(--svra-btn-import-bg);border-color:var(--svra-btn-import-border);color:var(--svra-btn-import-fg);cursor:progress}
        .svra button.busy-import:hover{background:var(--svra-btn-import-bg)}
        .svra button.danger{color:var(--svra-btn-danger-fg);border-color:var(--svra-btn-danger-border)}
        .svra button:disabled{opacity:.45;cursor:default}
        .svra .sec{overflow-x:auto}
        .svra .sech{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:3px;border-bottom:2px solid var(--svra-border-soft)}
        .svra .sech .n{background:var(--svra-chip-bg);border-radius:8px;padding:0 6px;font-size:11px;color:var(--svra-fg)}
        .svra .bar{margin-left:auto;display:flex;align-items:center;gap:3px;font-size:11px;color:var(--svra-fg-dim)}
        .svra td.act{text-align:right;min-width:48px}
        .svra td.act button{padding:1px 3px;margin:0 0 1px 1px}
        .svra .card.sec{padding:8px 2px}
        .svra .sub{font-size:10px;color:var(--svra-sub)}
        .svra .top button,.svra .top button.wide{flex:1 1 auto;padding-left:4px;padding-right:4px}
        .svra .empty{color:var(--svra-fg-muted);padding:6px 2px}
        .svra details.more{padding:6px 8px}
        .svra details.more summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.more[open] summary{margin-bottom:4px}
        .svra .seam{font-size:10px;padding:0 4px;border-radius:6px;color:#fff;margin-left:2px}
        .svra .seam.clean{background:var(--svra-seam-clean)}
        .svra .seam.old{background:var(--svra-seam-old)}
        .svra .seam.user{background:var(--svra-seam-user)}
        .svra .jdot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--svra-jdot);margin:0 1px;vertical-align:middle}
        .svra .checkpoint{position:relative;margin:4px 0 6px;padding:5px 24px 5px 7px;border:1px solid #f9a825;border-radius:4px;background:rgba(249,168,37,.14);font-size:12px}
        .svra .checkpoint .x{position:absolute;top:2px;right:2px;padding:0 5px;min-width:0;line-height:16px}
        .svra .checkpoint div{margin-top:3px}
        .svra details.notes{margin:4px 0 6px;border:1px solid var(--svra-border-soft);border-radius:4px;padding:3px 6px}
        .svra details.notes summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.notes[open] summary{margin-bottom:4px}
        .svra .notice{margin:4px 0 6px;padding:5px 8px;border-left:3px solid var(--svra-tag-warn);border-radius:3px;background:var(--svra-msg-warn-bg);color:var(--svra-fg);font-size:11px}
        .svra-overlay{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.5)}
        .svra.svra-modal{box-sizing:border-box;width:min(480px,100%);max-height:90vh;overflow:auto;padding:18px 20px 16px;border:1px solid var(--svra-border);border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.4);font-size:13px;line-height:1.45}
        .svra-modal h3{margin:0 0 6px;font-size:16px;font-weight:700;color:var(--svra-fg)}
        .svra-modal .lead{margin:0 0 10px;color:var(--svra-fg-dim)}
        .svra-modal h5{margin:12px 0 4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--svra-fg-muted)}
        .svra-modal ul{margin:0;padding-left:18px}
        .svra-modal li{margin:3px 0;color:var(--svra-fg)}
        .svra-modal .warnbox{margin:8px 0;padding:8px 10px;border-left:3px solid var(--svra-tag-err);border-radius:4px;background:var(--svra-msg-err-bg);color:var(--svra-fg)}
        .svra-modal .ack{display:flex;gap:8px;align-items:flex-start;margin:14px 0 4px;padding:8px 10px;border:1px solid var(--svra-border-soft);border-radius:6px;background:var(--svra-msg-bg);cursor:pointer}
        .svra-modal .ack input{margin-top:2px}
        .svra-modal .actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
        .svra-modal .actions button{margin:0;padding:7px 14px;font-size:13px;border-radius:6px}
        .svra[data-svra-theme="dark"]{
            color-scheme:dark;
            --svra-card:#292a2e; --svra-accent:#1565c0;
            --svra-bg:#202124; --svra-fg:#e8eaed; --svra-fg-dim:#c3c7cd; --svra-fg-muted:#a3a8b0;
            --svra-border:#46494f; --svra-border-soft:#44474d; --svra-border-row:#383a40;
            --svra-btn-bg:#34363b; --svra-btn-bg-hover:#3f4248; --svra-btn-fg:#e8eaed;
            --svra-btn-primary-bg:#1565c0; --svra-btn-primary-bg-hover:#1976d2; --svra-btn-primary-fg:#ffffff;
            --svra-btn-on-bg:#1e3a2a; --svra-btn-on-border:#34d399; --svra-btn-on-fg:#a7f3d0;
            --svra-btn-import-bg:#3a2e1a; --svra-btn-import-border:#f59e0b; --svra-btn-import-fg:#fcd34d;
            --svra-btn-danger-fg:#f87171; --svra-btn-danger-border:#b91c1c;
            --svra-row-selected-bg:#1e3a2a;
            --svra-msg-bg:#252a30; --svra-msg-ok-bg:#1a2f22; --svra-msg-err-bg:#3a1e1e; --svra-msg-warn-bg:#3a2e1a;
            --svra-sub:#fbbf24; --svra-chip-bg:#33383e;
            --svra-tag-ok:#22c55e; --svra-tag-warn:#f59e0b; --svra-tag-err:#ef4444;
            --svra-seam-clean:#14b8a6; --svra-seam-old:#ef4444; --svra-seam-user:#a855f7;
            --svra-zoom-ok-bg:#1a2f22; --svra-zoom-ok-fg:#86efac;
            --svra-zoom-bad-bg:#3a2e1a; --svra-zoom-bad-fg:#fcd34d;
            --svra-guide-bg:#3a2e1a; --svra-guide-fg:#fcd34d;
            --svra-jdot:#60a5fa;
        }
      `;
                    document.head.appendChild(style);
                    const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
                    tabLabel.textContent = 'SV Roads';
                    tabLabel.title = SCRIPT_NAME;
                    this.pane = tabPane;
                    tabPane.classList.add('svra');
                    Theme.watch();
                    Theme.apply();
                    tabPane.addEventListener('click', (e) => this.onClick(e));
                    tabPane.addEventListener('change', (e) => this.onChange(e));
                    this._wireUndoForwarding();
                    this.refresh();
                },

                _wireUndoForwarding() {
                    if (this._undoWired)
                        return;
                    this._undoWired = true;
                    this.pane.addEventListener('keydown', (e) => {
                        const isUndo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z') && !e.shiftKey;
                        const isRedo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'y' || e.key === 'Y' || (((e.key === 'z' || e.key === 'Z') && e.shiftKey)));
                        if (!isUndo && !isRedo)
                            return;
                        const t = e.target;
                        const tag = t && t.tagName;
                        if ((tag === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio' && t.type !== 'button') || tag === 'TEXTAREA')
                            return;
                        e.preventDefault();
                        e.stopPropagation();
                        const fire = () => {
                            const map = document.querySelector('#WazeMap, .olMap');
                            (map || document.body).dispatchEvent(new KeyboardEvent('keydown', {
                                    key: e.key,
                                    code: e.code,
                                    keyCode: e.keyCode,
                                    which: e.which,
                                    ctrlKey: e.ctrlKey,
                                    metaKey: e.metaKey,
                                    shiftKey: e.shiftKey,
                                    bubbles: true,
                                    cancelable: true
                                }));
                        };
                        (async() => {
                            try {
                                if (isUndo) {
                                    const local = LocalUndo.undo();
                                    if (local) {
                                        UI.changed();
                                        UI.notify(`Undid ${local.label}.`, 'info');
                                        return;
                                    }
                                    const cnt = await editCount();
                                    const ticked = Candidates.selected().length;
                                    if (cnt === 0 && ticked > 0) {
                                        Candidates.selectAll(false);
                                        UI.changed();
                                        UI.notify(`Cleared ${ticked} ticked candidate(s).`, 'info');
                                        return;
                                    }
                                }
                                const fn = isUndo ? sdk.Editing.undo : sdk.Editing.redo;
                                if (typeof fn !== 'function') {
                                    fire();
                                    return;
                                }
                                let r = fn.call(sdk.Editing);
                                if (isPromise(r))
                                    r = await r;
                            } catch (err) {
                                Log.w(`${isUndo ? 'undo' : 'redo'} through the SDK failed, trying a key event`, err);
                                fire();
                            }
                        })();
                    }, true);
                },

                notify(msg, level = 'info') {
                    Log.i(msg);
                    this.status = {
                        msg,
                        level
                    };
                    const el = this.pane && this.pane.querySelector('#svra-msg');
                    if (el) {
                        el.className = `msg ${level}`;
                        el.textContent = msg;
                    }
                },
                toast(msg, level = 'info', ms = 6000) {
                    try {
                        const el = document.createElement('div');
                        el.className = 'svra-toast';
                        const colors = {
                            ok: '#00793a',
                            warn: '#a15c00',
                            err: '#c62828'
                        };
                        const bg = colors[level] || '#1a73e8';
                        el.style.cssText = `position:fixed;right:16px;bottom:48px;z-index:100001;max-width:340px;padding:8px 12px;border-radius:6px;font:12px/1.4 sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);color:#fff;background:${bg}`;
                        el.textContent = msg;
                        document.body.appendChild(el);
                        setTimeout(() => el.remove(), ms);
                    } catch (e) {}
                },
                setConverting(on) {
                    this.converting = on;
                    const old = this.pane && this.pane.querySelector('#svra-stop');
                    if (old)
                        old.remove();
                    const msg = this.pane && this.pane.querySelector('#svra-msg');
                    if (on && msg) {
                        const btn = document.createElement('button');
                        btn.id = 'svra-stop';
                        btn.type = 'button';
                        btn.textContent = 'Stop converting';
                        btn.style.cssText = 'margin:4px 0;padding:4px 10px;background:#c62828;color:#fff;border:0;border-radius:4px;cursor:pointer;font-weight:600';
                        btn.addEventListener('click', () => {
                            Generated._stop = true;
                            btn.disabled = true;
                            btn.textContent = 'Stopping...';
                        });
                        msg.insertAdjacentElement('afterend', btn);
                    }
                },
                setBusy(b, text) {
                    const wasBusy = this.busy;
                    this.busy = b;
                    if (b && text)
                        this.status = {
                            msg: text,
                            level: 'info'
                        };
                    if (this.pane) {
                        if (b !== wasBusy)
                            this.refresh(); // only re-render when the busy state actually changes
                        const el = this.pane.querySelector('#svra-msg');
                        if (el && text) {
                            el.className = 'msg info';
                            el.textContent = text;
                        }
                        if (this.converting && !this.pane.querySelector('#svra-stop'))
                            this.setConverting(true);
                    }
                },
                changed() {
                    this.refresh();
                    try {
                        CandidateLayer.refresh();
                    } catch (e) {
                        Log.e('cand layer', e);
                    }
                },

                async updateZoom() {
                    this.zoom = await MapUtil.zoom();
                    const el = this.pane && this.pane.querySelector('#svra-zoom');
                    if (el)
                        this.paintZoom(el);
                },
                paintZoom(el) {
                    const need = Settings.get('minScanZoom');
                    const z = this.zoom === undefined ? null : this.zoom;
                    const ok = z === null || z >= need;
                    el.className = `zoom ${ok ? 'ok' : 'bad'}`;
                    el.textContent = z === null ? `Scan works best at zoom ${need}+` : (ok ? `Zoom ${z}: ready to scan` : `Zoom ${z}: zoom in to ${need}+ to scan (lower zooms miss small streets)`);
                },

                updateGuide() {
                    clearTimeout(this._gt);
                    this._gt = setTimeout(() => this._doGuide().catch((e) => Log.d('guide failed', e)), 150);
                },
                async _doGuide() {
                    if (State.scanning || !sdk)
                        return;
                    if (!Settings.get('showGuide')) {
                        clearScanFrame();
                        this.guide = null;
                        const el0 = this.pane && this.pane.querySelector('#svra-guide');
                        if (el0)
                            this.paintGuide(el0);
                        return;
                    }
                    const ext = await MapUtil.extent();
                    const plan = planScan(ext);
                    showScanFrame(plan.extent, null, 'scanGuide');
                    const [w, s, e, n] = plan.extent;
                    const midLat = (s + n) / 2,
                    midLon = (w + e) / 2;
                    const wm = Geo.haversine([w, midLat], [e, midLat]),
                    hm = Geo.haversine([midLon, s], [midLon, n]);
                    this.guide = {
                        text: `Scan area (orange frame): ${fmtLen(wm)} x ${fmtLen(hm)}, z${plan.zoom}, ${plan.tiles} tile(s).` +
                        (plan.shrunk ? ' Only the centre of the view is covered: move/zoom the map, or raise the tile budget / lower the zoom to cover more.' : ' Covers the whole view.')
                    };
                    const el = this.pane && this.pane.querySelector('#svra-guide');
                    if (el)
                        this.paintGuide(el);
                },
                paintGuide(el) {
                    if (!this.guide) {
                        el.style.display = 'none';
                        el.textContent = '';
                        return;
                    }
                    el.style.display = '';
                    el.className = 'zoom guide';
                    el.textContent = this.guide.text;
                },

                trashCandidate(snap) {
                    if (!snap || !snap.coords)
                        return;
                    State.trash = State.trash.filter((t) => t.id !== snap.id);
                    State.trash.push(snap);
                    if (State.trash.length > 200)
                        State.trash.shift();
                },

                async removeSelected() {
                    const gens = Generated.visible().filter((g) => g.selected);
                    const nC = Candidates.selected().length;
                    if (!gens.length && !nC) {
                        this.notify('Tick something to remove first.', 'warn');
                        return;
                    }
                    if (gens.length) {
                        const pending = gens.filter((g) => g.segmentIds.length && g.status !== 'Saved').length;
                        const text = `Remove ${gens.length} generated segment(s)?`
                             + (pending ? `\n\n${pending} unsaved segment(s) will be undone with WME's Undo (newest first). Their candidates can be restored afterwards.` : '')
                             + '\n\nSegments already saved are never touched, only removed from this list.';
                        if (!W.confirm(text))
                            return;
                    }
                    const c = Candidates.removeSelected();
                    const g = gens.length ? await Generated.remove(gens) : {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    const parts = [];
                    if (c)
                        parts.push(`${c} candidate(s)`);
                    if (g.undone)
                        parts.push(`${g.undone} segment(s) undone`);
                    if (g.listed)
                        parts.push(`${g.listed} removed from the list only`);
                    this.notify(`Removed: ${parts.join(', ') || 'nothing'}.${g.refused ? ` Stopped: ${g.refused}` : ''}${State.trash.length ? ' You can restore removed candidates below.' : ''}`, g.refused ? 'warn' : 'ok');
                    this.changed();
                },

                removeOneCand(id) {
                    const c = State.candidates.get(id);
                    if (!c || c.status !== 'Candidate')
                        return;
                    this.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(id);
                    this.notify(`Removed candidate ${id}. You can restore it below.`, 'ok');
                    this.changed();
                },

                async removeOneGen(id) {
                    const g = State.generated.get(id);
                    if (!g) {
                        Log.w(`removeOneGen: no generated row with id ${id}`);
                        return;
                    }
                    Log.i(`removeOneGen: attempting to remove ${id} (${g.segmentIds.join(',')}, status=${g.status})`);
                    const r = await Generated.removeOne(g);
                    Log.i(`removeOneGen: result for ${id}:`, r);
                    if (r.ok)
                        this.notify(r.listed ? `${id} removed from the list (saved roads are never touched).` : `Removed draft ${id}; its candidate can be restored below.`, 'ok');
                    else
                        this.notify(`Could not remove ${id}: ${r.msg}`, 'warn');
                    this.changed();
                },

                restoreTrash() {
                    let n = 0;
                    State.trash.forEach((t) => {
                        if (Generated.restoreCandidate(t))
                            n++;
                    });
                    State.trash = [];
                    this.notify(n ? `${n} candidate(s) restored.` : 'Nothing to restore.', n ? 'ok' : 'info');
                    this.changed();
                },

                confirmConvert({
                    count,
                    ticked,
                    per,
                    total,
                    roadLabel,
                    limit,
                    risk,
                    acked,
                    autoBatch
                }) {
                    return new Promise((resolve) => {
                        const prevFocus = document.activeElement;
                        const riskNote = risk
                             ? `<div class="warnbox"><b>You have a lot of unsaved edits.</b> Large unsaved batches can fail to save in WME. Save roughly every 30 drafts to avoid losing work, and consider lowering the save-reminder threshold in Settings.</div>`
                             : '';
                        const remainingAfter = Math.max(0, ticked - count);
                        const lead = autoBatch
                             ? `<p class="lead">This click will propose up to <b>${count}</b> draft segments, in <b>${total}</b> sub-batch(es) of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked after this click.` : ''} The map returns to your view when finished.</p>`
                             : `<p class="lead">This click will propose up to <b>${count}</b> draft segments in a single sub-batch of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked — review the drafts, then click <b>Convert</b> again.` : ''} The map returns to your view when finished.</p>`;
                        const body = `
            ${lead}${riskNote}
            <h5>What the script does</h5>
            <ul>
              <li>Creates a draft <b>${roadLabel}</b> segment for each ticked candidate, shaped from the Street View coverage gap.</li>
              <li>Drafts are <b>not</b> connected to existing roads. No existing segment, junction or turn setting is changed.</li>
              <li><b>Nothing is saved.</b> Drafts stay pending until you press WME's <b>Save</b>.</li>
            </ul>
            <h5>Your responsibility before saving</h5>
            <ul>
              <li>Align each draft to the <b>actual road centerline</b>, using GPS traces first and satellite imagery second.</li>
              <li>Connect intersections and correct geometry by hand.</li>
              <li>Undo at any time with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</li>
              <li>Follow your local community's editing standards.</li>
            </ul>`;
                        const ackBlock = `<label class="ack"><input type="checkbox" id="svra-dlg-ack"><span>I understand this is manual assistance. I will align every draft to GPS traces (or satellite imagery if none) and review it before pressing WME Save.</span></label>`;
                        const overlay = document.createElement('div');
                        overlay.className = 'svra-overlay';
                        overlay.innerHTML = `
          <div class="svra svra-modal" role="dialog" aria-modal="true" aria-labelledby="svra-dlg-title">
            <h3 id="svra-dlg-title">Convert ${count} candidates to draft segments?</h3>
            ${body}
            ${acked ? '' : ackBlock}
            <div class="actions">
              <button type="button" id="svra-dlg-cancel">Cancel</button>
              <button type="button" class="primary" id="svra-dlg-ok" ${acked ? '' : 'disabled'}>Convert ${count} candidates</button>
            </div>
          </div>`;
                        document.body.appendChild(overlay);
                        Theme.apply();
                        const ack = overlay.querySelector('#svra-dlg-ack');
                        const ok = overlay.querySelector('#svra-dlg-ok');
                        const cancel = overlay.querySelector('#svra-dlg-cancel');

                        const close = (result) => {
                            document.removeEventListener('keydown', onKey, true);
                            overlay.remove();
                            try {
                                if (prevFocus && prevFocus.focus)
                                    prevFocus.focus();
                            } catch (e) { /* ignore */
                            }
                            resolve(result);
                        };
                        const onKey = (e) => {
                            if (!overlay.isConnected)
                                return;
                            if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                close(false);
                                return;
                            }
                            if (e.key === 'Tab') {
                                const f = [ack, cancel, ok].filter((x) => x && !x.disabled);
                                const i = f.indexOf(document.activeElement);
                                const next = e.shiftKey ? f[(i <= 0 ? f.length : i) - 1] : f[(i + 1) % f.length];
                                e.preventDefault();
                                next.focus();
                            }
                            e.stopPropagation();
                        };
                        document.addEventListener('keydown', onKey, true);
                        if (ack)
                            ack.addEventListener('change', () => {
                                ok.disabled = !ack.checked;
                            });
                        ok.addEventListener('click', () => {
                            if (ack && !ack.checked)
                                return;
                            if (!acked) {
                                Settings.set('responsibilityAcknowledged', true);
                                Settings.set('responsibilityAcknowledgedAt', Date.now());
                            }
                            close(true);
                        });
                        cancel.addEventListener('click', () => close(false));
                        overlay.addEventListener('mousedown', (e) => {
                            if (e.target === overlay)
                                close(false);
                        });
                        if (ack)
                            ack.focus();
                        else
                            ok.focus();
                    });
                },
                _esc(s) {
                    return String(s).replace(/[&<>"']/g, (c) => ({
                            '&': '&amp;',
                            '<': '&lt;',
                            '>': '&gt;',
                            '"': '&quot;',
                            "'": '&#39;'
                        }
                            [c]));
                },

                _closeNotes() {
                    this._notesOpen = false;
                    const d = this.pane && this.pane.querySelector('details.notes');
                    if (d)
                        d.open = false;
                },
                checkpoint(msgs) {
                    const list = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean);
                    if (!list.length)
                        return;
                    this._checkpoint = list;
                    list.forEach((m) => Log.i(`Reminder: ${m}`));
                    this.refresh();
                },
                _checkpointHtml() {
                    if (!this._checkpoint || !this._checkpoint.length)
                        return '';
                    return `<div class="checkpoint"><button data-action="checkpoint-close" class="x" title="Dismiss">&#10005;</button><b>Friendly reminder</b>${this._checkpoint.map((m) => `<div>${this._esc(m)}</div>`).join('')}</div>`;
                },
                _seamBadge(seam, endLabel) {
                    if (!seam)
                        return '';
                    if (seam.state === 'break-old-locked') {
                        return `<span class="seam old" title="${endLabel}: existing segment #${seam.segId} is ${seam.segDir} and cannot be reversed. Flow break here.">⚠ old #${seam.segId}</span>`;
                    }
                    if (seam.state === 'break-user')
                        return `<span class="seam user" title="${endLabel}: flow break due to a hand-locked neighbour.">⚠ user</span>`;
                    return `<span class="seam clean" title="${endLabel}: clean B|A seam.">✓</span>`;
                },

                _scrollParent() {
                    for (let el = this.pane; el; el = el.parentElement) {
                        if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
                            return el;
                    }
                    return this.pane;
                },

                refresh() {
                    if (!this.pane)
                        return;
                    const prevDet = this.pane.querySelector('details.more');
                    if (prevDet)
                        this._settingsOpen = prevDet.open;
                    const prevNotes = this.pane.querySelector('details.notes');
                    if (prevNotes)
                        this._notesOpen = prevNotes.open;
                    const scroller = this._scrollParent();
                    const prevTop = scroller ? scroller.scrollTop : 0;
                    const s = Settings.data;
                    const cands = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                    const gens = Generated.visible();
                    const selC = cands.filter((c) => c.selected).length;
                    const selG = gens.filter((g) => g.selected).length;
                    const allC = cands.length > 0 && selC === cands.length;
                    const allG = gens.length > 0 && selG === gens.length;
                    const warnings = gens.filter((g) => g.errors.length || g.status === 'Needs Manual Review').length;
                    const off = this.busy ? 'disabled' : '';
                    const gated = Generated.gated();
                    const nUnverified = gated ? Generated.unverifiedCount() : 0;

                    const candRows = cands.map((c) => {
                        const seamBadges = `${c.jStart ? '<span class="jdot" title="A end is a junction"></span>' : ''}${this._seamBadge(c.seamStart, 'A end')}${c.jEnd ? '<span class="jdot" title="B end is a junction"></span>' : ''}`;
                        return `
        <tr class="${c.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-cand="${c.id}" ${c.selected ? 'checked' : ''}></td>
          <td>${c.id}</td>
          <td>${fmtLen(c.length)}</td>
          <td>${seamBadges}</td>
          <td>${c.review ? `<span class="tag t-warn" title="${this._esc(c.review)}">Review</span>` : ''}</td>
          <td class="act">
            <button data-action="flip-cand" data-id="${c.id}" title="Swap A and B (reverse node locations). Propagates along the junction chain.">&#8646;</button>
            <button data-action="oneway-cand" data-id="${c.id}" class="${c.oneWay ? 'on' : ''}" title="Switch between two-way (2W) and one-way A to B (1W)">${c.oneWay ? '1W' : '2W'}</button>
            <button data-action="zoom-cand" data-id="${c.id}" title="Zoom to">&#8982;</button>
            <button data-action="remove-cand" data-id="${c.id}" class="danger" title="Remove only this candidate (ignores the ticks)">&#10005;</button>
          </td>
        </tr>`;
                    }).join('');

                    const genRows = gens.map((g) => {
                        const cls = g.status === 'OK' || g.status === 'Saved' ? 't-ok' : g.status === 'Warning' || g.status === 'Needs Manual Review' ? 't-warn' : 't-err';
                        const note = this._esc([g.review, ...g.errors, ...(g.notes || [])].filter(Boolean).join('; '));
                        return `
        <tr class="${g.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-gen="${g.id}" ${g.selected ? 'checked' : ''}></td>
          <td>${g.id}${note ? `<div class="sub">${note}</div>` : ''}</td>
          <td>${g.segmentIds && g.segmentIds.length ? `${g.segmentIds[0]}${g.segmentIds.length > 1 ? ` <span class="sub">+${g.segmentIds.length - 1}</span>` : ''}` : '&mdash;'}</td>
          <td><span class="tag ${cls}">${g.status}</span></td>
          <td class="act"><button data-action="zoom-gen" data-id="${g.id}" title="Zoom to">&#8982;</button><button data-action="remove-gen" data-id="${g.id}" class="danger" title="Remove/undo only this draft (ignores the ticks and the undo order)">&#10005;</button></td>
        </tr>`;
                    }).join('');

                    const table = (head, rows, empty) => (rows
                         ? `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">${empty}</div>`);
                    const nSel = selC + selG;

                    const hourSelect = (key) => `<select data-setting="${key}" aria-label="${key === 'darkFrom' ? 'Dark from' : 'Dark to'}">${Array.from({
                            length: 24
                        }, (_, h) => `<option value="${h}" ${s[key] === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select>`;
                    const themeSetting = `<div class="theme-setting">
  <label>Theme: <select data-setting="theme">${[['auto', 'Auto (follow WME / device)'], ['time', 'Auto by time of day'], ['day', '&#9728; Day'], ['dark', '&#9790; Dark']]
                        .map(([v, t]) => `<option value="${v}" ${s.theme === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
  ${s.theme === 'time' ? `<div class="theme-hours">Dark from ${hourSelect('darkFrom')} to ${hourSelect('darkTo')}</div>` : ''}
</div>`;

                    this.pane.innerHTML = `
<div class="head"><span>Street View Road Assistant</span><span class="ver">v${VERSION}</span></div>
<div class="card">
<div class="top">
  <button class="primary" data-action="scan" ${off}>Scan</button>
  <button class="primary wide" data-action="convert"
          ${off || (selC && !gated ? '' : 'disabled')}
          title="${gated ? `Gated workflow: ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, or use Force reset conversion state in Settings.` : 'Convert the ticked candidates into editable draft segments.'}">Convert${selC ? ` (${selC})` : ''}${gated ? ' — save first' : ''}</button>
  <button class="danger" data-action="remove-sel" ${off || (nSel ? '' : 'disabled')} title="Remove everything ticked below">Remove${nSel ? ` (${nSel})` : ''}</button>
</div>
${gated ? `<div class="notice"><b>Convert is paused (gated workflow).</b> ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, then convert again. If the state is stuck, use <i>Force reset conversion state</i> in Settings.</div>` : ''}
        <div class="sub" style="margin-bottom:4px">Draft proposal tool for manual editing. It never saves and never modifies existing map data. The tool proposes; the editor decides.</div>
        ${this._checkpointHtml()}
        <details class="notes"><summary>Manual review only</summary>
        <div class="notice"><b>Manual review only.</b> The script proposes draft segments. You decide what to keep, correct and save. It is not an automated editor.</div>
        <div class="notice"><b>Align every draft before saving.</b><br>
          <b>1. GPS traces first.</b> Where WME shows <i>GPS points</i>, align each draft to them. They are the strongest position reference available.<br>
          <b>2. Satellite imagery second.</b> Use it when no GPS traces exist, or as a cross-check. Imagery can be offset by a few meters, so avoid relying on it alone when GPS is available.<br>
          Draft geometry is traced from a Street View coverage gap and is a starting shape, not a final result.
        </div>
        <div class="notice"><b>What the script never does.</b> It never saves, never edits existing segments, junctions or turn restrictions, and never connects a draft to a road. Drafts stay pending until you press WME's <b>Save</b>. Remove a draft with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</div>
        </details>
        <div class="top">
<button class="${this.importing ? 'busy-import' : ''}" data-action="import-sug"
        ${off}
        title="Import WME suggestions as candidates. Suggestions can be wrong or incomplete; verify each against Street View and imagery. The suggestion layer is enabled only during import.">
  ${this.importing ? 'Importing… ●' : 'Import SUG'}
</button>
          <button class="${Coverage.visible ? 'on' : ''}" data-action="cov-toggle" title="Street View coverage layer: green = ON, grey = OFF">Street View</button>
          <button class="${s.showGuide ? 'on' : ''}" data-action="guide-toggle" title="Orange scan-area frame: green = ON, grey = OFF">Guide</button>
        </div>
        </div>
        <div id="svra-zoom" class="zoom"></div>
        <div id="svra-guide" class="zoom guide" style="display:none"></div>
        <div id="svra-msg" class="msg ${(this.status || {}).level || ''}">${(this.status || {}).msg || `Zoom in to ${s.minScanZoom}+ &rarr; Scan &rarr; tick candidates &rarr; Convert &rarr; review and align &rarr; WME Save.`}</div>
        ${State.trash.length ? `<div><button data-action="restore-trash" ${off}>Restore ${State.trash.length} removed candidate(s)</button></div>` : ''}

        <div class="sec card">
          <div class="sech"><b>Candidates</b><span class="n">${cands.length}</span>
            <span class="bar">
              <button data-action="flip-sel" ${off} title="Swap A and B on the ticked candidates (propagates along junction chains)">&#8646; ticked</button>
              <button data-action="oneway-sel" ${off} title="Switch the ticked candidates between two-way and one-way">1W/2W ticked</button>
            </span>
          </div>
          ${table(`<th><input type="checkbox" data-selectall="cand" title="Select all candidates" ${allC ? 'checked' : ''}></th><th>ID</th><th>Length</th><th>Seam</th><th>Note</th><th></th>`, candRows, 'No candidates. Press Scan.')}
          <div class="sub">Flow is A&gt;B (A = first point / from-node, B = last point / to-node). Junction-split pieces are shown with a blue dot; a seam badge warns where an existing segment's orientation forces a flow break.</div>
        </div>

        <div class="sec card">
          <div class="sech"><b>Generated segments</b><span class="n">${gens.length}</span>${warnings ? `<span class="tag t-warn">${warnings} to check</span>` : ''}</div>
          ${table(`<th><input type="checkbox" data-selectall="gen" title="Select all generated segments" ${allG ? 'checked' : ''}></th><th>ID</th><th>Segment</th><th>Status</th><th></th>`, genRows, 'Nothing converted yet.')}
        </div>

        <details class="more card"><summary>Settings (saved on change)</summary>
          ${themeSetting}
          <label>Min map zoom to scan <input type="number" min="10" max="22" data-setting="minScanZoom" value="${s.minScanZoom}"></label>
          <label>Zoom button level <input type="number" min="10" max="22" data-setting="focusZoom" value="${s.focusZoom}"></label>
          <label>Detection radius (m) <input type="number" min="3" max="200" data-setting="detectionRadius" value="${s.detectionRadius}"></label>
          <label>Min candidate length (m) <input type="number" min="10" max="500" data-setting="minCandidateLength" value="${s.minCandidateLength}"></label>
          <label>Max candidates stored <input type="number" min="10" max="5000" data-setting="maxCandidatesStorage" value="${s.maxCandidatesStorage}"></label>
          <label>Drafts per sub-batch (continues silently after you accept the notice) <input type="number" min="1" max="50" data-setting="maxDraftCreationBatch" value="${s.maxDraftCreationBatch}"></label>
          <label>Drafts per convert click (max 50) <input type="number" min="1" max="50" data-setting="maxConvertPerClick" value="${s.maxConvertPerClick}"></label>
          <label>Remind me when unsaved edits reach (script default 30; 0 = never) <input type="number" min="0" max="1000" data-setting="maxPendingEdits" value="${s.maxPendingEdits}"></label>
          <label>Unverified-draft reminder at % of the per-click cap (script default 0; 0 = off) <input type="number" min="0" max="500" data-setting="unverifiedSoftStopPct" value="${s.unverifiedSoftStopPct}"></label>
          <label>Pause between batches (ms) <input type="number" min="0" max="20000" step="100" data-setting="batchPauseMs" value="${s.batchPauseMs}"></label>
          <label>Delay between segments (ms) <input type="number" min="0" max="5000" data-setting="convertDelayMs" value="${s.convertDelayMs}"></label>
          <label>Zoom level when panning to convert (12-18) <input type="number" min="12" max="18" step="1" data-setting="convertZoom" value="${s.convertZoom}"></label>
          <label>Wait for map tiles before Convert (ms) <input type="number" min="500" max="10000" step="100" data-setting="tileSettleMs" value="${s.tileSettleMs}"></label>
          <label>High-lock buffer (m) <input type="number" min="0" max="100" data-setting="highLockBuffer" value="${s.highLockBuffer}"></label>
		  <label>Editing Workflow
  <select data-setting="workflowMode">
    <option value="direct" ${s.workflowMode === 'direct' ? 'selected' : ''}>Direct — Convert / Edit / Save, repeat freely</option>
    <option value="gated" ${s.workflowMode === 'gated' ? 'selected' : ''}>Gated — Convert / Edit / Save, then unlock</option>
  </select>
</label>
          <label>Road type <select data-setting="roadPreset">${PRESETS.map((p) => `<option value="${p.key}" ${p.key === s.roadPreset ? 'selected' : ''}>${p.label}</option>`).join('')}</select></label>
          <label><input type="checkbox" data-setting="splitAtJunctions" ${s.splitAtJunctions ? 'checked' : ''}> Split candidates at junctions (recommended)</label>
          <label><input type="checkbox" data-setting="autoSampleZoom" ${s.autoSampleZoom ? 'checked' : ''}> Auto scan resolution (scan the whole window)</label>
          <label>Tile budget per scan <input type="number" min="4" max="400" step="1" data-setting="maxSampleTiles" value="${s.maxSampleTiles}"></label>
          ${s.autoSampleZoom ? '' : `
            <label>Fixed sample zoom (an orange guide frame shows the scanned area)
              <select data-setting="sampleZoom">
                <option value="17" ${s.sampleZoom === 17 ? 'selected' : ''}>Coarse — z17 (~2.4 m/cell)</option>
                <option value="18" ${s.sampleZoom === 18 ? 'selected' : ''}>Normal — z18 (~1.2 m/cell)</option>
                <option value="19" ${s.sampleZoom === 19 ? 'selected' : ''}>Fine — z19 (~0.6 m/cell)</option>
                <option value="20" ${s.sampleZoom === 20 ? 'selected' : ''}>Very fine — z20 (~0.3 m/cell)</option>
              </select>
            </label>`}

          <label><input type="checkbox" data-setting="autoCoverage" ${s.autoCoverage ? 'checked' : ''}> Auto show/hide coverage with Street View</label>
		            <label><input type="checkbox" data-setting="responsibilityAcknowledged" ${s.responsibilityAcknowledged ? 'checked' : ''}> I have read the responsibility statement (uncheck to be asked again)</label>
          <label class="force-reset-row" style="color:var(--svra-btn-danger-fg); margin-top:8px;">
            <button type="button" data-action="force-reset-convert" style="background:#c62828;color:#fff;border:1px solid #c62828;padding:4px 10px;border-radius:4px;cursor:pointer;font-weight:600;margin-top:4px;width:100%;">
              Force reset conversion state
            </button>
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-top:2px;">Use if Convert gets stuck. Clears busy/gated flags.</span>
          </label>
          <label style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--svra-border-soft);">
            <input type="checkbox" data-setting="debug" ${s.debug ? 'checked' : ''}> Debug logging (console)
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-left:18px;">
              Writes extra <code>[SV Roads]</code> lines to DevTools Console (F12). Takes effect immediately.
            </span>
          </label>
          <button type="button" data-action="copy-log"
                  style="width:100%;margin-top:4px;padding:4px 10px;border-radius:4px;cursor:pointer;">
            Copy last 200 log lines
          </button>
        </details>`;
                    const newDet = this.pane.querySelector('details.more');
                    if (newDet && this._settingsOpen)
                        newDet.open = true;
                    const newNotes = this.pane.querySelector('details.notes');
                    if (newNotes && this._notesOpen)
                        newNotes.open = true;
                    if (scroller)
                        scroller.scrollTop = prevTop;
                    const zoomEl = this.pane.querySelector('#svra-zoom');
                    if (zoomEl)
                        this.paintZoom(zoomEl);
                    const guideEl = this.pane.querySelector('#svra-guide');
                    if (guideEl)
                        this.paintGuide(guideEl);
                },
                onClick(e) {
                    const btn = e.target.closest('button[data-action]');
                    if (!btn) {
                        Log.d('onClick: no data-action button');
                        return;
                    }
                    if (btn.disabled) {
                        Log.d(`onClick: ${btn.dataset.action} button is disabled`);
                        return;
                    }
                    const id = btn.dataset.id;
                    Log.d(`onClick: ${btn.dataset.action}${id ? ' id=' + id : ''}`);
                    if (['scan', 'convert', 'import-sug'].includes(btn.dataset.action) && BusyLink.validatorBusy()) {
                        this.notify('Segment Validator is sweeping or re-checking. Wait for it to finish or stop it, then try again.', 'warn');
                        return;
                    }
                    safe(`ui ${btn.dataset.action}`, () => {
                        switch (btn.dataset.action) {
                        case 'scan':
                            this._closeNotes();
                            LocalUndo.clear();
                            Candidates.scan();
                            break;
                        case 'import-sug': {
                                if (this.importing)
                                    break;
                                this.importing = true;
                                this._closeNotes();
                                LocalUndo.clear();
                                this.refresh(); // paints the busy-import style
                                this.notify('Importing WME suggestions...', 'info');
                                Promise.resolve()
                                .then(() => Candidates.importSuggestions())
                                .catch((e) => Log.e('import-sug', e))
                                .finally(() => {
                                    // Reset first, THEN re-render, so the final paint is the non-busy state
                                    // and the orange "Importing…" style lives exactly as long as the import does.
                                    this.importing = false;
                                    this.refresh();
                                    try {
                                        CandidateLayer.refresh();
                                    } catch (e) {
                                        Log.e('cand layer', e);
                                    }
                                });
                                break;
                            }
                        case 'remove-sel':
                            LocalUndo.clear();
                            this.removeSelected().catch((e2) => Log.e('remove', e2));
                            break;
                        case 'cov-toggle':
                            Coverage.toggle();
                            this.refresh();
                            break;
                        case 'guide-toggle':
                            Settings.set('showGuide', !Settings.get('showGuide'));
                            this.updateGuide();
                            this.refresh();
                            break;
                        case 'checkpoint-close':
                            this._checkpoint = null;
                            this.refresh();
                            break;
                        case 'flip-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`flip of ${c.id}`);
                                    Candidates.flip(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`1W/2W change of ${c.id}`);
                                    Candidates.toggleOneWay(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'flip-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`flip of ${list.length} candidate(s)`);
                                    list.forEach((c) => Candidates.flip(c));
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`1W/2W change of ${list.length} candidate(s)`);
                                    const to = !list.every((c) => c.oneWay);
                                    list.forEach((c) => {
                                        c.oneWay = to;
                                    });
                                    this.changed();
                                }
                                break;
                            }
                        case 'convert':
                            this._closeNotes();
                            LocalUndo.clear();
                            UI.setConverting(true);
                            Generated.convertSelected().catch((e3) => Log.e('convert', e3)).finally(() => {
                                Generated._stop = false;
                                Generated.busy = false; // NEW: don't leave busy stuck if a throw escaped
                                Generated._waiting = false; // NEW
                                UI.setConverting(false);
                                UI.setBusy(false); // NEW
                            });
                            break;
                        case 'zoom-cand': {
                                const c = State.candidates.get(id);
                                if (c)
                                    MapUtil.focus(c.coords[Math.floor(c.coords.length / 2)]).catch(() => {});
                                break;
                            }
                        case 'zoom-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.zoomTo(g).catch(() => {});
                                break;
                            }
                        case 'select-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.select(g).catch(() => {});
                                break;
                            }
                        case 'remove-cand':
                            LocalUndo.clear();
                            this.removeOneCand(id);
                            break;
                        case 'remove-gen':
                            LocalUndo.clear();
                            this.removeOneGen(id).catch((e4) => Log.e('remove one', e4));
                            break;
                        case 'restore-trash':
                            LocalUndo.clear();
                            this.restoreTrash();
                            break;
                        case 'force-reset-convert': {
                                Generated.busy = false;
                                Generated._waiting = false;
                                State.gatedUntilSaved = false;
                                Settings.set('forceResetConvert', false);

                                // Flash the button green briefly so the user sees it fired
                                const oldBg = btn.style.background;
                                const oldBorder = btn.style.borderColor;
                                btn.style.background = '#00793a';
                                btn.style.borderColor = '#00793a';
                                btn.textContent = 'Reset done ✓';

                                setTimeout(() => {
                                    btn.style.background = oldBg || '#c62828';
                                    btn.style.borderColor = oldBorder || '#c62828';
                                    btn.textContent = 'Force reset conversion state';
                                }, 1200);

                                this.notify('Conversion state reset. Convert is enabled again.', 'ok');
                                this.toast('Conversion state reset.', 'ok', 4000);
                                this.changed();
                                break;
                            }
                        case 'copy-log': {
                                const text = Log.dump();
                                if (!text) {
                                    this.notify('No logs captured yet.', 'info');
                                    break;
                                }
                                try {
                                    navigator.clipboard.writeText(text);
                                    this.notify(`Copied ${Log._ring.length} log lines to clipboard.`, 'ok');
                                    this.toast(`Log copied (${Log._ring.length} lines).`, 'ok', 3000);
                                } catch (e) {
                                    // Clipboard API can be blocked; fall back to a prompt so the
                                    // user can still copy manually.
                                    W.prompt('Copy the log:', text);
                                }
                                break;
                            }
                        default:
                            break;
                        }
                    });
                },

                onChange(e) {
                    const t = e.target;
                    if (t.dataset.selectCand) {
                        const c = State.candidates.get(t.dataset.selectCand);
                        if (c)
                            c.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectGen) {
                        const g = State.generated.get(t.dataset.selectGen);
                        if (g)
                            g.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'cand') {
                        Candidates.selectAll(t.checked);
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'gen') {
                        Generated.visible().forEach((g) => {
                            g.selected = !!t.checked;
                        });
                        this.changed();
                        return;
                    }
                    const key = t.dataset.setting;
                    if (!key)
                        return;
                    const NUMERIC_SETTINGS = new Set(['detectionRadius', 'minCandidateLength', 'maxCandidatesStorage', 'maxDraftCreationBatch', 'maxConvertPerClick', 'maxPendingEdits', 'unverifiedSoftStopPct', 'batchPauseMs', 'convertDelayMs', 'tileSettleMs', 'convertZoom', 'minScanZoom', 'focusZoom', 'highLockBuffer', 'sampleZoom', 'cellPx', 'maxSampleTiles', 'darkFrom', 'darkTo']);
                    const CLAMPS = {
                        minScanZoom: [10, 22],
                        focusZoom: [10, 22],
                        detectionRadius: [3, 200],
                        minCandidateLength: [10, 500],
                        maxCandidatesStorage: [10, 5000],
                        maxDraftCreationBatch: [1, 50],
                        maxConvertPerClick: [1, 50],
                        unverifiedSoftStopPct: [0, 500],
                        maxPendingEdits: [0, 1000],
                        batchPauseMs: [0, 20000],
                        convertDelayMs: [0, 5000],
                        tileSettleMs: [500, 10000],
                        convertZoom: [12, 18],
                        highLockBuffer: [0, 100],
                        sampleZoom: [16, 20],
                        cellPx: [1, 4],
                        maxSampleTiles: [4, 400],
                        darkFrom: [0, 23],
                        darkTo: [0, 23]
                    };
                    let val;
                    if (t.type === 'checkbox')
                        val = t.checked;
                    else if (NUMERIC_SETTINGS.has(key)) {
                        const n = Number(t.value);
                        const [lo, hi] = CLAMPS[key] || [0, Infinity];
                        val = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : (DEFAULT_SETTINGS[key] ?? lo);
                    } else
                        val = t.value;
                    if (key === 'forceResetConvert') {
                        // Legacy checkbox path — force reset is now a button
                        t.checked = false;
                        return;
                    }

                    Settings.set(key, val);
                    if (['theme', 'darkFrom', 'darkTo'].includes(key))
                        Theme.apply();

                    // NEW — reset the Flow B gate if the user changes the workflow mode
                    if (key === 'workflowMode') {
                        if (val === 'gated' && Generated.unverifiedCount() > 0) {
                            State.gatedUntilSaved = true;
                        } else {
                            State.gatedUntilSaved = false;
                        }
                    }

                    this.changed();
                    if (['autoSampleZoom', 'sampleZoom', 'maxSampleTiles', 'splitAtJunctions'].includes(key))
                        this.updateGuide();
                }
            };
            /* ===== LOCAL UNDO (candidate-level actions: flip, 1W/2W) ===== */
            const LocalUndo = {
                stack: [],
                push(label) {
                    const snap = new Map();
                    State.candidates.forEach((c, id) => {
                        if (c.status !== 'Candidate')
                            return;
                        snap.set(id, {
                            coords: c.coords,
                            length: c.length,
                            origStart: c.origStart,
                            origEnd: c.origEnd,
                            jStart: c.jStart,
                            jEnd: c.jEnd,
                            seamStart: c.seamStart,
                            seamEnd: c.seamEnd,
                            flowLocked: c.flowLocked,
                            oneWay: c.oneWay
                        });
                    });
                    this.stack.push({
                        label,
                        snap
                    });
                    if (this.stack.length > 30)
                        this.stack.shift();
                },
                clear() {
                    this.stack.length = 0;
                },
                undo() {
                    const e = this.stack.pop();
                    if (!e)
                        return null;
                    let n = 0;
                    e.snap.forEach((v, id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Candidate') {
                            Object.assign(c, v);
                            n++;
                        }
                    });
                    return {
                        label: e.label,
                        n
                    };
                }
            };

            /* ===== MAP EVENTS ===== */
            function wireMapEvents() {
                sdk.Events.on({
                    eventName: 'wme-layer-feature-clicked',
                    eventHandler: async({
                        featureId,
                        layerName
                    }) => {
                        if (layerName !== LAYER_CANDIDATE || typeof featureId !== 'string')
                            return;
                        const m = /^(C-\d+)(?:-|$)/.exec(featureId);
                        const c = State.candidates.get(m ? m[1] : featureId);
                        if (!c || c.status !== 'Candidate')
                            return;
                        await sleep(60);
                        if (await editingDraft()) {
                            Log.d(`ignored click on ${c.id}: a draft segment is selected`);
                            return;
                        }
                        c.selected = !c.selected;
                        UI.changed();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-layer-checkbox-toggled',
                    eventHandler: ({
                        name,
                        checked
                    }) => {
                        if (name === LAYER_COVERAGE) {
                            Coverage.manual = checked;
                            Coverage.setVisible(checked);
                            UI.refresh();
                        } else if (name === LAYER_CANDIDATE)
                            safe('cand vis', () => sdk.Map.setLayerVisibility({
                                    layerName: LAYER_CANDIDATE,
                                    visibility: checked
                                }));
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-map-zoom-changed',
                    eventHandler: () => {
                        UI.updateZoom();
                        UI.updateGuide();
                    }
                });
                safe('map-move-end', () => sdk.Events.on({
                        eventName: 'wme-map-move-end',
                        eventHandler: () => UI.updateGuide()
                    }));

                let loadTimer = null;
                sdk.Events.on({
                    eventName: 'wme-map-data-loaded',
                    eventHandler: () => {
                        MapLoad.notify();
                        clearTimeout(loadTimer);
                        loadTimer = setTimeout(async() => {
                            try {
                                if (State.scanning || Generated.busy)
                                    return; // scan and convert refresh the roads themselves
                                await WazeData.refresh(true); // not the cached list: new roads have just arrived
                                // The "selected" guard in pruneMapped prevents ticked candidates
                                // from being removed here — no further change is required, but
                                // we keep the refresh so unticked stale candidates get pruned.
                                const pruned = Candidates.pruneMapped();
                                if (pruned.removed > 0 || pruned.split > 0 || pruned.unticked.length)
                                    UI.changed();
                            } catch (err) {
                                Log.e('map-data-loaded', err);
                            }
                        }, 400);
                    }
                });
                const rec = () => Generated.scheduleReconcile();
                safe('track segments', () => sdk.Events.trackDataModelEvents({
                        dataModelName: 'segments'
                    }));
                ['wme-after-undo', 'wme-after-edit', 'wme-no-edits'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: () => {
                            rec();
                            // Only lift when BOTH WME has 0 pending AND our own draft list is empty
                            if (State.gatedUntilSaved) {
                                editCount().then((n) => {
                                    if (n === 0 && Generated.unverifiedCount() === 0) {
                                        State.gatedUntilSaved = false;
                                        UI.refresh();
                                    }
                                }).catch(() => {});
                            }
                        }
                    }));
                ['wme-data-model-objects-added', 'wme-data-model-objects-removed'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: (a) => {
                            if (!a || a.dataModelName === 'segments')
                                rec();
                        }
                    }));
                sdk.Events.on({
                    eventName: 'wme-after-redo-clear',
                    eventHandler: () => {
                        Generated.purgeUndone();
                        rec();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-save-finished',
                    eventHandler: (a) => Generated.onSaved(!a || a.success !== false)
                });
                sdk.Events.on({
                    eventName: 'wme-data-model-object-changed-id',
                    eventHandler: (a) => {
                        if (a && a.dataModelName && a.dataModelName !== 'segments')
                            return;
                        const list = a && a.objectIds ? (Array.isArray(a.objectIds) ? a.objectIds : [a.objectIds]) : [];
                        Generated.onIdsChanged(list);
                    }
                });
            }

            /* ===== CANDIDATE VECTOR LAYER ===== */
            const CandidateLayer = {
                init() {
                    try {
                        sdk.Map.addLayer({
                            layerName: LAYER_CANDIDATE,
                            zIndexing: true,
                            styleRules: [{
                                    style: {
                                        strokeColor: '#ff6600',
                                        strokeWidth: 2,
                                        strokeDashstyle: 'dash',
                                        strokeOpacity: 1,
                                        pointRadius: 6,
                                        fillColor: '#ff6600',
                                        fillOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.review && !p.selected,
                                    style: {
                                        strokeColor: '#ffb300',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'dash'
                                    }
                                }, {
                                    predicate: (p) => p.selected,
                                    style: {
                                        strokeColor: '#00cc44',
                                        strokeWidth: 4,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.hit, // invisible, keeps thin lines easy to click
                                    style: {
                                        strokeWidth: 12,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0
                                    }
                                }, {
                                    predicate: (p) => p.arrow,
                                    style: {
                                        strokeColor: '#111111',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.arrow && p.oneWay,
                                    style: {
                                        strokeColor: '#d50000',
                                        strokeWidth: 4
                                    }
                                }, {
                                    predicate: (p) => p.junction,
                                    style: {
                                        strokeColor: '#1a73e8',
                                        strokeWidth: 1,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0,
                                        fillColor: '#1a73e8',
                                        fillOpacity: 1,
                                        pointRadius: 5
                                    }
                                }
                            ]
                        });
                        Log.i('CandidateLayer.init: layer created');
                    } catch (err) {
                        Log.e('CandidateLayer.init: addLayer failed', err);
                    }
                    safe('cand cb', () => sdk.LayerSwitcher.addLayerCheckbox({
                            name: LAYER_CANDIDATE,
                            isChecked: true
                        }));
                    safe('cand vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_CANDIDATE,
                            visibility: true
                        }));
                    safe('track', () => sdk.Events.trackLayerEvents({
                            layerName: LAYER_CANDIDATE
                        }));
                },

                refresh() {
                    try {
                        sdk.Map.removeAllFeaturesFromLayer({
                            layerName: LAYER_CANDIDATE
                        });
                    } catch (err) {
                        Log.w('candidate layer: removeAll failed', err);
                    }

                    const features = [];
                    State.candidates.forEach((c) => {
                        if (c.status !== 'Candidate')
                            return;
                        const shape = shapeLine(c.coords, traceOpts()); // same geometry Convert sends to WME
                        features.push({
                            type: 'Feature',
                            id: c.id + '-h-' + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                hit: true
                            }
                        });
                        features.push({
                            type: 'Feature',
                            id: c.id + (c.selected ? '-sel-' : '-u-') + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                selected: !!c.selected,
                                review: !!c.review
                            }
                        });
                        const chev = flowChevron(shape);
                        if (chev) {
                            features.push({
                                type: 'Feature',
                                id: c.id + (c.selected ? '-sel-' : '-u-') + 'z' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'LineString',
                                    coordinates: chev
                                },
                                properties: {
                                    selected: false,
                                    review: false,
                                    arrow: true,
                                    oneWay: !!c.oneWay
                                }
                            });
                        }
                        for (const [flag, pt] of[[c.jStart, shape[0]], [c.jEnd, shape[shape.length - 1]]]) {
                            if (!flag)
                                continue;
                            features.push({
                                type: 'Feature',
                                id: c.id + '-j-' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'Point',
                                    coordinates: pt
                                },
                                properties: {
                                    junction: true
                                }
                            });
                        }
                    });
                    if (!features.length)
                        return;
                    try {
                        sdk.Map.addFeaturesToLayer({
                            layerName: LAYER_CANDIDATE,
                            features
                        });
                    } catch (err) {
                        Log.e('CandidateLayer.refresh: addFeaturesToLayer failed', err);
                    }
                }
            };

            /* ===== BOOTSTRAP ===== */
            function waitFor(pred, timeoutMs = 30000, step = 250) {
                return new Promise((resolve, reject) => {
                    const t0 = Date.now();
                    (function tick() {
                        const v = pred();
                        if (v)
                            return resolve(v);
                        if (Date.now() - t0 > timeoutMs)
                            return reject(new Error('timeout'));
                        setTimeout(tick, step);
                    })();
                });
            }

            /* ===== BUSY SIGNAL (shared with Segment Validator) ===== */
            // A timestamp on the page, refreshed while we work. It goes stale by itself if this script dies.
            const BusyLink = {
                idleAt: 0,
                tick() {
                    const el = document.documentElement;
                    if (State.scanning || Generated.busy || UI.converting || UI.importing) {
                        el.setAttribute('data-svra-busy', String(Date.now()));
                        this.idleAt = Date.now() + 2000; // short grace period, so the others do not jump in between steps
                    } else if (el.hasAttribute('data-svra-busy')) {
                        if (Date.now() < this.idleAt)
                            el.setAttribute('data-svra-busy', String(Date.now()));
                        else
                            el.removeAttribute('data-svra-busy');
                    }
                },
                validatorBusy() {
                    const t = Number(document.documentElement.getAttribute('data-wsv-busy'));
                    return !!t && Date.now() - t < 5000;
                }
            };

            async function bootstrap() {
                try {
                    await waitFor(() => W.SDK_INITIALIZED);
                    await W.SDK_INITIALIZED;
                    if (typeof W.getWmeSdk !== 'function')
                        throw new Error('getWmeSdk not available');
                    sdk = W.getWmeSdk({
                        scriptId: SCRIPT_ID,
                        scriptName: SCRIPT_NAME,
                        mode: 'async'
                    });
                    Log.i('SDK initialized in async mode');
                    await sdk.Events.once({
                        eventName: 'wme-ready'
                    });
                    Log.i('WME ready');

                    try {
                        let u = sdk.DataModel.Users.getCurrentUser();
                        if (isPromise(u))
                            u = await u;
                        State.editorRank = (u && typeof u.rank === 'number') ? u.rank : 0;
                    } catch (err) {
                        Log.w('Could not read editor rank, defaulting to L1', err);
                        State.editorRank = 0;
                    }

                    Settings.load();
                    await WazeData.refresh();
                    Coverage.init();
                    CandidateLayer.init();
                    await SuggestionLayer.init();
                    await UI.init();
                    wireMapEvents();
                    setInterval(() => BusyLink.tick(), 250);
                    UI.updateZoom();
                    UI.updateGuide();
                    Coverage.watchStreetView();

                    UI.changed();
                    W.__SVRA__ = {
                        State,
                        Settings,
                        Geo,
                        Junctions,
                        Chain,
                        Candidates,
                        Generated,
                        Coverage,
                        SuggestionLayer,
                        sdk
                    };
                    Log.i(`Initialised v${VERSION}`);
                } catch (err) {
                    Log.e('Initialisation failed', err);
                }
            }

            bootstrap();
        })();// ==UserScript==
// @name         WME Street View Road Assistant
// @namespace    https://github.com/dinkaftac/wme-sv-road-assistant
// @version      1.0.14-beta
// @description  Manual assistance for editors: proposes draft segments over Street View coverage gaps. Every draft must be reviewed, aligned to the road centerline and checked against current imagery before the editor saves in WME. Nothing is saved automatically and no existing road is modified.
// @author       dinkaftac (https://github.com/dinkaftac)
// @license      MIT
// @homepageURL  https://github.com/dinkaftac/wme-sv-road-assistant
// @supportURL   https://github.com/dinkaftac/wme-sv-road-assistant/issues
// @copyright    2026, dinkaftac
// @match        https://www.waze.com/editor*
// @match        https://www.waze.com/*/editor*
// @match        https://beta.waze.com/editor*
// @match        https://beta.waze.com/*/editor*
// @exclude      https://www.waze.com/editor/sdk*
// @exclude      https://www.waze.com/*/editor/sdk*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      mts0.google.com
// @connect      mts1.google.com
// @connect      mts2.google.com
// @connect      mts3.google.com
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/dinkaftac/wme-sv-road-assistant/main/wme-sv-road-assistant.user.js
// ==/UserScript==

/* global GM_xmlhttpRequest, unsafeWindow */

(function () {
    'use strict';

    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const SCRIPT_ID = 'wme-sv-road-assistant';
    const SCRIPT_NAME = 'WME Street View Road Assistant';
    const VERSION = '1.0.14-beta';
    const LAYER_COVERAGE = 'Street View Coverage';
    const LAYER_CANDIDATE = 'SV Candidate Roads';
    const LAYER_WME_SUGGESTIONS = 'editSuggestions';

    const TILE_FILE = 'mapslt?lyrs=svv&x=${x}&y=${y}&z=${z}&w=256&h=256&style=40';
    const TILE_SERVERS = ['https://mts0.google.com', 'https://mts1.google.com', 'https://mts2.google.com', 'https://mts3.google.com'];
    const CELL_PX = 2;
    const MAX_TILES = 40;
    const TILE_CONCURRENCY = 6;
    const PRESETS = [{
            key: 'street',
            label: 'Street',
            roadType: 1
        }, {
            key: 'primary',
            label: 'Primary Street',
            roadType: 2
        }, {
            key: 'minor',
            label: 'Minor Highway',
            roadType: 7
        }, {
            key: 'major',
            label: 'Major Highway',
            roadType: 6
        }, {
            key: 'private',
            label: 'Private Road',
            roadType: 17
        }, {
            key: 'parking',
            label: 'Parking Road',
            roadType: 20
        }
    ];

    const NEVER_CONNECT = [5, 10, 15, 16, 18, 19];
    const SAFE_PENDING_LIMIT = 30;
    const FINAL_VIEW_PAUSE_MS = 2000;
    const RESPONSIBILITY_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
    const ORIENT_REACH = 6;
    const ROAD_TYPE_NAMES = {
        1: 'Street',
        2: 'Primary Street',
        3: 'Freeway',
        4: 'Ramp',
        5: 'Walking Trail',
        6: 'Major Highway',
        7: 'Minor Highway',
        8: 'Off-road',
        10: 'Pedestrian Boardwalk',
        15: 'Ferry',
        16: 'Stairway',
        17: 'Private Road',
        18: 'Railroad',
        19: 'Runway/Taxiway',
        20: 'Parking Lot Road',
        22: 'Alley'
    };
    const roadTypeName = (rt) => ROAD_TYPE_NAMES[rt] || (rt === undefined ? '?' : `type ${rt}`);

    const DEFAULT_SETTINGS = {
        detectionRadius: 20,
        minCandidateLength: 30,
        maxCandidatesStorage: 1000,
        maxDraftCreationBatch: 1,
        maxConvertPerClick: 10,
        maxPendingEdits: 30,
        unverifiedSoftStopPct: 0,
        batchPauseMs: 2000,
        convertDelayMs: 300,
        tileSettleMs: 1500,
        convertZoom: 14,
        minScanZoom: 16,
        focusZoom: 18,
        settingsRev: 17,
        highLockBuffer: 5,
        roadPreset: 'street',
        autoCoverage: true,
        splitAtJunctions: true,
        autoSampleZoom: true,
        sampleZoom: 17,
        maxSampleTiles: 40,
        cellPx: 2,
        showGuide: false,
        responsibilityAcknowledged: false,
        responsibilityAcknowledgedAt: 0,
        workflowMode: 'direct', // 'direct' | 'gated'
        forceResetConvert: false,
        debug: false, // NEW: verbose logging
        theme: 'auto', // 'auto' (follow WME / device) | 'time' | 'day' | 'dark'
        darkFrom: 19, // hours used when theme = 'time'
        darkTo: 7
    };
    let sdk = null;
    const Log = {
        _debug: (() => {
            try {
                return localStorage.getItem('wme-svra-debug') === '1';
            } catch (e) {
                return false;
            }
        })(),
        _ring: [],
        _push(level, a) {
            let line;
            try {
                line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
            } catch (e) {
                line = a.map((x) => String(x)).join(' ');
            }
            this._ring.push(`${new Date().toISOString()} [${level}] ${line}`);
            if (this._ring.length > 200)
                this._ring.shift();
        },
        get debug() {
            return !!Settings.get('debug') || this._debug;
        },
        d(...a) {
            this._push('D', a);
            if (this.debug)
                console.debug(`[${SCRIPT_NAME}]`, ...a);
        },
        i(...a) {
            this._push('I', a);
            console.info(`[${SCRIPT_NAME}]`, ...a);
        },
        w(...a) {
            this._push('W', a);
            console.warn(`[${SCRIPT_NAME}]`, ...a);
        },
        e(...a) {
            this._push('E', a);
            console.error(`[${SCRIPT_NAME}]`, ...a);
        },
        dump() {
            return this._ring.join('\n');
        }
    };
    function safe(label, fn, fallback) {
        try {
            return fn();
        } catch (err) {
            Log.e(`${label} failed`, err);
            return fallback;
        }
    }
    function isPromise(v) {
        return v && typeof v.then === 'function';
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /* ===== GEOMETRY ===== */
    const Geo = {
        R: 6378137,
        rad: (d) => (d * Math.PI) / 180,
        deg: (r) => (r * 180) / Math.PI,
        haversine(a, b) {
            const dLat = Geo.rad(b[1] - a[1]);
            const dLon = Geo.rad(b[0] - a[0]);
            const s = Math.sin(dLat / 2) ** 2 + Math.cos(Geo.rad(a[1])) * Math.cos(Geo.rad(b[1])) * Math.sin(dLon / 2) ** 2;
            return 2 * Geo.R * Math.asin(Math.min(1, Math.sqrt(s)));
        },
        length(coords) {
            let sum = 0;
            for (let i = 1; i < coords.length; i++)
                sum += Geo.haversine(coords[i - 1], coords[i]);
            return sum;
        },
        xy(c, refLat) {
            return [c[0] * 111320 * Math.cos(Geo.rad(refLat)), c[1] * 110540];
        },
        ll(p, refLat) {
            return [p[0] / (111320 * Math.cos(Geo.rad(refLat))), p[1] / 110540];
        },
        nearestOnSeg(p, a, b) {
            const dx = b[0] - a[0],
            dy = b[1] - a[1];
            const len2 = dx * dx + dy * dy;
            let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
            t = Math.max(0, Math.min(1, t));
            const q = [a[0] + t * dx, a[1] + t * dy];
            return {
                t,
                q,
                d: Math.hypot(p[0] - q[0], p[1] - q[1])
            };
        },
        nearestOnLine(coord, line) {
            const ref = coord[1];
            const p = Geo.xy(coord, ref);
            let best = null;
            for (let i = 1; i < line.length; i++) {
                const r = Geo.nearestOnSeg(p, Geo.xy(line[i - 1], ref), Geo.xy(line[i], ref));
                if (!best || r.d < best.dist)
                    best = {
                        dist: r.d,
                        point: Geo.ll(r.q, ref),
                        index: i - 1,
                        t: r.t
                    };
            }
            return best;
        },
        bbox(coords) {
            let w = 180,
            s = 90,
            e = -180,
            n = -90;
            for (const c of coords) {
                if (c[0] < w)
                    w = c[0];
                if (c[0] > e)
                    e = c[0];
                if (c[1] < s)
                    s = c[1];
                if (c[1] > n)
                    n = c[1];
            }
            return [w, s, e, n];
        },
        bboxOverlap(a, b) {
            return !(a[0] > b[2] || a[2] < b[0] || a[1] > b[3] || a[3] < b[1]);
        },
        bboxPad(b, m) {
            const dLat = m / 110540;
            const dLon = m / (111320 * Math.cos(Geo.rad((b[1] + b[3]) / 2)));
            return [b[0] - dLon, b[1] - dLat, b[2] + dLon, b[3] + dLat];
        },
        simplify(coords, eps) {
            if (coords.length < 3)
                return coords.slice();
            const ref = coords[0][1];
            const pts = coords.map((c) => Geo.xy(c, ref));
            const keep = new Array(pts.length).fill(false);
            keep[0] = keep[pts.length - 1] = true;
            const stack = [[0, pts.length - 1]];
            while (stack.length) {
                const [s, e] = stack.pop();
                let maxD = 0,
                idx = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(pts[i], pts[s], pts[e]).d;
                    if (d > maxD) {
                        maxD = d;
                        idx = i;
                    }
                }
                if (idx !== -1 && maxD > eps) {
                    keep[idx] = true;
                    stack.push([s, idx], [idx, e]);
                }
            }
            return coords.filter((_, i) => keep[i]);
        },
        densify(coords, step) {
            const out = [coords[0]];
            for (let i = 1; i < coords.length; i++) {
                const a = coords[i - 1],
                b = coords[i];
                const n = Math.max(1, Math.ceil(Geo.haversine(a, b) / step));
                for (let k = 1; k <= n; k++) {
                    const t = k / n;
                    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
                }
            }
            return out;
        },
        mercY: (lat) => Math.log(Math.tan(Math.PI / 4 + Geo.rad(lat) / 2)),
        invMercY: (y) => Geo.deg(2 * Math.atan(Math.exp(y)) - Math.PI / 2),
        pixelToLonLat(px, py, z) {
            const size = 256 * 2 ** z;
            return [(px / size) * 360 - 180, Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / size))))];
        },
        lonLatToTile(lon, lat, z) {
            const n = 2 ** z;
            const x = Math.floor(((lon + 180) / 360) * n);
            const y = Math.floor(((1 - Math.asinh(Math.tan(Geo.rad(lat))) / Math.PI) / 2) * n);
            return [x, y];
        }
    };

    /* ===== FAST ROAD PROXIMITY INDEX ===== */
    function buildRoadIndex(segs, ref, bucket) {
        const kx = 111320 * Math.cos(Geo.rad(ref[1])),
        ky = 110540;
        const K = 1 << 20,
        OFF = 524288;
        const key = (i, j) => (i + OFF) * K + (j + OFF);
        const grid = new Map();
        const edges = [];
        const edgeOwner = []; // FIX #3: owner id per edge
        for (const s of segs) {
            const c = s.coords;
            for (let i = 1; i < c.length; i++) {
                const ax = (c[i - 1][0] - ref[0]) * kx,
                ay = (c[i - 1][1] - ref[1]) * ky;
                const bx = (c[i][0] - ref[0]) * kx,
                by = (c[i][1] - ref[1]) * ky;
                const e = edges.length / 4;
                edges.push(ax, ay, bx, by);
                edgeOwner.push(s.id ?? null); // FIX #3: owner id per edge
                const i0 = Math.floor(Math.min(ax, bx) / bucket),
                i1 = Math.floor(Math.max(ax, bx) / bucket);
                const j0 = Math.floor(Math.min(ay, by) / bucket),
                j1 = Math.floor(Math.max(ay, by) / bucket);
                for (let gi = i0; gi <= i1; gi++)
                    for (let gj = j0; gj <= j1; gj++) {
                        const k = key(gi, gj);
                        let a = grid.get(k);
                        if (!a) {
                            a = [];
                            grid.set(k, a);
                        }
                        a.push(e);
                    }
            }
        }
        return {
            near(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2)
                                return true;
                        }
                    }
                return false;
            },

            // FIX #3: same as near(), but returns the owner id of the first matching
            // edge (or null). Uses the `id` field on each input segment if present.
            nearMatch(lon, lat, r) {
                const px = (lon - ref[0]) * kx,
                py = (lat - ref[1]) * ky;
                const gi = Math.floor(px / bucket),
                gj = Math.floor(py / bucket);
                const r2 = r * r;
                for (let di = -1; di <= 1; di++)
                    for (let dj = -1; dj <= 1; dj++) {
                        const a = grid.get(key(gi + di, gj + dj));
                        if (!a)
                            continue;
                        for (let q = 0; q < a.length; q++) {
                            const o = a[q] * 4;
                            const ax = edges[o],
                            ay = edges[o + 1],
                            dx = edges[o + 2] - ax,
                            dy = edges[o + 3] - ay;
                            const l2 = dx * dx + dy * dy;
                            let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                            t = t < 0 ? 0 : t > 1 ? 1 : t;
                            const ex = ax + t * dx - px,
                            ey = ay + t * dy - py;
                            if (ex * ex + ey * ey <= r2) {
                                return edgeOwner[a[q]] ?? null;
                            }
                        }
                    }
                return null;
            }
        };
    }
    /* ===== TILE FETCH + CACHE ===== */
    function fetchTile(x, y, z) {
        const url = `${TILE_SERVERS[x % TILE_SERVERS.length]}/${TILE_FILE}`.replace('${x}', x).replace('${y}', y).replace('${z}', z);
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    responseType: 'blob',
                    timeout: 6000,
                    onload: (r) => (r.status >= 200 && r.status < 300 && r.response && r.response.size
                         ? createImageBitmap(r.response).then(resolve, reject)
                         : reject(new Error(`empty/HTTP ${r.status}`))),
                    onerror: () => reject(new Error('network error')),
                    ontimeout: () => reject(new Error('timeout'))
                });
            } else {
                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => resolve(img);
                img.onerror = () => reject(new Error('image load failed'));
                img.src = url;
            }
        });
    }

    const TILE_CACHE = new Map();
    const TILE_CACHE_MAX = 100;
    function closeBitmapLater(p) {
        p.then((b) => {
            try {
                if (b && typeof b.close === 'function')
                    b.close();
            } catch (e) {}
        }).catch(() => {});
    }
    function fetchTileCached(x, y, z) {
        const key = `${z}/${x}/${y}`;
        const hit = TILE_CACHE.get(key);
        if (hit)
            return hit;
        // FIX #5: don't retry automatically. A failed tile just means "unknown coverage"
        // for that cell, which is safe; the old auto-retry doubled the worst-case wait.
        const p = fetchTile(x, y, z);
        TILE_CACHE.set(key, p);
        p.catch(() => {
            if (TILE_CACHE.get(key) === p)
                TILE_CACHE.delete(key);
        });
        if (TILE_CACHE.size > Math.max(TILE_CACHE_MAX, (Settings.get('maxSampleTiles') || MAX_TILES) + 20)) {
            const oldKey = TILE_CACHE.keys().next().value;
            const old = TILE_CACHE.get(oldKey);
            TILE_CACHE.delete(oldKey);
            if (old)
                closeBitmapLater(old);
        }
        return p;
    }

    /* ===== SCAN PLAN ===== */
    function pickSampleZoom(extent, maxTiles) {
        const [w, s, e, n] = extent;
        for (let z = 20; z >= 16; z--) {
            const [x0, y1] = Geo.lonLatToTile(w, s, z);
            const [x1, y0] = Geo.lonLatToTile(e, n, z);
            const tiles = (x1 - x0 + 1) * (y1 - y0 + 1);
            if (tiles <= maxTiles)
                return {
                    zoom: z,
                    tiles
                };
        }
        return {
            zoom: 16,
            tiles: Infinity
        };
    }

    function planScan(extent) {
        const maxTiles = Settings.get('maxSampleTiles') || MAX_TILES;
        const auto = !!Settings.get('autoSampleZoom');
        const zoom = auto ? pickSampleZoom(extent, maxTiles).zoom : Math.max(16, Math.min(20, Settings.get('sampleZoom') || 17));
        let [w, s, e, n] = extent;
        let x0,
        x1,
        y0,
        y1,
        shrunk = false;
        for (let i = 0; i < 80; i++) {
            [x0, y1] = Geo.lonLatToTile(w, s, zoom);
            [x1, y0] = Geo.lonLatToTile(e, n, zoom);
            if ((x1 - x0 + 1) * (y1 - y0 + 1) <= maxTiles)
                break;
            const cx = (w + e) / 2,
            cy = (s + n) / 2,
            hw = ((e - w) / 2) * 0.93,
            hh = ((n - s) / 2) * 0.93;
            w = cx - hw;
            e = cx + hw;
            s = cy - hh;
            n = cy + hh;
            shrunk = true;
        }
        return {
            zoom,
            auto,
            extent: [w, s, e, n],
            x0,
            x1,
            y0,
            y1,
            tiles: (x1 - x0 + 1) * (y1 - y0 + 1),
            shrunk,
            maxTiles
        };
    }
    /* ===== SCAN FRAME / GUIDE OVERLAY ===== */
    const SCAN_FRAME_LAYER = 'SVRA.ScanFrame';
    let scanFrameLayerReady = false;

    function ensureScanFrameLayer() {
        if (scanFrameLayerReady)
            return;
        try {
            sdk.Map.addLayer({
                layerName: SCAN_FRAME_LAYER,
                zIndexing: true,
                styleRules: [{
                        predicate: (p) => p.featureType === 'scanFrame',
                        style: {
                            strokeColor: '#00c853',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#00c853',
                            fillOpacity: 0.08
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanGuide',
                        style: {
                            strokeColor: '#ff9800',
                            strokeWidth: 3,
                            strokeDashstyle: 'dash',
                            strokeOpacity: 1,
                            fillColor: '#ff9800',
                            fillOpacity: 0.06
                        }
                    }, {
                        predicate: (p) => p.featureType === 'scanTile',
                        style: {
                            strokeColor: '#1a73e8',
                            strokeWidth: 1,
                            strokeDashstyle: 'dot',
                            strokeOpacity: 0.6,
                            fillOpacity: 0
                        }
                    }
                ]
            });
            scanFrameLayerReady = true;
        } catch (e) {
            Log.w('scan frame layer already exists', e.message);
            scanFrameLayerReady = true;
        }
    }

    function showScanFrame(extent, tileInfo, kind = 'scanFrame') {
        if (!extent)
            return;
        ensureScanFrameLayer();
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
        const [w, s, e, n] = extent;
        const features = [{
                type: 'Feature',
                id: `svra-${kind}`,
                geometry: {
                    type: 'Polygon',
                    coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]]
                },
                properties: {
                    featureType: kind
                }
            }
        ];
        if (Log.debug && tileInfo && typeof tileInfo === 'object') {
            const { x0, x1, y0, y1, zoom } = tileInfo;
            const n2 = 2 ** zoom;
            const tileLon = (px) => (px / n2) * 360 - 180;
            const tileLat = (py) => Geo.deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / n2))));
            for (let tx = x0; tx <= x1; tx++) {
                for (let ty = y0; ty <= y1; ty++) {
                    const tw = tileLon(tx),
                    te = tileLon(tx + 1);
                    const tn = tileLat(ty),
                    ts = tileLat(ty + 1);
                    features.push({
                        type: 'Feature',
                        id: `svra-tile-${tx}-${ty}`,
                        geometry: {
                            type: 'Polygon',
                            coordinates: [[[tw, ts], [te, ts], [te, tn], [tw, tn], [tw, ts]]]
                        },
                        properties: {
                            featureType: 'scanTile'
                        }
                    });
                }
            }
        }
        try {
            sdk.Map.addFeaturesToLayer({
                layerName: SCAN_FRAME_LAYER,
                features
            });
        } catch (err) {
            Log.w('showScanFrame add failed', err);
        }
    }

    function clearScanFrame() {
        if (!scanFrameLayerReady)
            return;
        try {
            sdk.Map.removeAllFeaturesFromLayer({
                layerName: SCAN_FRAME_LAYER
            });
        } catch (e) {}
    }

    /* ===== TRACE PROFILES ===== */
    const TRACE_PROFILES = {
        coarse: {
            label: 'Coarse - straight, fewest nodes',
            straightenTol: 3.0,
            simplifyTol: 3.0,
            maxNodes: 40
        },
        balanced: {
            label: 'Balanced (default)',
            straightenTol: 1.5,
            simplifyTol: 1.5,
            maxNodes: 90
        },
        sharp: {
            label: 'Sharp - keeps gentle curves',
            straightenTol: 0.8,
            simplifyTol: 1.0,
            maxNodes: 160
        },
        precise: {
            label: 'Precise - smooth winding roads',
            straightenTol: 0.4,
            simplifyTol: 0.6,
            maxNodes: 250
        }
    };
    const DEFAULT_TRACE_PROFILE = 'balanced';
    function traceOpts() {
        const p = TRACE_PROFILES[DEFAULT_TRACE_PROFILE];
        return {
            straightenTol: p.straightenTol,
            simplifyTol: p.simplifyTol,
            maxNodes: p.maxNodes
        };
    }

    // Removes backtracking spikes and short side-steps (usually left by joining two traces).
    function deJerk(coords) {
        if (!coords || coords.length < 3)
            return coords;
        const ref = coords[0][1];
        const pts = coords.map((c) => ({
                    c,
                    p: Geo.xy(c, ref)
                }));
        const leg = (i) => Math.hypot(pts[i + 1].p[0] - pts[i].p[0], pts[i + 1].p[1] - pts[i].p[1]);
        const turn = (i) => { // signed heading change at node i, in degrees
            const a = pts[i - 1].p,
            b = pts[i].p,
            c = pts[i + 1].p;
            const ux = b[0] - a[0],
            uy = b[1] - a[1],
            vx = c[0] - b[0],
            vy = c[1] - b[1];
            return Geo.deg(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
        };
        for (let changed = true; changed && pts.length > 2; ) {
            changed = false;
            for (let i = 1; i < pts.length - 1; i++) {
                if (Math.min(leg(i - 1), leg(i)) < 15 && (Math.abs(turn(i)) > 110 || Math.min(leg(i - 1), leg(i)) < 0.5)) {
                    pts.splice(i, 1); // spike or doubled node
                    changed = true;
                    break;
                }
                if (i < pts.length - 2 && leg(i) < 10) {
                    const t1 = turn(i),
                    t2 = turn(i + 1);
                    if (t1 * t2 < 0 && Math.abs(t1) > 35 && Math.abs(t2) > 35) {
                        const m = [(pts[i].c[0] + pts[i + 1].c[0]) / 2, (pts[i].c[1] + pts[i + 1].c[1]) / 2];
                        pts.splice(i, 2, {
                            c: m,
                            p: Geo.xy(m, ref)
                        });
                        changed = true;
                        break;
                    }
                }
            }
        }
        return pts.map((x) => x.c);
    }

    // true when two line ends point away from each other, i.e. one line continues the other
    function continues(a, aEnd, b, bEnd) {
        const heading = (line, end) => {
            const l = end ? line.slice().reverse() : line;
            let i = 1;
            while (i < l.length - 1 && Geo.haversine(l[0], l[i]) < 12)
                i++;
            const p = Geo.xy(l[0], l[0][1]),
            q = Geo.xy(l[i], l[0][1]);
            return Geo.deg(Math.atan2(p[1] - q[1], p[0] - q[0]));
        };
        let diff = Math.abs(heading(a, aEnd) - heading(b, bEnd));
        if (diff > 180)
            diff = 360 - diff;
        return diff >= 120;
    }

    function shapeLine(coords, o) {
        coords = deJerk(coords);
        if (!coords || coords.length < 3)
            return coords ? coords.map((c) => c.slice()) : coords;
        const opt = o || traceOpts();
        const straightTol = opt.straightenTol ?? 1.5;
        const simpTol = opt.simplifyTol ?? 1.5;
        const maxNodes = Math.max(2, opt.maxNodes ?? 90);
        const first = coords[0].slice(),
        last = coords[coords.length - 1].slice();
        const total = Geo.length(coords);
        if (total < 6)
            return [first, last];
        const ref = first[1];
        const P = coords.map((c) => Geo.xy(c, ref));
        const step = 2;
        const cum = [0];
        for (let i = 1; i < P.length; i++)
            cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
        const n = Math.max(2, Math.round(cum[cum.length - 1] / step));
        const R = [];
        for (let k = 0, j = 1; k <= n; k++) {
            const t = (k / n) * cum[cum.length - 1];
            while (j < P.length - 1 && cum[j] < t)
                j++;
            const f = (t - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
            R.push([P[j - 1][0] + (P[j][0] - P[j - 1][0]) * f, P[j - 1][1] + (P[j][1] - P[j - 1][1]) * f]);
        }
        let S = R;
        for (let pass = 0; pass < 2; pass++) {
            S = S.map((p, i) => {
                if (i === 0 || i === S.length - 1)
                    return p;
                const a = Math.max(0, i - 2),
                b = Math.min(S.length - 1, i + 2);
                let sx = 0,
                sy = 0,
                c = 0;
                for (let q = a; q <= b; q++) {
                    sx += S[q][0];
                    sy += S[q][1];
                    c++;
                }
                return [sx / c, sy / c];
            });
        }
        S[0] = P[0];
        S[S.length - 1] = P[P.length - 1];
        const A = S[0],
        B = S[S.length - 1];
        let maxDev = 0;
        for (const p of S)
            maxDev = Math.max(maxDev, Geo.nearestOnSeg(p, A, B).d);
        if (maxDev <= straightTol)
            return [first, last];
        const dp = (tol) => {
            const keep = new Array(S.length).fill(false);
            keep[0] = keep[S.length - 1] = true;
            const st = [[0, S.length - 1]];
            while (st.length) {
                const [s, e] = st.pop();
                let md = 0,
                ix = -1;
                for (let i = s + 1; i < e; i++) {
                    const d = Geo.nearestOnSeg(S[i], S[s], S[e]).d;
                    if (d > md) {
                        md = d;
                        ix = i;
                    }
                }
                if (ix !== -1 && md > tol) {
                    keep[ix] = true;
                    st.push([s, ix], [ix, e]);
                }
            }
            return S.filter((_, i) => keep[i]); // smoothed positions, so jitter is not copied
        };
        let tol = Math.max(0.3, simpTol),
        out = dp(tol);
        for (let g = 0; out.length > maxNodes && g < 40; g++) {
            tol *= 1.25;
            out = dp(tol);
        }
        const res = out.map((p) => Geo.ll(p, ref));
        res[0] = first;
        res[res.length - 1] = last;
        return res;
    }

    const fmtLen = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);

    /* ===== FLOW HELPERS ===== */
    function alongLine(line, pt) {
        const r = Geo.nearestOnLine(pt, line);
        if (!r)
            return 0;
        let d = 0;
        for (let i = 1; i <= r.index; i++)
            d += Geo.haversine(line[i - 1], line[i]);
        return d + r.t * Geo.haversine(line[r.index], line[r.index + 1]);
    }
    function matchFlow(joined, ref) {
        const a = alongLine(joined, ref[0]),
        b = alongLine(joined, ref[ref.length - 1]);
        return b < a ? joined.slice().reverse() : joined;
    }
    function flowChevron(coords) {
        const total = Geo.length(coords);
        if (total < 8)
            return null;
        const ref = coords[0][1];
        const target = total * 0.5;
        let cum = 0;
        for (let i = 1; i < coords.length; i++) {
            const seg = Geo.haversine(coords[i - 1], coords[i]);
            if (cum + seg >= target && seg > 0) {
                const a = Geo.xy(coords[i - 1], ref),
                b = Geo.xy(coords[i], ref);
                const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
                const ux = (b[0] - a[0]) / len,
                uy = (b[1] - a[1]) / len;
                const f = (target - cum) / seg;
                const tip = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                const L = Math.max(4, Math.min(9, total * 0.15));
                const th = Geo.rad(28);
                const wing = (s) => {
                    const bx = -ux,
                    by = -uy;
                    return [tip[0] + L * (bx * Math.cos(s * th) - by * Math.sin(s * th)), tip[1] + L * (bx * Math.sin(s * th) + by * Math.cos(s * th))];
                };
                return [Geo.ll(wing(1), ref), Geo.ll(tip, ref), Geo.ll(wing(-1), ref)];
            }
            cum += seg;
        }
        return null;
    }
    function isConnectable(rt) {
        if (NEVER_CONNECT.includes(rt))
            return false;
        try {
            return !!sdk.DataModel.Segments.isRoadTypeDrivable({
                roadType: rt
            });
        } catch (e) {
            return true;
        }
    }
    const lockOf = (s) => (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0));
    const lockLabel = (r) => `L${r + 1}`;

    /* ===== EDITABLE AREA ===== */
    // WME rejects segments drawn outside the editor's managed / drive areas.
    const EditArea = {
        polys: null, // null = unknown, so nothing is filtered
        async load() {
            try {
                let info = sdk.State.getUserInfo();
                if (isPromise(info))
                    info = await info;
                const polys = ((info && info.editableAreas) || [])
                .map((a) => a && a.geometry && a.geometry.coordinates)
                .filter((rings) => rings && rings[0] && rings[0].length > 2);
                polys.forEach((rings) => { rings.bbox = Geo.bbox(rings[0]); }); // quick rejection
                this.polys = polys.length ? polys : null;
            } catch (err) {
                this.polys = null;
                Log.w('could not read the editable area', err);
            }
            Log.i(this.polys ? `editable area: ${this.polys.length} polygon(s)` : 'editable area unknown: candidates are not limited to it');
            return !!this.polys;
        },
        _inRing([x, y], ring) {
            let inside = false;
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
                const [xi, yi] = ring[i],
                [xj, yj] = ring[j];
                if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
                    inside = !inside;
            }
            return inside;
        },
        contains(p) {
            return this.polys.some((rings) => p[0] >= rings.bbox[0] && p[0] <= rings.bbox[2] && p[1] >= rings.bbox[1] && p[1] <= rings.bbox[3]
                 && this._inRing(p, rings[0]) && !rings.slice(1).some((hole) => this._inRing(p, hole)));
        },
        // inside, and at least marginM away from the boundary
        _safe(p, marginM) {
            const dy = marginM / 110540,
            dx = marginM / (111320 * Math.cos(Geo.rad(p[1])));
            return [[0, 0], [dx, 0], [-dx, 0], [0, dy], [0, -dy]].every(([a, b]) => this.contains([p[0] + a, p[1] + b]));
        },
        allows(coords) {
            return !this.polys || Geo.densify(coords, 3).every((p) => this._safe(p, 3));
        },
        // Parts of a line that lie inside. Returns the same array object when nothing is cut.
        clip(coords) {
            if (this.allows(coords))
                return [coords];
            const runs = [[]];
            for (const p of Geo.densify(coords, 3)) {
                if (this._safe(p, 5))
                    runs[runs.length - 1].push(p);
                else if (runs[runs.length - 1].length)
                    runs.push([]);
            }
            return runs.filter((r) => r.length > 1).map((r) => Geo.simplify(r, 1));
        }
    };

    /* ===== OVERLAP WITH MAPPED ROADS ===== */
    function runsAlongRoad(pts, pool, maxM, minRunM = 25) {
        const axis = (a, b) => Geo.deg(Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(Geo.rad(a[1]))));
        const parallel = pts.map((p, i) => {
            const hit = WazeData.nearest(p, maxM, pool);
            if (!hit)
                return false;
            const mine = axis(pts[Math.max(0, i - 2)], pts[Math.min(pts.length - 1, i + 2)]);
            const road = axis(hit.seg.coords[hit.index], hit.seg.coords[hit.index + 1]);
            const diff = Math.abs(mine - road) % 180;
            return Math.min(diff, 180 - diff) <= 30;
        });
        const out = pts.map(() => false);
        for (let i = 0; i < pts.length; i++) {
            if (!parallel[i])
                continue;
            let j = i;
            while (j + 1 < pts.length && parallel[j + 1])
                j++;
            if (Geo.length(pts.slice(i, j + 1)) >= minRunM)
                out.fill(true, i, j + 1);
            i = j;
        }
        return out;
    }

    /* ===== END EXTENSION ===== */
    function extendToRoads(coords, pool) {
        if (!coords || coords.length < 2 || !pool || !pool.length)
            return coords;
        const maxGap = Candidates.radiusFor() + 8;
        const out = coords.slice();
        const tryEnd = (atStart) => {
            const idx = atStart ? 0 : out.length - 1;
            const end = out[idx];
            const hit = WazeData.nearest(end, maxGap, pool);
            if (!hit || hit.dist < 2)
                return;
            const t = hit.seg;
            if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                return;
            if (lockOf(t) > State.editorRank)
                return;
            let back = atStart ? 1 : out.length - 2;
            while (back > 0 && back < out.length - 1 && Geo.haversine(end, out[back]) < 8)
                back += atStart ? 1 : -1;
            back = Math.max(1, Math.min(out.length - 2, back));
            const ref = end[1];
            const pe = Geo.xy(end, ref),
            pb = Geo.xy(out[back], ref),
            ph = Geo.xy(hit.point, ref);
            const dir = [pe[0] - pb[0], pe[1] - pb[1]],
            to = [ph[0] - pe[0], ph[1] - pe[1]];
            const ld = Math.hypot(dir[0], dir[1]),
            lt = Math.hypot(to[0], to[1]);
            if (!ld || !lt)
                return;
            if ((dir[0] * to[0] + dir[1] * to[1]) / (ld * lt) < 0.5)
                return;
            let target = hit.point;
            const nodes = [t.coords[0], t.coords[t.coords.length - 1]];
            for (const n of nodes)
                if (Geo.haversine(n, hit.point) <= 5) {
                    target = n;
                    break;
                }
            if (atStart)
                out.unshift(target);
            else
                out.push(target);
        };
        tryEnd(true);
        tryEnd(false);
        return out;
    }

    /* ===== JUNCTIONS ===== */
    const Junctions = {
        detect(coords, pool, cutRadius) {
            if (!Settings.get('splitAtJunctions') || !coords || coords.length < 3)
                return [];
            const cuts = new Set();
            const reach = Math.max(3, cutRadius || Settings.get('detectionRadius') || 20);
            const pts = Geo.densify(coords, 3);
            if (pool && pool.length) {
                for (let i = 1; i < pts.length - 1; i++) {
                    const p = pts[i];
                    const hit = WazeData.nearest(p, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst !== atLast) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    } else if (hit.dist <= 3) {
                        cuts.add(this._nearestIndex(coords, hit.point));
                    }
                }
            }
            const angles = [];
            for (let i = 1; i < coords.length - 1; i++) {
                const a = coords[i - 1],
                b = coords[i],
                c = coords[i + 1];
                const ref = b[1];
                const pa = Geo.xy(a, ref),
                pb = Geo.xy(b, ref),
                pc = Geo.xy(c, ref);
                const v1 = [pb[0] - pa[0], pb[1] - pa[1]],
                v2 = [pc[0] - pb[0], pc[1] - pb[1]];
                const l1 = Math.hypot(v1[0], v1[1]) || 1,
                l2 = Math.hypot(v2[0], v2[1]) || 1;
                const dot = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2);
                angles.push({
                    i,
                    dev: Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI
                });
            }
            for (const { i, dev } of angles) {
                    if (dev < 70)
                        continue;
                    const before = Geo.haversine(coords[Math.max(0, i - 2)], coords[i]);
                    const after = Geo.haversine(coords[i], coords[Math.min(coords.length - 1, i + 2)]);
                    if (before >= 8 && after >= 8)
                        cuts.add(i);
                }
                return [...cuts].filter((i) => i > 0 && i < coords.length - 1).sort((x, y) => x - y);
            },
            _nearestIndex(coords, pt) {
                let best = 0,
                bd = Infinity;
                for (let i = 0; i < coords.length; i++) {
                    const d = Geo.haversine(coords[i], pt);
                    if (d < bd) {
                        bd = d;
                        best = i;
                    }
                }
                return best;
            },
            split(coords, cuts) {
                if (!cuts || !cuts.length)
                    return [{
                            coords,
                            jStart: false,
                            jEnd: false
                        }
                    ];
                const out = [];
                let prev = 0;
                let jStart = false;
                for (const c of[...cuts, coords.length - 1]) {
                    const piece = coords.slice(prev, c + 1);
                    if (piece.length >= 2)
                        out.push({
                            coords: piece,
                            jStart,
                            jEnd: false
                        });
                    prev = c;
                    jStart = true;
                }
                if (out.length) {
                    out.forEach((p, i) => {
                        p.jStart = i > 0;
                        p.jEnd = i < out.length - 1;
                    });
                }
                return out.length ? out : [{
                        coords,
                        jStart: false,
                        jEnd: false
                    }
                ];
            }
        };

        /* ===== CHAIN BOUNDARY / LINKS ===== */
        const Chain = {
            boundary(pieces, pool) {
                if (!pieces.length)
                    return [];
                const reach = ORIENT_REACH;
                const out = [];
                const first = pieces[0],
                last = pieces[pieces.length - 1];
                for (const [which, idx, piece] of[['start', 0, first], ['end', last.coords.length - 1, last]]) {
                    const pt = piece.coords[idx];
                    const hit = WazeData.nearest(pt, reach, pool);
                    if (!hit)
                        continue;
                    const t = hit.seg;
                    const atFirst = Geo.haversine(hit.point, t.coords[0]) <= 3;
                    const atLast = Geo.haversine(hit.point, t.coords[t.coords.length - 1]) <= 3;
                    if (atFirst === atLast)
                        continue;
                    if (!t.connectable || NEVER_CONNECT.includes(t.roadType))
                        continue;
                    if (lockOf(t) > State.editorRank)
                        continue;
                    const oldNode = atFirst ? 'A' : 'B';
                    const wantNode = oldNode === 'A' ? 'B' : 'A';
                    out.push({
                        which,
                        segId: t.id,
                        segDir: atFirst ? 'A>B' : 'B>A',
                        oldNode,
                        wantNode,
                        lock: lockOf(t),
                        roadType: t.roadType
                    });
                }
                return out;
            },
            strength(c) {
                return (c.lock || 0) * 100 + (c.roadType || 0);
            },
            solve(coords, pool) {
                const cons = this.boundary([{
                                coords
                            }
                        ], pool);
                if (!cons.length)
                    return {
                        flipped: false,
                        cons,
                        breaks: {}
                    };
                const evaluate = (flipped) => {
                    let n = 0,
                    weight = 0;
                    const breaks = {};
                    for (const c of cons) {
                        const present = c.which === 'start' ? (flipped ? 'B' : 'A') : (flipped ? 'A' : 'B');
                        if (present === c.wantNode) {
                            n++;
                            weight += this.strength(c);
                        } else
                            breaks[c.which] = c;
                    }
                    return {
                        n,
                        weight,
                        breaks
                    };
                };
                const normal = evaluate(false),
                flip = evaluate(true);
                const useFlip = flip.n > normal.n || (flip.n === normal.n && flip.weight > normal.weight);
                return {
                    flipped: useFlip,
                    cons,
                    breaks: (useFlip ? flip : normal).breaks
                };
            },
            links(cand) {
                const reach = 3;
                const out = [];
                const ends = [cand.coords[0], cand.coords[cand.coords.length - 1]];
                for (const other of State.candidates.values()) {
                    if (other === cand || other.status !== 'Candidate')
                        continue;
                    const oe = [other.coords[0], other.coords[other.coords.length - 1]];
                    const linked = ends.some((a) => oe.some((b) => Geo.haversine(a, b) <= reach));
                    if (linked)
                        out.push(other);
                }
                return out;
            }
        };
        /* ===== SETTINGS ===== */
        const Settings = {
            data: {
                ...DEFAULT_SETTINGS
            },
            load() {
                try {
                    const saved = JSON.parse(localStorage.getItem('wme-svra-settings') || '{}');
                    Object.assign(this.data, saved);
                    if (saved.settingsRev !== DEFAULT_SETTINGS.settingsRev) {
                        ['minScanZoom', 'focusZoom', 'maxDraftCreationBatch', 'convertDelayMs', 'splitAtJunctions', 'maxPendingEdits', 'unverifiedSoftStopPct', 'settingsRev']
                        .forEach((k) => {
                            this.data[k] = DEFAULT_SETTINGS[k];
                        });
                    }
                    if (this.data.roadPreset === 'service')
                        this.data.roadPreset = 'street';
                    ['traceProfile', 'smoothStraightenTol', 'smoothSimplifyTol', 'smoothMaxNodes']
                    .forEach((k) => {
                        delete this.data[k];
                    });
                    if (saved.responsibilityAcknowledged === true) {
                        const ackedAt = saved.responsibilityAcknowledgedAt || 0;
                        const age = Date.now() - ackedAt;
                        if (ackedAt === 0 || age < RESPONSIBILITY_COOLDOWN_MS) {
                            this.data.responsibilityAcknowledged = true;
                            this.data.responsibilityAcknowledgedAt = ackedAt;
                        } else {
                            this.data.responsibilityAcknowledged = false;
                            this.data.responsibilityAcknowledgedAt = 0;
                        }
                    }
                    if (!['auto', 'time', 'day', 'dark'].includes(this.data.theme))
                        this.data.theme = 'auto';
                    ['darkFrom', 'darkTo'].forEach((k) => {
                        const h = this.data[k];
                        if (!Number.isInteger(h) || h < 0 || h > 23)
                            this.data[k] = DEFAULT_SETTINGS[k];
                    });
                    this.save();
                } catch (e) { /* keep defaults */
                }
            },
            save() {
                try {
                    localStorage.setItem('wme-svra-settings', JSON.stringify(this.data));
                } catch (e) {}
            },
            get(k) {
                return this.data[k];
            },
            set(k, v) {
                this.data[k] = v;
                this.save();
            },
            async roadTypeFor(key) {
                const preset = PRESETS.find((p) => p.key === key) || PRESETS[0];

                let types = [];
                try {
                    types = sdk.DataModel.Segments.getRoadTypes();
                    if (isPromise(types))
                        types = await types;
                } catch (err) {
                    Log.w('roadTypeFor: getRoadTypes failed; using the preset directly', err);
                    return preset.roadType;
                }
                types = Array.isArray(types) ? types : [];

                const known = types.some((t) => t && (t.id === preset.roadType || t.roadType === preset.roadType));

                if (types.length && !known) {
                    Log.w(`roadTypeFor: ${preset.roadType} (${preset.label}) not in getRoadTypes(); falling back to Street.`);
                    return 1;
                }
                return preset.roadType;
            }
        };
        /* ===== STATE ===== */
        const State = {
            candidates: new Map(),
            generated: new Map(),
            counters: {
                C: 0,
                S: 0,
                seq: 0
            },
            trash: [],
            scanning: false,
            editorRank: 0,
            gatedUntilSaved: false // NEW — set after a Convert pass in 'gated' mode
        };
        const nextId = (p) => `${p}-${String(++State.counters[p]).padStart(3, '0')}`;
        const idNum = (id) => parseInt(String(id).split('-')[1], 10) || 0;

        /* ===== SEGMENT CACHE ===== */
        const SEG_CACHE = new Map();
        const SEG_CACHE_MAX = 200;

        /* ===== WAZE DATA ===== */
        const WazeData = {
            cache: null,
            drafts: [], // our own unsaved drafts: not connection targets, but they DO count for overlap
            cacheAt: 0,
            refreshing: null,
            CACHE_TTL_MS: 2 * 60 * 1000,

            all() {
                return this.cache || [];
            },
            invalidate() {
                this.cache = null;
                this.drafts = [];
                this.cacheAt = 0;
                SEG_CACHE.clear();
            },
            stale(ttlMs = 1500) {
                return !this.cache || (Date.now() - this.cacheAt) >= ttlMs;
            },

            async refresh(force = false) {
                if (!force && this.cache && this.cache.length && (Date.now() - this.cacheAt) < this.CACHE_TTL_MS)
                    return;
                if (this.refreshing)
                    return this.refreshing;
                this.refreshing = (async() => {
                    try {
                        await null;
                        let segs = sdk.DataModel.Segments.getAll();
                        if (isPromise(segs))
                            segs = await segs;
                        const ownDraftIds = new Set();
                        State.generated.forEach((g) => {
                            if (!g.saved && g.allIds && g.allIds.length)
                                g.allIds.forEach((id) => ownDraftIds.add(id));
                        });
                        const mapped = (segs || [])
                        .filter((s) => s && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1)
                        .map((s) => ({
                                id: s.id,
                                roadType: s.roadType,
                                lockRank: (typeof s.lockRank === 'number' ? s.lockRank : (typeof s.rank === 'number' ? s.rank : 0)),
                                connectable: isConnectable(s.roadType),
                                isBtoA: !!s.isBtoA,
                                coords: s.geometry.coordinates,
                                bbox: Geo.bbox(s.geometry.coordinates)
                            }));
                        this.cache = mapped.filter((s) => !ownDraftIds.has(s.id));
                        this.drafts = mapped.filter((s) => ownDraftIds.has(s.id));
                        this.cacheAt = Date.now();
                    } catch (err) {
                        Log.e('WazeData.refresh failed', err);
                    } finally {
                        this.refreshing = null;
                    }
                })();
                return this.refreshing;
            },
            inBox(box) {
                return this.all().filter((s) => Geo.bboxOverlap(s.bbox, box));
            },
            // Mapped roads AND our own unsaved drafts. Use for "is there already a road here?".
            occupiedInBox(box) {
                return this.inBox(box).concat(this.drafts.filter((s) => Geo.bboxOverlap(s.bbox, box)));
            },

            nearest(coord, maxM, pool) {
                const box = Geo.bboxPad([coord[0], coord[1], coord[0], coord[1]], maxM);
                let best = null;
                for (const s of pool || this.inBox(box)) {
                    if (!Geo.bboxOverlap(s.bbox, box))
                        continue;
                    const r = Geo.nearestOnLine(coord, s.coords);
                    if (r && r.dist <= maxM && (!best || r.dist < best.dist))
                        best = {
                            seg: s,
                            dist: r.dist,
                            point: r.point,
                            index: r.index
                        };
                }
                return best;
            }
        };

        /* ===== MAP HELPERS ===== */
        const MapUtil = {
            async extent() {
                let e = sdk.Map.getMapExtent();
                if (isPromise(e))
                    e = await e;
                let a = Array.isArray(e) ? e : [e.left ?? e.west ?? e.minX, e.bottom ?? e.south ?? e.minY, e.right ?? e.east ?? e.maxX, e.top ?? e.north ?? e.maxY];
                if (a[0] > a[2])
                    a = [a[2], a[1], a[0], a[3]];
                if (a[1] > a[3])
                    a = [a[0], a[3], a[2], a[1]];
                return a;
            },
            viewportEl() {
                return safe('getMapViewportElement', () => sdk.Map.getMapViewportElement()) || document.querySelector('#WazeMap, .olMap');
            },
            async centerNow() {
                try {
                    let c = sdk.Map.getMapCenter();
                    if (isPromise(c))
                        c = await c;
                    return c && typeof c.lon === 'number' && typeof c.lat === 'number' ? c : null;
                } catch (err) {
                    Log.w('getMapCenter failed', err);
                    return null;
                }
            },
            async zoom() {
                try {
                    let z = sdk.Map.getZoomLevel();
                    if (isPromise(z))
                        z = await z;
                    return typeof z === 'number' ? z : null;
                } catch (err) {
                    Log.w('getZoomLevel failed', err);
                    return null;
                }
            },
            async focus(coord, zoomLevel) {
                const z = zoomLevel ?? Settings.get('focusZoom');
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        },
                        zoomLevel: z
                    });
                    return;
                } catch (err) {
                    Log.w('setMapCenter with zoomLevel failed, trying separately', err);
                }
                await this.center(coord);
                try {
                    await sdk.Map.setZoomLevel({
                        zoomLevel: z
                    });
                } catch (err) {
                    Log.w('setZoomLevel failed', err);
                }
            },
            async center(coord) {
                try {
                    await sdk.Map.setMapCenter({
                        lonLat: {
                            lon: coord[0],
                            lat: coord[1]
                        }
                    });
                } catch (err) {
                    Log.e('setMapCenter failed', err);
                }
            }
        };
        /* ===== COVERAGE LAYER ===== */
        const Coverage = {
            visible: false,
            created: false,
            manual: false,
            init() {
                try {
                    sdk.Map.addTileLayer({
                        layerName: LAYER_COVERAGE,
                        layerOptions: {
                            tileHeight: 256,
                            tileWidth: 256,
                            url: {
                                fileName: TILE_FILE,
                                servers: TILE_SERVERS
                            }
                        }
                    });
                    this.created = true;
                } catch (err) {
                    Log.e('coverage tile layer', err);
                }
                safe('coverage checkbox', () => sdk.LayerSwitcher.addLayerCheckbox({
                        isChecked: false,
                        name: LAYER_COVERAGE
                    }));
                this.setVisible(false);
            },
            setVisible(v) {
                this.visible = v;
                if (this.created)
                    safe('cov vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_COVERAGE,
                            visibility: v
                        }));
                safe('cov cb', () => sdk.LayerSwitcher.setLayerCheckboxChecked({
                        isChecked: v,
                        name: LAYER_COVERAGE
                    }));
            },
            toggle() {
                this.manual = !this.visible;
                this.setVisible(!this.visible);
            },
            watchStreetView() {
                const show = () => {
                    if (Settings.get('autoCoverage'))
                        this.setVisible(true);
                };
                const hide = () => {
                    if (!Settings.get('autoCoverage') || this.manual)
                        return;
                    if (safe('svActive', () => (sdk.StreetView && typeof sdk.StreetView.isActive === 'function' ? sdk.StreetView.isActive() : sdk.Map.isStreetViewActive()), false))
                        return;
                    this.setVisible(false);
                };
                safe('sv-activated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-activated',
                        eventHandler: show
                    }));
                safe('sv-deactivated', () => sdk.Events.on({
                        eventName: 'wme-street-view-button-deactivated',
                        eventHandler: hide
                    }));
                safe('sv-visibility', () => sdk.Events.on({
                        eventName: 'wme-street-view-panel-visibility-changed',
                        eventHandler: (a) => (a.isVisible ? show() : hide())
                    }));
            }
        };

        /* ===== WME SUGGESTION (TASK) LAYER: ON during import, OFF afterwards ===== */
        const SuggestionLayer = {
            visible: false,
            active: 0,
            didWeEnableIt: false, // true when this pass switched something ON (import then waits for data)
            offBefore: new Set(), // Layer Switcher boxes that were unticked before the import
            unsupported: false, // true when the SDK rejects the call

            _toggles() {
                return [...document.querySelectorAll('[id^="layer-switcher-"]')]
                .filter((el) => typeof el.checked === 'boolean');
            },
            // boxes (e.g. the parent "Tasks" group) that were off before and are ticked now
            _turnedOn() {
                return this._toggles().filter((el) => this.offBefore.has(el.id) && el.checked && !el.disabled);
            },

            async begin() {
                if (this.active++ > 0)
                    return;
                this.offBefore = new Set(this._toggles().filter((el) => !el.checked).map((el) => el.id));
                const before = await this._read();
                // Always call it: showing the layer also switches on its parent group.
                const ok = await this._setOnce(true);
                const t0 = Date.now();
                while (ok && Date.now() - t0 < 3000) {
                    if ((await this._read()) === true)
                        break;
                    await sleep(150);
                }
                this.didWeEnableIt = ok && (before !== true || this._turnedOn().length > 0);
                Log.i(`suggestion layer before import: ${before}; switched on by script: ${this.didWeEnableIt}`);
            },

            async end() {
                this.active = Math.max(0, this.active - 1);
                if (this.active > 0)
                    return;
                this.didWeEnableIt = false;
                for (let i = 0; i < 4; i++) {
                    await this._setOnce(false); // 1. suggestion layer off
                    await sleep(400);
                    this._turnedOn().forEach((el) => { // 2. parent group back off
                        Log.i(`unticking ${el.id}`);
                        el.click();
                    });
                    await sleep(1500); // WME may re-show it when data reloads
                    if ((await this._read()) !== true && !this._turnedOn().length) {
                        Log.i('suggestion/task layer disabled after import');
                        return;
                    }
                    Log.w(`layer still ON after attempt ${i + 1}; retrying`);
                }
                UI.notify('Could not turn the task layer off. Please untick it in the layer menu.', 'warn');
            },

            async _read() {
                try {
                    let v = sdk.LayerSwitcher.getWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS
                    });
                    if (isPromise(v))
                        v = await v;
                    return typeof v === 'boolean' ? v : null;
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer read failed', err);
                    return null;
                }
            },

            // The SDK runs in 'async' mode, so the call must be awaited,
            // otherwise a rejection escapes try/catch.
            async _setOnce(want) {
                try {
                    await sdk.LayerSwitcher.setWMELayerVisibility({
                        layerName: LAYER_WME_SUGGESTIONS,
                        isVisible: want
                    });
                } catch (err) {
                    this.unsupported = true;
                    Log.e('sugg layer visibility change failed', err);
                    return false;
                }
                this.visible = want;
                Log.i(`WME suggestion layer ${want ? 'enabled' : 'disabled'}`);
                return true;
            },

            async init() {
                this.visible = (await this._read()) === true;
            }
        };
        /* ===== CELL / PATH EXTRACTION ===== */
        const CELL_KEY = 16777216;
        const cellKey = (gx, gy) => gx * CELL_KEY + gy;
        const cellXY = (k) => {
            const gy = k % CELL_KEY;
            return [(k - gy) / CELL_KEY, gy];
        };

        function components(set) {
            const seen = new Set(),
            out = [];
            for (const k of set) {
                if (seen.has(k))
                    continue;
                const comp = new Set();
                const stack = [k];
                seen.add(k);
                while (stack.length) {
                    const c = stack.pop();
                    comp.add(c);
                    const [gx, gy] = cellXY(c);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const nk = cellKey(gx + dx, gy + dy);
                            if (set.has(nk) && !seen.has(nk)) {
                                seen.add(nk);
                                stack.push(nk);
                            }
                        }
                }
                out.push(comp);
            }
            return out;
        }

        // Neighbour offsets, clockwise from north.
        const RING = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

        // Zhang-Suen thinning: shrink the coverage band to a one-cell centre line.
        function thin(cells) {
            const set = new Set(cells);
            for (let changed = true; changed; ) {
                changed = false;
                for (const step of[0, 1]) {
                    const drop = [];
                    for (const k of set) {
                        const [x, y] = cellXY(k);
                        const p = RING.map(([dx, dy]) => (set.has(cellKey(x + dx, y + dy)) ? 1 : 0));
                        const count = p.reduce((s, v) => s + v, 0);
                        if (count < 2 || count > 6)
                            continue;
                        let rises = 0;
                        for (let i = 0; i < 8; i++)
                            if (!p[i] && p[(i + 1) % 8])
                                rises++;
                        if (rises !== 1)
                            continue;
                        const [n, , e, , so, , w] = p;
                        if (step === 0 ? (n && e && so) || (e && so && w) : (n && e && w) || (n && so && w))
                            continue;
                        drop.push(k);
                    }
                    drop.forEach((k) => set.delete(k));
                    if (drop.length)
                        changed = true;
                }
            }
            return set;
        }

        // Turns a centre line into junctions (nodes) and the stretches between them (edges).
        function lineGraph(skel) {
            const links = new Map();
            for (const k of skel) {
                const [x, y] = cellXY(k);
                const has = (dx, dy) => skel.has(cellKey(x + dx, y + dy));
                links.set(k, RING.filter(([dx, dy]) => has(dx, dy) && !(dx && dy && (has(dx, 0) || has(0, dy))))
                    .map(([dx, dy]) => cellKey(x + dx, y + dy)));
            }
            const nodeOf = new Map(),
            nodes = [];
            const addNode = (members) => {
                const xy = members.map(cellXY);
                members.forEach((m) => nodeOf.set(m, nodes.length));
                nodes.push({
                    members,
                    p: [xy.reduce((s, q) => s + q[0], 0) / xy.length, xy.reduce((s, q) => s + q[1], 0) / xy.length]
                });
            };
            for (const [k, l] of links) {
                if (nodeOf.has(k) || l.length === 2 || !l.length)
                    continue;
                const members = [k];
                if (l.length > 2) {
                    const seen = new Set(members);
                    for (let h = 0; h < members.length; h++)
                        for (const n of links.get(members[h]))
                            if (!seen.has(n) && links.get(n).length > 2) {
                                seen.add(n);
                                members.push(n);
                            }
                }
                addNode(members);
            }
            const edges = [],
            used = new Set();
            const walk = (from, next) => {
                const a = nodeOf.get(from);
                const pts = [nodes[a].p];
                let prev = from,
                cur = next;
                while (!nodeOf.has(cur)) {
                    used.add(cur);
                    pts.push(cellXY(cur));
                    const n = links.get(cur).find((x) => x !== prev);
                    prev = cur;
                    cur = n;
                }
                const b = nodeOf.get(cur);
                pts.push(nodes[b].p);
                edges.push({
                    a,
                    b,
                    pts
                });
            };
            const direct = new Set();
            const fromNode = (node) => {
                for (const m of node.members)
                    for (const n of links.get(m)) {
                        if (!nodeOf.has(n)) {
                            if (!used.has(n))
                                walk(m, n);
                        } else if (nodeOf.get(n) !== nodeOf.get(m)) {
                            const key = [nodeOf.get(m), nodeOf.get(n)].sort().join('-');
                            if (!direct.has(key)) {
                                direct.add(key);
                                walk(m, n);
                            }
                        }
                    }
            };
            nodes.slice().forEach(fromNode);
            for (const [k, l] of links) // closed loops with no junction on them
                if (l.length === 2 && !used.has(k) && !nodeOf.has(k)) {
                    addNode([k]);
                    fromNode(nodes[nodes.length - 1]);
                }
            return {
                nodes,
                edges
            };
        }

        const runLength = (pts) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

        // Chains edges into whole streets: at each junction the straightest pair continues.
        function chainStreets({ nodes, edges }, width) {
            const degree = () => {
                const d = new Map();
                edges.forEach((e) => [e.a, e.b].forEach((n) => d.set(n, (d.get(n) || 0) + 1)));
                return d;
            };
            const deg = degree();
            // thinning leaves small whiskers on the sides of a band
            edges = edges.filter((e) => {
                const tail = (deg.get(e.a) === 1 && deg.get(e.b) > 2) || (deg.get(e.b) === 1 && deg.get(e.a) > 2);
                return !(tail && runLength(e.pts) < width * 1.5 + 2);
            });
            // a crossroads often thins to two junctions a few cells apart: join them
            const root = nodes.map((_, i) => i);
            const find = (i) => (root[i] === i ? i : (root[i] = find(root[i])));
            const d2 = degree();
            edges = edges.filter((e) => {
                if (d2.get(e.a) > 2 && d2.get(e.b) > 2 && runLength(e.pts) < width + 2) {
                    root[find(e.a)] = find(e.b);
                    return false;
                }
                return true;
            });
            const groups = new Map();
            nodes.forEach((n, i) => {
                const r = find(i);
                if (!groups.has(r))
                    groups.set(r, []);
                groups.get(r).push(n.p);
            });
            edges.forEach((e) => {
                e.a = find(e.a);
                e.b = find(e.b);
                const mid = (n) => {
                    const g = groups.get(n);
                    return [g.reduce((s, p) => s + p[0], 0) / g.length, g.reduce((s, p) => s + p[1], 0) / g.length];
                };
                e.pts = [mid(e.a), ...e.pts.slice(1, -1), mid(e.b)];
            });
            const ends = new Map(); // node -> edge ends touching it
            edges.forEach((e, i) => [0, 1].forEach((side) => {
                    const n = side ? e.b : e.a;
                    const pts = side ? e.pts.slice().reverse() : e.pts;
                    const look = pts[Math.min(pts.length - 1, Math.round(width) + 6)];
                    if (!ends.has(n))
                        ends.set(n, []);
                    ends.get(n).push({
                        key: i * 2 + side,
                        angle: Math.atan2(look[1] - pts[0][1], look[0] - pts[0][0])
                    });
                }));
            const partner = new Map();
            for (const list of ends.values()) {
                const options = [];
                for (let i = 0; i < list.length; i++)
                    for (let j = i + 1; j < list.length; j++) {
                        let gap = Math.abs(list[i].angle - list[j].angle);
                        if (gap > Math.PI)
                            gap = 2 * Math.PI - gap;
                        const bend = 180 - Geo.deg(gap);
                        if (list.length === 2 || bend <= 45)
                            options.push([bend, list[i].key, list[j].key]);
                    }
                for (const [, x, y] of options.sort((p, q) => p[0] - q[0]))
                    if (!partner.has(x) && !partner.has(y)) {
                        partner.set(x, y);
                        partner.set(y, x);
                    }
            }
            const done = new Set(),
            streets = [];
            const follow = (key) => {
                let pts = [];
                for (let k = key; k !== undefined; k = partner.get(k ^ 1)) {
                    const i = k >> 1;
                    if (done.has(i))
                        break;
                    done.add(i);
                    const part = k & 1 ? edges[i].pts.slice().reverse() : edges[i].pts;
                    pts = pts.concat(pts.length ? part.slice(1) : part);
                }
                if (pts.length > 1)
                    streets.push(pts);
            };
            for (let k = 0; k < edges.length * 2; k++)
                if (!partner.has(k) && !done.has(k >> 1))
                    follow(k);
            for (let k = 0; k < edges.length * 2; k += 2) // loops
                if (!done.has(k >> 1))
                    follow(k);
            return streets;
        }

        function smoothTrace(pts) {
            const last = pts.length - 1;
            let out = pts;
            for (let pass = 0; pass < 2; pass++) {
                out = out.map((p, i) => {
                    const h = Math.min(2, i, last - i);
                    if (!h)
                        return p;
                    const win = out.slice(i - h, i + h + 1);
                    return [win.reduce((s, q) => s + q[0], 0) / win.length, win.reduce((s, q) => s + q[1], 0) / win.length];
                });
            }
            return out;
        }

        // One path per street (cell coordinates), longest first.
        function extractPaths(cells, minCells) {
            const paths = [];
            for (const comp of components(cells)) {
                if (comp.size < minCells)
                    continue;
                const skel = thin(comp);
                const width = Math.min(12, comp.size / Math.max(1, skel.size));
                for (const street of chainStreets(lineGraph(skel), width))
                    if (runLength(street) >= minCells - 1)
                        paths.push(smoothTrace(street));
            }
            return paths.sort((p, q) => runLength(q) - runLength(p));
        }

        /* ===== MAP-LOAD WAITER ===== */
        const MapLoad = {
            waiters: new Set(),
            lastAt: 0,
            async settle(quietMs = 900, maxMs = 8000) {
                const end = Date.now() + maxMs;
                while (Date.now() < end) {
                    if (Date.now() - this.lastAt >= quietMs)
                        return true;
                    await sleep(150);
                }
                return false;
            },
            notify() {
                this.lastAt = Date.now();
                this.waiters.forEach((w) => w());
            },
            wait({
                timeoutMs = 10000,
                quietMs = 600
            } = {}) {
                return new Promise((resolve) => {
                    let quiet = null,
                    hard = null,
                    done = false;
                    const finish = (v) => {
                        if (done)
                            return;
                        done = true;
                        clearTimeout(quiet);
                        clearTimeout(hard);
                        this.waiters.delete(onEvt);
                        resolve(v);
                    };
                    const onEvt = () => {
                        clearTimeout(quiet);
                        quiet = setTimeout(() => finish(true), quietMs);
                    };
                    hard = setTimeout(() => finish(false), timeoutMs);
                    this.waiters.add(onEvt);
                });
            }
        };
        /* ===== CANDIDATES ===== */
        const CITY_ZOOM = 17; // from this map zoom, Scan and Import SUG use tighter distances
        const Candidates = {
            _pass: null, // limits for the scan or import in progress
            limits(mapZoom) {
                const radius = Settings.get('detectionRadius'),
                minLen = Settings.get('minCandidateLength');
                return mapZoom >= CITY_ZOOM ? {
                    city: true,
                    radius: Math.min(radius, 8),
                    minLen: Math.min(minLen, 20),
                    cover: 6,
                    spacing: 10
                } : {
                    city: false,
                    radius,
                    minLen,
                    cover: 12,
                    spacing: Math.max(radius, 25)
                };
            },
            // each candidate keeps the radius it was created with, so later checks do not delete it
            radiusFor(c) {
                return (c && c.radius) || (this._pass ? this._pass.radius : Settings.get('detectionRadius'));
            },
            minLen() {
                return this._pass ? this._pass.minLen : Settings.get('minCandidateLength');
            },
            _canvas: null,
            _ctx: null,
            _getCanvas() {
                if (!this._canvas) {
                    this._canvas = document.createElement('canvas');
                    this._canvas.width = this._canvas.height = 256;
                    this._ctx = this._canvas.getContext('2d', {
                        willReadFrequently: true
                    });
                }
                return this._ctx;
            },

            // FIX #2: small canvas for cheap alpha readback at cell resolution.
            _getSmallCanvas(cpt) {
                if (!this._small) {
                    this._small = document.createElement('canvas');
                    this._smallCtx = this._small.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                }
                if (this._small.width !== cpt) {
                    this._small.width = this._small.height = cpt;
                }
                return this._smallCtx;
            },
            async sampleCoverage(plan) {
                const { zoom: SAMPLE_ZOOM, x0, x1, y0, y1 } = plan;
                const CPT = 256 / CELL_PX;
                this._origin = [x0 * CPT - 16, y0 * CPT - 16];
                Log.i(`scan plan: z${SAMPLE_ZOOM}, ${plan.tiles} tiles (budget ${plan.maxTiles})${plan.shrunk ? ', centre area only' : ''}`);
                if (plan.shrunk)
                    UI.notify('Viewport large: scanning the framed centre area only.', 'info');

                showScanFrame(plan.extent, {
                    x0,
                    x1,
                    y0,
                    y1,
                    zoom: SAMPLE_ZOOM
                }, 'scanFrame');
                const cells = new Set();
                let ok = 0,
                attempted = 0,
                firstFail = null;
                const queue = [];
                for (let tx = x0; tx <= x1; tx++)
                    for (let ty = y0; ty <= y1; ty++)
                        queue.push([tx, ty]);
                const tStart = performance.now();

                const worker = async() => {
                    // FIX: Each worker gets its own private small canvas to prevent drawing collisions
                    const localCanvas = document.createElement('canvas');
                    localCanvas.width = localCanvas.height = CPT;
                    const sctx = localCanvas.getContext('2d', {
                        willReadFrequently: true,
                        alpha: true
                    });
                    sctx.imageSmoothingEnabled = false;

                    while (queue.length) {
                        const [tx, ty] = queue.pop();
                        attempted++;
                        let bmp;
                        try {
                            bmp = await fetchTileCached(tx, ty, SAMPLE_ZOOM);
                        } catch (err) {
                            if (!firstFail)
                                firstFail = `tile ${tx},${ty},${SAMPLE_ZOOM}: ${err.message}`;
                            Log.w('tile FAIL', tx, ty, SAMPLE_ZOOM, err.message);
                            continue;
                        }
                        let data;
                        try {
                            sctx.clearRect(0, 0, CPT, CPT);
                            sctx.drawImage(bmp, 0, 0, 256, 256, 0, 0, CPT, CPT);
                            data = sctx.getImageData(0, 0, CPT, CPT).data;
                        } catch (err) {
                            TILE_CACHE.delete(`${SAMPLE_ZOOM}/${tx}/${ty}`);
                            if (err && err.name === 'SecurityError')
                                throw new Error('Canvas tainted (CORS). Coverage cannot be sampled.');
                            continue;
                        }
                        ok++;
                        for (let cy = 0; cy < CPT; cy++) {
                            for (let cx = 0; cx < CPT; cx++) {
                                const i = (cy * CPT + cx) * 4;
                                if (data[i + 3] > 40) {
                                    cells.add(cellKey(tx * CPT + cx - this._origin[0], ty * CPT + cy - this._origin[1]));
                                }
                            }
                        }
                    }
                };
                await Promise.all(Array.from({
                        length: TILE_CONCURRENCY
                    }, worker));
                this._scanTiming = {
                    fetchMs: Math.round(performance.now() - tStart),
                    tiles: ok
                };
                if (!ok) {
                    throw new Error(
                        `No coverage tiles loaded. Attempted ${attempted} tiles at z${SAMPLE_ZOOM} ` +
`(x ${x0}-${x1}, y ${y0}-${y1}). First failure: ${firstFail || 'none reported'}`);
                }
                Log.i(`tiles loaded: ${ok}/${attempted}`);
                return cells;
            },

            async waitForRoads() {
                UI.setBusy(true, 'Waiting for WME to finish loading the roads...');
                let prevN = -1,
                stable = 0;
                const t0w = Date.now();
                let giveUp = t0w + 3000;
                while (Date.now() < giveUp) {
                    await WazeData.refresh(true);
                    const n = WazeData.inBox(await MapUtil.extent()).length;
                    if (n === 0)
                        giveUp = Math.max(giveUp, t0w + 12000); // no roads yet: WME is probably still loading them, so wait longer
                    let loading = false;
                    try {
                        let l = sdk.State.isMapLoading();
                        if (isPromise(l))
                            l = await l;
                        loading = !!l;
                    } catch (e) { /* older WME: ignore */ }
                    const quiet = Date.now() - MapLoad.lastAt >= 900 && !loading;
                    const need = (n === 0 && WazeData.all().length === 0) ? 6 : 2;
                    if (n === prevN && quiet) {
                        if (++stable >= need)
                            break;
                    } else
                        stable = 0;
                    prevN = n;
                    await sleep(500);
                }
                if (Date.now() >= giveUp)
                    Log.w('road data was still changing; continuing with what is loaded');
            },

            // Cut candidates back to the editable area; delete those entirely outside it.
            trimToEditArea() {
                const result = {
                    removed: 0,
                    trimmed: 0
                };
                for (const c of[...State.candidates.values()]) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pieces = EditArea.clip(c.coords);
                    if (pieces.length === 1 && pieces[0] === c.coords)
                        continue;
                    const minLen = Math.min(this.minLen(), c.radius && c.radius < Settings.get('detectionRadius') ? 20 : Infinity);
                    const good = pieces.filter((piece) => Geo.length(piece) >= minLen);
                    if (!good.length) {
                        State.candidates.delete(c.id);
                        result.removed++;
                        continue;
                    }
                    good.forEach((coords, i) => {
                        const part = i ? {
                            ...c,
                            id: nextId('C')
                        } : c;
                        part.coords = coords;
                        part.length = Geo.length(coords);
                        part.origStart = part.origEnd = null;
                        part.jStart = part.jEnd = false;
                        this.restampSeams(part);
                        State.candidates.set(part.id, part);
                    });
                    result.trimmed++;
                }
                return result;
            },
            areaNote(r) {
                if (!EditArea.polys)
                    return ' Your editable area could not be read, so check candidates near its edge.';
                return r.removed || r.trimmed ? ` Editable area: ${r.removed} outside removed, ${r.trimmed} trimmed at the edge.` : '';
            },

            async scan() {
                if (State.scanning) {
                    UI.notify('A scan or import is already running.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish (or stop it) before scanning again.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Scanning viewport...');
                const t0 = performance.now();
                try {
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`auto-zoom from ${zoom} to ${need} to bring every street into view`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the roads...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 3000,
                            quietMs: 700
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the auto-zoom; checking the road count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Scan again.`);
                        }
                    }
                    await this.waitForRoads();
                    let extent = await MapUtil.extent();
                    if (!WazeData.all().length) {
                        await sleep(700);
                        await WazeData.refresh(true);
                    }
                    const inView = WazeData.inBox(extent).length;
                    Log.i(`scan: ${WazeData.all().length} roads known to the script, ${inView} in view, zoom ${await MapUtil.zoom()}`);
                    if (State.candidates.size) {
                        const pruned = Candidates.pruneMapped();
                        if (pruned.removed > 0)
                            Log.i(`Removed ${pruned.removed} invalid candidate(s).`);
                    }

                    const mapZoom = await MapUtil.zoom();
                    this._pass = this.limits(mapZoom);
                    const detection = this._pass.radius;
                    const plan = planScan(extent);
                    const cells = await this.sampleCoverage(plan);
                    extent = plan.extent;
                    // Rescan: snapshot, then drop live candidates that lie fully inside the scan frame
                    // (ticked or not). They are rebuilt below from the current map.
                    const inFrame = (p) => p[0] >= extent[0] && p[0] <= extent[2] && p[1] >= extent[1] && p[1] <= extent[3];
                    const previous = [];
                    for (const old of[...State.candidates.values()]) {
                        if (old.status !== 'Candidate')
                            continue;
                        if (old.source === 'google')
                            continue;
                        // Candidates crossing the frame edge are left alone (they can't be rebuilt completely).
                        if (!old.coords.every(inFrame))
                            continue;
                        previous.push({
                            coords: old.coords,
                            selected: !!old.selected,
                            oneWay: !!old.oneWay,
                            flowLocked: !!old.flowLocked
                        });
                        State.candidates.delete(old.id);
                    }
                    const cleared = previous.length;
                    if (cleared)
                        Log.i(`rescan: cleared ${cleared} old candidate(s) in the scan area`);
                    const SAMPLE_ZOOM = plan.zoom;
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(extent, detection + 50));
                    const toLonLat = ([gx, gy]) => Geo.pixelToLonLat((gx + this._origin[0] + 0.5) * CELL_PX, (gy + this._origin[1] + 0.5) * CELL_PX, SAMPLE_ZOOM);
                    const cellCenter = (k) => toLonLat(cellXY(k));
                    const midLat = (extent[1] + extent[3]) / 2;
                    const index = wazeSegs.length ? buildRoadIndex(wazeSegs, [(extent[0] + extent[2]) / 2, midLat], Math.max(detection, 10)) : null;
                    const free = new Set();

                    const candSegs = [];
                    for (const c of State.candidates.values()) {
                        if (c.status === 'Candidate' || c.status === 'Drafted') {
                            for (let i = 1; i < c.coords.length; i++)
                                candSegs.push([c.coords[i - 1], c.coords[i]]);
                        }
                    }
                    const candIndex = candSegs.length ? buildRoadIndex(candSegs.map((e) => ({
                                    coords: e
                                })), [(extent[0] + extent[2]) / 2, midLat], this._pass.spacing) : null;

                    for (const k of cells) {
                        const c = cellCenter(k);
                        if (c[0] < extent[0] || c[0] > extent[2] || c[1] < extent[1] || c[1] > extent[3])
                            continue;
                        if (index && index.near(c[0], c[1], detection))
                            continue;
                        if (candIndex && candIndex.near(c[0], c[1], this._pass.spacing))
                            continue;
                        free.add(k);
                    }
                    const cellM = (CELL_PX * 156543.03392 * Math.cos(Geo.rad(midLat))) / 2 ** SAMPLE_ZOOM;
                    const minCells = Math.max(4, Math.ceil(this._pass.minLen / cellM));
                    const paths = extractPaths(free, minCells);
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    for (const path of paths) {
                        const coords = Geo.simplify(path.map(toLonLat), 1);
                        if (coords.length < 2 || Geo.length(coords) < this._pass.minLen)
                            continue;
                        this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();
                    this.pruneMapped(); // Run prune here so the UI reflects true state before notifying
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    // Carry ticks / 1W / flow over to rebuilt candidates that still match an old one.
                    const kept = this.carryOver(previous);

                    const t = this._scanTiming || {};
                    Log.i(`scan timings: total ${Math.round(performance.now() - t0)} ms, fetch+decode ${t.fetchMs ?? '?'} ms for ${t.tiles ?? '?'} tiles, ` +
`candidates: ${stats.added} new / ${stats.merged} merged / ${stats.split} split / ${stats.duplicate} dup`);
                    UI.notify(`${this._pass.city ? 'City mode. ' : ''}Rescan: ${cleared} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} continued, ${stats.split} split, ${stats.duplicate} dup. Candidates: ${this.liveCount()}.${this.areaNote(area)}${inView ? '' : ' WARNING: no mapped roads were loaded in view, so the existing-road check could not run. New candidates may lie on top of mapped roads. Wait for the roads to draw, then Scan again.'}}`,
                        !inView ? 'warn' : (stats.added || stats.merged ? 'ok' : 'info'));
                    UI.changed();
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('scan', err);
                    UI.notify(`Scan failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    UI.setBusy(false);
                    clearScanFrame();
                    UI.changed(); // UI.changed() already calls CandidateLayer.refresh()
                    UI.updateGuide();
                }
            },

            liveCount() {
                return [...State.candidates.values()].filter((c) => c.status === 'Candidate').length;
            },
            clearInFrame(frame, source) {
                const inFrame = (p) => p[0] >= frame[0] && p[0] <= frame[2] && p[1] >= frame[1] && p[1] <= frame[3];
                const previous = [];
                for (const old of[...State.candidates.values()]) {
                    if (old.status !== 'Candidate' || old.source !== source)
                        continue;
                    if (!old.coords.every(inFrame))
                        continue;
                    previous.push({
                        coords: old.coords,
                        selected: !!old.selected,
                        oneWay: !!old.oneWay,
                        flowLocked: !!old.flowLocked
                    });
                    State.candidates.delete(old.id);
                }
                return previous;
            },

            carryOver(previous) {
                let kept = 0;
                if (!previous.length)
                    return kept;
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate')
                        continue;
                    const pts = Geo.densify(c.coords, 8);
                    let best = null,
                    bestShare = 0;
                    for (const old of previous) {
                        const near = pts.filter((p) => {
                            const r = Geo.nearestOnLine(p, old.coords);
                            return r && r.dist <= 10;
                        }).length / pts.length;
                        if (near > bestShare) {
                            bestShare = near;
                            best = old;
                        }
                    }
                    if (!best || bestShare < 0.6)
                        continue;
                    c.selected = best.selected;
                    c.oneWay = best.oneWay;
                    if (best.flowLocked) {
                        const a = alongLine(c.coords, best.coords[0]);
                        const b = alongLine(c.coords, best.coords[best.coords.length - 1]);
                        if (b < a) {
                            c.coords = c.coords.slice().reverse();
                            [c.origStart, c.origEnd] = [c.origEnd, c.origStart];
                            [c.jStart, c.jEnd] = [!!c.jEnd, !!c.jStart];
                            this.restampSeams(c);
                        }
                        c.flowLocked = true;
                    }
                    kept++;
                }
                return kept;
            },

            async importSuggestions() {
                if (State.scanning) {
                    UI.notify('A scan is running. Let it finish, then import.', 'warn');
                    return 0;
                }
                if (Generated.busy || Generated._waiting) {
                    UI.notify('A conversion batch is running. Let it finish before importing.', 'warn');
                    return 0;
                }
                State.scanning = true;
                UI.setBusy(true, 'Reading WME segment suggestions...');
                try {
                    await SuggestionLayer.begin();
                    if (SuggestionLayer.didWeEnableIt)
                        UI.setBusy(true, 'Reading WME segment suggestions (suggestion layer is on for this pass only)...');
                    await WazeData.refresh(true);
                    let zoom = await MapUtil.zoom();
                    if (zoom !== null && zoom < Settings.get('minScanZoom')) {
                        const need = Settings.get('minScanZoom');
                        const ext0 = await MapUtil.extent();
                        const cx = (ext0[0] + ext0[2]) / 2,
                        cy = (ext0[1] + ext0[3]) / 2;
                        Log.i(`import auto-zoom from ${zoom} to ${need} to load suggestions`);
                        UI.setBusy(true, 'Zooming in and waiting for WME to load the suggestions...');
                        const loadedAfterZoom = MapLoad.wait({
                            timeoutMs: 8000,
                            quietMs: 900
                        });
                        await MapUtil.focus([cx, cy], need);
                        if (!(await loadedAfterZoom))
                            Log.d('no map-data event after the import auto-zoom; checking the suggestion count instead');
                        await WazeData.refresh(true);
                        zoom = await MapUtil.zoom();
                        if (zoom !== null && zoom < need) {
                            throw new Error(`Still at zoom ${zoom} (needed ${need}); WME refused to zoom. Zoom in manually and Import suggestions again.`);
                        }
                    }

                    if (SuggestionLayer.didWeEnableIt) {
                        // We just turned the suggestion layer on for this pass.
                        // Wait until WME actually produces suggestions (or times out).
                        UI.setBusy(true, 'Waiting for WME to load suggestions...');
                        let prev = -1,
                        stable = 0;
                        const startAt = Date.now();
                        const until = startAt + 20000; // up to 20s
                        while (Date.now() < until) {
                            let a = sdk.DataModel.SegmentSuggestions.getAll();
                            if (isPromise(a))
                                a = await a;
                            const n = (a || []).length;
                            const elapsed = Date.now() - startAt;

                            if (n > 0) {
                                // Seen suggestions — wait for 3 stable reads to make sure the fetch is complete
                                if (n === prev) {
                                    if (++stable >= 3)
                                        break;
                                } else
                                    stable = 0;
                            } else if (elapsed >= 15000) {
                                // 15s and still nothing → assume empty viewport
                                break;
                            }
                            prev = n;
                            await sleep(400);
                        }
                    }
                    await this.waitForRoads(); // compare against the roads as they are now
                    UI.setBusy(true, 'Reading WME segment suggestions...');
                    const api = sdk.DataModel.SegmentSuggestions;
                    if (!api || typeof api.getAll !== 'function')
                        throw new Error('This WME build has no SegmentSuggestions API.');
                    let all = api.getAll();
                    if (isPromise(all))
                        all = await all;
                    const ext = await MapUtil.extent();
                    const list = (all || []).filter((s) => s && s.status === 'OPEN' && !s.segmentId
                         && s.geometry && s.geometry.coordinates && s.geometry.coordinates.length > 1
                         && Geo.bboxOverlap(Geo.bbox(s.geometry.coordinates), ext));
                    // Fresh start: drop old imported candidates fully inside the view (only if WME returned some).
                    const previous = list.length ? this.clearInFrame(ext, 'google') : [];
                    if (State.candidates.size)
                        this.pruneMapped();
                    this._pass = this.limits(await MapUtil.zoom());
                    const wazeSegs = WazeData.inBox(Geo.bboxPad(ext, this._pass.radius + 50));
                    const stats = {
                        added: 0,
                        merged: 0,
                        duplicate: 0,
                        full: 0,
                        split: 0
                    };
                    this._importSource = 'google';
                    try {
                        for (const s of list) {
                            const coords = Geo.simplify(s.geometry.coordinates.map((c) => [c[0], c[1]]), 1);
                            if (coords.length < 2)
                                continue;
                            this.absorb(extendToRoads(coords, wazeSegs), stats, wazeSegs);
                        }
                    } finally {
                        this._importSource = null;
                    }

                    // NEW: Merge continuations before pruning
                    this.mergeCandidates();

                    this.pruneMapped();
                    await EditArea.load();
                    const area = this.trimToEditArea();
                    const kept = this.carryOver(previous);
                    const short = list.length - stats.added - stats.merged - stats.duplicate;
                    UI.notify(`Suggestions in view: ${list.length} open. ${previous.length} old refreshed (${kept} kept ticks/settings), +${stats.added} new, ${stats.merged} merged, ${stats.duplicate} already listed${short > 0 ? `, ${short} skipped (shorter than ${this.minLen()} m or already on a mapped road)` : ''}. Candidates: ${this.liveCount()}.${this.areaNote(area)}`,
                        stats.added || stats.merged ? 'ok' : 'info');
                    return stats.added + stats.merged;
                } catch (err) {
                    Log.e('importSuggestions', err);
                    UI.notify(`Import failed: ${err.message}`, 'err');
                    return 0;
                } finally {
                    this._pass = null;
                    State.scanning = false;
                    try {
                        await SuggestionLayer.end();
                    } catch (e) {
                        Log.w('suggestion layer end failed', e);
                    }
                    UI.setBusy(false);
                }
            }, // <-- This comma must be here to separate the methods inside the Candidates object

            splitByProtection(coords) {
                const buf = Settings.get('highLockBuffer');
                const search = buf + 10;
                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), search));
                if (!pool.length)
                    return [{
                            coords,
                            review: null,
                            origStart: null,
                            origEnd: null
                        }
                    ];
                const pts = Geo.densify(coords, 3);
                const keep = [];
                let review = null;
                for (const p of pts) {
                    let blocked = false;
                    for (const s of pool) {
                        const isHigh = s.lockRank > State.editorRank;
                        const isProt = NEVER_CONNECT.includes(s.roadType);
                        if (!isHigh && !isProt)
                            continue;
                        const r = Geo.nearestOnLine(p, s.coords);
                        if (!r)
                            continue;
                        if (r.dist <= search) {
                            blocked = true;
                            if (!review)
                                review = isProt ? `near ${roadTypeName(s.roadType)} #${s.id}` : `near ${lockLabel(s.lockRank)} #${s.id}`;
                            break;
                        }
                    }
                    keep.push({
                        p,
                        blocked
                    });
                }
                const bufferCells = Math.ceil(buf / 3);
                keep.forEach((k, i) => {
                    if (!k.blocked)
                        return;
                    for (let j = Math.max(0, i - bufferCells); j <= Math.min(keep.length - 1, i + bufferCells); j++)
                        keep[j].blocked = true;
                });

                const runs = [];
                let cur = [];
                let gapBefore = null;
                for (let i = 0; i < keep.length; i++) {
                    const k = keep[i];
                    if (k.blocked) {
                        if (cur.length >= 2) {
                            runs.push({
                                coords: Geo.simplify(cur.map((x) => x.p), 1),
                                review,
                                origStart: gapBefore,
                                origEnd: k.p
                            });
                        }
                        cur = [];
                        gapBefore = k.p;
                    } else
                        cur.push(k);
                }
                if (cur.length >= 2)
                    runs.push({
                        coords: Geo.simplify(cur.map((x) => x.p), 1),
                        review,
                        origStart: gapBefore,
                        origEnd: null
                    });
                return runs.length ? runs : [{
                        coords,
                        review,
                        origStart: null,
                        origEnd: null
                    }
                ];
            },

            absorb(coords, stats, wazeSegs) {
                const COVER = this._pass ? this._pass.cover : 12;
                const pts = Geo.densify(coords, 3);
                const candSegs = [];
                for (const c of State.candidates.values()) {
                    if (c.status !== 'Candidate' && c.status !== 'Drafted')
                        continue;
                    const cc = c.coords;
                    for (let i = 1; i < cc.length; i++)
                        candSegs.push([cc[i - 1], cc[i]]);
                }
                const CELL = COVER;
                const grid = new Map();
                for (const [a, b] of candSegs) {
                    const ref = a[1];
                    const ax = a[0] * 111320 * Math.cos(Geo.rad(ref)),
                    ay = a[1] * 110540;
                    const bx = b[0] * 111320 * Math.cos(Geo.rad(ref)),
                    by = b[1] * 110540;
                    const i0 = Math.floor(Math.min(ax, bx) / CELL),
                    i1 = Math.floor(Math.max(ax, bx) / CELL);
                    const j0 = Math.floor(Math.min(ay, by) / CELL),
                    j1 = Math.floor(Math.max(ay, by) / CELL);
                    for (let gi = i0; gi <= i1; gi++)
                        for (let gj = j0; gj <= j1; gj++) {
                            const k = `${gi},${gj}`;
                            let a2 = grid.get(k);
                            if (!a2) {
                                a2 = [];
                                grid.set(k, a2);
                            }
                            a2.push([ax, ay, bx, by]);
                        }
                }
                const covered = pts.map((p) => {
                    const ref = p[1];
                    const px = p[0] * 111320 * Math.cos(Geo.rad(ref)),
                    py = p[1] * 110540;
                    const gi = Math.floor(px / CELL),
                    gj = Math.floor(py / CELL);
                    const r2 = COVER * COVER;
                    for (let di = -1; di <= 1; di++)
                        for (let dj = -1; dj <= 1; dj++) {
                            const a = grid.get(`${gi + di},${gj + dj}`);
                            if (!a)
                                continue;
                            for (const [ax, ay, bx, by] of a) {
                                const dx = bx - ax,
                                dy = by - ay;
                                const l2 = dx * dx + dy * dy;
                                let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
                                t = t < 0 ? 0 : t > 1 ? 1 : t;
                                const ex = ax + t * dx - px,
                                ey = ay + t * dy - py;
                                if (ex * ex + ey * ey <= r2)
                                    return true;
                            }
                        }
                    return false;
                });
                if (covered.every(Boolean)) {
                    stats.duplicate++;
                    return;
                }

                const pool = wazeSegs && wazeSegs.length ? wazeSegs : WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), this.radiusFor() + 30));
                const cuts = Junctions.detect(coords, pool, this.radiusFor());
                const pieces = Junctions.split(coords, cuts);

                if (pieces.length > 1)
                    stats.split += pieces.length - 1;

                let anyPlaced = false;
                for (const piece of pieces) {
                    const sub = this._uncoveredRuns(piece.coords, covered, pts, coords, stats, piece);
                    for (const run of sub) {
                        const isProtected = this.splitByProtection(run.coords);
                        for (let ri = 0; ri < isProtected.length; ri++) {
                            const r = isProtected[ri];
                            const isFirst = ri === 0;
                            const isLast = ri === isProtected.length - 1;
                            const junctionInfo = {
                                jStart: isFirst && !!run.jStart,
                                jEnd: isLast && !!run.jEnd
                            };
                            const ok = this.place(r.coords, r.review, stats, r.origStart, r.origEnd, junctionInfo);
                            if (ok)
                                anyPlaced = true;
                        }
                    }
                }
            },

            _uncoveredRuns(pieceCoords, coveredPts, allPts, allCoords, stats, pieceJ) {
                const piecePts = Geo.densify(pieceCoords, 3);
                const KEY = 1e5;
                const cell = (lon, lat) => `${Math.round(lon * KEY)},${Math.round(lat * KEY)}`;
                const covMap = new Map();
                for (let i = 0; i < allPts.length; i++) {
                    const k = cell(allPts[i][0], allPts[i][1]);
                    if (!covMap.has(k))
                        covMap.set(k, coveredPts[i]);
                }
                const lookup = (p) => {
                    const lon0 = Math.round(p[0] * KEY),
                    lat0 = Math.round(p[1] * KEY);
                    for (let dx = -1; dx <= 1; dx++)
                        for (let dy = -1; dy <= 1; dy++) {
                            const v = covMap.get(`${lon0 + dx},${lat0 + dy}`);
                            if (v !== undefined)
                                return v;
                        }
                    return false;
                };
                const isCov = piecePts.map(lookup);
                const minLen = this.minLen();
                const out = [];
                let i = 0;
                while (i < piecePts.length) {
                    if (isCov[i]) {
                        i++;
                        continue;
                    }
                    let j = i;
                    while (j + 1 < piecePts.length && !isCov[j + 1])
                        j++;
                    const slice = piecePts.slice(Math.max(0, i - 1), Math.min(piecePts.length - 1, j + 1) + 1);
                    const simp = Geo.simplify(slice, 1);
                    if (Geo.length(simp) >= minLen) {
                        out.push({
                            coords: simp,
                            jStart: i === 0 && !!(pieceJ && pieceJ.jStart),
                            jEnd: j === piecePts.length - 1 && !!(pieceJ && pieceJ.jEnd)
                        });
                    }
                    i = j + 1;
                }
                return out;
            },

            place(piece, review, stats, origStart, origEnd, junctionInfo) {
                if (!piece || piece.length < 2)
                    return false;
                if (Geo.length(piece) < this.minLen())
                    return false;

                const live = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                for (const c of live) {
                    const cJ = {
                        jStart: !!c.jStart,
                        jEnd: !!c.jEnd
                    };
                    const pJ = {
                        jStart: !!(junctionInfo && junctionInfo.jStart),
                        jEnd: !!(junctionInfo && junctionInfo.jEnd)
                    };
                    const joined = this.tryJoinJunctionAware(piece, c.coords, 15, pJ, cJ);
                    if (joined) {
                        c.coords = matchFlow(joined, c.coords);
                        c.length = Geo.length(c.coords);
                        if (review)
                            c.review = review;
                        if (origStart)
                            c.origStart = origStart;
                        if (origEnd)
                            c.origEnd = origEnd;
                        const pJm = junctionInfo || {};
                        c.jStart = !!(c.jStart || pJm.jStart);
                        c.jEnd = !!(c.jEnd || pJm.jEnd);
                        this.restampSeams(c);
                        stats.merged++;
                        return true;
                    }
                }
                if (this.liveCount() >= Settings.get('maxCandidatesStorage')) {
                    stats.full++;
                    return false;
                }

                let coords = piece,
                os = origStart || null,
                oe = origEnd || null;
                let reversed = false;
                const reverse = () => {
                    coords = coords.slice().reverse();
                    const t = os;
                    os = oe;
                    oe = t;
                    reversed = !reversed;
                };

                const pool = WazeData.inBox(Geo.bboxPad(Geo.bbox(coords), ORIENT_REACH + 20));
                if (Chain.solve(coords, pool).flipped)
                    reverse();

                Log.d(`candidate placed: ${reversed ? 'reversed' : 'as-traced'}, ${coords.length} nodes, ${Math.round(Geo.length(coords))} m`);
                const id = nextId('C');
                const c = {
                    id,
                    coords,
                    length: Geo.length(coords),
                    selected: false,
                    status: 'Candidate',
                    connected: false,
                    source: this._importSource || 'streetview',
                    radius: this.radiusFor(),
                    review: review || null,
                    origStart: os,
                    origEnd: oe,
                    oneWay: false,
                    flowLocked: false,
                    jStart: !!(junctionInfo && junctionInfo.jStart),
                    jEnd: !!(junctionInfo && junctionInfo.jEnd),
                    seamStart: {
                        state: 'clean'
                    },
                    seamEnd: {
                        state: 'clean'
                    }
                };
                this.restampSeams(c, pool);
                State.candidates.set(id, c);
                stats.added++;
                return true;
            },

            restampSeams(c, pool) {
                const p = pool || WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), ORIENT_REACH + 20));
                c.seamStart = {
                    state: 'clean'
                };
                c.seamEnd = {
                    state: 'clean'
                };
                for (const b of Chain.boundary([c], p)) {
                    const terminalIsStart = b.which === 'start';
                    const point = terminalIsStart ? c.coords[0] : c.coords[c.coords.length - 1];
                    if (!this._nodeAt(c.coords, point, b.wantNode)) {
                        const seam = {
                            state: 'break-old-locked',
                            segId: b.segId,
                            segDir: b.segDir
                        };
                        if (terminalIsStart)
                            c.seamStart = seam;
                        else
                            c.seamEnd = seam;
                    }
                }
            },
            _nodeAt(coords, point, wantNode) {
                const dFirst = Geo.haversine(point, coords[0]);
                const dLast = Geo.haversine(point, coords[coords.length - 1]);
                const present = dFirst <= dLast ? 'A' : 'B';
                return present === wantNode;
            },

            tryJoinJunctionAware(a, b, m, pJ, cJ) {
                const ea = [a[0], a[a.length - 1]],
                eb = [b[0], b[b.length - 1]];
                const flagsA = [pJ.jStart, pJ.jEnd];
                const flagsB = [cJ.jStart, cJ.jEnd];
                let best = null;
                for (let i = 0; i < 2; i++)
                    for (let k = 0; k < 2; k++) {
                        if (flagsA[i] || flagsB[k] || !continues(a, i, b, k))
                            continue;
                        const d = Geo.haversine(ea[i], eb[k]);
                        if (d <= m && (!best || d < best.d))
                            best = {
                                d,
                                i,
                                k
                            };
                    }
                if (!best)
                    return null;
                const A = best.i === 1 ? a : a.slice().reverse();
                const B = best.k === 0 ? b : b.slice().reverse();
                return Geo.simplify([...A, ...(best.d < 1 ? B.slice(1) : B)], 1);
            },

            mergeCandidates() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                let mergedCount = 0;

                // Iterate backwards so we can delete safely
                for (let i = allCands.length - 1; i >= 0; i--) {
                    const c1 = allCands[i];
                    if (c1.status !== 'Candidate')
                        continue;

                    for (let j = i - 1; j >= 0; j--) {
                        const c2 = allCands[j];
                        if (c2.status !== 'Candidate')
                            continue;

                        // Check endpoints
                        const ends1 = [c1.coords[0], c1.coords[c1.coords.length - 1]];
                        const ends2 = [c2.coords[0], c2.coords[c2.coords.length - 1]];

                        let bestDist = Infinity;
                        let matchType = null;

                        for (let e1 = 0; e1 < 2; e1++) {
                            for (let e2 = 0; e2 < 2; e2++) {
                                const d = Geo.haversine(ends1[e1], ends2[e2]);
                                if (d < bestDist) {
                                    bestDist = d;
                                    matchType = {
                                        c1End: e1,
                                        c2End: e2
                                    };
                                }
                            }
                        }

                        // never join across a junction, or swallow a ticked candidate
                        const atJunction = matchType && ((matchType.c1End ? c1.jEnd : c1.jStart) || (matchType.c2End ? c2.jEnd : c2.jStart));
                        if (bestDist <= 15 && !atJunction && !c1.selected && !c2.selected) {
                            if (continues(c1.coords, matchType.c1End, c2.coords, matchType.c2End)) {
                                // Merge them
                                let coords1 = c1.coords.slice();
                                let coords2 = c2.coords.slice();
                                if (matchType.c1End === 0)
                                    coords1.reverse();
                                if (matchType.c2End === 1)
                                    coords2.reverse();

                                const jStart = !!(matchType.c1End ? c1.jStart : c1.jEnd);
                                const jEnd = !!(matchType.c2End ? c2.jStart : c2.jEnd);
                                c1.coords = deJerk(coords1.concat(coords2));
                                c1.jStart = jStart;
                                c1.jEnd = jEnd;
                                this.restampSeams(c1);
                                c1.length = Geo.length(c1.coords);
                                c1.source = (c1.source === 'streetview' || c2.source === 'streetview') ? 'streetview' : 'google';

                                State.candidates.delete(c2.id);
                                c2.status = 'Merged';
                                mergedCount++;
                            }
                        }
                    }
                }
                return mergedCount;
            },

            // True when 60%+ of the candidate lies on a road or draft, or a stretch of it runs alongside one.
            // Crossings, side roads and end-to-end continuations do not count.
            mostlyOnMapped(c) {
                const det = this.radiusFor(c);
                const pool = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(c.coords), det));
                if (!pool.length)
                    return false;
                const pts = Geo.densify(c.coords, 6);
                let n = 0;
                for (const p of pts)
                    if (WazeData.nearest(p, det, pool))
                        n++;
                if (pts.length > 0 && n / pts.length >= 0.6)
                    return true;
                return runsAlongRoad(Geo.densify(c.coords, 3), pool, det).some(Boolean);
            },
            // After a save: remove candidates that now lie on saved roads, ticked ones included.
            async dropMapped() {
                WazeData.invalidate();
                await WazeData.refresh(true);
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate' && c.selected && this.mostlyOnMapped(c))
                        c.selected = false;
                });
                const r = this.pruneMapped();
                Log.i(`road check after save: ${r.removed} candidate(s) removed, ${r.split} trimmed`);
                UI.changed();
            },
            pruneMapped() {
                const allCands = [...State.candidates.values()].filter(c => c.status === 'Candidate');
                if (!allCands.length)
                    return {
                        removed: 0,
                        split: 0,
                        unticked: []
                    };

                // A ticked candidate stays untouched unless it now overlaps a road or draft.
                // Then it is un-ticked so the editor can review what is left of it.
                const unticked = [];
                for (const c of allCands) {
                    if (c.selected && this.mostlyOnMapped(c)) {
                        c.selected = false;
                        unticked.push(c.id);
                    }
                }
                if (unticked.length)
                    Log.i(`overlap check: un-ticked ${unticked.join(', ')} (on a road or unsaved draft)`);

                let removed = 0;
                let split = 0;

                // ==========================================
                // B. Remove Duplicate Candidates
                // ==========================================
                const refLat = allCands[0].coords[0][1];
                const refLon = allCands[0].coords[0][0];
                // FIX #3: index returns the matched owner id directly; no inner O(n) loop.
                const index = buildRoadIndex(allCands.map(c => ({
                                coords: c.coords,
                                id: c.id
                            })), [refLon, refLat], 12);

                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const pts = Geo.densify(c.coords, 10);
                    const hitIds = new Map();
                    for (const p of pts) {
                        const id = index.nearMatch(p[0], p[1], Math.min(12, this.radiusFor(c)));
                        if (id && id !== c.id)
                            hitIds.set(id, (hitIds.get(id) || 0) + 1);
                    }
                    if (!hitIds.size)
                        continue;

                    // take the candidate we overlap most with
                    let dupId = null,
                    best = 0;
                    for (const [id, n] of hitIds) {
                        if (n > best) {
                            best = n;
                            dupId = allCands.find(x => x.id === id) || null;
                        }
                    }
                    if (!dupId)
                        continue;

                    if ((best / pts.length) >= 0.6) {
                        let shouldDelete = false;
                        if (c.source === 'google' && dupId.source === 'streetview')
                            shouldDelete = true;
                        else if (c.source === dupId.source && idNum(c.id) > idNum(dupId.id))
                            shouldDelete = true;

                        if (shouldDelete) {
                            State.candidates.delete(c.id);
                            removed++;
                            continue;
                        }
                    }
                }

                // ==========================================
                // C & D. Suppress Existing Roads & Partial Splitting
                // ==========================================
                for (const c of allCands) {
                    if (c.status !== 'Candidate')
                        continue;
                    if (c.selected) // NEW: never prune a ticked candidate
                        continue;

                    const det = this.radiusFor(c);
                    // Mapped roads and our own unsaved drafts. Candidates that only touch a draft
                    // (junction, continuation) survive, so later Convert clicks still work.
                    const combinedPool = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(c.coords), det));

                    if (!combinedPool.length)
                        continue;

                    const pts = Geo.densify(c.coords, 6);
                    let nearRoadCount = 0;
                    for (const p of pts) {
                        if (WazeData.nearest(p, det, combinedPool))
                            nearRoadCount++;
                    }

                    // 60% or more on a road = Delete
                    if (nearRoadCount / pts.length >= 0.6) {
                        State.candidates.delete(c.id);
                        removed++;
                        continue;
                    }

                    // Partial Split
                    const fine = Geo.densify(c.coords, 3);
                    const mappedPool = WazeData.inBox(Geo.bboxPad(Geo.bbox(c.coords), det));
                    const on = fine.map((p) => !!WazeData.nearest(p, 3, mappedPool));
                    // Also cut stretches that run alongside a mapped road inside the detection radius.
                    // Crossings and side roads leaving at an angle are not "alongside".
                    runsAlongRoad(fine, combinedPool, det).forEach((v, i) => {
                        if (v)
                            on[i] = true;
                    });

                    // Ignore stubs at ends
                    for (let i = 0; i < on.length; i++) {
                        if (Geo.haversine(fine[0], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }
                    for (let i = on.length - 1; i >= 0; i--) {
                        if (Geo.haversine(fine[fine.length - 1], fine[i]) <= 4)
                            on[i] = false;
                        else
                            break;
                    }

                    if (!on.some(Boolean))
                        continue; // Fully clean

                    const minLen = c.radius && c.radius < Settings.get('detectionRadius') ? Math.min(20, Settings.get('minCandidateLength')) : this.minLen();
                    const runs = [];
                    let cur = [];
                    for (let i = 0; i < fine.length; i++) {
                        if (on[i]) {
                            if (cur.length > 1)
                                runs.push(cur);
                            cur = [];
                        } else
                            cur.push(fine[i]);
                    }
                    if (cur.length > 1)
                        runs.push(cur);

                    const keep = runs.map(r => Geo.simplify(r, 1)).filter(r => Geo.length(r) >= minLen);

                    split++;
                    if (!keep.length) {
                        State.candidates.delete(c.id);
                        removed++;
                    } else {
                        c.coords = keep[0];
                        c.length = Geo.length(keep[0]);
                        c.origStart = c.origEnd = null;

                        for (let k = 1; k < keep.length; k++) {
                            const id = nextId('C');
                            State.candidates.set(id, {
                                ...c,
                                id,
                                coords: keep[k],
                                length: Geo.length(keep[k]),
                                selected: false,
                                jStart: false,
                                jEnd: false,
                                seamStart: {
                                    state: 'clean'
                                },
                                seamEnd: {
                                    state: 'clean'
                                }
                            });
                        }
                    }
                }

                return {
                    removed,
                    split,
                    unticked
                };
            },
            selected() {
                return [...State.candidates.values()].filter((c) => c.selected && c.status === 'Candidate');
            },
            selectAll(on) {
                State.candidates.forEach((c) => {
                    if (c.status === 'Candidate')
                        c.selected = !!on;
                });
            },

            flip(c, visited) {
                visited = visited || new Set();
                if (visited.has(c.id))
                    return;
                visited.add(c.id);
                c.coords = c.coords.slice().reverse();
                const t = c.origStart;
                c.origStart = c.origEnd;
                c.origEnd = t;
                const jt = c.jStart;
                c.jStart = !!c.jEnd;
                c.jEnd = !!jt;
                c.flowLocked = true;
                try {
                    this.restampSeams(c);
                } catch (e) {
                    Log.w('restamp after flip failed', e);
                }

                const links = Chain.links(c);
                for (const nb of links) {
                    if (nb.flowLocked)
                        continue;
                    if (visited.has(nb.id))
                        continue;
                    const near = (a, b) => Geo.haversine(a, b) <= 3;
                    const cEnds = [{
                            pt: c.coords[0],
                            j: !!c.jStart
                        }, {
                            pt: c.coords[c.coords.length - 1],
                            j: !!c.jEnd
                        }
                    ];
                    const nbEnds = [{
                            pt: nb.coords[0],
                            j: !!nb.jStart
                        }, {
                            pt: nb.coords[nb.coords.length - 1],
                            j: !!nb.jEnd
                        }
                    ];
                    const junctionSeam = cEnds.some((ce) =>
                            ce.j && nbEnds.some((ne) => ne.j && near(ce.pt, ne.pt)));
                    if (junctionSeam)
                        this.flip(nb, visited);
                }
            },
            toggleOneWay(c) {
                c.oneWay = !c.oneWay;
            },

            removeSelected() {
                const list = this.selected();
                list.forEach((c) => {
                    UI.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(c.id);
                });
                return list.length;
            },
            clear() {
                State.candidates.clear();
            }
        };
        /* ===== GENERATED SEGMENTS ===== */
        async function getSeg(id) {
            try {
                let s = sdk.DataModel.Segments.getById({
                    segmentId: id
                });
                if (isPromise(s))
                    s = await s;
                return s || null;
            } catch (e) {
                return null;
            }
        }
        async function editCount() {
            try {
                let n = sdk.Editing.getUnsavedChangesCount();
                if (isPromise(n))
                    n = await n;
                return typeof n === 'number' ? n : null;
            } catch (e) {
                return null;
            }
        }

        async function editingDraft() {
            try {
                let sel = sdk.Editing.getSelection();
                if (isPromise(sel))
                    sel = await sel;
                if (!sel || sel.objectType !== 'segment' || !Array.isArray(sel.ids))
                    return false;
                const mine = new Set();
                State.generated.forEach((g) => (g.allIds || []).forEach((i) => mine.add(i)));
                return sel.ids.some((i) => mine.has(i) || (typeof i === 'number' && i < 0));
            } catch (e) {
                return false;
            }
        }

        const Generated = {
            busy: false,
            _waiting: false,
            _run: null,
            _rt: null,
            visible() {
                return [...State.generated.values()].filter((g) => g.status !== 'Undone');
            },

            // NEW — drafts from this script still pending in WME
            unverifiedCount() {
                return [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length
                     && g.status !== 'Saved'
                     && g.status !== 'Undone'
                     && g.status !== 'Error')
                .length;
            },

            // NEW — true when Flow B is active AND the user still has unsaved drafts
            gated() {
                if (Settings.get('workflowMode') !== 'gated')
                    return false;
                if (!State.gatedUntilSaved)
                    return false;
                return this.unverifiedCount() > 0;
            },

            candSnapshot(c) {
                return {
                    id: c.id,
                    coords: c.coords,
                    length: c.length,
                    review: c.review || null,
                    origStart: c.origStart || null,
                    origEnd: c.origEnd || null,
                    oneWay: !!c.oneWay,
                    flowLocked: !!c.flowLocked,
                    jStart: !!c.jStart,
                    jEnd: !!c.jEnd,
                    radius: c.radius,
                    seamStart: c.seamStart || {
                        state: 'clean'
                    },
                    seamEnd: c.seamEnd || {
                        state: 'clean'
                    }
                };
            },
            restoreCandidate(snap) {
                if (!snap || !snap.coords)
                    return false;
                const live = State.candidates.get(snap.id);
                if (live && live.status === 'Candidate')
                    return false;
                const det = Candidates.radiusFor(snap);
                const segs = WazeData.occupiedInBox(Geo.bboxPad(Geo.bbox(snap.coords), det));
                if (segs.length) {
                    const pts = Geo.densify(snap.coords, 6);
                    if (pts.filter((p) => WazeData.nearest(p, det, segs)).length / pts.length >= 0.7)
                        return false;
                }
                State.candidates.set(snap.id, {
                    ...snap,
                    selected: false,
                    status: 'Candidate',
                    connected: false
                });
                return true;
            },

            async _panTo(coord, zoom) {
                const dist = async() => {
                    const c = await MapUtil.centerNow();
                    return c ? Geo.haversine([c.lon, c.lat], coord) : Infinity;
                };
                const alreadyThere = (await dist()) <= 50 && (await MapUtil.zoom()) === zoom;
                for (let attempt = 0; attempt < 2; attempt++) {
                    if (!alreadyThere || attempt > 0) {
                        const loaded = MapLoad.wait();
                        await MapUtil.focus(coord, zoom);
                        if (!(await loaded))
                            Log.d('no wme-map-data-loaded before timeout; verifying the map centre anyway');
                    }
                    await WazeData.refresh();
                    const d = await dist();
                    if (d <= 50) {
                        Log.i(`centre verified: ${Math.round(d)} m from target (attempt ${attempt + 1})`);
                        return {
                            ok: true,
                            dist: d
                        };
                    }
                    Log.w(`map centre is ${Math.round(d)} m from the target (attempt ${attempt + 1})`);
                }
                return {
                    ok: false,
                    dist: await dist()
                };
            },

            async relocate(row, tol = 2.5) {
                await WazeData.refresh();
                const mine = WazeData.all().filter((s) => {
                    if (row.segmentIds.includes(s.id))
                        return false;
                    const pts = Geo.densify(s.coords, 4);
                    return pts.filter((p) => {
                        const r = Geo.nearestOnLine(p, row.coords);
                        return r && r.dist <= tol;
                    }).length / pts.length >= 0.8;
                }).map((s) => s.id);
                if (mine.length) {
                    row.segmentIds = mine;
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                }
            },

            async pendingCount() {
                const own = [...State.generated.values()]
                .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                const wme = await editCount();
                return Math.max(own, wme === null ? 0 : wme);
            },

            _orderPicked(list, run) {
                const rest = list.filter((c) => !(run.skipped && run.skipped.has(c.id)));
                const ctr = run.savedCenter,
                ext = run.startExtent;
                if (!ctr)
                    return rest;
                const onScreen = (c) => !!ext && this._ptsInside(this._probePoints(c.coords), ext);
                const dist = (c) => {
                    const b = Geo.bbox(c.coords);
                    return Geo.haversine([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], [ctr.lon, ctr.lat]);
                };
                return rest.map((c) => ({
                        c,
                        v: onScreen(c) ? 0 : 1,
                        d: dist(c)
                    }))
                .sort((x, y) => x.v - y.v || x.d - y.d).map((x) => x.c);
            },

            _probePoints(coords) {
                return [coords[0], coords[Math.floor(coords.length / 2)], coords[coords.length - 1]];
            },
            _ptsInside(pts, ext) {
                if (!ext)
                    return false;
                const padLat = 10 / 110540;
                return pts.every((p) => p[0] >= ext[0] && p[0] <= ext[2] && p[1] >= ext[1] + padLat && p[1] <= ext[3] - padLat);
            },

            async _confirmTilesLoaded(first, mult = 1) {
                const settle = Math.min(20000, Math.max(500, Number(Settings.get('tileSettleMs')) || 1500) * mult);
                let probe = this._probePoints(first.coords);
                let why = 'timed out';

                if (!this._ptsInside(probe, await MapUtil.extent())) {
                    const zoom = (await MapUtil.zoom()) || 16;
                    const fb = Geo.bbox(first.coords);
                    const centre = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                    Log.i(`${first.id} is larger than the view: loading its ends first`);
                    for (const pt of[probe[0], probe[2], centre]) {
                        const loaded = MapLoad.wait({
                            timeoutMs: settle + 500,
                            quietMs: settle
                        });
                        await MapUtil.focus(pt, zoom);
                        await loaded;
                    }
                    probe = [probe[1]];
                }
                const t0 = Date.now();
                const limit = t0 + 8000 * mult + settle;
                while (Date.now() < limit) {
                    if (this._stop)
                        return {
                            ok: false,
                            why: 'stopped'
                        };
                    const ext = await MapUtil.extent();
                    if (!this._ptsInside(probe, ext)) {
                        why = 'the candidate is not inside the view';
                        await sleep(250);
                        continue;
                    }
                    const quietFor = Date.now() - Math.max(MapLoad.lastAt, t0);
                    if (quietFor >= settle) {
                        await WazeData.refresh(true);
                        const last = MapLoad.lastAt;
                        const ext2 = await MapUtil.extent();
                        if (last <= Math.max(0, Date.now() - settle) && this._ptsInside(probe, ext2)) {
                            return {
                                ok: true,
                                roads: WazeData.inBox(ext2).length
                            };
                        }
                    }
                    why = 'map data is still changing';
                    UI.setBusy(true, `Waiting for map data to settle (${Math.max(0, Math.ceil((settle - quietFor) / 100) / 10)} s quiet needed)...`);
                    await sleep(250);
                }
                Log.w(`tile check failed for ${first.id}: ${why}`);
                return {
                    ok: false,
                    why
                };
            },
            // What WME reports about editing right now (undefined = not available).
            async editState() {
                const read = async(name) => {
                    try {
                        let v = sdk.Editing[name]();
                        if (isPromise(v))
                            v = await v;
                        return v;
                    } catch (e) {
                        return undefined;
                    }
                };
                return {
                    editingAllowed: await read('isEditingAllowed'),
                    drawing: await read('isDrawingInProgress'),
                    selection: await read('getSelection'),
                    saveMode: await read('getCurrentSaveMode'),
                    practice: await read('isPracticeModeOn'),
                    snapshot: await read('isSnapshotModeOn'),
                    unsaved: await read('getUnsavedChangesCount')
                };
            },

            blockedReason(st) {
                if (st.drawing === true)
                    return 'a drawing is in progress in WME (finish it or press Esc)';
                if (st.snapshot === true)
                    return 'WME is in snapshot (live map) view';
                if (st.editingAllowed === false)
                    return 'WME says editing is not allowed right now';
                return null;
            },

            async convertSelected(isContinuation = false) {
                // NEW — Force reset: clear the busy/gated state immediately
                if (!isContinuation && Settings.get('forceResetConvert')) {
                    this.busy = false;
                    this._waiting = false;
                    State.gatedUntilSaved = false;
                    Settings.set('forceResetConvert', false);
                    UI.refresh();
                }

                if (this.busy || this._waiting)
                    return;

                // NEW — Flow B gate: refuse while unsaved drafts from a previous pass exist
                if (this.gated()) {
                    const n = this.unverifiedCount();
                    UI.notify(`Gated workflow: ${n} draft(s) from the previous pass are still unsaved. Save them in WME before converting again.`, 'warn');
                    UI.toast(`Save the ${n} pending draft(s) first.`, 'warn', 6000);
                    return;
                }

                let picked = Candidates.selected();
                if (!picked.length) {
                    UI.notify('Select candidate(s) first.', 'warn');
                    return;
                }

                const remindAt = Math.max(0, Number(Settings.get('maxPendingEdits')) || 0);

                if (!isContinuation) {
                    this._stop = false;
                    UI._checkpoint = null;
                    this._waiting = true;
                    try {
                        await WazeData.refresh(true);
                        // No full prune here: the safety net below un-ticks (and reports)
                        // anything lying on a mapped road or on one of our unsaved drafts.
                        picked = Candidates.selected();
                        if (!picked.length)
                            return;
                        {   // last safety net: never create a draft on top of a road that is already mapped (ticks are removed, nothing is deleted)
                            const onMapped = picked.filter((c) => Candidates.mostlyOnMapped(c));
                            if (onMapped.length) {
                                onMapped.forEach((c) => { c.selected = false; });
                                Log.i(`Convert: un-ticked ${onMapped.length} candidate(s) that lie on an already-mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                                UI.notify(`${onMapped.length} ticked candidate(s) are already on a road or unsaved draft and were un-ticked: ${onMapped.map((c) => c.id).join(', ')}.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        {   // drafts outside the editable area are rejected by WME
                            await EditArea.load();
                            const outside = picked.filter((c) => !EditArea.allows(c.coords));
                            if (outside.length) {
                                outside.forEach((c) => { c.selected = false; });
                                UI.notify(`${outside.length} ticked candidate(s) reach outside your editable area and were un-ticked: ${outside.map((c) => c.id).join(', ')}. Scan or Import again to trim them.`, 'warn');
                                UI.changed();
                                picked = Candidates.selected();
                                if (!picked.length)
                                    return;
                            }
                        }

                        const pending = await this.pendingCount();

                        const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                        const perClickCap = Math.min(50, Math.max(per, Number(Settings.get('maxConvertPerClick')) || per));
                        const autoBatch = true;

                        const toConvert = autoBatch
                             ? Math.min(picked.length, perClickCap)
                             : Math.min(picked.length, per);

                        const total = Math.ceil(toConvert / per);
                        const risk = remindAt > 0 && pending + toConvert >= remindAt;

                        const notes = [];
                        if (picked.length > perClickCap) {
                            notes.push(`You ticked ${picked.length}; the cap is ${perClickCap}. This click will attempt ${perClickCap}. ${picked.length - perClickCap} stay ticked for the next pass.`);
                        }
                        if (remindAt > 0) {
                            if (pending >= remindAt) {
                                if (!this._remindFired) {
                                    notes.push(`You have ${pending} unsaved edits in WME (reminder threshold: ${remindAt}). Align, connect and save the current drafts before adding more. This is a reminder only; Convert continues.`);
                                    this._remindFired = true;
                                }
                            } else
                                this._remindFired = false;
                        }
                        const pct = Math.max(0, Number(Settings.get('unverifiedSoftStopPct')) || 0);
                        if (pct > 0 && Settings.get('workflowMode') !== 'gated') { // NEW: skip in Gated mode
                            const unverified = [...State.generated.values()]
                            .filter((g) => g.segmentIds && g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error').length;
                            const thr = Math.ceil(perClickCap * pct / 100);
                            if (unverified >= thr) {
                                if (!this._unverFired) {
                                    notes.push(`${unverified} drafts from this script are still unsaved (reminder at ${thr}). Align and verify them, then Save, before converting more. This is a reminder only; Convert continues.`);
                                    this._unverFired = true;
                                }
                            } else
                                this._unverFired = false;
                        }
                        if (notes.length)
                            UI.checkpoint(notes);
                        const acked = !!Settings.get('responsibilityAcknowledged');
                        const preset = PRESETS.find((p) => p.key === Settings.get('roadPreset')) || PRESETS[0];
                        if (!acked) {
                            const go = await UI.confirmConvert({
                                count: toConvert,
                                ticked: picked.length,
                                per,
                                total,
                                roadLabel: preset.label,
                                limit: remindAt,
                                risk,
                                acked,
                                autoBatch
                            });
                            if (!go) {
                                UI.notify('Conversion cancelled. Nothing was created.', 'info');
                                return;
                            }
                        } else {
                            const stay = picked.length - toConvert;
                            const summary = `Converting ${toConvert} of ${picked.length} ticked as ${preset.label}${stay > 0 ? ` (${stay} stay ticked for the next pass)` : ''}. Nothing is saved until you press WME Save.`;
                            UI.notify(summary, 'info');
                            UI.toast(summary, 'info', 5000);
                        }
                        this._runCreated = 0;
                        this._run = {
                            total: autoBatch ? total : 1,
                            n: 0,
                            clickBudget: toConvert,
                            convertedThisClick: 0,
                            savedCenter: await MapUtil.centerNow(),
                            savedZoom: await MapUtil.zoom(),
                            startExtent: await MapUtil.extent(),
                            skipped: new Set(),
                            tilesConfirmed: false, // NEW: confirm tiles once per click
                            confirmedExtent: null // NEW: the extent we confirmed for
                        };
                    } finally {
                        this._waiting = false;
                    }
                }
                if (!this._run)
                    this._run = {
                        total: 1,
                        n: 0,
                        savedCenter: null,
                        savedZoom: null,
                        skipped: new Set()
                    };
                const run = this._run;
                run.n++;
                if (!run.skipped)
                    run.skipped = new Set();
                picked = this._orderPicked(picked, run);

                const per = Math.max(1, Settings.get('maxDraftCreationBatch'));
                let batch;
                if (run.clickBudget === undefined || run.clickBudget === null) {
                    batch = picked.slice(0, per);
                } else {
                    const remainingBudget = Math.max(0, run.clickBudget - (run.convertedThisClick || 0));
                    batch = picked.slice(0, Math.min(per, remainingBudget));
                }

                const lbl = () => `Batch ${run.n} (${this._runCreated || 0} created, ${Candidates.selected().filter((x) => !run.skipped.has(x.id)).length} left)`;
                const restoreView = async() => {
                    if (run.savedCenter && run.savedZoom) {
                        try {
                            await sdk.Map.setMapCenter({
                                lonLat: run.savedCenter,
                                zoomLevel: run.savedZoom
                            });
                        } catch (err) {
                            Log.w('restore view failed', err);
                        }
                    }
                    this._run = null;
                };

                const viewMoved = async() => {
                    if (!run.savedCenter)
                        return false;
                    const c = await MapUtil.centerNow();
                    const z = await MapUtil.zoom();
                    if (!c)
                        return true;
                    return Geo.haversine([c.lon, c.lat], [run.savedCenter.lon, run.savedCenter.lat]) > 20 || (!!run.savedZoom && z !== run.savedZoom);
                };
                const skippedNote = () => (run.skipped.size
                     ? ` ${run.skipped.size} skipped because WME had not finished loading the map around them (${[...run.skipped].join(', ')}); they stay ticked, so press Convert again.`
                     : '');
                const finishNow = async(lead) => {
                    if (await viewMoved()) {
                        UI.setBusy(true, 'Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    UI.setBusy(false);

                    // NEW — Flow B: gate Convert after a partial pass that still created something
                    if (Settings.get('workflowMode') === 'gated' && (this._runCreated || 0) > 0) {
                        State.gatedUntilSaved = true;
                    }

                    UI.notify(`${lead}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, run.skipped.size ? 'warn' : 'ok');
                    UI.toast(`${lead}${skippedNote()}`, run.skipped.size ? 'warn' : 'ok');
                    UI.changed();
                };
                const skipAndContinue = async(cand, why) => {
                    run.skipped.add(cand.id);
                    Log.w(`skipping ${cand.id}: ${why}`);
                    UI.setBusy(false);
                    const left = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetLeft = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    if (left > 0 && budgetLeft > 0)
                        return this.convertSelected(true);
                    return finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                };

                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!batch.length) {
                    await finishNow(`${this._runCreated || 0} draft segment(s) created.`);
                    return;
                }

                const firstCand = batch[0];
                const fb = Geo.bbox(firstCand.coords);
                const centerCoord = [(fb[0] + fb[2]) / 2, (fb[1] + fb[3]) / 2];
                let pan;
                this._waiting = true;
                try {
                    const ext0 = await MapUtil.extent();
                    const z0 = await MapUtil.zoom();
                    if (z0 !== null && z0 >= Settings.get('convertZoom') && this._ptsInside(this._probePoints(firstCand.coords), ext0)) {
                        pan = {
                            ok: true,
                            dist: 0,
                            stayed: true
                        };
                    } else {
                        UI.setBusy(true, `Panning to ${firstCand.id} (${lbl()})...`);
                        pan = await this._panTo(centerCoord, Math.max(10, Number(Settings.get('convertZoom')) || 14));
                    }
                } finally {
                    this._waiting = false;
                }
                if (!pan.ok)
                    return skipAndContinue(firstCand, `the map did not centre on it (off by ${Math.round(pan.dist)} m)`);

                let tiles;
                // FIX #1: only confirm tiles when the map hasn't been confirmed yet this click,
                // or when the current batch isn't fully inside the confirmed extent.
                const extNow = await MapUtil.extent();
                const batchInsideConfirmed =
                    run.tilesConfirmed &&
                    run.confirmedExtent &&
                    batch.every((c) => this._ptsInside(this._probePoints(c.coords), run.confirmedExtent));

                if (batchInsideConfirmed) {
                    // Trusted: same extent, no map move, no re-check needed.
                    // If a user ever complains about drafts appearing out of view during
                    // a multi-batch run, add a fast `_confirmTilesLoaded(firstCand, 0.3)` here.
                    tiles = {
                        ok: true,
                        roads: WazeData.inBox(extNow).length,
                        cached: true
                    };
                    Log.d(`${lbl()}: reusing previous tile confirmation (map not moved)`);
                } else {
                    this._waiting = true;
                    try {
                        UI.setBusy(true, `${lbl()}: waiting for map tiles to finish loading...`);
                        tiles = await this._confirmTilesLoaded(firstCand);
                        if (!tiles.ok) {
                            UI.setBusy(true, `${lbl()}: tiles still loading, waiting longer...`);
                            tiles = await this._confirmTilesLoaded(firstCand, 2);
                        }
                    } finally {
                        this._waiting = false;
                    }
                    if (tiles.ok) {
                        run.tilesConfirmed = true;
                        run.confirmedExtent = extNow;
                    }
                }
                if (this._stop) {
                    this._stop = false;
                    UI.setConverting(false);
                    return finishNow(`Stopped by you. ${this._runCreated || 0} draft segment(s) created.`);
                }
                if (!tiles.ok)
                    return skipAndContinue(firstCand, `tiles not confirmed (${tiles.why})`);
                if (!tiles.cached)
                    Log.i(`tiles confirmed loaded (${tiles.roads} roads in view)`); {
                    const ext = await MapUtil.extent();
                    const fits = (c) => this._ptsInside(this._probePoints(c.coords), ext);
                    const keep = batch.filter((c, i) => i === 0 || fits(c));
                    if (keep.length && keep.length < batch.length) {
                        Log.i(`batch trimmed to ${keep.length}/${batch.length} candidates inside the loaded view`);
                        batch = keep;
                        // FIX #1b: a trim means a candidate was outside the confirmed extent;
                        // the next sub-batch must re-confirm rather than reuse a stale extent.
                        run.tilesConfirmed = false;
                        run.confirmedExtent = null;
                    }
                }

                {   // roads near this batch are loaded now: drop any candidate that turns out to be on a mapped road
                    await WazeData.refresh(true);
                    const onMapped = batch.filter((c) => Candidates.mostlyOnMapped(c));
                    if (onMapped.length) {
                        onMapped.forEach((c) => { c.selected = false; });
                        Log.i(`${lbl()}: skipped ${onMapped.length} candidate(s) already on a mapped road: ${onMapped.map((c) => c.id).join(', ')}`);
                        UI.changed();
                        batch = batch.filter((c) => !onMapped.includes(c));
                        if (!batch.length)
                            return skipAndContinue(firstCand, 'it is already on a mapped road');
                    }
                }

                const rt = await Settings.roadTypeFor(Settings.get('roadPreset'));
                {
                    const st = await this.editState();
                    const why = this.blockedReason(st);
                    if (why) {
                        Log.w(`Convert stopped: ${why}`, st);
                        return finishNow(`${this._runCreated || 0} draft segment(s) created. Stopped because ${why}. Candidates stay ticked.`);
                    }
                }
                let userStop = false,
                created = 0,
                failed = 0,
                consecFail = 0,
                rejected = 0,
                stoppedAt = null,
                hitLimit = false;
                const madeRows = [];

                this.busy = true;
                UI.setBusy(true, `${lbl()}: converting ${batch.length} candidate(s)...`);
                try {
                    for (const [bi, c] of batch.entries()) {
                        if (this._stop) {
                            userStop = true;
                            break;
                        }
                        run.convertedThisClick = (run.convertedThisClick || 0) + 1; // NEW: per-candidate, not per-segment

                        const before = await editCount();
                        const pendingNow = await this.pendingCount();

                        UI.setBusy(true, `${lbl()}: converting ${c.id} (${bi + 1}/${batch.length}), unsaved edits ${pendingNow}...`);

                        const coords = shapeLine(c.coords, traceOpts());
                        let segmentId;
                        const add = async() => {
                            let sid = sdk.DataModel.Segments.addSegment({
                                geometry: {
                                    type: 'LineString',
                                    coordinates: coords
                                },
                                roadType: rt
                            });
                            if (isPromise(sid))
                                sid = await sid;
                            return sid;
                        };
                        try {
                            try {
                                segmentId = await add();
                            } catch (first) {
                                if (!first || first.name !== 'InvalidStateError')
                                    throw first;
                                // one retry with nothing selected
                                Log.w(`addSegment refused ${c.id}; clearing the selection and retrying once`, await this.editState());
                                try {
                                    let cs = sdk.Editing.clearSelection();
                                    if (isPromise(cs))
                                        await cs;
                                } catch (e) { /* not available */ }
                                await sleep(800);
                                segmentId = await add();
                                Log.i(`${c.id}: created on the retry after clearing the selection`);
                            }
                        } catch (err) {
                            const st = await this.editState();
                            const ext = await MapUtil.extent();
                            Log.e('addSegment failed', c.id, `${err && err.name}: ${(err && err.message) || 'no message'}`, {
                                ...st,
                                zoom: await MapUtil.zoom(),
                                metres: Math.round(Geo.length(coords)),
                                nodes: coords.length,
                                wholeLineInView: this._ptsInside(coords, ext),
                                insideEditableArea: EditArea.polys ? EditArea.allows(coords) : 'unknown'
                            });
                            failed++;
                            if (this.blockedReason(st)) { // not the candidate's fault: leave it ticked
                                stoppedAt = c;
                                break;
                            }
                            consecFail++;
                            run.failStreak = (run.failStreak || 0) + 1;
                            c.review = `WME refused to create this draft (${(err && (err.message || err.name)) || 'unknown'})`;
                            c.selected = false;
                            if (consecFail >= 3 || run.failStreak >= 3) {
                                stoppedAt = c;
                                break;
                            }
                            continue;
                        }
                        run.failStreak = 0;
                        consecFail = 0;

                        if (c.oneWay) {
                            try {
                                let dr = sdk.DataModel.Segments.updateSegment({
                                    segmentId,
                                    direction: 'A_TO_B'
                                });
                                if (isPromise(dr))
                                    await dr;
                            } catch (derr) {
                                Log.w(`could not set one-way on #${segmentId}: ${derr.message}`);
                            }
                        }

                        const row = {
                            id: nextId('S'),
                            candId: c.id,
                            cand: this.candSnapshot(c),
                            segmentId,
                            segmentIds: [segmentId],
                            allIds: [segmentId],
                            coords,
                            status: c.review ? 'Needs Manual Review' : 'OK',
                            review: c.review || null,
                            errors: [],
                            selected: false,
                            saved: false,
                            seq: ++State.counters.seq,
                            countBefore: before,
                            countAfter: null
                        };
                        State.generated.set(row.id, row);
                        madeRows.push({
                            c,
                            row
                        });
                        c.status = 'Drafted';
                        c.selected = false;
                        created++;
                        // run.convertedThisClick = (run.convertedThisClick || 0) + 1;   // REMOVED: counted above
                        row.segmentId = row.segmentIds[0] || segmentId;
                        row.countAfter = await editCount();
                        await sleep(Settings.get('convertDelayMs'));
                    }
                } finally {
                    this.busy = false;
                    UI.setBusy(false);
                }

                if (madeRows.length) {
                    await sleep(1500);
                    for (const { c, row } of madeRows) {
                            let gone = !(await getSeg(row.segmentId));
                            if (gone) {
                                await sleep(500);
                                gone = !(await getSeg(row.segmentId));
                            }
                            if (!gone)
                                continue;
                            State.generated.delete(row.id);
                            c.status = 'Candidate';
                            c.selected = false;
                            c.review = 'WME rejected this draft';
                            created--;
                            rejected++;
                            run.convertedThisClick = Math.max(0, (run.convertedThisClick || 1) - 1);
                            Log.w(`WME dropped the draft for ${c.id}; it is back in the list, unticked`);
                        }
                    }
                    WazeData.invalidate();
                    await WazeData.refresh(true);
                    await this.validate();
                    const after = Candidates.pruneMapped();
                    if (after.removed || after.split || after.unticked.length)
                        Log.i(`${lbl()}: after drafting, ${after.removed} candidate(s) removed, ${after.split} trimmed, ${after.unticked.length} un-ticked`);
                    UI.changed();
                    this._runCreated = (this._runCreated || 0) + created;

                    const remainingCount = Candidates.selected().filter((x) => !run.skipped.has(x.id)).length;
                    const budgetRemaining = (run.clickBudget ?? Infinity) - (run.convertedThisClick ?? 0);
                    const more = remainingCount > 0
                         && !stoppedAt && !hitLimit && !userStop
                         && budgetRemaining > 0;

                    let message = (run.n > 1 || more)
                     ? `${this._runCreated} draft segment(s) created so far (batch ${run.n}: ${created}).`
                     : `${created} draft segment(s) created.`;
                    if (userStop) {
                        message += ' Stopped by you.';
                        this._stop = false;
                        UI.setConverting(false);
                    }
                    if (after.unticked.length)
                        message += ` ${after.unticked.join(', ')} overlapped a road or draft: un-ticked and trimmed or removed.`;
                    if (failed)
                        message += ` ${failed} refused.`;
                    if (rejected)
                        message += ` ${rejected} dropped by WME (not allowed at that spot); they are back in the list with a review tag.`;
                    if (stoppedAt) {
                        const stoppedIdx = batch.indexOf(stoppedAt);
                        const notAttempted = stoppedIdx >= 0 ? batch.length - stoppedIdx - 1 : 0;
                        message += ` Stopped at ${stoppedAt.id}.`;
                        if (notAttempted > 0)
                            message += ` ${notAttempted} not attempted, still ticked for retry.`;
                    }
                    if (more)
                        message += ` ${remainingCount} left, continuing...`;
                    else if (remainingCount > 0)
                        message += ` ${remainingCount} still ticked.`;

                    if (more) {
                        UI.notify(message, 'warn');
                        UI.changed();
                        const pause = Math.max(0, Settings.get('batchPauseMs') || 0);
                        UI.setBusy(true, `${lbl()} done. Next batch in ${(pause / 1000).toFixed(1)} s...`);
                        await sleep(pause);
                        UI.setBusy(false);
                        return this.convertSelected(true);
                    }

                    if (await viewMoved()) {
                        UI.setBusy(true, 'Last draft created. Returning to your starting view in 2 s...');
                        await sleep(FINAL_VIEW_PAUSE_MS);
                    }
                    UI.setBusy(true, 'Restoring map view...');
                    await restoreView();
                    await sleep(300);
                    UI.setBusy(false);
                    UI.notify(`${message}${skippedNote()} Map view restored. Review and align each draft, then press WME's Save. Nothing has been saved yet.`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');
                    UI.toast(`${message}${skippedNote()}`, (failed || remainingCount > 0 || hitLimit || run.skipped.size) ? 'warn' : 'ok');

                    // NEW — Flow B: gate Convert after any successful pass
                    if (Settings.get('workflowMode') === 'gated' && created > 0) {
                        State.gatedUntilSaved = true;
                    }
                    UI.changed();
                },

                async remove(rows) {
                    if (this.busy) {
                        Log.w('remove: blocked because this.busy is true');
                        return {
                            undone: 0,
                            listed: 0,
                            refused: 'Busy, try again in a moment.'
                        };
                    }
                    this.busy = true;
                    const res = {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    try {
                        await this.reconcile(true);
                        const listOnly = rows.filter((r) => !r.segmentIds.length || r.status === 'Saved' || r.status === 'Error');
                        listOnly.forEach((r) => {
                            State.generated.delete(r.id);
                            res.listed++;
                        });

                        // Expand: if user ticks an older segment, undo it AND every newer one,
                        // because WME's undo stack only works newest-first.
                        const requested = new Set(
                                rows.filter((r) => !listOnly.includes(r) && State.generated.has(r.id)).map((r) => r.id));
                        const allUnsaved = [...State.generated.values()]
                        .filter((g) => g.segmentIds.length && g.status !== 'Saved' && g.status !== 'Undone' && g.status !== 'Error')
                        .sort((a, b) => b.seq - a.seq);
                        const toUndo = [];
                        if (requested.size > 0) {
                            let inRange = false;
                            for (const g of allUnsaved) {
                                if (requested.has(g.id))
                                    inRange = true;
                                if (inRange)
                                    toUndo.push(g);
                            }
                            toUndo.sort((a, b) => b.seq - a.seq);
                        }

                        for (const row of toUndo) {
                            if (!State.generated.has(row.id))
                                continue;
                            const now = await editCount();
                            if (now === null || row.countAfter === null) {
                                res.refused = 'WME did not report its pending-edit count, so I cannot prove nothing else would be undone. Use Ctrl+Z in WME.';
                                break;
                            }
                            if (now !== row.countAfter) {
                                res.refused = `Other edits were made after ${row.id} (WME has ${now} pending, expected ${row.countAfter}). Undo them with Ctrl+Z in WME first.`;
                                break;
                            }
                            const floor = row.countBefore;
                            let tries = 0;
                            const stillThere = async() => {
                                for (const id of row.allIds)
                                    if (await getSeg(id))
                                        return true;
                                return false;
                            };
                            while ((await stillThere()) && tries++ < 8) {
                                const c = await editCount();
                                if (c !== null && floor !== null && c <= floor)
                                    break;
                                let r = sdk.Editing.undo();
                                if (isPromise(r))
                                    await r;
                                await sleep(120);
                            }
                            if (await stillThere()) {
                                res.refused = `Could not undo ${row.id} cleanly; nothing more was changed. Use Ctrl+Z in WME.`;
                                break;
                            }
                            row.status = 'Undone';
                            row.segmentIds = [];
                            row.selected = false;
                            UI.trashCandidate(row.cand);
                            res.undone++;
                        }
                        WazeData.invalidate();
                        await WazeData.refresh(true);
                    } finally {
                        this.busy = false;
                    }
                    return res;
                },

                async removeOne(g) {
                    if (this.busy)
                        return {
                            ok: false,
                            msg: 'Busy, try again in a moment.'
                        };
                    const ids = (g.segmentIds || []).slice();
                    const unsaved = ids.filter((id) => typeof id === 'number' && id < 0);

                    // Nothing to undo: saved roads, error rows, or rows with no live segment IDs.
                    if (g.status === 'Saved' || g.status === 'Error' || !unsaved.length) {
                        State.generated.delete(g.id);
                        return {
                            ok: true,
                            listed: true
                        };
                    }

                    // Same guarded undo path as the panel's Remove button:
                    // verifies WME's pending-edit count, undoes newest-first,
                    // and only marks the row Undone once the segment is gone.
                    const res = await this.remove([g]);
                    if (res.undone)
                        return {
                            ok: true
                        };
                    return {
                        ok: false,
                        msg: res.refused || 'WME would not undo this draft. Select it in WME and press Ctrl+Z.'
                    };
                },
                async reconcile(quiet) {
                    if (this.busy && !quiet) {
                        this.again = true;
                        return;
                    }
                    let changed = false,
                    recheck = false;
                    await WazeData.refresh();
                    for (const row of[...State.generated.values()]) {
                        if (row.status === 'Error' || !row.allIds)
                            continue;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            continue;
                        }
                        const present = [];
                        for (const id of row.allIds)
                            if (await getSeg(id))
                                present.push(id);
                        if (row.status === 'Undone') {
                            if (present.length) {
                                row.segmentIds = present;
                                row.status = row.review ? 'Needs Manual Review' : 'OK';
                                changed = true;
                                const c = State.candidates.get(row.candId);
                                if (c)
                                    c.status = 'Drafted';
                                Log.i(`${row.id} came back (Redo)`);
                            }
                            continue;
                        }
                        if (present.length) {
                            row._absentSince = null;
                            if (present.join() !== row.segmentIds.join()) {
                                row.segmentIds = present;
                                row.segmentId = present[0];
                                changed = true;
                            }
                            continue;
                        }
                        const pts = Geo.densify(row.coords, 4);
                        const covered = pts.filter((p) => WazeData.nearest(p, 8)).length / pts.length >= 0.8;
                        if (row.saved) {
                            State.generated.delete(row.id);
                            changed = true;
                            Log.i(`${row.id} is now a saved road, removed from the list`);
                            continue;
                        }
                        if (covered) {
                            await this.relocate(row, 8);
                            if (row.segmentIds.length) {
                                row.segmentId = row.segmentIds[0];
                                changed = true;
                                Log.i(`${row.id} follows its edited segment(s): ${row.segmentIds.join(',')}`);
                            }
                            continue;
                        }
                        if (await this.adoptEdited(row)) {
                            row._absentSince = null;
                            changed = true;
                            continue;
                        }
                        if (!row._absentSince) {
                            row._absentSince = Date.now();
                            recheck = true;
                            continue;
                        }
                        if (Date.now() - row._absentSince < 1000) {
                            recheck = true;
                            continue;
                        }
                        row._absentSince = null;
                        row.status = 'Undone';
                        row.segmentIds = [];
                        row.selected = false;
                        changed = true;
                        if (this.restoreCandidate(row.cand))
                            UI.notify(`${row.id} was undone in WME: candidate ${row.cand.id} is back in the list.`, 'ok');
                    }
                    if (changed)
                        UI.changed();
                    if (recheck)
                        setTimeout(() => this.reconcile().catch(() => {}), 1200);
                    if (this.again) {
                        this.again = false;
                        setTimeout(() => this.reconcile().catch(() => {}), 200);
                    }
                },

                async adoptEdited(row) {
                    await WazeData.refresh(true);
                    const claimed = new Set();
                    State.generated.forEach((g) => {
                        if (g !== row && g.allIds)
                            g.allIds.forEach((i) => claimed.add(i));
                    });
                    const rowPts = Geo.densify(row.coords, 6);
                    const mine = WazeData.all().filter((sg) => {
                        if (typeof sg.id !== 'number' || sg.id >= 0)
                            return false;
                        if (!claimed.has(sg.id)) {
                            const pts = Geo.densify(sg.coords, 6);
                            return pts.filter((p) => {
                                const r = Geo.nearestOnLine(p, row.coords);
                                return r && r.dist <= 40;
                            }).length / pts.length >= 0.6;
                        }
                        return rowPts.filter((p) => {
                            const r = Geo.nearestOnLine(p, sg.coords);
                            return r && r.dist <= 12;
                        }).length / rowPts.length >= 0.85;
                    }).map((sg) => sg.id);
                    if (!mine.length)
                        return false;
                    row.segmentIds = mine;
                    row.segmentId = mine[0];
                    mine.forEach((i) => {
                        if (!row.allIds.includes(i))
                            row.allIds.push(i);
                    });
                    Log.d(`${row.id} follows its edited segment(s): ${mine.join(',')}`);
                    return true;
                },

                scheduleReconcile() {
                    if (![...State.generated.values()].some((g) => g.allIds && g.allIds.length))
                        return;
                    clearTimeout(this._rt);
                    this._rt = setTimeout(() => this.reconcile().catch((e) => Log.e('reconcile', e)), 300);
                },

                purgeUndone() {
                    let n = 0;
                    [...State.generated.values()].forEach((g) => {
                        if (g.status === 'Undone') {
                            State.generated.delete(g.id);
                            n++;
                        }
                    });
                    if (n)
                        Log.i(`purged ${n} undone row(s)`);
                },

                onSaved(ok) {
                    if (!ok)
                        return;
                    State.gatedUntilSaved = false; // NEW — Flow B gate lifts on save
                    UI._checkpoint = null;
                    UI.toast('Saved. Generated segments are now normal roads.', 'ok');
                    const savedCandIds = new Set();
                    State.generated.forEach((g, key) => {
                        if (g.segmentIds.length) {
                            if (g.candId)
                                savedCandIds.add(g.candId);
                            State.generated.delete(key);
                        }
                    });
                    savedCandIds.forEach((id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Drafted')
                            State.candidates.delete(id);
                    });
                    const owned = new Set([...State.generated.values()].map((g) => g.candId));
                    State.candidates.forEach((c, id) => {
                        if (c.status === 'Drafted' && !owned.has(id))
                            State.candidates.delete(id);
                    });
                    UI.notify('Saved. The generated segments are now normal roads.', 'ok');
                    UI.changed();
                    setTimeout(() => this.reconcile().catch(() => {}), 800);
                    setTimeout(() => Candidates.dropMapped().catch((e) => Log.w('post-save road check failed', e)), 1500);
                },

                onIdsChanged(list) {
                    let n = 0;
                    for (const ch of list) {
                        if (!ch || ch.oldID === undefined || ch.newID === undefined)
                            continue;
                        State.generated.forEach((g) => {
                            const i = g.segmentIds.indexOf(ch.oldID);
                            if (i >= 0) {
                                g.segmentIds[i] = ch.newID;
                                g.segmentId = g.segmentIds[0];
                                n++;
                            }
                            if (g.allIds.includes(ch.oldID) && !g.allIds.includes(ch.newID))
                                g.allIds.push(ch.newID);
                        });
                    }
                    if (n) {
                        Log.i(`ids updated after save: ${n}`);
                        UI.changed();
                    }
                },

                async validate() {
                    for (const g of State.generated.values()) {
                        if (g.status === 'Undone' || g.status === 'Error' || g.status === 'Saved' || !g.segmentIds.length)
                            continue;
                        g.errors = [];
                        g.notes = [];
                        let external = false,
                        bad = false;
                        const own = new Set(g.segmentIds);
                        for (const id of g.segmentIds) {
                            const seg = await getSeg(id);
                            if (!seg || !seg.geometry || !seg.geometry.coordinates || seg.geometry.coordinates.length < 2) {
                                bad = true;
                                continue;
                            }
                            if (lockOf(seg) > State.editorRank)
                                g.errors.push(`Locked ${lockLabel(lockOf(seg))} (you ${lockLabel(State.editorRank)})`);
                            for (const rev of[false, true]) {
                                try {
                                    let cs = sdk.DataModel.Segments.getConnectedSegments({
                                        segmentId: id,
                                        reverseDirection: rev
                                    });
                                    if (isPromise(cs))
                                        cs = await cs;
                                    if ((cs || []).some((s) => !own.has(s.id)))
                                        external = true;
                                } catch (e) { /* not available */
                                }
                            }
                        }
                        if (bad)
                            g.errors.push('Segment not found in model');
                        if (!external)
                            g.notes.push('Not connected yet (connect, or confirm a dead end)');
                        g.status = g.errors.length ? 'Warning' : (g.review ? 'Needs Manual Review' : 'OK');
                    }
                },

                async zoomTo(g) {
                    let m = null;
                    if (g.coords && g.coords.length)
                        m = g.coords[Math.floor(g.coords.length / 2)];
                    else if (g.segmentIds && g.segmentIds[0]) {
                        const seg = await getSeg(g.segmentIds[0]);
                        if (seg && seg.geometry) {
                            const cs = seg.geometry.coordinates;
                            m = cs[Math.floor(cs.length / 2)];
                        }
                    }
                    if (m)
                        await MapUtil.focus(m);
                    else
                        UI.notify('Cannot find this segment on the map.', 'warn');
                },
                async select(g) {
                    if (!g.segmentIds.length)
                        return;
                    try {
                        await sdk.Editing.setSelection({
                            selection: {
                                ids: g.segmentIds,
                                objectType: 'segment'
                            }
                        });
                    } catch (err) {
                        Log.e('setSelection failed', err);
                    }
                }
            };
            /* ===== THEME (day / dark) ===== */
            // Colours are CSS variables on .svra elements; switching theme only changes their data-svra-theme attribute.
            const Theme = {
                media: window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null,
                watching: false,
                isDark() {
                    const mode = Settings.get('theme');
                    if (mode === 'dark')
                        return true;
                    if (mode === 'day')
                        return false;
                    if (mode === 'time') {
                        const now = new Date().getHours(),
                        a = Settings.get('darkFrom'),
                        b = Settings.get('darkTo');
                        return a < b ? now >= a && now < b : a > b && (now >= a || now < b); // the second form runs past midnight
                    }
                    // auto: WME's own theme (or a dark-mode script) wins; otherwise follow the device
                    const wz = document.documentElement.getAttribute('wz-theme') || (document.body && document.body.getAttribute('wz-theme'));
                    if (wz === 'dark' || wz === 'light')
                        return wz === 'dark';
                    return !!(this.media && this.media.matches);
                },
                name() {
                    return this.isDark() ? 'dark' : 'day';
                },
                apply() {
                    const name = Theme.name();
                    document.querySelectorAll('.svra').forEach((el) => {
                        el.dataset.svraTheme = name;
                    });
                    if (UI.pane)
                        UI.pane.dataset.svraTheme = name;
                },
                watch() {
                    if (this.watching)
                        return;
                    this.watching = true;
                    if (this.media && this.media.addEventListener)
                        this.media.addEventListener('change', () => this.apply());
                    const observer = new MutationObserver(() => this.apply());
                    [document.documentElement, document.body].forEach((el) => observer.observe(el, {
                            attributes: true,
                            attributeFilter: ['wz-theme']
                        }));
                    setInterval(() => this.apply(), 60000); // for the "by time of day" choice
                    document.addEventListener('visibilitychange', () => {
                        if (!document.hidden)
                            this.apply();
                    });
                }
            };
            /* ===== UI ===== */
            const UI = {
                pane: null,
                status: null,
                busy: false,
                guide: null,
                zoom: undefined,
                importing: false,

                async init() {
                    const style = document.createElement('style');
                    style.textContent = `
        .svra{
          color-scheme:light;
          --svra-card:#ffffff; --svra-accent:#0b5cbd;
          --svra-bg:#ffffff; --svra-fg:#1f2328; --svra-fg-dim:#555b63; --svra-fg-muted:#757b83;
          --svra-border:#d5d7db; --svra-border-soft:#e0e2e6; --svra-border-row:#eaecef;
          --svra-btn-bg:#ffffff; --svra-btn-bg-hover:#eef4fc; --svra-btn-fg:#1f2328;
          --svra-btn-primary-bg:#0b5cbd; --svra-btn-primary-bg-hover:#094d9e; --svra-btn-primary-fg:#ffffff;
          --svra-btn-on-bg:#e6f7ec; --svra-btn-on-border:#00a844; --svra-btn-on-fg:#00793a;
          --svra-btn-import-bg:#fff3e0; --svra-btn-import-border:#f9a825; --svra-btn-import-fg:#7a3e00;
          --svra-btn-danger-fg:#c62828; --svra-btn-danger-border:#e57373;
          --svra-row-selected-bg:#e6f7ec;
          --svra-msg-bg:#eeeef8; --svra-msg-ok-bg:#e6f7ec; --svra-msg-err-bg:#fdeaea; --svra-msg-warn-bg:#fff6e0;
          --svra-sub:#a15c00; --svra-chip-bg:#eeeeee;
          --svra-tag-ok:#00c853; --svra-tag-warn:#ff9800; --svra-tag-err:#e53935;
          --svra-seam-clean:#00897b; --svra-seam-old:#c62828; --svra-seam-user:#6a1b9a;
          --svra-zoom-ok-bg:#e6f7ec; --svra-zoom-ok-fg:#00793a;
          --svra-zoom-bad-bg:#fff6e0; --svra-zoom-bad-fg:#a15c00;
          --svra-guide-bg:#fff3e0; --svra-guide-fg:#8a4b00;
          --svra-jdot:#1a73e8;
          font-family:Rubik,"Open Sans",system-ui,sans-serif;font-size:12px;line-height:1.35;background:var(--svra-bg);color:var(--svra-fg);
        }
        .svra:not(.svra-modal){padding:6px;border-radius:8px}
        .svra .head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;background:var(--svra-accent);color:#fff;border-radius:8px;padding:9px 10px 12px;font-size:13px;font-weight:bold}
        .svra .head .ver{font-size:10px;font-weight:normal;opacity:.85;white-space:nowrap}
        .svra .card{background:var(--svra-card);border:1px solid var(--svra-border);border-radius:8px;padding:8px;margin:8px 0}
        .svra .theme-setting{margin-bottom:6px;padding-bottom:6px;border-bottom:1px dashed var(--svra-border-soft)}
        .svra select,.svra input[type=number]{background:var(--svra-btn-bg);color:var(--svra-fg);border:1px solid var(--svra-border);border-radius:5px;padding:2px 4px}
        .svra select{max-width:100%}
        .svra input[type=checkbox]{accent-color:var(--svra-accent)}
        .svra h4{margin:6px 0 4px;font-size:13px;color:var(--svra-fg)}
        .svra button{margin:2px 2px 2px 0;padding:3px 7px;border:1px solid var(--svra-border);border-radius:5px;background:var(--svra-btn-bg);color:var(--svra-btn-fg);cursor:pointer;font-size:11px}
        .svra button:hover{background:var(--svra-btn-bg-hover)}
        .svra table{width:100%;border-collapse:collapse;margin-bottom:6px}
        .svra th,.svra td{padding:2px 1px;border-bottom:1px solid var(--svra-border-row);text-align:left;font-size:11px;color:var(--svra-fg)}
        .svra tr.sel td{background:var(--svra-row-selected-bg)}
        .svra .tag{display:inline-block;padding:0 5px;border-radius:8px;font-size:10px;color:#fff}
        .svra .t-ok{background:var(--svra-tag-ok)}.svra .t-warn{background:var(--svra-tag-warn)}.svra .t-err{background:var(--svra-tag-err)}.svra .t-cand{background:#7e57c2}
        .svra .msg{padding:4px 6px;border-radius:4px;margin:4px 0;background:var(--svra-msg-bg);color:var(--svra-fg)}
        .svra .msg.ok{background:var(--svra-msg-ok-bg)}.svra .msg.err{background:var(--svra-msg-err-bg)}.svra .msg.warn{background:var(--svra-msg-warn-bg)}
        .svra fieldset{border:1px solid var(--svra-border-soft);border-radius:4px;margin:6px 0;padding:4px 6px}
        .svra label{display:block;margin:2px 0;color:var(--svra-fg)}
        .svra input[type=number]{width:70px}
        .svra .zoom{font-size:11px;padding:3px 6px;border-radius:4px;margin-bottom:4px}
        .svra .zoom.ok{background:var(--svra-zoom-ok-bg);color:var(--svra-zoom-ok-fg)}
        .svra .zoom.bad{background:var(--svra-zoom-bad-bg);color:var(--svra-zoom-bad-fg)}
        .svra .zoom.guide{background:var(--svra-guide-bg);color:var(--svra-guide-fg);border-left:3px solid var(--svra-tag-warn)}
        .svra .top{display:flex;flex-wrap:nowrap;gap:3px;margin-bottom:4px}
        .svra .top button.wide{flex:2 1 0}
        .svra .top button{flex:1 1 0;min-width:0;margin:0;padding:6px 2px;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .svra button.primary{background:var(--svra-btn-primary-bg);border-color:var(--svra-btn-primary-bg);color:var(--svra-btn-primary-fg)}
        .svra button.primary:hover{background:var(--svra-btn-primary-bg-hover)}
        .svra button.on{background:var(--svra-btn-on-bg);border-color:var(--svra-btn-on-border);color:var(--svra-btn-on-fg)}
        .svra button.busy-import{background:var(--svra-btn-import-bg);border-color:var(--svra-btn-import-border);color:var(--svra-btn-import-fg);cursor:progress}
        .svra button.busy-import:hover{background:var(--svra-btn-import-bg)}
        .svra button.danger{color:var(--svra-btn-danger-fg);border-color:var(--svra-btn-danger-border)}
        .svra button:disabled{opacity:.45;cursor:default}
        .svra .sec{overflow-x:auto}
        .svra .sech{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-bottom:3px;border-bottom:2px solid var(--svra-border-soft)}
        .svra .sech .n{background:var(--svra-chip-bg);border-radius:8px;padding:0 6px;font-size:11px;color:var(--svra-fg)}
        .svra .bar{margin-left:auto;display:flex;align-items:center;gap:3px;font-size:11px;color:var(--svra-fg-dim)}
        .svra td.act{text-align:right;min-width:48px}
        .svra td.act button{padding:1px 3px;margin:0 0 1px 1px}
        .svra .card.sec{padding:8px 2px}
        .svra .sub{font-size:10px;color:var(--svra-sub)}
        .svra .top button,.svra .top button.wide{flex:1 1 auto;padding-left:4px;padding-right:4px}
        .svra .empty{color:var(--svra-fg-muted);padding:6px 2px}
        .svra details.more{padding:6px 8px}
        .svra details.more summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.more[open] summary{margin-bottom:4px}
        .svra .seam{font-size:10px;padding:0 4px;border-radius:6px;color:#fff;margin-left:2px}
        .svra .seam.clean{background:var(--svra-seam-clean)}
        .svra .seam.old{background:var(--svra-seam-old)}
        .svra .seam.user{background:var(--svra-seam-user)}
        .svra .jdot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--svra-jdot);margin:0 1px;vertical-align:middle}
        .svra .checkpoint{position:relative;margin:4px 0 6px;padding:5px 24px 5px 7px;border:1px solid #f9a825;border-radius:4px;background:rgba(249,168,37,.14);font-size:12px}
        .svra .checkpoint .x{position:absolute;top:2px;right:2px;padding:0 5px;min-width:0;line-height:16px}
        .svra .checkpoint div{margin-top:3px}
        .svra details.notes{margin:4px 0 6px;border:1px solid var(--svra-border-soft);border-radius:4px;padding:3px 6px}
        .svra details.notes summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--svra-fg)}
        .svra details.notes[open] summary{margin-bottom:4px}
        .svra .notice{margin:4px 0 6px;padding:5px 8px;border-left:3px solid var(--svra-tag-warn);border-radius:3px;background:var(--svra-msg-warn-bg);color:var(--svra-fg);font-size:11px}
        .svra-overlay{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.5)}
        .svra.svra-modal{box-sizing:border-box;width:min(480px,100%);max-height:90vh;overflow:auto;padding:18px 20px 16px;border:1px solid var(--svra-border);border-radius:10px;box-shadow:0 12px 36px rgba(0,0,0,.4);font-size:13px;line-height:1.45}
        .svra-modal h3{margin:0 0 6px;font-size:16px;font-weight:700;color:var(--svra-fg)}
        .svra-modal .lead{margin:0 0 10px;color:var(--svra-fg-dim)}
        .svra-modal h5{margin:12px 0 4px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--svra-fg-muted)}
        .svra-modal ul{margin:0;padding-left:18px}
        .svra-modal li{margin:3px 0;color:var(--svra-fg)}
        .svra-modal .warnbox{margin:8px 0;padding:8px 10px;border-left:3px solid var(--svra-tag-err);border-radius:4px;background:var(--svra-msg-err-bg);color:var(--svra-fg)}
        .svra-modal .ack{display:flex;gap:8px;align-items:flex-start;margin:14px 0 4px;padding:8px 10px;border:1px solid var(--svra-border-soft);border-radius:6px;background:var(--svra-msg-bg);cursor:pointer}
        .svra-modal .ack input{margin-top:2px}
        .svra-modal .actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}
        .svra-modal .actions button{margin:0;padding:7px 14px;font-size:13px;border-radius:6px}
        .svra[data-svra-theme="dark"]{
            color-scheme:dark;
            --svra-card:#292a2e; --svra-accent:#1565c0;
            --svra-bg:#202124; --svra-fg:#e8eaed; --svra-fg-dim:#c3c7cd; --svra-fg-muted:#a3a8b0;
            --svra-border:#46494f; --svra-border-soft:#44474d; --svra-border-row:#383a40;
            --svra-btn-bg:#34363b; --svra-btn-bg-hover:#3f4248; --svra-btn-fg:#e8eaed;
            --svra-btn-primary-bg:#1565c0; --svra-btn-primary-bg-hover:#1976d2; --svra-btn-primary-fg:#ffffff;
            --svra-btn-on-bg:#1e3a2a; --svra-btn-on-border:#34d399; --svra-btn-on-fg:#a7f3d0;
            --svra-btn-import-bg:#3a2e1a; --svra-btn-import-border:#f59e0b; --svra-btn-import-fg:#fcd34d;
            --svra-btn-danger-fg:#f87171; --svra-btn-danger-border:#b91c1c;
            --svra-row-selected-bg:#1e3a2a;
            --svra-msg-bg:#252a30; --svra-msg-ok-bg:#1a2f22; --svra-msg-err-bg:#3a1e1e; --svra-msg-warn-bg:#3a2e1a;
            --svra-sub:#fbbf24; --svra-chip-bg:#33383e;
            --svra-tag-ok:#22c55e; --svra-tag-warn:#f59e0b; --svra-tag-err:#ef4444;
            --svra-seam-clean:#14b8a6; --svra-seam-old:#ef4444; --svra-seam-user:#a855f7;
            --svra-zoom-ok-bg:#1a2f22; --svra-zoom-ok-fg:#86efac;
            --svra-zoom-bad-bg:#3a2e1a; --svra-zoom-bad-fg:#fcd34d;
            --svra-guide-bg:#3a2e1a; --svra-guide-fg:#fcd34d;
            --svra-jdot:#60a5fa;
        }
      `;
                    document.head.appendChild(style);
                    const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
                    tabLabel.textContent = 'SV Roads';
                    tabLabel.title = SCRIPT_NAME;
                    this.pane = tabPane;
                    tabPane.classList.add('svra');
                    Theme.watch();
                    Theme.apply();
                    tabPane.addEventListener('click', (e) => this.onClick(e));
                    tabPane.addEventListener('change', (e) => this.onChange(e));
                    this._wireUndoForwarding();
                    this.refresh();
                },

                _wireUndoForwarding() {
                    if (this._undoWired)
                        return;
                    this._undoWired = true;
                    this.pane.addEventListener('keydown', (e) => {
                        const isUndo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z') && !e.shiftKey;
                        const isRedo = (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'y' || e.key === 'Y' || (((e.key === 'z' || e.key === 'Z') && e.shiftKey)));
                        if (!isUndo && !isRedo)
                            return;
                        const t = e.target;
                        const tag = t && t.tagName;
                        if ((tag === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio' && t.type !== 'button') || tag === 'TEXTAREA')
                            return;
                        e.preventDefault();
                        e.stopPropagation();
                        const fire = () => {
                            const map = document.querySelector('#WazeMap, .olMap');
                            (map || document.body).dispatchEvent(new KeyboardEvent('keydown', {
                                    key: e.key,
                                    code: e.code,
                                    keyCode: e.keyCode,
                                    which: e.which,
                                    ctrlKey: e.ctrlKey,
                                    metaKey: e.metaKey,
                                    shiftKey: e.shiftKey,
                                    bubbles: true,
                                    cancelable: true
                                }));
                        };
                        (async() => {
                            try {
                                if (isUndo) {
                                    const local = LocalUndo.undo();
                                    if (local) {
                                        UI.changed();
                                        UI.notify(`Undid ${local.label}.`, 'info');
                                        return;
                                    }
                                    const cnt = await editCount();
                                    const ticked = Candidates.selected().length;
                                    if (cnt === 0 && ticked > 0) {
                                        Candidates.selectAll(false);
                                        UI.changed();
                                        UI.notify(`Cleared ${ticked} ticked candidate(s).`, 'info');
                                        return;
                                    }
                                }
                                const fn = isUndo ? sdk.Editing.undo : sdk.Editing.redo;
                                if (typeof fn !== 'function') {
                                    fire();
                                    return;
                                }
                                let r = fn.call(sdk.Editing);
                                if (isPromise(r))
                                    r = await r;
                            } catch (err) {
                                Log.w(`${isUndo ? 'undo' : 'redo'} through the SDK failed, trying a key event`, err);
                                fire();
                            }
                        })();
                    }, true);
                },

                notify(msg, level = 'info') {
                    Log.i(msg);
                    this.status = {
                        msg,
                        level
                    };
                    const el = this.pane && this.pane.querySelector('#svra-msg');
                    if (el) {
                        el.className = `msg ${level}`;
                        el.textContent = msg;
                    }
                },
                toast(msg, level = 'info', ms = 6000) {
                    try {
                        const el = document.createElement('div');
                        el.className = 'svra-toast';
                        const colors = {
                            ok: '#00793a',
                            warn: '#a15c00',
                            err: '#c62828'
                        };
                        const bg = colors[level] || '#1a73e8';
                        el.style.cssText = `position:fixed;right:16px;bottom:48px;z-index:100001;max-width:340px;padding:8px 12px;border-radius:6px;font:12px/1.4 sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);color:#fff;background:${bg}`;
                        el.textContent = msg;
                        document.body.appendChild(el);
                        setTimeout(() => el.remove(), ms);
                    } catch (e) {}
                },
                setConverting(on) {
                    this.converting = on;
                    const old = this.pane && this.pane.querySelector('#svra-stop');
                    if (old)
                        old.remove();
                    const msg = this.pane && this.pane.querySelector('#svra-msg');
                    if (on && msg) {
                        const btn = document.createElement('button');
                        btn.id = 'svra-stop';
                        btn.type = 'button';
                        btn.textContent = 'Stop converting';
                        btn.style.cssText = 'margin:4px 0;padding:4px 10px;background:#c62828;color:#fff;border:0;border-radius:4px;cursor:pointer;font-weight:600';
                        btn.addEventListener('click', () => {
                            Generated._stop = true;
                            btn.disabled = true;
                            btn.textContent = 'Stopping...';
                        });
                        msg.insertAdjacentElement('afterend', btn);
                    }
                },
                setBusy(b, text) {
                    const wasBusy = this.busy;
                    this.busy = b;
                    if (b && text)
                        this.status = {
                            msg: text,
                            level: 'info'
                        };
                    if (this.pane) {
                        if (b !== wasBusy)
                            this.refresh(); // only re-render when the busy state actually changes
                        const el = this.pane.querySelector('#svra-msg');
                        if (el && text) {
                            el.className = 'msg info';
                            el.textContent = text;
                        }
                        if (this.converting && !this.pane.querySelector('#svra-stop'))
                            this.setConverting(true);
                    }
                },
                changed() {
                    this.refresh();
                    try {
                        CandidateLayer.refresh();
                    } catch (e) {
                        Log.e('cand layer', e);
                    }
                },

                async updateZoom() {
                    this.zoom = await MapUtil.zoom();
                    const el = this.pane && this.pane.querySelector('#svra-zoom');
                    if (el)
                        this.paintZoom(el);
                },
                paintZoom(el) {
                    const need = Settings.get('minScanZoom');
                    const z = this.zoom === undefined ? null : this.zoom;
                    const ok = z === null || z >= need;
                    el.className = `zoom ${ok ? 'ok' : 'bad'}`;
                    el.textContent = z === null ? `Scan works best at zoom ${need}+` : (ok ? `Zoom ${z}: ready to scan` : `Zoom ${z}: zoom in to ${need}+ to scan (lower zooms miss small streets)`);
                },

                updateGuide() {
                    clearTimeout(this._gt);
                    this._gt = setTimeout(() => this._doGuide().catch((e) => Log.d('guide failed', e)), 150);
                },
                async _doGuide() {
                    if (State.scanning || !sdk)
                        return;
                    if (!Settings.get('showGuide')) {
                        clearScanFrame();
                        this.guide = null;
                        const el0 = this.pane && this.pane.querySelector('#svra-guide');
                        if (el0)
                            this.paintGuide(el0);
                        return;
                    }
                    const ext = await MapUtil.extent();
                    const plan = planScan(ext);
                    showScanFrame(plan.extent, null, 'scanGuide');
                    const [w, s, e, n] = plan.extent;
                    const midLat = (s + n) / 2,
                    midLon = (w + e) / 2;
                    const wm = Geo.haversine([w, midLat], [e, midLat]),
                    hm = Geo.haversine([midLon, s], [midLon, n]);
                    this.guide = {
                        text: `Scan area (orange frame): ${fmtLen(wm)} x ${fmtLen(hm)}, z${plan.zoom}, ${plan.tiles} tile(s).` +
                        (plan.shrunk ? ' Only the centre of the view is covered: move/zoom the map, or raise the tile budget / lower the zoom to cover more.' : ' Covers the whole view.')
                    };
                    const el = this.pane && this.pane.querySelector('#svra-guide');
                    if (el)
                        this.paintGuide(el);
                },
                paintGuide(el) {
                    if (!this.guide) {
                        el.style.display = 'none';
                        el.textContent = '';
                        return;
                    }
                    el.style.display = '';
                    el.className = 'zoom guide';
                    el.textContent = this.guide.text;
                },

                trashCandidate(snap) {
                    if (!snap || !snap.coords)
                        return;
                    State.trash = State.trash.filter((t) => t.id !== snap.id);
                    State.trash.push(snap);
                    if (State.trash.length > 200)
                        State.trash.shift();
                },

                async removeSelected() {
                    const gens = Generated.visible().filter((g) => g.selected);
                    const nC = Candidates.selected().length;
                    if (!gens.length && !nC) {
                        this.notify('Tick something to remove first.', 'warn');
                        return;
                    }
                    if (gens.length) {
                        const pending = gens.filter((g) => g.segmentIds.length && g.status !== 'Saved').length;
                        const text = `Remove ${gens.length} generated segment(s)?`
                             + (pending ? `\n\n${pending} unsaved segment(s) will be undone with WME's Undo (newest first). Their candidates can be restored afterwards.` : '')
                             + '\n\nSegments already saved are never touched, only removed from this list.';
                        if (!W.confirm(text))
                            return;
                    }
                    const c = Candidates.removeSelected();
                    const g = gens.length ? await Generated.remove(gens) : {
                        undone: 0,
                        listed: 0,
                        refused: null
                    };
                    const parts = [];
                    if (c)
                        parts.push(`${c} candidate(s)`);
                    if (g.undone)
                        parts.push(`${g.undone} segment(s) undone`);
                    if (g.listed)
                        parts.push(`${g.listed} removed from the list only`);
                    this.notify(`Removed: ${parts.join(', ') || 'nothing'}.${g.refused ? ` Stopped: ${g.refused}` : ''}${State.trash.length ? ' You can restore removed candidates below.' : ''}`, g.refused ? 'warn' : 'ok');
                    this.changed();
                },

                removeOneCand(id) {
                    const c = State.candidates.get(id);
                    if (!c || c.status !== 'Candidate')
                        return;
                    this.trashCandidate(Generated.candSnapshot(c));
                    State.candidates.delete(id);
                    this.notify(`Removed candidate ${id}. You can restore it below.`, 'ok');
                    this.changed();
                },

                async removeOneGen(id) {
                    const g = State.generated.get(id);
                    if (!g) {
                        Log.w(`removeOneGen: no generated row with id ${id}`);
                        return;
                    }
                    Log.i(`removeOneGen: attempting to remove ${id} (${g.segmentIds.join(',')}, status=${g.status})`);
                    const r = await Generated.removeOne(g);
                    Log.i(`removeOneGen: result for ${id}:`, r);
                    if (r.ok)
                        this.notify(r.listed ? `${id} removed from the list (saved roads are never touched).` : `Removed draft ${id}; its candidate can be restored below.`, 'ok');
                    else
                        this.notify(`Could not remove ${id}: ${r.msg}`, 'warn');
                    this.changed();
                },

                restoreTrash() {
                    let n = 0;
                    State.trash.forEach((t) => {
                        if (Generated.restoreCandidate(t))
                            n++;
                    });
                    State.trash = [];
                    this.notify(n ? `${n} candidate(s) restored.` : 'Nothing to restore.', n ? 'ok' : 'info');
                    this.changed();
                },

                confirmConvert({
                    count,
                    ticked,
                    per,
                    total,
                    roadLabel,
                    limit,
                    risk,
                    acked,
                    autoBatch
                }) {
                    return new Promise((resolve) => {
                        const prevFocus = document.activeElement;
                        const riskNote = risk
                             ? `<div class="warnbox"><b>You have a lot of unsaved edits.</b> Large unsaved batches can fail to save in WME. Save roughly every 30 drafts to avoid losing work, and consider lowering the save-reminder threshold in Settings.</div>`
                             : '';
                        const remainingAfter = Math.max(0, ticked - count);
                        const lead = autoBatch
                             ? `<p class="lead">This click will propose up to <b>${count}</b> draft segments, in <b>${total}</b> sub-batch(es) of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked after this click.` : ''} The map returns to your view when finished.</p>`
                             : `<p class="lead">This click will propose up to <b>${count}</b> draft segments in a single sub-batch of up to <b>${per}</b>.${remainingAfter > 0 ? ` <b>${remainingAfter}</b> ticked candidate(s) will stay ticked — review the drafts, then click <b>Convert</b> again.` : ''} The map returns to your view when finished.</p>`;
                        const body = `
            ${lead}${riskNote}
            <h5>What the script does</h5>
            <ul>
              <li>Creates a draft <b>${roadLabel}</b> segment for each ticked candidate, shaped from the Street View coverage gap.</li>
              <li>Drafts are <b>not</b> connected to existing roads. No existing segment, junction or turn setting is changed.</li>
              <li><b>Nothing is saved.</b> Drafts stay pending until you press WME's <b>Save</b>.</li>
            </ul>
            <h5>Your responsibility before saving</h5>
            <ul>
              <li>Align each draft to the <b>actual road centerline</b>, using GPS traces first and satellite imagery second.</li>
              <li>Connect intersections and correct geometry by hand.</li>
              <li>Undo at any time with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</li>
              <li>Follow your local community's editing standards.</li>
            </ul>`;
                        const ackBlock = `<label class="ack"><input type="checkbox" id="svra-dlg-ack"><span>I understand this is manual assistance. I will align every draft to GPS traces (or satellite imagery if none) and review it before pressing WME Save.</span></label>`;
                        const overlay = document.createElement('div');
                        overlay.className = 'svra-overlay';
                        overlay.innerHTML = `
          <div class="svra svra-modal" role="dialog" aria-modal="true" aria-labelledby="svra-dlg-title">
            <h3 id="svra-dlg-title">Convert ${count} candidates to draft segments?</h3>
            ${body}
            ${acked ? '' : ackBlock}
            <div class="actions">
              <button type="button" id="svra-dlg-cancel">Cancel</button>
              <button type="button" class="primary" id="svra-dlg-ok" ${acked ? '' : 'disabled'}>Convert ${count} candidates</button>
            </div>
          </div>`;
                        document.body.appendChild(overlay);
                        Theme.apply();
                        const ack = overlay.querySelector('#svra-dlg-ack');
                        const ok = overlay.querySelector('#svra-dlg-ok');
                        const cancel = overlay.querySelector('#svra-dlg-cancel');

                        const close = (result) => {
                            document.removeEventListener('keydown', onKey, true);
                            overlay.remove();
                            try {
                                if (prevFocus && prevFocus.focus)
                                    prevFocus.focus();
                            } catch (e) { /* ignore */
                            }
                            resolve(result);
                        };
                        const onKey = (e) => {
                            if (!overlay.isConnected)
                                return;
                            if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                close(false);
                                return;
                            }
                            if (e.key === 'Tab') {
                                const f = [ack, cancel, ok].filter((x) => x && !x.disabled);
                                const i = f.indexOf(document.activeElement);
                                const next = e.shiftKey ? f[(i <= 0 ? f.length : i) - 1] : f[(i + 1) % f.length];
                                e.preventDefault();
                                next.focus();
                            }
                            e.stopPropagation();
                        };
                        document.addEventListener('keydown', onKey, true);
                        if (ack)
                            ack.addEventListener('change', () => {
                                ok.disabled = !ack.checked;
                            });
                        ok.addEventListener('click', () => {
                            if (ack && !ack.checked)
                                return;
                            if (!acked) {
                                Settings.set('responsibilityAcknowledged', true);
                                Settings.set('responsibilityAcknowledgedAt', Date.now());
                            }
                            close(true);
                        });
                        cancel.addEventListener('click', () => close(false));
                        overlay.addEventListener('mousedown', (e) => {
                            if (e.target === overlay)
                                close(false);
                        });
                        if (ack)
                            ack.focus();
                        else
                            ok.focus();
                    });
                },
                _esc(s) {
                    return String(s).replace(/[&<>"']/g, (c) => ({
                            '&': '&amp;',
                            '<': '&lt;',
                            '>': '&gt;',
                            '"': '&quot;',
                            "'": '&#39;'
                        }
                            [c]));
                },

                _closeNotes() {
                    this._notesOpen = false;
                    const d = this.pane && this.pane.querySelector('details.notes');
                    if (d)
                        d.open = false;
                },
                checkpoint(msgs) {
                    const list = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean);
                    if (!list.length)
                        return;
                    this._checkpoint = list;
                    list.forEach((m) => Log.i(`Reminder: ${m}`));
                    this.refresh();
                },
                _checkpointHtml() {
                    if (!this._checkpoint || !this._checkpoint.length)
                        return '';
                    return `<div class="checkpoint"><button data-action="checkpoint-close" class="x" title="Dismiss">&#10005;</button><b>Friendly reminder</b>${this._checkpoint.map((m) => `<div>${this._esc(m)}</div>`).join('')}</div>`;
                },
                _seamBadge(seam, endLabel) {
                    if (!seam)
                        return '';
                    if (seam.state === 'break-old-locked') {
                        return `<span class="seam old" title="${endLabel}: existing segment #${seam.segId} is ${seam.segDir} and cannot be reversed. Flow break here.">⚠ old #${seam.segId}</span>`;
                    }
                    if (seam.state === 'break-user')
                        return `<span class="seam user" title="${endLabel}: flow break due to a hand-locked neighbour.">⚠ user</span>`;
                    return `<span class="seam clean" title="${endLabel}: clean B|A seam.">✓</span>`;
                },

                _scrollParent() {
                    for (let el = this.pane; el; el = el.parentElement) {
                        if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
                            return el;
                    }
                    return this.pane;
                },

                refresh() {
                    if (!this.pane)
                        return;
                    const prevDet = this.pane.querySelector('details.more');
                    if (prevDet)
                        this._settingsOpen = prevDet.open;
                    const prevNotes = this.pane.querySelector('details.notes');
                    if (prevNotes)
                        this._notesOpen = prevNotes.open;
                    const scroller = this._scrollParent();
                    const prevTop = scroller ? scroller.scrollTop : 0;
                    const s = Settings.data;
                    const cands = [...State.candidates.values()].filter((c) => c.status === 'Candidate');
                    const gens = Generated.visible();
                    const selC = cands.filter((c) => c.selected).length;
                    const selG = gens.filter((g) => g.selected).length;
                    const allC = cands.length > 0 && selC === cands.length;
                    const allG = gens.length > 0 && selG === gens.length;
                    const warnings = gens.filter((g) => g.errors.length || g.status === 'Needs Manual Review').length;
                    const off = this.busy ? 'disabled' : '';
                    const gated = Generated.gated();
                    const nUnverified = gated ? Generated.unverifiedCount() : 0;

                    const candRows = cands.map((c) => {
                        const seamBadges = `${c.jStart ? '<span class="jdot" title="A end is a junction"></span>' : ''}${this._seamBadge(c.seamStart, 'A end')}${c.jEnd ? '<span class="jdot" title="B end is a junction"></span>' : ''}`;
                        return `
        <tr class="${c.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-cand="${c.id}" ${c.selected ? 'checked' : ''}></td>
          <td>${c.id}</td>
          <td>${fmtLen(c.length)}</td>
          <td>${seamBadges}</td>
          <td>${c.review ? `<span class="tag t-warn" title="${this._esc(c.review)}">Review</span>` : ''}</td>
          <td class="act">
            <button data-action="flip-cand" data-id="${c.id}" title="Swap A and B (reverse node locations). Propagates along the junction chain.">&#8646;</button>
            <button data-action="oneway-cand" data-id="${c.id}" class="${c.oneWay ? 'on' : ''}" title="Switch between two-way (2W) and one-way A to B (1W)">${c.oneWay ? '1W' : '2W'}</button>
            <button data-action="zoom-cand" data-id="${c.id}" title="Zoom to">&#8982;</button>
            <button data-action="remove-cand" data-id="${c.id}" class="danger" title="Remove only this candidate (ignores the ticks)">&#10005;</button>
          </td>
        </tr>`;
                    }).join('');

                    const genRows = gens.map((g) => {
                        const cls = g.status === 'OK' || g.status === 'Saved' ? 't-ok' : g.status === 'Warning' || g.status === 'Needs Manual Review' ? 't-warn' : 't-err';
                        const note = this._esc([g.review, ...g.errors, ...(g.notes || [])].filter(Boolean).join('; '));
                        return `
        <tr class="${g.selected ? 'sel' : ''}">
          <td><input type="checkbox" data-select-gen="${g.id}" ${g.selected ? 'checked' : ''}></td>
          <td>${g.id}${note ? `<div class="sub">${note}</div>` : ''}</td>
          <td>${g.segmentIds && g.segmentIds.length ? `${g.segmentIds[0]}${g.segmentIds.length > 1 ? ` <span class="sub">+${g.segmentIds.length - 1}</span>` : ''}` : '&mdash;'}</td>
          <td><span class="tag ${cls}">${g.status}</span></td>
          <td class="act"><button data-action="zoom-gen" data-id="${g.id}" title="Zoom to">&#8982;</button><button data-action="remove-gen" data-id="${g.id}" class="danger" title="Remove/undo only this draft (ignores the ticks and the undo order)">&#10005;</button></td>
        </tr>`;
                    }).join('');

                    const table = (head, rows, empty) => (rows
                         ? `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>` : `<div class="empty">${empty}</div>`);
                    const nSel = selC + selG;

                    const hourSelect = (key) => `<select data-setting="${key}" aria-label="${key === 'darkFrom' ? 'Dark from' : 'Dark to'}">${Array.from({
                            length: 24
                        }, (_, h) => `<option value="${h}" ${s[key] === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select>`;
                    const themeSetting = `<div class="theme-setting">
  <label>Theme: <select data-setting="theme">${[['auto', 'Auto (follow WME / device)'], ['time', 'Auto by time of day'], ['day', '&#9728; Day'], ['dark', '&#9790; Dark']]
                        .map(([v, t]) => `<option value="${v}" ${s.theme === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
  ${s.theme === 'time' ? `<div class="theme-hours">Dark from ${hourSelect('darkFrom')} to ${hourSelect('darkTo')}</div>` : ''}
</div>`;

                    this.pane.innerHTML = `
<div class="head"><span>Street View Road Assistant</span><span class="ver">v${VERSION}</span></div>
<div class="card">
<div class="top">
  <button class="primary" data-action="scan" ${off}>Scan</button>
  <button class="primary wide" data-action="convert"
          ${off || (selC && !gated ? '' : 'disabled')}
          title="${gated ? `Gated workflow: ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, or use Force reset conversion state in Settings.` : 'Convert the ticked candidates into editable draft segments.'}">Convert${selC ? ` (${selC})` : ''}${gated ? ' — save first' : ''}</button>
  <button class="danger" data-action="remove-sel" ${off || (nSel ? '' : 'disabled')} title="Remove everything ticked below">Remove${nSel ? ` (${nSel})` : ''}</button>
</div>
${gated ? `<div class="notice"><b>Convert is paused (gated workflow).</b> ${nUnverified} draft(s) from the previous pass are still unsaved. Save them in WME, then convert again. If the state is stuck, use <i>Force reset conversion state</i> in Settings.</div>` : ''}
        <div class="sub" style="margin-bottom:4px">Draft proposal tool for manual editing. It never saves and never modifies existing map data. The tool proposes; the editor decides.</div>
        ${this._checkpointHtml()}
        <details class="notes"><summary>Manual review only</summary>
        <div class="notice"><b>Manual review only.</b> The script proposes draft segments. You decide what to keep, correct and save. It is not an automated editor.</div>
        <div class="notice"><b>Align every draft before saving.</b><br>
          <b>1. GPS traces first.</b> Where WME shows <i>GPS points</i>, align each draft to them. They are the strongest position reference available.<br>
          <b>2. Satellite imagery second.</b> Use it when no GPS traces exist, or as a cross-check. Imagery can be offset by a few meters, so avoid relying on it alone when GPS is available.<br>
          Draft geometry is traced from a Street View coverage gap and is a starting shape, not a final result.
        </div>
        <div class="notice"><b>What the script never does.</b> It never saves, never edits existing segments, junctions or turn restrictions, and never connects a draft to a road. Drafts stay pending until you press WME's <b>Save</b>. Remove a draft with <b>Remove</b> in this panel or <b>Ctrl+Z</b> in WME.</div>
        </details>
        <div class="top">
<button class="${this.importing ? 'busy-import' : ''}" data-action="import-sug"
        ${off}
        title="Import WME suggestions as candidates. Suggestions can be wrong or incomplete; verify each against Street View and imagery. The suggestion layer is enabled only during import.">
  ${this.importing ? 'Importing… ●' : 'Import SUG'}
</button>
          <button class="${Coverage.visible ? 'on' : ''}" data-action="cov-toggle" title="Street View coverage layer: green = ON, grey = OFF">Street View</button>
          <button class="${s.showGuide ? 'on' : ''}" data-action="guide-toggle" title="Orange scan-area frame: green = ON, grey = OFF">Guide</button>
        </div>
        </div>
        <div id="svra-zoom" class="zoom"></div>
        <div id="svra-guide" class="zoom guide" style="display:none"></div>
        <div id="svra-msg" class="msg ${(this.status || {}).level || ''}">${(this.status || {}).msg || `Zoom in to ${s.minScanZoom}+ &rarr; Scan &rarr; tick candidates &rarr; Convert &rarr; review and align &rarr; WME Save.`}</div>
        ${State.trash.length ? `<div><button data-action="restore-trash" ${off}>Restore ${State.trash.length} removed candidate(s)</button></div>` : ''}

        <div class="sec card">
          <div class="sech"><b>Candidates</b><span class="n">${cands.length}</span>
            <span class="bar">
              <button data-action="flip-sel" ${off} title="Swap A and B on the ticked candidates (propagates along junction chains)">&#8646; ticked</button>
              <button data-action="oneway-sel" ${off} title="Switch the ticked candidates between two-way and one-way">1W/2W ticked</button>
            </span>
          </div>
          ${table(`<th><input type="checkbox" data-selectall="cand" title="Select all candidates" ${allC ? 'checked' : ''}></th><th>ID</th><th>Length</th><th>Seam</th><th>Note</th><th></th>`, candRows, 'No candidates. Press Scan.')}
          <div class="sub">Flow is A&gt;B (A = first point / from-node, B = last point / to-node). Junction-split pieces are shown with a blue dot; a seam badge warns where an existing segment's orientation forces a flow break.</div>
        </div>

        <div class="sec card">
          <div class="sech"><b>Generated segments</b><span class="n">${gens.length}</span>${warnings ? `<span class="tag t-warn">${warnings} to check</span>` : ''}</div>
          ${table(`<th><input type="checkbox" data-selectall="gen" title="Select all generated segments" ${allG ? 'checked' : ''}></th><th>ID</th><th>Segment</th><th>Status</th><th></th>`, genRows, 'Nothing converted yet.')}
        </div>

        <details class="more card"><summary>Settings (saved on change)</summary>
          ${themeSetting}
          <label>Min map zoom to scan <input type="number" min="10" max="22" data-setting="minScanZoom" value="${s.minScanZoom}"></label>
          <label>Zoom button level <input type="number" min="10" max="22" data-setting="focusZoom" value="${s.focusZoom}"></label>
          <label>Detection radius (m) <input type="number" min="3" max="200" data-setting="detectionRadius" value="${s.detectionRadius}"></label>
          <label>Min candidate length (m) <input type="number" min="10" max="500" data-setting="minCandidateLength" value="${s.minCandidateLength}"></label>
          <label>Max candidates stored <input type="number" min="10" max="5000" data-setting="maxCandidatesStorage" value="${s.maxCandidatesStorage}"></label>
          <label>Drafts per sub-batch (continues silently after you accept the notice) <input type="number" min="1" max="50" data-setting="maxDraftCreationBatch" value="${s.maxDraftCreationBatch}"></label>
          <label>Drafts per convert click (max 50) <input type="number" min="1" max="50" data-setting="maxConvertPerClick" value="${s.maxConvertPerClick}"></label>
          <label>Remind me when unsaved edits reach (script default 30; 0 = never) <input type="number" min="0" max="1000" data-setting="maxPendingEdits" value="${s.maxPendingEdits}"></label>
          <label>Unverified-draft reminder at % of the per-click cap (script default 0; 0 = off) <input type="number" min="0" max="500" data-setting="unverifiedSoftStopPct" value="${s.unverifiedSoftStopPct}"></label>
          <label>Pause between batches (ms) <input type="number" min="0" max="20000" step="100" data-setting="batchPauseMs" value="${s.batchPauseMs}"></label>
          <label>Delay between segments (ms) <input type="number" min="0" max="5000" data-setting="convertDelayMs" value="${s.convertDelayMs}"></label>
          <label>Zoom level when panning to convert (12-18) <input type="number" min="12" max="18" step="1" data-setting="convertZoom" value="${s.convertZoom}"></label>
          <label>Wait for map tiles before Convert (ms) <input type="number" min="500" max="10000" step="100" data-setting="tileSettleMs" value="${s.tileSettleMs}"></label>
          <label>High-lock buffer (m) <input type="number" min="0" max="100" data-setting="highLockBuffer" value="${s.highLockBuffer}"></label>
		  <label>Editing Workflow
  <select data-setting="workflowMode">
    <option value="direct" ${s.workflowMode === 'direct' ? 'selected' : ''}>Direct — Convert / Edit / Save, repeat freely</option>
    <option value="gated" ${s.workflowMode === 'gated' ? 'selected' : ''}>Gated — Convert / Edit / Save, then unlock</option>
  </select>
</label>
          <label>Road type <select data-setting="roadPreset">${PRESETS.map((p) => `<option value="${p.key}" ${p.key === s.roadPreset ? 'selected' : ''}>${p.label}</option>`).join('')}</select></label>
          <label><input type="checkbox" data-setting="splitAtJunctions" ${s.splitAtJunctions ? 'checked' : ''}> Split candidates at junctions (recommended)</label>
          <label><input type="checkbox" data-setting="autoSampleZoom" ${s.autoSampleZoom ? 'checked' : ''}> Auto scan resolution (scan the whole window)</label>
          <label>Tile budget per scan <input type="number" min="4" max="400" step="1" data-setting="maxSampleTiles" value="${s.maxSampleTiles}"></label>
          ${s.autoSampleZoom ? '' : `
            <label>Fixed sample zoom (an orange guide frame shows the scanned area)
              <select data-setting="sampleZoom">
                <option value="17" ${s.sampleZoom === 17 ? 'selected' : ''}>Coarse — z17 (~2.4 m/cell)</option>
                <option value="18" ${s.sampleZoom === 18 ? 'selected' : ''}>Normal — z18 (~1.2 m/cell)</option>
                <option value="19" ${s.sampleZoom === 19 ? 'selected' : ''}>Fine — z19 (~0.6 m/cell)</option>
                <option value="20" ${s.sampleZoom === 20 ? 'selected' : ''}>Very fine — z20 (~0.3 m/cell)</option>
              </select>
            </label>`}

          <label><input type="checkbox" data-setting="autoCoverage" ${s.autoCoverage ? 'checked' : ''}> Auto show/hide coverage with Street View</label>
		            <label><input type="checkbox" data-setting="responsibilityAcknowledged" ${s.responsibilityAcknowledged ? 'checked' : ''}> I have read the responsibility statement (uncheck to be asked again)</label>
          <label class="force-reset-row" style="color:var(--svra-btn-danger-fg); margin-top:8px;">
            <button type="button" data-action="force-reset-convert" style="background:#c62828;color:#fff;border:1px solid #c62828;padding:4px 10px;border-radius:4px;cursor:pointer;font-weight:600;margin-top:4px;width:100%;">
              Force reset conversion state
            </button>
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-top:2px;">Use if Convert gets stuck. Clears busy/gated flags.</span>
          </label>
          <label style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--svra-border-soft);">
            <input type="checkbox" data-setting="debug" ${s.debug ? 'checked' : ''}> Debug logging (console)
            <span style="display:block;font-size:10px;color:var(--svra-fg-muted);margin-left:18px;">
              Writes extra <code>[SV Roads]</code> lines to DevTools Console (F12). Takes effect immediately.
            </span>
          </label>
          <button type="button" data-action="copy-log"
                  style="width:100%;margin-top:4px;padding:4px 10px;border-radius:4px;cursor:pointer;">
            Copy last 200 log lines
          </button>
        </details>`;
                    const newDet = this.pane.querySelector('details.more');
                    if (newDet && this._settingsOpen)
                        newDet.open = true;
                    const newNotes = this.pane.querySelector('details.notes');
                    if (newNotes && this._notesOpen)
                        newNotes.open = true;
                    if (scroller)
                        scroller.scrollTop = prevTop;
                    const zoomEl = this.pane.querySelector('#svra-zoom');
                    if (zoomEl)
                        this.paintZoom(zoomEl);
                    const guideEl = this.pane.querySelector('#svra-guide');
                    if (guideEl)
                        this.paintGuide(guideEl);
                },
                onClick(e) {
                    const btn = e.target.closest('button[data-action]');
                    if (!btn) {
                        Log.d('onClick: no data-action button');
                        return;
                    }
                    if (btn.disabled) {
                        Log.d(`onClick: ${btn.dataset.action} button is disabled`);
                        return;
                    }
                    const id = btn.dataset.id;
                    Log.d(`onClick: ${btn.dataset.action}${id ? ' id=' + id : ''}`);
                    safe(`ui ${btn.dataset.action}`, () => {
                        switch (btn.dataset.action) {
                        case 'scan':
                            this._closeNotes();
                            LocalUndo.clear();
                            Candidates.scan();
                            break;
                        case 'import-sug': {
                                if (this.importing)
                                    break;
                                this.importing = true;
                                this._closeNotes();
                                LocalUndo.clear();
                                this.refresh(); // paints the busy-import style
                                this.notify('Importing WME suggestions...', 'info');
                                Promise.resolve()
                                .then(() => Candidates.importSuggestions())
                                .catch((e) => Log.e('import-sug', e))
                                .finally(() => {
                                    // Reset first, THEN re-render, so the final paint is the non-busy state
                                    // and the orange "Importing…" style lives exactly as long as the import does.
                                    this.importing = false;
                                    this.refresh();
                                    try {
                                        CandidateLayer.refresh();
                                    } catch (e) {
                                        Log.e('cand layer', e);
                                    }
                                });
                                break;
                            }
                        case 'remove-sel':
                            LocalUndo.clear();
                            this.removeSelected().catch((e2) => Log.e('remove', e2));
                            break;
                        case 'cov-toggle':
                            Coverage.toggle();
                            this.refresh();
                            break;
                        case 'guide-toggle':
                            Settings.set('showGuide', !Settings.get('showGuide'));
                            this.updateGuide();
                            this.refresh();
                            break;
                        case 'checkpoint-close':
                            this._checkpoint = null;
                            this.refresh();
                            break;
                        case 'flip-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`flip of ${c.id}`);
                                    Candidates.flip(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-cand': {
                                const c = State.candidates.get(id);
                                if (c) {
                                    LocalUndo.push(`1W/2W change of ${c.id}`);
                                    Candidates.toggleOneWay(c);
                                    this.changed();
                                }
                                break;
                            }
                        case 'flip-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`flip of ${list.length} candidate(s)`);
                                    list.forEach((c) => Candidates.flip(c));
                                    this.changed();
                                }
                                break;
                            }
                        case 'oneway-sel': {
                                const list = Candidates.selected();
                                if (!list.length)
                                    this.notify('Tick candidate(s) first.', 'warn');
                                else {
                                    LocalUndo.push(`1W/2W change of ${list.length} candidate(s)`);
                                    const to = !list.every((c) => c.oneWay);
                                    list.forEach((c) => {
                                        c.oneWay = to;
                                    });
                                    this.changed();
                                }
                                break;
                            }
                        case 'convert':
                            this._closeNotes();
                            LocalUndo.clear();
                            UI.setConverting(true);
                            Generated.convertSelected().catch((e3) => Log.e('convert', e3)).finally(() => {
                                Generated._stop = false;
                                Generated.busy = false; // NEW: don't leave busy stuck if a throw escaped
                                Generated._waiting = false; // NEW
                                UI.setConverting(false);
                                UI.setBusy(false); // NEW
                            });
                            break;
                        case 'zoom-cand': {
                                const c = State.candidates.get(id);
                                if (c)
                                    MapUtil.focus(c.coords[Math.floor(c.coords.length / 2)]).catch(() => {});
                                break;
                            }
                        case 'zoom-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.zoomTo(g).catch(() => {});
                                break;
                            }
                        case 'select-gen': {
                                const g = State.generated.get(id);
                                if (g)
                                    Generated.select(g).catch(() => {});
                                break;
                            }
                        case 'remove-cand':
                            LocalUndo.clear();
                            this.removeOneCand(id);
                            break;
                        case 'remove-gen':
                            LocalUndo.clear();
                            this.removeOneGen(id).catch((e4) => Log.e('remove one', e4));
                            break;
                        case 'restore-trash':
                            LocalUndo.clear();
                            this.restoreTrash();
                            break;
                        case 'force-reset-convert': {
                                Generated.busy = false;
                                Generated._waiting = false;
                                State.gatedUntilSaved = false;
                                Settings.set('forceResetConvert', false);

                                // Flash the button green briefly so the user sees it fired
                                const oldBg = btn.style.background;
                                const oldBorder = btn.style.borderColor;
                                btn.style.background = '#00793a';
                                btn.style.borderColor = '#00793a';
                                btn.textContent = 'Reset done ✓';

                                setTimeout(() => {
                                    btn.style.background = oldBg || '#c62828';
                                    btn.style.borderColor = oldBorder || '#c62828';
                                    btn.textContent = 'Force reset conversion state';
                                }, 1200);

                                this.notify('Conversion state reset. Convert is enabled again.', 'ok');
                                this.toast('Conversion state reset.', 'ok', 4000);
                                this.changed();
                                break;
                            }
                        case 'copy-log': {
                                const text = Log.dump();
                                if (!text) {
                                    this.notify('No logs captured yet.', 'info');
                                    break;
                                }
                                try {
                                    navigator.clipboard.writeText(text);
                                    this.notify(`Copied ${Log._ring.length} log lines to clipboard.`, 'ok');
                                    this.toast(`Log copied (${Log._ring.length} lines).`, 'ok', 3000);
                                } catch (e) {
                                    // Clipboard API can be blocked; fall back to a prompt so the
                                    // user can still copy manually.
                                    W.prompt('Copy the log:', text);
                                }
                                break;
                            }
                        default:
                            break;
                        }
                    });
                },

                onChange(e) {
                    const t = e.target;
                    if (t.dataset.selectCand) {
                        const c = State.candidates.get(t.dataset.selectCand);
                        if (c)
                            c.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectGen) {
                        const g = State.generated.get(t.dataset.selectGen);
                        if (g)
                            g.selected = !!t.checked;
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'cand') {
                        Candidates.selectAll(t.checked);
                        this.changed();
                        return;
                    }
                    if (t.dataset.selectall === 'gen') {
                        Generated.visible().forEach((g) => {
                            g.selected = !!t.checked;
                        });
                        this.changed();
                        return;
                    }
                    const key = t.dataset.setting;
                    if (!key)
                        return;
                    const NUMERIC_SETTINGS = new Set(['detectionRadius', 'minCandidateLength', 'maxCandidatesStorage', 'maxDraftCreationBatch', 'maxConvertPerClick', 'maxPendingEdits', 'unverifiedSoftStopPct', 'batchPauseMs', 'convertDelayMs', 'tileSettleMs', 'convertZoom', 'minScanZoom', 'focusZoom', 'highLockBuffer', 'sampleZoom', 'cellPx', 'maxSampleTiles', 'darkFrom', 'darkTo']);
                    const CLAMPS = {
                        minScanZoom: [10, 22],
                        focusZoom: [10, 22],
                        detectionRadius: [3, 200],
                        minCandidateLength: [10, 500],
                        maxCandidatesStorage: [10, 5000],
                        maxDraftCreationBatch: [1, 50],
                        maxConvertPerClick: [1, 50],
                        unverifiedSoftStopPct: [0, 500],
                        maxPendingEdits: [0, 1000],
                        batchPauseMs: [0, 20000],
                        convertDelayMs: [0, 5000],
                        tileSettleMs: [500, 10000],
                        convertZoom: [12, 18],
                        highLockBuffer: [0, 100],
                        sampleZoom: [16, 20],
                        cellPx: [1, 4],
                        maxSampleTiles: [4, 400],
                        darkFrom: [0, 23],
                        darkTo: [0, 23]
                    };
                    let val;
                    if (t.type === 'checkbox')
                        val = t.checked;
                    else if (NUMERIC_SETTINGS.has(key)) {
                        const n = Number(t.value);
                        const [lo, hi] = CLAMPS[key] || [0, Infinity];
                        val = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : (DEFAULT_SETTINGS[key] ?? lo);
                    } else
                        val = t.value;
                    if (key === 'forceResetConvert') {
                        // Legacy checkbox path — force reset is now a button
                        t.checked = false;
                        return;
                    }

                    Settings.set(key, val);
                    if (['theme', 'darkFrom', 'darkTo'].includes(key))
                        Theme.apply();

                    // NEW — reset the Flow B gate if the user changes the workflow mode
                    if (key === 'workflowMode') {
                        if (val === 'gated' && Generated.unverifiedCount() > 0) {
                            State.gatedUntilSaved = true;
                        } else {
                            State.gatedUntilSaved = false;
                        }
                    }

                    this.changed();
                    if (['autoSampleZoom', 'sampleZoom', 'maxSampleTiles', 'splitAtJunctions'].includes(key))
                        this.updateGuide();
                }
            };
            /* ===== LOCAL UNDO (candidate-level actions: flip, 1W/2W) ===== */
            const LocalUndo = {
                stack: [],
                push(label) {
                    const snap = new Map();
                    State.candidates.forEach((c, id) => {
                        if (c.status !== 'Candidate')
                            return;
                        snap.set(id, {
                            coords: c.coords,
                            length: c.length,
                            origStart: c.origStart,
                            origEnd: c.origEnd,
                            jStart: c.jStart,
                            jEnd: c.jEnd,
                            seamStart: c.seamStart,
                            seamEnd: c.seamEnd,
                            flowLocked: c.flowLocked,
                            oneWay: c.oneWay
                        });
                    });
                    this.stack.push({
                        label,
                        snap
                    });
                    if (this.stack.length > 30)
                        this.stack.shift();
                },
                clear() {
                    this.stack.length = 0;
                },
                undo() {
                    const e = this.stack.pop();
                    if (!e)
                        return null;
                    let n = 0;
                    e.snap.forEach((v, id) => {
                        const c = State.candidates.get(id);
                        if (c && c.status === 'Candidate') {
                            Object.assign(c, v);
                            n++;
                        }
                    });
                    return {
                        label: e.label,
                        n
                    };
                }
            };

            /* ===== MAP EVENTS ===== */
            function wireMapEvents() {
                sdk.Events.on({
                    eventName: 'wme-layer-feature-clicked',
                    eventHandler: async({
                        featureId,
                        layerName
                    }) => {
                        if (layerName !== LAYER_CANDIDATE || typeof featureId !== 'string')
                            return;
                        const m = /^(C-\d+)(?:-|$)/.exec(featureId);
                        const c = State.candidates.get(m ? m[1] : featureId);
                        if (!c || c.status !== 'Candidate')
                            return;
                        await sleep(60);
                        if (await editingDraft()) {
                            Log.d(`ignored click on ${c.id}: a draft segment is selected`);
                            return;
                        }
                        c.selected = !c.selected;
                        UI.changed();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-layer-checkbox-toggled',
                    eventHandler: ({
                        name,
                        checked
                    }) => {
                        if (name === LAYER_COVERAGE) {
                            Coverage.manual = checked;
                            Coverage.setVisible(checked);
                            UI.refresh();
                        } else if (name === LAYER_CANDIDATE)
                            safe('cand vis', () => sdk.Map.setLayerVisibility({
                                    layerName: LAYER_CANDIDATE,
                                    visibility: checked
                                }));
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-map-zoom-changed',
                    eventHandler: () => {
                        UI.updateZoom();
                        UI.updateGuide();
                    }
                });
                safe('map-move-end', () => sdk.Events.on({
                        eventName: 'wme-map-move-end',
                        eventHandler: () => UI.updateGuide()
                    }));

                let loadTimer = null;
                sdk.Events.on({
                    eventName: 'wme-map-data-loaded',
                    eventHandler: () => {
                        MapLoad.notify();
                        clearTimeout(loadTimer);
                        loadTimer = setTimeout(async() => {
                            try {
                                if (State.scanning || Generated.busy)
                                    return; // scan and convert refresh the roads themselves
                                await WazeData.refresh(true); // not the cached list: new roads have just arrived
                                // The "selected" guard in pruneMapped prevents ticked candidates
                                // from being removed here — no further change is required, but
                                // we keep the refresh so unticked stale candidates get pruned.
                                const pruned = Candidates.pruneMapped();
                                if (pruned.removed > 0 || pruned.split > 0 || pruned.unticked.length)
                                    UI.changed();
                            } catch (err) {
                                Log.e('map-data-loaded', err);
                            }
                        }, 400);
                    }
                });
                const rec = () => Generated.scheduleReconcile();
                safe('track segments', () => sdk.Events.trackDataModelEvents({
                        dataModelName: 'segments'
                    }));
                ['wme-after-undo', 'wme-after-edit', 'wme-no-edits'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: () => {
                            rec();
                            // Only lift when BOTH WME has 0 pending AND our own draft list is empty
                            if (State.gatedUntilSaved) {
                                editCount().then((n) => {
                                    if (n === 0 && Generated.unverifiedCount() === 0) {
                                        State.gatedUntilSaved = false;
                                        UI.refresh();
                                    }
                                }).catch(() => {});
                            }
                        }
                    }));
                ['wme-data-model-objects-added', 'wme-data-model-objects-removed'].forEach((eventName) => sdk.Events.on({
                        eventName,
                        eventHandler: (a) => {
                            if (!a || a.dataModelName === 'segments')
                                rec();
                        }
                    }));
                sdk.Events.on({
                    eventName: 'wme-after-redo-clear',
                    eventHandler: () => {
                        Generated.purgeUndone();
                        rec();
                    }
                });
                sdk.Events.on({
                    eventName: 'wme-save-finished',
                    eventHandler: (a) => Generated.onSaved(!a || a.success !== false)
                });
                sdk.Events.on({
                    eventName: 'wme-data-model-object-changed-id',
                    eventHandler: (a) => {
                        if (a && a.dataModelName && a.dataModelName !== 'segments')
                            return;
                        const list = a && a.objectIds ? (Array.isArray(a.objectIds) ? a.objectIds : [a.objectIds]) : [];
                        Generated.onIdsChanged(list);
                    }
                });
            }

            /* ===== CANDIDATE VECTOR LAYER ===== */
            const CandidateLayer = {
                init() {
                    try {
                        sdk.Map.addLayer({
                            layerName: LAYER_CANDIDATE,
                            zIndexing: true,
                            styleRules: [{
                                    style: {
                                        strokeColor: '#ff6600',
                                        strokeWidth: 2,
                                        strokeDashstyle: 'dash',
                                        strokeOpacity: 1,
                                        pointRadius: 6,
                                        fillColor: '#ff6600',
                                        fillOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.review && !p.selected,
                                    style: {
                                        strokeColor: '#ffb300',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'dash'
                                    }
                                }, {
                                    predicate: (p) => p.selected,
                                    style: {
                                        strokeColor: '#00cc44',
                                        strokeWidth: 4,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.hit, // invisible, keeps thin lines easy to click
                                    style: {
                                        strokeWidth: 12,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0
                                    }
                                }, {
                                    predicate: (p) => p.arrow,
                                    style: {
                                        strokeColor: '#111111',
                                        strokeWidth: 3,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 1
                                    }
                                }, {
                                    predicate: (p) => p.arrow && p.oneWay,
                                    style: {
                                        strokeColor: '#d50000',
                                        strokeWidth: 4
                                    }
                                }, {
                                    predicate: (p) => p.junction,
                                    style: {
                                        strokeColor: '#1a73e8',
                                        strokeWidth: 1,
                                        strokeDashstyle: 'solid',
                                        strokeOpacity: 0,
                                        fillColor: '#1a73e8',
                                        fillOpacity: 1,
                                        pointRadius: 5
                                    }
                                }
                            ]
                        });
                        Log.i('CandidateLayer.init: layer created');
                    } catch (err) {
                        Log.e('CandidateLayer.init: addLayer failed', err);
                    }
                    safe('cand cb', () => sdk.LayerSwitcher.addLayerCheckbox({
                            name: LAYER_CANDIDATE,
                            isChecked: true
                        }));
                    safe('cand vis', () => sdk.Map.setLayerVisibility({
                            layerName: LAYER_CANDIDATE,
                            visibility: true
                        }));
                    safe('track', () => sdk.Events.trackLayerEvents({
                            layerName: LAYER_CANDIDATE
                        }));
                },

                refresh() {
                    try {
                        sdk.Map.removeAllFeaturesFromLayer({
                            layerName: LAYER_CANDIDATE
                        });
                    } catch (err) {
                        Log.w('candidate layer: removeAll failed', err);
                    }

                    const features = [];
                    State.candidates.forEach((c) => {
                        if (c.status !== 'Candidate')
                            return;
                        const shape = shapeLine(c.coords, traceOpts()); // same geometry Convert sends to WME
                        features.push({
                            type: 'Feature',
                            id: c.id + '-h-' + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                hit: true
                            }
                        });
                        features.push({
                            type: 'Feature',
                            id: c.id + (c.selected ? '-sel-' : '-u-') + Math.random().toString(36).slice(2, 6),
                            geometry: {
                                type: 'LineString',
                                coordinates: shape
                            },
                            properties: {
                                selected: !!c.selected,
                                review: !!c.review
                            }
                        });
                        const chev = flowChevron(shape);
                        if (chev) {
                            features.push({
                                type: 'Feature',
                                id: c.id + (c.selected ? '-sel-' : '-u-') + 'z' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'LineString',
                                    coordinates: chev
                                },
                                properties: {
                                    selected: false,
                                    review: false,
                                    arrow: true,
                                    oneWay: !!c.oneWay
                                }
                            });
                        }
                        for (const [flag, pt] of[[c.jStart, shape[0]], [c.jEnd, shape[shape.length - 1]]]) {
                            if (!flag)
                                continue;
                            features.push({
                                type: 'Feature',
                                id: c.id + '-j-' + Math.random().toString(36).slice(2, 6),
                                geometry: {
                                    type: 'Point',
                                    coordinates: pt
                                },
                                properties: {
                                    junction: true
                                }
                            });
                        }
                    });
                    if (!features.length)
                        return;
                    try {
                        sdk.Map.addFeaturesToLayer({
                            layerName: LAYER_CANDIDATE,
                            features
                        });
                    } catch (err) {
                        Log.e('CandidateLayer.refresh: addFeaturesToLayer failed', err);
                    }
                }
            };

            /* ===== BOOTSTRAP ===== */
            function waitFor(pred, timeoutMs = 30000, step = 250) {
                return new Promise((resolve, reject) => {
                    const t0 = Date.now();
                    (function tick() {
                        const v = pred();
                        if (v)
                            return resolve(v);
                        if (Date.now() - t0 > timeoutMs)
                            return reject(new Error('timeout'));
                        setTimeout(tick, step);
                    })();
                });
            }

            async function bootstrap() {
                try {
                    await waitFor(() => W.SDK_INITIALIZED);
                    await W.SDK_INITIALIZED;
                    if (typeof W.getWmeSdk !== 'function')
                        throw new Error('getWmeSdk not available');
                    sdk = W.getWmeSdk({
                        scriptId: SCRIPT_ID,
                        scriptName: SCRIPT_NAME,
                        mode: 'async'
                    });
                    Log.i('SDK initialized in async mode');
                    await sdk.Events.once({
                        eventName: 'wme-ready'
                    });
                    Log.i('WME ready');

                    try {
                        let u = sdk.DataModel.Users.getCurrentUser();
                        if (isPromise(u))
                            u = await u;
                        State.editorRank = (u && typeof u.rank === 'number') ? u.rank : 0;
                    } catch (err) {
                        Log.w('Could not read editor rank, defaulting to L1', err);
                        State.editorRank = 0;
                    }

                    Settings.load();
                    await WazeData.refresh();
                    Coverage.init();
                    CandidateLayer.init();
                    await SuggestionLayer.init();
                    await UI.init();
                    wireMapEvents();
                    UI.updateZoom();
                    UI.updateGuide();
                    Coverage.watchStreetView();

                    UI.changed();
                    W.__SVRA__ = {
                        State,
                        Settings,
                        Geo,
                        Junctions,
                        Chain,
                        Candidates,
                        Generated,
                        Coverage,
                        SuggestionLayer,
                        sdk
                    };
                    Log.i(`Initialised v${VERSION}`);
                } catch (err) {
                    Log.e('Initialisation failed', err);
                }
            }

            bootstrap();
        })();
