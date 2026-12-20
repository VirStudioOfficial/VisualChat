// lib/threeModelEditTools.js
// ابزارهای «ویرایش» مدل‌های GLB کتابخانه‌ی Virtual Chat.
// سه ابزار: three_inspect_model (ساختار را می‌خواند)، three_edit_model (عملیات ساده روی مدل)،
// three_save_model (نسخه‌ی ویرایش‌شده را تو گیت‌هاب commit می‌کند).
// مدل هرگز بایت GLB را نمی‌بیند؛ فقط لیست عملیات می‌دهد و ما سمت سرور با gltf-transform اعمال می‌کنیم.
//
// نصب:  npm i @gltf-transform/core@4 @gltf-transform/extensions@4 meshoptimizer
// env:  GITHUB_TOKEN (دسترسی contents:write فقط روی همین ریپو), GITHUB_REPO="owner/repo", GITHUB_BRANCH (پیش‌فرض main)

// پکیج‌ها با import() پویا لود می‌شوند (نه require): gltf-transform به property-graph وابسته است که فقط ESM است
// و require() آن روی Vercel خطا می‌دهد. import() هم با پکیج CJS و هم ESM کار می‌کند.
let _lib = null;
async function lib() {
    if (_lib) return _lib;
    const [core, ext, mo] = await Promise.all([
        import('@gltf-transform/core'),
        import('@gltf-transform/extensions'),
        import('meshoptimizer')
    ]);
    const pick = (m, k) => (m && m[k]) || (m && m.default && m.default[k]);
    const L = {
        NodeIO: pick(core, 'NodeIO'),
        getBounds: pick(core, 'getBounds'),
        ALL_EXTENSIONS: pick(ext, 'ALL_EXTENSIONS'),
        MeshoptDecoder: pick(mo, 'MeshoptDecoder'),
        MeshoptEncoder: pick(mo, 'MeshoptEncoder')
    };
    for (const [k, v] of Object.entries(L)) if (!v) throw new Error(`بارگذاری ${k} از پکیج‌ها ممکن نشد (نسخه‌ی پکیج را چک کن)`);
    return L;
}

const MANIFEST_PATH = 'lib/threeModels.manifest.json';
const GLB_DIR = 'public/models/glb';
const MAX_BYTES = 20 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const BASE_URL = (process.env.THREE_MODELS_BASE_URL || '/models/glb').replace(/\/$/, '');
let MANIFEST = [];
try { MANIFEST = require('./threeModels.manifest.json'); } catch (_) { /* بدون manifest هم کار می‌کند */ }
const BY_ID = new Map(MANIFEST.map(m => [m.id, m]));

// نسخه‌های ویرایش‌شده (هنوز commit نشده). browserRunner هم از همین Map می‌خواند تا
// run_in_browser مدل جدید را فوراً ببیند. فقط در همان instance سرورلس زنده می‌ماند.
const editedModels = new Map();

let _io = null;
async function getIO() {
    if (_io) return _io;
    const { NodeIO, ALL_EXTENSIONS, MeshoptDecoder, MeshoptEncoder } = await lib();
    await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
    _io = new NodeIO()
        .registerExtensions(ALL_EXTENSIONS)
        .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
    return _io;
}

