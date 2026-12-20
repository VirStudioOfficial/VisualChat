// lib/threeModelTools.js
// ابزارهای کتابخانه‌ی مدل‌های three.js برای Virtual Chat (۲۹۰ مدل GLB رایگان CC0).
// همان الگوی googleTools.js: DECLARATIONS + executor + describe.
// فایل GLB هرگز وارد کانتکست مدل نمی‌شود؛ مدل فقط متادیتا و کد لود می‌گیرد و بازی خودش فایل را از URL می‌خواند.

// مدل‌ها: GLBها در public/models/glb/ قرار می‌گیرند و از همان دامنه‌ی سایت سرو می‌شوند.
// manifest با require بارگذاری می‌شود تا Vercel آن را داخل بسته‌ی تابع بگذارد (fs.readFileSync روی فایل‌های غیر-require کار نمی‌کند).
const MANIFEST = require('./threeModels.manifest.json');
// آدرس مطلق که بازیِ ساخته‌شده از آن GLB را می‌خواند، مثلاً https://your-app.vercel.app/models/glb
const BASE_URL = (process.env.THREE_MODELS_BASE_URL || '/models/glb').replace(/\/$/, '');
const EMBED_MAX_GZ_BYTES = 40 * 1024; // سقف حجم برای حالت embed (فقط مدل‌های کوچک)

const BY_ID = new Map(MANIFEST.map(m => [m.id, m]));

const THREE_TOOL_DECLARATIONS = [
    {
        name: 'three_list_models',
        description:
            'فهرست مدل‌های سه‌بعدی آماده‌ی three.js (GLB، رایگان) را برمی‌گرداند: شخصیت‌های انیمیشن‌دار، اسلحه، ماشین و قطار، ساختمان، props شهری، حیوان مزرعه، غذا. ' +
            'وقتی کاربر بازی/صحنه‌ی three.js می‌خواهد و مدل لازم است، اول این را صدا بزن و از مدل‌های موجود استفاده کن؛ شکل را از صفر با جعبه و استوانه نساز. ' +
            'بدون پارامتر فهرست کامل idها را بر اساس دسته می‌دهد و همان یک‌بار کافی است؛ دوباره صدایش نزن. category یا query فقط برای فیلتر و دیدن نام و انیمیشن‌هاست.',
        parameters: {
            type: 'object',
            properties: {
                category: { type: 'string', description: 'یکی از: characters, weapons, vehicles, buildings, props, animals, food.' },
                query: { type: 'string', description: 'جستجو در نام/id/پک (انگلیسی)، مثلاً "pistol" یا "police" یا "barrel".' },
                max_results: { type: 'integer', description: 'پیش‌فرض 40، سقف 100.' }
            }
        }
    },
    {
        name: 'three_get_model',
        description:
            'جزئیات یک یا چند مدل (با idهای three_list_models) را یک‌جا می‌دهد: نام انیمیشن‌ها، URL فایل GLB و کد آماده‌ی لود با three.js (فقط یک‌بار). ' +
            'همه‌ی مدل‌های مورد نیاز را با ids در یک صدا بگیر، نه چند صدای جدا. ' +
            'برای بازی تک‌فایلی با embed=true نسخه‌ی base64 را هم می‌دهد (فقط مدل‌های کوچک مثل اسلحه و props؛ شخصیت‌ها با URL لود شوند).',
        parameters: {
            type: 'object',
            properties: {
                ids: { type: 'array', items: { type: 'string' }, description: 'شناسه‌ی مدل‌ها، مثلاً ["men_swat","car_police_car"] (حداکثر ۸).' },
                id: { type: 'string', description: 'برای یک مدل (جایگزین ids).' },
                embed: { type: 'boolean', description: 'اگر true و مدل کوچک باشد، داده‌ی base64 (gzip) را برای جاسازی در HTML می‌دهد.' }
            }
        }
    }
];

