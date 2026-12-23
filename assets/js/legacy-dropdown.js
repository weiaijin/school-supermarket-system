
/* 顶栏「仅导入模式」下拉菜单 */
(function () {
    function closeAll(except) {
        Array.prototype.forEach.call(document.querySelectorAll('.standalone-dd.open'), function (el) {
            if (el !== except) el.classList.remove('open');
        });
    }
    document.addEventListener('click', function (e) {
        var toggle = e.target.closest('.standalone-dd-toggle');
        if (toggle) {
            e.preventDefault();
            var dd = toggle.parentNode;
            var willOpen = !dd.classList.contains('open');
            closeAll(dd);
            dd.classList.toggle('open', willOpen);
            return;
        }
        if (e.target.closest('.standalone-dd-menu a') || !e.target.closest('.standalone-dd-menu')) closeAll(null);
    });
    var HASH_ALIAS = { schedule: 'scheduleView', studentDetail: 'rosterStudent' };
    function sync() {
        var page = (location.pathname.split('/').pop() || '').toLowerCase();
        var matched = null;
        Array.prototype.forEach.call(document.querySelectorAll('.standalone-dd-menu a'), function (a) {
            var h = String(a.getAttribute('href') || '').toLowerCase();
            var on = h.indexOf(page) === 0;
            if (on && page === 'roster.html') {
                var t = (/type=(\w+)/.exec(location.search) || [null, 'teacher'])[1];
                on = h.indexOf('type=' + t) > -1;
            }
            a.classList.toggle('active', on);
            if (on) matched = a;
        });
        Array.prototype.forEach.call(document.querySelectorAll('.standalone-dd'), function (dd) {
            var btn = dd.querySelector('.standalone-dd-toggle');
            var first = dd.querySelector('.standalone-dd-menu a');
            if (!btn || !first) return;
            var label = matched && dd.contains(matched) ? matched.textContent : first.textContent;
            btn.textContent = label.trim() + ' ▾';
            btn.classList.toggle('active', !!(matched && dd.contains(matched)));
        });
    }
    window.addEventListener('hashchange', sync);
    document.addEventListener('DOMContentLoaded', sync);
    [0, 150, 400, 900, 1600].forEach(function (d) { setTimeout(sync, d); });
    sync();
})();
