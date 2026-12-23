/**
 * dashboard.js  校超市子系统工作台
 * 页面只保留结构；本文件负责数据总览与模块入口。
 */
SJ.onReady(function () {
    if (!SJ.Auth.guard()) return;

    var $content = Layout.render('dashboard', {
        title: '校超市工作台',
        breadcrumb: '系统首页 / 校超市工作台'
    });

    var term = '';
    try { term = SJ.Utils.getCurrentTerm(); } catch (e) {}

    /* ========== 超市台账统计（口径与「超市台账」页综合视图完全一致：照搬其计算函数） ========== */
    var all = {};
    try { all = SJ.Store.getJSON(SJ.KEYS.SUPERMARKET_LEDGER) || {}; } catch (e) { all = {}; }
    var list = Array.isArray(all) ? all : (all[term] || []);
    if (!Array.isArray(list)) list = [];

    var TERM_KEY = 'sj_supermarket_ledger';
    var BATCH_KEY = 'sj_supermarket_ledger_batches';
    var OVERRIDE_KEY = 'sj_supermarket_ledger_override';

    function safeGet(key, def) {
        try {
            var raw = localStorage.getItem(key);
            if (!raw) return def;
            return JSON.parse(raw);
        } catch (e) { return def; }
    }
    function getOverride() {
        if (!term) return {};
        var ovAll = safeGet(OVERRIDE_KEY, {});
        return ovAll[term] || {};
    }
    var _bcCache = null;
    function getBatchCount() {
        if (_bcCache != null) return _bcCache;
        if (!term) return 5;
        var bAll = safeGet(BATCH_KEY, {});
        var n = parseInt(bAll[term], 10);
        if (!n || n < 5) n = 5;
        if (n > 99) n = 99;
        var data = safeGet(TERM_KEY, {});
        var dl = (data && data[term]) || [];
        dl.forEach(function (item) {
            var purchase = (item && item.purchase) || {};
            Object.keys(purchase).forEach(function (k) {
                var kn = parseInt(k, 10);
                if (!isNaN(kn) && kn > n) n = kn;
            });
        });
        _bcCache = n;
        return n;
    }

    function getMonthEntry(item, m) { return ((item.months || {})[m]) || {}; }
    function computeMonthState(item, m) {
        var purchase = item.purchase || {};
        var carry = item.prevStock || 0;
        var state = { carry: carry, inQty: 0, sale: 0, expired: 0, damaged: 0, remaining: carry };
        for (var k = 1; k <= m; k++) {
            var inQty = (purchase[k] || {}).qty || 0;
            var e = getMonthEntry(item, k);
            var exp = e.expired || 0, dam = e.damaged || 0;
            var carryIn = carry;
            var carryOverridden = false;
            if (typeof e.carry === 'number' && !isNaN(e.carry)) { carryIn = e.carry; carryOverridden = true; }
            var sale, counted = null;
            if (typeof e.counted === 'number' && !isNaN(e.counted)) {
                counted = e.counted;
                sale = carryIn + inQty - counted - exp - dam;
                if (sale < 0) sale = 0;
            } else {
                sale = e.sale || 0;
            }
            var rem = carryIn + inQty - sale - exp - dam;
            if (rem < 0) rem = 0;
            state = { carry: carryIn, carryOverridden: carryOverridden, inQty: inQty, sale: sale, expired: exp, damaged: dam, counted: counted, remaining: rem };
            carry = rem;
        }
        return state;
    }
    function getMonthSale(item, m) { return computeMonthState(item, m).sale; }
    function getMonthExpired(item, m) { return getMonthEntry(item, m).expired || 0; }
    function getMonthDamaged(item, m) { return getMonthEntry(item, m).damaged || 0; }
    function getMonthCarry(item, m) { return computeMonthState(item, m).carry; }
    function getMonthInQty(item, m) { return ((item.purchase || {})[m] || {}).qty || 0; }
    function getMonthInCost(item, m) { return Math.round((((item.purchase || {})[m] || {}).total || 0) * 100) / 100; }
    function getMonthRemaining(item, m) { return computeMonthState(item, m).remaining; }

    function calcTotalPurchaseQty(item) {
        var purchase = item.purchase || {};
        var t = 0;
        Object.keys(purchase).forEach(function (m) { t += (purchase[m].qty || 0); });
        return t;
    }
    function calcTotalQty(item) {
        return (item.prevStock || 0) + calcTotalPurchaseQty(item);
    }
    function getCostTotal(item) {
        if (item.costTotal != null && item.costTotal > 0) return item.costTotal;
        var purchase = item.purchase || {};
        var tpq = calcTotalPurchaseQty(item);
        if (item.costPrice != null && item.costPrice > 0 && tpq > 0) {
            return Math.round(item.costPrice * tpq * 100) / 100;
        }
        var tc = 0;
        Object.keys(purchase).forEach(function (m) { tc += (purchase[m].qty || 0) * (purchase[m].price || 0); });
        return Math.round(tc * 100) / 100;
    }
    function hasMonthlyFlow(item) {
        if (!item.months) return false;
        for (var k in item.months) {
            var e = item.months[k];
            if (e && (e.sale !== undefined || e.counted !== undefined || e.carry !== undefined)) return true;
        }
        return false;
    }
    function calcSaleQtyDisplay(item) {
        if (hasMonthlyFlow(item)) {
            var s = 0, n = getBatchCount();
            for (var m = 1; m <= n; m++) s += getMonthSale(item, m);
            return s >= 0 ? s : 0;
        }
        var totalQty = calcTotalQty(item);
        var remainingQty = calcRemainingQtyFinal(item);
        var expiredQty = getEffectiveExpired(item);
        var damagedQty = getEffectiveDamaged(item);
        var saleQty = totalQty - remainingQty - expiredQty - damagedQty;
        return saleQty >= 0 ? saleQty : 0;
    }
    function calcSaleAmountDisplay(item) {
        var saleQty = calcSaleQtyDisplay(item);
        var salePrice = item.salePrice || 0;
        return Math.round(saleQty * salePrice * 100) / 100;
    }
    function calcRemainingQtyFinal(item) {
        if (hasMonthlyFlow(item)) return computeMonthState(item, getBatchCount()).remaining;
        if (typeof item.countedRemaining === 'number' && !isNaN(item.countedRemaining)) return item.countedRemaining;
        return calcRemainingQtyAuto(item);
    }
    function calcRemainingQtyAuto(item) {
        var total = calcTotalQty(item);
        var remaining = total - (item.saleQty || 0) - getEffectiveExpired(item) - getEffectiveDamaged(item);
        return remaining >= 0 ? remaining : 0;
    }
    function getEffectiveExpired(item) {
        if (item.months) {
            var has = false, s = 0;
            for (var k in item.months) {
                if (item.months[k] && item.months[k].expired !== undefined) { has = true; s += item.months[k].expired || 0; }
            }
            if (has) return s;
        }
        return item.expiredQty || 0;
    }
    function getEffectiveDamaged(item) {
        if (item.months) {
            var has = false, s = 0;
            for (var k in item.months) {
                if (item.months[k] && item.months[k].damaged !== undefined) { has = true; s += item.months[k].damaged || 0; }
            }
            if (has) return s;
        }
        return item.damagedQty || 0;
    }
    function getMonthCostInfo(l2, m) {
        var auto = 0;
        l2.forEach(function (it) { auto += getMonthInCost(it, m); });
        auto = Math.round(auto * 100) / 100;
        var map = getOverride().manualCostByMonth || {};
        var mc = map[m];
        var hasManual = (typeof mc === 'number' && !isNaN(mc) && mc >= 0);
        return { auto: auto, eff: hasManual ? Math.round(mc * 100) / 100 : auto, hasManual: hasManual, manual: mc };
    }
    function getSemesterCostInfo(l2) {
        var batchCount = getBatchCount();
        var byMonths = 0, hasMonthlyCost = false;
        for (var m = 1; m <= batchCount; m++) {
            var ci = getMonthCostInfo(l2, m);
            byMonths += ci.eff;
            if (ci.hasManual || ci.auto > 0) hasMonthlyCost = true;
        }
        byMonths = Math.round(byMonths * 100) / 100;
        var byItem = 0;
        l2.forEach(function (it) { byItem += getCostTotal(it); });
        byItem = Math.round(byItem * 100) / 100;
        var auto = hasMonthlyCost ? byMonths : byItem;
        return { auto: auto, eff: auto, hasManual: false, manual: null, byMonths: byMonths, byItem: byItem };
    }

    // 汇总（与台账页顶部统计条 renderStatRow 的综合分支逐项一致）
    var grandTotalQty = 0, grandSaleQty = 0, grandSaleAmount = 0, grandRemainingQty = 0;
    var grandInventoryAmount = 0, grandLostAmt = 0;
    list.forEach(function (item) {
        if (!item) return;
        grandTotalQty += calcTotalQty(item);
        grandSaleQty += calcSaleQtyDisplay(item);
        grandSaleAmount += calcSaleAmountDisplay(item);
        var _rQty = calcRemainingQtyFinal(item);
        grandRemainingQty += _rQty;
        grandInventoryAmount += Math.round(_rQty * (item.salePrice || 0) * 100) / 100;
        grandLostAmt += Math.round((getEffectiveExpired(item) + getEffectiveDamaged(item)) * (item.salePrice || 0) * 100) / 100;
    });
    grandSaleAmount = Math.round(grandSaleAmount * 100) / 100;
    grandInventoryAmount = Math.round(grandInventoryAmount * 100) / 100;
    var _semCost = getSemesterCostInfo(list);
    var grandProfit = Math.round((grandSaleAmount - _semCost.eff - grandLostAmt) * 100) / 100;

    /* ========== 本月经营（口径对齐台账页当月视图：进货成本取当月进货单总金额，含手工覆盖） ========== */
    function getTermMonths() {
        if (!term) {
            var m0 = new Date().getMonth() + 1;
            return (m0 >= 8 || m0 === 1) ? [9, 10, 11, 12, 1] : [3, 4, 5, 6, 7];
        }
        return term.indexOf('第一学期') >= 0 ? [9, 10, 11, 12, 1] : [3, 4, 5, 6, 7];
    }
    var mNowIdx = (function () {
        var m = new Date().getMonth() + 1;
        var idx = getTermMonths().indexOf(m);
        return idx >= 0 ? idx + 1 : 0;
    })();
    var mNowLabel = mNowIdx > 0 ? getTermMonths()[mNowIdx - 1] + '月' : '本月';

    var mSaleQty = 0, mSaleAmt = 0, mInQty = 0, mLossAmt = 0, mInCost = 0;
    if (mNowIdx >= 1 && mNowIdx <= getBatchCount()) {
        list.forEach(function (item) {
            if (!item) return;
            var s = getMonthSale(item, mNowIdx);
            mSaleQty += s;
            mSaleAmt += Math.round(s * (item.salePrice || 0) * 100) / 100;
            mInQty += getMonthInQty(item, mNowIdx);
            mLossAmt += Math.round((getMonthExpired(item, mNowIdx) + getMonthDamaged(item, mNowIdx)) * (item.salePrice || 0) * 100) / 100;
        });
        mInCost = getMonthCostInfo(list, mNowIdx).eff;
    }
    mSaleAmt = Math.round(mSaleAmt * 100) / 100;
    mLossAmt = Math.round(mLossAmt * 100) / 100;
    mInCost = Math.round(mInCost * 100) / 100;
    var mProfit = Math.round((mSaleAmt - mInCost - mLossAmt) * 100) / 100;

    function money(n) {
        try { return '¥' + Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
        catch (e) { return '¥' + Number(n || 0).toFixed(2); }
    }

    var stats = [
        { label: '商品种类', value: list.length + ' 种', icon: 'bi-cart3' },
        { label: '库存总数量', value: grandTotalQty + ' 件', icon: 'bi-boxes' },
        { label: '销售总数量', value: grandSaleQty + ' 件', icon: 'bi-bag-check' },
        { label: '销售总金额', value: money(grandSaleAmount), icon: 'bi-cash-coin' },
        { label: '进货单总金额', value: money(_semCost.eff), icon: 'bi-box-seam' },
        { label: '损耗金额', value: money(grandLostAmt), icon: 'bi-exclamation-triangle' },
        { label: '剩余库存', value: grandRemainingQty + ' 件', icon: 'bi-box-seam' },
        { label: '库存估值', value: money(grandInventoryAmount), icon: 'bi-coin' },
        { label: '总盈利', value: money(grandProfit), icon: 'bi-graph-up-arrow', cls: grandProfit >= 0 ? 'mg-val-pos' : 'mg-val-neg' }
    ];

    var monthStats = [
        { label: '本月销售数量', value: mSaleQty + ' 件', icon: 'bi-bag-check' },
        { label: '本月销售金额', value: money(mSaleAmt), icon: 'bi-cash-coin' },
        { label: '本月进货数量', value: mInQty + ' 件', icon: 'bi-boxes' },
        { label: '进货单总金额', value: money(mInCost), icon: 'bi-box-seam' },
        { label: '本月损耗金额', value: money(mLossAmt), icon: 'bi-exclamation-triangle' },
        { label: '本月盈利', value: money(mProfit), icon: 'bi-graph-up-arrow', cls: mProfit >= 0 ? 'mg-val-pos' : 'mg-val-neg' }
    ];

    var modules = [
        { name: '超市台账', desc: '商品进货、销售、库存盘点、过期损耗与盈利统计', href: 'supermarket-ledger.html', icon: 'bi-cart3' }
    ];

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    var html = '<div class="mg-dash">' +
        '<div class="mg-banner" id="mgBanner">' +
          '<div class="mg-banner-track" id="mgBannerTrack"></div>' +
          '<button type="button" class="mg-banner-arrow prev" id="mgBannerPrev" aria-label="上一张">‹</button>' +
          '<button type="button" class="mg-banner-arrow next" id="mgBannerNext" aria-label="下一张">›</button>' +
          '<div class="mg-banner-dots" id="mgBannerDots"></div>' +
          '<div class="mg-banner-empty" id="mgBannerEmpty">' +
            '<div class="mg-banner-empty-t">暂无首页图片</div>' +
            '<div class="mg-banner-empty-p" id="mgBannerPath"></div>' +
            '<div class="mg-banner-empty-a">' +
              '<button type="button" class="btn btn-outline-secondary btn-sm" id="mgBannerOpen">打开图片文件夹</button>' +
              '<button type="button" class="btn btn-outline-secondary btn-sm" id="mgBannerRefresh">刷新</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="row g-3 mg-dash-stats">' +
          stats.map(function (s) {
            return '<div class="col-6 col-md-3 col-lg-2"><div class="mg-stat">' +
              '<i class="bi ' + s.icon + '"></i><div><strong' + (s.cls ? ' class="' + s.cls + '"' : '') + '>' + esc(s.value) + '</strong><span>' + esc(s.label) + '</span></div>' +
            '</div></div>';
          }).join('') +
        '</div>' +
        '<h3 class="mg-dash-title">本月经营（' + esc(mNowLabel) + '）</h3>' +
        '<div class="row g-3 mg-dash-stats">' +
          monthStats.map(function (s) {
            return '<div class="col-6 col-md-3 col-lg-2"><div class="mg-stat">' +
              '<i class="bi ' + s.icon + '"></i><div><strong' + (s.cls ? ' class="' + s.cls + '"' : '') + '>' + esc(s.value) + '</strong><span>' + esc(s.label) + '</span></div>' +
            '</div></div>';
          }).join('') +
        '</div>' +
        '<h3 class="mg-dash-title">常用模块</h3>' +
        '<div class="row g-3">' +
          modules.map(function (m) {
            return '<div class="col-12 col-md-6 col-xl-4">' +
              '<a class="mg-module" href="' + esc(m.href) + '">' +
                '<span class="mg-module-icon"><i class="bi ' + m.icon + '"></i></span>' +
                '<span class="mg-module-text"><strong>' + esc(m.name) + '</strong><small>' + esc(m.desc) + '</small></span>' +
                '<i class="bi bi-arrow-right mg-module-arrow"></i>' +
              '</a>' +
            '</div>';
          }).join('') +
        '</div>' +
      '</div>';

    $content.html(html);

    /* ==================== 首页图片轮播 ====================
     * 图片来自 数据中心\{当前学期}\首页图片，放进去即可自动读取；
     * 按修改时间新→旧排列，5 秒自动切换，支持左右箭头、圆点、悬停暂停。
     */
    (function initBanner() {
        var $banner = $('#mgBanner');
        if (!$banner.length) return;
        var NB = window.NativeBridge;
        var MAX_BYTES = 15 * 1024 * 1024;
        var MAX_COUNT = 20;
        var state = { slides: [], idx: 0, timer: null, sig: '', dir: '', loaded: false };

        function showEmpty(title, pathText) {
            stopAuto();
            $banner.addClass('is-empty');
            $('#mgBannerTrack').empty();
            $('#mgBannerDots').empty();
            $('#mgBannerEmpty .mg-banner-empty-t').text(title);
            $('#mgBannerPath').text(pathText || '');
        }

        function render() {
            if (!state.slides.length) return;
            $banner.removeClass('is-empty');
            $('#mgBannerTrack').html(state.slides.map(function (s, i) {
                return '<div class="mg-banner-slide' + (i === 0 ? ' active' : '') + '"><img src="' + s.url + '"' +
                    ' decoding="async" draggable="false" alt="校园图片"></div>';
            }).join(''));
            $('#mgBannerDots').html(state.slides.map(function (_, i) {
                return '<span class="mg-banner-dot' + (i === 0 ? ' active' : '') + '" data-i="' + i + '"></span>';
            }).join(''));
            show(0);
            startAuto();
        }

        function show(i) {
            if (!state.slides.length) return;
            state.idx = (i + state.slides.length) % state.slides.length;
            $('#mgBannerTrack .mg-banner-slide').removeClass('active').eq(state.idx).addClass('active');
            $('#mgBannerDots .mg-banner-dot').removeClass('active').eq(state.idx).addClass('active');
        }

        function startAuto() {
            stopAuto();
            if (state.slides.length < 2) return;
            state.timer = setInterval(function () { show(state.idx + 1); }, 5000);
        }
        function stopAuto() { if (state.timer) { clearInterval(state.timer); state.timer = null; } }

        function load(force) {
            if (!NB || typeof NB.listBannerImages !== 'function') {
                showEmpty('当前为浏览器打开，首页轮播图请在桌面端查看', '');
                return;
            }
            Promise.resolve(NB.listBannerImages(term)).then(function (res) {
                var files = (res && res.files) || [];
                var dir = (res && res.dir) || '';
                state.dir = dir;
                var sig = files.map(function (f) { return f.name + '|' + f.mtime; }).join(';');
                if (!force && state.loaded && sig === state.sig) return;
                state.sig = sig;
                state.loaded = true;
                var usable = files.filter(function (f) { return f.size <= MAX_BYTES; }).slice(0, MAX_COUNT);
                var slides = [];
                usable.forEach(function (f) {
                    var url = '';
                    try { url = NB.readBannerImage(f.name, f.dir || dir, f.mtime || '') || ''; } catch (e) { url = ''; }
                    if (url) slides.push({ url: url, name: f.name });
                });
                state.slides = slides;
                state.idx = 0;
                if (!slides.length) {
                    var tip = files.length
                        ? '图片过大（单张需小于 15MB），压缩后放入该文件夹即可'
                        : '把校园图片放进该文件夹后会自动读取并轮播';
                    showEmpty(files.length ? '图片过大，暂不展示' : '暂无首页图片', tip + (dir ? '　' + dir : ''));
                    return;
                }
                render();
            }).catch(function () {
                showEmpty('首页图片读取失败', state.dir || '');
            });
        }

        $('#mgBannerPrev').on('click', function () { show(state.idx - 1); startAuto(); });
        $('#mgBannerNext').on('click', function () { show(state.idx + 1); startAuto(); });
        $('#mgBannerDots').on('click', '.mg-banner-dot', function () {
            show(parseInt($(this).attr('data-i'), 10) || 0); startAuto();
        });
        $banner.on('mouseenter', stopAuto).on('mouseleave', startAuto);
        $('#mgBannerOpen').on('click', function () {
            if (!NB || typeof NB.openFile !== 'function' || !state.dir) return;
            NB.openFile(state.dir);
        });
        $('#mgBannerRefresh').on('click', function () { load(true); });

        // 顶部校名横幅 7 秒后向上收起，这里把让出的高度接过来（有富余空间时），
        // 图片区随之上移并加高，不会留一条空白。
        document.addEventListener('sj:school-banner-hide', function (e) {
            var freed = (e && e.detail && e.detail.height) || 0;
            if (!freed || !$banner.length) return;
            var mc = document.getElementById('main-content');
            var wrap = mc && mc.querySelector('.mg-dash');
            if (!mc || !wrap) return;
            var cs = window.getComputedStyle(mc);
            var padT = parseFloat(cs.paddingTop) || 0;
            var padB = parseFloat(cs.paddingBottom) || 0;
            var boxTop = mc.getBoundingClientRect().top + padT;
            var last = wrap.lastElementChild || wrap;
            var used = last.getBoundingClientRect().bottom - boxTop;
            var spare = (mc.clientHeight - padT - padB) - used;
            var grow = Math.max(0, Math.min(freed, spare + freed));
            if (grow < 8) return;
            var cur = $banner[0].offsetHeight;
            $banner[0].style.height = Math.round(cur + grow) + 'px';
        });
        // 改过内联高度后，窗口尺寸一变就回到响应式高度，避免不同屏幕下变形
        $(window).on('resize.mgBanner', function () { if ($banner.length) $banner[0].style.height = ''; });

        load(false);
        // 运行中往文件夹里丢图片：定时 + 窗口聚焦时静默重扫，无需重启
        setInterval(function () { load(false); }, 60000);
        $(window).on('focus', function () { load(false); });
    })();
});