const LOADER_SNIPPET = [
    '<!-- اسکریپت‌ها (به همین ترتیب، هم‌نسخه با three r128) -->',
    '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/GLTFLoader.js"></script>',
    '<script src="https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/libs/meshopt_decoder.js"></script>',
    '',
    'const _gltf = new THREE.GLTFLoader();',
    'if (window.MeshoptDecoder) _gltf.setMeshoptDecoder(MeshoptDecoder); // مدل‌ها با meshopt فشرده‌اند',
    'const MODEL_BASE = "__BASE__";',
    'const CUSTOM_MODELS = __CUSTOM__; // مدل‌های ویرایش‌شده‌ی ذخیره‌شده: id -> URL مطلق',
    'function loadModel(id){ return new Promise((res,rej)=>_gltf.load(CUSTOM_MODELS[id] || MODEL_BASE+"/"+id+".glb", res, undefined, rej)); }',
    '// قد/کف را برای مدل اسکلت‌دار از استخوان‌ها می‌گیرد (Box3.setFromObject روی SkinnedMesh غلط است).',
    'function measure(o){',
    '  o.updateMatrixWorld(true);',
    '  let skinned = false, nb = 0; const bb = new THREE.Box3(), v = new THREE.Vector3();',
    '  o.traverse(n => { if (n.isSkinnedMesh) skinned = true; if (n.isBone) { n.getWorldPosition(v); bb.expandByPoint(v); nb++; } });',
    '  if (skinned && nb > 3) { const h = (bb.max.y - bb.min.y) / 0.88; return { h, minY: bb.min.y - h * 0.04 }; } // استخوان‌ها ~۸۸٪ قدند',
    '  const b = new THREE.Box3().setFromObject(o); return { h: b.getSize(new THREE.Vector3()).y, minY: b.min.y };',
    '}',
    '// ساخت نمونه با ارتفاع دلخواه (متر) + pivot روی کف؛ mixer هم اگر انیمیشن دارد برمی‌گردد.',
    'async function spawnModel(id, height){',
    '  const g = await loadModel(id), o = g.scene;',
    '  let m = measure(o);',
    '  if (height && m.h > 0) { const k = height / m.h; o.scale.multiplyScalar(k); m = measure(o); }',
    '  o.position.y -= m.minY;',
    '  const root = new THREE.Group(); root.add(o);',
    '  o.traverse(n => { if (n.isMesh) { n.castShadow = n.receiveShadow = true; n.frustumCulled = false; } });',
    '  const mixer = g.animations.length ? new THREE.AnimationMixer(o) : null;',
    '  // نام کلیپ‌ها پیشوند دارند (مثل "CharacterArmature|Run")؛ اگر نبود، اولین کلیپ.',
    '  const clip = n => g.animations.find(a => a.name === n || a.name.endsWith("|" + n)) || null;',
    '  return { root, mixer, clip, animations: g.animations };',
    '}',
    '// استفاده: const c = await spawnModel("men_swat", 1.8); scene.add(c.root);',
    '//   const a = c.clip("Run") || c.animations[0]; if (a) c.mixer.clipAction(a).play();  // در حلقه: c.mixer.update(dt)',
    '// scene و camera را به‌صورت متغیر سراسری با همین نام بساز تا تست مرورگر صحنه را بررسی کند.'
].join('\n');

function loaderCode(custom) {
    const map = {};
    for (const m of custom) if (m.url) map[m.id] = m.url;
    return LOADER_SNIPPET.replace('__BASE__', BASE_URL).replace('__CUSTOM__', JSON.stringify(map));
}
async function customList() {
    try { return await edit.loadCustomManifest(); } catch (_) { return []; }
}
function allModels(custom) {
    const ids = new Set(custom.map(m => m.id));
    return MANIFEST.filter(m => !ids.has(m.id)).concat(custom);
}

const EMBED_SNIPPET = [
    '// حالت embed: داده‌ی base64 (gzip) در یک ثابت قرار می‌گیرد و بدون شبکه لود می‌شود.',
    'async function loadEmbedded(b64){',
    '  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));',
    '  const ab = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();',
    '  return new Promise((res,rej)=>_gltf.parse(ab, "", res, rej));',
    '}'
].join('\n');

