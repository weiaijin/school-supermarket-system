/**
 * shell-cache.js  外壳（自绘标题栏之外的那层：左侧导航 + 顶栏）首帧兜底
 * -------------------------------------------------------------------
 * 背景：本系统是多文档应用，点左侧导航是整页跳转，新页面要 60~120ms 才把
 *       .admin-layout 画出来。这段时间 #app 是空的，看起来就是"导航栏闪了一下"。
 *
 * 做法：把上一次渲染好的外壳 HTML 存在 sessionStorage 里；下一页在 <body>
 *       解析到 #app 的瞬间，先把这份外壳"贴"到 #app 上（ghost，pointer-events:none）。
 *       等真正的 .admin-layout 出现，立刻撤掉 ghost。
 *       即：nav 从第一帧就在，后面只是同位置换成真外壳，肉眼看不到重建。
 *
 * 安全：ghost 不接收鼠标事件；真外壳一出现或 600ms 未出现都强制移除；
 *       缓存按「账号 + 学期 + 侧栏折叠态」签名，签名不符直接忽略。
 */
(function () {
    'use strict';
    var KEY = 'sj_shell_ghost_html';
    var SIG = 'sj_shell_ghost_sig';
    var PAL_KEY = 'sj_shell_ghost_pal';
    var GHOST_ID = 'sj-shell-ghost';

    function signature() {
        // 只用 sessionStorage 里现成的东西算签名：这段代码在 <body> 里第一帧就会跑，
        // 那时 common.js（window.SJ）还没加载，取 SJ.Utils.getCurrentTerm() 会拿到空值，
        // 导致签名对不上、缓存永远贴不出来。
        var u = '';
        try {
            var raw = sessionStorage.getItem('sj_login_user') || '';
            u = (JSON.parse(raw) || {}).username || '';
        } catch (e) { u = ''; }
        var c = '';
        try { c = sessionStorage.getItem('sj_sidebar_collapsed') || ''; } catch (e) { c = ''; }
        // 学期也算签名：切学期后整页重载，ghost 若还贴着旧学期，顶栏会先显示错的学期再跳回来。
        // 学期值由 Utils.setCurrentTerm 镜像到 sessionStorage（这段代码跑时 SJ 还没加载）。
        var t = '';
        try { t = sessionStorage.getItem('sj_term_mirror') || ''; } catch (e) { t = ''; }
        return u + '|' + c + '|' + t;
    }

    function removeGhost() {
        var g = document.getElementById(GHOST_ID);
        if (g && g.parentNode) g.parentNode.removeChild(g);
    }

    function paint() {
        try {
            var app = document.getElementById('app');
            if (!app || app.querySelector('.admin-layout')) return;
            if (document.getElementById(GHOST_ID)) return;
            var html = '';
            try { html = sessionStorage.getItem(KEY) || ''; } catch (e) { html = ''; }
            if (!html) return;
            var sig = '';
            try { sig = sessionStorage.getItem(SIG) || ''; } catch (e) { sig = ''; }
            if (sig !== signature()) return;

            // 配色跟外壳一起带过来：这段代码跑在 <body> 开头，样式表虽然已经阻塞解析加载完，
            // 但深色主题下如果只靠 CSS 变量，ghost 的空白区/侧栏在某些时机仍会先露出浅色底，
            // 看着就是切页时"闪一下白"。把上一页算好的实际色值直接写成 inline，彻底钉死。
            var pal = {};
            try { pal = JSON.parse(sessionStorage.getItem(PAL_KEY) || '{}') || {}; } catch (e) { pal = {}; }

            var g = document.createElement('div');
            g.id = GHOST_ID;
            g.setAttribute('aria-hidden', 'true');
            g.style.cssText = 'position:fixed;left:0;right:0;top:32px;bottom:0;z-index:5;pointer-events:none;overflow:hidden;' +
                'background:' + (pal.bg || 'var(--ds-bg, #f1f4f8)') + ';';
            g.innerHTML = html;

            // 顶部 32px 的窗口顶条不再克隆：它是每个页面 body 里的静态 HTML，本来首帧就在。
            // 以前把它整段克隆进 ghost 并去掉 id，`#sjTitleBar .sj-tb-logo{width:20px}` 就不再命中，
            // 那张 256×256 的 政教处.ico 会以原始尺寸画在左上角（深色界面上一块突兀的红卡片）。
            // 现在由 CSS 让 #sjTitleBar 在 sj-build 期间保持可见，直接露真的。

            function tint(sel, color) {
                if (!color) return;
                Array.prototype.forEach.call(g.querySelectorAll(sel), function (n) {
                    n.style.setProperty('background', color, 'important');
                });
            }
            tint('.admin-layout, #main-content, .content', pal.bg);
            tint('.app-sidebar, .sidebar', pal.sunken);
            tint('.page-topbar, .app-topbar, .topbar', pal.topbar);
            // 内容区留空，避免把上一页的表格也贴上来
            var mc = g.querySelector('#main-content');
            if (mc) mc.innerHTML = '';
            // 旧缓存里可能还带着首页横幅，贴之前先摘掉
            Array.prototype.forEach.call(g.querySelectorAll('.school-banner'), function (n) {
                if (n.parentNode) n.parentNode.removeChild(n);
            });
            document.body.appendChild(g);

            // 从这一刻起整页隐藏，只露 ghost，直到 layout.js 渲染完调 save()
            try {
                document.documentElement.classList.add('sj-build');
                setTimeout(function () {
                    try { document.documentElement.classList.remove('sj-build'); } catch (e) {}
                }, 1000);
            } catch (e) {}

            // 真外壳出现即撤
            var mo = new MutationObserver(function () {
                if (document.querySelector('#app .admin-layout')) {
                    try { mo.disconnect(); } catch (e) {}
                    removeGhost();
                }
            });
            try { mo.observe(document.body, { childList: true, subtree: true }); } catch (e) {}
            setTimeout(function () { try { mo.disconnect(); } catch (e) {} removeGhost(); }, 600);
        } catch (e) { removeGhost(); }
    }

    /** 只刷新首帧配色：主题切换后立刻调用，否则下一次翻页会拿上一套主题的底色贴 ghost（闪一下旧主题） */
    function savePal() {
        try {
            var cs = getComputedStyle(document.documentElement);
            sessionStorage.setItem(PAL_KEY, JSON.stringify({
                bg: cs.backgroundColor || '#f1f4f8',
                sunken: (cs.getPropertyValue('--ds-bg-sunken') || '').trim(),
                topbar: (cs.getPropertyValue('--ds-topbar-bg') || '').trim()
            }));
        } catch (e) {}
    }

    /** layout.js 渲染完外壳后调用：把这份外壳记住，供下一次翻页首帧使用 */
    function save(rootEl) {
        try {
            var el = rootEl || document.querySelector('#app .admin-layout');
            if (!el) return;
            // 把「当前主题的实际色值」也存下来。下一页首帧贴 ghost 时直接写成 inline，
            // 不再指望 CSS 变量此刻已经就位——深色主题下切页闪白就是这一步漏了。
            savePal();
            var clone = el.cloneNode(true);
            var mc = clone.querySelector('#main-content');
            if (mc) mc.innerHTML = '';
            // 首页的校名横幅不进缓存：它只在首页显示，带到别的页面首帧会先闪一下
            Array.prototype.forEach.call(clone.querySelectorAll('.school-banner'), function (n) {
                if (n.parentNode) n.parentNode.removeChild(n);
            });
            // 当前页的高亮不带进缓存，避免下一帧先亮错项
            Array.prototype.forEach.call(clone.querySelectorAll('.active, .is-active'), function (n) {
                n.classList.remove('active'); n.classList.remove('is-active');
            });
            // 表单状态要一起序列化：outerHTML 不带用户在控件里的当前值。
            // 不处理的话，ghost 里的 <select> 只按第一个 <option> 显示——顶栏「学年学期」
            // 会先闪一下「— 请选择学期 —」（宽度也变了，旁边的文字跟着抖），再跳回当前学期。
            var src = el.querySelectorAll('input,select,textarea');
            var dst = clone.querySelectorAll('input,select,textarea');
            for (var i = 0; i < dst.length && i < src.length; i++) {
                var s = src[i], d = dst[i];
                try {
                    if (!s || !d) continue;
                    if (d.tagName === 'SELECT') {
                        var v = s.value;
                        Array.prototype.forEach.call(d.options, function (o) {
                            if (o.value === v) o.setAttribute('selected', 'selected');
                            else o.removeAttribute('selected');
                        });
                        d.setAttribute('data-ghost-value', v);
                    } else if (d.tagName === 'TEXTAREA') {
                        d.textContent = s.value || '';
                    } else if (d.type === 'checkbox' || d.type === 'radio') {
                        if (s.checked) d.setAttribute('checked', 'checked');
                        else d.removeAttribute('checked');
                    } else if (d.type !== 'file') {
                        d.setAttribute('value', s.value == null ? '' : String(s.value));
                    }
                } catch (e) { /* 单个控件失败不影响整体 */ }
            }
            sessionStorage.setItem(KEY, clone.outerHTML);
            // 学期镜像先落，再算签名：签名里带学期，保证「切学期后的第一页」不会贴旧学期的外壳
            try {
                var sel = clone.querySelector('#globalTermSelect');
                if (sel && sel.value) sessionStorage.setItem('sj_term_mirror', sel.value);
            } catch (e) {}
            sessionStorage.setItem(SIG, signature());
        } catch (e) { /* 隐私模式或超限，忽略 */ }
        // 外壳这里已经渲染完：撤掉整页隐藏，同时撤 ghost，避免多留一帧。
        try { document.documentElement.classList.remove('sj-build'); } catch (e) {}
        removeGhost();
    }

    window.__sjGhostShell = paint;
    window.SJShellCache = { save: save, savePal: savePal, paint: paint, clear: function () {
        try { sessionStorage.removeItem(KEY); sessionStorage.removeItem(SIG); } catch (e) {}
    } };
})();
