/**
 * SJ Date Picker - 智能日期输入框
 * 自动将 <input type="date"> 替换为可手动输入、自动识别的文本框
 * 支持格式：2024-9-1 / 2024/9/1 / 2024.9.1 / 2024年9月1日 / 20240901 / 202491
 * 依赖：jQuery
 */
(function (global, $) {
    'use strict';

    var SJDatePicker = {
        init: function (selector) {
            $(selector || 'input[type=date]').each(function () {
                convertOne(this);
            });
        },
        refresh: function () {
            this.init('input[type=date]:not(.sj-dp-done)');
        }
    };

    function convertOne(el) {
        var $el = $(el);
        // data-no-sjdp="1":保留浏览器原生日期选择器,不做替换
        if ($el.hasClass('sj-dp-done') || $el.attr('data-no-sjdp') === '1') return;
        $el.addClass('sj-dp-done');

        var origId = el.id || '';
        var origClass = el.className || '';
        var origStyle = el.getAttribute('style') || '';
        var origValue = el.value || '';
        var origPlaceholder = el.getAttribute('placeholder') || '';
        var origMax = el.getAttribute('max') || '';
        var origMin = el.getAttribute('min') || '';
        var formControlSm = /form-control-sm/.test(origClass);

        // 创建文本输入框（可手动输入）
        var inputClass = origClass.replace('form-control', '').replace('sj-dp-done', '').trim();
        var $input = $('<input type="text" class="sj-dp-input ' + inputClass + '" autocomplete="off">')
            .attr('style', origStyle)
            .attr('placeholder', origPlaceholder || '如：2024-9-1 或 2024/9/1');
        if (formControlSm) $input.addClass('sj-dp-sm');

        // 隐藏原生 input（保留 id，保证 $('#xxx').val() 仍可正常取/赋值）
        $el.attr('type', 'hidden').removeClass('form-control sj-dp-done').removeAttr('style placeholder');

        var $wrap = $('<div class="sj-dp-wrap"></div>');
        $wrap.append($input);
        $el.after($wrap);
        $wrap.append($el);

        // 内部设值标志
        var _internalSet = false;

        // 设置显示值：ISO → 中文
        function setDisplay(val) {
            if (val) {
                $input.val(formatCN(val)).removeClass('empty');
            } else {
                // 空值必须清空输入框，占位提示只走 placeholder，
                // 否则“日期”这类占位文字会被当作输入内容，失焦时报“日期格式无法识别”
                $input.val('').addClass('empty');
            }
            _internalSet = true;
            $el.attr('value', val || '');
            _internalSet = false;
        }
        setDisplay(origValue);

        // 拦截 value 赋值
        try {
            Object.defineProperty(el, 'value', {
                get: function () { return $el.attr('value') || ''; },
                set: function (v) {
                    $el.attr('value', v || '');
                    if (!_internalSet) {
                        setDisplay(v);
                    }
                }
            });
        } catch (e) {}

        // 手动输入：失焦或回车时自动识别
        function commitInput() {
            var raw = $.trim($input.val());
            if (!raw) {
                setDisplay('');
                $el.trigger('change');
                return;
            }
            var iso = parseSmart(raw);
            if (iso) {
                setDisplay(iso);
                $el[0].value = iso;
                $el.trigger('change');
            } else {
                // 无法识别，恢复原值
                SJ.Utils && SJ.Utils.alert && SJ.Utils.alert('日期格式无法识别，请检查输入\n支持：2024-9-1 / 2024/9/1 / 2024年9月1日 / 20240901');
                setDisplay($el.attr('value') || '');
            }
        }

        $input.on('blur', commitInput);
        $input.on('keydown', function (e) {
            if (e.keyCode === 13) { e.preventDefault(); commitInput(); }
        });
    }

    /**
     * 智能解析日期字符串
     * 支持：2024-9-1 / 2024/9/1 / 2024.9.1 / 2024年9月1日 / 20240901 / 202491
     */
    function parseSmart(str) {
        if (!str) return null;
        var s = String(str).trim().replace(/\s+/g, '');

        // 中文格式：2024年9月1日
        var cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?$/);
        if (cn) return buildISO(cn[1], cn[2], cn[3]);

        // 分隔符格式：2024-9-1 / 2024/9/1 / 2024.9.1
        var parts = s.split(/[-/.]/);
        if (parts.length === 3) {
            return buildISO(parts[0], parts[1], parts[2]);
        }

        // 纯数字：20240901（8位）或 202491（6-7位）
        if (/^\d+$/.test(s)) {
            if (s.length === 8) return buildISO(s.substring(0, 4), s.substring(4, 6), s.substring(6, 8));
            // 尝试 4位年 + 1~2位月 + 1~2位日
            var m1 = s.match(/^(\d{4})(\d{1,2})(\d{1,2})$/);
            if (m1) return buildISO(m1[1], m1[2], m1[3]);
        }

        // 尝试 Date 解析兜底
        var d = new Date(s);
        if (!isNaN(d.getTime()) && s.match(/\d{4}/)) {
            return fmtISO(d);
        }
        return null;
    }

    function buildISO(y, m, d) {
        var yi = parseInt(y, 10);
        var mi = parseInt(m, 10);
        var di = parseInt(d, 10);
        if (yi < 1900 || yi > 2100) return null;
        if (mi < 1 || mi > 12) return null;
        var maxDay = new Date(yi, mi, 0).getDate();
        if (di < 1 || di > maxDay) return null;
        return yi + '-' + pad(mi) + '-' + pad(di);
    }

    function pad(n) { return n < 10 ? '0' + n : '' + n; }
    function formatCN(iso) {
        if (!iso) return '';
        var parts = iso.split(/[-/.]/);
        if (parts.length === 3) return parts[0] + '年' + pad(parseInt(parts[1], 10)) + '月' + pad(parseInt(parts[2], 10)) + '日';
        return iso;
    }
    function fmtISO(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

    global.SJDatePicker = SJDatePicker;
})(window, jQuery);