async function listModels(args) {
    const ALL = allModels(await customList());
    const cat = args.category ? String(args.category).toLowerCase() : null;
    const q = args.query ? String(args.query).toLowerCase() : null;
    if (!cat && !q) {
        // یک‌بار صدا زدن باید کافی باشد: فهرست کامل idها (بجز غذا که ۱۴۸ تاست) را می‌دهیم
        // تا مدل دوباره همین ابزار را صدا نزند (باگ حلقه‌ی ابزار: ۴ بار پشت‌سرهم).
        const byCat = {};
        for (const m of ALL) {
            if (m.cat === 'food') continue;
            (byCat[m.cat] = byCat[m.cat] || []).push(m.anims.length ? m.id + '*' : m.id);
        }
        const foodCount = ALL.filter(m => m.cat === 'food').length;
        return {
            total: ALL.length,
            ids_by_category: byCat,
            food: `${foodCount} مدل غذا؛ فقط اگر لازم شد با category="food" یا query بگیر`,
            legend: 'idهای ستاره‌دار (*) انیمیشن دارند.',
            next_step: 'این فهرست کامل است؛ این ابزار را دوباره صدا نزن. idهای مناسب را انتخاب کن و برای کد لود و انیمیشن‌ها three_get_model(id) را صدا بزن، بعد کد بازی را بنویس.'
        };
    }
    const limit = Math.min(Math.max(parseInt(args.max_results, 10) || 40, 1), 100);
    const hits = ALL.filter(m =>
        (!cat || m.cat === cat) &&
        (!q || (m.id + ' ' + m.name + ' ' + m.pack).toLowerCase().includes(q))
    );
    return {
        matched: hits.length,
        shown: Math.min(hits.length, limit),
        // فشرده: id | اسم | اندازه (x,y,z) یا size:runtime | شمار انیمیشن
        models: hits.slice(0, limit).map(m => `${m.id} | ${m.name} | ${m.size ? m.size.join('x') + 'm' : 'size:runtime'} | anims:${m.anims.length}`)
    };
}

