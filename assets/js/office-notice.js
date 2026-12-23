
window.OfficeNotice = (function () {
    var STORAGE_KEY = 'sj_office_notice_v1';
    var timer = null;
    var visibleKey = '';
    var editingId = '';
    var TYPE_MAP = {
        info: { label: '📢 普通提示', short: '普通提示', level: 1 },
        warning: { label: '📣 重要提醒', short: '重要提醒', level: 2 },
        danger: { label: '🚨 紧急提醒', short: '紧急提醒', level: 3 }
    };

    function readConfigs() {
        try {
            var parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
            var list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
            return list.filter(function (c) { return c && c.content; }).map(function (c, index) {
                return {
                    id: String(c.id || ('legacy-' + index)),
                    content: String(c.content || ''),
                    date: c.date || '', time: c.time || '',
                    type: TYPE_MAP[c.type] ? c.type : 'info',
                    days: parseInt(c.days, 10) || 1
                };
            });
        } catch (e) { return []; }
    }

    function writeConfigs(list) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    }

    function pad2(n) { return n < 10 ? '0' + n : String(n); }

    function formatDateTime(date) {
        return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
            ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }

    function parseStart(config) {
        var dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(config.date || '');
        var tm = /^(\d{2}):(\d{2})$/.exec(config.time || '');
        if (!dm || !tm) return null;
        var date = new Date(parseInt(dm[1], 10), parseInt(dm[2], 10) - 1, parseInt(dm[3], 10),
            parseInt(tm[1], 10), parseInt(tm[2], 10), 0, 0);
        return isNaN(date.getTime()) ? null : date;
    }

    function getDeadline(config, start) {
        return new Date(start.getTime() + parseInt(config.days, 10) * 86400000);
    }

    function getStatus(config, now) {
        var start = parseStart(config);
        if (!start) return '时间无效';
        if (now < start) return '未开始';
        return now >= getDeadline(config, start) ? '已截止' : '进行中';
    }

    function renderDrop(items) {
        var esc = SJ.Utils.escape;
        var html = items.map(function (item) {
            var t = TYPE_MAP[item.config.type];
            return '<div class="dn-item"><span class="dn-type dn-' + item.config.type + '">' + t.short + '</span>' +
                '<span class="dn-text">' + esc(item.config.content) + '</span>' +
                '<span class="dn-deadline">' + formatDateTime(item.deadline) + ' 前</span></div>';
        }).join('');
        $('#officeNoticeDrop').html(html || '<div class="dn-empty">暂无提醒事项</div>');
    }
    function showDrop() {
        if ($('#officeNoticeBanner').hasClass('is-visible')) $('#officeNoticeDrop').addClass('is-show');
    }
    function hideDrop() { $('#officeNoticeDrop').removeClass('is-show'); }
    $(document).on('mouseenter', '#officeNoticeCountdown', showDrop)
             .on('mouseleave', '#officeNoticeBanner', hideDrop);

    function hideBanner() {
        visibleKey = '';
        if (document.body.classList.contains('office-notice-on')) { document.body.classList.remove('office-notice-on'); $(window).trigger('resize'); }
        $('#officeNoticeBanner').removeClass('is-visible');
        $('#officeNoticeTrack').removeClass('is-loop');
        $('#officeNoticeCountdown').text('');
        hideDrop();
    }

    function showBanner(activeItems, key) {
        if (!document.body.classList.contains('office-notice-on')) { document.body.classList.add('office-notice-on'); $(window).trigger('resize'); }
        var strongest = 'info';
        activeItems.forEach(function (item) {
            if (TYPE_MAP[item.config.type].level > TYPE_MAP[strongest].level) strongest = item.config.type;
        });
        $('#officeNoticeBanner').removeClass('info warning danger').addClass(strongest + ' is-visible');
        $('#officeNoticeLabel').text(TYPE_MAP[strongest].label + (activeItems.length > 1 ? '（' + activeItems.length + '项）' : ''));
        // 不只是比 key：翻页时 ghost 外壳里也有一份 #officeNoticeTrack（同 id），
        // 第一次 init 可能把跑马灯内容写进了 ghost，真外壳随后重建又是空的。
        // 这时 visibleKey 已经记下，只比 key 会一直 return，横幅就停在"有标题、没内容、不滚动"。
        // 所以额外要求当前这份 track 里真的已有内容，空的话就重填。
        var $track = $('#officeNoticeTrack');
        if (visibleKey === key && $.trim($track.children('.office-notice-copy').text()) !== '') return;
        visibleKey = key;

        var esc = SJ.Utils.escape;
        var base = activeItems.map(function (item) {
            return '<span class="tk-seg">【' + TYPE_MAP[item.config.type].short + '】' + esc(item.config.content) +
                '（请于 ' + formatDateTime(item.deadline) + ' 前完成）</span>';
        }).join('<span class="tk-div">◆</span>');
        var $viewport = $('#officeNoticeViewport');
        var $copies = $track.children('.office-notice-copy');
        var viewportWidth = $viewport.width();
        var copyWidth = 0;
        var times = 1;

        function fill(n) {
            var one = base;
            for (var i = 1; i < n; i++) one += '<span class="tk-div">◆</span>' + base;
            $copies.html(one);
        }

        fill(times);
        copyWidth = $copies.eq(0).outerWidth();
        while (copyWidth < viewportWidth && times < 12) {
            times++;
            fill(times);
            copyWidth = $copies.eq(0).outerWidth();
        }
        if (!copyWidth) return;

        var track = $track[0];
        track.style.setProperty('--office-loop-from', (viewportWidth - copyWidth) + 'px');
        track.style.setProperty('--office-loop-to', (viewportWidth - 2 * copyWidth) + 'px');
        track.style.animationDuration = Math.max(20, copyWidth / 40) + 's';
        $track.removeClass('is-loop');
        void track.offsetWidth;
        $track.addClass('is-loop');
    }

    function remainingText(milliseconds) {
        var days = Math.floor(milliseconds / 86400000);
        var hours = Math.floor((milliseconds % 86400000) / 3600000);
        var minutes = Math.floor((milliseconds % 3600000) / 60000);
        if (days > 0) return days + '天' + hours + '小时';
        if (hours > 0) return hours + '小时' + minutes + '分钟';
        return minutes > 0 ? minutes + '分钟' : '不足1分钟';
    }

    function update() {
        var configs = readConfigs();
        var now = new Date();
        var activeItems = [];
        configs.forEach(function (config) {
            var start = parseStart(config);
            if (!start) return;
            var deadline = getDeadline(config, start);
            if (now < deadline) activeItems.push({ config: config, deadline: deadline });
        });
        if (!activeItems.length) { hideBanner(); return 0; }
        activeItems.sort(function (a, b) { return a.deadline - b.deadline; });

        var key = activeItems.map(function (item) {
            var c = item.config;
            return [c.id, c.content, c.date, c.time, c.type, c.days].join('|');
        }).join('||');
        showBanner(activeItems, key);

        var nearest = activeItems[0];
        $('#officeNoticeCountdown').text(
            (activeItems.length > 1 ? '共' + activeItems.length + '项 · ' : '') +
            '最近截止 ' + formatDateTime(nearest.deadline) + ' · 剩余 ' + remainingText(nearest.deadline.getTime() - now.getTime())
        ).attr('title', '每项提醒按各自的完成时限自动截止');
        renderDrop(activeItems);
        return 1;
    }

    function updateDeadlineHint() {
        var config = {
            date: $('#officeNoticeDate').val(),
            time: $('#officeNoticeTime').val(),
            days: parseInt($('#officeNoticeDays').val(), 10)
        };
        var start = parseStart(config);
        if (!start || !config.days || config.days < 1) {
            $('#officeNoticeDeadlineHint').text('请选择开始日期、时间，并填写完成时限。');
            return;
        }
        $('#officeNoticeDeadlineHint').text('截止时间：' + formatDateTime(getDeadline(config, start)) + '（须在 ' + config.days + ' 天内完成）');
    }

    function renderList() {
        var configs = readConfigs();
        var now = new Date();
        var esc = SJ.Utils.escape;
        $('#officeNoticeClear').toggle(configs.length > 0);
        if (!configs.length) {
            $('#officeNoticeList').html('<div class="alert alert-light border text-muted py-2 mb-0" style="font-size:13px;">暂无提醒事件，请在下方新增。</div>');
            return;
        }
        configs.sort(function (a, b) {
            var sa = parseStart(a), sb = parseStart(b);
            return (sa ? sa.getTime() : 0) - (sb ? sb.getTime() : 0);
        });
        var html = configs.map(function (config) {
            var start = parseStart(config);
            var deadline = start ? getDeadline(config, start) : null;
            return '<div class="border rounded p-2 mb-2">' +
                '<div class="d-flex justify-content-between align-items-start gap-2">' +
                '<div><span class="badge text-bg-secondary me-1">' + TYPE_MAP[config.type].short + '</span>' +
                '<strong>' + esc(config.content) + '</strong></div>' +
                '<div class="text-nowrap"><button type="button" class="btn btn-outline-primary btn-sm office-notice-edit" data-id="' + esc(config.id) + '">编辑</button> ' +
                '<button type="button" class="btn btn-outline-danger btn-sm office-notice-delete" data-id="' + esc(config.id) + '">删除</button></div></div>' +
                '<div class="text-muted mt-1" style="font-size:12px;">开始：' + (start ? formatDateTime(start) : '-') +
                ' · 完成时限：' + config.days + '天 · 截止：' + (deadline ? formatDateTime(deadline) : '-') +
                ' · 状态：' + getStatus(config, now) + '</div></div>';
        }).join('');
        $('#officeNoticeList').html(html);
    }

    function resetForm() {
        var now = new Date();
        editingId = '';
        $('#officeNoticeContent').val('');
        $('#officeNoticeDate').val(now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()));
        $('#officeNoticeTime').val(pad2(now.getHours()) + ':' + pad2(now.getMinutes()));
        $('#officeNoticeType').val('info');
        $('#officeNoticeDays').val(3);
        $('#officeNoticeFormTitle').text('新增事件');
        $('#officeNoticeSave').text('保存事件');
        updateDeadlineHint();
    }

    function editNotice(id) {
        var config = readConfigs().filter(function (c) { return c.id === id; })[0];
        if (!config) return;
        editingId = id;
        $('#officeNoticeContent').val(config.content);
        $('#officeNoticeDate').val(config.date);
        $('#officeNoticeTime').val(config.time);
        $('#officeNoticeType').val(config.type);
        $('#officeNoticeDays').val(config.days);
        $('#officeNoticeFormTitle').text('编辑事件');
        $('#officeNoticeSave').text('保存修改');
        updateDeadlineHint();
    }

    async function deleteNotice(id) {
        if (!(await askConfirm('确定删除这条提醒吗？'))) return;
        var configs = readConfigs().filter(function (c) { return c.id !== id; });
        try { writeConfigs(configs); } catch (e) { SJ.Utils.alert('删除失败：' + (e.message || e)); return; }
        if (editingId === id) resetForm();
        renderList();
        visibleKey = '';
        update();
    }

    function openSettings() {
        renderList();
        resetForm();
        bootstrap.Modal.getOrCreateInstance(document.getElementById('officeNoticeModal')).show();
    }

    function saveSettings() {
        var config = {
            id: editingId || ('N' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)),
            content: $.trim($('#officeNoticeContent').val()),
            date: $('#officeNoticeDate').val(),
            time: $('#officeNoticeTime').val(),
            type: $('#officeNoticeType').val(),
            days: parseInt($('#officeNoticeDays').val(), 10)
        };
        if (!config.content) { SJ.Utils.alert('请输入事件内容'); return; }
        if (!parseStart(config)) { SJ.Utils.alert('请选择有效的开始日期和时间'); return; }
        if (!config.days || config.days < 1 || config.days > 365) { SJ.Utils.alert('完成时限请填写1至365天'); return; }

        var configs = readConfigs();
        var found = false;
        if (editingId) {
            configs = configs.map(function (c) {
                if (c.id !== editingId) return c;
                found = true;
                return config;
            });
        }
        if (!found) configs.push(config);
        try { writeConfigs(configs); } catch (e) { SJ.Utils.alert('保存失败：' + (e.message || e)); return; }
        renderList();
        resetForm();
        visibleKey = '';
        update();
    }

    async function clearSettings() {
        if (!readConfigs().length) return;
        if (!(await askConfirm('确定清空全部提醒吗？'))) return;
        try { localStorage.removeItem(STORAGE_KEY); } catch (e) { }
        renderList();
        resetForm();
        hideBanner();
    }

    function init() {
        if (!$('#btn-office-notice-settings').length) return;
        $('#btn-office-notice-settings').off('click.officeNotice').on('click.officeNotice', openSettings);
        $('#officeNoticeNew').off('click.officeNotice').on('click.officeNotice', resetForm);
        $('#officeNoticeSave').off('click.officeNotice').on('click.officeNotice', saveSettings);
        $('#officeNoticeClear').off('click.officeNotice').on('click.officeNotice', clearSettings);
        $('#officeNoticeList').off('click.officeNotice')
            .on('click.officeNotice', '.office-notice-edit', function () { editNotice($(this).attr('data-id')); })
            .on('click.officeNotice', '.office-notice-delete', function () { deleteNotice($(this).attr('data-id')); });
        $('#officeNoticeDate, #officeNoticeTime, #officeNoticeDays').off('input.officeNotice change.officeNotice')
            .on('input.officeNotice change.officeNotice', updateDeadlineHint);
        if (timer) clearTimeout(timer);
        if (!window.__sjOfficeNoticeVis) {
            window.__sjOfficeNoticeVis = 1;
            document.addEventListener('visibilitychange', function () {
                if (!document.hidden) { if (timer) clearTimeout(timer); tick(); }
            });
        }
        tick();
    }

    /* [SJ_PERF2] 定时器治理：有生效提醒时保持 1 秒刷新倒计时；没有提醒时降到 5 秒一次（降低空闲唤醒）；
       页面不可见时暂停计算，切回可见立即刷新一次。显示结果与原 1 秒轮询一致。 */
    function tick() {
        if (timer) { clearTimeout(timer); timer = null; }
        if (document.hidden) { timer = setTimeout(tick, 2000); return; }
        var active = 0;
        try { active = update(); } catch (e) {}
        timer = setTimeout(tick, active ? 1000 : 5000);
    }

    return { init: init, update: update };
})();

SJ.onReady(function () { window.OfficeNotice.init(); });