async function loadBuffer(id) {
    if (editedModels.has(id)) return editedModels.get(id);
    if (!/^https?:\/\//.test(BASE_URL)) throw new Error('THREE_MODELS_BASE_URL مطلق (https) نیست');
    const res = await fetch(`${BASE_URL}/${id}.glb`);
    if (!res.ok) throw new Error(`مدل «${id}» پیدا نشد (HTTP ${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('فایل بزرگ‌تر از ۲۰MB است');
    return buf;
}

// ---------- ابزارهای کمکی ----------
const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linearToSrgb = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

function hexToLinear(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) throw new Error(`رنگ «${hex}» معتبر نیست (مثل #ff0000)`);
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => srgbToLinear(v / 255));
}
function linearToHex(rgb) {
    return '#' + rgb.slice(0, 3).map(v => Math.round(Math.min(1, Math.max(0, linearToSrgb(v))) * 255).toString(16).padStart(2, '0')).join('');
}

function eulerToQuat(x, y, z) { // ترتیب XYZ مثل three.js
    const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
    const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
    return [
        s1 * c2 * c3 + c1 * s2 * s3,
        c1 * s2 * c3 - s1 * c2 * s3,
        c1 * c2 * s3 + s1 * s2 * c3,
        c1 * c2 * c3 - s1 * s2 * s3
    ];
}
function qmul(a, b) {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
    ];
}
const round = (v, n = 3) => Math.round(v * 10 ** n) / 10 ** n;

function allJointNodes(doc) {
    const set = new Set();
    for (const skin of doc.getRoot().listSkins()) for (const j of skin.listJoints()) set.add(j);
    return set;
}
function containsJoint(node, joints) {
    if (joints.has(node)) return true;
    return node.listChildren().some(c => containsJoint(c, joints));
}
function findNodes(doc, name) {
    return doc.getRoot().listNodes().filter(n => n.getName() === name);
}
function findMaterials(doc, name) {
    const all = doc.getRoot().listMaterials();
    if (!name || name === 'all') return all;
    return all.filter(m => m.getName() === name);
}
function names(list, max = 40) {
    return list.slice(0, max).map(x => x.getName()).filter(Boolean).join(', ');
}

// ---------- ابزار ۱: بازرسی ----------
async function inspectModel(args) {
    const id = String(args.id || '');
    if (!ID_RE.test(id)) return { error: 'id معتبر نیست.' };
    const buf = await loadBuffer(id);
    const doc = await (await getIO()).readBinary(new Uint8Array(buf));
    const root = doc.getRoot();
    const joints = allJointNodes(doc);

    const lines = [];
    const walk = (node, depth) => {
        if (lines.length >= 150) return;
        const tags = [node.getMesh() ? 'mesh' : null, joints.has(node) ? 'joint' : null].filter(Boolean).join(',');
        lines.push(`${'  '.repeat(depth)}${node.getName() || '(بی‌نام)'}${tags ? ' [' + tags + ']' : ''}`);
        node.listChildren().forEach(c => walk(c, depth + 1));
    };
    const scene = root.getDefaultScene() || root.listScenes()[0];
    scene.listChildren().forEach(n => walk(n, 0));

    const b = (await lib()).getBounds(scene);
    const mats = root.listMaterials().map(m => ({
        name: m.getName() || '(بی‌نام)',
        color: linearToHex(m.getBaseColorFactor()),
        roughness: round(m.getRoughnessFactor(), 2),
        metalness: round(m.getMetallicFactor(), 2),
        has_texture: !!m.getBaseColorTexture()
    }));
    return {
        id,
        edited_unsaved: editedModels.has(id),
        size_xyz: b.max.map((v, i) => round(v - b.min[i], 3)),
        min_y: round(b.min[1], 3),
        skinned: root.listSkins().length > 0,
        animations: root.listAnimations().map(a => a.getName()),
        materials: mats,
        node_tree: lines.join('\n') + (lines.length >= 150 ? '\n… (کوتاه شد)' : ''),
        note: 'نام node و material را عیناً در three_edit_model بده. node هایی که joint هستند را حذف نکن.'
    };
}

// ---------- ابزار ۲: ویرایش ----------
function applyOp(doc, op, report) {
    const kind = op && op.op;
    if (kind === 'set_color' || kind === 'set_material') {
        const mats = findMaterials(doc, op.material);
        if (!mats.length) throw new Error(`متریال «${op.material}» نیست. موجودها: ${names(doc.getRoot().listMaterials())}`);
        for (const m of mats) {
            if (op.color) {
                const c = hexToLinear(op.color);
                m.setBaseColorFactor([c[0], c[1], c[2], m.getBaseColorFactor()[3]]);
                if (op.drop_texture) m.setBaseColorTexture(null);
            }
            if (typeof op.roughness === 'number') m.setRoughnessFactor(Math.min(1, Math.max(0, op.roughness)));
            if (typeof op.metalness === 'number') m.setMetallicFactor(Math.min(1, Math.max(0, op.metalness)));
            if (op.emissive) m.setEmissiveFactor(hexToLinear(op.emissive));
            if (typeof op.alpha === 'number') {
                const c = m.getBaseColorFactor(); c[3] = Math.min(1, Math.max(0, op.alpha));
                m.setBaseColorFactor(c);
                m.setAlphaMode(c[3] < 1 ? 'BLEND' : 'OPAQUE');
            }
        }
        if (op.color && mats.some(m => m.getBaseColorTexture())) {
            report.warnings.push('رنگ روی متریال دارای تکسچر ضرب می‌شود (tint). برای جایگزینی کامل drop_texture:true بده.');
        }
        return `${kind}: ${mats.length} متریال`;
    }

    if (kind === 'transform') {
        const scene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
        const targets = op.node ? findNodes(doc, op.node) : scene.listChildren();
        if (!targets.length) throw new Error(`node «${op.node}» نیست. نمونه‌ها: ${names(doc.getRoot().listNodes())}`);
        for (const n of targets) {
            if (op.scale != null) {
                const s = Array.isArray(op.scale) ? op.scale : [op.scale, op.scale, op.scale];
                if (s.length !== 3 || s.some(v => typeof v !== 'number' || v <= 0)) throw new Error('scale باید عدد مثبت یا [x,y,z] مثبت باشد');
                const cur = n.getScale();
                n.setScale([cur[0] * s[0], cur[1] * s[1], cur[2] * s[2]]);
            }
            if (op.rotate_deg) {
                const [x, y, z] = op.rotate_deg.map(d => (Number(d) * Math.PI) / 180);
                n.setRotation(qmul(eulerToQuat(x, y, z), n.getRotation()));
            }
            if (op.translate) {
                const t = n.getTranslation();
                n.setTranslation([t[0] + op.translate[0], t[1] + op.translate[1], t[2] + op.translate[2]]);
            }
        }
        return `transform: ${targets.length} node`;
    }

    if (kind === 'rename_node') {
        const ns = findNodes(doc, op.node);
        if (!ns.length || !op.new_name) throw new Error(`node «${op.node}» یا new_name نامعتبر است`);
        ns.forEach(n => n.setName(String(op.new_name)));
        return `rename_node: ${ns.length}`;
    }

    if (kind === 'delete_node') {
        const ns = findNodes(doc, op.node);
        if (!ns.length) throw new Error(`node «${op.node}» نیست. نمونه‌ها: ${names(doc.getRoot().listNodes())}`);
        const joints = allJointNodes(doc);
        for (const n of ns) {
            if (containsJoint(n, joints)) throw new Error(`«${n.getName()}» (یا زیرشاخه‌اش) استخوان اسکلت است؛ حذفش مدل و انیمیشن را خراب می‌کند. به‌جاش scale را ۰.۰۰۱ بده یا mesh های زیرشاخه را حذف کن.`);
            n.dispose();
        }
        return `delete_node: ${ns.length}`;
    }

    throw new Error(`عملیات ناشناخته: ${kind}`);
}

async function editModel(args) {
    const id = String(args.id || '');
    const saveAs = String(args.save_as || `${id}_edit`);
    if (!ID_RE.test(id) || !ID_RE.test(saveAs)) return { error: 'id یا save_as معتبر نیست (فقط حروف لاتین، عدد، _ و -).' };
    const ops = Array.isArray(args.ops) ? args.ops.slice(0, 30) : [];
    if (!ops.length) return { error: 'ops خالی است.' };
    if (saveAs !== id && BY_ID.has(saveAs)) return { error: `id «${saveAs}» از قبل در کتابخانه هست؛ اسم دیگری بده.` };

    const io = await getIO();
    const doc = await io.readBinary(new Uint8Array(await loadBuffer(id)));
    const report = { applied: [], warnings: [] };
    try {
        ops.forEach((op, i) => report.applied.push(`${i + 1}. ${applyOp(doc, op, report)}`));
    } catch (e) {
        // اتمی: هیچ‌چیز ذخیره نمی‌شود
        return { error: `عملیات ${report.applied.length + 1} ناموفق بود و هیچ تغییری ذخیره نشد: ${e.message}`, applied_before_error: report.applied };
    }

    const out = Buffer.from(await io.writeBinary(doc));
    if (out.length > MAX_BYTES) return { error: 'خروجی بزرگ‌تر از ۲۰MB شد.' };
    editedModels.set(saveAs, out);

    const scene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
    const b = (await lib()).getBounds(scene);
    return {
        id: saveAs,
        source: id,
        applied: report.applied,
        warnings: report.warnings,
        size_xyz: b.max.map((v, i) => round(v - b.min[i], 3)),
        bytes: out.length,
        committed: false,
        next_step: `مدل در تست مرورگر با spawnModel("${saveAs}", height) لود می‌شود. بعد از تست، فقط اگر کاربر خواست ذخیره‌ی دائمی، three_save_model({id:"${saveAs}"}) را صدا بزن. بدون آن، بعد از پایان درخواست از بین می‌رود.`
    };
}

// ---------- ابزار ۳: commit تو گیت‌هاب ----------
async function gh(path, opts = {}) {
    const repo = process.env.GITHUB_REPO;
    const token = process.env.GITHUB_TOKEN;
    if (!repo || !token) throw new Error('GITHUB_REPO یا GITHUB_TOKEN تنظیم نشده است.');
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
        ...opts,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
            'User-Agent': 'virtual-chat'
        }
    });
    return res;
}

