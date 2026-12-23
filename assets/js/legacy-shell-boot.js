/* 页面切换反馈：点击站内链接立刻出现顶部细进度条。
   切页是多文档跳转，新页面要 200~300ms 才绘制，这段时间没有视觉反馈，
   看起来像"点了没反应"。这里只做提示，不拦截跳转。 */
(function () {
    var ID = 'sjNavHint';
    function ensure() {
        var el = document.getElementById(ID);
        if (el) return el;
        var st = document.createElement('style');
        st.textContent = '#' + ID + '{position:fixed;left:0;right:0;top:32px;height:2px;z-index:2147483000;pointer-events:none;opacity:0;transition:opacity .1s linear}'
            + '#' + ID + '.on{opacity:1}'
            + '#' + ID + ' i{display:block;height:100%;width:35%;background:var(--ds-accent,#b08d57);border-radius:2px;animation:sjNavRun .9s ease-in-out infinite}'
            + '@keyframes sjNavRun{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}';
        (document.head || document.documentElement).appendChild(st);
        el = document.createElement('div');
        el.id = ID;
        el.innerHTML = '<i></i>';
        (document.body || document.documentElement).appendChild(el);
        return el;
    }
    document.addEventListener('click', function (e) {
        var t = e.target;
        var a = (t && t.closest) ? t.closest('a[href]') : null;
        if (!a) return;
        if (a.target === '_blank' || a.hasAttribute('download')) return;
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
        var href = a.getAttribute('href') || '';
        if (!/\.html(\?|#|$)/i.test(href)) return;
        if (/^(https?:|mailto:|javascript:)/i.test(href)) return;
        try { ensure().classList.add('on'); } catch (err) { }
    }, true);
    window.addEventListener('pageshow', function () {
        var el = document.getElementById(ID);
        if (el) el.classList.remove('on');
    });
})();

(function () {
    'use strict';
    var d = document.documentElement;
    if (!d.classList.contains('sj-hiding')) return;
    var done = false, mo = null;
    function ready() {
        if (document.querySelector('.page-topbar')) return true;
        var app = document.getElementById('app');
        return !!(app && (app.querySelector('.login-wrap') || app.querySelector('.admin-layout')));
    }
    function show() {
        if (done) return;
        done = true;
        d.classList.remove('sj-hiding');
        if (mo) { try { mo.disconnect(); } catch (e) { } }
    }
    // 用 DOM 变更监听（不依赖 rAF：窗口被遮挡/后台时 rAF 会被暂停，导致一直不显示）
    mo = new MutationObserver(function () { if (ready()) setTimeout(show, 0); });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    if (document.readyState !== 'loading' && ready()) setTimeout(show, 0);
    setTimeout(show, 500);   // 兜底：脚本异常也放出来
})();
