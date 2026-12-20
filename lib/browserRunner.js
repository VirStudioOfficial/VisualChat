// lib/browserRunner.js
// ابزار run_in_browser: پروژه‌ی وب (html/js/css) را در یک Chromium هدلس واقعاً
// اجرا می‌کند و خطاهای زمان اجرا را برای مدل برمی‌گرداند.
//
// امنیت (کدی که اجرا می‌شود ساخته‌ی مدل/کاربر است، پس نامطمئن فرض می‌شود):
//  - فایل‌های پروژه از حافظه و روی یک origin مجازی (https://app.local) سرو می‌شوند.
//  - هر درخواست دیگری، جز چند CDN معروف (allowlist)، مسدود می‌شود؛ پس کد
//    نمی‌تواند به شبکه‌ی داخلی/metadata/لوکال‌هاست یا سایت‌های دلخواه وصل شود.
//  - WebSocket / window.open در صفحه خنثی می‌شوند (interception آن‌ها را نمی‌گیرد).
//  - هیچ کلید/توکنی به این ماژول داده نمی‌شود.

'use strict';

// مدل‌های GLB ویرایش‌شده‌ی همین درخواست (از three_edit_model). اگر ماژول ویرایش/وابستگی‌هایش
// نصب نبود، اجرای تست بدون آن ادامه پیدا می‌کند.
let editedModels = new Map();
try { editedModels = require('./threeModelEditTools').editedModels; } catch (_) { /* optional */ }

const VIRTUAL_ORIGIN = 'https://app.local';
const DEFAULT_WAIT_MS = 3500;
const MAX_WAIT_MS = 8000;
const MAX_STEPS = 10;
const MAX_ERRORS = 15;
const TOTAL_TIMEOUT_MS = 45000;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

const CDN_ALLOWLIST = new Set([
    'cdnjs.cloudflare.com',
    'cdn.jsdelivr.net',
    'unpkg.com',
    'esm.sh',
    'cdn.skypack.dev',
    'ajax.googleapis.com',
    'code.jquery.com',
    'cdn.tailwindcss.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'stackpath.bootstrapcdn.com',
    'maxcdn.bootstrapcdn.com'
]);

// پیام‌هایی که تقریباً همیشه از محیط هدلس می‌آیند، نه از باگ کد.
const ENV_NOISE_PATTERNS = [
    /pointer ?lock/i,
    /fullscreen/i,
    /AudioContext was not allowed to start/i,
    /GPU stall/i,
    /GL Driver Message/i,
    /swiftshader/i,
    /Automatic fallback to software WebGL/i,
    /Permissions policy violation/i,
    /vibrate/i,
    /The user aborted a request/i
];

const MIME = {
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
    cjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
    svg: 'image/svg+xml', xml: 'application/xml; charset=utf-8',
    txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8', glsl: 'text/plain; charset=utf-8',
    vert: 'text/plain; charset=utf-8', frag: 'text/plain; charset=utf-8'
};

// --- سرو مدل‌های GLB در سندباکس تست ---
// GLB باینری است و در فایل‌های متنی درخواست نیست؛ پس از THREE_MODELS_BASE_URL (سایت خودمان) گرفته و سرو می‌شود.
const MODEL_BASE = (process.env.THREE_MODELS_BASE_URL || '').replace(/\/$/, '');
const MODEL_HOST = (() => { try { return new URL(MODEL_BASE).host; } catch (_) { return ''; } })();
const MODEL_ID_RE = /^(?:\/public)?\/models\/glb\/([A-Za-z0-9_-]+)\.glb$/;
const modelCache = new Map(); // بین اجراها در همان instance نگه داشته می‌شود


