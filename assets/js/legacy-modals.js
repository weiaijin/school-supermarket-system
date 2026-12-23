(function () {
    var HTML = "<div class=\"modal fade\" id=\"officeNoticeModal\" tabindex=\"-1\" data-bs-backdrop=\"static\">\n  <div class=\"modal-dialog modal-lg\">\n    <div class=\"modal-content\">\n      <div class=\"modal-header\">\n        <h5 class=\"modal-title\">重要事件横幅提醒</h5>\n        <button type=\"button\" class=\"btn-close\" data-bs-dismiss=\"modal\"></button>\n      </div>\n      <div class=\"modal-body\">\n        <div class=\"d-flex justify-content-between align-items-center mb-2\">\n          <label class=\"form-label mb-0\">提醒事件列表</label>\n          <button type=\"button\" class=\"btn btn-outline-primary btn-sm\" id=\"officeNoticeNew\">＋ 新增事件</button>\n        </div>\n        <div id=\"officeNoticeList\" style=\"max-height:210px;overflow-y:auto;\"></div>\n        <hr>\n        <h6 id=\"officeNoticeFormTitle\" class=\"mb-3\">新增事件</h6>\n        <div class=\"mb-3\">\n          <label class=\"form-label\">事件内容</label>\n          <textarea class=\"form-control\" id=\"officeNoticeContent\" rows=\"3\" maxlength=\"500\" placeholder=\"请输入需要提醒完成的事项\"></textarea>\n        </div>\n        <div class=\"row g-3\">\n          <div class=\"col-md-6\">\n            <label class=\"form-label\">开始日期</label>\n            <input type=\"date\" class=\"form-control\" id=\"officeNoticeDate\">\n          </div>\n          <div class=\"col-md-6\">\n            <label class=\"form-label\">开始时间</label>\n            <input type=\"time\" class=\"form-control\" id=\"officeNoticeTime\">\n          </div>\n          <div class=\"col-md-6\">\n            <label class=\"form-label\">提醒类型</label>\n            <select class=\"form-select\" id=\"officeNoticeType\">\n              <option value=\"info\">普通提示</option>\n              <option value=\"warning\">重要提醒</option>\n              <option value=\"danger\">紧急提醒</option>\n            </select>\n          </div>\n          <div class=\"col-md-6\">\n            <label class=\"form-label\">完成时限（天）</label>\n            <input type=\"number\" class=\"form-control\" id=\"officeNoticeDays\" min=\"1\" max=\"365\" step=\"1\" value=\"3\">\n          </div>\n        </div>\n        <div class=\"form-text mt-2\">从开始日期和时间起计算，例如填写3天，表示该事件须在3天内完成。</div>\n        <div class=\"alert alert-light border mt-3 mb-0 py-2\" id=\"officeNoticeDeadlineHint\" style=\"font-size:13px;\"></div>\n      </div>\n      <div class=\"modal-footer\">\n        <button type=\"button\" class=\"btn btn-outline-danger me-auto\" id=\"officeNoticeClear\">清除</button>\n        <button type=\"button\" class=\"btn btn-secondary\" data-bs-dismiss=\"modal\">完成</button>\n        <button type=\"button\" class=\"btn btn-primary\" id=\"officeNoticeSave\">保存事件</button>\n      </div>\n    </div>\n  </div>\n</div>";
    function inject() {
        if (document.getElementById('officeNoticeModal')) return;
        var box = document.createElement('div');
        box.innerHTML = HTML;
        while (box.firstChild) document.body.appendChild(box.firstChild);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', inject);
    else inject();
})();


/* 全局提示/确认（补回旧版被忽略的内联定义） */
(function () {
    'use strict';
    if (typeof window._sysAlert !== 'function') {
        window._sysAlert = function (msg) {
            try { if (window.SJ && SJ.Utils && SJ.Utils.alert) { SJ.Utils.alert(msg, 'error'); return; } } catch (e) { }
            window.alert(msg);
        };
    }
    if (typeof window.askConfirm !== 'function') {
        window.askConfirm = function (msg, title) {
            try {
                if (window.SJ && SJ.Utils && SJ.Utils.confirm) {
                    return new Promise(function (resolve) {
                        SJ.Utils.confirm(msg, function () { resolve(true); }, function () { resolve(false); }, title);
                    });
                }
            } catch (e) { }
            return Promise.resolve(window.confirm(msg));
        };
    }
})();
