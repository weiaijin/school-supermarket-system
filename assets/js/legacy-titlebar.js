(function () {
    'use strict';
    var B = window.NativeBridge || {};
    var bar = document.getElementById('sjTitleBar');
    if (!B.winControl) {
        // 非 Electron 环境（浏览器预览）不显示这条自绘栏
        if (bar) bar.parentNode.removeChild(bar);
        document.documentElement.classList.remove('sj-shell');
        return;
    }
    if (!bar) {
        var logo = location.pathname.indexOf('/pages/') > -1 ? '../校超市.ico' : '校超市.ico';
        var box = document.createElement('div');
        box.innerHTML = "<div id=\"sjTitleBar\"><img class=\"sj-tb-logo\" src=\"__LOGO__\" alt=\"\"><span class=\"sj-tb-brand\">校超市管理系统</span><button type=\"button\" class=\"sj-tb-btn\" data-act=\"settings\">设置</button><button type=\"button\" class=\"sj-tb-btn\" data-act=\"about\" style=\"min-width:90px\">关于应用</button><span class=\"sj-tb-spacer\"></span><button type=\"button\" class=\"sj-tb-btn sj-tb-win\" data-act=\"min\">—</button><button type=\"button\" class=\"sj-tb-btn sj-tb-win\" data-act=\"max\">□</button><button type=\"button\" class=\"sj-tb-btn sj-tb-win\" data-act=\"close\">✕</button></div>".replace('__LOGO__', logo);
        bar = box.firstElementChild;
        document.body.insertBefore(bar, document.body.firstChild);
        document.body.classList.add('sj-has-titlebar');
    }
    if (bar.getAttribute('data-bound')) return;
    bar.setAttribute('data-bound', '1');
    // 「设置」：页面内卡片菜单（和「关于应用」同一风格），不用系统原生右键菜单
    var menu = null;
    function closeMenu() {
        if (!menu) return;
        if (menu.parentNode) menu.parentNode.removeChild(menu);
        menu = null;
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('keydown', onDocKey, true);
    }
    function onDocDown(e) { if (menu && !menu.contains(e.target)) closeMenu(); }
    function onDocKey(e) { if (e.key === 'Escape') closeMenu(); }
    function openSettings(anchor) {
        if (menu) { closeMenu(); return; }
        menu = document.createElement('div');
        menu.className = 'sj-set-menu';
        menu.innerHTML =
            '<button type="button" class="sj-set-item" data-mi="center">数据与导出位置…</button>'
            + '<button type="button" class="sj-set-item" data-mi="restore">数据恢复…</button>'
            + '<i class="sj-set-sep"></i>'
            + '<button type="button" class="sj-set-item" data-mi="open">打开数据目录</button>';
        document.body.appendChild(menu);
        var r = anchor.getBoundingClientRect();
        var w = menu.offsetWidth || 198;
        var left = Math.min(r.left, Math.max(8, window.innerWidth - w - 8));
        menu.style.left = Math.round(left) + 'px';
        menu.style.top = Math.round(r.bottom + 4) + 'px';
        menu.addEventListener('click', function (e) {
            var it = e.target.closest('[data-mi]'); if (!it) return;
            var k = it.getAttribute('data-mi');
            closeMenu();
            if (k === 'center') B.openSys('settings');
            else if (k === 'restore') B.openSys('restore');
            else if (k === 'open') {
                if (B.getCenter) B.getCenter().then(function (d) { if (d && d.center) B.openFolder(d.center); });
                else if (B.openDataDir) B.openDataDir();
            }
        });
        setTimeout(function () {
            document.addEventListener('mousedown', onDocDown, true);
            document.addEventListener('keydown', onDocKey, true);
        }, 0);
    }
    bar.addEventListener('click', function (e) {
        var b = e.target.closest('[data-act]'); if (!b) return;
        var a = b.getAttribute('data-act');
        if (a === 'settings') openSettings(b);
        else if (a === 'about') { closeMenu(); B.openSys('about'); }
        else { closeMenu(); B.winControl(a); }
    });
    bar.addEventListener('dblclick', function (e) {
        if (!e.target.closest('[data-act]')) B.winControl('max');
    });
    // 「设置」菜单 →「系统设置…」：主进程发过页面名，这里做站内跳转
    if (B.onSysNav) {
        B.onSysNav(function (page) {
            if (!page) return;
            var inPages = location.pathname.indexOf('/pages/') > -1;
            location.href = (inPages ? '' : 'pages/') + page;
        });
    }
})();