// --- ممیزی صحنه‌ی three.js: آنچه کاربر می‌بیند را به مدل گزارش می‌دهد ---
// بدون این، مدل نمی‌فهمد کاراکتر میلیمتری، زیر زمین، یا بیرون از دوربین است.
function sceneAuditInPage() {
    try {
        if (typeof THREE === 'undefined') return null;
        let sc = null, cam = null;
        try { if (typeof scene !== 'undefined' && scene && scene.isScene) sc = scene; } catch (_) {}
        try { if (typeof camera !== 'undefined' && camera && camera.isCamera) cam = camera; } catch (_) {}
        if (!sc || !cam) return { found: false };
        sc.updateMatrixWorld(true); cam.updateMatrixWorld(true);
        const W = innerWidth, H = innerHeight;
        const frustum = new THREE.Frustum().setFromProjectionMatrix(
            new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
        const f = n => Math.round(n * 1000) / 1000;
        const out = [];
        for (const ch of sc.children) {
            if (ch.isLight || ch.isCamera) continue;
            let meshCount = 0, skinned = false, firstName = '';
            const bones = new THREE.Box3(); let boneN = 0; const v = new THREE.Vector3();
            ch.traverse(n => {
                if (n.isMesh) { meshCount++; if (!firstName) firstName = n.name || ''; }
                if (n.isSkinnedMesh) skinned = true;
                if (n.isBone) { n.getWorldPosition(v); bones.expandByPoint(v); boneN++; }
            });
            if (!meshCount) continue;
            const geo = new THREE.Box3().setFromObject(ch);
            const gs = geo.getSize(new THREE.Vector3());
            const useBones = skinned && boneN > 3;
            const real = useBones ? bones : geo;
            const rs = real.getSize(new THREE.Vector3());
            const corners = [];
            for (const x of [real.min.x, real.max.x]) for (const y of [real.min.y, real.max.y]) for (const z of [real.min.z, real.max.z])
                corners.push(new THREE.Vector3(x, y, z).project(cam));
            const front = corners.filter(c => c.z < 1);
            let screenH = 0;
            if (front.length) {
                const ys = front.map(c => c.y);
                screenH = (Math.max(...ys) - Math.min(...ys)) / 2 * H;
            }
            const row = {
                at: [f(ch.position.x), f(ch.position.y), f(ch.position.z)],
                size: [f(rs.x), f(rs.y), f(rs.z)],
                minY: f(real.min.y),
                screenPx: Math.round(screenH),
                inView: frustum.intersectsBox(real),
                skinned,
                mesh: firstName
            };
            if (useBones && gs.y > 0 && rs.y > 0) row.geomVsBonesHeight = f(gs.y / rs.y);
            const issues = [];
            const md = Math.max(rs.x, rs.y, rs.z);
            if (!isFinite(md) || md === 0) issues.push('اندازه نامعتبر (NaN/۰): مدل خالی است یا مقیاس خراب شده');
            else {
                if (md < 0.05) issues.push(`خیلی کوچک است (${f(md)} متر)؛ مقیاس را درست کن`);
                if (md > 500) issues.push(`خیلی بزرگ است (${f(md)} متر)؛ مقیاس را درست کن`);
                if (real.max.y < -0.05) issues.push(`کاملاً زیر زمین است (maxY=${f(real.max.y)})؛ pivot/position.y را درست کن`);
                if (real.min.y < -rs.y * 0.5 && real.max.y >= 0) issues.push(`نصفش در زمین فرو رفته (minY=${f(real.min.y)})`);
                if (row.inView && screenH > 0 && screenH < 8 && md < 3 && rs.y >= 0.02) issues.push(`روی صفحه فقط ${Math.round(screenH)} پیکسل است؛ تقریباً نامرئی`);
            }
            // فقط اطلاعات (نه خطا): اختلاف Box3 هندسه با استخوان‌ها ویژگی خود مدل‌های اسکلت‌دار است (مثلاً mesh به سانتی‌متر و armature با scale 0.01).
            // اگر کد با Box3 مقیاس را اشتباه بدهد، نتیجه‌اش (خیلی کوچک/بزرگ بودن اندازه‌ی واقعی) با بررسی‌های بالا گرفته می‌شود.
            if (row.geomVsBonesHeight && (row.geomVsBonesHeight > 2.5 || row.geomVsBonesHeight < 0.4))
                row.note = `Box3 هندسه ${row.geomVsBonesHeight} برابر قد استخوان‌هاست؛ برای این مدل طبیعی است و خطا نیست. اندازه‌ی «size» (از استخوان‌ها) همان چیزی است که کاربر می‌بیند.`;
            if (skinned && !row.inView) issues.push('کاراکتر اسکلت‌دار بیرون از دید دوربین است');
            if (issues.length) row.issues = issues;
            out.push(row);
        }
        return { found: true, objects: out.slice(0, 40) };
    } catch (e) {
        return { found: false, error: String(e && e.message || e).slice(0, 120) };
    }
}

async function fetchModelBuffer(id) {
    if (editedModels.has(id)) return editedModels.get(id);
    if (modelCache.has(id)) return modelCache.get(id);
    if (!/^https:\/\//.test(MODEL_BASE)) throw new Error('THREE_MODELS_BASE_URL مطلق (https) نیست');
    const res = await fetch(`${MODEL_BASE}/${id}.glb`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    modelCache.set(id, buf);
    return buf;
}

// --- مدل/تکسچر خارجی (GLB، glTF، تکسچر) از چند هاست مطمئن ---
// دانلود سمت سرور (نه مرورگر) انجام می‌شود تا کد صفحه به شبکه دسترسی مستقیم پیدا نکند:
// فقط https، فقط هاست‌های allowlist، فقط پسوندهای مدل/تکسچر، ریدایرکت دستی با چک هر مرحله،
// سقف حجم هر فایل و کل اجرا، و timeout. هاست بیشتر: EXTRA_MODEL_HOSTS="a.com,b.com"
const EXT_ASSET_HOSTS = new Set([
    'raw.githubusercontent.com',
    'threejs.org',
    'modelviewer.dev',
    ...String(process.env.EXTRA_MODEL_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
]);
const EXT_ASSET_RE = /\.(glb|gltf|bin|ktx2|drc|hdr|exr|png|jpe?g|webp)$/i;
const EXT_ASSET_MAX = 20 * 1024 * 1024;
const EXT_ASSET_TOTAL_MAX = 40 * 1024 * 1024;
const EXT_ASSET_MIME = {
    glb: 'model/gltf-binary', gltf: 'model/gltf+json', bin: 'application/octet-stream',
    ktx2: 'image/ktx2', drc: 'application/octet-stream', hdr: 'application/octet-stream',
    exr: 'application/octet-stream', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp'
};
const extAssetCache = new Map();

function isExtAssetUrl(u) {
    return u.protocol === 'https:' && !u.port && !u.username && !u.password &&
        (EXT_ASSET_HOSTS.has(u.hostname.toLowerCase()) || u.hostname.toLowerCase().endsWith('.public.blob.vercel-storage.com')) && EXT_ASSET_RE.test(u.pathname);
}

async function fetchExternalAsset(urlStr) {
    if (extAssetCache.has(urlStr)) return extAssetCache.get(urlStr);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
        let cur = urlStr;
        for (let hop = 0; hop < 4; hop++) {
            const u = new URL(cur);
            if (!isExtAssetUrl(u)) throw new Error('هاست یا نوع فایل مجاز نیست');
            const res = await fetch(u.href, { redirect: 'manual', signal: ctrl.signal });
            if (res.status >= 300 && res.status < 400) {
                const loc = res.headers.get('location');
                if (!loc) throw new Error('ریدایرکت بدون location');
                cur = new URL(loc, u).href;
                continue;
            }
            if (!res.ok) throw new Error('HTTP ' + res.status);
            if (Number(res.headers.get('content-length') || 0) > EXT_ASSET_MAX) throw new Error('فایل بزرگ‌تر از ۲۰MB');
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > EXT_ASSET_MAX) throw new Error('فایل بزرگ‌تر از ۲۰MB');
            if (extAssetCache.size >= 20) extAssetCache.delete(extAssetCache.keys().next().value);
            extAssetCache.set(urlStr, buf);
            return buf;
        }
        throw new Error('ریدایرکت بیش از حد');
    } finally {
        clearTimeout(timer);
    }
}

const MEDIA_ASSET_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|cur|mp3|wav|ogg|m4a|aac|mp4|webm|woff2?|ttf|otf|eot|glb|gltf|bin|wasm|hdr|obj|fbx|mtl|ktx2?|dds)$/i;

function truncate(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '…' : s;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function normalizePath(p) {
    const parts = String(p || '').replace(/\\/g, '/').split('/');
    const out = [];
    for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') { out.pop(); continue; }
        out.push(part);
    }
    return out.join('/');
}

function extOf(p) {
    const m = /\.([a-z0-9]+)$/i.exec(p || '');
    return m ? m[1].toLowerCase() : '';
}

function baseName(p) {
    return String(p || '').split('/').pop();
}

function dirName(p) {
    const i = String(p || '').lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
}

function buildFileMap(files) {
    const map = new Map();
    let total = 0;
    for (const f of files || []) {
        if (!f || typeof f.name !== 'string') continue;
        const key = normalizePath(f.name);
        if (!key) continue;
        const content = String(f.content == null ? '' : f.content);
        total += content.length;
        if (total > MAX_TOTAL_BYTES) {
            throw new Error('حجم کل فایل‌های پروژه برای اجرا در مرورگر بیش از حد است.');
        }
        map.set(key, content);
    }
    return map;
}

function pickEntry(map, requested) {
    const keys = [...map.keys()];
    if (requested) {
        const req = normalizePath(requested);
        if (map.has(req)) return { entry: req, others: [] };
        const byBase = keys.filter(k => baseName(k) === baseName(req));
        if (byBase.length >= 1) return { entry: byBase[0], others: [] };
        return { entry: null, others: [], error: `فایل ورودی «${requested}» در پروژه نیست.` };
    }
    const htmls = keys.filter(k => /\.html?$/i.test(k)).sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
    if (htmls.length === 0) return { entry: null, others: [] };
    const index = htmls.find(k => baseName(k).toLowerCase() === 'index.html') || htmls[0];
    return { entry: index, others: htmls.filter(k => k !== index) };
}

function resolveRequestPath(map, reqPath, entryDir) {
    const p = normalizePath(decodeURIComponent(reqPath || ''));
    if (map.has(p)) return p;
    if (entryDir) {
        const viaEntry = normalizePath(entryDir + '/' + p);
        if (map.has(viaEntry)) return viaEntry;
    }
    const base = baseName(p);
    if (base) {
        const same = [...map.keys()].filter(k => baseName(k) === base);
        if (same.length === 1) return same[0];
    }
    return null;
}

function isAllowedExternal(u) {
    return u.protocol === 'https:' && CDN_ALLOWLIST.has(u.hostname);
}

// اسکریپتی که قبل از هر اسکریپت صفحه تزریق می‌شود.
const INIT_SCRIPT = `
(() => {
  window.__blockedWs = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = String(url); this.readyState = 3; this.protocol = ''; this.extensions = '';
      this.bufferedAmount = 0; this.binaryType = 'blob';
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      window.__blockedWs.push(String(url).slice(0, 200));
      setTimeout(() => {
        const e = new Event('error'); this.dispatchEvent(e); if (typeof this.onerror === 'function') this.onerror(e);
        const c = new Event('close'); c.code = 1006; c.reason = ''; c.wasClean = false;
        this.dispatchEvent(c); if (typeof this.onclose === 'function') this.onclose(c);
      }, 0);
    }
    send() { throw new DOMException('WebSocket is not connected', 'InvalidStateError'); }
    close() {}
  }
  FakeWebSocket.CONNECTING = 0; FakeWebSocket.OPEN = 1; FakeWebSocket.CLOSING = 2; FakeWebSocket.CLOSED = 3;
  window.WebSocket = FakeWebSocket;
  window.open = () => null;
})();
`;

async function launchBrowser() {
    // puppeteer-core و @sparticuz/chromium نسخه‌های جدید فقط ESM هستند؛ require() کار نمی‌کند، import() داینامیک لازم است.
    const puppeteerMod = await import('puppeteer-core');
    const puppeteer = puppeteerMod.default || puppeteerMod;
    let executablePath = process.env.CHROME_EXECUTABLE_PATH || '';
    let args = ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'];
    if (!executablePath) {
        const chromiumMod = await import('@sparticuz/chromium');
        const chromium = chromiumMod.default || chromiumMod;
        executablePath = await chromium.executablePath();
        args = [...chromium.args, '--autoplay-policy=no-user-gesture-required'];
    }
    return puppeteer.launch({
        args,
        executablePath,
        headless: 'shell',
        defaultViewport: { width: 1280, height: 720 }
    });
}

/**
 * @param {{ files: {name:string, content:string}[], entry?: string, waitMs?: number, steps?: object[] }} opts
 * @returns {Promise<object>} نتیجه‌ی قابل‌فرستادن به مدل. unavailable:true یعنی زیرساخت در دسترس نیست.
 */
async function runInBrowser(opts) {
    const started = Date.now();

    let map;
    try {
        map = buildFileMap(opts && opts.files);
    } catch (e) {
        return { error: e.message };
    }
    if (map.size === 0) return { error: 'هیچ فایلی برای اجرا داده نشد.' };

    const picked = pickEntry(map, opts && opts.entry);
    if (picked.error) return { error: picked.error };
    if (!picked.entry) {
        return {
            error: 'هیچ فایل HTML در پروژه نیست، پس چیزی برای اجرا در مرورگر وجود ندارد. این ابزار فقط برای پروژه‌های وب (HTML/JS/CSS) است؛ برای کد سمت سرور/موبایل از آن استفاده نکن و در پاسخ نهایی بگو: «این کد وب نیست، پس در مرورگر تست نشد.»',
            notRunnable: true
        };
    }
    const entry = picked.entry;
    const entryDir = dirName(entry);

    const waitMs = Math.max(500, Math.min(MAX_WAIT_MS, Number(opts && opts.waitMs) || DEFAULT_WAIT_MS));
    const steps = Array.isArray(opts && opts.steps) ? opts.steps.slice(0, MAX_STEPS) : [];

    const errors = [];
    let errorOverflow = 0;
    const warnings = [];
    const consoleLog = [];
    const blocked = new Set();
    const missingMedia = new Set();
    const missingCode = new Set();
    let envNoise = 0;
    const stepResults = [];

    const addError = (kind, message, extra) => {
        const text = truncate(message, 700);
        if (errors.some(e => e.kind === kind && e.message === text)) return;
        if (errors.length >= MAX_ERRORS) { errorOverflow++; return; }
        errors.push({ kind, message: text, ...(extra || {}) });
    };

    let browser;
    const run = async () => {
        try {
            browser = await launchBrowser();
        } catch (e) {
            return {
                unavailable: true,
                error: `مرورگر هدلس روی سرور بالا نیامد: ${truncate(e && e.message, 300)}. (احتمالاً پکیج‌های puppeteer-core / @sparticuz/chromium نصب یا در bundle تابع نیستند.) در پاسخ نهایی همین جمله را بگو: «تست توی محیطم کار نکرد و کد اجرا نشد.» و ادعای تست‌شدن نکن.`
            };
        }

        const page = await browser.newPage();
        await page.setBypassServiceWorker(true).catch(() => {});
        browser.on('targetcreated', async t => {
            try {
                if (t.type() === 'page' && t.opener()) {
                    const p = await t.page();
                    if (p) await p.close();
                }
            } catch (_) {}
        });

        await page.evaluateOnNewDocument(INIT_SCRIPT);
        let extBytes = 0;
        await page.setRequestInterception(true);

        page.on('request', req => {
            let u;
            try { u = new URL(req.url()); } catch (_) { return req.abort('blockedbyclient').catch(() => {}); }

            if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') {
                return req.continue().catch(() => {});
            }

            const mm = MODEL_ID_RE.exec(u.pathname);
            if (mm && (u.origin === VIRTUAL_ORIGIN || (MODEL_HOST && u.host === MODEL_HOST))) {
                fetchModelBuffer(mm[1]).then(body => req.respond({
                    status: 200,
                    contentType: 'model/gltf-binary',
                    headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
                    body
                })).catch(e => {
                    addError('model_load', `مدل «${mm[1]}» در محیط تست لود نشد: ${truncate(e && e.message, 120)}. مدل را حذف نکن و با Box جایگزین نکن؛ آدرس/اسکریپت لود را درست کن.`);
                    return req.respond({ status: 404, contentType: 'text/plain', body: 'not found' }).catch(() => {});
                });
                return;
            }

            if (u.origin === VIRTUAL_ORIGIN) {
                const found = resolveRequestPath(map, u.pathname, entryDir);
                if (found) {
                    const body = map.get(found);
                    return req.respond({
                        status: 200,
                        contentType: MIME[extOf(found)] || 'application/octet-stream',
                        headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
                        body
                    }).catch(() => {});
                }
                const clean = normalizePath(u.pathname);
                if (/\.(glb|gltf)$/i.test(clean)) addError('missing_model', `مدل «${clean}» پیدا نشد (مسیر باید /models/glb/<id>.glb باشد). مدل را حذف نکن؛ مسیر را درست کن.`);
                else if (MEDIA_ASSET_RE.test(clean)) missingMedia.add(clean);
                else if (clean !== 'favicon.ico') {
                    missingCode.add(clean);
                    const ref = req.headers().referer || '';
                    addError('missing_file', `فایل «${clean}» درخواست شد ولی در پروژه وجود ندارد (مسیر یا نام فایل را بررسی کن)${ref ? ` — درخواست‌دهنده: ${ref.replace(VIRTUAL_ORIGIN + '/', '')}` : ''}.`);
                }
                return req.respond({ status: 404, contentType: 'text/plain', body: 'not found' }).catch(() => {});
            }

            if (isAllowedExternal(u)) return req.continue().catch(() => {});

            if (isExtAssetUrl(u)) {
                fetchExternalAsset(u.href).then(body => {
                    extBytes += body.length;
                    if (extBytes > EXT_ASSET_TOTAL_MAX) throw new Error('سقف حجم کل دانلود خارجی (۴۰MB)');
                    const ext = String(extOf(u.pathname) || '').toLowerCase();
                    return req.respond({
                        status: 200,
                        contentType: EXT_ASSET_MIME[ext] || 'application/octet-stream',
                        headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
                        body
                    });
                }).catch(e => {
                    addError('model_load', `فایل خارجی «${u.hostname}${u.pathname}» در محیط تست لود نشد: ${truncate(e && e.message, 120)}. مدل را حذف نکن؛ آدرس را بررسی کن.`);
                    return req.respond({ status: 404, contentType: 'text/plain', body: 'not found' }).catch(() => {});
                });
                return;
            }

            blocked.add(u.hostname || u.protocol);
            return req.abort('blockedbyclient').catch(() => {});
        });

        const cdp = await page.createCDPSession();
        await cdp.send('Runtime.enable');
        cdp.on('Runtime.exceptionThrown', ev => {
            const d = (ev && ev.exceptionDetails) || {};
            const raw = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'Unknown error';
            const msg = String(raw).split(VIRTUAL_ORIGIN + '/').join('');
            if (ENV_NOISE_PATTERNS.some(re => re.test(msg))) { envNoise++; return; }
            const url = d.url ? String(d.url).split(VIRTUAL_ORIGIN + '/').join('') : '';
            const at = url ? `${url}:${(d.lineNumber ?? 0) + 1}:${(d.columnNumber ?? 0) + 1}` : null;
            addError('uncaught_exception', msg.split('\n').slice(0, 5).join('\n'), at ? { at } : undefined);
        });

        page.on('console', msg => {
            const type = msg.type();
            const text = msg.text();
            if (type === 'error') {
                if (/^Failed to load resource/i.test(text)) return; // جداگانه ثبت می‌شود
                if (ENV_NOISE_PATTERNS.some(re => re.test(text))) { envNoise++; return; }
                const loc = msg.location() || {};
                const where = loc.url ? `${loc.url.replace(VIRTUAL_ORIGIN + '/', '')}:${loc.lineNumber ?? '?'}` : null;
                addError('console.error', text, where ? { at: where } : undefined);
            } else if (type === 'warning') {
                if (ENV_NOISE_PATTERNS.some(re => re.test(text))) { envNoise++; return; }
                if (warnings.length < 5) warnings.push(truncate(text, 250));
            } else if (type === 'log' || type === 'info') {
                consoleLog.push(truncate(text, 200));
                if (consoleLog.length > 8) consoleLog.shift();
            }
        });

        page.on('response', res => {
            try {
                const u = new URL(res.url());
                if (u.origin !== VIRTUAL_ORIGIN && res.status() >= 400) {
                    addError('network', `درخواست به ${u.hostname}${truncate(u.pathname, 80)} با وضعیت ${res.status()} شکست خورد (آدرس/نسخه‌ی کتابخانه را بررسی کن).`);
                }
            } catch (_) {}
        });

        page.on('requestfailed', req => {
            try {
                const f = (req.failure() && req.failure().errorText) || '';
                if (/BLOCKED_BY_CLIENT/i.test(f)) return;
                const u = new URL(req.url());
                if (u.origin === VIRTUAL_ORIGIN) return;
                if (u.protocol === 'data:' || u.protocol === 'blob:') return;
                addError('network', `بارگذاری ${u.hostname}${truncate(u.pathname, 80)} ناموفق بود (${f || 'unknown'}).`);
            } catch (_) {}
        });

        let loadOk = true;
        try {
            await page.goto(`${VIRTUAL_ORIGIN}/${entry}`, { waitUntil: 'load', timeout: 25000 });
        } catch (e) {
            loadOk = false;
            addError('load_failed', `بارگذاری صفحه کامل نشد: ${truncate(e && e.message, 250)}`);
        }

        await sleep(waitMs);

        for (let i = 0; i < steps.length; i++) {
            const s = steps[i] || {};
            const label = `${i + 1}. ${s.action || '?'}${s.selector ? ' ' + s.selector : ''}${s.key ? ' ' + s.key : ''}`;
            try {
                if (s.action === 'click') {
                    if (s.selector) {
                        await page.waitForSelector(String(s.selector), { timeout: 2500 });
                        await page.click(String(s.selector), { delay: 20 });
                    } else if (typeof s.x === 'number' && typeof s.y === 'number') {
                        await page.mouse.click(s.x, s.y, { delay: 20 });
                    } else {
                        throw new Error('برای click باید selector یا x و y بدهی.');
                    }
                } else if (s.action === 'press') {
                    if (!s.key) throw new Error('برای press باید key بدهی (مثلاً Space یا KeyW).');
                    await page.keyboard.down(String(s.key));
                    await sleep(Math.min(Number(s.ms) || 120, 1500));
                    await page.keyboard.up(String(s.key));
                } else if (s.action === 'type') {
                    if (!s.selector) throw new Error('برای type باید selector بدهی.');
                    await page.waitForSelector(String(s.selector), { timeout: 2500 });
                    await page.type(String(s.selector), String(s.text || ''), { delay: 5 });
                } else if (s.action === 'wait') {
                    await sleep(Math.min(Math.max(Number(s.ms) || 500, 0), 3000));
                } else {
                    throw new Error(`action نامعتبر: ${s.action}`);
                }
                stepResults.push({ step: label, ok: true });
            } catch (e) {
                stepResults.push({ step: label, ok: false, error: truncate(e && e.message, 200) });
            }
            await sleep(350);
        }
        if (steps.length) await sleep(400);

        let pageInfo = null;
        try {
            pageInfo = await page.evaluate(() => {
                const body = document.body;
                const all = body ? Array.from(body.querySelectorAll('*')).slice(0, 2500) : [];
                let visible = 0;
                for (const el of all) {
                    const tag = el.tagName;
                    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'META') continue;
                    const r = el.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                        const cs = getComputedStyle(el);
                        if (cs.visibility !== 'hidden' && cs.display !== 'none') visible++;
                    }
                }
                const interactive = Array.from(document.querySelectorAll('button, a[href], input, select, textarea, [onclick]'))
                    .slice(0, 12)
                    .map(el => {
                        const id = el.id ? '#' + el.id : '';
                        const cls = el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
                        const label = (el.innerText || el.value || el.placeholder || '').trim().slice(0, 30);
                        return `${el.tagName.toLowerCase()}${id}${id ? '' : cls}${label ? ' «' + label + '»' : ''}`;
                    });
                return {
                    title: document.title || '',
                    bodyTextLength: ((body && body.innerText) || '').trim().length,
                    visibleElements: visible,
                    canvasCount: document.querySelectorAll('canvas').length,
                    interactive,
                    blockedWebSockets: (window.__blockedWs || []).length
                };
            });
        } catch (e) {
            addError('page_unresponsive', `بعد از اجرا نتوانستم وضعیت صفحه را بخوانم (احتمالاً حلقه‌ی بی‌نهایت یا کرش): ${truncate(e && e.message, 200)}`);
        }

        const blankPage = !!pageInfo && pageInfo.bodyTextLength === 0 && pageInfo.canvasCount === 0 && pageInfo.visibleElements === 0;
        if (blankPage && loadOk) {
            addError('blank_page', 'صفحه بعد از اجرا کاملاً خالی است (نه متنی، نه canvas، نه المان قابل‌دیدن). معمولاً یعنی یک خطای اجرا مانع رندر شده یا محتوا هیچ‌وقت به DOM اضافه نمی‌شود.');
        }

        let sceneAudit = null;
        try { sceneAudit = await page.evaluate(sceneAuditInPage); } catch (_) {}
        if (sceneAudit && sceneAudit.found) {
            for (const o of sceneAudit.objects) {
                if (o.issues) addError('scene_problem',
                    `مشکل در صحنه‌ی سه‌بعدی؛ شیء با نام مش «${o.mesh || '؟'}» در [${o.at}] اندازه [${o.size}] ${o.issues.join('؛ ')}. ` +
                    'علت را پیدا کن و درست کن؛ شیء را حذف یا با Box جایگزین نکن.');
            }
        }

        let screenshot = null;
        if (pageInfo && pageInfo.canvasCount > 0 && !(opts && opts.screenshot === false)) {
            try {
                const shot = await Promise.race([
                    page.screenshot({ type: 'jpeg', quality: 55, encoding: 'base64' }),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('screenshot timeout')), 8000))
                ]);
                if (typeof shot === 'string' && shot.length < 400000) screenshot = shot;
            } catch (_) { /* اسکرین‌شات اختیاری است */ }
        }

        const hardErrors = errors.length;
        const result = {
            success: true,
            passed: hardErrors === 0,
            entry,
            durationMs: Date.now() - started,
            errors,
            ...(errorOverflow ? { moreErrorsNotShown: errorOverflow } : {}),
            ...(warnings.length ? { warnings } : {}),
            ...(consoleLog.length ? { lastConsoleLogs: consoleLog } : {}),
            page: pageInfo,
            ...(screenshot ? { screenshot } : {}),
            ...(sceneAudit && sceneAudit.found ? { sceneAudit: sceneAudit.objects } : {}),
            ...(stepResults.length ? { steps: stepResults } : {}),
            ...(picked.others.length ? { otherHtmlFilesNotRun: picked.others.slice(0, 5) } : {}),
            ...(blocked.size ? { blockedExternalHosts: [...blocked].slice(0, 8), blockedNote: 'درخواست به این هاست‌ها عمداً در محیط تست مسدود شد (فقط CDNهای معروف و مدل/تکسچر از threejs.org، raw.githubusercontent.com، modelviewer.dev مجازند). این‌ها خطای کد نیستند.' } : {}),
            ...(missingMedia.size ? { missingMediaAssets: [...missingMedia].slice(0, 8), missingMediaNote: 'تصویر/صدا/فونت/مدل باینری در فایل‌های متنی این درخواست نیست؛ در پروژه‌ی واقعی احتمالاً وجود دارد. خطای کد حساب نمی‌شود.' } : {}),
            ...(envNoise ? { ignoredEnvironmentMessages: envNoise } : {})
        };
        return result;
    };

    let timer;
    try {
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('TOTAL_TIMEOUT')), TOTAL_TIMEOUT_MS); });
        return await Promise.race([run(), timeout]);
    } catch (e) {
        if (e && e.message === 'TOTAL_TIMEOUT') {
            return {
                success: true,
                passed: false,
                entry,
                durationMs: Date.now() - started,
                errors: [...errors, { kind: 'timeout', message: 'اجرای تست بیش از حد طول کشید (احتمال حلقه‌ی بی‌نهایت یا بار سنگین در لحظه‌ی بارگذاری).' }],
                note: 'اگر کد حلقه‌ی بی‌نهایت یا کار سنگین همزمان دارد اصلاحش کن.'
            };
        }
        return { unavailable: true, error: `اجرای مرورگر با خطا متوقف شد: ${truncate(e && e.message, 300)}. در پاسخ نهایی همین جمله را بگو: «تست توی محیطم کار نکرد و کد اجرا نشد.» و ادعای تست‌شدن نکن.` };
    } finally {
        clearTimeout(timer);
        if (browser) { try { await browser.close(); } catch (_) {} }
    }
}

module.exports = { runInBrowser, CDN_ALLOWLIST };
