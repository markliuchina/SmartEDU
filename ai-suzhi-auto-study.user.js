// ==UserScript==
// @name         国家智慧教育平台 · AI素养专区自动学习
// @namespace    https://jiaoshi.smartedu.cn/
// @version      1.0.0
// @description  AI素养专区「学AI」课程自动完成：逐门课程、逐个视频快进到结尾，并同步学习记录。
// @author       SmartEDU Helper
// @match        https://jiaoshi.smartedu.cn/jiaoshi/*
// @match        http://jiaoshi.smartedu.cn/jiaoshi/*
// @match        https://www.smartedu.cn/jiaoshi/*
// @match        http://www.smartedu.cn/jiaoshi/*
// @run-at       document-idle
// @grant        none
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;
    if (document.getElementById('ash-root')) return;

    /* ============================================================
     * 基础常量
     * ============================================================ */
    const STATE_KEY = 'ash_state_v1';
    const UI_KEY = 'ash_ui_v1';
    const SDP_APP_ID = 'e5649925-441d-4a53-b525-51a2f1c4e0a8';
    const STUDY_API = 'https://x-study-record-api.ykt.eduyun.cn';
    const AUTH_KEY_RE = /ND_UC_AUTH-([0-9a-fA-F-]+)&ncet-xedu&token/;
    const CDN_HOSTS = [
        'https://s-file-1.ykt.cbern.com.cn',
        'https://s-file-2.ykt.cbern.com.cn',
        'https://s-file-1.static.gsmartedu.cn',
        'https://s-file-2.static.gsmartedu.cn'
    ];
    const COURSE_PATH = '/jiaoshi/courseIndex';
    const VIDEO_PATH = '/jiaoshi/courseDetail';
    const CARD_SELECTOR = '[class*="index-module_card_"]';
    const DEFAULT_SPEED = 16;

    function pageTypeOf(path) {
        const p = (path || location.pathname).replace(/\/+$/, '') || '/';
        if (p === '/jiaoshi/suzhi') return 'list';
        if (p === COURSE_PATH) return 'courseIndex';
        if (p === VIDEO_PATH) return 'courseDetail';
        return 'other';
    }

    if (pageTypeOf() === 'other') return;

    /* ============================================================
     * 通用工具
     * ============================================================ */
    const $ = (sel, root) => (root || document).querySelector(sel);
    const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const now = () => Date.now();
    const query = () => new URLSearchParams(location.search);

    function escapeHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function safeJsonParse(value, fallback) {
        if (value && typeof value === 'object') return value;
        if (typeof value !== 'string' || !value.trim()) return fallback;
        try { return JSON.parse(value); } catch (e) { return fallback; }
    }

    function parseDeepJson(value) {
        let cur = value;
        for (let i = 0; i < 3 && typeof cur === 'string'; i++) {
            try { cur = JSON.parse(cur); } catch (e) { return null; }
        }
        return cur && typeof cur === 'object' ? cur : null;
    }

    function uniqueBy(arr, keyFn) {
        const seen = new Set();
        const out = [];
        for (const item of arr) {
            const key = keyFn(item);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
        }
        return out;
    }

    function courseTitleFromDom() {
        const el = $('[class*="CourseIndex-module_course-info__title"]') ||
            $('[class*="course-info__title"]') ||
            $('h1');
        return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
    }

    /* ============================================================
     * 状态持久化
     * ============================================================ */
    function defaultState() {
        return {
            v: 1,
            running: false,
            paused: false,
            phase: 'idle',
            queue: [],
            index: 0,
            current: null,
            videos: [],
            activities: [],
            videoIndex: 0,
            verifyAttempts: 0,
            done: 0,
            skipped: 0,
            failures: [],
            single: false,
            mode: '',
            listUrl: '',
            startedAt: 0,
            updatedAt: 0,
            message: '',
            logs: [],
            settings: { speed: DEFAULT_SPEED, seek: true, api: true },
            lastSummary: null
        };
    }

    function loadState() {
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(STATE_KEY) || 'null'); } catch (e) { raw = null; }
        if (!raw || raw.v !== 1) return defaultState();
        const base = defaultState();
        const s = Object.assign(base, raw);
        s.settings = Object.assign(base.settings, raw.settings || {});
        if (!Array.isArray(s.queue)) s.queue = [];
        if (!Array.isArray(s.videos)) s.videos = [];
        if (!Array.isArray(s.activities)) s.activities = [];
        if (!Array.isArray(s.failures)) s.failures = [];
        if (!Array.isArray(s.logs)) s.logs = [];
        if (s.settings.speed !== 1 && s.settings.speed !== 2 && s.settings.speed !== 4 && s.settings.speed !== 8 && s.settings.speed !== 16) {
            s.settings.speed = DEFAULT_SPEED;
        }
        if (s.running && (!s.current || !s.queue.length)) {
            s.running = false;
            s.paused = false;
            s.phase = 'idle';
            s.current = null;
        }
        return s;
    }

    let state = loadState();
    let pageType = pageTypeOf();
    let processing = false;
    let workToken = 0;
    let apiBlocked = false;
    let apiWarningShown = false;
    let starting = false;
    let libraryCache = new Map();
    let uiState = { collapsed: false, left: null, top: null };
    try {
        const u = JSON.parse(localStorage.getItem(UI_KEY) || 'null');
        if (u && typeof u === 'object') uiState = Object.assign(uiState, u);
    } catch (e) { /* ignore */ }

    if (state.running && now() - (state.updatedAt || 0) > 30 * 60 * 1000) {
        state.paused = true;
        state.message = '上次任务已中断，点击「继续」恢复';
    }

    function saveState() {
        try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    function saveUiState() {
        try { localStorage.setItem(UI_KEY, JSON.stringify(uiState)); } catch (e) { /* ignore */ }
    }

    /* ============================================================
     * 登录与学习记录接口
     * ============================================================ */
    function readAuthToken(anyApp) {
        let fallback = null;
        let keys = [];
        try { keys = Object.keys(localStorage); } catch (e) { keys = []; }
        for (const key of keys) {
            const m = key.match(AUTH_KEY_RE);
            if (!m) continue;
            const raw = localStorage.getItem(key);
            const wrapper = safeJsonParse(raw, null);
            if (!wrapper) continue;
            const token = parseDeepJson(wrapper.value !== undefined ? wrapper.value : wrapper);
            if (!token || !token.mac_key || !token.access_token || token.user_id == null) continue;
            const info = {
                appId: m[1],
                userId: String(token.user_id),
                userIdNum: token.user_id,
                token
            };
            if (m[1] === SDP_APP_ID) return info;
            if (!anyApp) continue;
            if (!fallback) fallback = info;
        }
        return anyApp ? fallback : null;
    }

    function isLoggedIn() {
        if (readAuthToken(true)) return true;
        if (!$('[class*="user-un-login"]')) return true;
        return false;
    }

    function toBase64(bytes) {
        let s = '';
        const arr = new Uint8Array(bytes);
        for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
        return btoa(s);
    }

    const hmacKeyCache = new Map();
    async function getHmacKey(secret) {
        if (!hmacKeyCache.has(secret)) {
            hmacKeyCache.set(secret, await crypto.subtle.importKey(
                'raw', new TextEncoder().encode(secret),
                { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
            ));
        }
        return hmacKeyCache.get(secret);
    }

    async function apiRequest(path, method, body) {
        if (!state.settings.api) return { ok: false, disabled: true, error: '接口同步已关闭' };
        if (apiBlocked) return { ok: false, disabled: true, error: '接口暂不可用' };
        const auth = readAuthToken(true);
        if (!auth) return { ok: false, disabled: true, error: '未读取到登录令牌' };
        const url = STUDY_API + path;
        let headers;
        try {
            const nonce = Date.now() + ':' + Math.random().toString(36).slice(2, 10).toUpperCase();
            const u = new URL(url);
            const raw = nonce + '\n' + method + '\n' + u.pathname + u.search + '\n' + u.hostname + '\n';
            const mac = toBase64(await crypto.subtle.sign('HMAC', await getHmacKey(auth.token.mac_key), new TextEncoder().encode(raw)));
            headers = {
                'content-type': 'application/json',
                'authorization': 'MAC id="' + auth.token.access_token + '",nonce="' + nonce + '",mac="' + mac + '"',
                'sdp-app-id': auth.appId || SDP_APP_ID
            };
        } catch (e) {
            apiBlocked = true;
            return { ok: false, error: '签名失败：' + (e && e.message ? e.message : e) };
        }
        try {
            const res = await fetch(url, {
                method,
                headers,
                body: body != null ? JSON.stringify(body) : undefined,
                credentials: 'omit'
            });
            if (res.status === 401 || res.status === 403) {
                apiBlocked = true;
                return { ok: false, res, error: '接口鉴权失败（HTTP ' + res.status + '）' };
            }
            return { ok: res.ok, res };
        } catch (e) {
            apiBlocked = true;
            return { ok: false, error: '网络错误：' + (e && e.message ? e.message : e) };
        }
    }

    function warnApiOnce(msg) {
        if (apiWarningShown) return;
        apiWarningShown = true;
        log(msg);
    }

    async function apiGetStudyRecord(courseId) {
        const auth = readAuthToken(true);
        if (!auth) return { ok: false, disabled: true, error: '未读取到登录令牌' };
        const path = '/v1/study_details/' + encodeURIComponent(courseId) + '/' + encodeURIComponent(auth.userId);
        const out = await apiRequest(path, 'GET');
        if (!out.ok) {
            if (out.res && (out.res.status === 404 || out.res.status === 204)) return { ok: true, record: null };
            return out;
        }
        if (out.res.status === 204) return { ok: true, record: null };
        let text = '';
        try { text = await out.res.text(); } catch (e) { /* ignore */ }
        if (!text.trim()) return { ok: true, record: null };
        const record = safeJsonParse(text, null);
        return { ok: true, record };
    }

    async function apiPostStudyRecord(body) {
        return apiRequest('/v1/study_details', 'POST', body);
    }

    async function apiSavePlaybackPosition(resourceId, position) {
        if (!state.settings.api) return { ok: false, disabled: true };
        if (apiBlocked) return { ok: false, disabled: true };
        const auth = readAuthToken(true);
        if (!auth) return { ok: false, disabled: true };
        const path = '/v1/resource_learning_positions/' +
            encodeURIComponent(resourceId) + '/' + encodeURIComponent(auth.userId);
        return apiRequest(path, 'PUT', { position });
    }

    function mergeExtInfo(ext, item) {
        const out = Object.assign({}, ext || {});
        out.cv = out.cv || 1;
        out.platform = out.platform || 'web';
        if (!out.tags) out.tags = (item.g && item.g.length) ? item.g.join(',') : '学AI';
        if (!out.origin) out.origin = item.g && item.g.length ? item.g[0] : 'AI素养专区';
        if (!out.library_id) out.library_id = item.l || '';
        if (!out.sub_catalog_type) out.sub_catalog_type = item.l || '';
        out.additional_params = Object.assign({}, out.additional_params || {});
        if (item.l) out.additional_params.library_id = out.additional_params.library_id || item.l;
        out.activity_progress = Object.assign({}, out.activity_progress || {});
        out.resource_progress = Object.assign({}, out.resource_progress || {});
        out.resource_max_pos = Object.assign({}, out.resource_max_pos || {});
        out.activity_last_learning_resource = Object.assign({}, out.activity_last_learning_resource || {});
        out.miniwork_progress = out.miniwork_progress || {};
        out.activity_exam_progress = out.activity_exam_progress || {};
        out.activity_event = out.activity_event || {};
        out.resource_study_time_ignore = out.resource_study_time_ignore || [];

        for (const act of state.activities || []) {
            out.activity_progress[act.id] = 2;
            let lastRes = null;
            for (const res of act.resources || []) {
                out.resource_progress[res.id] = 2;
                const duration = Number(res.duration) || 0;
                out.resource_max_pos[res.id] = {
                    pos: duration > 0 ? duration + 1 : 1,
                    type: res.isVideo ? 'video' : 'document'
                };
                lastRes = res.id;
            }
            if (lastRes) out.activity_last_learning_resource[act.id] = lastRes;
            out.last_learning_activity = { activity_id: act.id, title: act.title || '' };
        }
        return out;
    }

    async function markCourseCompleteViaApi(item) {
        if (!state.settings.api) return { ok: false, disabled: true };
        if (!readAuthToken(true)) return { ok: false, disabled: true, error: '未读取到登录令牌' };

        const current = await apiGetStudyRecord(item.i);
        if (!current.ok) {
            return current;
        }
        let record = current.record;
        if (record && Number(record.status) === 2) return { ok: true, already: true, record };

        let beforeExt = {};
        if (record) beforeExt = safeJsonParse(record.ext_info, {});
        const ext = mergeExtInfo(beforeExt, item);
        const auth = readAuthToken(true);
        const body = {
            user_id: record && record.user_id != null ? record.user_id : (auth ? auth.userIdNum : undefined),
            resource_id: item.i,
            resource_name: item.t || (record && record.resource_name) || '',
            resource_type: (record && record.resource_type) || 't_course',
            catalog_type: (record && record.catalog_type) || 'teacherTraining',
            topic_type: (record && record.topic_type) || item.i,
            progress: 100,
            status: 1,
            ext_info: JSON.stringify(ext)
        };

        const first = await apiPostStudyRecord(body);
        if (!first.ok) return first;

        await sleep(500);
        let check = await apiGetStudyRecord(item.i);
        if (check.ok && check.record && Number(check.record.status) === 2) {
            return { ok: true, record: check.record };
        }

        body.status = 2;
        const second = await apiPostStudyRecord(body);
        if (!second.ok) return second;

        await sleep(500);
        check = await apiGetStudyRecord(item.i);
        if (check.ok && check.record && Number(check.record.status) === 2) {
            return { ok: true, record: check.record };
        }
        return { ok: false, error: '学习记录尚未变为已完成' };
    }

    /* ============================================================
     * 学习记录接口失败时，仍然可以依靠页面上报；这里只做日志
     * ============================================================ */
    function log(msg, render) {
        const text = String(msg);
        state.logs.push({ t: now(), m: text });
        if (state.logs.length > 12) state.logs.splice(0, state.logs.length - 12);
        state.message = text;
        state.updatedAt = now();
        saveState();
        console.log('[AI素养助手]', text);
        if (render !== false) renderUI();
    }

    /* ============================================================
     * 从页面 / 静态目录读取课程
     * ============================================================ */
    function readQuery() {
        return {
            courseId: query().get('courseId') || '',
            resourceId: query().get('resourceId') || '',
            libraryId: query().get('libraryId') || ''
        };
    }

    function getReactCourseItem(card) {
        if (!card) return null;
        const key = Object.keys(card).find((k) => k.startsWith('__reactFiber$'));
        if (!key) return null;
        let f = card[key];
        for (let i = 0; i < 40 && f; i++) {
            const p = f.memoizedProps;
            if (p && p.item && p.item.unit_id) return p.item;
            f = f.return;
        }
        return null;
    }

    function cardStatus(card) {
        const img = card.querySelector('[class*="card-progress"]');
        const src = img ? (img.getAttribute('src') || '') : '';
        if (src.indexOf('learning-3') !== -1) return 'complete';
        if (src.indexOf('learning-2') !== -1) return 'learning';
        if (src.indexOf('learning-1') !== -1) return 'notstart';
        return 'unknown';
    }

    function collectVisibleCourses() {
        const cards = $$(CARD_SELECTOR);
        const out = [];
        for (const card of cards) {
            const item = getReactCourseItem(card);
            if (!item || item.type !== 't_course') continue;
            out.push({
                id: item.unit_id,
                title: item.title,
                libraryId: item.library_id || '',
                tags: Array.isArray(item.tags) ? item.tags : [],
                status: cardStatus(card),
                raw: item
            });
        }
        return uniqueBy(out, (x) => x.id);
    }

    function activeAiTab() {
        const active = $('[class*="base-section-nav-active"]');
        if (active && /学AI/.test((active.textContent || ''))) return true;
        if (active && !/学AI/.test((active.textContent || ''))) return false;
        return !!$('.fish-radio-tag-wrapper') && /AI素养测评学习/.test(document.body ? document.body.innerText : '');
    }

    function selectedFilters() {
        const labels = $$('.fish-radio-tag-wrapper-checked');
        return labels.map((label) => {
            const input = label.querySelector('input');
            return {
                text: (label.textContent || '').trim(),
                value: input ? (input.value || '') : ''
            };
        }).filter((x) => x.text || x.value);
    }

    function currentLibraryId(visible) {
        const withLib = visible.find((x) => x.libraryId);
        if (withLib) return withLib.libraryId;
        const q = readQuery().libraryId;
        if (q) return q;
        const urls = performance.getEntriesByType('resource').map((e) => e.name);
        for (const u of urls) {
            const m = u.match(/\/libraries\/([0-9a-fA-F-]{36})\/contents\/actions\/full\/adapter\//);
            if (m) return m[1];
        }
        return '';
    }

    async function fetchJson(url) {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
    }

    function adapterParts(libraryId) {
        const urls = performance.getEntriesByType('resource').map((e) => e.name);
        const adapters = new Set();
        const files = new Set();
        for (const u of urls) {
            if (u.indexOf('/libraries/' + libraryId + '/contents/actions/full/adapter/') === -1) continue;
            if (/\/files\/\d+\.json(?:\?|$)/.test(u)) files.add(u);
            else if (/\.json(?:\?|$)/.test(u) && u.indexOf('/files/') === -1) adapters.add(u);
        }
        for (const f of Array.from(files)) {
            adapters.add(f.replace(/\/files\/\d+\.json(?:\?.*)?$/, '.json'));
        }
        return { adapters: Array.from(adapters), files: Array.from(files) };
    }

    // 读取当前馆藏的全部课程。页面首屏可能只展示当前筛选结果，
    // 但底层目录接口会返回该馆藏的全部课程，正好可以用于「全部课程」。
    async function loadLibraryCourses(libraryId) {
        if (!libraryId) return { items: [], complete: false };
        if (libraryCache.has(libraryId)) return libraryCache.get(libraryId);

        const promise = (async () => {
            const parts = adapterParts(libraryId);
            const adapters = new Set(parts.adapters);
            const files = new Set(parts.files);
            let complete = false;

            for (const adapterUrl of Array.from(adapters)) {
                try {
                    const wrapper = await fetchJson(adapterUrl);
                    if (wrapper && Array.isArray(wrapper.files)) {
                        for (const p of wrapper.files) {
                            try { files.add(new URL(p, new URL(adapterUrl).origin).href); } catch (e) { /* ignore */ }
                        }
                    }
                } catch (e) { /* try other adapters */ }
            }

            const all = [];
            for (const fileUrl of Array.from(files)) {
                try {
                    const data = await fetchJson(fileUrl);
                    if (Array.isArray(data)) all.push(...data);
                } catch (e) { /* ignore */ }
            }

            const normalized = uniqueBy(all
                .filter((x) => x && x.unit_id && x.type === 't_course' && (!x.library_id || x.library_id === libraryId))
                .map((x) => ({
                    unit_id: x.unit_id,
                    title: x.title || '',
                    library_id: x.library_id || libraryId,
                    tags: Array.isArray(x.tags) ? x.tags : []
                })), (x) => x.unit_id);

            if (normalized.length > 0) complete = true;
            const result = { items: normalized, complete };
            if (complete) libraryCache.set(libraryId, result);
            return result;
        })();

        libraryCache.set(libraryId, promise);
        try {
            const resolved = await promise;
            libraryCache.set(libraryId, resolved);
            return resolved;
        } catch (e) {
            libraryCache.delete(libraryId);
            return { items: [], complete: false };
        }
    }

    function moduleRankOf(tags) {
        const names = (tags || []).map((t) => t.title || t);
        if (names.includes('基础课程')) return 0;
        if (names.includes('专题课程')) return 1;
        if (names.includes('案例课程')) return 2;
        return 3;
    }

    function makeQueueItem(x) {
        return {
            i: x.unit_id || x.id,
            t: x.title || '',
            l: x.library_id || x.libraryId || '',
            g: (x.tags || []).map((t) => t.title || t).filter(Boolean)
        };
    }

    async function buildQueue(mode) {
        const visible = collectVisibleCourses();
        const libId = currentLibraryId(visible);
        const filters = selectedFilters();
        let source;
        let libraryData = null;

        if (mode === 'all') {
            libraryData = await loadLibraryCourses(libId);
            if (!libraryData.items.length) return { error: '没有读到完整课程目录，请刷新页面后重试。' };
            source = libraryData.items;
        } else {
            libraryData = await loadLibraryCourses(libId);
            if (libraryData.items.length > 0) {
                const ids = filters.map((f) => f.value).filter(Boolean);
                source = ids.length
                    ? libraryData.items.filter((it) => ids.every((id) => (it.tags || []).some((tag) => tag.id === id || tag.code === id)))
                    : libraryData.items.slice();
                if (!source.length && visible.length) {
                    // 页面的标签结构若发生变化，用当前可见卡片兜底。
                    source = visible.map((x) => ({
                        unit_id: x.id,
                        title: x.title,
                        library_id: x.libraryId,
                        tags: x.tags
                    }));
                }
            } else if (visible.length) {
                source = visible.map((x) => ({
                    unit_id: x.id,
                    title: x.title,
                    library_id: x.libraryId,
                    tags: x.tags
                }));
            } else {
                return { error: '当前筛选没有读到课程，请刷新页面后重试。' };
            }
        }

        const completeIds = new Set(visible.filter((x) => x.status === 'complete').map((x) => x.id));
        let list = uniqueBy(source.filter((x) => x.unit_id && x.title), (x) => x.unit_id);
        list = list.filter((x) => !completeIds.has(x.unit_id));

        const queue = list.map(makeQueueItem)
            .filter((x) => x.i)
            .sort((a, b) => {
                const ra = moduleRankOf(a.g);
                const rb = moduleRankOf(b.g);
                if (ra !== rb) return ra - rb;
                return a.t.localeCompare(b.t, 'zh-CN', { numeric: true });
            });
        return { queue, visibleCount: visible.length, libraryCount: libraryData ? libraryData.items.length : 0, filters };
    }

    /* ============================================================
     * 课程结构
     * ============================================================ */
    function perfUrlFor(fragment) {
        const urls = performance.getEntriesByType('resource').map((e) => e.name);
        return urls.find((u) => u.indexOf(fragment) !== -1) || '';
    }

    async function fetchFirstJson(urls) {
        let lastError = null;
        for (const url of urls) {
            try {
                const data = await fetchJson(url);
                if (data) return data;
            } catch (e) { lastError = e; }
        }
        throw lastError || new Error('no data');
    }

    function parseCourseActivities(fulls) {
        const activities = [];
        const videos = [];
        const seenActivities = new Set();
        const seenVideos = new Set();

        function walk(node) {
            if (!node) return;
            const rel = node.relations && node.relations.activity;
            if (rel) {
                const aid = rel.id || node.node_id;
                if (aid && !seenActivities.has(aid)) {
                    seenActivities.add(aid);
                    const resources = [];
                    for (const r of (rel.activity_resources || [])) {
                        const rid = r.resource_id || r.id;
                        if (!rid) continue;
                        const rtype = r.resource_type || r.type || '';
                        const vx = r.video_extend || null;
                        const isVideo = !!vx || /video/i.test(rtype) || rtype === 'assets_video' || rtype === 'x_video';
                        let duration = 0;
                        if (vx && vx.duration != null) duration = Number(vx.duration) || 0;
                        if (!duration && r.study_time != null) duration = Number(r.study_time) || 0;
                        if (!duration && rel.study_time != null) duration = Number(rel.study_time) || 0;
                        const res = {
                            id: rid,
                            activityId: aid,
                            type: rtype,
                            isVideo,
                            title: (vx && vx.title) || r.title || rel.name || node.node_name || '视频',
                            duration
                        };
                        resources.push(res);
                        if (isVideo && !seenVideos.has(rid)) {
                            seenVideos.add(rid);
                            videos.push(res);
                        }
                    }
                    activities.push({
                        id: aid,
                        title: rel.name || node.node_name || '',
                        resources
                    });
                }
            }
            if (Array.isArray(node.child_nodes)) node.child_nodes.forEach(walk);
        }

        (fulls && fulls.nodes ? fulls.nodes : []).forEach(walk);
        return { activities, videos };
    }

    async function fetchCourseStructure(courseId) {
        const relFragment = '/business_courses/' + courseId + '/course_relative_infos/zh-CN.json';
        const relUrls = [];
        const perfRel = perfUrlFor(relFragment);
        if (perfRel) relUrls.push(perfRel);
        for (const host of CDN_HOSTS) relUrls.push(host + '/teach/s_course/v2' + relFragment);
        const rel = await fetchFirstJson(Array.from(new Set(relUrls)));
        const detail = rel && rel.course_detail ? rel.course_detail : {};
        const actSetId = detail.activity_set_id || (rel && rel.activity_set_id);
        if (!actSetId) throw new Error('课程没有活动集合');

        const fullFragment = '/activity_sets/' + actSetId + '/fulls.json';
        const fullUrls = [];
        const perfFull = perfUrlFor(fullFragment);
        if (perfFull) fullUrls.push(perfFull);
        for (const host of CDN_HOSTS) fullUrls.push(host + '/teach/s_course/v2' + fullFragment);
        const fulls = await fetchFirstJson(Array.from(new Set(fullUrls)));
        const parsed = parseCourseActivities(fulls);
        return {
            detail,
            activitySetId: actSetId,
            activities: parsed.activities,
            videos: parsed.videos
        };
    }

    /* ============================================================
     * 页面导航与队列
     * ============================================================ */
    function currentQueueItem() {
        if (!state.current && state.queue[state.index]) {
            state.current = state.queue[state.index];
        }
        return state.current;
    }

    function courseIndexUrl(item) {
        const p = new URLSearchParams();
        p.set('courseId', item.i);
        if (item.l) p.set('libraryId', item.l);
        return location.origin + COURSE_PATH + '?' + p.toString();
    }

    function courseVideoUrl(item, video) {
        const p = new URLSearchParams();
        p.set('courseId', item.i);
        if (item.l) p.set('libraryId', item.l);
        p.set('resourceId', video.resourceId || video.id);
        return location.origin + VIDEO_PATH + '?' + p.toString();
    }

    function navigateTo(url) {
        try {
            saveState();
            location.href = url;
        } catch (e) { /* ignore */ }
    }

    function setPhase(phase) {
        state.phase = phase;
        state.updatedAt = now();
        saveState();
    }

    function resetCourseProgress() {
        state.videos = [];
        state.activities = [];
        state.videoIndex = 0;
        state.verifyAttempts = 0;
    }

    function gotoCourse() {
        const item = currentQueueItem();
        if (!item) { finishRun(); return; }
        setPhase('course');
        resetCourseProgress();
        navigateTo(courseIndexUrl(item));
    }

    function gotoCurrentVideo() {
        const item = currentQueueItem();
        const video = state.videos[state.videoIndex];
        if (!item || !video) { gotoCourse(); return; }
        setPhase('video');
        navigateTo(courseVideoUrl(item, video));
    }

    function routeByState() {
        if (state.phase === 'video' && state.videos.length) {
            if (state.videoIndex >= state.videos.length) gotoCourse();
            else gotoCurrentVideo();
        } else {
            gotoCourse();
        }
    }

    function advanceCourse() {
        if (state.single || state.index + 1 >= state.queue.length) {
            finishRun();
            return;
        }
        state.index++;
        state.current = state.queue[state.index];
        setPhase('course');
        resetCourseProgress();
        saveState();
        navigateTo(courseIndexUrl(state.current));
    }

    function skipCurrentCourse(reason) {
        if (!state.running) return;
        state.skipped++;
        log('跳过已完成：' + ((state.current && state.current.t) || '') + (reason ? '（' + reason + '）' : ''));
        saveState();
        advanceCourse();
    }

    function completeCurrentCourse(reason) {
        if (!state.running) return;
        state.done++;
        log('已完成：' + ((state.current && state.current.t) || '') + (reason ? ' · ' + reason : ''));
        saveState();
        advanceCourse();
    }

    function failCurrentCourse(reason) {
        if (!state.running) return;
        const item = currentQueueItem() || {};
        state.failures.push({
            i: item.i || '',
            t: item.t || '',
            l: item.l || '',
            g: item.g || [],
            reason: reason || '未知原因'
        });
        log('未确认完成：' + (item.t || '') + '（' + (reason || '未知原因') + '）');
        saveState();
        advanceCourse();
    }

    function finishRun() {
        const summary = {
            total: state.queue.length,
            done: state.done,
            skipped: state.skipped,
            failures: state.failures.slice(),
            at: now(),
            single: !!state.single,
            listUrl: state.listUrl || '',
            mode: state.mode || ''
        };
        state.lastSummary = summary;
        state.running = false;
        state.paused = false;
        state.phase = 'idle';
        state.current = null;
        state.videos = [];
        state.activities = [];
        state.videoIndex = 0;
        state.queue = [];
        state.updatedAt = now();
        state.message = summary.failures.length
            ? '处理结束：完成 ' + summary.done + '，跳过 ' + summary.skipped + '，未确认 ' + summary.failures.length
            : '全部处理完成：完成 ' + summary.done + '，跳过 ' + summary.skipped;
        state.logs.push({ t: now(), m: state.message });
        if (state.logs.length > 12) state.logs.splice(0, state.logs.length - 12);
        workToken++;
        saveState();
        releaseVideoPlayback();
        renderUI();

        if (summary.listUrl && !summary.single && summary.failures.length === 0) {
            const target = summary.listUrl;
            setTimeout(() => {
                if (!state.running) navigateTo(target);
            }, 1500);
        }
    }

    function beginQueue(queue, opts) {
        const options = opts || {};
        state.queue = queue;
        state.index = 0;
        state.current = null;
        state.single = !!options.single;
        state.mode = options.mode || '';
        state.listUrl = options.listUrl || '';
        state.videos = [];
        state.activities = [];
        state.videoIndex = 0;
        state.verifyAttempts = 0;
        state.done = 0;
        state.skipped = 0;
        state.failures = [];
        state.lastSummary = null;
        state.running = true;
        state.paused = false;
        state.phase = 'course';
        state.startedAt = now();
        state.updatedAt = now();
        state.logs = [];
        state.message = '准备开始：' + queue.length + ' 门课程';
        apiBlocked = false;
        apiWarningShown = false;
        const auth = readAuthToken(true);
        log((auth ? '已检测到登录状态，接口同步可用' : '未检测到接口令牌，将只依赖页面播放记录') + '；共 ' + queue.length + ' 门课程');
        saveState();
        currentQueueItem();
        renderUI();
        gotoCourse();
    }

    function stopCurrentRun() {
        workToken++;
        state.running = false;
        state.paused = false;
        state.phase = 'idle';
        state.queue = [];
        state.index = 0;
        state.current = null;
        state.videos = [];
        state.activities = [];
        state.videoIndex = 0;
        state.message = '已停止';
        state.updatedAt = now();
        saveState();
        releaseVideoPlayback();
        renderUI();
    }

    function pauseNativeVideo() {
        try {
            const video = pickVideo();
            if (video) HTMLMediaElement.prototype.pause.call(video);
        } catch (e) { /* ignore */ }
    }

    function releaseVideoPlayback() {
        try {
            const video = pickVideo();
            if (!video) return;
            video.muted = false;
            video.playbackRate = 1;
            HTMLMediaElement.prototype.pause.call(video);
        } catch (e) { /* ignore */ }
    }

    /* ============================================================
     * 自动工作调度
     * ============================================================ */
    function isActive(token) {
        return state.running && !state.paused && token === workToken;
    }

    let kickPending = false;
    function kickWork(delay) {
        if (kickPending) return;
        const run = () => {
            kickPending = false;
            if (!state.running || state.paused) return;
            if (processing) {
                kickWork(300);
                return;
            }
            const token = ++workToken;
            processing = true;
            processCurrentPage(token)
                .catch((err) => {
                    console.error('[AI素养助手] 处理异常', err);
                    log('处理异常：' + (err && err.message ? err.message : err));
                })
                .finally(() => {
                    processing = false;
                });
        };
        kickPending = true;
        setTimeout(run, delay || 0);
    }

    /* ============================================================
     * 页面处理
     * ============================================================ */
    function pauseForLogin() {
        state.paused = true;
        state.message = '登录状态已失效，请重新登录后点击「继续」';
        workToken++;
        saveState();
        pauseNativeVideo();
        renderUI();
    }

    async function waitForCourseIndex(token, timeout) {
        const start = now();
        const limit = timeout || 40000;
        while (now() - start < limit) {
            if (!isActive(token)) return { aborted: true };
            const titleEl = $('[class*="CourseIndex-module_course-info__title"]') || $('[class*="CourseIndex-module_course-info"] h1');
            const statusEl = $('[class*="CourseIndex-module_progress-info"]');
            if (titleEl && statusEl) {
                return {
                    ready: true,
                    title: (titleEl.textContent || '').replace(/\s+/g, ' ').trim(),
                    status: (statusEl.textContent || '').replace(/\s+/g, ' ').trim()
                };
            }
            await sleep(500);
        }
        return { ready: false };
    }

    function statusIsComplete(statusText) {
        const text = (statusText || '').replace(/\s+/g, '');
        return /已完成|已学完|已结束/.test(text);
    }

    function readVisibleProgress() {
        const el = $('[class*="CourseIndex-module_progress-info"]');
        const text = el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const pctEl = $('[class*="CourseIndex-module_course-progress"] .fish-progress-text') ||
            $('.fish-progress-text');
        const pct = pctEl ? parseInt((pctEl.textContent || '').replace(/[^0-9]/g, ''), 10) : NaN;
        return { text, percent: Number.isFinite(pct) ? pct : null, complete: statusIsComplete(text) || pct >= 100 };
    }

    async function processCourseIndex(token) {
        const item = currentQueueItem();
        if (!item) { finishRun(); return; }
        log('读取课程：' + (item.t || item.i));
        const info = await waitForCourseIndex(token, 40000);
        if (info.aborted || !isActive(token)) return;
        if (!info.ready) { failCurrentCourse('课程页面加载超时'); return; }
        if (info.title) item.t = info.title;

        const isVerify = state.phase === 'verify';
        const status = readVisibleProgress();
        const alreadyComplete = status.complete;

        if (isVerify) {
            if (alreadyComplete) {
                completeCurrentCourse('页面确认');
                return;
            }
            if (state.verifyAttempts < 2) {
                state.verifyAttempts++;
                state.message = '等待平台更新完成状态（第 ' + state.verifyAttempts + ' 次刷新）';
                saveState();
                await sleep(2200);
                if (!isActive(token)) return;
                location.reload();
                return;
            }
            failCurrentCourse('平台未显示已完成');
            return;
        }

        if (alreadyComplete) {
            skipCurrentCourse('页面显示已完成');
            return;
        }

        if (state.settings.api && !apiBlocked) {
            const pre = await apiGetStudyRecord(item.i);
            if (!isActive(token)) return;
            if (pre.ok && pre.record && Number(pre.record.status) === 2) {
                skipCurrentCourse('接口记录已完成');
                return;
            }
            if (!pre.ok && pre.error && !pre.disabled) {
                warnApiOnce('读取学习记录失败：' + pre.error);
            }
        }

        let structure;
        try {
            structure = await fetchCourseStructure(item.i);
        } catch (e) {
            failCurrentCourse('课程视频列表读取失败：' + (e && e.message ? e.message : e));
            return;
        }
        if (!isActive(token)) return;
        if (!structure.videos.length) {
            if (!state.settings.api) {
                failCurrentCourse('该课程没有可播放的视频');
                return;
            }
            state.activities = structure.activities;
            state.videos = [];
            state.videoIndex = 0;
            state.updatedAt = now();
            saveState();
            log('该课程没有视频，尝试同步完成记录');
            const apiResult = await markCourseCompleteViaApi(item);
            if (!isActive(token)) return;
            if (apiResult.ok) completeCurrentCourse('接口确认');
            else failCurrentCourse('接口确认失败：' + (apiResult.error || '未知错误'));
            return;
        }

        state.activities = structure.activities;
        state.videos = structure.videos;
        state.videoIndex = 0;
        state.verifyAttempts = 0;
        if (!item.l && structure.detail) {
            const contextId = structure.detail.context_id || '';
            const m = String(contextId).match(/^library:([^.]+)/);
            if (m) item.l = m[1];
        }
        state.updatedAt = now();
        saveState();
        log('开始课程：' + (item.t || item.i) + '，共 ' + state.videos.length + ' 个视频');
        gotoCurrentVideo();
    }

    function pickVideo() {
        const list = $$('video');
        if (!list.length) return null;
        return list.find((v) => v.closest('.course-video')) ||
            list.find((v) => v.offsetWidth > 0 && v.offsetHeight > 0) ||
            list[0];
    }

    async function waitForVideo(token, timeout) {
        const start = now();
        const limit = timeout || 45000;
        while (now() - start < limit) {
            if (!isActive(token)) return null;
            const video = pickVideo();
            if (video && video.readyState >= 1 && isFinite(video.duration) && video.duration > 0) return video;
            await sleep(400);
        }
        return null;
    }

    function installPauseGuard(video) {
        if (!video || video.__ashPauseGuard) return;
        video.__ashPauseGuard = true;
        video.pause = function () {
            if (state.running && !state.paused) {
                const current = Number(this.currentTime) || 0;
                const duration = Number(this.duration) || 0;
                if (!this.ended && (!isFinite(duration) || current < duration - 0.4)) {
                    return undefined;
                }
            }
            return HTMLMediaElement.prototype.pause.apply(this, arguments);
        };
    }

    function dismissBlockingUi() {
        const re = /倍速|检测到|暂停学习|学习已暂停|完整观看|看完视频|系统检测/;
        const boxes = $$('.fish-modal, .fish-message-box, .fish-dialog, .fish-notification, .fish-modal-wrap, .fish-message');
        for (const box of boxes) {
            if (!box || box.offsetParent === null) continue;
            const text = box.innerText || '';
            if (!re.test(text)) continue;
            const buttons = $$('button', box);
            const hit = buttons.find((b) => /继续|确定|知道了|我已知晓|关闭|OK/i.test((b.textContent || '').trim()));
            if (hit) {
                try { hit.click(); } catch (e) { /* ignore */ }
            }
        }
    }

    async function playVideoToEnd(token, video) {
        if (!video) return 'timeout';
        installPauseGuard(video);
        const speed = Math.max(1, Number(state.settings.speed) || DEFAULT_SPEED);
        const seekMode = !!state.settings.seek;
        try { video.muted = true; } catch (e) { /* ignore */ }
        try { video.playbackRate = speed; } catch (e) { /* ignore */ }
        let lastDismiss = 0;
        dismissBlockingUi();

        for (let attempt = 0; attempt < 2; attempt++) {
            if (!isActive(token)) return 'paused';
            try {
                if (seekMode) {
                    const d = Number(video.duration);
                    if (isFinite(d) && d > 0) video.currentTime = Math.max(0, d - 0.6);
                } else if (attempt === 0) {
                    video.currentTime = 0;
                }
            } catch (e) { /* ignore */ }
            try { await video.play(); } catch (e) { /* ignore */ }

            const dur = Number(video.duration) || 0;
            const timeout = seekMode
                ? 60000
                : Math.max(60000, (dur / speed) * 1000 + 60000);
            const start = now();
            while (now() - start < timeout) {
                if (!isActive(token)) return 'paused';
                if (video.ended) return 'ended';
                if (now() - lastDismiss > 1200) {
                    lastDismiss = now();
                    dismissBlockingUi();
                }
                const d = Number(video.duration) || 0;
                if (!isFinite(video.duration) || d <= 0) {
                    await sleep(300);
                    continue;
                }
                try {
                    if (video.playbackRate !== speed) video.playbackRate = speed;
                    if (!video.muted) video.muted = true;
                } catch (e) { /* ignore */ }
                if (video.paused && !video.ended) {
                    try { await video.play(); } catch (e) { /* ignore */ }
                }
                if (seekMode && isFinite(d) && d > 0 && video.currentTime < d - 1.2) {
                    try { video.currentTime = Math.max(0, d - 0.6); } catch (e) { /* ignore */ }
                }
                if (video.ended) return 'ended';
                await sleep(250);
            }

            if (seekMode) {
                // 某些播放器在极短时间内跳转到结尾时不会触发 ended，直接跳到末尾再播放一次。
                try {
                    const d = Number(video.duration) || 0;
                    if (isFinite(d) && d > 0) video.currentTime = d;
                    await video.play();
                } catch (e) { /* ignore */ }
                await sleep(400);
                if (video.ended) return 'ended';
            }
        }
        return 'timeout';
    }

    async function processCourseDetail(token) {
        const item = currentQueueItem();
        if (!item) { finishRun(); return; }
        if (!state.videos.length) {
            log('重新读取课程视频列表…');
            try {
                const structure = await fetchCourseStructure(item.i);
                if (!isActive(token)) return;
                state.activities = structure.activities;
                state.videos = structure.videos;
                if (state.videoIndex >= state.videos.length) state.videoIndex = 0;
                saveState();
            } catch (e) {
                failCurrentCourse('课程视频列表读取失败');
                return;
            }
            if (!state.videos.length) {
                state.phase = 'verify';
                saveState();
                navigateTo(courseIndexUrl(item));
                return;
            }
        }

        const q = readQuery();
        let currentVideo = state.videos[state.videoIndex];
        if (!currentVideo) {
            state.phase = 'verify';
            saveState();
            navigateTo(courseIndexUrl(item));
            return;
        }
        if (q.resourceId) {
            const idx = state.videos.findIndex((v) => v.resourceId === q.resourceId || v.id === q.resourceId);
            if (idx !== -1 && idx !== state.videoIndex) {
                state.videoIndex = idx;
                currentVideo = state.videos[idx];
                saveState();
            } else if (idx === -1) {
                navigateTo(courseVideoUrl(item, currentVideo));
                return;
            }
        }

        log('播放视频 ' + (state.videoIndex + 1) + '/' + state.videos.length + '：' + currentVideo.title);
        const video = await waitForVideo(token, 45000);
        if (!video) {
            if (!isActive(token)) return;
            failCurrentCourse('视频加载超时');
            return;
        }

        const result = await playVideoToEnd(token, video);
        if (result === 'paused') return;
        if (result === 'timeout') {
            failCurrentCourse('视频未能播放到结尾');
            return;
        }

        if (state.settings.api) {
            try {
                const position = Math.max(1, Math.ceil(Number(video.duration) || currentVideo.duration || 0) + 1);
                const posResult = await apiSavePlaybackPosition(currentVideo.resourceId || currentVideo.id, position);
                if (!posResult.ok && !posResult.disabled) {
                    warnApiOnce('播放位置同步失败：' + (posResult.error || '未知错误') + '，继续使用页面记录');
                }
            } catch (e) { /* ignore */ }
        }
        if (!isActive(token)) return;

        state.videoIndex++;
        state.updatedAt = now();
        saveState();
        if (state.videoIndex < state.videos.length) {
            gotoCurrentVideo();
            return;
        }

        // 本课程所有视频已经到头。先用页面自己的逻辑回写完成记录（如果可用），
        // 失败时再跳回课程详情页，让平台自己的进度记录有机会刷新。
        if (state.settings.api) {
            log('课程视频已全部到头，同步完成记录…');
            const apiResult = await markCourseCompleteViaApi(item);
            if (!isActive(token)) return;
            if (apiResult.ok) {
                completeCurrentCourse('接口确认');
                return;
            }
            warnApiOnce('接口同步未确认完成：' + (apiResult.error || '未知错误'));
        }

        state.phase = 'verify';
        state.verifyAttempts = 0;
        state.updatedAt = now();
        saveState();
        log('视频已全部到头，等待平台确认完成状态');
        await sleep(1200);
        if (!isActive(token)) return;
        navigateTo(courseIndexUrl(item));
    }

    async function processCurrentPage(token) {
        if (!isActive(token)) return;
        const type = pageTypeOf();
        pageType = type;
        updateVisibility();
        if (!state.current && state.queue[state.index]) state.current = state.queue[state.index];
        if (!state.current) { finishRun(); return; }
        if (!isLoggedIn()) { pauseForLogin(); return; }

        if (type === 'list') {
            log('当前不在课程页面，返回任务中的课程');
            routeByState();
            return;
        }
        if (type === 'courseIndex') {
            const q = readQuery();
            if (q.courseId && q.courseId !== state.current.i) { routeByState(); return; }
            if (state.phase === 'video' && state.videos.length) {
                if (state.videoIndex >= state.videos.length) {
                    state.phase = 'verify';
                    saveState();
                    await processCourseIndex(token);
                } else {
                    gotoCurrentVideo();
                }
                return;
            }
            await processCourseIndex(token);
            return;
        }
        if (type === 'courseDetail') {
            const q = readQuery();
            if (q.courseId && q.courseId !== state.current.i) { routeByState(); return; }
            if (state.phase === 'verify') { navigateTo(courseIndexUrl(state.current)); return; }
            if (state.phase !== 'video') { routeByState(); return; }
            await processCourseDetail(token);
        }
    }

    /* ============================================================
     * 设置、开始、暂停
     * ============================================================ */
    async function startRun(kind) {
        if (state.running || starting) return;
        if (!isLoggedIn()) {
            state.message = '请先登录国家智慧教育平台后再开始';
            saveState();
            renderUI();
            return;
        }
        starting = true;
        renderUI();
        try {
            if (kind === 'filter' || kind === 'all') {
                if (!activeAiTab()) {
                    state.message = '请先切换到「AI素养专区 → 学AI」页面';
                    saveState();
                    renderUI();
                    return;
                }
                state.message = kind === 'all' ? '正在读取全部学AI课程…' : '正在读取当前筛选课程…';
                renderUI();
                const built = await buildQueue(kind);
                if (built.error) {
                    state.message = built.error;
                    saveState();
                    renderUI();
                    return;
                }
                if (!built.queue.length) {
                    state.message = kind === 'all' ? '没有读取到可处理的课程' : '当前筛选中的课程均已完成';
                    saveState();
                    renderUI();
                    return;
                }
                if (built.queue.length > 20) {
                    const ok = window.confirm('即将处理 ' + built.queue.length + ' 门课程，已完成的会自动跳过。\n任务会连续自动翻页并播放，建议保持页面打开。\n是否继续？');
                    if (!ok) {
                        state.message = '已取消';
                        renderUI();
                        return;
                    }
                }
                beginQueue(built.queue, {
                    single: false,
                    listUrl: location.href,
                    mode: kind
                });
                return;
            }

            if (kind === 'single') {
                const q = readQuery();
                if (!q.courseId) {
                    state.message = '没有读取到当前课程 ID';
                    saveState();
                    renderUI();
                    return;
                }
                const item = {
                    i: q.courseId,
                    t: courseTitleFromDom() || '当前课程',
                    l: q.libraryId || '',
                    g: []
                };
                beginQueue([item], { single: true, listUrl: '', mode: 'single' });
            }
        } catch (e) {
            state.message = '开始失败：' + (e && e.message ? e.message : e);
            console.error(e);
            renderUI();
        } finally {
            starting = false;
            renderUI();
        }
    }

    function togglePause() {
        if (!state.running) return;
        state.paused = !state.paused;
        if (state.paused) {
            workToken++;
            state.message = '已暂停';
            pauseNativeVideo();
        } else {
            state.message = '继续执行';
            state.updatedAt = now();
            kickWork(300);
        }
        saveState();
        renderUI();
    }

    function returnToList() {
        const target = state.lastSummary && state.lastSummary.listUrl;
        if (target) navigateTo(target);
    }

    function retryFailed() {
        if (state.running) return;
        const summary = state.lastSummary;
        const failed = summary && Array.isArray(summary.failures) ? summary.failures : [];
        if (!failed.length) return;
        const queue = failed.map((x) => ({
            i: x.i,
            t: x.t || x.i,
            l: x.l || '',
            g: Array.isArray(x.g) ? x.g : []
        }));
        beginQueue(queue, {
            single: false,
            listUrl: pathOrOriginList(),
            mode: 'retry'
        });
    }

    function pathOrOriginList() {
        return location.origin + '/jiaoshi/suzhi';
    }

    /* ============================================================
     * 界面
     * ============================================================ */
    const els = {};

    const PANEL_CSS = [
        '#ash-root{position:fixed;right:18px;bottom:18px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:12px;line-height:1.5;color:#1f2937;text-align:left;}',
        '#ash-root *{box-sizing:border-box;}',
        '#ash-root .ash-panel{width:332px;max-width:calc(100vw - 24px);border-radius:16px;overflow:hidden;background:rgba(255,255,255,.98);border:1px solid #d9e2f2;box-shadow:0 18px 50px rgba(15,35,73,.25),0 2px 8px rgba(15,35,73,.08);backdrop-filter:blur(10px);}',
        '#ash-root .ash-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 13px;color:#fff;background:linear-gradient(120deg,#1e62ec,#5b6df6 62%,#7a5cf5);cursor:move;user-select:none;}',
        '#ash-root .ash-title{font-size:13px;font-weight:700;letter-spacing:.2px;display:flex;align-items:center;gap:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '#ash-root .ash-title i{display:inline-flex;width:20px;height:20px;border-radius:6px;background:rgba(255,255,255,.2);align-items:center;justify-content:center;font-style:normal;font-size:11px;}',
        '#ash-root .ash-head-actions{display:flex;align-items:center;gap:4px;flex:0 0 auto;}',
        '#ash-root .ash-fold{appearance:none;border:0;background:rgba(255,255,255,.18);color:#fff;width:24px;height:24px;border-radius:50%;cursor:pointer;font-size:14px;line-height:1;}',
        '#ash-root .ash-fold:hover{background:rgba(255,255,255,.3);}',
        '#ash-root .ash-body{padding:11px 13px 12px;}',
        '#ash-root .ash-box{border-radius:10px;background:#f6f9ff;border:1px solid #e6eefc;padding:9px 10px;margin-bottom:9px;}',
        '#ash-root .ash-queue{font-weight:700;color:#1e62ec;font-size:12px;margin-bottom:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '#ash-root .ash-current{color:#374151;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '#ash-root .ash-status{color:#6b7280;font-size:11px;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '#ash-root .ash-bar{height:5px;border-radius:999px;background:#e7eefb;overflow:hidden;margin-top:7px;}',
        '#ash-root .ash-bar i{display:block;height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#27c58b,#1e62ec);transition:width .3s ease;}',
        '#ash-root .ash-actions{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:9px;}',
        '#ash-root .ash-btn{appearance:none;border:1px solid #dbe6fa;background:#fff;color:#24416e;border-radius:8px;padding:6px 9px;font-size:11.5px;font-weight:600;cursor:pointer;line-height:1.35;}',
        '#ash-root .ash-btn:hover{background:#f5f9ff;border-color:#b9cdf0;}',
        '#ash-root .ash-btn:disabled{opacity:.5;cursor:not-allowed;}',
        '#ash-root .ash-btn.primary{background:linear-gradient(180deg,#3478f6,#1e62ec);border-color:#1e62ec;color:#fff;}',
        '#ash-root .ash-btn.primary:hover{filter:brightness(1.05);}',
        '#ash-root .ash-btn.danger{border-color:#f4cdd0;color:#b42318;background:#fff7f7;}',
        '#ash-root .ash-btn.warn{border-color:#f2d8a7;color:#9a5b00;background:#fffaf0;}',
        '#ash-root .ash-btn[hidden]{display:none;}',
        '#ash-root .ash-settings{display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;padding:8px 9px;border-radius:10px;background:#f9fafc;border:1px solid #edf1f7;color:#4b5563;font-size:11.5px;margin-bottom:9px;}',
        '#ash-root .ash-settings label{display:flex;align-items:center;gap:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '#ash-root .ash-settings select{border:1px solid #d8e1ef;border-radius:6px;padding:2px 4px;background:#fff;color:#374151;font-size:11.5px;outline:none;}',
        '#ash-root .ash-settings input{accent-color:#1e62ec;margin:0;}',
        '#ash-root .ash-logs{max-height:94px;overflow:auto;border-radius:9px;background:#0f172a;padding:7px 9px;color:#cbd5e1;font:10.5px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all;}',
        '#ash-root .ash-logs .ash-log{opacity:.95;}',
        '#ash-root .ash-logs .ash-log time{color:#7dd3fc;margin-right:5px;}',
        '#ash-root .ash-logs .ash-empty{color:#64748b;}',
        '#ash-root .ash-mini{display:none;width:46px;height:46px;border-radius:50%;border:0;background:linear-gradient(135deg,#1e62ec,#6d5cf5);color:#fff;font-weight:800;font-size:12px;cursor:pointer;box-shadow:0 10px 25px rgba(30,98,236,.35);}',
        '#ash-root.ash-collapsed .ash-panel{display:none;}',
        '#ash-root.ash-collapsed .ash-mini{display:block;}',
        '#ash-root .ash-hint{border-radius:8px;background:#fff8e9;color:#8a5600;border:1px solid #ffe3ad;padding:7px 9px;font-size:11px;margin-bottom:9px;}',
        '#ash-root .ash-hint[hidden]{display:none;}',
        '#ash-root .ash-head-actions .ash-kbd{font-size:10px;opacity:.7;font-weight:400;}',
        '@media (max-width:720px){#ash-root{right:10px;bottom:10px;}#ash-root .ash-panel{width:300px;}}'
    ].join('');

    function buildPanel() {
        if (els.root) return;
        const style = document.createElement('style');
        style.id = 'ash-style';
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);

        const root = document.createElement('div');
        root.id = 'ash-root';
        root.innerHTML =
            '<div class="ash-panel">' +
                '<div class="ash-head" data-ash-drag>' +
                    '<div class="ash-title"><i>AI</i><span>AI素养自动学习</span></div>' +
                    '<div class="ash-head-actions">' +
                        '<button class="ash-fold" type="button" data-ash="collapse" title="折叠">—</button>' +
                    '</div>' +
                '</div>' +
                '<div class="ash-body">' +
                    '<div class="ash-hint" id="ash-hint" hidden></div>' +
                    '<div class="ash-box">' +
                        '<div class="ash-queue" id="ash-queue">队列：等待开始</div>' +
                        '<div class="ash-current" id="ash-current">—</div>' +
                        '<div class="ash-status" id="ash-status">就绪</div>' +
                        '<div class="ash-bar"><i id="ash-bar"></i></div>' +
                    '</div>' +
                    '<div class="ash-actions">' +
                        '<button class="ash-btn primary" type="button" data-ash="filter">完成当前筛选</button>' +
                        '<button class="ash-btn" type="button" data-ash="all">全部学AI课程</button>' +
                        '<button class="ash-btn primary" type="button" data-ash="single">完成本课程</button>' +
                        '<button class="ash-btn warn" type="button" data-ash="pause">暂停</button>' +
                        '<button class="ash-btn danger" type="button" data-ash="stop">停止</button>' +
                        '<button class="ash-btn" type="button" data-ash="return">返回课程列表</button>' +
                        '<button class="ash-btn" type="button" data-ash="retry">重试未确认</button>' +
                    '</div>' +
                    '<div class="ash-settings">' +
                        '<label title="页面内视频播放速度">倍速 <select id="ash-speed"><option value="16">16x</option><option value="8">8x</option><option value="4">4x</option><option value="2">2x</option><option value="1">1x</option></select></label>' +
                        '<label title="把进度条直接拖到结尾，再播放收尾"><input id="ash-seek" type="checkbox"> 直接跳到结尾</label>' +
                        '<label title="用平台自己的学习记录接口同步完成状态"><input id="ash-api" type="checkbox"> 接口同步记录</label>' +
                    '</div>' +
                    '<div class="ash-logs" id="ash-logs"></div>' +
                '</div>' +
            '</div>' +
            '<button class="ash-mini" type="button" data-ash="expand" title="展开助手">AI</button>';
        document.body.appendChild(root);

        els.root = root;
        els.panel = root.querySelector('.ash-panel');
        els.hint = root.querySelector('#ash-hint');
        els.queue = root.querySelector('#ash-queue');
        els.current = root.querySelector('#ash-current');
        els.status = root.querySelector('#ash-status');
        els.bar = root.querySelector('#ash-bar');
        els.logs = root.querySelector('#ash-logs');
        els.speed = root.querySelector('#ash-speed');
        els.seek = root.querySelector('#ash-seek');
        els.api = root.querySelector('#ash-api');
        els.buttons = {};
        $$('[data-ash]', root).forEach((btn) => { els.buttons[btn.getAttribute('data-ash')] = btn; });

        root.addEventListener('click', (ev) => {
            const btn = ev.target.closest('[data-ash]');
            if (!btn) return;
            const act = btn.getAttribute('data-ash');
            if (act === 'collapse') {
                setCollapsed(true);
            } else if (act === 'expand') {
                setCollapsed(false);
            } else if (act === 'filter') {
                startRun('filter');
            } else if (act === 'all') {
                startRun('all');
            } else if (act === 'single') {
                startRun('single');
            } else if (act === 'pause') {
                togglePause();
            } else if (act === 'stop') {
                if (state.running || state.lastSummary) stopCurrentRun();
            } else if (act === 'return') {
                returnToList();
            } else if (act === 'retry') {
                retryFailed();
            }
        });

        els.speed.addEventListener('change', () => {
            const v = Number(els.speed.value);
            if ([1, 2, 4, 8, 16].includes(v)) state.settings.speed = v;
            saveState();
        });
        els.seek.addEventListener('change', () => {
            state.settings.seek = !!els.seek.checked;
            saveState();
        });
        els.api.addEventListener('change', () => {
            state.settings.api = !!els.api.checked;
            apiBlocked = false;
            apiWarningShown = false;
            saveState();
        });

        if (uiState.collapsed) root.classList.add('ash-collapsed');
        if (typeof uiState.left === 'number' && typeof uiState.top === 'number') {
            root.style.left = uiState.left + 'px';
            root.style.top = uiState.top + 'px';
            root.style.right = 'auto';
            root.style.bottom = 'auto';
        }
        makeDraggable();
    }

    function setCollapsed(collapsed) {
        uiState.collapsed = !!collapsed;
        if (els.root) els.root.classList.toggle('ash-collapsed', uiState.collapsed);
        saveUiState();
    }

    function makeDraggable() {
        const handle = els.root.querySelector('[data-ash-drag]');
        if (!handle) return;
        let dragging = false;
        let startX = 0;
        let startY = 0;
        let startLeft = 0;
        let startTop = 0;

        handle.addEventListener('mousedown', (ev) => {
            if (ev.button !== 0) return;
            if (ev.target.closest('[data-ash]')) return;
            const rect = els.root.getBoundingClientRect();
            dragging = true;
            startX = ev.clientX;
            startY = ev.clientY;
            startLeft = rect.left;
            startTop = rect.top;
            els.root.style.right = 'auto';
            els.root.style.bottom = 'auto';
            ev.preventDefault();
        });
        document.addEventListener('mousemove', (ev) => {
            if (!dragging) return;
            let left = startLeft + ev.clientX - startX;
            let top = startTop + ev.clientY - startY;
            const w = els.root.offsetWidth || 332;
            const h = els.root.offsetHeight || 300;
            left = Math.max(0, Math.min(window.innerWidth - w, left));
            top = Math.max(0, Math.min(window.innerHeight - Math.min(h, 100), top));
            els.root.style.left = left + 'px';
            els.root.style.top = top + 'px';
        });
        document.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            const rect = els.root.getBoundingClientRect();
            uiState.left = Math.round(rect.left);
            uiState.top = Math.round(rect.top);
            saveUiState();
        });
    }

    function updateVisibility() {
        if (!els.root) return;
        const type = pageType;
        const onList = type === 'list';
        const onCourse = type === 'courseIndex' || type === 'courseDetail';
        const aiTab = onList && activeAiTab();
        const running = state.running;

        if (els.hint) {
            let hint = '';
            if (type === 'list' && !aiTab) hint = '请先切换到「AI素养专区 → 学AI」标签页。';
            else if (type === 'other') hint = '请回到 AI素养专区课程页面继续。';
            els.hint.textContent = hint;
            els.hint.hidden = !hint;
        }

        const show = (name, visible) => {
            const b = els.buttons[name];
            if (b) b.hidden = !visible;
        };
        show('filter', onList && aiTab && !running);
        show('all', onList && aiTab && !running);
        show('single', onCourse && !running);
        show('pause', running);
        show('stop', running);
        show('return', !running && !!(state.lastSummary && state.lastSummary.listUrl));
        show('retry', !running && !!(state.lastSummary && state.lastSummary.failures && state.lastSummary.failures.length));

        if (els.buttons.pause) els.buttons.pause.textContent = state.paused ? '继续' : '暂停';
        if (els.buttons.stop) els.buttons.stop.hidden = !running;
        if (els.buttons.filter) els.buttons.filter.disabled = starting || running;
        if (els.buttons.all) els.buttons.all.disabled = starting || running;
        if (els.buttons.single) els.buttons.single.disabled = starting || running;
        if (els.buttons.pause) els.buttons.pause.disabled = !running;
    }

    function renderUI() {
        if (!document.body) return;
        if (!els.root) buildPanel();
        if (!els.root) return;
        updateVisibility();
        if (!els.queue) return;

        const running = state.running;
        const summary = state.lastSummary;
        let queueText;
        if (running) {
            queueText = '任务 ' + Math.min(state.index + 1, state.queue.length || 1) + '/' + (state.queue.length || 0) +
                ' · 完成 ' + state.done + ' · 跳过 ' + state.skipped + ' · 未确认 ' + state.failures.length;
        } else if (summary) {
            queueText = '上次：完成 ' + summary.done + ' · 跳过 ' + summary.skipped + ' · 未确认 ' + (summary.failures ? summary.failures.length : 0);
        } else {
            queueText = '队列：等待开始';
        }
        els.queue.textContent = queueText;

        const item = running ? state.queue[state.index] : null;
        let currentText = '';
        if (running && item) {
            currentText = item.t || item.i || '';
            if (state.videos && state.videos.length) {
                currentText += ' · 视频 ' + Math.min(state.videoIndex + 1, state.videos.length) + '/' + state.videos.length;
            }
            if (state.phase === 'verify') currentText += ' · 等待确认';
        } else if (pageType === 'courseIndex' || pageType === 'courseDetail') {
            currentText = courseTitleFromDom() || '当前课程';
        } else if (pageType === 'list') {
            const fs = selectedFilters();
            currentText = fs.length ? '筛选：' + fs.map((x) => x.text).filter(Boolean).join(' / ') : '当前为全部课程';
        }
        els.current.textContent = currentText || '—';
        els.status.textContent = state.message || (state.paused ? '已暂停' : running ? '运行中' : '就绪');

        const total = running ? (state.queue.length || 0) : (summary ? summary.total : 0);
        const processed = running
            ? state.done + state.skipped + state.failures.length
            : (summary ? summary.done + summary.skipped + (summary.failures ? summary.failures.length : 0) : 0);
        els.bar.style.width = total > 0 ? Math.min(100, Math.round(processed / total * 100)) + '%' : '0%';

        if (els.speed) {
            const val = String(state.settings.speed);
            if (els.speed.value !== val) els.speed.value = val;
        }
        if (els.seek) els.seek.checked = !!state.settings.seek;
        if (els.api) els.api.checked = !!state.settings.api;

        if (els.logs) {
            const logs = Array.isArray(state.logs) ? state.logs.slice(-8) : [];
            if (!logs.length) {
                els.logs.innerHTML = '<div class="ash-empty">日志将在这里显示</div>';
            } else {
                els.logs.innerHTML = logs.map((l) => {
                    const time = new Date(l.t || now()).toLocaleTimeString('zh-CN', { hour12: false });
                    return '<div class="ash-log"><time>' + escapeHtml(time) + '</time>' + escapeHtml(l.m || '') + '</div>';
                }).join('');
                els.logs.scrollTop = els.logs.scrollHeight;
            }
        }
        updateVisibility();
    }

    /* ============================================================
     * 启动
     * ============================================================ */
    function onBoot() {
        if (document.getElementById('ash-root')) return;
        if (!document.body) {
            setTimeout(onBoot, 200);
            return;
        }
        buildPanel();
        renderUI();

        setInterval(() => {
            if (state.running) {
                state.updatedAt = now();
                saveState();
            }
            renderUI();
        }, 900);

        setInterval(() => {
            if (!state.running) return;
            state.updatedAt = now();
            saveState();
        }, 5000);

        let lastHref = location.href;
        setInterval(() => {
            if (location.href === lastHref) return;
            lastHref = location.href;
            pageType = pageTypeOf();
            renderUI();
            if (state.running && !state.paused && !processing) kickWork(300);
        }, 900);

        if (state.running && !state.paused) {
            kickWork(1000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', onBoot, { once: true });
    } else {
        onBoot();
    }

})();
