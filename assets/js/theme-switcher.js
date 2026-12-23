/**
 * ===================================================================
 * theme-switcher.js  主题面板（工作台内轻量面板，即选即生效）
 * -------------------------------------------------------------------
 * 能力：7 套预设（6 深 + 1 浅）、8 种强调色、4 档字号；全部只改 --ds-* 令牌，
 *       不写任何 !important，不重排页面（切主题不引起布局跳动）。
 * 记忆：localStorage（按账号隔离 + 全局兜底）+ cookie 兜底，沿用 sj_theme_pref 键名。
 * 兼容：旧值 {theme:'wine',fontScale:1}、theme:'auto'、旧主题名 dark/green/orange。
 * ===================================================================
 */
(function (global) {
    'use strict';
    var KEY = 'sj_theme_pref';
    var VALID_ACCENT = ['brass', 'copper', 'teal', 'green', 'steel', 'crimson', 'sand', 'slate'];
    var VALID_FONT = ['compact', 'std', 'comfort', 'large'];
    var PRESETS = [
        { id: 'ink', name: '墨黑', bg: '#0e1116', elev: '#141821', bar: '#d8a24a', group: 'dark' },
        { id: 'graphite', name: '石墨', bg: '#121416', elev: '#181b1e', bar: '#8b9db1', group: 'dark' },
        { id: 'navy', name: '深海', bg: '#0b1017', elev: '#111823', bar: '#45a89a', group: 'dark' },
        { id: 'wine', name: '酒红', bg: '#120e10', elev: '#1a1417', bar: '#c9605c', group: 'dark' },
        { id: 'forest', name: '墨绿', bg: '#0d1211', elev: '#131a18', bar: '#63a86f', group: 'dark' },
        { id: 'amber', name: '暖棕', bg: '#13100c', elev: '#1b1712', bar: '#d9a94f', group: 'dark' },
        { id: 'light', name: '白色', bg: '#fafafa', elev: '#ffffff', bar: '#8a5f1f', group: 'light' }
    ];
    var ACCENTS = [
        { id: 'brass', name: '黄铜', color: '#d8a24a' },
        { id: 'copper', name: '古铜', color: '#c07a55' },
        { id: 'teal', name: '青灰', color: '#45a89a' },
        { id: 'green', name: '草绿', color: '#63a86f' },
        { id: 'steel', name: '钢蓝', color: '#6494bd' },
        { id: 'crimson', name: '朱红', color: '#c9605c' },
        { id: 'sand', name: '砂色', color: '#c3ad82' },
        { id: 'slate', name: '石板', color: '#8b9db1' }
    ];
    var FONTS = [
        { id: 'compact', name: '紧凑' },
        { id: 'std', name: '标准' },
        { id: 'comfort', name: '舒适' },
        { id: 'large', name: '大号' }
    ];
    var DEFAULTS = { theme: 'ink', accent: 'brass', font: 'std' };

    var $panel = null;
    var openBtn = null;

    function currentUser() {
        try {
            var u = global.SJ && global.SJ.Auth && global.SJ.Auth.currentUser && global.SJ.Auth.currentUser();
            return (u && u.username) || '';
        } catch (e) { return ''; }
    }
    function userKey() {
        var u = currentUser();
        return u ? KEY + ':' + u : '';
    }
    function readCookie(name) {
        try {
            var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
            return m ? decodeURIComponent(m[1]) : '';
        } catch (e) { return ''; }
    }
    function parse(raw) {
        try { return JSON.parse(raw || '{}') || {}; } catch (e) { return {}; }
    }
    function read() {
        var raw = '';
        try { var uk = userKey(); if (uk) raw = localStorage.getItem(uk) || ''; } catch (e) { }
        if (!raw) { try { raw = localStorage.getItem(KEY) || ''; } catch (e) { raw = ''; } }
        if (!raw) raw = readCookie(KEY);
        var p = parse(raw);
        if (p && p.v !== 3) return {};   /* 旧版浅色偏好作废，回默认深色 */
        if (p.theme && typeof p.theme === 'object') p.theme = p.theme.id;
        return p;
    }
    function normalize(p) {
        p = p || {};
        var theme = p.theme;
        if (theme === 'auto') {
            theme = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'ink' : 'light';
        }
        // 旧名 paper 别名映射到 canonical light；dark/green/orange 同样归一
        if (theme === 'paper' || theme === 'light') theme = 'light';
        if (theme === 'dark') theme = 'ink';
        if (theme === 'green') theme = 'forest';
        if (theme === 'orange') theme = 'amber';
        if (!PRESETS.some(function (x) { return x.id === theme; })) theme = DEFAULTS.theme;
        var accent = VALID_ACCENT.indexOf(p.accent) >= 0 ? p.accent : DEFAULTS.accent;
        var font = VALID_FONT.indexOf(p.font) >= 0 ? p.font : DEFAULTS.font;
        if (!p.font && p.fontScale) {
            var s = Number(p.fontScale);
            font = s <= .96 ? 'compact' : s >= 1.14 ? 'large' : s >= 1.05 ? 'comfort' : 'std';
        }
        return { theme: theme, accent: accent, font: font };
    }

    function write(p) {
        var json = JSON.stringify({ theme: p.theme, accent: p.accent, font: p.font, v: 3 });
        try { var uk = userKey(); if (uk) localStorage.setItem(uk, json); } catch (e) { }
        try { localStorage.setItem(KEY, json); } catch (e) { }
        try {
            document.cookie = KEY + '=' + encodeURIComponent(json) + ';path=/;max-age=' + (60 * 60 * 24 * 365);
        } catch (e) { }
    }

    function apply(p) {
        var pref = normalize(p);
        if (global.SJThemeBoot && global.SJThemeBoot.apply) {
            global.SJThemeBoot.apply(pref);
        } else {
            var r = document.documentElement;
            r.setAttribute('data-theme', pref.theme);
            r.setAttribute('data-accent', pref.accent);
            r.setAttribute('data-font', pref.font);
        }
        // 主题一换就同步刷新「翻页首帧」用的配色缓存（shell-cache 的 ghost 色板），
        // 否则下一次点左侧其他页时，首帧会拿上一套主题的底色铺上去——深色闪白、浅色闪黑。
        try { if (global.SJShellCache && global.SJShellCache.savePal) global.SJShellCache.savePal(); } catch (e) { }
        syncActive(pref);
        return pref;
    }

    function syncActive(pref) {
        if (!$panel) return;
        $panel.find('.ds-theme-swatch').each(function () {
            this.classList.toggle('is-active', this.getAttribute('data-theme-id') === pref.theme);
        });
        $panel.find('.ds-accent-dot').each(function () {
            this.classList.toggle('is-active', this.getAttribute('data-accent-id') === pref.accent);
        });
        $panel.find('.ds-font-seg button').each(function () {
            this.classList.toggle('is-active', this.getAttribute('data-font-id') === pref.font);
        });
    }

    function set(patch, persist) {
        var next = $.extend({}, normalize(read()), patch);
        if (persist !== false) write(next);
        apply(next);
        return next;
    }

    function buildPanel() {
        var html = [];
        html.push('<div class="ds-theme-head"><span>界面主题</span><small>即选即生效</small></div>');
        html.push('<div class="ds-theme-section"><span>深色主题</span><div class="ds-theme-swatches ds-theme-dark"></div></div>');
        html.push('<div class="ds-theme-section"><span>白色主题</span><div class="ds-theme-swatches ds-theme-light"></div></div>');
        html.push('<div class="ds-theme-section"><span>强调色</span><div class="ds-accent-dots"></div></div>');
        html.push('<div class="ds-theme-section"><span>字号</span><div class="ds-font-seg"></div></div>');
        html.push('<div class="ds-theme-footer"><span class="ds-theme-hint">偏好会记住在本机</span>' +
                  '<button type="button" class="ds-theme-reset">恢复默认</button></div>');

        $panel = $('<div class="ds-theme-panel" role="dialog" aria-label="界面主题"></div>').html(html.join(''));

        var $darkSw = $panel.find('.ds-theme-dark');
        var $lightSw = $panel.find('.ds-theme-light');
        PRESETS.forEach(function (p) {
            var $b = $('<button type="button" class="ds-theme-swatch"></button>')
                .attr({ 'data-theme-id': p.id, 'data-preview-scheme': p.group === 'light' ? 'light' : 'dark', title: p.name });
            $b.append('<span class="sw-bg" style="background:' + p.bg + '"></span>');
            $b.append('<span class="sw-bar" style="background:' + p.bar + '"></span>');
            $b.append('<span class="sw-name">' + p.name + '</span>');
            (p.group === 'light' ? $lightSw : $darkSw).append($b);
        });

        var $dots = $panel.find('.ds-accent-dots');
        ACCENTS.forEach(function (a) {
            $dots.append($('<button type="button" class="ds-accent-dot"></button>')
                .attr({ 'data-accent-id': a.id, title: a.name })
                .css('background', a.color));
        });

        var $seg = $panel.find('.ds-font-seg');
        FONTS.forEach(function (f) {
            $seg.append($('<button type="button"></button>')
                .attr('data-font-id', f.id).text(f.name));
        });

        $('body').append($panel);

        $panel.on('click', '.ds-theme-swatch', function () { set({ theme: this.getAttribute('data-theme-id') }); });
        $panel.on('click', '.ds-accent-dot', function () { set({ accent: this.getAttribute('data-accent-id') }); });
        $panel.on('click', '.ds-font-seg button', function () { set({ font: this.getAttribute('data-font-id') }); });
        $panel.on('click', '.ds-theme-reset', function () { set(DEFAULTS); });
        $panel.on('click', function (e) { e.stopPropagation(); });
        return $panel;
    }

    function place(btn) {
        if (!$panel || !btn) return;
        var r = btn.getBoundingClientRect();
        var w = $panel.outerWidth() || 292;
        var h = $panel.outerHeight() || 320;
        var top = r.bottom + 8;
        var left = r.right - w;
        if (left < 8) left = 8;
        if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
        if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
        $panel.css({ top: Math.max(8, top) + 'px', left: left + 'px' });
    }

    function openPanel(btn) {
        if (!$panel) buildPanel();
        openBtn = btn;
        syncActive(normalize(read()));
        $panel.addClass('is-open');
        place(btn);
    }
    function closePanel() {
        if ($panel) $panel.removeClass('is-open');
        openBtn = null;
    }

    function mount(target) {
        var btn = target && target.jquery ? target[0] : (typeof target === 'string' ? document.querySelector(target) : target);
        if (!btn || btn.__dsThemeMounted) return;
        btn.__dsThemeMounted = true;
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            if ($panel && $panel.hasClass('is-open') && openBtn === btn) { closePanel(); return; }
            openPanel(btn);
        });
        apply(read());
    }

    $(document).on('click', function (e) {
        if ($panel && $panel.hasClass('is-open') && !$(e.target).closest('.ds-theme-panel, #btn-theme-switch').length) closePanel();
    });
    $(document).on('keydown', function (e) { if (e.key === 'Escape') closePanel(); });
    $(window).on('resize', function () { if (openBtn) place(openBtn); });

    window.addEventListener('storage', function (e) {
        if (e.key && e.key.indexOf(KEY) === 0) apply(read());
    });

    global.ThemeSwitcher = {
        mount: mount,
        open: openPanel,
        close: closePanel,
        set: set,
        read: read,
        apply: apply,
        presets: PRESETS,
        accents: ACCENTS,
        fonts: FONTS
    };
})(window);