async function putFile(path, contentBuf, message, branch) {
    let sha;
    const cur = await gh(`${path}?ref=${encodeURIComponent(branch)}`);
    if (cur.ok) sha = (await cur.json()).sha;
    else if (cur.status !== 404) throw new Error(`خواندن ${path}: HTTP ${cur.status}`);
    const res = await gh(path, {
        method: 'PUT',
        body: JSON.stringify({ message, branch, content: contentBuf.toString('base64'), ...(sha ? { sha } : {}) })
    });
    if (!res.ok) throw new Error(`نوشتن ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 150)}`);
    return res.json();
}

async function saveModel(args) {
    const id = String(args.id || '');
    if (!ID_RE.test(id)) return { error: 'id معتبر نیست.' };
    const buf = editedModels.get(id);
    if (!buf) return { error: `نسخه‌ی ویرایش‌شده‌ای با id «${id}» در این درخواست نیست. اول three_edit_model بزن.` };
    const branch = process.env.GITHUB_BRANCH || 'main';

    // ۱) خود GLB
    await putFile(`${GLB_DIR}/${id}.glb`, buf, `Add edited model ${id}`, branch);

    // ۲) manifest تا مدل در three_list_models هم بیاید
    const srcId = String(args.source || id.replace(/_edit\d*$/, ''));
    const src = BY_ID.get(srcId) || {};
    const doc = await (await getIO()).readBinary(new Uint8Array(buf));
    const scene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
    const b = (await lib()).getBounds(scene);
    const entry = {
        id,
        name: args.name || `${src.name || id} (edited)`,
        cat: src.cat || 'props',
        pack: src.pack || 'custom',
        size: b.max.map((v, i) => round(v - b.min[i], 2)),
        anims: doc.getRoot().listAnimations().map(a => a.getName())
    };
    const mRes = await gh(`${MANIFEST_PATH}?ref=${encodeURIComponent(branch)}`);
    if (!mRes.ok) throw new Error(`خواندن manifest: HTTP ${mRes.status}`);
    const mJson = await mRes.json();
    const list = JSON.parse(Buffer.from(mJson.content, 'base64').toString('utf8'));
    const idx = list.findIndex(m => m.id === id);
    if (idx >= 0) list[idx] = entry; else list.push(entry);
    await putFile(MANIFEST_PATH, Buffer.from(JSON.stringify(list, null, 2)), `Update manifest for ${id}`, branch);

    return {
        saved: true, id, branch,
        note: 'commit شد. بعد از دیپلوی Vercel (حدود ۱–۲ دقیقه) مدل از آدرس سایت و three_list_models در دسترس است. تا آن موقع بازی‌ای که این id را لود می‌کند روی سایت اصلی کار نمی‌کند.'
    };
}

