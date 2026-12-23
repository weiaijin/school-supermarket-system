
/**
 * ===================================================================
 * layout.js  公共布局注入工具（侧边菜单栏 + 顶部导航栏）
 * ===================================================================
 * 用法：在受保护页面 body 内放一个 <div id="app"></div>，
 *      调用 Layout.render('dashboard', { title:'首页', breadcrumb:'首页' }) 即可注入
 *      完整的 Admin 框架（侧边栏 + 顶栏），页面只需填充主内容区。
 *
 * 依赖：common.js (SJ.Auth / SJ.ENV)，Bootstrap 5，jQuery
 */

(function (global) {
    'use strict';

    // 菜单项配置（按学校实际处室业务条线分组，渲染顺序以 MENU_GROUPS 为准）
    // 图标统一用 Bootstrap Icons（与主系统一致），不再用 emoji
    var MENUS = [
        { key: 'dashboard', name: '校超市工作台', icon: '<i class="bi bi-house-door"></i>', href: 'dashboard.html' },
        { key: 'supermarket', name: '超市台账', icon: '<i class="bi bi-cart3"></i>', href: 'supermarket-ledger.html' }
    ];

    // 扁平一级菜单：这些功能全部属于政教处，不再设分组标题
    // （以前「名册档案 / 教务运行 / 政教处」这类标题和菜单项长得一样、还能点，最容易点错）
    var MENU_GROUPS = [
        {
            title: '',
            items: ['dashboard', 'supermarket']
        }
    ];

    // 本子系统所属部门（导出文件名、侧栏底部等处使用）
    var DEPT_NAME = '校超市';

    // 详情页（非独立菜单项）→ 菜单高亮 key
    var ACTIVE_KEY_MAP = {
        teacherDetail: 'rosterTeacher',
        studentDetail: 'rosterStudent'
    };

    // 当前页面映射后的菜单 key（render 时记录），用于获取所属部门名
    var currentActiveKey = '';

    /**
     * 获取指定菜单 key 所属的部门名（左侧导航栏分组标题）
     * @param {string} [key] 菜单 key，不传则取当前页面
     * @returns {string} 部门名（如"教务处"）；首页/系统设置等无分组返回 ''
     */
    function getDeptName(key) {
        key = key || currentActiveKey;
        var known = MENUS.some(function (m) { return m.key === key; });
        return known ? DEPT_NAME : '';
    }

    /**
     * 获取当前页面所属的部门名（左侧导航栏分组标题）
     * @returns {string} 部门名，无分组返回 ''
     */
    function getCurrentDept() {
        return getDeptName(currentActiveKey);
    }

    /**
     * 渲染完整布局
     * @param {string} activeKey 当前激活菜单 key
     * @param {object} opts      { title, breadcrumb }
     * @returns {jQuery} 主内容区容器（#main-content），页面再往里塞内容
     */
    // 检测 URL 参数
    function _getQuery(name) {
        var m = location.search.match(new RegExp('[?&]' + name + '=([^&]*)'));
        return m ? decodeURIComponent(m[1]) : '';
    }

    // 页面渲染 key → 侧栏菜单 key（详情页等非独立菜单项映射到所属菜单）
    var NAV_KEY_MAP = { teacherDetail: 'rosterTeacher', studentDetail: 'rosterStudent' };
    function updateTopbarActive(activeKey) {
        var navKey = NAV_KEY_MAP[activeKey] || ACTIVE_KEY_MAP[activeKey] || activeKey;
        var $nav = $('#sidebarNav');
        if ($nav.length) {
            $nav.find('.app-nav-link').each(function () {
                var on = String($(this).attr('data-nav-key')) === String(navKey);
                $(this).toggleClass('is-active', on).toggleClass('active', on);
            });
            // 让激活项所在的组保持展开
            $nav.find('.app-nav-group').each(function () {
                if ($(this).find('.app-nav-link.is-active').length) {
                    $(this).addClass('is-open open');
                }
            });
        }
    }

    // 侧栏交互：桌面端可收起为图标轨；窄屏转为抽屉；分组可点标题展开收起
    function bindSidebar() {
        var $shell = $('#admin-layout');
        if (!$shell.length) return;

        function isNarrow() { return global.innerWidth <= 900; }

        // 恢复收起状态（桌面端）：外壳渲染时已带上 is-rail，这里只兜底同步
        var collapsed = $shell.hasClass('is-rail');
        if (!collapsed) {
            try { collapsed = sessionStorage.getItem('sj_sidebar_collapsed') === '1'; } catch (e) {}
            if (collapsed && !isNarrow()) $shell.addClass('is-rail');
        }

        function syncBtn() {
            var expanded = isNarrow()
                ? $('body').hasClass('sidebar-mobile-open')
                : !$shell.hasClass('is-rail');
            $('#btn-toggle-sidebar').attr('aria-expanded', expanded ? 'true' : 'false');
        }
        syncBtn();

        function setMobile(open) {
            $('body').toggleClass('sidebar-mobile-open', open);
            $('#sidebar-overlay').attr('aria-hidden', open ? 'false' : 'true');
            syncBtn();
        }

        $('#btn-toggle-sidebar').off('click.sidebar').on('click.sidebar', function () {
            if (isNarrow()) {
                setMobile(!$('body').hasClass('sidebar-mobile-open'));
                return;
            }
            collapsed = !$shell.hasClass('is-rail');
            $shell.toggleClass('is-rail', collapsed);
            try { sessionStorage.setItem('sj_sidebar_collapsed', collapsed ? '1' : '0'); } catch (e) {}
            syncBtn();
        });

        $('#sidebar-overlay').off('click.sidebar').on('click.sidebar', function () { setMobile(false); });

        // 分组标题点击展开/收起
        $('#sidebarNav').off('click.sidebar').on('click.sidebar', '.app-nav-group-title', function () {
            var $g = $(this).closest('.app-nav-group');
            var open = !$g.hasClass('is-open');
            $g.toggleClass('is-open', open).toggleClass('open', open);
            $(this).attr('aria-expanded', open ? 'true' : 'false');
        });
        $('#sidebarNav').off('keydown.sidebar').on('keydown.sidebar', '.app-nav-group-title', function (e) {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $(this).trigger('click'); }
        });

        // 窄屏点菜单后自动收起抽屉
        $('#sidebarNav').on('click.sidebar-link', 'a', function () {
            if (isNarrow()) setMobile(false);
        });

        // 菜单滚动位置记忆：整页切换会重建侧栏，不记就每次回到顶部
        var nav = document.getElementById('sidebarNav');
        if (nav) {
            try {
                var st = parseInt(sessionStorage.getItem('sj_sidebar_scroll') || '0', 10);
                if (st > 0) nav.scrollTop = st;
            } catch (e) {}
            nav.addEventListener('scroll', function () {
                try { sessionStorage.setItem('sj_sidebar_scroll', String(nav.scrollTop)); } catch (e) {}
            }, { passive: true });
        }
    }

    function render(activeKey, opts) {
        opts = opts || {};
        global.__SJ_MODULE_KEY__ = activeKey;
        try { if (global.NativeBridge && NativeBridge.ensureTermFolders) NativeBridge.ensureTermFolders(global.SJ.Utils.getCurrentTerm()); } catch (e) {}

        // 嵌入模式（iframe 中加载时 URL 带 embedded=1）：不渲染侧边栏/顶栏，直接返回主内容容器
        var embedded = _getQuery('embedded') === '1';
        if (embedded) {
            // 注入日期选择器 CSS
            if (!$('#sj-dp-css').length) {
                }
            var $app = $('#app');
            if ($app.length === 0) {
                $('body').append('<div id="app"></div>');
                $app = $('#app');
            }
            $app.html('' +
                '<div style="padding:12px 20px;min-height:100vh;background:#f5f6fa;">' +
                '  <div id="main-content"></div>' +
                '</div>');
            // 日期选择器初始化
            if (global.SJDatePicker) {
                global.SJDatePicker.init();
                if (!global._sjDpObserver) {
                    var obs = new MutationObserver(function (mutations) {
                        var needsRefresh = false;
                        mutations.forEach(function (m) {
                            m.addedNodes.forEach(function (node) {
                                if (node.nodeType === 1) {
                                    if (node.tagName === 'INPUT' && node.type === 'date' && !$(node).hasClass('sj-dp-done')) {
                                        needsRefresh = true;
                                    } else if (node.querySelectorAll && node.querySelectorAll('input[type=date]:not(.sj-dp-done)').length) {
                                        needsRefresh = true;
                                    }
                                }
                            });
                        });
                        if (needsRefresh) {
                            global.SJDatePicker.refresh();
                            setTimeout(function(){ global.SJDatePicker.refresh(); }, 50);
                        }
                    });
                    obs.observe(document.body, { childList: true, subtree: true });
                    global._sjDpObserver = obs;
                }
            }
            autoSizeSearchBoxes();
            return $('#main-content');
        }

        // 顶栏已存在时：保持顶栏不动，只更新当前页面高亮并复用内容区（避免顶栏闪烁重建）
        var $shell = $('#app > .admin-layout');
        if ($shell.length && $shell.find('.page-topbar').length && $('#main-content').length) {
            currentActiveKey = ACTIVE_KEY_MAP[activeKey] || activeKey;
            updateTopbarActive(activeKey);
            $('#app-loading').stop().fadeOut(200);
            return $('#main-content');
        }

        var user = global.SJ.Auth.currentUser() || { username: '管理员' };
        var firstChar = '政';

        // 记录当前页面菜单 key，供 getCurrentDept() 查询所属部门名（左侧导航栏已移除）
        currentActiveKey = ACTIVE_KEY_MAP[activeKey] || activeKey;

        // 学校 LOGO 路径（base64 直接用，文件路径补 ../）
        var _sl = global.SJ.SCHOOL.logo || 'tupian/xuexiaoLOGO.png';
        var logoSrc = (_sl.indexOf('data:') === 0) ? _sl : ('../' + _sl);

        // 学校三语校名横幅HTML（只在「本次打开程序后的第一次进首页」显示，7 秒后向上收起）
        // 页面之间来回切换不再重播，只有关掉程序重新打开（新会话）才会再出现一次
        var schoolBannerHtml = '';
        var BANNER_FLAG = 'sj_school_banner_shown';
        var bannerFirstTime = false;
        if (activeKey === 'dashboard') {
            try { bannerFirstTime = sessionStorage.getItem(BANNER_FLAG) !== '1'; } catch (e) { bannerFirstTime = false; }
            if (bannerFirstTime) {
                try { sessionStorage.setItem(BANNER_FLAG, '1'); } catch (e) {}
                schoolBannerHtml =
                  '<div class="school-banner">' +
                    '<img src="' + logoSrc + '" alt="LOGO" style="width:100px;height:100px;border-radius:50%;object-fit:contain;">' +
                    '<div style="text-align:left;">' +
                      '<div style="font-size:13px;color:#615c5c;line-height:1.4;text-align:center;">' + global.SJ.SCHOOL.nameMM + '</div>' +
                      '<div style="font-size:12px;color:#6e6e6e;line-height:1.4;">' + global.SJ.SCHOOL.nameWA + '</div>' +
                      '<h2 style="font-size:26px;color:#d32f2f;font-weight:bold;margin:2px 0;text-align:center;">' + global.SJ.SCHOOL.nameCN + '</h2>' +
                    '</div>' +
                  '</div>';
            }
        }

        // ===== 左侧导航菜单（与主系统同构：分组 + Bootstrap 图标 + 收起成图标轨）=====
        var _esc = function (s) {
            return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
                return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
            });
        };
        var activeMenuKey = ACTIVE_KEY_MAP[activeKey] || activeKey;
        var deptName = getDeptName(activeMenuKey);
        var menuMap = {};
        MENUS.forEach(function (m) { menuMap[m.key] = m; });
        var activeGroupIdx = -1;
        MENU_GROUPS.forEach(function (g, gi) {
            if (g.items.indexOf(activeMenuKey) >= 0) activeGroupIdx = gi;
        });
        var menuHtml = MENU_GROUPS.map(function (g, gi) {
            var itemsHtml = '';
            g.items.forEach(function (key) {
                var m = menuMap[key];
                if (!m) return;
                var linkCls = 'app-nav-link' + (m.key === activeMenuKey ? ' is-active active' : '');
                itemsHtml += '<li class="app-nav-item">' +
                    '<a href="' + m.href + '" data-nav-key="' + m.key + '" class="' + linkCls + '" title="' + _esc(m.name) + '">' +
                    '<span class="app-nav-icon icon">' + m.icon + '</span>' +
                    '<span class="app-nav-label nav-text">' + _esc(m.name) + '</span></a></li>';
            });
            if (!g.title) return itemsHtml;
            // 子系统菜单只有 10 项，一屏放得下：默认全部展开，点组标题可收起
            var open = true;
            var groupCls = 'app-nav-group nav-group' + (open ? ' is-open open' : '');
            return '<li class="' + groupCls + '">' +
                '<div class="app-nav-group-title nav-group-title" role="button" tabindex="0" aria-expanded="' + (open ? 'true' : 'false') + '">' +
                (g.icon ? '<i class="app-nav-icon nav-group-icon ' + g.icon + '"></i>' : '') +
                '<span class="app-nav-group-label nav-group-label">' + _esc(g.title) + '</span></div>' +
                '<ul class="app-nav-group-items nav-group-items">' + itemsHtml + '</ul></li>';
        }).join('');

        // 面包屑：首页 / 分组 / 当前页
        var crumbLabel = _esc(opts.breadcrumb || opts.title || '');
        var crumbParts = String(crumbLabel).split('/').map(function (s) { return $.trim(s); }).filter(function (s) { return s; });
        if (crumbParts.length > 1) crumbParts = crumbParts.slice(1);
        var crumbTrail = '<a href="dashboard.html" class="ds-crumb-link">首页</a>';
        if (crumbParts.length) {
            crumbTrail += '<span class="ds-crumb-sep">/</span>';
            for (var ci = 0; ci < crumbParts.length; ci++) {
                if (ci < crumbParts.length - 1) {
                    crumbTrail += '<span class="ds-crumb-item">' + _esc(crumbParts[ci]) + '</span><span class="ds-crumb-sep">/</span>';
                } else {
                    crumbTrail += '<span class="ds-crumb-item is-current">' + _esc(crumbParts[ci]) + '</span>';
                }
            }
        }

        // 侧栏收起态：在外壳 HTML 里一次性生成，避免整页切换后先展开再收缩的闪动
        var startRail = false;
        try { startRail = sessionStorage.getItem('sj_sidebar_collapsed') === '1'; } catch (e) {}
        if (startRail && global.innerWidth <= 900) startRail = false;

        var html =
            '<div class="admin-layout' + (startRail ? ' is-rail' : '') + '" id="admin-layout">' +
            // 左侧导航栏（与主系统一致：品牌区 + 分组菜单 + 底部信息）
            '  <aside class="app-sidebar" id="sidebar">' +
            '    <ul class="app-sidebar-nav" id="sidebarNav">' + menuHtml + '</ul>' +
            '    <div class="app-sidebar-footer"><span>v1.0 · PC 端</span><span>' + _esc(deptName || '工作台') + '</span></div>' +
            '  </aside>' +
            '  <div class="app-sidebar-overlay" id="sidebar-overlay" aria-hidden="true"></div>' +
            '  <div class="main-area">' +
            '    <header class="page-topbar">' +
            '      <div class="topbar-left">' +
            '        <button class="app-icon-btn" id="btn-toggle-sidebar" type="button" title="收起/展开菜单" aria-label="收起/展开菜单" aria-controls="sidebar" aria-expanded="false"><i class="bi bi-list"></i></button>' +
            '        <div class="topbar-title"><span class="app-crumb">' + crumbTrail + '</span></div>' +
            '      </div>' +
            '      <div class="standalone-module-switch">' +
            '        <button type="button" class="standalone-module-btn" id="btn-office-notice-settings">设置提示</button>' +
            '        <button class="app-icon-btn" type="button" id="btn-theme-switch" title="界面主题" aria-label="界面主题" aria-haspopup="true"><i class="bi bi-palette"></i></button>' +
            '      </div>' +
            '      <div class="topbar-term" id="topbarTerm" style="display:flex;align-items:center;gap:6px;">' +
            '        <span style="font-size:13px;color:#666;white-space:nowrap;">学年学期</span>' +
            '        <select id="globalTermSelect" style="font-size:13px;height:30px;border:1px solid #ddd;border-radius:4px;padding:0 6px;"></select>' +
            '      </div>' +
            '      <div class="topbar-stats" id="topbarStats"></div>' +
            '      <div class="user-info" id="topbarUserInfo" style="margin-left:16px;">' +
            '        <button type="button" class="standalone-module-btn" id="btn-account">' +
            '          <span class="user-avatar" id="topbarUserAvatar" style="display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:#1677ff;color:#fff;font-size:12px;margin-right:6px;vertical-align:middle;">' + firstChar + '</span>' +
            '          <span style="vertical-align:middle;">账号</span>' +
            '          <i class="bi bi-chevron-down" style="margin-left:4px;font-size:11px;"></i>' +
            '        </button>' +
            '      </div>' +
            '    </header>' +
            schoolBannerHtml +
            '    <div class="office-notice info" id="officeNoticeBanner" aria-live="polite">' +
            '      <span class="office-notice-label" id="officeNoticeLabel">📢 普通提示</span>' +
            '      <div class="office-notice-viewport" id="officeNoticeViewport">' +
            '        <div class="office-notice-track" id="officeNoticeTrack">' +
            '          <span class="office-notice-copy"></span>' +
            '          <span class="office-notice-copy" aria-hidden="true"></span>' +
            '        </div>' +
            '      </div>' +
            '      <span class="office-notice-countdown" id="officeNoticeCountdown"></span>' +
