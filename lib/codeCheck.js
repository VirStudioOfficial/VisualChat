// بررسی ایستای JS با ESLint (بدون اجرای کد)
const { Linter } = require('eslint');
const linter = new Linter({ configType: 'flat' });

const RULES = Object.fromEntries([
    'no-undef', 'no-redeclare', 'no-dupe-args', 'no-dupe-keys', 'no-dupe-class-members',
    'no-const-assign', 'no-unreachable', 'no-func-assign', 'no-import-assign'
].map(r => [r, 'error']));

const KNOWN = 'window document navigator location history localStorage sessionStorage console alert confirm prompt fetch setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame queueMicrotask structuredClone performance crypto URL URLSearchParams Blob File FileReader FormData Image Audio AudioContext Event CustomEvent KeyboardEvent MouseEvent Node Element HTMLElement MutationObserver ResizeObserver IntersectionObserver WebSocket Worker AbortController TextEncoder TextDecoder atob btoa indexedDB getComputedStyle matchMedia innerWidth innerHeight devicePixelRatio addEventListener removeEventListener self globalThis process require module exports __dirname __filename Buffer setImmediate Headers Request Response ReadableStream THREE Chart d3 _ $ jQuery'.split(' ');
const GLOBALS = Object.fromEntries(KNOWN.map(n => [n, 'readonly']));

// فقط اسکریپت‌های داخل HTML را نگه می‌دارد؛ بقیه خالی می‌شود تا شماره‌ی خط‌ها ثابت بماند
function htmlToJs(html) {
    const re = /(<script\b([^>]*)>)([\s\S]*?)<\/script>/gi;
    const blank = t => t.replace(/[^\n]/g, ' ');
    let out = '', last = 0, m;
    while ((m = re.exec(html))) {
        const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(m[2]) || [])[1];
        if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
        const start = m.index + m[1].length;
        out += blank(html.slice(last, start)) + m[3];
        last = start + m[3].length;
    }
    return out + blank(html.slice(last));
}

function lint(code, fileName) {
    if (/\.html?$/i.test(fileName || '')) {
        const isModule = /<script\b[^>]*type\s*=\s*["']?module/i.test(code);
        return lint(htmlToJs(code), isModule ? 'x.mjs' : 'x.js');
    }
    const m = /\.(js|mjs|cjs|jsx)$/i.exec(fileName || '');
    if (!m || code.length > 600000) return [];
    const ext = m[1].toLowerCase();
    const isModule = ext === 'mjs' || ext === 'jsx' || /^\s*(import|export)\s/m.test(code);
    return linter.verify(code, [{
        files: ['**/*.{js,mjs,cjs,jsx}'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: isModule ? 'module' : 'script',
            parserOptions: { ecmaFeatures: { jsx: ext === 'jsx' } },
            globals: GLOBALS
        },
        rules: RULES
    }], { filename: 'file.' + ext });
}

// فقط خطاهایی که بعد از ویرایش تازه اضافه شده‌اند
function newLintErrors(before, after, fileName) {
    const key = e => `${e.ruleId}|${e.message}`;
    const old = new Map();
    for (const e of lint(before, fileName)) old.set(key(e), (old.get(key(e)) || 0) + 1);
    return lint(after, fileName).filter(e => {
        const n = old.get(key(e)) || 0;
        if (n > 0) { old.set(key(e), n - 1); return false; }
        return true;
    }).slice(0, 15).map(e => `خط ${e.line}: ${e.message} (${e.ruleId || 'syntax'})`);
}

// توابعی که امضایشان عوض شده یا حذف شده‌اند، و جاهایی که هنوز نامشان آمده
function changedFunctionRefs(before, after, allFiles) {
    const signatures = code => {
        const re = /(?:\bfunction\s*\*?\s+([\w$]+)\s*\(([^)]*)\)|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\s*)?\(([^)]*)\)\s*(?:=>|\{))/g;
        const map = new Map();
        let m;
        while ((m = re.exec(code))) map.set(m[1] || m[3], (m[2] ?? m[4]).replace(/\s+/g, ''));
        return map;
    };
    const now = signatures(after);
    const out = [];
    for (const [name, params] of signatures(before)) {
        if (now.get(name) === params) continue;
        const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
        const refs = [];
        for (const [file, content] of allFiles) {
            content.split('\n').forEach((line, i) => {
                if (refs.length < 20 && word.test(line)) refs.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
            });
        }
        if (refs.length) out.push({ name, change: now.has(name) ? 'امضا عوض شد' : 'تعریف حذف یا تغییر نام داده شد', refs });
        if (out.length >= 5) break;
    }
    return out;
}

module.exports = { newLintErrors, changedFunctionRefs };