// ---------- تعریف ابزارها ----------
const DECLARATIONS = [
    {
        name: 'three_inspect_model',
        description:
            'ساختار داخلی یک مدل GLB کتابخانه را به متن می‌دهد: درخت node ها (با علامت mesh/joint)، متریال‌ها با رنگ و roughness/metalness، انیمیشن‌ها، اندازه. ' +
            'قبل از هر ویرایش با three_edit_model اول این را صدا بزن تا اسم دقیق node و متریال را بدانی؛ اسم‌ها را حدس نزن.',
        parameters: { type: 'object', properties: { id: { type: 'string', description: 'id مدل، مثل "men_swat".' } }, required: ['id'] }
    },
    {
        name: 'three_edit_model',
        description:
            'روی یک مدل GLB آماده تغییر اعمال می‌کند و نتیجه را با id جدید نگه می‌دارد (اصل فایل دست نمی‌خورد). همه‌ی عملیات یک‌جا و اتمی اجرا می‌شوند. ' +
            'عملیات (op): ' +
            'set_color {material|"all", color:"#rrggbb", drop_texture?}؛ ' +
            'set_material {material|"all", roughness?, metalness?, emissive?, alpha?}؛ ' +
            'transform {node? (بدون node یعنی کل مدل), scale: عدد یا [x,y,z] (ضرب‌شونده), translate:[x,y,z], rotate_deg:[x,y,z]}؛ ' +
            'rename_node {node, new_name}؛ delete_node {node} (استخوان‌ها قابل حذف نیستند). ' +
            'بعد از ویرایش، مدل جدید در run_in_browser با همان id لود می‌شود. ذخیره‌ی دائمی فقط با three_save_model.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'مدل مبدأ (یا یک نسخه‌ی ویرایش‌شده‌ی همین درخواست برای ویرایش مجدد).' },
                save_as: { type: 'string', description: 'id جدید، فقط a-z A-Z 0-9 _ - ؛ پیش‌فرض "<id>_edit".' },
                ops: {
                    type: 'array',
                    description: 'فهرست عملیات (حداکثر ۳۰).',
                    items: {
                        type: 'object',
                        properties: {
                            op: { type: 'string', description: 'set_color | set_material | transform | rename_node | delete_node' },
                            material: { type: 'string' }, node: { type: 'string' }, new_name: { type: 'string' },
                            color: { type: 'string' }, emissive: { type: 'string' }, drop_texture: { type: 'boolean' },
                            roughness: { type: 'number' }, metalness: { type: 'number' }, alpha: { type: 'number' },
                            scale: { description: 'عدد یا آرایه‌ی ۳تایی' },
                            translate: { type: 'array', items: { type: 'number' } },
                            rotate_deg: { type: 'array', items: { type: 'number' } }
                        },
                        required: ['op']
                    }
                }
            },
            required: ['id', 'ops']
        }
    },
    {
        name: 'three_save_model',
        description:
            'نسخه‌ی ویرایش‌شده را در گیت‌هاب commit می‌کند (GLB + manifest) تا بعد از دیپلوی جزو کتابخانه شود. ' +
            'فقط وقتی صدا بزن که کاربر صریحاً خواست ذخیره/commit شود و تست مرورگر مدل را درست نشان داده باشد. هرگز خودسرانه صدا نزن.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'همان save_as خروجی three_edit_model.' },
                source: { type: 'string', description: 'id مدل اصلی (برای کپی دسته/پک در manifest).' },
                name: { type: 'string', description: 'اسم نمایشی (اختیاری).' }
            },
            required: ['id']
        }
    }
];

