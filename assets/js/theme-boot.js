/**
 * ===================================================================
 * theme-boot.js  主题首屏同步脚本（必须放在 <head> 里同步加载）
 * -------------------------------------------------------------------
 * 目的：先于浏览器绘制就把主题写到 <html> 上，避免“先白后黑”闪屏。
 * 兼容：旧键值 {theme:'wine', fontScale:1} / theme:'auto' / 旧主题名 dark·green·orange
 * 存储：localStorage 主存 + cookie 兜底（沿用 sj_theme_pref 键名，老用户偏好不丢）
 * ===================================================================
 */
(function () {
    'use strict';
    var KEY = 'sj_theme_pref';
    var VALID_THEME = { ink: 1, graphite: 1, navy: 1, wine: 1, forest: 1, amber: 1, light: 1, paper: 1, dark: 1, green: 1, orange: 1 };
    var VALID_ACCENT = { brass: 1, copper: 1, teal: 1, green: 1, steel: 1, crimson: 1, sand: 1, slate: 1 };
    var VALID_FONT = { compact: 1, std: 1, comfort: 1, large: 1 };
    var SCALE = { compact: .92, std: 1, comfort: 1.08, large: 1.18 };
    var DEFAULTS = { theme: 'ink', accent: 'brass', font: 'std' };

    function parse(raw) {
        try { return JSON.parse(raw || '{}') || {}; } catch (e) { return {}; }
    }
    function readCookie(name) {
        try {
            var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
            if (!m) return '';
            return decodeURIComponent(m[1]);
        } catch (e) { return ''; }
    }
    function read() {
        var raw = '';
        /* 先读原生镜像键：sj_ 前缀的偏好被 Store 桥接接管后存在 IndexedDB 里，
           本脚本跑得比桥接早，直接读 sj_theme_pref 只会拿到 null → 按 light 画首帧。 */
        try { raw = localStorage.getItem('__sj_theme_mirror') || ''; } catch (e) { raw = ''; }
        if (!raw) { try { raw = localStorage.getItem(KEY) || ''; } catch (e) { raw = ''; } }
        if (!raw) raw = readCookie(KEY);
        var p = parse(raw);
        if (p && p.v !== 3) p = {};   /* 旧版浅色偏好作废，回默认深色 */
        // 旧版可能把 fontScale 存成数字
        if (p.fontScale && !p.font) {
            var s = Number(p.fontScale);
            p.font = s <= .96 ? 'compact' : s >= 1.14 ? 'large' : s >= 1.05 ? 'comfort' : 'std';
        }
        return p;
    }
    function resolveTheme(t) {
        if (!t) return DEFAULTS.theme;
        if (t === 'auto') {
            try {
                var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
                return dark ? 'ink' : 'light';
            } catch (e) { return 'ink'; }
        }
        // light 为浅色 canonical；旧名 paper 作为别名指向同一白色主题，老用户不掉回深色
        if (t === 'light' || t === 'paper') return 'light';
        // 旧主题名统一落到新预设，保证 data-theme 与主题面板选中态一致
        if (t === 'dark') return 'ink';
        if (t === 'green') return 'forest';
        if (t === 'orange') return 'amber';
        return VALID_THEME[t] ? t : DEFAULTS.theme;
    }
    function apply(p) {
        var r = document.documentElement;
        var theme = resolveTheme(p.theme);
        var accent = VALID_ACCENT[p.accent] ? p.accent : DEFAULTS.accent;
        var font = VALID_FONT[p.font] ? p.font : DEFAULTS.font;

        r.setAttribute('data-theme', theme);
        try { r.style.backgroundColor = ({ ink: '#0e1116', graphite: '#121416', navy: '#0b1017', wine: '#120e10',
            forest: '#0d1211', amber: '#13100c', light: '#f1f4f8', paper: '#f1f4f8' })[theme] || '#0e1116'; } catch (e) { }
        r.setAttribute('data-accent', accent);
        r.setAttribute('data-font', font);
        r.setAttribute('data-scheme', theme === 'light' ? 'light' : 'dark');
        try { r.style.setProperty('--ds-fs-scale', String(SCALE[font] || 1)); } catch (e) { }
        // 旧 CSS 变量名兼容（个别历史页面还在用 --font-scale）
        try { r.style.setProperty('--font-scale', String(SCALE[font] || 1)); } catch (e) { }

        // 浏览器原生控件（滚动条/日期选择器/输入框）跟随明暗
        var cs = theme === 'light' ? 'light' : 'dark';
        try { r.style.setProperty('color-scheme', cs); } catch (e) { }
        try { r.style.setProperty('--ds-color-scheme', cs); } catch (e) { }

        /* 首帧镜像：sj_ 前缀的偏好被 Store 桥接搬进 IndexedDB，页头那段内联脚本
           （跑在桥接安装之前）读 sj_theme_pref 只能拿到 null，于是按 light 画第一帧——
           深色主题下就是顶上闪一条白。这里用不带 sj_ 前缀的键往原生 localStorage
           同步一份，下一页首帧直接读得到。 */
        try {
            localStorage.setItem('__sj_theme_mirror', JSON.stringify({
                v: 3, theme: theme, accent: accent, font: font
            }));
        } catch (e) { }
    }

    apply(read());

    window.SJThemeBoot = { read: read, apply: apply, resolveTheme: resolveTheme, key: KEY };
})();


/* __sjBgSync：把当前主题底色同步给主进程（窗口背景色），避免翻页白闪 */
(function () {
    'use strict';
    var BG = {
        ink: '#0e1116', graphite: '#121416', navy: '#0b1017', wine: '#120e10',
        forest: '#0d1211', amber: '#13100c', light: '#f1f4f8', paper: '#f1f4f8'
    };
    function push() {
        try {
            if (!window.NativeBridge || !NativeBridge.setThemeBg) return;
            var t = document.documentElement.getAttribute('data-theme') || 'ink';
            NativeBridge.setThemeBg(BG[t] || '#0e1116');
        } catch (e) { }
    }
    push();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', push);
    else push();
    if (window.SJThemeBoot && SJThemeBoot.apply) {
        var orig = SJThemeBoot.apply;
        SJThemeBoot.apply = function (p) { var r = orig.apply(this, arguments); push(); return r; };
    }
})();