'      <div class="office-notice-drop" id="officeNoticeDrop"></div>' +
            '    </div>' +
            // 同时挂 app-content：与主系统外壳一致，ds.css 里 .app-content.is-fill 那套
            //「整页不滚 + 表格卡片内部滚动 + 表头吸顶」的规则才能命中（否则页面整体滚动，表头跟着走）
            '    <main class="content app-content" id="main-content"></main>' +
            '  </div>' +
            '</div>';

        // 注入到 #app
        var $app = $('#app');
        if ($app.length === 0) {
            $('body').append('<div id="app"></div>');
            $app = $('#app');
        }
        $app.html(html);
        // 校名横幅：展示 7 秒后自动收起（按实际高度平滑塌陷，窄屏换行也不会被截断）
        //       收起同时广播出去，首页据此把图片区加高（page/dashboard.js 监听）
        (function () {
            var el = $app.find('.school-banner')[0];
            if (!el) return;
            global.setTimeout(function () {
                if (!document.body.contains(el)) return;
                var freed = el.offsetHeight;
                el.style.maxHeight = freed + 'px';
                void el.offsetHeight;   // 强制一次布局，让起始高度生效，过渡才会跑
                // 先固定起始高度，再在下一帧收为 0，才能触发过渡
                global.requestAnimationFrame(function () {
                    el.classList.add('is-auto-hidden');
                    el.style.maxHeight = '0px';
                });
                try {
                    document.dispatchEvent(new CustomEvent('sj:school-banner-hide', { detail: { height: freed } }));
                } catch (e) { /* 老内核不支持 CustomEvent 构造，忽略 */ }
                global.setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 460);
            }, 7000);
        })();
        // 把刚渲染好的外壳存一份：下一次翻页首帧先贴这份，避免"导航栏空一下"的闪烁
        if (global.SJShellCache) { try { global.SJShellCache.save(); } catch (e) {} }
        if (global.ThemeSwitcher && global.ThemeSwitcher.mount) {
            try { global.ThemeSwitcher.mount($('#btn-theme-switch')); } catch (e) {}
        }
        $('#app-loading').stop().fadeOut(200);
        // 顶栏随每次渲染重建，这里重新绑定「设置提示」按钮，避免切换模块后点击无响应
        if (window.OfficeNotice) window.OfficeNotice.init();
        // 侧栏：折叠/展开、分组展开收起、滚动位置记忆
        bindSidebar();

        // 账户管理模态框
        function openAccountModal() {
            $('#acctMask').remove();
            var user = global.SJ.Auth.currentUser() || { username: '' };
            var username = user.username || '';
            var isAdmin = username === 'rlkjdzxx';
            if (!$('#accountModalCss').length) {
                $('head').append('<style id="accountModalCss">' +
                    '.acct-mask{position:fixed;inset:0;background:rgba(15,23,42,.55);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px);z-index:99990;display:flex;align-items:center;justify-content:center;padding:16px;}' +
                    '.acct-box{width:440px;max-width:100%;max-height:calc(100vh - 48px);background:var(--ds-bg-elev-1);border:1px solid var(--ds-line);border-radius:16px;box-shadow:var(--ds-sh-3);overflow:hidden;display:flex;flex-direction:column;animation:acctIn .18s ease-out;}' +
                    // 数据包面板内容更宽（数据集 + 计数 + 按钮），单独放宽，避免挤成窄条
                    '.acct-box.is-wide{width:620px;}' +
                    '@keyframes acctIn{from{opacity:0;transform:translateY(10px) scale(.98);}to{opacity:1;transform:none;}}' +
                    '.acct-header{background:linear-gradient(135deg,var(--ds-accent),var(--ds-accent));color:var(--ds-accent-ink);padding:20px 22px;display:flex;align-items:center;gap:14px;flex-shrink:0;}' +
                    '.acct-avatar{width:46px;height:46px;border-radius:50%;background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.35);display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:600;flex-shrink:0;}' +
                    '.acct-user{flex:1;min-width:0;display:flex;align-items:center;gap:10px;}' +
                    '.acct-user h3{margin:0;font-size:17px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}' +
                    '.acct-user p{margin:0;font-size:12px;opacity:.9;display:flex;align-items:center;gap:6px;white-space:nowrap;flex-shrink:0;}' +
                    '.acct-role{background:rgba(255,255,255,.18);border:1px solid rgba(255,255,255,.3);border-radius:20px;padding:1px 8px;font-size:11px;}' +
                    '.acct-close{background:none;border:none;color:var(--ds-accent-ink);font-size:22px;line-height:1;cursor:pointer;opacity:.75;padding:4px 8px;border-radius:6px;}' +
                    '.acct-close:hover{opacity:1;background:rgba(255,255,255,.12);}' +
                    '.acct-body{padding:6px 16px 18px;overflow-y:auto;flex:1 1 auto;min-height:0;}' +
                    '.acct-group-title{font-size:12px;color:var(--ds-text-3);font-weight:600;margin:14px 8px 8px;letter-spacing:.5px;}' +
                    '.acct-group{background:var(--ds-bg-elev-1);border:1px solid var(--ds-line);border-radius:12px;overflow:hidden;}' +
                    '.acct-item{width:100%;display:flex;align-items:center;gap:12px;padding:13px 14px;background:var(--ds-bg-elev-1);border:none;border-bottom:1px solid var(--ds-divider);text-align:left;cursor:pointer;font-family:inherit;transition:background .15s;}' +
                    '.acct-item:last-child{border-bottom:none;}' +
                    '.acct-item:hover{background:var(--ds-bg-hover);}' +
                    '.acct-item:disabled{cursor:not-allowed;opacity:.55;background:var(--ds-bg-elev-2);}' +
                    '.acct-item-ico{width:32px;height:32px;border-radius:9px;background:color-mix(in srgb,var(--ds-accent) 14%,var(--ds-bg-elev-1));color:var(--ds-accent-text);display:flex;align-items:center;justify-content:center;font-size:15px;flex-shrink:0;}' +
                    '.acct-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}' +
                    '.acct-item-name{font-size:14px;color:var(--ds-text);font-weight:500;}' +
                    '.acct-item-desc{font-size:12px;color:var(--ds-text-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
                    '.acct-item-arrow{color:var(--ds-text-3);font-size:13px;}' +
                    '.acct-item-danger .acct-item-name{color:var(--ds-danger);}' +
                    '.acct-item-danger .acct-item-ico{background:color-mix(in srgb,var(--ds-danger) 14%,var(--ds-bg-elev-1));color:var(--ds-danger);}' +
                    '.acct-item-danger:hover{background:color-mix(in srgb,var(--ds-danger) 10%,var(--ds-bg-elev-1));}' +
                    '.acct-view[hidden]{display:none;}' +
                    '.acct-subheader{display:flex;align-items:center;gap:8px;padding:14px 2px 4px;}' +
                    '.acct-back{background:none;border:none;font-size:18px;color:var(--ds-text-2);cursor:pointer;padding:4px 8px;border-radius:6px;line-height:1;}' +
                    '.acct-back:hover{background:var(--ds-bg-elev-2);}' +
                    '.acct-subheader h4{margin:0;font-size:15px;font-weight:600;color:var(--ds-text);}' +
                    '.acct-field{display:flex;align-items:center;gap:10px;margin-top:12px;}' +
                    '.acct-field label{flex:0 0 76px;font-size:14px;color:var(--ds-text-2);margin:0;white-space:nowrap;text-align:right;}' +
                    '.acct-input-wrap{position:relative;}' +
                    '.acct-field .acct-input-wrap{flex:1;min-width:0;}' +
                    '.acct-field>.acct-input{flex:1;min-width:0;width:auto;}' +
                    '.acct-input{width:100%;height:40px;padding:0 12px;border:1px solid var(--ds-input-border);border-radius:8px;font-size:14px;box-sizing:border-box;font-family:inherit;background:var(--ds-input-bg);color:var(--ds-text);transition:border-color .2s,box-shadow .2s;}' +
                    '.acct-input:focus{border-color:var(--ds-accent);outline:none;box-shadow:var(--ds-ring);}' +
                    '.acct-input-wrap .acct-input{padding-right:42px;}' +
                    '.acct-eye{position:absolute;right:5px;top:50%;transform:translateY(-50%);border:none;background:none;color:var(--ds-text-3);cursor:pointer;padding:7px;font-size:15px;line-height:1;border-radius:6px;}' +
                    '.acct-eye:hover{color:var(--ds-accent-text);}' +
                    '.acct-hint{font-size:12px;color:var(--ds-text-3);margin-top:8px;line-height:1.5;}' +
                    '.acct-msg{font-size:12px;margin-top:8px;display:none;}' +
                    '.acct-msg.show{display:block;}' +
                    '.acct-msg.error{color:var(--ds-danger);}' +
                    '.acct-msg.success{color:var(--ds-ok);}' +
                    '.acct-actions{display:flex;gap:10px;margin-top:18px;}' +
                    '.acct-btn{flex:1;height:40px;border:none;border-radius:8px;font-size:14px;cursor:pointer;font-weight:500;font-family:inherit;transition:background .15s;}' +
                    '.acct-btn-primary{background:var(--ds-accent);color:var(--ds-accent-ink);}' +
                    '.acct-btn-primary:hover{background:color-mix(in srgb,var(--ds-accent) 88%,#fff);}' +
                    '.acct-btn-primary:disabled{background:color-mix(in srgb,var(--ds-accent) 20%,var(--ds-bg-elev-1));cursor:not-allowed;}' +
                    '.acct-btn-ghost{background:var(--ds-bg-elev-2);color:var(--ds-text-2);}' +
                    '.acct-btn-ghost:hover{background:var(--ds-bg-elev-3);}' +
                    '.acct-btn-danger{background:var(--ds-danger);color:var(--ds-danger-ink);}' +
                    '.acct-btn-danger:hover{background:color-mix(in srgb,var(--ds-danger) 86%,#fff);}' +
                    '.acct-btn-danger:disabled{background:color-mix(in srgb,var(--ds-danger) 22%,var(--ds-bg-elev-1));cursor:not-allowed;}' +
                    '.acct-alert{background:color-mix(in srgb,var(--ds-danger) 12%,var(--ds-bg-elev-1));border:1px solid color-mix(in srgb,var(--ds-danger) 35%,transparent);border-radius:10px;padding:12px 14px;font-size:12px;color:var(--ds-danger);line-height:1.6;margin-top:14px;}' +
                    '.acct-alert strong{display:block;font-size:13px;margin-bottom:2px;}' +
                    '.acct-userlist{padding:2px 0 6px;}' +
                    '.acct-urow{display:flex;align-items:center;gap:10px;background:var(--ds-bg-elev-1);border:1px solid var(--ds-line);border-radius:10px;padding:10px 12px;margin-top:8px;}' +
                    '.acct-uinfo{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;}' +
                    '.acct-uname{font-size:14px;font-weight:500;color:var(--ds-text);word-break:break-all;}' +
                    '.acct-udesc{font-size:12px;color:var(--ds-text-3);}' +
                    '.acct-uempty{color:var(--ds-text-3);font-size:13px;text-align:center;padding:20px 0;}' +
                    '.acct-ureset{height:30px;padding:0 12px;border:1px solid var(--ds-line);background:var(--ds-bg-elev-1);border-radius:6px;font-size:12px;color:var(--ds-accent-text);cursor:pointer;flex-shrink:0;font-family:inherit;}' +
                    '.acct-ureset:hover{border-color:var(--ds-accent);background:var(--ds-accent-wash);}' +
                    '.acct-toast{position:fixed;left:50%;top:50%;transform:translate(-50%,-8px);display:flex;align-items:center;gap:8px;max-width:min(90vw,420px);padding:10px 16px;border-radius:8px;background:var(--ds-bg-elev-1);box-shadow:var(--ds-sh-2);font-size:14px;line-height:1.5;color:var(--ds-text);opacity:0;visibility:hidden;transition:opacity .2s,transform .2s,visibility .2s;z-index:99999;pointer-events:none;}' +
                    '.acct-toast.show{opacity:1;visibility:visible;transform:translate(-50%,0);}' +
                    '.acct-toast i{font-size:16px;flex-shrink:0;}' +
                    '.acct-toast.success i{color:var(--ds-ok);}' +
                    '.acct-toast.error i{color:var(--ds-danger);}' +
                '</style>');
            }
            var escAcct = function (s) {
                return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
                    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
                });
            };
            var html = [
                '<div class="acct-mask" id="acctMask">',
                '<div class="acct-box" role="dialog" aria-modal="true" aria-label="账户管理">',
                '<div class="acct-header">',
                '<div class="acct-avatar">超</div>',
                '<div class="acct-user"><h3>' + escAcct(username) + '</h3><p>账户管理<span class="acct-role">' + (isAdmin ? '超级管理员' : '普通账号') + '</span></p></div>',
                '<button type="button" class="acct-close" data-act="close" aria-label="关闭">&times;</button>',
                '</div>',
                '<div class="acct-body">',
                '<div class="acct-view" data-view="list">',
                '<div class="acct-group-title">账号与安全</div>',
                '<div class="acct-group">',
                '<button type="button" class="acct-item" data-act="rename"' + (isAdmin ? ' disabled' : '') + '>',
                '<span class="acct-item-ico"><i class="bi bi-person-badge"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">修改账号</span><span class="acct-item-desc">' + (isAdmin ? '超级管理员账号不可修改' : '当前账号：' + escAcct(username)) + '</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '<button type="button" class="acct-item" data-act="password">',
                '<span class="acct-item-ico"><i class="bi bi-shield-lock"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">修改密码</span><span class="acct-item-desc">定期更换密码，保障账号安全</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '</div>',
                (isAdmin ? '<div class="acct-group-title">用户账号（仅超级管理员）</div><div class="acct-group"><button type="button" class="acct-item" data-act="accounts"><span class="acct-item-ico"><i class="bi bi-people"></i></span><span class="acct-item-main"><span class="acct-item-name">用户账号列表</span><span class="acct-item-desc">查看本机账号，可重置其密码</span></span><i class="bi bi-chevron-right acct-item-arrow"></i></button></div>' : ''),
                '<div class="acct-group-title">数据包</div>',
                '<div class="acct-group">',
                '<button type="button" class="acct-item" data-act="exportPkg">',
                '<span class="acct-item-ico"><i class="bi bi-box-arrow-up"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">导出数据包</span><span class="acct-item-desc">打包本系统全部数据，供主系统导入校超市</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '<button type="button" class="acct-item" data-act="importPkg">',
                '<span class="acct-item-ico"><i class="bi bi-box-arrow-in-down"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">导入数据包</span><span class="acct-item-desc">从数据包恢复或换机迁移，合并或覆盖超市台账</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '</div>',
                '<div class="acct-group-title">危险操作</div>',
                '<div class="acct-group">',
                '<button type="button" class="acct-item acct-item-danger" data-act="resetSysView">',
                '<span class="acct-item-ico"><i class="bi bi-arrow-counterclockwise"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">重置系统</span><span class="acct-item-desc">清空本系统全部业务数据，恢复到初始化状态（需验证最高权限管理员密码）</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '</div>',
                '<div class="acct-group-title">退出与注销</div>',
                '<div class="acct-group">',
                '<button type="button" class="acct-item" data-act="logout">',
                '<span class="acct-item-ico"><i class="bi bi-box-arrow-right"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">退出登录</span><span class="acct-item-desc">退出后可重新登录，本机数据不受影响</span></span>',
                '</button>',
                '<button type="button" class="acct-item acct-item-danger" data-act="deleteView"' + (isAdmin ? ' disabled' : '') + '>',
                '<span class="acct-item-ico"><i class="bi bi-trash3"></i></span>',
                '<span class="acct-item-main"><span class="acct-item-name">注销账号</span><span class="acct-item-desc">' + (isAdmin ? '超级管理员账号不允许注销' : '永久删除本机保存的账号信息，不可恢复') + '</span></span>',
                '<i class="bi bi-chevron-right acct-item-arrow"></i>',
                '</button>',
                '</div>',
                '</div>',
                '<div class="acct-view" data-view="rename" hidden>',
                '<div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>修改账号</h4></div>',
                '<div class="acct-field"><label for="acctNewName">新账号</label><input type="text" class="acct-input" id="acctNewName" value="' + escAcct(username) + '" placeholder="请输入新账号"></div>',
                '<div class="acct-hint">修改成功后需使用新账号重新登录。</div>',
                '<div class="acct-msg" id="acctNameMsg"></div>',
                '<div class="acct-actions"><button type="button" class="acct-btn acct-btn-ghost" data-act="back">取消</button><button type="button" class="acct-btn acct-btn-primary" data-act="saveName">保存账号</button></div>',
                '</div>',
                '<div class="acct-view" data-view="password" hidden>',
                '<div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>修改密码</h4></div>',
                '<div class="acct-field"><label for="acctOldPwd">当前密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctOldPwd" placeholder="请输入当前密码"><button type="button" class="acct-eye" data-eye="acctOldPwd" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div>',
                '<div class="acct-field"><label for="acctNewPwd">新密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctNewPwd" placeholder="至少 6 位"><button type="button" class="acct-eye" data-eye="acctNewPwd" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div>',
                '<div class="acct-field"><label for="acctNewPwd2">确认新密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctNewPwd2" placeholder="请再次输入新密码"><button type="button" class="acct-eye" data-eye="acctNewPwd2" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div>',
                '<div class="acct-hint">密码至少 6 位，建议包含字母和数字。</div>',
                '<div class="acct-msg" id="acctPwdMsg"></div>',
                '<div class="acct-actions"><button type="button" class="acct-btn acct-btn-ghost" data-act="back">取消</button><button type="button" class="acct-btn acct-btn-primary" data-act="savePwd">保存修改</button></div>',
                '</div>',
                '<div class="acct-view" data-view="delete" hidden>',
                '<div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>注销账号</h4></div>',
                '<div class="acct-alert"><strong>将清空本机全部数据</strong>账号、宿舍、值周、台账等一律删除，不可恢复。</div>',
                '<div class="acct-field"><label for="acctDelPwd">当前密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctDelPwd" placeholder="请输入当前密码"><button type="button" class="acct-eye" data-eye="acctDelPwd" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div>',
                '<div class="acct-field"><label for="acctDelConfirm">确认</label><input type="text" class="acct-input" id="acctDelConfirm" autocomplete="off"></div>',
                '<div class="acct-msg" id="acctDelMsg"></div>',
                '<div class="acct-actions"><button type="button" class="acct-btn acct-btn-ghost" data-act="back">取消</button><button type="button" class="acct-btn acct-btn-danger" data-act="doDelete" disabled>确认注销</button></div>',
                '</div>',
                (isAdmin ? '<div class="acct-view" data-view="accounts" hidden><div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>用户账号列表</h4></div><div class="acct-userlist" id="acctUserList"></div></div>' : ''),
                (isAdmin ? '<div class="acct-view" data-view="reset" hidden><div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>重置密码</h4></div><div class="acct-field"><label for="acctResetName">账号</label><input type="text" class="acct-input" id="acctResetName" disabled></div><div class="acct-field"><label for="acctResetPwd">新密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctResetPwd" placeholder="至少 6 位"><button type="button" class="acct-eye" data-eye="acctResetPwd" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div><div class="acct-field"><label for="acctResetPwd2">确认新密码</label><div class="acct-input-wrap"><input type="password" class="acct-input" id="acctResetPwd2" placeholder="请再次输入新密码"><button type="button" class="acct-eye" data-eye="acctResetPwd2" aria-label="显示或隐藏密码"><i class="bi bi-eye"></i></button></div></div><div class="acct-msg" id="acctResetMsg"></div><div class="acct-actions"><button type="button" class="acct-btn acct-btn-ghost" data-act="accounts">返回</button><button type="button" class="acct-btn acct-btn-primary" data-act="doReset">保存新密码</button></div></div>' : ''),
                '<div class="acct-view" data-view="resetSys" hidden>',
                '<div class="acct-subheader"><button type="button" class="acct-back" data-act="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>重置系统</h4></div>',
                '<div class="acct-alert"><strong>此操作不可撤销</strong>',
                '<div>会清空本机当前学期的全部业务数据：学生与教职工名册、收费与伙食记录、考勤与德育记录、各类字典配置，恢复到首次使用的初始化状态。</div>',
                '<div style="margin-top:6px;">保留：登录账号与密码、学校信息（校名 / LOGO）、学期设置。</div>',
                '<div style="margin-top:6px;">执行前需验证<strong>最高权限管理员密码</strong>（无论当前以哪个账号登录，均校验最高权限管理员密码）。</div>',
                '<div style="margin-top:6px;">重置前系统会自动在数据中心「历史快照」留一份「重置前_时间.json」，万一需要可从设置里的数据恢复找回。</div>',
                '</div>',
                '<div class="acct-field"><label for="acctResetSysPwd">最高权限管理员密码</label><input type="password" class="acct-input" id="acctResetSysPwd" placeholder="请输入最高权限管理员密码（不是当前账号密码）"></div>',
                '<div class="acct-field"><label for="acctResetSysConfirm">确认文字</label><input type="text" class="acct-input" id="acctResetSysConfirm" placeholder="输入「重置」" autocomplete="off"></div>',
                '<div class="acct-msg" id="acctResetSysMsg"></div>',
                '<div class="acct-actions"><button type="button" class="acct-btn acct-btn-ghost" data-act="back">取消</button><button type="button" class="acct-btn acct-btn-danger" data-act="doResetSys" disabled>确认重置</button></div>',
                '</div>',
                '<div class="acct-view" data-view="pkgExport" hidden><div id="dpExportHost"></div></div>',
                '<div class="acct-view" data-view="pkgImport" hidden><div id="dpImportHost"></div></div>',
                '</div></div>',
                '<div class="acct-toast" id="acctToast"><i class="bi bi-info-circle-fill"></i><span class="acct-toast-text"></span></div>',
                '</div>'
            ].join('');
            $('body').append(html);
            var $mask = $('#acctMask');
            var resetTarget = '';
            var acctToastTimer = null;
            // 提示浮在账户面板下方居中，样式与登录/注册页一致
            function acctMsg($el, text, type) {
                if ($el && $el.length) $el.removeClass('show error success').text('');
                var $t = $('#acctToast');
                $t.removeClass('success error').addClass(type);
                $t.find('i').attr('class', 'bi ' + (type === 'success' ? 'bi-check-circle-fill' : 'bi-x-circle-fill'));
                $t.find('.acct-toast-text').text(text);
                var box = document.querySelector('.acct-box');
                if (box) {
                    var rect = box.getBoundingClientRect();
                    var h = $t.outerHeight() || 40;
                    var top = rect.bottom + 14;
                    if (top + h > window.innerHeight - 10) top = Math.max(10, window.innerHeight - h - 10);
                    $t.css({ left: (rect.left + rect.width / 2) + 'px', top: top + 'px' });
                }
                $t.addClass('show');
                clearTimeout(acctToastTimer);
                acctToastTimer = setTimeout(function () { $t.removeClass('show success error'); }, 2400);
            }
            function renderUserList() {
                var list = global.SJ.Auth.getAccounts();
                var rows = '';
                if (!list.length) {
                    rows = '<div class="acct-uempty">暂无可管理的账号</div>';
                } else {
                    list.forEach(function (a) {
                        var created = a.createdAt ? String(a.createdAt).slice(0, 10) : '';
                        rows += '<div class="acct-urow">' +
                            '<div class="acct-uinfo"><span class="acct-uname">' + escAcct(a.username) + '</span>' +
                            '<span class="acct-udesc">' + (a.role === 'admin' ? '管理员' : '普通账号') + (created ? ' · 创建于 ' + created : '') + '</span></div>' +
                            '<button type="button" class="acct-ureset" data-act="resetFor" data-user="' + escAcct(a.username) + '">重置密码</button>' +
                            '</div>';
                    });
                }
                $('#acctUserList').html(rows);
            }
            function showView(name) {
                $mask.find('.acct-view').each(function () {
                    $(this).prop('hidden', $(this).data('view') !== name);
                });
                // 数据包视图用更宽的对话框；其余视图恢复常规宽度
                $mask.find('.acct-box').toggleClass('is-wide', name === 'pkgExport' || name === 'pkgImport');
                if (name === 'password') {
                    $('#acctOldPwd, #acctNewPwd, #acctNewPwd2').val('');
                    $('#acctPwdMsg').removeClass('show error success').text('');
                    $('#acctOldPwd').focus();
                } else if (name === 'rename') {
                    $('#acctNameMsg').removeClass('show error success').text('');
                    $('#acctNewName').val(username).focus();
                } else if (name === 'delete') {
                    $('#acctDelPwd, #acctDelConfirm').val('');
                    $('#acctDelMsg').removeClass('show error success').text('');
                    $mask.find('[data-act="doDelete"]').prop('disabled', true);
                } else if (name === 'accounts') {
                    renderUserList();
                } else if (name === 'reset') {
                    $('#acctResetName').val(resetTarget);
                    $('#acctResetPwd, #acctResetPwd2').val('');
                    $('#acctResetMsg').removeClass('show error success').text('');
                    $('#acctResetPwd').focus();
                } else if (name === 'resetSys') {
                    $('#acctResetSysPwd, #acctResetSysConfirm').val('');
                    $('#acctResetSysMsg').removeClass('show error success').text('');
                    $mask.find('[data-act="doResetSys"]').prop('disabled', true).text('确认重置');
                    $('#acctResetSysPwd').focus();
                } else if (name === 'pkgExport' || name === 'pkgImport') {
                    var _dpHost = name === 'pkgExport' ? '#dpExportHost' : '#dpImportHost';
                    var _dp = global.SJ && global.SJ.DataPackage;
                    if (_dp) {
                        _dp.mount(name === 'pkgExport' ? 'export' : 'import', $mask.find(_dpHost)[0], function () { showView('list'); });
                    } else {
                        $mask.find(_dpHost).html('<div class="acct-hint">数据包模块未加载，请重启系统后再试。</div>');
                    }
                }
            }
            // 回车键：跳到当前面板的下一个输入框；已是最后一个输入框时才执行对应操作
            $mask.on('keydown', '.acct-input', function (e) {
                if (e.key !== 'Enter' && e.keyCode !== 13) return;
                if (this.disabled) return;
                var $view = $(this).closest('.acct-view');
                var $fields = $view.find('.acct-input').filter(function () {
                    return !this.disabled && $(this).is(':visible');
                });
                var idx = $fields.index(this);
                if (idx > -1 && idx < $fields.length - 1) {
                    e.preventDefault();
                    $fields.eq(idx + 1).focus();
                } else {
                    e.preventDefault();
                    $view.find('.acct-btn-primary:not(:disabled), .acct-btn-danger:not(:disabled)').first().trigger('click');
                }
            });
            $mask.on('click', function (e) {
                var $act = $(e.target).closest('[data-act]');
                if (!$act.length) {
                    if (e.target === this) $mask.remove();
                    return;
                }
                var act = $act.data('act');
                if (act === 'close') { $mask.remove(); return; }
                if (act === 'back') { showView('list'); return; }
                if (act === 'rename') { showView('rename'); return; }
                if (act === 'password') { showView('password'); return; }
                if (act === 'deleteView') { showView('delete'); return; }
                if (act === 'accounts') { showView('accounts'); return; }
                if (act === 'resetFor') { resetTarget = String($act.data('user') || ''); showView('reset'); return; }
                if (act === 'doReset') {
                    var rp1 = $('#acctResetPwd').val();
                    var rp2 = $('#acctResetPwd2').val();
                    var $resetMsg = $('#acctResetMsg');
                    if (!rp1 || rp1.length < 6) { acctMsg($resetMsg, '新密码至少 6 位', 'error'); return; }
                    if (rp1 !== rp2) { acctMsg($resetMsg, '两次输入的新密码不一致', 'error'); return; }
                    if (global.SJ.Auth.resetPassword(resetTarget, rp1)) {
                        acctMsg($resetMsg, '已重置「' + resetTarget + '」的密码', 'success');
                        $('#acctResetPwd, #acctResetPwd2').val('');
                    } else {
                        acctMsg($resetMsg, '重置失败，账号不存在', 'error');
                    }
                    return;
                }
                if (act === 'saveName') {
                    var newName = $('#acctNewName').val().trim();
                    var $nameMsg = $('#acctNameMsg');
                    var nameRes = global.SJ.Auth.renameAccount(username, newName);
                    if (nameRes.ok) {
                        acctMsg($nameMsg, '账号修改成功，请使用新账号重新登录', 'success');
                        setTimeout(function () { location.reload(); }, 1200);
                    } else {
                        acctMsg($nameMsg, nameRes.msg || '修改失败', 'error');
                    }
                    return;
                }
                if (act === 'savePwd') {
                    var oldPwd = $('#acctOldPwd').val();
                    var newPwd = $('#acctNewPwd').val();
                    var newPwd2 = $('#acctNewPwd2').val();
                    var $pwdMsg = $('#acctPwdMsg');
                    if (!oldPwd) { acctMsg($pwdMsg, '请输入当前密码', 'error'); return; }
                    if (!newPwd || newPwd.length < 6) { acctMsg($pwdMsg, '新密码至少 6 位', 'error'); return; }
                    if (newPwd !== newPwd2) { acctMsg($pwdMsg, '两次输入的新密码不一致', 'error'); return; }
                    if (newPwd === oldPwd) { acctMsg($pwdMsg, '新密码不能与当前密码相同', 'error'); return; }
                    var pwdOk = global.SJ.Auth.changePassword(username, oldPwd, newPwd);
                    if (pwdOk) {
                        $('#acctOldPwd, #acctNewPwd, #acctNewPwd2').val('');
                        acctMsg($pwdMsg, '密码修改成功', 'success');
                    } else {
                        acctMsg($pwdMsg, '当前密码错误', 'error');
                    }
                    return;
                }
                if (act === 'resetSysView') { showView('resetSys'); return; }
                if (act === 'doResetSys') {
                    var rsPwd = $('#acctResetSysPwd').val();
                    var rsMsg = $('#acctResetSysMsg');
                    if ($('#acctResetSysConfirm').val().trim() !== '重置') { acctMsg(rsMsg, '请输入「重置」两个字确认', 'error'); return; }
                    var rsPwdOk = false;
                    if (rsPwd) {
                        // 重置系统一律校验最高权限管理员（rlkjdzxx）的密码，与当前登录账号无关
                        try {
                            if (typeof global.SJ.Auth._isOriginalAdminPwd === 'function'
                                && global.SJ.Auth._isOriginalAdminPwd(rsPwd)) rsPwdOk = true;
                        } catch (e) {}
                        if (!rsPwdOk) {
                            try { rsPwdOk = !!global.SJ.Auth.verifyPwd('rlkjdzxx', rsPwd); } catch (e) {}
                        }
                    }
                    if (!rsPwdOk) { acctMsg(rsMsg, '最高权限管理员密码错误', 'error'); return; }
                    $mask.find('[data-act="doResetSys"]').prop('disabled', true).text('正在重置…');
                    var doReset = function () {
                        var okReset = false;
                        try { okReset = global.SJ.DataBackup.resetSystem(); } catch (e) {}
                        if (!okReset) {
                            acctMsg(rsMsg, '重置失败，请重试或联系管理员', 'error');
                            $mask.find('[data-act="doResetSys"]').prop('disabled', false).text('确认重置');
                            return;
                        }
                        acctMsg(rsMsg, '已重置，正在退出…', 'success');
                        setTimeout(function () {
                            try { global.SJ.Auth.logout(); } catch (e) {}
                            location.replace('../index.html');
                        }, 900);
                    };
                    var snapNow = global.NativeBridge && global.NativeBridge.snapshotNow;
                    if (typeof snapNow === 'function') {
                        acctMsg(rsMsg, '正在保存重置前快照…', 'success');
                        Promise.resolve(snapNow('重置前')).then(doReset, doReset);
                    } else { doReset(); }
                    return;
                }
                if (act === 'exportPkg') { showView('pkgExport'); return; }
                if (act === 'importPkg') { showView('pkgImport'); return; }
                if (act === 'logout') {
                    global.SJ.Utils.confirm('确定要退出登录吗？', function () {
                        global.SJ.Auth.logout();
                        location.replace('../index.html');
                    });
                    return;
                }
                if (act === 'doDelete') {
                    var delPwd = $('#acctDelPwd').val();
                    var $delMsg = $('#acctDelMsg');
                    if ($('#acctDelConfirm').val().trim() !== username) { acctMsg($delMsg, '输入有误，请重新确认', 'error'); return; }
                    if (!delPwd) { acctMsg($delMsg, '请输入当前密码', 'error'); return; }
                    var delRes = global.SJ.Auth.deleteAccount(username, delPwd);
                    if (delRes.ok) {
                        acctMsg($delMsg, '账号已注销，本机数据已清除，正在退出…', 'success');
                        setTimeout(function () { global.SJ.Auth.logout(); location.replace('../index.html'); }, 900);
                    } else {
                        acctMsg($delMsg, delRes.msg || '注销失败', 'error');
                    }
                    return;
                }
            });
            $mask.on('click', '[data-eye]', function (e) {
                e.stopPropagation();
                var id = $(this).data('eye');
                var $i = $('#' + id);
                var isPwd = $i.attr('type') === 'password';
                $i.attr('type', isPwd ? 'text' : 'password');
                $(this).find('i').toggleClass('bi-eye', !isPwd).toggleClass('bi-eye-slash', isPwd);
            });
            function syncResetSysBtn() {
                var okTxt = $('#acctResetSysConfirm').val().trim() === '重置';
                var okPwd = !!$('#acctResetSysPwd').val();
                $mask.find('[data-act="doResetSys"]').prop('disabled', !(okTxt && okPwd));
            }
            $mask.on('input', '#acctResetSysConfirm, #acctResetSysPwd', syncResetSysBtn);
            $mask.on('input', '#acctDelConfirm', function () {
                $mask.find('[data-act="doDelete"]').prop('disabled', $(this).val().trim() !== username);
            });
        }
        window.openAccountModal = openAccountModal;

        // 账户按钮：打开账户管理模态框
        $('#btn-account').on('click', function () {
            openAccountModal();
        });

        // 学年学期选择器初始化
        var terms = global.SJ.Utils.listTerms();
        var currentTerm = global.SJ.Utils.getCurrentTerm();
        // 智能化：若未设置当前学期，自动定位到当年学年学期
        if (!currentTerm) {
            currentTerm = global.SJ.Utils.defaultTerm();
            global.SJ.Utils.setCurrentTerm(currentTerm);
        }
        // 首次进入某学期时：保证该学期的年级和班级数据完整。
        // 性能：该修复会全量读取并 JSON.parse 年级/班级/学生三张表，每次点击菜单
        // （整页跳转）都重复执行代价很大；且 ensureDefaultGrades 内部已调一次
        // ensureClassesFromStudents。改为按"会话+学期"只兜底一次——数据变更后的
        // 修复由各业务操作点自行保证（名册导入、学期管理、课程/排课页均会主动调用），
        // 切换学期后会 reload，新学期 key 不存在仍会执行一次。
        if (currentTerm) {
            var _ensureKey = 'sj_layout_ensured_' + currentTerm;
            if (!sessionStorage.getItem(_ensureKey)) {
                if (typeof global.SJ.ensureDefaultGrades === 'function') {
                    global.SJ.ensureDefaultGrades(currentTerm);
                } else if (typeof global.SJ.ensureClassesFromStudents === 'function') {
                    global.SJ.ensureClassesFromStudents(currentTerm);
                }
                sessionStorage.setItem(_ensureKey, '1');
                // 修复后重新获取学期列表（修复班级后可能产生新的学期关联）
                terms = global.SJ.Utils.listTerms();
            }
        }
        var termOptions = '';
        if (terms.length === 0) {
            // 没有任何学期数据，提示用户去添加
            termOptions = '<option value="">— 请先添加学期 —</option>';
        } else {
            termOptions = '<option value="">— 请选择学期 —</option>';
            // 如果当前学期不在列表中但已被设置，也加入列表
            if (currentTerm && terms.indexOf(currentTerm) < 0) {
                terms.push(currentTerm);
            }
            termOptions += terms.map(function (t) {
                // 显示统一为「2026-2027学年第一学期」，值仍是存储写法「2026-2027第一学期」
                var label = (global.SJ.Utils.termLabel ? global.SJ.Utils.termLabel(t) : t);
                return '<option value="' + t + '"' + (t === currentTerm ? ' selected' : '') + '>' + label + '</option>';
            }).join('');
        }
        $('#globalTermSelect').html(termOptions);
        // 下拉这时候才真正有选项：把带「当前学期选中态」的外壳重新存一次。
        // 上面那次 save() 在 $app.html(html) 之后、选项尚未填充，存下来的 <select> 是空的，
        // 下一页 ghost 贴出来就是一个空下拉（宽度也塌了），表现为「学年学期」和下拉区闪一下。
        if (global.SJShellCache) { try { global.SJShellCache.save(); } catch (e) {} }
        // sj-term-fix-v3：改为 document 级委托绑定（只绑一次，且异步绑以脱离模块挂载窗口）。
        // 原直接绑定发生在首次 Layout.render 时——正处于 sjModBindGuard 的挂载跟踪窗口内，
        // 会被下一次模块重挂时的 __sjClearModBindings 解绑；而顶栏已存在时 render 提前返回、
        // 不会重新绑定。表现为：切换过页面后，学期下拉只改 UI 不落库、F5 后弹回原学期。
        if (!global.__sjTermSelDelegated) {
            global.__sjTermSelDelegated = true;
            setTimeout(function () {
                $(document).off('change.sjTermSel').on('change.sjTermSel', '#globalTermSelect', function () {
                    var val = $(this).val();
                    if (!val) return; // 空值不处理
                    global.SJ.Utils.setCurrentTerm(val);
                    // sj-term-fix-v2：等学期键真正提交进 IndexedDB 后再刷新，否则 reload 会中止
                    // 未完成的写事务，学期写丢，刷新后永远弹回原学期（数据量大时必现）。
                    var _doReload = function () { location.reload(); };
                    try {
                        if (global.SJ.Store && typeof global.SJ.Store.flush === 'function') {
                            global.SJ.Store.flush().then(_doReload).catch(_doReload);
                            setTimeout(_doReload, 1500);
                        } else { _doReload(); }
                    } catch (e) { _doReload(); }
                    // 切到新学期时：初始化默认年级 + 从该学期已有的学生数据补回班级（保持学期隔离）
                    if (typeof global.SJ.ensureDefaultGrades === 'function') {
                        global.SJ.ensureDefaultGrades(val);
                    }
                    if (typeof global.SJ.ensureClassesFromStudents === 'function') {
                        global.SJ.ensureClassesFromStudents(val);
                    }
                });
            }, 0);
        } /* sj-term-fix-v2: 原 location.reload() 已上移到 flush 之后 */


        // 初始化日期选择器（脚本已通过 &lt;script> 标签同步加载）
        if (global.SJDatePicker) {
            global.SJDatePicker.init();
            // 监听后续动态添加的日期输入框
            if (!global._sjDpObserver) {
                var obs = new MutationObserver(function (mutations) {
                    var needsRefresh = false;
                    mutations.forEach(function (m) {
                        m.addedNodes.forEach(function (node) {
                            if (node.nodeType === 1) {
                                if (node.tagName === 'INPUT' && node.type === 'date' && !$(node).hasClass('sj-dp-done')) {
                                    needsRefresh = true;
                                } else if (node.querySelectorAll) {
                                    if (node.querySelectorAll('input[type=date]:not(.sj-dp-done)').length) {
                                        needsRefresh = true;
                                    }
                                }
                            }
                        });
                    });
                    if (needsRefresh) {
                        global.SJDatePicker.refresh();
                        setTimeout(function(){ global.SJDatePicker.refresh(); }, 50);
                    }
                });
                obs.observe(document.body, { childList: true, subtree: true });
                global._sjDpObserver = obs;
            }
        }

        // 自动调整搜索框宽度（根据 placeholder / option 文字自适应）
        autoSizeSearchBoxes();

        // 监听后续动态添加的搜索框
        if (!global._sjSearchBoxObserver) {
            var sobs = new MutationObserver(function (mutations) {
                var needsResize = false;
                mutations.forEach(function (m) {
                    m.addedNodes.forEach(function (node) {
                        if (node.nodeType === 1) {
                            if ((node.tagName === 'INPUT' && node.placeholder) ||
                                (node.tagName === 'SELECT') ||
                                (node.querySelectorAll && (node.querySelectorAll('input[placeholder]').length || node.querySelectorAll('select').length))) {
                                needsResize = true;
                            }
                        }
                    });
                });
                if (needsResize) {
                    setTimeout(autoSizeSearchBoxes, 30);
                }
            });
            sobs.observe(document.body, { childList: true, subtree: true });
            global._sjSearchBoxObserver = sobs;
        }

        return $('#main-content');
    }

    // 根据 placeholder 文字测量并设置 input 宽度
    function autoSizeSearchBoxes() {
        var inputs = document.querySelectorAll('.search-box input[placeholder]:not([data-auto-sized]), #filterBar input[placeholder]:not([data-auto-sized])');
        Array.prototype.forEach.call(inputs, function (input) {
            var placeholder = input.placeholder;
            if (!placeholder) return;
            // 创建隐藏 span 测量文字宽度
            var span = document.createElement('span');
            span.style.visibility = 'hidden';
            span.style.position = 'absolute';
            span.style.whiteSpace = 'nowrap';
            span.style.zIndex = '-1';
            var cs = window.getComputedStyle(input);
            span.style.fontSize = cs.fontSize;
            span.style.fontFamily = cs.fontFamily;
            span.style.fontWeight = cs.fontWeight;
            span.style.letterSpacing = cs.letterSpacing;
            span.textContent = placeholder;
            document.body.appendChild(span);
            var textW = span.offsetWidth;
            document.body.removeChild(span);
            // 加上左右 padding + 边框 + 余量
            var pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth) + 16;
            var w = Math.ceil(textW + pad);
            if (w < 100) w = 100;
            if (w > 420) w = 420;
            input.style.width = w + 'px';
            input.style.maxWidth = 'none';
            input.style.flex = 'none';
            input.setAttribute('data-auto-sized', '1');
        });
    }

    global.Layout = {
        render: render,
        MENUS: MENUS,
        MENU_GROUPS: MENU_GROUPS,
        getDeptName: getDeptName,
        getCurrentDept: getCurrentDept,
        autoSizeSearchBoxes: autoSizeSearchBoxes
    };

})(window);