const HANDLERS = { three_inspect_model: inspectModel, three_edit_model: editModel, three_save_model: saveModel };

function describe(name, args) {
    args = args || {};
    if (name === 'three_inspect_model') return `بررسی ساختار مدل ${args.id || ''}`;
    if (name === 'three_edit_model') return `ویرایش مدل ${args.id || ''} (${Array.isArray(args.ops) ? args.ops.length : 0} تغییر)`;
    if (name === 'three_save_model') return `ذخیره‌ی مدل ${args.id || ''} در گیت‌هاب`;
    return null;
}

const PROMPT =
    '- ویرایش مدل: اگر کاربر خواست رنگ/اندازه/قطعه‌ی یک مدل آماده عوض شود، اول three_inspect_model(id) را بزن، بعد با اسم‌های دقیقش three_edit_model را یک‌بار با همه‌ی تغییرات صدا بزن، بعد با run_in_browser و sceneAudit نتیجه را بررسی کن. ' +
    'در بازی از id جدید استفاده کن. three_save_model فقط با درخواست صریح کاربر. اگر مدل اسکلت‌دار است استخوان‌ها را حذف نکن؛ برای تغییر اندازه از transform روی کل مدل استفاده کن.';

module.exports = { DECLARATIONS, HANDLERS, describe, PROMPT, editedModels };
