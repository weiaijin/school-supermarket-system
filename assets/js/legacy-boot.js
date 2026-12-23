(function () {
    'use strict';
    function boot() {
        try {
            // 已登录：登录后 LoginPage 会 reload 本页面，这里负责进入系统首页
            if (window.SJ && SJ.Auth) {
                try { SJ.Auth.ensureDefaultAdmin(); } catch (e) {}
                if (SJ.Auth.isLogin()) { location.replace('pages/dashboard.html'); return; }
            }
            if (window.LoginPage) window.LoginPage.render();
        } catch (e) { console.warn('[校超市] 登录页渲染失败', e); }
    }
    // 不等 SJ.onReady：登录页只依赖同步的 Store/Auth，避免 IndexedDB 初始化卡住时白屏
    if (window.jQuery) jQuery(boot);
    else document.addEventListener('DOMContentLoaded', boot);
    // 兜底：DOM 事件异常时再试一次
    setTimeout(function () {
        if (!document.querySelector('.login-wrap')) boot();
    }, 1200);
    // 存储层就绪后补做默认管理员与数据迁移（失败不影响登录页显示）
    try {
        SJ.onReady(function () {
            try { SJ.Auth.ensureDefaultAdmin(); } catch (e) {}
        });
    } catch (e) {}
})();
