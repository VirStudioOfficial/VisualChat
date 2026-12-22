// بررسی ایستای JS با ESLint (بدون اجرای کد)
const { Linter } = require('eslint');
const linter = new Linter({ configType: 'flat' });

const RULES = Object.fromEntries([
    'no-undef', 'no-redeclare', 'no-dupe-args', 'no-dupe-keys', 'no-dupe-class-members',
    'no-const-assign', 'no-unreachable', 'no-func-assign', 'no-import-assign'
].map(r => [r, 'error']));

const KNOWN = 'window document navigator location history localStorage sessionStorage console alert confirm prompt fetch setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame queueMicrotask structuredClone performance crypto URL URLSearchParams Blob File FileReader FormData Image Audio AudioContext Event CustomEvent KeyboardEvent MouseEvent Node Element HTMLElement MutationObserver ResizeObserver IntersectionObserver WebSocket Worker AbortController TextEncoder TextDecoder atob btoa indexedDB getComputedStyle matchMedia innerWidth innerHeight devicePixelRatio addEventListener removeEventListener self globalThis process require module exports __dirname __filename Buffer setImmediate Headers Request Response ReadableStream THREE Chart d3 _ $ jQuery'.split(' ');
const GLOBALS = Object.fromEntries(KNOWN.map(n => [n, 'readonly']));

function lint(code, fileName) {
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

module.exports = { newLintErrors };