async function getOne(args) {
    const custom = await customList();
    const m = custom.find(x => x.id === String(args.id || '')) || BY_ID.get(String(args.id || ''));
    if (!m) return { error: `مدلی با id «${args.id}» نیست. اول three_list_models را صدا بزن.` };
    const out = {
        id: m.id, name: m.name, category: m.cat, pack: m.pack,
        size_xyz: m.size || 'نامعتبر؛ اندازه را موقع اجرا با spawnModel(id, height) تنظیم کن',
        animations: m.anims,
        url: m.url || `${BASE_URL}/${m.id}.glb`,
        loader_code: loaderCode(custom),
        note: 'مدل با meshopt فشرده است؛ حتماً MeshoptDecoder را به GLTFLoader بده. مقیاس مدل‌ها بین پک‌ها یکسان نیست؛ همیشه با spawnModel(id, height) اندازه بده.'
    };
    if (args.embed) {
        try {
            if (!m.url && !/^https?:\/\//.test(BASE_URL)) throw new Error('THREE_MODELS_BASE_URL مطلق نیست');
            const res = await fetch(m.url || `${BASE_URL}/${m.id}.glb`);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const gz = require('zlib').gzipSync(Buffer.from(await res.arrayBuffer()), { level: 9 });
            if (gz.length > EMBED_MAX_GZ_BYTES) {
                out.embed_error = `این مدل برای embed بزرگ است (${Math.round(gz.length / 1024)}KB gzip). با url لود کن.`;
            } else {
                out.embed_base64_gzip = gz.toString('base64');
                out.embed_code = EMBED_SNIPPET;
            }
        } catch (e) {
            out.embed_error = 'embed ممکن نشد؛ با url لود کن.';
        }
    }
    return out;
}

async function getModel(args) {
    const ids = Array.isArray(args.ids) && args.ids.length ? args.ids.slice(0, 8) : (args.id ? [args.id] : []);
    if (!ids.length) return { error: 'id یا ids الزامی است.' };
    if (ids.length === 1) return getOne({ id: ids[0], embed: args.embed });
    const models = [];
    for (const id of ids) {
        const r = await getOne({ id, embed: args.embed });
        delete r.loader_code; // کد لود فقط یک‌بار در انتها می‌آید
        models.push(r);
    }
    return {
        models,
        loader_code: loaderCode(await customList()),
        note: 'مدل‌ها با meshopt فشرده‌اند؛ MeshoptDecoder لازم است. مقیاس بین پک‌ها یکسان نیست؛ همیشه با spawnModel(id, height) اندازه بده. دیگر لازم نیست ابزار را صدا بزنی؛ بازی را بنویس.'
    };
}

const HANDLERS = { three_list_models: listModels, three_get_model: getModel };

function isThreeTool(name) { return Object.prototype.hasOwnProperty.call(HANDLERS, name); }

function describeThreeToolCall(name, args) {
    args = args || {};
    if (name === 'three_list_models') return 'جستجوی مدل‌های سه‌بعدی' + (args.query ? ` «${args.query}»` : args.category ? ` (${args.category})` : '');
    if (name === 'three_get_model') return `خواندن مدل ${(Array.isArray(args.ids) ? args.ids.join('، ') : args.id) || ''}`;
    const editDesc = edit.describe(name, args);
    if (editDesc) return editDesc;
    return name;
}

async function executeThreeTool(name, args) {
    const handler = HANDLERS[name];
    if (!handler) return { error: `ابزار ناشناخته: ${name}` };
    try {
        return await handler(args || {});
    } catch (err) {
        return { error: `اجرای ابزار ناموفق بود: ${err && err.message ? err.message : 'خطای ناشناخته'}` };
    }
}

// متن برای system prompt تا مدل بداند این قابلیت وجود دارد.
function buildThreeModelsPrompt() {
    return '- کتابخانه‌ی مدل سه‌بعدی: برای بازی/صحنه‌ی three.js، ابزار three_list_models و three_get_model مدل‌های آماده (شخصیت با انیمیشن، اسلحه، ماشین، ساختمان، props) را می‌دهند. ' +
        'قبل از ساختن شکل با هندسه‌ی ساده، اول از این‌ها استفاده کن. هر ابزار را حداکثر یک‌بار با همان آرگومان صدا بزن (نتیجه ثابت است)، بعد کد لودی که ابزار می‌دهد را عیناً به کار ببر و بازی را بنویس. ' +
        'کد نهایی باید مدل‌های گرفته‌شده را واقعاً با spawnModel/loadModel لود کند؛ هرگز برای پاس شدن تست مدل را حذف یا با Box/Cylinder جایگزین نکن. ' +
        'خروجی run_in_browser شامل sceneAudit (اندازه، موقعیت، اندازه‌ی روی صفحه‌ی هر شیء) و خطاهای scene_problem است؛ اگر شیئی کوچک، بزرگ، زیر زمین یا بیرون از دید بود، علت را از همین اعداد پیدا کن و درست کن، بعد دوباره تست کن.' +
        '\n' + edit.PROMPT;
}

// --- ابزارهای ویرایش مدل (lib/threeModelEditTools.js) ---
// اگر وابستگی‌ها (gltf-transform / meshoptimizer) نصب نبود، چت خراب نمی‌شود؛ فقط ابزارهای ویرایش غیرفعال می‌مانند.
let edit = { DECLARATIONS: [], HANDLERS: {}, describe: () => null, PROMPT: '', loadCustomManifest: async () => [] };
try {
    edit = require('./threeModelEditTools');
    THREE_TOOL_DECLARATIONS.push(...edit.DECLARATIONS);
    Object.assign(HANDLERS, edit.HANDLERS);
} catch (e) {
    console.warn('threeModelEditTools load failed:', e && e.message);
}

module.exports = {
    THREE_TOOL_DECLARATIONS,
    isThreeTool,
    describeThreeToolCall,
    executeThreeTool,
    buildThreeModelsPrompt
};
