/**
 * ===================================================================
 * excel-export.js  Excel 导出 / 导入工具（基于 xlsx-js-style 开源库）
 * ===================================================================
 * 说明：
 *  原 SheetJS (xlsx) Community 版不支持写入单元格样式（边框/字体/填充等），
 *  因此导出的表格没有表格线，只有纯文字。
 *  现切换到 xlsx-js-style（xlsx 样式增强 fork），API 完全兼容，
 *  并额外支持 ws[cell].s（样式属性）写入，从而实现表格边框线/表头样式等。
 *
 * 功能：
 *  1. 导出全校学生完整名册 xlsx（标准学生名册排版，带完整表格线）
 *  2. 按选定年级/班级筛选后局部导出 xlsx
 *  3. 支持自定义表头、多 Sheet 工作表拆分、自动处理中文乱码
 *  4. Excel 导入：解析本地 xlsx 文件，返回 JSON 数组
 *
 * 依赖（页面需提前引入，CDN 方式见 README）：
 *  - xlsx-js-style（带样式增强版xlsx） CDN： https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js
 *    （全局变量仍是 XLSX，与原 xlsx 完全兼容）
 *  - common.js          (SJ.FileSaver 文件保存适配)
 *
 * 注意：本工具所有方法均为纯前端实现，不依赖任何后端接口。
 */

(function (global) {
    'use strict';

    // 兼容 require / 全局 XLSX
    // 优先级：xlsx-js-style 的全局 XLSX / require('xlsx-js-style') / require('xlsx') / 原 global.XLSX
    var XLSX = (typeof require === 'function') ? (function () {
        try { return require('xlsx-js-style'); } catch (e1) {
            try { return require('xlsx'); } catch (e2) { return global.XLSX; }
        }
    })() : (global.XLSX || global.XLSXStyle);

    /* ===== [SJ_PERF3] 导出生成移到 Web Worker：XLSX.write 不再占用界面线程；导出期间右下角显示临时进度浮层 ===== */
    var __wbWorker = null, __wbSeq = 0, __wbWait = {}, __wbBroken = false;
    var __busy = 0, __busyEl = null, __busyTimer = null, __busyStart = 0;
    function __busyRender() {
        if (typeof document === 'undefined' || !document.body) return;
        if (!__busy) {
            if (__busyTimer) { clearInterval(__busyTimer); __busyTimer = null; }
            if (__busyEl && __busyEl.parentNode) __busyEl.parentNode.removeChild(__busyEl);
            __busyEl = null;
            return;
        }
        if (!__busyEl) {
            __busyStart = Date.now();
            var el = document.createElement('div');
            el.id = 'sj-export-busy';
            el.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483000;background:rgba(17,24,39,.92);color:#fff;font:13px/1.5 "Microsoft YaHei",sans-serif;padding:9px 14px;border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.28);pointer-events:none;letter-spacing:.2px;';
            el.textContent = '正在生成 Excel，请稍候…';
            document.body.appendChild(el);
            __busyEl = el;
            __busyTimer = setInterval(function () {
                if (__busyEl) __busyEl.textContent = '正在生成 Excel，请稍候… ' + ((Date.now() - __busyStart) / 1000).toFixed(1) + ' 秒';
            }, 200);
        }
    }
    function __busyAdd() { __busy++; __busyRender(); }
    function __busyDone() { __busy = Math.max(0, __busy - 1); __busyRender(); }
    function __workerUrl() {
        try {
            var sc = document.querySelector('script[src*="excel-export.js"]');
            if (sc && sc.src) return new URL('export-worker.js', sc.src).href;
        } catch (e) {}
        var base = (typeof location !== 'undefined' && /\/pages\//i.test(location.pathname)) ? '../assets/js/' : 'assets/js/';
        return new URL(base + 'export-worker.js', location.href).href;
    }
    function __failover() {
        __wbBroken = true;
        Object.keys(__wbWait).forEach(function (k) {
            var p = __wbWait[k]; delete __wbWait[k];
            try { p.resolve(XLSX.write(p.wb, { bookType: 'xlsx', type: 'array' })); } catch (e) { p.reject(e); }
        });
    }
    function __ensureWorker() {
        if (__wbBroken) return null;
        if (__wbWorker) return __wbWorker;
        try {
            if (typeof Worker !== 'function') { __wbBroken = true; return null; }
            var w = new Worker(__workerUrl());
            w.onmessage = function (ev) {
                var d = ev.data || {};
                var p = __wbWait[d.id];
                if (!p) return;
                delete __wbWait[d.id];
                if (d.ok && d.buf) p.resolve(d.buf);
                else { try { p.resolve(XLSX.write(p.wb, { bookType: 'xlsx', type: 'array' })); } catch (e) { p.reject(e); } }
            };
            w.onerror = function () { try { w.terminate(); } catch (e) {} __wbWorker = null; __failover(); };
            __wbWorker = w;
            return w;
        } catch (e) { __wbBroken = true; return null; }
    }
    // 与 XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) 产物等价，但在 Worker 线程生成；Worker 不可用时自动回退主线程
    function writeWbAsync(wb) {
        return new Promise(function (resolve, reject) {
            var w = __ensureWorker();
            if (!w) { try { resolve(XLSX.write(wb, { bookType: 'xlsx', type: 'array' })); } catch (e) { reject(e); } return; }
            var id = ++__wbSeq;
            __wbWait[id] = { resolve: resolve, reject: reject, wb: wb };
            try { w.postMessage({ id: id, wb: wb }); }
            catch (e) {
                delete __wbWait[id];
                try { resolve(XLSX.write(wb, { bookType: 'xlsx', type: 'array' })); } catch (e2) { reject(e2); }
            }
        });
    }

    /**
     * 学生名册标准表头定义
     * key  -> 学生对象字段名
     * text -> Excel 表头显示文字
     */
    var STUDENT_HEADERS = [
        { key: 'studentNo',    text: '学籍号',     w: 16 },
        { key: 'name',         text: '姓名',       w: 12 },
        { key: 'gender',       text: '性别',       w: 8 },
        { key: 'birthday',     text: '出生日期',   w: 14 },
        { key: 'nativePlace',  text: '籍贯',       w: 18 },
        { key: 'ethnicity',    text: '民族',       w: 10 },
        { key: 'boarderText',  text: '住校情况',   w: 10 },
        { key: 'householdAddress', text: '户口所在地', w: 24 },
        { key: 'address',      text: '家庭住址',   w: 32 },
        { key: 'guardianName', text: '监护人姓名', w: 12 },
        { key: 'guardianPhone',text: '监护人电话', w: 14 },
        { key: 'enrollDate',   text: '入学时间',   w: 14 },
        { key: 'gradeName',    text: '所属年级',   w: 12 },
        { key: 'className',    text: '所属班级',   w: 14 },
        { key: 'remark',       text: '类型',       w: 18 }
    ];

    /**
     * 教师表头定义
     */
    var TEACHER_HEADERS = [
        { key: 'teacherNo', text: '工号',     w: 15.56 },
        { key: 'name',      text: '姓名',     w: 13.56 },
        { key: 'gender',    text: '性别',     w: 6.11 },
        { key: 'idCard',    text: '身份证号', w: 24.78 },
        { key: 'nativePlace',text:'籍贯',     w: 11 },
        { key: 'ethnicity', text: '民族',     w: 6.11 },
        { key: 'education', text: '学历',     w: 6.11 },
        { key: 'birthday',  text: '出生日期', w: 19.11 },
        { key: 'address',   text: '家庭住址', w: 36.56 },
        { key: 'position',  text: '职务',     w: 18.5 },
        { key: 'department',text: '部门',     w: 17.22 },
        { key: 'staffCat',  text: '任教类别', w: 14.5 },
        { key: 'phone',     text: '联系电话', w: 15.44 },
        { key: 'phone2',    text: '电话2',    w: 7.56 },
        { key: 'hireDate',  text: '入职日期', w: 19.11 },
        { key: 'remark',    text: '备注',     w: 6.11 }
    ];

    /**
     * 把学生数组转换为带年级/班级名称的行数据
     * @param {Array} students 学生数组
     * @param {Array} grades   年级数组
     * @param {Array} classes  班级数组
     * @returns {Array} 行对象数组（按表头 key 组装）
     */
    function buildStudentRows(students, grades, classes) {
        var gradeMap = {}, classMap = {};
        grades.forEach(function (g) { gradeMap[g.id] = g.name; });
        classes.forEach(function (c) { classMap[c.id] = c.name; });
        return students.map(function (s) {
            var row = {};
            STUDENT_HEADERS.forEach(function (h) {
                if (h.key === 'gradeName') {
                    row[h.key] = gradeMap[s.gradeId] || '';
                } else if (h.key === 'className') {
                    row[h.key] = classMap[s.classId] || '';
                } else if (h.key === 'boarderText') {
                    row[h.key] = s.boarder === '1' ? '住校' : (s.boarder === '0' ? '走读' : (s.boarder === '2' ? '胶农' : (s.boarder === '3' ? '走读+胶农' : (s.boarder === '4' ? '住校+胶农' : ''))));
                } else {
                    row[h.key] = (s[h.key] === undefined || s[h.key] === null) ? '' : s[h.key];
                }
            });
            return row;
        });
    }

    /**
     * 将行数据数组转换为 SheetJS 的 aoa（二维数组，含表头）
     * @param {Array} rows    行对象数组
     * @param {Array} headers 表头定义 [{key,text,w}]
     * @returns {Array} 二维数组
     */
    function rowsToAOA(rows, headers) {
        var aoa = [];
        // 表头行
        aoa.push(headers.map(function (h) { return h.text; }));
        // 数据行
        rows.forEach(function (r) {
            aoa.push(headers.map(function (h) { return r[h.key]; }));
        });
        return aoa;
    }

    /**
     * 为工作表设置列宽
     */
    function applyColWidths(ws, headers) {
        ws['!cols'] = headers.map(function (h) {
            return { wch: h.w || 12 };
        });
    }

    /**
     * 名册列宽：使用 wch（字符宽度），SheetJS/xlsx-js-style 标准属性
     */
    function applyRosterColWidths(ws, headers) {
        ws['!cols'] = (headers || ROSTER_STUDENT_HEADERS).map(function (h) {
            return { wch: h.w || 12 };
        });
    }

    /**
     * 设置打印 / 冻结首行
     */
    function applyViewSettings(ws) {
        ws['!freeze'] = { xSplit: '0', ySplit: '1', topLeftCell: 'A2', activePane: 'bottomLeft', state: 'frozen' };
    }

    /* ========== 单元格样式（表格线 + 字体 + 对齐 + 填充） ========== */
    var STYLE = {
        // 通用细线边框（上下左右四边，黑色实线 1pt）
        thinBorder: {
            top:    { style: 'thin', color: { rgb: '00000000' } },
            bottom: { style: 'thin', color: { rgb: '00000000' } },
            left:   { style: 'thin', color: { rgb: '00000000' } },
            right:  { style: 'thin', color: { rgb: '00000000' } }
        },
        // 表头单元格：加粗 + 浅灰蓝填充 + 水平居中 + 垂直居中
        header: {
            font: { bold: true, name: '等线', sz: 14, color: { rgb: '00333333' } },
            fill: { patternType: 'solid', fgColor: { rgb: '00D9E1F2' } },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: null // 稍后合并 thinBorder
        },
        // 普通数据单元格：垂直居中 + 水平（部分列居中，文本列左对齐，数值列居中）
        dataCenter: {
            font: { name: '等线', sz: 14 },
            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
            border: null
        },
        dataLeft: {
            font: { name: '等线', sz: 14 },
            alignment: { horizontal: 'left', vertical: 'center', wrapText: true },
            border: null
        }
    };
    // 合并边框
    STYLE.header.border     = STYLE.thinBorder;
    STYLE.dataCenter.border = STYLE.thinBorder;
    STYLE.dataLeft.border   = STYLE.thinBorder;

    // 学生字段哪些需要左对齐，其他默认居中
    var LEFT_ALIGN_FIELDS = { address: true, idCard: true, remark: true, guardianName: true };

    /**
     * 给整个工作表应用样式（表格边框、表头样式、对齐方式）
     * @param {object} ws      SheetJS 工作表对象
     * @param {Array} headers  表头定义（含 key），用于决定数据列对齐方式
     * @param {number} totalCols 总列数
     * @param {number} totalRows 总行数（含表头）
     */
    function applySheetStyles(ws, headers, totalCols, totalRows) {
        if (!XLSX || !XLSX.utils || !XLSX.utils.encode_cell) return;
        // 遍历所有单元格
        for (var r = 0; r < totalRows; r++) {
            for (var c = 0; c < totalCols; c++) {
                var addr = XLSX.utils.encode_cell({ r: r, c: c });
                if (!ws[addr]) {
                    // 确保空白单元格也创建以显示边框
                    ws[addr] = { v: '', t: 's' };
                }
                if (r === 0) {
                    ws[addr].s = STYLE.header;
                } else {
                    var hdr = headers[c];
                    // 决定对齐：LEFT_ALIGN_FIELDS 列表左对齐，其他居中
                    var leftAlign = hdr && hdr.key && LEFT_ALIGN_FIELDS[hdr.key];
                    ws[addr].s = leftAlign ? STYLE.dataLeft : STYLE.dataCenter;
                }
            }
        }
        // 设置默认行高（等线 14 号 → 25pt）
        ws['!rows'] = [{ hpt: 25 }];
        for (var ri = 1; ri < totalRows; ri++) ws['!rows'].push({ hpt: 25 });
    }

    /**
     * 统一导出样式（对齐「学杂费管理」导出口径）：
     *   R1 标题（等线 20 号红加粗居中）、R2 表头（等线 14 号加粗浅蓝底居中细黑边）、
     *   数据行（等线 14 号居中细黑边，末列左对齐）、合计行（14 号加粗）、
     *   落款：空行 → 签字行（14 号加粗左对齐无边框）→ 校名/日期（16 号加粗右对齐无边框）。
     *   冻结前两行（标题 + 表头），A4 横向按宽缩放，打印表头第 2 行。
     * @param {object} ws        SheetJS 工作表
     * @param {number} cols      总列数
     * @param {number} rowsN     总行数
     * @param {object} [opt]
     *   @param {number} [opt.sumRow=-1]         合计行索引（无合计则 -1）
     *   @param {number} [opt.sumLabelEnd=5]     合计行标签合并结束列（A:F → end=5）
     *   @param {boolean} [opt.hasFooter=true]   是否含落款（空行+签字+校名+日期，共4行）
     *   @param {number} [opt.sigColB=4]         「核实人员签字」起始列（E=4）
     *   @param {number} [opt.sigColBEnd=6]      「核实人员签字」结束列（G=6）
     *   @param {number[]} [opt.leftAlignCols]   需要左对齐的数据列（默认仅末列）
     */
    function applyStandardSheetStyle(ws, cols, rowsN, opt) {
        if (!XLSX || !XLSX.utils || !XLSX.utils.encode_cell) return;
        opt = opt || {};
        var sumRow = (opt.sumRow != null) ? opt.sumRow : -1;
        var sumLabelEnd = (opt.sumLabelEnd != null) ? opt.sumLabelEnd : 5;
        var hasFooter = (opt.hasFooter != null) ? opt.hasFooter : true;
        var sigColB = (opt.sigColB != null) ? opt.sigColB : 4;
        var sigColBEnd = (opt.sigColBEnd != null) ? opt.sigColBEnd : 6;
        var leftAlignCols = opt.leftAlignCols || null;
        var leftAlignRows = opt.leftAlignRows || null;

        var thin = {
            top:    { style: 'thin', color: { rgb: '00000000' } },
            bottom: { style: 'thin', color: { rgb: '00000000' } },
            left:   { style: 'thin', color: { rgb: '00000000' } },
            right:  { style: 'thin', color: { rgb: '00000000' } }
        };
        var center = { horizontal: 'center', vertical: 'center', wrapText: true };
        var left   = { horizontal: 'left',   vertical: 'center', wrapText: true };
        var stTitle = { font: { bold: true, name: '等线', sz: 20, color: { rgb: '00D32F2F' } }, alignment: center };
        var stHead  = { font: { bold: true, name: '等线', sz: 14 },
                         fill: { patternType: 'solid', fgColor: { rgb: '00D9E1F2' } },
                         alignment: center, border: thin };
        var stData  = { font: { name: '等线', sz: 14 }, alignment: center, border: thin };
        var stDataLeft = { font: { name: '等线', sz: 14 }, alignment: left, border: thin };

        var footStart = hasFooter ? rowsN - 4 : rowsN;   // 落款起始：空行索引
        for (var r = 0; r < rowsN; r++) {
            for (var c = 0; c < cols; c++) {
                var ad = XLSX.utils.encode_cell({ r: r, c: c });
                if (!ws[ad]) ws[ad] = { t: 's', v: '' };
                if (r === 0) {
                    ws[ad].s = stTitle;
                } else if (r === 1) {
                    ws[ad].s = stHead;
                } else if (r === sumRow) {
                    // 合计行：标签左对齐、数值居中，加粗并保留表格线
                    ws[ad].s = { font: { bold: true, name: '等线', sz: 14 },
                                  alignment: (c <= sumLabelEnd ? left : center), border: thin };
                } else if (r >= footStart) {
                    // 落款：空行不加样式；签字行 14 号加粗左对齐；校名/日期 16 号加粗右对齐
                    var isFoot = r >= rowsN - 2;
                    ws[ad].s = { font: { bold: true, name: '等线', sz: isFoot ? 16 : 14 },
                                  alignment: { horizontal: isFoot ? 'right' : 'left', vertical: 'center' } };
                } else {
                    var isLeft = leftAlignCols ? (leftAlignCols.indexOf(c) >= 0) : (c === cols - 1);
                    ws[ad].s = isLeft ? stDataLeft : stData;
                    if (c === 0 && leftAlignRows && leftAlignRows.indexOf(r) >= 0) {
                        ws[ad].s = stDataLeft;
                    }
                }
            }
        }
        ws['!rows'] = [];
        for (var hr = 0; hr < rowsN; hr++) {
            ws['!rows'].push({ hpt: hr === 0 ? 34 : (hr >= rowsN - 2 ? 28 : 25) });
        }
        ws['!freeze'] = { xSplit: '0', ySplit: '2', topLeftCell: 'A3', activePane: 'bottomLeft', state: 'frozen' };
        ws['!pageSetup'] = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
        ws['!printHeader'] = '2:2';
        ws['!margins'] = { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 };
    }

    /**
     * 为标准导出结构追加落款行（空行 → 签字行 → 校名 → 日期），并返回落款合并区。
     * @param {Array}  aoa       数据二维数组（会被追加 4 行）
     * @param {number} cols      总列数
     * @param {string} schoolName 校名
     * @param {object} [opt]
     *   @param {number} [opt.sigColB=4]     「核实人员签字」起始列
     *   @param {number} [opt.sigColBEnd=6] 「核实人员签字」结束列
     * @returns {object} { sigRow, schoolRow, dateRow, merges: [...] }
     */
    function appendFooterRows(aoa, cols, schoolName, opt) {
        opt = opt || {};
        var sigColB = (opt.sigColB != null) ? opt.sigColB : 4;
        var sigColBEnd = (opt.sigColBEnd != null) ? opt.sigColBEnd : 6;
        sigColB = Math.max(1, Math.min(sigColB, cols - 1));
        sigColBEnd = Math.max(sigColB, Math.min(sigColBEnd, cols - 1));
        var sigRow = aoa.length;
        aoa.push(new Array(cols).fill(''));   // 空行
        var sigR = new Array(cols).fill('');
        sigR[0] = '部门主管签字：';
        sigR[sigColB] = '核实人员签字：';
        aoa.push(sigR);
        var schoolRow = aoa.length;
        var sRow = new Array(cols).fill(''); sRow[0] = schoolName || '';
        aoa.push(sRow);
        var dateRow = aoa.length;
        var _now = new Date();
        var dRow = new Array(cols).fill('');
        dRow[0] = _now.getFullYear() + '年' + (_now.getMonth() + 1) + '月' + _now.getDate() + '日';
        aoa.push(dRow);
        var merges = [
            { s: { r: sigRow + 1, c: 0 }, e: { r: sigRow + 1, c: Math.max(0, sigColB - 1) } },
            { s: { r: sigRow + 1, c: sigColB }, e: { r: sigRow + 1, c: sigColBEnd } },
            { s: { r: schoolRow, c: 0 }, e: { r: schoolRow, c: cols - 1 } },
            { s: { r: dateRow, c: 0 }, e: { r: dateRow, c: cols - 1 } }
        ];
        return { sigRow: sigRow, schoolRow: schoolRow, dateRow: dateRow, merges: merges };
    }

    /**
     * -----------------------------------------------------------------
     * 导出 1：导出全校学生完整名册（单 Sheet）
     * -----------------------------------------------------------------
     * @param {Array} students 全校学生数组
     * @param {Array} grades   年级数组
     * @param {Array} classes  班级数组
     * @param {string} fileName 文件名（可选，默认 学生名册_日期.xlsx）
     * @returns {Promise<boolean>}
     */
    async function exportAllStudents(students, grades, classes, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        var rows = buildStudentRows(students || [], grades || [], classes || []);
        var aoa = rowsToAOA(rows, STUDENT_HEADERS);
        var ws = XLSX.utils.aoa_to_sheet(aoa);
        applyColWidths(ws, STUDENT_HEADERS);
        applyViewSettings(ws);
        applySheetStyles(ws, STUDENT_HEADERS, STUDENT_HEADERS.length, aoa.length);

        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '学生名册');

        fileName = fileName || makeFileName('', '学生名册', '导出');
        // bookType=xlsx 默认 UTF-8，中文不会乱码
        var wbout = await writeWbAsync(wb);
        var blob = new Blob([wbout], { type: 'application/octet-stream' });
        return global.SJ.FileSaver.save(blob, fileName);
    }

    /**
     * -----------------------------------------------------------------
     * 导出 2：按年级/班级筛选后局部导出（多 Sheet 拉分：按班级拆分）
     * -----------------------------------------------------------------
     * @param {Array} students 全校学生数组（工具内部会自动筛选）
     * @param {Array} grades   年级数组
     * @param {Array} classes  班级数组
     * @param {object} filter  { gradeId?: string, classId?: string }
     *                        只传 gradeId：导出该年级所有班级（按班级拆分多Sheet）
     *                        传 classId：导出该班级单 Sheet
     *                        都不传：等同于导出全部
     * @param {string} fileName 文件名（可选）
     * @returns {Promise<boolean>}
     */
    async function exportStudentsByFilter(students, grades, classes, filter, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        filter = filter || {};

        // 先按班级分组（便于多Sheet拆分）
        var classMap = {};
        classes.forEach(function (c) { classMap[c.id] = c; });

        var wb = XLSX.utils.book_new();
        var gradeName = '';
        if (filter.gradeId) {
            var g = grades.filter(function (x) { return x.id === filter.gradeId; })[0];
            gradeName = g ? g.name : '';
        }

        // 确定要导出的班级列表
        var targetClasses;
        if (filter.classId) {
            targetClasses = classes.filter(function (c) { return c.id === filter.classId; });
        } else if (filter.gradeId) {
            targetClasses = classes.filter(function (c) { return c.gradeId === filter.gradeId; });
        } else {
            targetClasses = classes.slice();
        }

        if (targetClasses.length === 0) {
            // 没有班级，导出空名册单Sheet
            var emptyAoa = rowsToAOA([], STUDENT_HEADERS);
            var emptyWs = XLSX.utils.aoa_to_sheet(emptyAoa);
            applyColWidths(emptyWs, STUDENT_HEADERS);
            applySheetStyles(emptyWs, STUDENT_HEADERS, STUDENT_HEADERS.length, emptyAoa.length);
            XLSX.utils.book_append_sheet(wb, emptyWs, '学生名册');
        } else {
            targetClasses.forEach(function (cls) {
                var subStudents = students.filter(function (s) { return s.classId === cls.id; });
                var rows = buildStudentRows(subStudents, grades, classes);
                var aoa = rowsToAOA(rows, STUDENT_HEADERS);
                var ws = XLSX.utils.aoa_to_sheet(aoa);
                applyColWidths(ws, STUDENT_HEADERS);
                applyViewSettings(ws);
                applySheetStyles(ws, STUDENT_HEADERS, STUDENT_HEADERS.length, aoa.length);
                // Sheet 名最长 31 字符，去除非法字符
                var sheetName = sanitizeSheetName(cls.name + '(' + subStudents.length + '人)');
                XLSX.utils.book_append_sheet(wb, ws, sheetName);
            });
        }

        // 默认文件名
        if (!fileName) {
            if (filter.classId) {
                var tc = targetClasses[0];
                fileName = makeFileName('', (tc ? tc.name : '班级') + '名册', '导出');
            } else if (filter.gradeId) {
                fileName = makeFileName('', (gradeName || '年级') + '名册', '导出');
            } else {
                fileName = makeFileName('', '学生名册', '导出');
            }
        }

        var wbout = await writeWbAsync(wb);
        var blob = new Blob([wbout], { type: 'application/octet-stream' });
        return global.SJ.FileSaver.save(blob, fileName);
    }

    /**
     * -----------------------------------------------------------------
     * 导出 3：教职工名册工作表构建（名册导出与教师简历导出共用）
     * -----------------------------------------------------------------
     */
    function buildTeacherRosterSheet(teachers, opts) {
        opts = opts || {};

        var HEADERS = [{ key: '_idx', text: '序号', w: 6.11 }].concat(TEACHER_HEADERS);
        var COLS = HEADERS.length;
        var RED = '00D32F2F';
        var RED_LINE = '00C62828';
        var RED_BG = '00FFEBEE';

        var rows = (teachers || []).map(function (t, i) {
            var row = { _idx: i + 1 };
            TEACHER_HEADERS.forEach(function (h) {
                var val;
                if (h.key === 'position') {
                    val = [t.position, t.jobTitle].filter(function (x) { return x; }).join('、');
                } else if (h.key === 'staffCat') {
                    val = (SJ.Utils && SJ.Utils.staffCatName) ? SJ.Utils.staffCatName(t) : (t.staffCat || '');
                } else if (h.key === 'remark') {
                    val = ((t.remark === undefined || t.remark === null) ? '' : t.remark) + (t.resign ? '（离职）' : '');
                } else {
                    val = (t[h.key] === undefined || t[h.key] === null) ? '' : t[h.key];
                }
                if (h.key === 'hireDate' || h.key === 'birthday') val = formatDateCN(val);
                row[h.key] = val;
            });
            return row;
        });

        // 构建 AOA：R1 标题、R2 表头、数据行、落款行
        var aoa = [];
        var now = new Date();
        var dateStr = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日';
        var schoolName = SJ.SCHOOL && SJ.SCHOOL.nameCN ? SJ.SCHOOL.nameCN : '';
        // 标题拼装（与文件名规范一致）：学年 + 校名 + 学期 + 范围 + 教职工名册
        var titleParts = [];
        if (opts.academicYear) titleParts.push(String(opts.academicYear).replace(/—/g, '-') + '学年');
        if (schoolName) titleParts.push(schoolName);
        if (opts.termLabel) titleParts.push(opts.termLabel);
        if (opts.scopeLabel) titleParts.push(opts.scopeLabel);
        titleParts.push('教职工名册');
        aoa.push([titleParts.join('')]);
        aoa.push(HEADERS.map(function (h) { return h.text; }));
        rows.forEach(function (r) {
            var arr = new Array(COLS).fill('');
            HEADERS.forEach(function (h, i) { arr[i] = r[h.key] !== undefined ? r[h.key] : ''; });
            aoa.push(arr);
        });
        aoa.push(new Array(COLS).fill(schoolName));
        aoa.push(new Array(COLS).fill(dateStr));

        var ws = XLSX.utils.aoa_to_sheet(aoa);

        // 合并单元格
        var dataEnd = rows.length + 1; // 最后一行数据（0-based：1 + rows.length）
        var merges = [
            { s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } },           // 标题
            { s: { r: dataEnd + 1, c: 0 }, e: { r: dataEnd + 1, c: COLS - 1 } }, // 校名
            { s: { r: dataEnd + 2, c: 0 }, e: { r: dataEnd + 2, c: COLS - 1 } }  // 日期
        ];
        ws['!merges'] = merges;

        // 清除合并区域内非起始单元格
        merges.forEach(function (merge) {
            for (var mr = merge.s.r; mr <= merge.e.r; mr++) {
                for (var mc = merge.s.c; mc <= merge.e.c; mc++) {
                    if (mr !== merge.s.r || mc !== merge.s.c) {
                        ws[XLSX.utils.encode_cell({ r: mr, c: mc })] = { v: '', t: 's' };
                    }
                }
            }
        });

        // 样式（与学生名册同规范）
        var LEFT_ALIGN_FIELDS_LOCAL = { address: true, idCard: true, remark: true };
        for (var r = 0; r < aoa.length; r++) {
            for (var c = 0; c < COLS; c++) {
                var addr = XLSX.utils.encode_cell({ r: r, c: c });
                if (!ws[addr]) ws[addr] = { v: '', t: 's' };
                var cell = ws[addr];
                if (r === 0) {
                    // 标题：20 号 等线 加粗 红色
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 20, color: { rgb: RED } },
                        alignment: { horizontal: 'center', vertical: 'center', wrapText: true }
                    };
                } else if (r >= aoa.length - 2) {
                    // 落款：16 号 等线 加粗 右对齐
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 16 },
                        alignment: { horizontal: 'right', vertical: 'center' }
                    };
                } else if (r === 1) {
                    // 表头：14 号 等线 加粗 居中
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 14 },
                        fill: { patternType: 'solid', fgColor: { rgb: '00D9E1F2' } },
                        alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                        border: STYLE.thinBorder
                    };
                } else {
                    // 数据行：14 号 等线，离职标记行加红底红字
                    var isResign = (HEADERS[c] && HEADERS[c].key === 'remark' &&
                                    String(ws[addr].v || '').indexOf('（离职）') >= 0);
                    var leftAlign = HEADERS[c] && LEFT_ALIGN_FIELDS_LOCAL[HEADERS[c].key];
                    if (isResign) {
                        cell.s = {
                            font: { name: '等线', sz: 14, color: { rgb: RED_LINE } },
                            fill: { patternType: 'solid', fgColor: { rgb: RED_BG } },
                            alignment: { horizontal: leftAlign ? 'left' : 'center', vertical: 'center', wrapText: true },
                            border: STYLE.thinBorder
                        };
                    } else {
                        cell.s = {
                            font: { name: '等线', sz: 14 },
                            alignment: { horizontal: leftAlign ? 'left' : 'center', vertical: 'center', wrapText: true },
                            border: STYLE.thinBorder
                        };
                    }
                }
            }
        }

        // 行高
        ws['!rows'] = [];
        ws['!rows'][0] = { hpt: 34 };                 // 标题 20 号
        ws['!rows'][1] = { hpt: 25 };                 // 表头 14 号
        for (var ri = 2; ri < aoa.length - 2; ri++) ws['!rows'][ri] = { hpt: 25 };
        ws['!rows'][aoa.length - 2] = { hpt: 28 };    // 落款校名 16 号
        ws['!rows'][aoa.length - 1] = { hpt: 28 };    // 落款日期 16 号

        applyRosterColWidths(ws, HEADERS);
        ws['!freeze'] = { xSplit: '0', ySplit: '2', topLeftCell: 'A3', activePane: 'bottomLeft', state: 'frozen' };
        ws['!pageSetup'] = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
        ws['!printHeader'] = '4:4';
        ws['!margins'] = { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 };

        return ws;
    }

    // 教职工模板的名册工作表：仅标题 + 表头 + 空白填写行（无落款）
    function buildTeacherRosterTemplateSheet(opts) {
        opts = opts || {};
        var headers = ['序号'].concat(TEACHER_HEADERS.map(function (h) { return h.text; }));
        var COLS = headers.length;
        var schoolName = (SJ.SCHOOL && SJ.SCHOOL.nameCN) || '';
        // 标题（与文件名规范一致）：学年 + 校名 + 学期 + 教职工名册
        var aoa = [
            [buildExportTitle(opts.term, '教职工名册')],
            headers.slice()
        ];
        // 预留 25 行带边框的空行，方便直接填写
        for (var i = 0; i < 25; i++) {
            aoa.push(new Array(COLS).fill(''));
        }
        var ws = XLSX.utils.aoa_to_sheet(aoa);
        // 列宽与「导出教职工名册」保持一致，模板填好后直接能打印
        ws['!cols'] = [{ wch: 10 }].concat(TEACHER_HEADERS.map(function (h) { return { wch: h.w || 12 }; }));
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }];
        ws['!freeze'] = { xSplit: '0', ySplit: '2', topLeftCell: 'A3', activePane: 'bottomLeft', state: 'frozen' };
        ws['!rows'] = [{ hpt: 30 }, { hpt: 25 }];
        for (var ri = 2; ri < aoa.length; ri++) ws['!rows'][ri] = { hpt: 25 };
        applyStandardSheetStyle(ws, COLS, aoa.length, { hasFooter: false });
        return ws;
    }

    async function exportTeachers(teachers, fileName, opts) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, buildTeacherRosterSheet(teachers, opts), '教职工名册');
        fileName = fileName || makeFileName('', '教职工名册', '导出');
        var wbout = await writeWbAsync(wb);
        var blob = new Blob([wbout], { type: 'application/octet-stream' });
        return global.SJ.FileSaver.save(blob, fileName);
    }

    /**
     * -----------------------------------------------------------------
     * 教职工个人简历 Excel 导出 / 导入（含证件照）
     * 导出：第 1 个工作表「教职工名册」，之后每位教师一张「序号_姓名」简历表
     * 导入：解析简历表（照片、学历学位、岗位信息、履历）
     * -----------------------------------------------------------------
     */
    /**
     * 按 EXIF 方向重绘证件照：Excel / WPS 不识别 EXIF Orientation，
     * 手机拍的竖图（像素横向 + EXIF=6）直接嵌进去会横过来（旋转 90°）。
     * 这里用 canvas 按显示方向重绘成普通 JPEG（无 EXIF），嵌入后就正了。
     * 返回 Promise<dataURL>：失败时原样返回。
     */
    function normalizePhotoOrientation(dataUrl) {
        var src = String(dataUrl || '');
        if (src.indexOf('data:image/') !== 0) return Promise.resolve(src);
        if (typeof document === 'undefined' || typeof Image === 'undefined') return Promise.resolve(src);
        return new Promise(function (resolve) {
            var img = new Image();
            img.onload = function () {
                try {
                    var w = img.naturalWidth, h = img.naturalHeight;
                    if (!w || !h) { resolve(src); return; }
                    // 证件照在表格里只有几厘米，超清原图（如 6000x4000）没必要，缩到最长边 1200px
                    var MAX = 1200;
                    var scale = Math.min(1, MAX / Math.max(w, h));
                    var cw = Math.max(1, Math.round(w * scale));
                    var ch = Math.max(1, Math.round(h * scale));
                    var canvas = document.createElement('canvas');
                    canvas.width = cw;
                    canvas.height = ch;
                    var ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, cw, ch);
                    ctx.drawImage(img, 0, 0, cw, ch);
                    resolve(canvas.toDataURL('image/jpeg', 0.92));
                } catch (e) {
                    resolve(src);
                }
            };
            img.onerror = function () { resolve(src); };
            img.src = src;
        });
    }

    function parsePhotoDataUrl(dataUrl) {
        var match = /^data:image\/(png|jpeg|jpg);base64,([\s\S]+)$/.exec(String(dataUrl || ''));
        if (!match) return null;
        var ext = match[1] === 'png' ? 'png' : 'jpeg';
        try {
            var binary = atob(match[2]);
            var bytes = new Uint8Array(binary.length);
            for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return { ext: ext, contentType: ext === 'png' ? 'image/png' : 'image/jpeg', bytes: bytes };
        } catch (error) {
            console.error('[ExcelExport] 照片解析失败:', error);
            return null;
        }
    }

    function buildPhotoDrawingXml(anchorCol, anchorRow, rowSpan) {
        var col = (anchorCol === undefined || anchorCol === null) ? 12 : anchorCol;
        var row = (anchorRow === undefined || anchorRow === null) ? 2 : anchorRow;
        var span = (rowSpan === undefined || rowSpan === null) ? 4 : rowSpan;
        // 用 twoCellAnchor 锚定到「照片」合并单元格的四条边，
        // 图片尺寸跟着格子走，不会像 oneCellAnchor 固定 EMU 那样压出表格外。
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<xdr:drawing xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
            '<xdr:twoCellAnchor>' +
            '<xdr:from><xdr:col>' + col + '</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>' + row + '</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
            '<xdr:to><xdr:col>' + (col + 1) + '</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>' + (row + span) + '</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
            '<xdr:pic>' +
            '<xdr:nvPicPr><xdr:cNvPr id="2" name="照片"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
            '<xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
            '<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="' + (span * 350000) + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>' +
            '</xdr:pic><xdr:clientData/></xdr:twoCellAnchor></xdr:drawing>';
    }

    function buildPhotoDrawingRels(mediaName) {
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/' + mediaName + '"/>' +
            '</Relationships>';
    }

    function nextRelationshipId(relsXml) {
        if (!relsXml) return 'rId1';
        var max = 0;
        var re = /Id="rId(\d+)"/g;
        var match;
        while ((match = re.exec(relsXml))) max = Math.max(max, Number(match[1]));
        return 'rId' + (max + 1);
    }

    /**
     * 把教师证件照写入 xlsx（锚定在简历表 M3:M6 合并区）
     * @param {Uint8Array|ArrayBuffer} output XLSX.write 的 array 输出
     * @param {Array} entries [{ sheetIndex, photo }]，sheetIndex 从 1 开始
     */
    function embedTeacherPhotos(output, entries) {
        var zipLib = global.JSZip || (typeof JSZip !== 'undefined' ? JSZip : null);
        var candidates = (entries || []).filter(function (entry) { return entry && entry.photo; });
        if (!candidates.length || !zipLib) return Promise.resolve(output);
        // 先按显示方向重绘一遍（去 EXIF），否则竖版证件照在 Excel/WPS 里会变成横的
        return Promise.all(candidates.map(function (entry) {
            return normalizePhotoOrientation(entry.photo).then(function (url) {
                entry.image = parsePhotoDataUrl(url);
                return entry;
            });
        })).then(function (prepared) {
            var photos = prepared.filter(function (entry) { return !!entry.image; });
            if (!photos.length) return output;
            return zipLib.loadAsync(output).then(function (zip) {
            var drawingIndex = 0;
            var mediaIndex = 0;
            Object.keys(zip.files).forEach(function (name) {
                var drawingMatch = /^xl\/drawings\/drawing(\d+)\.xml$/.exec(name);
                if (drawingMatch) drawingIndex = Math.max(drawingIndex, Number(drawingMatch[1]));
                var mediaMatch = /^xl\/media\/image(\d+)\./.exec(name);
                if (mediaMatch) mediaIndex = Math.max(mediaIndex, Number(mediaMatch[1]));
            });
            photos.forEach(function (photo, index) {
                photo.drawingName = 'drawing' + (drawingIndex + index + 1) + '.xml';
                photo.mediaName = 'image' + (mediaIndex + index + 1) + '.' + photo.image.ext;
                photo.sheetPath = 'xl/worksheets/sheet' + photo.sheetIndex + '.xml';
                photo.relsPath = 'xl/worksheets/_rels/sheet' + photo.sheetIndex + '.xml.rels';
            });
            var typesFile = zip.file('[Content_Types].xml');
            return Promise.all([
                typesFile ? typesFile.async('string') : Promise.resolve(''),
                Promise.all(photos.map(function (photo) {
                    return Promise.all([
                        zip.file(photo.sheetPath).async('string'),
                        zip.file(photo.relsPath) ? zip.file(photo.relsPath).async('string') : Promise.resolve(null)
                    ]);
                }))
            ]).then(function (result) {
                var typesXml = result[0];
                var additions = '';
                var addedDefaults = {};
                photos.forEach(function (photo, index) {
                    var sheetXml = result[1][index][0];
                    var relsXml = result[1][index][1];
                    var relId = nextRelationshipId(relsXml);
                    var relationship = '<Relationship Id="' + relId + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/' + photo.drawingName + '"/>';
                    var newRels = relsXml
                        ? relsXml.replace('</Relationships>', relationship + '</Relationships>')
                        : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + relationship + '</Relationships>';
                    if (!/xmlns:r=/.test(sheetXml)) {
                        sheetXml = sheetXml.replace('<worksheet ', '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ');
                    }
                    var newSheetXml = sheetXml.replace('</worksheet>', '<drawing r:id="' + relId + '"/></worksheet>');
                    zip.file(photo.sheetPath, newSheetXml);
                    zip.file(photo.relsPath, newRels);
                    zip.file('xl/drawings/' + photo.drawingName, buildPhotoDrawingXml(photo.anchorCol, photo.anchorRow, photo.rowSpan));
                    zip.file('xl/drawings/_rels/' + photo.drawingName + '.rels', buildPhotoDrawingRels(photo.mediaName));
                    zip.file('xl/media/' + photo.mediaName, photo.image.bytes, { binary: true });
                    if (!addedDefaults[photo.image.ext] && !new RegExp('<Default Extension="' + photo.image.ext + '"', 'i').test(typesXml)) {
                        addedDefaults[photo.image.ext] = photo.image.contentType;
                        additions += '<Default Extension="' + photo.image.ext + '" ContentType="' + photo.image.contentType + '"/>';
                    }
                    additions += '<Override PartName="/xl/drawings/' + photo.drawingName + '" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>';
                });
                if (typesXml && additions) zip.file('[Content_Types].xml', typesXml.replace('</Types>', additions + '</Types>'));
                return zip.generateAsync({ type: 'uint8array' });
            });
            });
        });
    }

    /**
     * 教职工简历导出。支持两种调用方式：
     *   exportTeacherProfileExcel(teachersArray, opts)
     *   exportTeacherProfileExcel(opts)   // opts.teachers / opts.teacher
     * opts.mode：
     *   'roster_split'  第 1 表教职工名册 + 每位教师一张简历表（默认用于名册页）
     *   'split'         每位教师一张简历表
     *   'combined'      全体教师合并到一张简历表
     * opts.resumesMap  { 教师id: [履历...] }
     * opts.fileName    文件名（默认 makeFileName 生成）
     */
    async function exportTeacherProfileExcel(teachersOrOpts, maybeOpts) {
        if (!XLSX) {
            console.error('[ExcelExport] 未检测到 xlsx 库');
            return Promise.resolve(false);
        }
        var opts = {};
        var teacherList = [];
        if (Array.isArray(teachersOrOpts)) {
            teacherList = teachersOrOpts;
            opts = maybeOpts || {};
        } else {
            opts = teachersOrOpts || {};
            if (Array.isArray(opts.teachers)) teacherList = opts.teachers;
            else if (opts.teacher) teacherList = [opts.teacher];
        }
        var mode = (opts.mode === 'split' || opts.mode === 'roster_split' || opts.mode === 'roster_only' || opts.mode === 'template') ? opts.mode : 'combined';
        // 模板模式不依赖现有教师数据，可为空
        if (!teacherList.length && mode !== 'template') return Promise.resolve(false);

        var resumesMap = opts.resumesMap || {};
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';

        function text(value) {
            return value === undefined || value === null ? '' : value;
        }
        function dateRange(r) {
            var start = text(r.startDate), end = text(r.endDate);
            return start + (end ? (start ? ' 至 ' : '') + end : '');
        }
        function emptyData() {
            return { aoa: [], types: [], cellTypes: [], merges: [], blocks: [] };
        }
        function appendProfileRow(data, values, type, spans, cellTypes) {
            var rowIndex = data.aoa.length;
            data.aoa.push(values);
            data.types.push(type);
            data.cellTypes.push(cellTypes || {});
            (spans || []).forEach(function (span) {
                data.merges.push({
                    s: { r: rowIndex, c: span[0] },
                    e: { r: rowIndex + (span[2] || 0), c: span[1] }
                });
            });
        }
        function appendTeacherProfile(data, currentTeacher, sections) {
            var tableStart = data.aoa.length + 1;
            function row(values, type, spans, cellTypes) {
                appendProfileRow(data, values, type, spans, cellTypes);
            }
            function section(value) {
                row([value, '', '', '', '', '', '', '', '', '', '', '', ''], 'section', [[0, 12]]);
            }
            function recordBlock(sectionData, kind) {
                var startRow = data.aoa.length;
                var dataRowCount = Math.max(3, sectionData.rows.length);
                var configs = {
                    work: {
                        header: [sectionData.name, '起止时间', '', '', '工作单位', '', '', '', '职务/岗位', '', '', '备    注', ''],
                        spans: [[1, 3], [4, 7], [8, 10], [11, 12]],
                        types: { 0: 'recordLabel', 1: 'recordHeader', 4: 'recordHeader', 8: 'recordHeader', 11: 'recordHeader' },
                        values: function (r) { return ['', r[0], '', '', r[1], '', '', '', r[2], '', '', r[3], '']; }
                    },
                    training: {
                        header: [sectionData.name, '培训/进修项目', '', '', '', '培训单位', '', '培训时间', '', '', '证书/考核情况', '', ''],
                        spans: [[1, 4], [5, 6], [7, 9], [10, 12]],
                        types: { 0: 'recordLabel', 1: 'recordHeader', 5: 'recordHeader', 7: 'recordHeader', 10: 'recordHeader' },
                        values: function (r) { return ['', r[0], '', '', '', r[1], '', r[2], '', '', r[3], '', '']; }
                    },
                    honor: {
                        header: [sectionData.name, '荣誉/奖项名称', '', '', '', '', '授予单位', '', '', '', '级 别', '', '获奖时间'],
                        spans: [[1, 5], [6, 9], [10, 11]],
                        types: { 0: 'recordLabel', 1: 'recordHeader', 6: 'recordHeader', 10: 'recordHeader' },
                        values: function (r) { return ['', r[0], '', '', '', '', r[1], '', '', '', r[2], '', r[3]]; }
                    }
                };
                var config = configs[kind];
                var headerSpans = config.spans.concat([[0, 0, dataRowCount]]);
                row(config.header, 'record', headerSpans, config.types);
                for (var i = 0; i < dataRowCount; i++) {
                    row(config.values(sectionData.rows[i] || ['', '', '', '']), 'record', config.spans);
                }
            }

            row([buildExportTitle(opts.term, '在职教师个人简历表'), '', '', '', '', '', '', '', '', '', '', '', ''], 'title', [[0, 12]]);
            section('基本信息');
            row(['姓    名', '', text(currentTeacher.name), '', '性    别', '', text(currentTeacher.gender), '出生日期', '', text(currentTeacher.birthday), '', '', '照片'], 'body', [[0, 1], [2, 3], [4, 5], [7, 8], [9, 11], [12, 12, 3]], { 0: 'label', 4: 'label', 7: 'label', 12: 'label' });
            row(['民    族', '', text(currentTeacher.ethnicity), '', '政治面貌', '', text(currentTeacher.politicalStatus), '入伍(党、团)时间', '', text(currentTeacher.militaryDate), '', '', ''], 'body', [[0, 1], [2, 3], [4, 5], [7, 8], [9, 11]], { 0: 'label', 4: 'label', 7: 'label' });
            row(['籍    贯', '', text(currentTeacher.nativePlace), '', '身份证号', '', text(currentTeacher.idCard), '', '婚姻状况', '', text(currentTeacher.maritalStatus), '', ''], 'body', [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9], [10, 11]], { 0: 'label', 4: 'label', 8: 'label' });
            row(['现 住 址', '', text(currentTeacher.address), '', '', '', '', '联系电话', '', [currentTeacher.phone, currentTeacher.phone2].filter(function (x) { return x; }).join(' / '), '', '', ''], 'body', [[0, 1], [2, 6], [7, 8], [9, 11]], { 0: 'label', 7: 'label' });

            section('学历学位信息');
            row(['最高学历', '', text(currentTeacher.highestEducation || currentTeacher.education), '', '最高学位', '', text(currentTeacher.highestDegree || currentTeacher.degree), '毕业院校', '', text(currentTeacher.graduateSchool), '', '', ''], 'body', [[0, 1], [2, 3], [4, 5], [7, 8], [9, 12]], { 0: 'label', 4: 'label', 7: 'label' });
            row(['毕业时间', '', text(currentTeacher.graduationDate), '', '所学专业', '', text(currentTeacher.major), '', '', '', '', '', ''], 'body', [[0, 1], [2, 3], [4, 5], [6, 12]], { 0: 'label', 4: 'label' });

            section('工作与岗位信息');
            row(['参加工作\n年    月', '', text(currentTeacher.workStartDate), '', '任职年月', '', text(currentTeacher.appointmentDate || currentTeacher.hireDate), '任教学科', '', text(currentTeacher.teachingSubject || currentTeacher.subject), '', '', ''], 'body', [[0, 1], [2, 3], [4, 5], [7, 8], [9, 12]], { 0: 'label', 4: 'label', 7: 'label' });
            row(['职    务', '', text(currentTeacher.position), '', '兼任职务', '', text(currentTeacher.concurrentPosition), '任教学段', '', text(currentTeacher.teachingStage), '', '', ''], 'body', [[0, 1], [2, 3], [4, 5], [7, 8], [9, 12]], { 0: 'label', 4: 'label', 7: 'label' });
            row(['教    龄', '', text(currentTeacher.teachingAge), '', '月    薪', '', text(currentTeacher.salary), '公派/军籍/外聘', '', '', '', text(currentTeacher.employmentType), ''], 'body', [[0, 1], [2, 3], [4, 5], [7, 10], [11, 12]], { 0: 'label', 4: 'label', 7: 'label' });

            section('其他信息');
            recordBlock(sections.recordSections[0], 'work');
            recordBlock(sections.recordSections[1], 'training');
            recordBlock(sections.recordSections[2], 'honor');
            data.blocks.push({ start: tableStart, end: data.aoa.length - 1 });
        }
        function makeSheet(data) {
            var ws = XLSX.utils.aoa_to_sheet(data.aoa);
            var widths = [4.5, 4.67, 8, 2.67, 8, 2.17, 12, 8, 10.83, 6.5, 2.83, 3.5, 14.33];
            ws['!merges'] = data.merges;
            ws['!cols'] = widths.map(function (width) { return { wch: width }; });
            ws['!rows'] = data.types.map(function (type) { return { hpt: type === 'title' ? 41 : 28 }; });
            ws['!views'] = [{ zoomScale: 85, zoomScaleNormal: 85 }];
            ws['!margins'] = { left: 0.75, right: 0.75, top: 1, bottom: 1, header: 0.5, footer: 0.5 };
            var range = XLSX.utils.decode_range(ws['!ref']);
            for (var r = range.s.r; r <= range.e.r; r++) {
                var rowType = data.types[r] || 'body';
                var block = data.blocks.filter(function (item) { return r >= item.start && r <= item.end; })[0];
                for (var c = range.s.c; c <= range.e.c; c++) {
                    var address = XLSX.utils.encode_cell({ r: r, c: c });
                    if (!ws[address]) ws[address] = { t: 's', v: '' };
                    var type = (data.cellTypes[r] && data.cellTypes[r][c]) || rowType;
                    var font = { name: '等线', sz: 11 };
                    if (type === 'title') font = { name: '等线', sz: 18, bold: true };
                    if (type === 'section') font = { name: '等线', sz: 13, bold: true };
                    if (type === 'label' || type === 'recordLabel' || type === 'recordHeader') font.bold = true;
                    var border;
                    if (rowType !== 'title') {
                        border = {
                            top: { style: rowType === 'section' || (block && r === block.start) ? 'medium' : 'thin' },
                            bottom: { style: rowType === 'section' || (block && r === block.end) ? 'medium' : 'thin' },
                            left: { style: rowType === 'section' || (block && c === 0) ? 'medium' : 'thin' },
                            right: { style: rowType === 'section' || (block && c === 12) ? 'medium' : 'thin' }
                        };
                    }
                    ws[address].s = {
                        font: font,
                        alignment: {
                            horizontal: 'center',
                            vertical: 'center',
                            wrapText: rowType !== 'title',
                            textRotation: type === 'recordLabel' ? 255 : 0
                        },
                        border: border,
                        fill: rowType === 'section' ? { patternType: 'solid', fgColor: { rgb: 'FFACB9CA' } } : undefined
                    };
                }
            }
            return ws;
        }

        function buildSections(currentTeacher, resumes) {
            var trainingList = resumes.filter(function (r) { return /培训|进修/.test(r.type || ''); });
            var honorList = resumes.filter(function (r) { return /荣誉|奖励|获奖|奖项/.test(r.type || ''); });
            var workList = resumes.filter(function (r) {
                return trainingList.indexOf(r) === -1 && honorList.indexOf(r) === -1;
            });
            var recordSections = [
                { name: '工作经历', rows: workList.map(function (r) {
                    return [dateRange(r), text(r.org), text(r.title), text(r.remark)];
                }) },
                { name: '培训进修记录', rows: trainingList.map(function (r) {
                    return [text(r.title), text(r.org), dateRange(r), text(r.certificate || r.assessment || r.remark)];
                }) },
                { name: '所获荣誉', rows: honorList.map(function (r) {
                    return [text(r.title || r.remark), text(r.org), text(r.level), text(r.awardDate || r.startDate)];
                }) }
            ];
            return { recordSections: recordSections };
        }

        try {
            var wb = XLSX.utils.book_new();
            var photoEntries = [];
            if (mode === 'template') {
                // 模板：一张空白名册 + 一张空白个人简历表（供填写后复制使用）
                XLSX.utils.book_append_sheet(wb, buildTeacherRosterTemplateSheet(opts), '教职工名册');
                var sampleData = emptyData();
                appendTeacherProfile(sampleData, {}, buildSections({}, []));
                XLSX.utils.book_append_sheet(wb, makeSheet(sampleData), '个人简历');
            } else if (mode === 'roster_only') {
                // 只导出教职工名册一张表，不带任何个人简历
                XLSX.utils.book_append_sheet(wb, buildTeacherRosterSheet(teacherList, {
                    academicYear: opts.academicYear, termLabel: opts.termLabel, scopeLabel: opts.scopeLabel
                }), '教职工名册');
            } else if (mode === 'roster_split') {
                XLSX.utils.book_append_sheet(wb, buildTeacherRosterSheet(teacherList, {
                    academicYear: opts.academicYear, termLabel: opts.termLabel, scopeLabel: opts.scopeLabel
                }), '教职工名册');
                teacherList.forEach(function (currentTeacher, index) {
                    var currentResumes = resumesMap[currentTeacher.id] || [];
                    var data = emptyData();
                    appendTeacherProfile(data, currentTeacher, buildSections(currentTeacher, currentResumes));
                    XLSX.utils.book_append_sheet(wb, makeSheet(data), sanitizeSheetName((index + 1) + '_' + (currentTeacher.name || '教职工')));
                    photoEntries.push({ sheetIndex: index + 2, photo: currentTeacher.photo });
                });
            } else if (mode === 'combined') {
                var combined = emptyData();
                teacherList.forEach(function (currentTeacher) {
                    var currentResumes = teacherList.length === 1 ? (opts.resumes || resumesMap[currentTeacher.id] || []) : (resumesMap[currentTeacher.id] || []);
                    appendTeacherProfile(combined, currentTeacher, buildSections(currentTeacher, currentResumes));
                });
                XLSX.utils.book_append_sheet(wb, makeSheet(combined), '教职工信息');
            } else {
                teacherList.forEach(function (currentTeacher, index) {
                    var currentResumes = teacherList.length === 1 ? (opts.resumes || resumesMap[currentTeacher.id] || []) : (resumesMap[currentTeacher.id] || []);
                    var data = emptyData();
                    appendTeacherProfile(data, currentTeacher, buildSections(currentTeacher, currentResumes));
                    XLSX.utils.book_append_sheet(wb, makeSheet(data), sanitizeSheetName((index + 1) + '_' + (currentTeacher.name || '教职工')));
                    photoEntries.push({ sheetIndex: index + 1, photo: currentTeacher.photo });
                });
            }
            var fileName = opts.fileName || makeFileName(opts.term || '', '教职工信息', mode === 'combined' ? '综合' : '分工作表');
            var wbout = await writeWbAsync(wb);
            return embedTeacherPhotos(wbout, photoEntries).then(function (output) {
                var blob = new Blob([output], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                return global.SJ.FileSaver.save(blob, fileName);
            }).catch(function (error) {
                console.error('[ExcelExport] 保存教师简历失败:', error);
                return false;
            });
        } catch (error) {
            console.error('[ExcelExport] 生成教师简历失败:', error);
            return Promise.resolve(false);
        }
    }

    /**
     * 解析 Excel 中的教师个人简历表（与 exportTeacherProfileExcel 的模板对应）
     * @param {File|Object} input  上传的 File/Blob，或已读取的 SheetJS workbook
     * @param {Function} cb  cb(err, list)，list: [{ teacherNo, name, photo, fields, education, degree, position, resumes }]
     */
    function readTeacherProfiles(input, cb) {
        cb = cb || function () {};
        if (!XLSX) { cb('未检测到 SheetJS(xlsx) 库'); return; }
        if (input && input.SheetNames && input.Sheets) {
            cb(null, parseTeacherProfilesWorkbook(input));
            return;
        }
        var reader = new FileReader();
        reader.onload = function (e) {
            try {
                var data = new Uint8Array(e.target.result);
                var wb = XLSX.read(data, { type: 'array' });
                var list = parseTeacherProfilesWorkbook(wb);
                if (!list.length) { cb(null, []); return; }
                var zipLib = global.JSZip || (typeof JSZip !== 'undefined' ? JSZip : null);
                if (!zipLib) { cb(null, list); return; }
                zipLib.loadAsync(data).then(function (zip) {
                    return Promise.all(list.map(function (profile) {
                        return readSheetPhoto(zip, profile.sheetIndex).then(function (photo) {
                            profile.photo = photo || '';
                        });
                    })).then(function () { cb(null, list); });
                }).catch(function (error) {
                    console.error('[ExcelExport] 读取简历照片失败:', error);
                    cb(null, list);
                });
            } catch (error) {
                console.error('[ExcelExport] 读取简历失败:', error);
                cb('解析简历失败：' + error.message);
            }
        };
        reader.onerror = function () { cb('读取文件失败'); };
        reader.readAsArrayBuffer(input);
    }

    /**
     * 从 workbook 解析所有简历表（不含照片，照片由 readTeacherProfiles 解压 xlsx 后回填）
     */
    function parseTeacherProfilesWorkbook(wb) {
        var list = [];
        (wb.SheetNames || []).forEach(function (sheetName, sheetIndex) {
            var ws = wb.Sheets[sheetName];
            if (!ws) return;
            var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
            var title = String((aoa[0] && aoa[0][0]) || '');
            var second = aoa[1] ? String(aoa[1][0] || '').replace(/\s|\u3000/g, '') : '';
            if (title.indexOf('教师个人简历表') === -1 && second !== '基本信息') return;

            function get(rowNo, colNo) {
                var row = aoa[rowNo - 1];
                if (!row) return '';
                var v = row[colNo - 1];
                return v === null || v === undefined ? '' : String(v).trim();
            }
            function rangeOf(txt) {
                var parts = String(txt || '').split(/\s*至\s*/);
                return { startDate: (parts[0] || '').trim(), endDate: (parts[1] || '').trim() };
            }

            var name = get(3, 3);
            if (!name) return;
            var fields = {
                gender: get(3, 7), birthday: get(3, 10),
                ethnicity: get(4, 3), politicalStatus: get(4, 7), militaryDate: get(4, 10),
                nativePlace: get(5, 3), idCard: get(5, 7), maritalStatus: get(5, 11),
                address: get(6, 3), phone: get(6, 10),
                highestEducation: get(8, 3), highestDegree: get(8, 7), graduateSchool: get(8, 10),
                graduationDate: get(9, 3), major: get(9, 7),
                workStartDate: get(11, 3), appointmentDate: get(11, 7), teachingSubject: get(11, 10),
                position: get(12, 3), concurrentPosition: get(12, 7), teachingStage: get(12, 10),
                teachingAge: get(13, 3), salary: get(13, 7), employmentType: get(13, 12)
            };
            var records = [];
            [16, 17, 18].forEach(function (rowNo) {
                var r = rangeOf(get(rowNo, 2));
                var org = get(rowNo, 5), job = get(rowNo, 9), note = get(rowNo, 12);
                if (!r.startDate && !r.endDate && !org && !job && !note) return;
                records.push({ type: '工作经历', title: job, org: org, startDate: r.startDate, endDate: r.endDate, remark: note });
            });
            [20, 21, 22].forEach(function (rowNo) {
                var project = get(rowNo, 2), org = get(rowNo, 6), time = get(rowNo, 8), cert = get(rowNo, 11);
                if (!project && !org && !time && !cert) return;
                var r = rangeOf(time);
                records.push({ type: '培训进修', title: project, org: org, startDate: r.startDate, endDate: r.endDate, certificate: cert });
            });
            [24, 25, 26].forEach(function (rowNo) {
                var award = get(rowNo, 2), org = get(rowNo, 7), level = get(rowNo, 11), date = get(rowNo, 13);
                if (!award && !org && !level && !date) return;
                records.push({ type: '所获荣誉', title: award, org: org, level: level, awardDate: date, startDate: date });
            });
            list.push({
                teacherNo: '',
                name: name,
                photo: '',
                fields: fields,
                education: fields.highestEducation,
                degree: fields.highestDegree,
                position: fields.position,
                resumes: records,
                sheetIndex: sheetIndex + 1
            });
        });
        return list;
    }

    function readSheetPhoto(zip, sheetIndex) {
        var relsPath = 'xl/worksheets/_rels/sheet' + sheetIndex + '.xml.rels';
        var relsFile = zip.file(relsPath);
        if (!relsFile) return Promise.resolve('');
        return relsFile.async('string').then(function (relsXml) {
            var drawingMatch = /Target="([^"]*drawings\/drawing\d+\.xml)"/.exec(relsXml);
            if (!drawingMatch) return '';
            var drawingPath = 'xl/' + drawingMatch[1].replace(/^\.\.\//, '');
            var drawingFile = zip.file(drawingPath);
            if (!drawingFile) return '';
            return drawingFile.async('string').then(function (drawingXml) {
                var embedMatch = /r:embed="(rId\d+)"/.exec(drawingXml);
                if (!embedMatch) return '';
                var drawingRelsPath = drawingPath.replace('drawings/', 'drawings/_rels/') + '.rels';
                var drawingRelsFile = zip.file(drawingRelsPath);
                if (!drawingRelsFile) return '';
                return drawingRelsFile.async('string').then(function (drawingRels) {
                    var re = new RegExp('Id="' + embedMatch[1] + '"[^>]*Target="([^"]*media/[^"]+)"');
                    var mediaMatch = re.exec(drawingRels);
                    if (!mediaMatch) return '';
                    var mediaPath = 'xl/' + mediaMatch[1].replace(/^\.\.\//, '');
                    var mediaFile = zip.file(mediaPath);
                    if (!mediaFile) return '';
                    var isPng = /\.png$/i.test(mediaPath);
                    return mediaFile.async('base64').then(function (base64) {
                        return 'data:image/' + (isPng ? 'png' : 'jpeg') + ';base64,' + base64;
                    });
                });
            });
        });
    }

    /**
     * -----------------------------------------------------------------
     * 名册专用表头（匹配打印预览格式）
     * -----------------------------------------------------------------
     */
    var ROSTER_STUDENT_HEADERS = [
        { key: 'seq',           text: '序号',       w: 6.11 },
        { key: 'studentNo',     text: '学籍号',     w: 16.67 },
        { key: 'name',          text: '姓名',       w: 11 },
        { key: 'gender',        text: '性别',       w: 6.11 },
        { key: 'nativePlace',   text: '籍贯',       w: 11 },
        { key: 'ethnicity',     text: '民族',       w: 6.11 },
        { key: 'birthday',      text: '出生日期',   w: 19.11 },
        { key: 'address',       text: '家庭地址',   w: 26.33 },
        { key: 'guardianName',  text: '监护人',     w: 11 },
        { key: 'guardianPhone', text: '联系电话',   w: 16.78 },
        { key: 'enrollDate',    text: '入学时间',   w: 19.11 },
        { key: 'grade',         text: '年级',       w: 8.44 },
        { key: 'class',         text: '班级',       w: 6.11 },
        { key: 'boarderText',   text: '住宿情况',   w: 11.22 },
        { key: 'remark',        text: '类型',       w: 23.78 },
        { key: 'dropoutNote',   text: '备注',       w: 8 }
    ];

    /**
     * 将 YYYY-MM-DD 格式化为中文日期格式（如 2019年10月21日）
     */
    function pad2(n) { return n < 10 ? '0' + n : '' + n; }
    function formatDateCN(dateStr) {
        if (!dateStr) return '-';
        var str = String(dateStr).trim();
        // 已经是中文格式则直接返回（同时对月/日补零到2位）
        var cnMatch = str.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?$/);
        if (cnMatch) return cnMatch[1] + '年' + pad2(parseInt(cnMatch[2], 10)) + '月' + pad2(parseInt(cnMatch[3], 10)) + '日';
        var match = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
        if (match) {
            return match[1] + '年' + pad2(parseInt(match[2], 10)) + '月' + pad2(parseInt(match[3], 10)) + '日';
        }
        return str;
    }


    /**
     * -----------------------------------------------------------------
     * 导出学生名册 Excel（与打印预览格式完全一致）
     * -----------------------------------------------------------------
     * 结构：
     *  R1: A1-B2 合并（Logo 占位文字）+ C1-M1 缅文校名 + C2-M2 中文校名（红色大字）
     *  R3: A-M 合并（红色大字"学生名册"）
     *  R4: A-G 班级 + H-M 班主任
     *  R5: A-M 表头（带浅灰蓝背景）
     *  R6~R(5+N): 数据行
     *  R(6+N): 统计行（总人数男女 / 住校生男女 / 走读生男女）
     */
    function buildStudentRosterSheet(students, grades, classes, opts) {
        opts = opts || {};
        var COLS = ROSTER_STUDENT_HEADERS.length; // 共16列（末列"备注"=退学联动只读列）
        var aoa = [];

        // --- 空行占位：后续赋值 ---
        function ensureRow(aoa, idx, cols) {
            while (aoa.length <= idx) aoa.push(new Array(cols).fill(''));
        }

        // R1: 标题 = 学年 + 校名 + 学期 + 范围(全校/年级/班级) + 学生花名册（合并整行居中）
        ensureRow(aoa, 0, COLS);
        var titleParts = [];
        if (opts.academicYear) titleParts.push(String(opts.academicYear).replace(/—/g, '-') + '学年');
        if (SJ.SCHOOL && SJ.SCHOOL.nameCN) titleParts.push(SJ.SCHOOL.nameCN);
        if (opts.termLabel) titleParts.push(opts.termLabel);
        if (opts.scopeLabel) titleParts.push(opts.scopeLabel);
        aoa[0][0] = titleParts.join('') + '学生花名册';

        var isGrouped = !!opts.grouped;
        var gm = {}, cm = {};
        grades.forEach(function (g) { gm[g.id] = g.name; });
        classes.forEach(function (c) { cm[c.id] = c.name; });

        var headerRow = ROSTER_STUDENT_HEADERS.map(function (h) { return h.text; });

        // 8 类统计行构建（与打印预览/打印共用 SJ.Utils.computeStudentRosterStats 口径，必须保持一致）：
        // 返回 3 行 × 3 格网格（第2行第3格留空），每格占 5 列；同时记录这些行/标题行的索引供合并与样式使用
        function statText(label, g) {
            return label + '：' + g.total + '名（男' + g.male + ' 女' + g.female + '）';
        }
        function groupText(item) {
            if (!item || !item[1]) return '';
            if (item[1]._text) return item[1]._text;
            return item[1].total > 0 ? statText(item[0], item[1]) : '';
        }
        function buildStatRows(stats) {
            // 合计 + 学杂费管理 13 类收费类型 + 退学学生（每行 3 格，与名册打印口径一致）
            // 只保留 total > 0 的分组，为 0 的不显示
            // 合计按「现有学生」口径：总人数减去退学学生，避免把退学人数算进在读人数
            var d = stats.dropout || { total: 0, male: 0, female: 0 };
            var current = {
                total: stats.all.total - (d.total || 0),
                male: stats.all.male - (d.male || 0),
                female: stats.all.female - (d.female || 0)
            };
            // 首格：招生=在册总人数（含退学），在校=在册总人数−退学学生
            var groups = [
                ['招生', { total: stats.all.total, _text: '招生：' + stats.all.total + '人（男' + stats.all.male + ' 女' + stats.all.female + '）' }],
                ['在校', { total: current.total, _text: '在校：' + current.total + '人（男' + current.male + ' 女' + current.female + '）' }]
            ];
            (SJ.Utils.FEE_TYPES || []).forEach(function (t) {
                if (t.key === 'unknown') return;
                var g = stats.feeTypes ? stats.feeTypes[t.key] : null;
                if (g && g.total > 0) groups.push([t.label.replace(/（.*?）/g, '').replace(/\s*·\s*/g, '·'), g]);
            });
            if (stats.feeTypes && stats.feeTypes.unknown && stats.feeTypes.unknown.total > 0) groups.push(['未分类', stats.feeTypes.unknown]);
            if (stats.dropout && stats.dropout.total > 0) groups.push(['退学学生', stats.dropout]);
            if (!stats.all.total) return []; // 全为空 → 不输出统计行
            var rows = [];
            for (var gi = 0; gi < Math.ceil(groups.length / 3); gi++) {
                var r = new Array(COLS).fill('');
                var a = groups[gi * 3], b = groups[gi * 3 + 1], c = groups[gi * 3 + 2];
                if (a && a[1]) r[0] = groupText(a);
                if (b && b[1]) r[5] = groupText(b);
                if (c && c[1]) r[10] = groupText(c);
                rows.push(r);
            }
            return rows;
        }
        var statRowSet = {};    // 所有分类统计行（班级小计 + 全校合计）
        var statTitleSet = {};  // 所有统计标题行（"XX班 小计" / "全校合计"）
        var classInfoSet = {};  // 班级信息行（classStatsLine 模式：班级+总人数+男女+班主任）
        var typeRanges = [];    // 数据行区间（0-based aoa 索引，含起止），供"类型"列注入下拉
        function pushStatTitle(text) {
            var tr = new Array(COLS).fill('');
            tr[0] = text;
            aoa.push(tr);
            statTitleSet[aoa.length - 1] = true;
        }
        function pushStatRows(stats) {
            buildStatRows(stats).forEach(function (r) {
                aoa.push(r);
                statRowSet[aoa.length - 1] = true;
            });
        }

        if (!isGrouped) {
            // --- 单班级模式：R2 显示班级信息行；全校(multiClass)模式无 R2，表头紧跟标题 ---
            if (!opts.multiClass) {
                ensureRow(aoa, 1, COLS);
                var classInfo = opts.className || '（全部班级）';
                var headTeacher = opts.headTeacher || '未设置';
                var gradeName = opts.gradeName || '';
                aoa[1][0] = '年级：' + gradeName + '      班级：' + classInfo;
            }

            aoa.push(headerRow.concat(new Array(COLS - headerRow.length).fill('')));

            var rows = (students || []).slice();
            var ds0 = aoa.length;
            rows.forEach(function (s, idx) {
                aoa.push(makeStudentRow(s, idx + 1));
            });
            if (aoa.length > ds0) typeRanges.push([ds0, aoa.length - 1]);
        } else {
            // --- 分组模式：按班级分组显示（无顶部汇总信息行） ---

            // 按班级分组
            var grouped = {};
            (students || []).forEach(function (s) {
                var cid = s.classId || 'nogroup';
                if (!grouped[cid]) grouped[cid] = [];
                grouped[cid].push(s);
            });

            // 班级排序：先按规范年级顺序（幼儿园→学前班→一年级→…→九年级），同年级按班号数字升序
            var classIdOrder = Object.keys(grouped);
            classIdOrder.sort(function (a, b) {
                var ca = classes.filter(function (c) { return c.id === a; })[0];
                var cb = classes.filter(function (c) { return c.id === b; })[0];
                var gaName = ca ? (gm[ca.gradeId] || '') : '';
                var gbName = cb ? (gm[cb.gradeId] || '') : '';
                // 未匹配到班级（如未分配班级）排最后；标准年级用统一排序键，自定义年级排标准年级之后
                var ga = ca ? SJ.Utils.gradeOrderByName(gaName) : 999;
                var gb = cb ? SJ.Utils.gradeOrderByName(gbName) : 999;
                if (ga !== gb) return ga - gb;
                // 同属自定义年级（排序键均为99）时，按年级名称兜底排序
                if (ga === 99 && gaName !== gbName) return gaName.localeCompare(gbName, 'zh-CN');
                function classNum(name) {
                    var m = (name || '').match(/(\d+)/);
                    return m ? parseInt(m[1], 10) : 0;
                }
                var na = ca ? ca.name : '';
                var nb = cb ? cb.name : '';
                var naNum = classNum(na);
                var nbNum = classNum(nb);
                if (naNum !== nbNum) return naNum - nbNum;
                return na.localeCompare(nb, 'zh-CN');
            });

            var globalIdx = 0;
            var groupedHeaderDone = false;
            classIdOrder.forEach(function (cid) {
                var groupStudents = grouped[cid];
                var cObj = classes.filter(function (c) { return c.id === cid; })[0];
                var gName = cObj ? (gm[cObj.gradeId] || '') : '';
                var cName = cObj ? cObj.name : '未分配班级';
                var hTeacher = cObj ? (cObj.headTeacher || '未设置') : '未设置';

                if (opts.classStatsLine) {
                    // 综合模式：整份只有一个列表头，学生数据行连续排列，班级间不插入任何统计/信息行
                    if (!groupedHeaderDone) {
                        aoa.push(headerRow.concat(new Array(COLS - headerRow.length).fill('')));
                        groupedHeaderDone = true;
                    }
                    var dsC = aoa.length;
                    groupStudents.forEach(function (s) {
                        globalIdx++;
                        aoa.push(makeStudentRow(s, globalIdx));
                    });
                    if (aoa.length > dsC) typeRanges.push([dsC, aoa.length - 1]);
                    return;
                }

                // 分组标题行（年级与班级显式分开，便于导出后再导入时解析匹配）
                var groupTitleRow = new Array(COLS).fill('');
                groupTitleRow[0] = '年级：' + gName + '      班级：' + cName;
                aoa.push(groupTitleRow);

                // 列表头行
                aoa.push(headerRow.concat(new Array(COLS - headerRow.length).fill('')));

                // 数据行
                var dsG = aoa.length;
                groupStudents.forEach(function (s) {
                    globalIdx++;
                    aoa.push(makeStudentRow(s, globalIdx));
                });
                if (aoa.length > dsG) typeRanges.push([dsG, aoa.length - 1]);

                // 班级小计：标题行 + 3 行分类统计（与打印端每个班级表格下方的小计一致）
                pushStatTitle((gName ? gName + ' ' : '') + (cid === 'nogroup' ? '未分配班级' : cName) + ' 小计');
                pushStatRows(SJ.Utils.computeStudentRosterStats(groupStudents));

                // 空行分隔
                aoa.push(new Array(COLS).fill(''));
            });
        }

        // 末尾全校/全年级统计（班级小计已在上面的分组循环中逐班输出）
        var allStudents = (students || []);
        var rstat = SJ.Utils.computeStudentRosterStats(allStudents);
        var now = new Date();
        var dateStr = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日';
        var schoolName = SJ.SCHOOL.nameCN;

        // 范围标题：分组模式或跨多班综合模式加"全校/全年级合计"；单班级模式末尾统计即该班，不加标题
        if (isGrouped || opts.multiClass) {
            pushStatTitle((opts.gradeLabel && opts.gradeLabel !== '全部') ? opts.gradeLabel + '合计' : '全校合计');
        }
        pushStatRows(rstat);

        // 落款行：校名一行，日期一行
        var statRow2 = new Array(COLS).fill('');
        statRow2[0] = schoolName;
        aoa.push(statRow2);

        var statRow3 = new Array(COLS).fill('');
        statRow3[0] = dateStr;
        aoa.push(statRow3);

        function makeStudentRow(s, idx) {
            var arr = new Array(COLS).fill('');
            arr[0]  = idx;
            arr[1]  = s.studentNo || '';
            arr[2]  = s.name || '';
            arr[3]  = s.gender || '';
            arr[4]  = s.nativePlace || '';
            arr[5]  = s.ethnicity || '';
            arr[6]  = formatDateCN(s.birthday);
            arr[7]  = s.address || '';
            arr[8]  = s.guardianName || '';
            arr[9]  = s.guardianPhone || '';
            arr[10] = formatDateCN(s.enrollDate);
            arr[11] = gm[s.gradeId] || '';
            arr[12] = cm[s.classId] || '';
            arr[13] = (s.boarder === '1' || s.boarder === '4') ? '住校' : ((s.boarder === '0' || s.boarder === '3') ? '走读' : '');
            arr[14] = s.remark || '';
            arr[15] = (s.position || '') + (SJ.MoveNote.text(s) ? ' ' + SJ.MoveNote.text(s) : '') +
                      ((opts.dormExitMap && opts.dormExitMap[s.id]) ? ' 退宿' : '');
            return arr;
        }

        var ws = XLSX.utils.aoa_to_sheet(aoa);
        // 列宽按表头定义设置，避免统计行合并单元格宽度不足导致文字被遮住
        applyRosterColWidths(ws);

        // --- 合并单元格 ---
        var merges = [
            // R1: 标题 "学生名册" 整行合并
            { s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }
        ];

        if (!isGrouped && !opts.multiClass) {
            // R2: 班级信息（仅单班级模式，与标题行一样整行合并；全校模式无此行）
            merges.push(
                { s: { r: 1, c: 0 }, e: { r: 1, c: COLS - 1 } }
            );
        }

        if (isGrouped) {
            // 分组模式：为每个分组标题行添加合并（仅认"年级："开头的行，班级小计/统计行不会命中）
            // 从第2行开始扫描（row=1），因为第一行是标题
            for (var grow = 1; grow < aoa.length; grow++) {
                var firstCell = aoa[grow] && aoa[grow][0];
                if (firstCell && typeof firstCell === 'string' && firstCell.indexOf('年级：') === 0) {
                    merges.push({ s: { r: grow, c: 0 }, e: { r: grow, c: COLS - 1 } });
                }
            }
        }

        // 统计标题行（"XX班 小计" / "全校合计"）：整行合并
        Object.keys(statTitleSet).forEach(function (tr) {
            tr = +tr;
            merges.push({ s: { r: tr, c: 0 }, e: { r: tr, c: COLS - 1 } });
        });
        // 班级信息行（综合模式）：整行合并，避免长文本被截断
        Object.keys(classInfoSet).forEach(function (cr) {
            cr = +cr;
            merges.push({ s: { r: cr, c: 0 }, e: { r: cr, c: COLS - 1 } });
        });
        // 所有分类统计行（每班小计 + 全校合计）：3 格网格，每格占 5 列；空格（第2行第3格）不合并
        var statColStarts = [0, 5, 10];
        Object.keys(statRowSet).forEach(function (sr) {
            sr = +sr;
            for (var sci = 0; sci < 3; sci++) {
                var col = statColStarts[sci];
                if (aoa[sr] && aoa[sr][col]) {
                    merges.push({ s: { r: sr, c: col }, e: { r: sr, c: col + 4 } });
                }
            }
        });
        merges.push(
            // 校名行（整行合并居中）
            { s: { r: aoa.length - 2, c: 0 }, e: { r: aoa.length - 2, c: COLS - 1 } },
            // 日期行（整行合并居中）
            { s: { r: aoa.length - 1, c: 0 }, e: { r: aoa.length - 1, c: COLS - 1 } }
        );
        ws['!merges'] = merges;

        // 清除合并区域内非起始单元格的内容和样式，确保合并生效
        for (var mi = 0; mi < merges.length; mi++) {
            var merge = merges[mi];
            var sr = merge.s.r, sc = merge.s.c;
            var er = merge.e.r, ec = merge.e.c;
            for (var mr = sr; mr <= er; mr++) {
                for (var mc = sc; mc <= ec; mc++) {
                    if (mr !== sr || mc !== sc) {
                        var mergeAddr = XLSX.utils.encode_cell({ r: mr, c: mc });
                        // 只保留起始单元格的内容，清除其他单元格的内容和样式
                        ws[mergeAddr] = { v: '', t: 's' };
                        // 不设置 s 属性，保持为空
                    }
                }
            }
        }

        // 记录合并区域的起始单元格，用于后续样式设置
        var mergeStarts = [];
        for (var mi2 = 0; mi2 < merges.length; mi2++) {
            var m = merges[mi2];
            mergeStarts.push({ r: m.s.r, c: m.s.c, er: m.e.r, ec: m.e.c });
        }

        // 列宽
        applyRosterColWidths(ws);

        // --- 样式 ---
        var RED = '00D32F2F';
        var STEEL_BLUE = '004682B4'; // 钢蓝色
        var enc = XLSX.utils.encode_cell;
        var totalRows = aoa.length;

        // 辅助函数：检查单元格是否在合并区域内（非起始位置）
        function isInMergedArea(r, c) {
            for (var i = 0; i < mergeStarts.length; i++) {
                var ms = mergeStarts[i];
                if (r >= ms.r && r <= ms.er && c >= ms.c && c <= ms.ec) {
                    // 如果是起始位置，返回 false
                    if (r === ms.r && c === ms.c) return false;
                    return true;
                }
            }
            return false;
        }

        // 遍历设置样式
        for (var r = 0; r < totalRows; r++) {
            for (var c = 0; c < COLS; c++) {
                var a = enc({ r: r, c: c });
                // 如果单元格在合并区域内（非起始位置），跳过样式设置
                if (isInMergedArea(r, c)) continue;

                if (!ws[a]) ws[a] = { v: '', t: 's' };
                var cell = ws[a];
                if (r === 0) {
                    // 标题：20 号 等线 加粗 红色
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 20, color: { rgb: RED } },
                        alignment: { horizontal: 'center', vertical: 'center', wrapText: true }
                    };
                } else if (r === 1 && !isGrouped && !opts.multiClass) {
                    // 班级信息行（年级/班级/班主任）：内容 14 号 等线
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 14, color: { rgb: RED } },
                        alignment: { horizontal: 'left', vertical: 'center' }
                    };
                } else if (statTitleSet[r]) {
                    // 统计标题行（"XX班 小计" / "全校合计"）：14 号 等线
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                        fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                        alignment: { horizontal: 'left', vertical: 'center' }
                    };
                } else if (statRowSet[r]) {
                    // 分类统计行：14 号 等线
                    cell.s = aoa[r] && aoa[r][c] ? {
                        font: { bold: true, name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                        fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                        alignment: { horizontal: 'left', vertical: 'center' }
                    } : {
                        font: { name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                        fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                        alignment: { horizontal: 'left', vertical: 'center' }
                    };
                } else if (classInfoSet[r]) {
                    // 班级信息行（综合模式）：14 号 等线 加粗，浅蓝底
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 14, color: { rgb: RED } },
                        fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                        alignment: { horizontal: 'left', vertical: 'center', wrapText: true }
                    };
                } else if (r >= aoa.length - 2) {
                    // 落款行（校名/日期）：16 号 等线 加粗
                    cell.s = {
                        font: { bold: true, name: '等线', sz: 16 },
                        alignment: { horizontal: 'right', vertical: 'center' }
                    };
                } else {
                    // 判断是否为分组标题行
                    var rowFirstCell = aoa[r] && aoa[r][0];
                    var isGroupHeader = rowFirstCell && typeof rowFirstCell === 'string' && rowFirstCell.indexOf('年级：') === 0;
                    var isColHeader = !isGroupHeader && !!(headerRow && headerRow.length && headerRow[0] && aoa[r] && aoa[r][0] === headerRow[0]);

                    if (isGroupHeader) {
                        // 分组标题行：14 号 等线 加粗
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 14, color: { rgb: RED } },
                            fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                            alignment: { horizontal: 'left', vertical: 'center', wrapText: true }
                        };
                    } else if (isColHeader) {
                        // 表头：14 号 等线 加粗
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 14 },
                            fill: { patternType: 'solid', fgColor: { rgb: '00D9E1F2' } },
                            alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                            border: STYLE.thinBorder
                        };
                    } else {
                        // 数据行：14 号 等线
                        var leftAlign = (c === 7);
                        cell.s = {
                            font: { name: '等线', sz: 14 },
                            alignment: {
                                horizontal: leftAlign ? 'left' : 'center',
                                vertical: 'center',
                                wrapText: true
                            },
                            border: STYLE.thinBorder
                        };
                    }
                }
            }
        }

        // 行高（按字号：标题 sz=20→34pt，落款 sz=16→28pt，其余 sz=14→25pt）
        if (isGrouped) {
            ws['!rows'] = [
                { hpt: 34 }, { hpt: 25 }, { hpt: 25 }
            ];
        } else if (opts.multiClass) {
            // 全校模式：标题 + 表头（无班级信息行）
            ws['!rows'] = [
                { hpt: 34 }, { hpt: 25 }
            ];
        } else {
            ws['!rows'] = [
                { hpt: 34 }, { hpt: 25 }, { hpt: 25 }, { hpt: 28 }
            ];
        }
        for (var ri = ws['!rows'].length; ri < aoa.length; ri++) {
            // 落款两行（倒数两行）单独给 28pt
            ws['!rows'].push({ hpt: (ri >= aoa.length - 2) ? 28 : 25 });
        }
        // 为分组模式的年级/班级/班主任行增加行高
        if (isGrouped) {
            for (var ri2 = 0; ri2 < aoa.length; ri2++) {
                var rowFirst = aoa[ri2] && aoa[ri2][0];
                if (rowFirst && typeof rowFirst === 'string' && rowFirst.indexOf('年级：') === 0) {
                    ws['!rows'][ri2] = { hpt: 25 };
                }
            }
        }

        // 打印设置
        ws['!pageSetup'] = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
        ws['!printHeader'] = '4:4';
        ws['!margins'] = { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 };

        return { ws: ws, typeRanges: typeRanges };
    }

    /**
     * 导出学生名册 Excel（仅一张名册表，不含学生详情）
     */
    async function exportStudentRoster(students, grades, classes, opts, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        var built = buildStudentRosterSheet(students, grades, classes, opts || {});
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, built.ws, '学生名册');
        fileName = fileName || makeFileName('', '学生名册', '导出');
        var wbout = await writeWbAsync(wb);
        // 「类型」列（O 列）注入下拉选项，候选值 = 系统收费类型 SJ.Utils.FEE_TYPES
        var tTargets = {};
        tTargets['学生名册'] = built.typeRanges.map(function (rg) { return 'O' + (rg[0] + 1) + ':O' + (rg[1] + 1); });
        return withTypeDropdown(wbout, { items: feeTypeLabels(), targets: tTargets }).then(function (blob) {
            return global.SJ.FileSaver.save(blob, fileName);
        });
    }

    /**
     * 导出学生名册 + 每位学生一张详情表（与教职工名册「名册 + 简历」同一思路）
     * opts.mode: 'roster_split'（默认，名册+详情） | 'roster_only'（只名册）
     * opts.scores 全部成绩记录（不传则读 SJ.KEYS.SCORES）
     */
    async function exportStudentProfileExcel(students, grades, classes, opts, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        opts = opts || {};
        students = students || [];
        grades = grades || [];
        classes = classes || [];
        if (!students.length) return Promise.resolve(false);
        var mode = opts.mode === 'roster_only' ? 'roster_only' : 'roster_split';
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';

        var built = buildStudentRosterSheet(students, grades, classes, opts);
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, built.ws, '学生名册');
        if (mode === 'roster_only') {
            fileName = fileName || makeFileName('', '学生名册', '（只导名册）');
            var onlyOut = await writeWbAsync(wb);
            var onlyTargets = {};
            onlyTargets['学生名册'] = built.typeRanges.map(function (rg) { return 'O' + (rg[0] + 1) + ':O' + (rg[1] + 1); });
            return withTypeDropdown(onlyOut, { items: feeTypeLabels(), targets: onlyTargets }).then(function (blob) {
                return global.SJ.FileSaver.save(blob, fileName);
            });
        }

        var gm = {}, cm = {};
        grades.forEach(function (g) { gm[g.id] = g.name; });
        classes.forEach(function (c) { cm[c.id] = c.name; });

        var allScores = opts.scores || ((global.SJ && SJ.Dao) ? (SJ.Dao.list(SJ.KEYS.SCORES) || []) : []);
        var scoresByStu = {};
        allScores.forEach(function (sc) {
            if (!sc || !sc.studentId) return;
            (scoresByStu[sc.studentId] = scoresByStu[sc.studentId] || []).push(sc);
        });

        function boarderText(v) {
            return v === '1' ? '住校' : (v === '0' ? '走读' : (v === '2' ? '胶农' : (v === '3' ? '走读+胶农' : (v === '4' ? '住校+胶农' : ''))));
        }
        function levelText(score) {
            var s = parseFloat(score);
            if (isNaN(s)) return '';
            if (s >= 90) return '优秀';
            if (s >= 75) return '良好';
            if (s >= 60) return '及格';
            return '不及格';
        }
        function sanitizeSheetName(name, fallback) {
            var n = String(name || '').replace(/[\\\/\?\*\[\]:]/g, '');
            n = n.slice(0, 31);
            return n || fallback || '学生';
        }

        var photos = [];
        // 版式严格对齐《学生学籍详情表》模板：
        // 列宽 A/B=14.78 C=10.77 D=14.78 E=11.37 F=24.61 G=17.19（wch 按 SheetJS 换算已扣除内边距）
        var COLW = [13.9458, 13.9458, 9.9365, 13.9458, 10.5384, 23.7791, 16.3532];
        var SECTION_FILL = 'FFACB9CA';
        var thinAll = { top: { style: 'thin', color: { rgb: 'FF000000' } }, bottom: { style: 'thin', color: { rgb: 'FF000000' } }, left: { style: 'thin', color: { rgb: 'FF000000' } }, right: { style: 'thin', color: { rgb: 'FF000000' } } };
        var thinNoRight = { top: { style: 'thin', color: { rgb: 'FF000000' } }, bottom: { style: 'thin', color: { rgb: 'FF000000' } }, left: { style: 'thin', color: { rgb: 'FF000000' } } };
        var thinNoSides = { top: { style: 'thin', color: { rgb: 'FF000000' } }, bottom: { style: 'thin', color: { rgb: 'FF000000' } } };
        var thinNoLeft = { top: { style: 'thin', color: { rgb: 'FF000000' } }, bottom: { style: 'thin', color: { rgb: 'FF000000' } }, right: { style: 'thin', color: { rgb: 'FF000000' } } };

        function styleTitle() { return { font: { bold: true, name: '等线', sz: 20 }, alignment: { horizontal: 'center', vertical: 'center' } }; }
        function styleSection() { return { font: { bold: true, name: '等线', sz: 13 }, fill: { patternType: 'solid', fgColor: { rgb: SECTION_FILL } }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: thinAll }; }
        function styleLabel() { return { font: { bold: true, name: '等线', sz: 11 }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: thinAll }; }
        function styleValue() { return { font: { name: '等线', sz: 11 }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: thinAll }; }
        function styleDate() { return { font: { name: '等线', sz: 11 }, z: 'm/d/yyyy', alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: thinAll }; }
        function styleData(c) {
            var border = c === 1 ? thinNoRight : (c === 6 ? thinNoLeft : thinNoSides);
            return { font: { bold: true, name: '等线', sz: 11 }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: border };
        }
        function dateSerial(v) {
            if (!v) return null;
            var m = String(v).trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
            if (!m) return null;
            var d = Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
            return Math.round(d / 86400000) + 25569;
        }

        var resumes = (global.SJ && SJ.Dao) ? (SJ.Dao.list(SJ.KEYS.RESUMES) || []) : [];
        var resumesByStu = {};
        resumes.forEach(function (r) {
            if (!r || r.ownerType !== 'student' || !r.ownerId) return;
            (resumesByStu[r.ownerId] = resumesByStu[r.ownerId] || []).push(r);
        });

        students.forEach(function (s, idx) {
            var scores = (scoresByStu[s.id] || []).slice().sort(function (a, b) {
                var ea = String(a.examName || a.examType || ''), eb = String(b.examName || b.examType || '');
                if (ea !== eb) return ea < eb ? -1 : 1;
                return String(a.subject || '') < String(b.subject || '') ? -1 : 1;
            });
            var aoa = [], merges = [], rowH = [];
            function row(arr, h) { aoa.push(arr); rowH.push(h || 24); return aoa.length - 1; }

            // 标题
            var titlePrefix = (opts.academicYear ? String(opts.academicYear).replace(/—/g, '-') + '学年' : '') + (opts.termLabel || '');
            row([titlePrefix + '学生学籍详情表', '', '', '', '', '', '', ''], 41);
            merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: 6 } });

            // 基本信息（照片占 G2:G6）
            var r1 = row(['基本信息', '', '', '', '', '', '照片', ''], 26);
            merges.push({ s: { r: r1, c: 0 }, e: { r: r1, c: 5 } });
            merges.push({ s: { r: r1, c: 6 }, e: { r: r1 + 4, c: 6 } });

            row(['学籍号', s.studentNo || '', '姓名', s.name || '', '性别', s.gender || '', ''], 24);
            row(['籍贯', s.nativePlace || '', '民族', s.ethnicity || '', '出生日期', '', ''], 24);
            var r5 = row(['家庭住址', s.address || '', '', '', '监护人', s.guardianName || '', ''], 24);
            merges.push({ s: { r: r5, c: 1 }, e: { r: r5, c: 3 } });
            row(['监护人电话', s.guardianPhone || '', '入学时间', '', '所属班级', cm[s.classId] || (gm[s.gradeId] || ''), ''], 24);
            var r7 = row(['住校情况', boarderText(s.boarder), '类型', s.remark || '', '', '', ''], 24);
            merges.push({ s: { r: r7, c: 3 }, e: { r: r7, c: 6 } });

            // 成绩记录
            var rScoreTitle = row(['成绩记录', '', '', '', '', '', '', ''], 26);
            merges.push({ s: { r: rScoreTitle, c: 0 }, e: { r: rScoreTitle, c: 6 } });
            var rScoreHead = row(['序号', '学科', '分数', '等级', '考试类型', '', '考试时间', ''], 24);
            merges.push({ s: { r: rScoreHead, c: 4 }, e: { r: rScoreHead, c: 5 } });
            var scoreStart = aoa.length;
            scores.forEach(function (sc, i) {
                var rsc = row([i + 1, sc.subject || '', (sc.score === undefined || sc.score === null || sc.score === '') ? '' : parseFloat(sc.score), levelText(sc.score), sc.examName || sc.examType || '', '', sc.examDate || '', ''], 24);
                merges.push({ s: { r: rsc, c: 4 }, e: { r: rsc, c: 5 } });
            });

            // 空行（与模板一致：成绩表与在校情况之间留一行空）
            row(['', '', '', '', '', '', '', ''], 24);

            // 在校情况
            var rLifeTitle = row(['在校情况', '', '', '', '', '', '', ''], 26);
            merges.push({ s: { r: rLifeTitle, c: 0 }, e: { r: rLifeTitle, c: 6 } });
            var lifeLines = (resumesByStu[s.id] || []).map(function (r) { return String(r.remark || r.title || '').trim(); }).filter(Boolean);
            var lifeCount = Math.max(lifeLines.length, 6);   // 模板固定 6 行
            for (var li = 0; li < lifeCount; li++) {
                var rr = row([li + 1, lifeLines[li] || '', '', '', '', '', '', ''], 24);
                merges.push({ s: { r: rr, c: 1 }, e: { r: rr, c: 6 } });
            }

            var ws = XLSX.utils.aoa_to_sheet(aoa);
            ws['!merges'] = merges;
            ws['!cols'] = COLW.map(function (w) { return { wch: w }; });
            ws['!rows'] = rowH.map(function (h) { return { hpt: h }; });

            var enc = XLSX.utils.encode_cell;
            // 日期单元格：写 Excel 序列号 + m/d/yyyy 格式（与模板一致）
            function putDate(r, c, val) {
                var addr = enc({ r: r, c: c });
                var serial = dateSerial(val);
                if (serial === null) { ws[addr] = { v: (val ? formatDateCN(val) : ''), t: 's', s: styleValue() }; return; }
                ws[addr] = { v: serial, t: 'n', z: 'm/d/yyyy', s: styleDate() };
            }

            for (var r = 0; r < aoa.length; r++) {
                for (var c = 0; c < 7; c++) {
                    var addr = enc({ r: r, c: c });
                    if (!ws[addr]) ws[addr] = { v: '', t: 's' };
                    var cell = ws[addr];
                    if (r === 0) cell.s = styleTitle();
                    else if (r === r1 || r === rScoreTitle || r === rLifeTitle) cell.s = styleSection();
                    else if (r < rScoreTitle) cell.s = (c % 2 === 0) ? styleLabel() : styleValue();
                    else if (r === rScoreTitle + 1 || (r > rScoreTitle + 1 && r < scoreStart + scores.length)) cell.s = styleLabel();
                    else if (r > scoreStart && r < scoreStart + scores.length) cell.s = styleData(c);
                    else cell.s = styleValue();
                }
            }
            // 出生日期 D4、入学时间 D6
            putDate(3, 5, s.birthday);
            putDate(5, 3, s.enrollDate);
            // 成绩数据行（序号列沿用 label 样式）
            for (var si2 = scoreStart; si2 < scoreStart + scores.length; si2++) {
                ws[enc({ r: si2, c: 0 })].s = styleLabel();
            }

            ws['!pageSetup'] = { paperSize: 9, orientation: 'portrait', scale: 80 };
            ws['!margins'] = { left: 0.75, right: 0.75, top: 1, bottom: 1, header: 0.5, footer: 0.5 };

            var sheetName = sanitizeSheetName((idx + 1) + '_' + (s.name || ''), '学生' + (idx + 1));
            XLSX.utils.book_append_sheet(wb, ws, sheetName);
            if (s.photo) photos.push({ sheetIndex: idx + 2, photo: s.photo, anchorCol: 6, anchorRow: 1, rowSpan: 5 });
        });

        fileName = fileName || makeFileName('', '学生名册', '导出');
        var wbout = await writeWbAsync(wb);
        var tTargets = {};
        tTargets['学生名册'] = built.typeRanges.map(function (rg) { return 'O' + (rg[0] + 1) + ':O' + (rg[1] + 1); });
        return withTypeDropdown(wbout, { items: feeTypeLabels(), targets: tTargets })
            .then(function (out) { return embedTeacherPhotos(out, photos); })
            .then(function (out2) {
                var blob = new Blob([out2], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
                return global.SJ.FileSaver.save(blob, fileName);
            });
    }

    /**
     * 导出学生名册（按班级分工作表，每个班一个 sheet）
     * 与 exportStudentRoster 互补：综合=单 sheet 全年级/全校；分工作表=每班一个 sheet
     * 导入时 importExcel 已自动遍历所有 sheet，sheet 名若为「年级+班级」会自动解析出年级/班级
     */
    async function exportStudentRosterByClass(students, grades, classes, opts, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        opts = opts || {};
        var COLS = ROSTER_STUDENT_HEADERS.length;
        var gm = {}, cm = {};
        grades.forEach(function (g) { gm[g.id] = g.name; });
        classes.forEach(function (c) { cm[c.id] = c.name; });

        // 按班级分组（按年级顺序、班级名排序）
        var grouped = {};
        (students || []).forEach(function (s) {
            var cid = s.classId || '__noclass__';
            if (!grouped[cid]) grouped[cid] = [];
            grouped[cid].push(s);
        });
        var classIds = Object.keys(grouped).sort(function (a, b) {
            var ca = classes.filter(function (c) { return c.id === a; })[0];
            var cb = classes.filter(function (c) { return c.id === b; })[0];
            var ga = ca ? SJ.Utils.gradeOrderByName(gm[ca.gradeId] || '') : 999;
            var gb = cb ? SJ.Utils.gradeOrderByName(gm[cb.gradeId] || '') : 999;
            if (ga !== gb) return ga - gb;
            return String(ca ? ca.name : '').localeCompare(String(cb ? cb.name : ''), 'zh-CN', { numeric: true });
        });

        function makeStudentRow(s, idx) {
            var arr = new Array(COLS).fill('');
            arr[0] = idx; arr[1] = s.studentNo || ''; arr[2] = s.name || ''; arr[3] = s.gender || '';
            arr[4] = s.nativePlace || ''; arr[5] = s.ethnicity || ''; arr[6] = formatDateCN(s.birthday);
            arr[7] = s.address || ''; arr[8] = s.guardianName || ''; arr[9] = s.guardianPhone || '';
            arr[10] = formatDateCN(s.enrollDate); arr[11] = gm[s.gradeId] || ''; arr[12] = cm[s.classId] || '';
            arr[13] = (s.boarder === '1' || s.boarder === '4') ? '住校' : ((s.boarder === '0' || s.boarder === '3') ? '走读' : '');
            arr[14] = s.remark || '';
            arr[15] = (s.position || '') + (SJ.MoveNote.text(s) ? ' ' + SJ.MoveNote.text(s) : '') +
                      ((opts.dormExitMap && opts.dormExitMap[s.id]) ? ' 退宿' : '');
            return arr;
        }

        // ===== 共享辅助函数（与 exportStudentRoster 保持口径一致） =====
        var RED = '00D32F2F';
        var STEEL_BLUE = '004682B4';
        function statText(label, g) {
            return label + '：' + g.total + '名（男' + g.male + ' 女' + g.female + '）';
        }
        function groupText(item) {
            if (!item || !item[1]) return '';
            if (item[1]._text) return item[1]._text;
            return item[1].total > 0 ? statText(item[0], item[1]) : '';
        }
        function buildStatRows(stats) {
            // 合计按「现有学生」口径：总人数减去退学学生
            var d = stats.dropout || { total: 0, male: 0, female: 0 };
            var current = {
                total: stats.all.total - (d.total || 0),
                male: stats.all.male - (d.male || 0),
                female: stats.all.female - (d.female || 0)
            };
            // 首格：招生=在册总人数（含退学），在校=在册总人数−退学学生
            var groups = [
                ['招生', { total: stats.all.total, _text: '招生：' + stats.all.total + '人（男' + stats.all.male + ' 女' + stats.all.female + '）' }],
                ['在校', { total: current.total, _text: '在校：' + current.total + '人（男' + current.male + ' 女' + current.female + '）' }]
            ];
            (SJ.Utils.FEE_TYPES || []).forEach(function (t) {
                if (t.key === 'unknown') return;
                var g = stats.feeTypes ? stats.feeTypes[t.key] : null;
                if (g && g.total > 0) groups.push([t.label.replace(/（.*?）/g, '').replace(/\s*·\s*/g, '·'), g]);
            });
            if (stats.feeTypes && stats.feeTypes.unknown && stats.feeTypes.unknown.total > 0) groups.push(['未分类', stats.feeTypes.unknown]);
            if (stats.dropout && stats.dropout.total > 0) groups.push(['退学学生', stats.dropout]);
            if (!stats.all.total) return [];
            var rows = [];
            for (var gi = 0; gi < Math.ceil(groups.length / 3); gi++) {
                var r = new Array(COLS).fill('');
                var a = groups[gi * 3], b = groups[gi * 3 + 1], c = groups[gi * 3 + 2];
                if (a && a[1]) r[0] = groupText(a);
                if (b && b[1]) r[5] = groupText(b);
                if (c && c[1]) r[10] = groupText(c);
                rows.push(r);
            }
            return rows;
        }

        var wb = XLSX.utils.book_new();
        var usedNames = {};
        var sheetTargets = {}; // 各 sheet「类型」列（O 列）数据行区间，供注入下拉
        var academicYear = '';
        if (opts.academicYear) { academicYear = String(opts.academicYear).replace(/—/g, '-') + '学年'; }

        var headerRow = ROSTER_STUDENT_HEADERS.map(function (h) { return h.text; });

        var now = new Date();
        var dateStr = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日';
        var schoolName = SJ.SCHOOL.nameCN || '';

        classIds.forEach(function (cid) {
            var cls = classes.filter(function (c) { return c.id === cid; })[0];
            var gName = cls ? (gm[cls.gradeId] || '') : '';
            var cName = cls ? cls.name : '未分班';
            var baseNm = gName + (gName ? ' ' : '') + cName;
            var nm = sanitizeSheetName(baseNm);
            if (usedNames[nm]) nm = sanitizeSheetName(baseNm + '-' + (usedNames[baseNm] + 1));
            usedNames[baseNm] = (usedNames[baseNm] || 0) + 1;

            var aoa = [];
            var ht = cls && cls.headTeacher ? cls.headTeacher : '未设置';
            // R1: 标题 = 学年 + 校名 + 学期 + 年级班级 + 学生名册（整行合并）
            aoa.push([(academicYear || '') +
                     (SJ.SCHOOL && SJ.SCHOOL.nameCN ? SJ.SCHOOL.nameCN : '') +
                     (opts.termLabel || '') + gName + cName + '学生名册']);
            // R2: 班级信息行（年级/班级/班主任，整行合并）
            var infoRow = new Array(COLS).fill('');
            infoRow[0] = '年级：' + (gName || '-') + '      班级：' + cName + '      班主任：' + ht;
            aoa.push(infoRow);
            // R3: 表头
            aoa.push(headerRow.concat(new Array(COLS - headerRow.length).fill('')));
            // 数据行
            grouped[cid].forEach(function (s, i) { aoa.push(makeStudentRow(s, i + 1)); });
            if (grouped[cid].length) sheetTargets[nm] = ['O4:O' + (3 + grouped[cid].length)];

            // 统计标题行 + 分类统计行
            var statTitleSet = {}, statRowSet = {};
            var statStart = aoa.length;
            var titleRow = new Array(COLS).fill('');
            titleRow[0] = '全校合计';
            aoa.push(titleRow);
            statTitleSet[statStart] = true;
            var statRows = buildStatRows(SJ.Utils.computeStudentRosterStats(grouped[cid]));
            statRows.forEach(function (r) {
                var idx = aoa.length;
                aoa.push(r);
                statRowSet[idx] = true;
            });

            // 落款行（校名 + 日期）
            var schoolRow = new Array(COLS).fill(''); schoolRow[0] = schoolName;
            aoa.push(schoolRow);
            var dateRow = new Array(COLS).fill(''); dateRow[0] = dateStr;
            aoa.push(dateRow);

            // ===== 构建 sheet + 合并单元格 =====
            var ws = XLSX.utils.aoa_to_sheet(aoa);
            // 列宽按表头定义设置，避免统计行合并单元格宽度不足导致文字被遮住
            applyRosterColWidths(ws);
            var merges = [
                { s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } },          // 标题
                { s: { r: 1, c: 0 }, e: { r: 1, c: COLS - 1 } },          // 班级信息行
                { s: { r: statStart, c: 0 }, e: { r: statStart, c: COLS - 1 } }, // 统计标题
                { s: { r: aoa.length - 2, c: 0 }, e: { r: aoa.length - 2, c: COLS - 1 } }, // 校名
                { s: { r: aoa.length - 1, c: 0 }, e: { r: aoa.length - 1, c: COLS - 1 } }  // 日期
            ];
            // 分类统计行：3 格网格（每格 5 列）
            var statColStarts = [0, 5, 10];
            Object.keys(statRowSet).forEach(function (sr) {
                sr = +sr;
                for (var sci = 0; sci < 3; sci++) {
                    var col = statColStarts[sci];
                    if (aoa[sr] && aoa[sr][col]) {
                        merges.push({ s: { r: sr, c: col }, e: { r: sr, c: col + 4 } });
                    }
                }
            });
            ws['!merges'] = merges;

            // 清除合并区域内非起始单元格内容
            for (var mi = 0; mi < merges.length; mi++) {
                var merge = merges[mi];
                for (var mr = merge.s.r; mr <= merge.e.r; mr++) {
                    for (var mc = merge.s.c; mc <= merge.e.c; mc++) {
                        if (mr !== merge.s.r || mc !== merge.s.c) {
                            ws[XLSX.utils.encode_cell({ r: mr, c: mc })] = { v: '', t: 's' };
                        }
                    }
                }
            }

            // ===== 样式 =====
            var mergeStarts = [];
            merges.forEach(function (m) { mergeStarts.push({ r: m.s.r, c: m.s.c, er: m.e.r, ec: m.e.c }); });
            function isInMergedArea(r, c) {
                for (var i = 0; i < mergeStarts.length; i++) {
                    var ms = mergeStarts[i];
                    if (r >= ms.r && r <= ms.er && c >= ms.c && c <= ms.ec) {
                        if (r === ms.r && c === ms.c) return false;
                        return true;
                    }
                }
                return false;
            }
            var enc = XLSX.utils.encode_cell;
            var totalRows = aoa.length;
            for (var r = 0; r < totalRows; r++) {
                for (var c = 0; c < COLS; c++) {
                    var a = enc({ r: r, c: c });
                    if (isInMergedArea(r, c)) continue;
                    if (!ws[a]) ws[a] = { v: '', t: 's' };
                    var cell = ws[a];
                    if (r === 0) {
                        // 标题：20 号 等线 加粗 红色
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 20, color: { rgb: RED } },
                            alignment: { horizontal: 'center', vertical: 'center', wrapText: true }
                        };
                    } else if (r === 1) {
                        // 班级信息行（年级/班级/班主任）：16 号 等线 加粗 红色
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 16, color: { rgb: RED } },
                            alignment: { horizontal: 'left', vertical: 'center' }
                        };
                    } else if (statTitleSet[r]) {
                        // 统计标题：14 号 等线 加粗 钢蓝
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                            fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                            alignment: { horizontal: 'left', vertical: 'center' }
                        };
                    } else if (statRowSet[r]) {
                        // 分类统计行：14 号 等线
                        cell.s = aoa[r] && aoa[r][c] ? {
                            font: { bold: true, name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                            fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                            alignment: { horizontal: 'left', vertical: 'center' }
                        } : {
                            font: { name: '等线', sz: 14, color: { rgb: STEEL_BLUE } },
                            fill: { patternType: 'solid', fgColor: { rgb: '00E8F0FE' } },
                            alignment: { horizontal: 'left', vertical: 'center' }
                        };
                    } else if (r >= aoa.length - 2) {
                        // 落款：16 号 等线 加粗
                        cell.s = {
                            font: { bold: true, name: '等线', sz: 16 },
                            alignment: { horizontal: 'right', vertical: 'center' }
                        };
                    } else {
                        var isColHeader = !!(headerRow && headerRow.length && headerRow[0] && aoa[r] && aoa[r][0] === headerRow[0]);
                        if (isColHeader) {
                            // 表头：14 号 等线 加粗
                            cell.s = {
                                font: { bold: true, name: '等线', sz: 14 },
                                fill: { patternType: 'solid', fgColor: { rgb: '00D9E1F2' } },
                                alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
                                border: STYLE.thinBorder
                            };
                        } else {
                            // 数据行：14 号 等线
                            var leftAlign = (c === 7);
                            cell.s = {
                                font: { name: '等线', sz: 14 },
                                alignment: {
                                    horizontal: leftAlign ? 'left' : 'center',
                                    vertical: 'center', wrapText: true
                                },
                                border: STYLE.thinBorder
                            };
                        }
                    }
                }
            }

            // ===== 行高（显式按索引赋值，避免 push 打乱） =====
            ws['!rows'] = [];
            ws['!rows'][0] = { hpt: 34 };                 // 标题 20 号
            ws['!rows'][1] = { hpt: 28 };                 // 班级信息行 16 号
            ws['!rows'][2] = { hpt: 25 };                 // 表头 14 号
            for (var ri2 = 3; ri2 < aoa.length - 2; ri2++) ws['!rows'][ri2] = { hpt: 25 }; // 数据/统计 14 号
            ws['!rows'][aoa.length - 2] = { hpt: 28 };    // 落款校名 16 号
            ws['!rows'][aoa.length - 1] = { hpt: 28 };    // 落款日期 16 号

            applyRosterColWidths(ws);
            ws['!freeze'] = { xSplit: '0', ySplit: '3', topLeftCell: 'A4', activePane: 'bottomLeft', state: 'frozen' };
            ws['!pageSetup'] = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
            ws['!printHeader'] = '5:5';
            ws['!margins'] = { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 };
            XLSX.utils.book_append_sheet(wb, ws, nm);
        });

        fileName = fileName || makeFileName('', '学生名册', '分班导出');
        var wbout = await writeWbAsync(wb);
        // 「类型」列（O 列）注入下拉选项，候选值 = 系统收费类型 SJ.Utils.FEE_TYPES
        return withTypeDropdown(wbout, { items: feeTypeLabels(), targets: sheetTargets }).then(function (blob) {
            return global.SJ.FileSaver.save(blob, fileName);
        });
    }

    /**
     * -----------------------------------------------------------------
     * 通用导出：自定义表头 + 自定义数据 + 自定义Sheet名
     * -----------------------------------------------------------------
     * @param {Array} headers 表头定义 [{key,text,w}]
     * @param {Array} rows    行对象数组
     * @param {string} sheetName
     * @param {string} fileName
     */
    async function exportCustom(headers, rows, sheetName, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        var h = headers || [];
        var aoa = rowsToAOA(rows || [], h);
        var ws = XLSX.utils.aoa_to_sheet(aoa);
        applyColWidths(ws, h);
        applyViewSettings(ws);
        applySheetStyles(ws, h, h.length, aoa.length);
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName(sheetName || 'Sheet1'));
        fileName = fileName || makeFileName('', '导出数据', '导出');
        var wbout = await writeWbAsync(wb);
        var blob = new Blob([wbout], { type: 'application/octet-stream' });
        return global.SJ.FileSaver.save(blob, fileName);
    }

    // 列宽参数兼容纯数字数组：统一转成 { wch: n }
    function normalizeColWidths(list) {
        if (!list || !list.length) return null;
        return list.map(function (w) { return (typeof w === 'number') ? { wch: w } : w; });
    }

    // 把“数据区行号(0 起)”的合并区域转成工作表坐标（标题行 + 表头行占前 2 行）
    function dataRowMerges(list) {
        var out = [];
        (list || []).forEach(function (m) {
            out.push({ s: { r: m.s.r + 2, c: m.s.c }, e: { r: m.e.r + 2, c: m.e.c } });
        });
        return out;
    }

    // 自动列宽：跳过整行合并的小结行（其长文本会撑宽第一列）
    function autoColWidthsEx(aoa, rowMerges, cols, fromRow, toRow) {
        var skip = {};
        (rowMerges || []).forEach(function (m) {
            if (m.s.c === 0 && m.e.c === cols - 1 && m.s.r === m.e.r) skip[m.s.r + 2] = true;
        });
        var sub = [];
        for (var r = fromRow; r < toRow && r < aoa.length; r++) {
            if (skip[r]) continue;
            sub.push(aoa[r]);
        }
        return autoColWidths(sub, 0, sub.length, 6, 60);
    }

    /**
     * 通用「带标题 + 落款」表格导出（标题合并居中、标准表头、底部签名/校名日期）
     * @param {Array} headers    表头字符串数组
     * @param {Array} rows       二维数组（列序与表头一致）
     * @param {string} title     标题
     * @param {string} fileName  文件名
     * @param {string} sheetName 工作表名
     * @param {Array} [colWidths] 列宽（wch）
     * @param {Array} [rowMerges] 合并单元格
     * @param {object} [styleOpt] 样式选项，如 { leftAlignCols: [5] }
     */
    function exportTitledTable(headers, rows, title, fileName, sheetName, colWidths, rowMerges, styleOpt) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        fileName = fileName || makeFileName('', title || '导出数据', '导出');
        var COLS = headers.length;
        var aoa = [[title], headers.slice()];
        (rows || []).forEach(function (row) {
            var r = [];
            for (var c = 0; c < COLS; c++) r.push(row[c] != null ? row[c] : '');
            aoa.push(r);
        });
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';
        var foot = appendFooterRows(aoa, COLS, schoolName);

        var ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }].concat(foot.merges, dataRowMerges(rowMerges));
        ws['!cols'] = (colWidths === 'auto')
            ? autoColWidthsEx(aoa, rowMerges, COLS, 1, aoa.length - 4)
            : (normalizeColWidths(colWidths) || autoColWidths(aoa, 1, aoa.length - 4));
        applyStandardSheetStyle(ws, COLS, aoa.length, styleOpt || {});

        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName(sheetName || '导出数据'));
        return saveWorkbook(wb, fileName);
    }

    /**
     * 多工作表「带标题 + 落款」导出：每个 sheet 一张表
     * @param {Array} sheets [{ name, headers, rows, title, colWidths }]
     * @param {string} fileName
     */
    function exportTitledSheets(sheets, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        fileName = fileName || makeFileName('', '导出数据', '导出');
        var wb = XLSX.utils.book_new();
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';
        (sheets || []).forEach(function (sh) {
            var h = sh.headers || [];
            var COLS = h.length;
            var aoa = [[sh.title || ''] , h.slice()];
            (sh.rows || []).forEach(function (row) {
                var r = [];
                for (var c = 0; c < COLS; c++) r.push(row[c] != null ? row[c] : '');
                aoa.push(r);
            });
            var foot = appendFooterRows(aoa, COLS, schoolName);
            var ws = XLSX.utils.aoa_to_sheet(aoa);
            ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }].concat(foot.merges, dataRowMerges(sh.rowMerges));
            ws['!cols'] = (sh.colWidths === 'auto')
                ? autoColWidthsEx(aoa, sh.rowMerges, COLS, 1, aoa.length - 4)
                : (normalizeColWidths(sh.colWidths) || autoColWidths(aoa, 1, aoa.length - 4));
            applyStandardSheetStyle(ws, COLS, aoa.length, sh.styleOpt || {});
            var name = sanitizeSheetName(sh.name || 'Sheet');
            if (name.length > 31) name = name.slice(0, 31);
            XLSX.utils.book_append_sheet(wb, ws, name);
        });
        return saveWorkbook(wb, fileName);
    }

    /**
     * -----------------------------------------------------------------
     * 导入：解析本地 xlsx/xls/csv 文件，返回 JSON 数组
     * -----------------------------------------------------------------
     * @param {File} file 用户选择的文件
     * @param {function} cb 回调 (err, rows)  rows 为 [{表头key: 值, ...}]
     * @param {object|string} headerMap 表头映射；传 'teacher' 用教师映射，传 'score' 用成绩映射，不传用学生映射
     */
    var STUDENT_IMPORT_MAP = {
        '学籍号': 'studentNo', '学号': 'studentNo', '姓名': 'name', '性别': 'gender',
        '出生日期': 'birthday',
        '籍贯': 'nativePlace', '民族': 'ethnicity',
        '住校情况': 'boarder', '住校': 'boarder', '住宿情况': 'boarder',
        '户口所在地': 'householdAddress', '家庭住址': 'address', '家庭地址': 'address',
        '监护人姓名': 'guardianName', '监护人': 'guardianName',
        '监护人电话': 'guardianPhone', '联系电话': 'guardianPhone',
        '入学时间': 'enrollDate', '所属年级': 'gradeName', '年级': 'gradeName',
        '所属班级': 'className', '班级': 'className',
        '班主任': 'headTeacher', '备注': 'remark', '类型': 'remark'
    };
    var TEACHER_IMPORT_MAP = {
        '工号': 'teacherNo', '姓名': 'name', '性别': 'gender',
        '身份证号': 'idCard', '身份证': 'idCard', '证件号': 'idCard',
        '籍贯': 'nativePlace', '原籍': 'nativePlace', '户籍地': 'nativePlace',
        '民族': 'ethnicity',
        '出生日期': 'birthday', '出生': 'birthday', '生日': 'birthday',
        '家庭住址': 'address', '住址': 'address', '家庭地址': 'address', '现住址': 'address',
        '岗位职务': 'position', '职务': 'position', '联系电话': 'phone',
        '电话2': 'phone2', '联系电话2': 'phone2', '手机2': 'phone2', '电话二': 'phone2',
        '入职日期': 'hireDate', '所属部门': 'department', '部门': 'department',
        '任教类别': 'staffCat', '教职工类别': 'staffCat', '教学组': 'staffCat', '任教语种': 'staffCat',
        '学历': 'education', '职称': 'title', '备注': 'remark'
    };
    var SCORE_IMPORT_MAP = {
        '学籍号': 'studentNo', '学号': 'studentNo', '姓名': 'name',
        '学期': 'term', '考试名称': 'examName', '考试类型': 'examType',
        '考试日期': 'examDate', '科目': 'subject', '成绩': 'score', '分数': 'score'
    };

    function importExcel(file, cb, headerMap) {
        if (!XLSX) { cb('未检测到 SheetJS(xlsx) 库'); return; }
        var reader = new FileReader();
        reader.onload = function (e) {
            try {
                var data = new Uint8Array(e.target.result);
                var wb = XLSX.read(data, { type: 'array' });

                var map;
                if (headerMap === 'teacher') {
                    map = TEACHER_IMPORT_MAP;
                } else if (headerMap === 'score') {
                    map = SCORE_IMPORT_MAP;
                } else if (typeof headerMap === 'object') {
                    map = headerMap;
                } else {
                    map = STUDENT_IMPORT_MAP;
                }

                // 计算一行命中"已知表头词"的数量
                function countHeaderHits(row) {
                    if (!row) return 0;
                    var n = 0;
                    for (var j = 0; j < row.length; j++) {
                        var t = String(row[j]).trim();
                        if (t && map[t]) n++;
                    }
                    return n;
                }

                // 从 sheet 名解析年级/班级（如 "一年级1班" → {grade:"一年级", cls:"1班"}）
                function parseGradeClassFromSheetName(name) {
                    if (!name) return null;
                    var trimmed = String(name).trim();
                    // 去除尾部括号内容，如 "1班(5人)" → "1班"
                    trimmed = trimmed.replace(/[（(][^)）]*[)）]\s*$/, '').trim();
                    // 匹配 "年级+班级" 格式：前面为年级名，数字+班为班级
                    // 支持 "一年级1班"、"一年级 1班"、"一年级·1班" 等
                    var m = trimmed.match(/^(.+?年级)\s*[·.\s]*\s*(\d+\s*班)$/);
                    if (m) return { grade: m[1].trim(), cls: m[2].trim() };
                    // 匹配非"X年级"开头但以"X班"结尾的格式
                    var m2 = trimmed.match(/^(.+?)(\d+\s*班)$/);
                    if (m2 && m2[1].trim()) return { grade: m2[1].trim(), cls: m2[2].trim() };
                    // 仅匹配 "X年级"
                    var g = trimmed.match(/^(.+?年级)$/);
                    if (g) return { grade: g[1].trim(), cls: '' };
                    // 仅匹配 "X班"
                    var c = trimmed.match(/^(\d+\s*班)$/);
                    if (c) return { grade: '', cls: c[1].trim() };
                    return null;
                }

                // 从指定行文本解析年级/班级/班主任（支持多种格式）
                function parseGradeClassFrom(text) {
                    // 格式1：年级：X  班级：Y  班主任：Z
                    var m1 = text.match(/年级：\s*(.+?)\s+班级：\s*([^\s]+)(?:\s+班主任：\s*([^\s]+))?/);
                    if (m1) return { grade: m1[1].trim(), cls: m1[2].trim(), headTeacher: m1[3] ? m1[3].trim() : '' };
                    // 格式2：年级：XY班  班主任：Z
                    var m2 = text.match(/年级：\s*(.+?)(\d+班)(?:\s+班主任：\s*([^\s]+))?/);
                    if (m2) return { grade: m2[1].trim(), cls: m2[2].trim(), headTeacher: m2[3] ? m2[3].trim() : '' };
                    // 格式3：纯 "年级名+班级名"，如 "一年级1班"、"三年级 2班"
                    var m3 = text.match(/(.+?年级)\s*[·.\s]*\s*(\d+\s*班)(?:\s*班主任：\s*([^\s]+))?/);
                    if (m3) return { grade: m3[1].trim(), cls: m3[2].trim(), headTeacher: m3[3] ? m3[3].trim() : '' };
                    return null;
                }

                // 需要跳过的非数据行关键字（统计行 / 顶部标题行 / 落款行）
                // 落款关键字覆盖所有名册/收费页导出的落款：部门主管签字、核实人员签字、校名、制表日期
                var SKIP_KEYWORDS = ['合计', '小计', '总人数', '招生', '在校', '住校生', '走读生', '胶农', '外地户籍', '佤邦外籍', '佤邦户籍', '非佤邦户籍',
                    '职员子女', '非职员子女', '董事长家', '普通职工子女', '普通胶农子女', '优等职工子女', '优等胶农子女', '退学学生', '未分类', '制表日期', '男：', '女：', '学生名册', '学生花名册',
                    '部门主管签字', '核实人员签字', '签字：', '学籍管理系统', '师生学籍管理', '花名册'];
                // 落款行特征：整行（非空单元格）包含以下任一关键字
                var FOOTER_ROW_KEYS = ['部门主管签字', '核实人员签字', '签字：', '制表日期', '制表', '学籍管理', '师生学籍', '花名册'];

                // 汇总各 sheet 表头行的识别情况（供调用方做文件类型校验，防止把别的表误导入）
                var metaMatchedKeys = {};   // 命中的字段 key 集合
                var metaHeaderTexts = [];   // 命中表头行的原始表头文本

                // 解析单个 sheet，返回行数组
                function parseSheet(aoa, sheetName) {
                    if (!aoa || !aoa.length) return [];

                    // 智能识别表头行：在前 15 行中查找第一个命中≥2个表头词的行。
                    var headerRowIdx = -1;
                    var headerRowFound = false;
                    var scanLimit = Math.min(aoa.length, 15);
                    for (var i = 0; i < scanLimit; i++) {
                        if (countHeaderHits(aoa[i]) >= 2) { headerRowIdx = i; headerRowFound = true; break; }
                    }
                    // 退路：找不到表头行时按原行为使用第1行
                    if (headerRowIdx < 0) headerRowIdx = 0;

                    var headRow = aoa[headerRowIdx];

                    // 记录本 sheet 表头行：命中的字段 key + 原始表头文本（供调用方校验文件类型）
                    // 仅在确实识别到表头行（命中≥2个表头词）时收集，退路取到的标题行不参与，避免误判文件类型
                    if (headerRowFound && headRow && headRow.length) {
                        for (var hj = 0; hj < headRow.length; hj++) {
                            var hv = headRow[hj];
                            if (hv === null || hv === undefined) continue;
                            var hs = String(hv).trim();
                            if (!hs) continue;
                            metaHeaderTexts.push(hs);
                            var hn = hs.replace(/\s|\u3000|（|）|\(|\)/g, '');
                            var fieldKeyHit = map[hs] || map[hn];
                            if (fieldKeyHit) metaMatchedKeys[fieldKeyHit] = 1;
                        }
                    }

                    // 名册导出的 Excel 中，数据行本身不带"年级/班级/班主任"列，
                    // 年级班级班主任信息只出现在分组标题行（如 "年级：一年级  班级：1班  班主任：xxx"）。
                    var currentGrade = '', currentClass = '', currentHeadTeacher = '';

                    // 单班级模式下，班级信息行位于表头行"之前"，需要向前扫描出初始上下文
                    for (var k = 0; k < headerRowIdx; k++) {
                        var prevRow = aoa[k];
                        if (!prevRow || prevRow[0] === null || prevRow[0] === undefined) continue;
                        var prevStr = String(prevRow[0]);
                        if (prevStr.indexOf('年级：') !== -1) {
                            var parsed = parseGradeClassFrom(prevStr);
                            if (parsed) {
                                currentGrade = parsed.grade;
                                currentClass = parsed.cls;
                                if (parsed.headTeacher) currentHeadTeacher = parsed.headTeacher;
                            }
                        }
                    }

                    // 退路：若 sheet 内容中未找到年级/班级，则从 sheet 名解析
                    if ((!currentGrade || !currentClass) && sheetName) {
                        var nameParsed = parseGradeClassFromSheetName(sheetName);
                        if (nameParsed) {
                            if (!currentGrade && nameParsed.grade) currentGrade = nameParsed.grade;
                            if (!currentClass && nameParsed.cls) currentClass = nameParsed.cls;
                        }
                    }

                    var rows = [];
                    for (var i = headerRowIdx + 1; i < aoa.length; i++) {
                        var row = aoa[i];
                        if (!row) continue;
                        // 跳过空行
                        var isEmpty = row.every(function (c) { return c === '' || c === null || c === undefined; });
                        if (isEmpty) continue;
                        var firstCellStr = (row[0] === null || row[0] === undefined) ? '' : String(row[0]);

                        // 命中"年级："的行视为分组/班级信息行：解析出年级班级班主任作为上下文，并跳过该行
                        if (firstCellStr.indexOf('年级：') !== -1) {
                            var parsed = parseGradeClassFrom(firstCellStr);
                            if (parsed) {
                                currentGrade = parsed.grade;
                                currentClass = parsed.cls;
                                if (parsed.headTeacher) currentHeadTeacher = parsed.headTeacher;
                            } else {
                                // 退路：去掉"年级："前缀后的整段作为年级名
                                currentGrade = firstCellStr.replace(/^.*?年级：/, '').trim();
                                currentClass = '';
                            }
                            continue;
                        }

                        // 跳过统计行 / 顶部标题行
                        var isStatOrTitle = SKIP_KEYWORDS.some(function (kw) { return firstCellStr.indexOf(kw) !== -1; });
                        if (isStatOrTitle) continue;
                        // 跳过重复出现的列表头行（分组模式下每个班级块都会重复一次列表头）
                        if (countHeaderHits(row) >= 2) continue;
                        // 落款行识别：整行（所有非空单元格文本拼接）包含落款关键字
                        // 覆盖"核实人员签字"在未交费金额列、"部门主管签字"在 A 列等多种落款位置
                        var rowHasFooterKw = row.some(function (c) {
                            if (c === '' || c === null || c === undefined) return false;
                            var s = String(c);
                            return FOOTER_ROW_KEYS.some(function (kw) { return s.indexOf(kw) !== -1; });
                        });
                        if (rowHasFooterKw) continue;
                        // 落款内的「校名行 / 日期行」：合并单元格后整行只有首列有值，需跳过
                        // （导出文件每个工作表末尾都有这两行，不跳过会被当成数据行）
                        var nonEmptyCells = row.filter(function (c) { return c !== '' && c !== null && c !== undefined; });
                        if (nonEmptyCells.length === 1) {
                            var onlyVal = String(nonEmptyCells[0]).trim();
                            var _schoolName = (typeof SJ !== 'undefined' && SJ.SCHOOL && SJ.SCHOOL.nameCN) || '';
                            var isDateOnly = /^\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/.test(onlyVal);
                            var isSchoolOnly = !!_schoolName && onlyVal === _schoolName;
                            if (isDateOnly || isSchoolOnly) continue;
                        }

                        var obj = {};
                        var hasAny = false;
                        for (var j = 0; j < headRow.length; j++) {
                            var headText = String(headRow[j]).trim();
                            var fieldKey = map[headText];
                            // 容错：列头带空格/全角/括号差异（如「年级 」「所属年级（）」）
                            if (!fieldKey) {
                                var headNorm = headText.replace(/\s|\u3000|（|）|\(|\)/g, '');
                                fieldKey = map[headNorm];
                            }
                            if (fieldKey && row[j] !== '' && row[j] !== null && row[j] !== undefined) {
                                obj[fieldKey] = row[j];
                                hasAny = true;
                            }
                        }
                        // 姓名列为空的行一律跳过：非学生行（落款、分组标题、统计行、合并单元格断裂等）
                        // 仅在有效表头(headerRowFound=true)且表头含姓名列时启用——避免退路情况下误跳过
                        if (headerRowFound && (obj.name === undefined || obj.name === null || String(obj.name).trim() === '')) {
                            var hasNameCol = false;
                            for (var k = 0; k < headRow.length; k++) {
                                var hk = String(headRow[k]).trim();
                                var hkn = hk.replace(/\s|\u3000|（|）|\(|\)/g, '');
                                if (hk === '姓名' || hk === '学生姓名' || hkn === '姓名' || hkn === '学生姓名') { hasNameCol = true; break; }
                            }
                            if (hasNameCol) continue;
                        }
                        // 数据行若未自带年级/班级，使用最近解析到的分组上下文
                        if (!obj.gradeName && currentGrade) obj.gradeName = currentGrade;
                        if (!obj.className && currentClass) obj.className = currentClass;
                        // 数据行若未自带班主任，使用最近解析到的分组上下文
                        if (!obj.headTeacher && currentHeadTeacher) obj.headTeacher = currentHeadTeacher;
                        if (hasAny) { obj.__rowNum = i + 1; obj.__sheet = sheetName; rows.push(obj); }
                    }
                    return rows;
                }

                // 遍历所有 sheet，合并数据
                var allRows = [];
                var detectedTerm = '';   // 从工作表标题行识别出的学期（文件名被改动时兜底）
                var sheetNames = wb.SheetNames;
                for (var si = 0; si < sheetNames.length; si++) {
                    var sheetName = sheetNames[si];
                    var sheet = wb.Sheets[sheetName];
                    if (!sheet) continue;
                    var aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
                    // 标题行（前 8 行）通常含"2024-2025第一学期"，据此定位数据所属学期
                    if (!detectedTerm) {
                        for (var ti = 0; ti < Math.min(aoa.length, 8) && !detectedTerm; ti++) {
                            var titleRow = aoa[ti] || [];
                            for (var tj = 0; tj < titleRow.length; tj++) {
                                var cellText = titleRow[tj];
                                if (cellText === null || cellText === undefined || cellText === '') continue;
                                // 兼容新旧标题：学年与学期之间可能隔着校名（如「2026-2027学年榮玲康胶队中小学第一学期…」）
                                var cellStr = String(cellText);
                                var yearHit = cellStr.match(/(\d{4})\s*[-—–~至]\s*(\d{4})/);
                                var termHit = cellStr.match(/(第一学期|第二学期)/);
                                if (yearHit && termHit) { detectedTerm = yearHit[1] + '-' + yearHit[2] + termHit[1]; break; }
                            }
                        }
                    }
                    // 教职工导入：跳过「教师个人简历表」（照片/学历学位/履历由 readTeacherProfiles 单独读取）
                    if (headerMap === 'teacher') {
                        var sheetTitle = String((aoa[0] && aoa[0][0]) || '');
                        var sheetSecond = aoa[1] ? String(aoa[1][0] || '').replace(/\s|\u3000/g, '') : '';
                        if (sheetTitle.indexOf('教师个人简历表') !== -1 || sheetSecond === '基本信息') continue;
                    }
                    var sheetRows = parseSheet(aoa, sheetName);
                    allRows = allRows.concat(sheetRows);
                }

                cb(null, allRows, {
                    matchedKeys: Object.keys(metaMatchedKeys),  // 各 sheet 表头行命中的字段 key
                    headerTexts: metaHeaderTexts,               // 各 sheet 表头行的原始文本（用于识别文件类型）
                    term: detectedTerm                          // 文件标题中的学期（供导入页自动切换学期）
                });
            } catch (err) {
                cb('解析Excel失败：' + err.message);
            }
        };
        reader.onerror = function () { cb('读取文件失败'); };
        reader.readAsArrayBuffer(file);
    }


    /* ========== 德育量化公示表导出 ========== */
    function exportMoralTable(rows, headers, title, fileName) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        fileName = fileName || makeFileName('', '德育量化公示表', '导出');
        var COLS = headers.length;
        var aoa = [[title], headers.slice()];
        (rows || []).forEach(function (row) {
            var r = [];
            for (var c = 0; c < COLS; c++) r.push(row[c] != null ? row[c] : '');
            aoa.push(r);
        });
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';
        var foot = appendFooterRows(aoa, COLS, schoolName);

        var ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }].concat(foot.merges);
        ws['!cols'] = autoColWidths(aoa, 1, aoa.length - 4);
        applyStandardSheetStyle(ws, COLS, aoa.length, {});

        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName('德育量化'));
        return saveWorkbook(wb, fileName);
    }

    /**
     * -----------------------------------------------------------------
     * 伙食费收缴统计表导出
     * 结构：R1三语校名 / R2标题 / R3表头 / R4+数据（末行可为合计行）
     * @param {Array} headers    表头字符串数组
     * @param {Array} rows       二维数组（与表头列数一致；最后一行可传合计行）
     * @param {string} title     标题（如：2026-2027第一学期 伙食费收缴统计表）
     * @param {string} fileName  文件名
     * @param {Array} [colWidths] 可选列宽（wch）
     * -----------------------------------------------------------------
     */
    function exportMealFeeTable(headers, rows, title, fileName, colWidths) {
        if (!XLSX) { console.error('[ExcelExport] 未检测到 xlsx 库'); return Promise.resolve(false); }
        fileName = fileName || makeFileName('', '伙食费收缴统计表', '导出');
        var COLS = headers.length;
        var aoa = [[title], headers.slice()];
        var dataRows = rows || [];
        dataRows.forEach(function (row) {
            var r = [];
            for (var c = 0; c < COLS; c++) r.push(row[c] != null ? row[c] : '');
            aoa.push(r);
        });
        // 末行若为合计行（首格含「合计/总」），作为加粗合计行处理
        var sumRow = -1;
        if (dataRows.length) {
            var lastFirst = String(dataRows[dataRows.length - 1][0] || '');
            if (/合计|总/.test(lastFirst)) sumRow = aoa.length - 1;
        }
        var schoolName = (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';
        var foot = appendFooterRows(aoa, COLS, schoolName);

        var ws = XLSX.utils.aoa_to_sheet(aoa);
        ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } }].concat(foot.merges);
        ws['!cols'] = colWidths || autoColWidths(aoa, 1, aoa.length - 4);
        applyStandardSheetStyle(ws, COLS, aoa.length, { sumRow: sumRow, sumLabelEnd: 2 });

        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, sanitizeSheetName('伙食费收缴'));
        return saveWorkbook(wb, fileName);
    }

    /**
     * 收费类型下拉候选值（唯一数据源 SJ.Utils.FEE_TYPES 的 label）
     */
    function feeTypeLabels() {
        var types = (global.SJ && global.SJ.Utils && global.SJ.Utils.FEE_TYPES) || [];
        return types.map(function (t) { return t.label; });
    }

    /**
     * -----------------------------------------------------------------
     * 类型下拉注入：给已生成的 xlsx 补「数据验证下拉列表」
     * -----------------------------------------------------------------
     * 背景：xlsx-js-style（SheetJS 社区系）不支持写入 dataValidation。
     * 本函数在 XLSX.write 产出后用 JSZip 解包，做两件事：
     *   1) 追加隐藏工作表「类型选项」，候选值写入 A2:A(n+1)（inlineStr，不动 sharedStrings）
     *   2) 在目标工作表 XML 的 mergeCells 之后、hyperlinks/pageMargins 等之前
     *      注入 <dataValidations>（OOXML schema 顺序要求），list 公式引用隐藏表区域
     * 说明：不设 showErrorMessage —— 下拉只提供便利，手输/旧文件内容仍被接受，
     *       与导入端的容错归一化解析（rosterTypeKeyOf 等）完全兼容。
     * @param {ArrayBuffer|Uint8Array} wbout  XLSX.write({type:'array'}) 的产物
     * @param {object} opt { items: string[], targets: { 工作表名: ['O6:O20', ...] } }
     * @returns {Promise<Blob>} 注入后的 xlsx Blob；JSZip 缺失/失败时回退为原始 Blob
     */
    function withTypeDropdown(wbout, opt) {
        function fallback() {
            return Promise.resolve(new Blob([wbout], { type: 'application/octet-stream' }));
        }
        if (!opt || !opt.items || !opt.items.length || !opt.targets) return fallback();
        var JSZipLib = global.JSZip;
        if (!JSZipLib) { console.warn('[ExcelExport] 未检测到 JSZip，跳过类型下拉注入'); return fallback(); }

        function escXml(s) {
            return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }
        var OPT_SHEET = '类型选项';

        return JSZipLib.loadAsync(wbout).then(function (zip) {
            return Promise.all([
                zip.file('xl/workbook.xml').async('string'),
                zip.file('xl/_rels/workbook.xml.rels').async('string'),
                zip.file('[Content_Types].xml').async('string')
            ]).then(function (parts) {
                var wbXml = parts[0], relsXml = parts[1], ctXml = parts[2];

                // 1) 解析现有工作表：名称 → rId → 文件路径
                var nameToRid = {}, maxSheetId = 0;
                var sheetTags = wbXml.match(/<sheet\s[^>]*>/g) || [];
                sheetTags.forEach(function (tag) {
                    var nm = (tag.match(/\bname="([^"]*)"/) || [])[1];
                    var rid = (tag.match(/\br:id="([^"]*)"/) || [])[1];
                    var sid = parseInt((tag.match(/\bsheetId="(\d+)"/) || [])[1] || '0', 10);
                    if (nm && rid) nameToRid[nm] = rid;
                    if (sid > maxSheetId) maxSheetId = sid;
                });
                var ridToTarget = {}, maxRidNum = 0, maxSheetNum = 0;
                var relTags = relsXml.match(/<Relationship\s[^>]*>/g) || [];
                relTags.forEach(function (tag) {
                    var id = (tag.match(/\bId="([^"]*)"/) || [])[1];
                    var tg = (tag.match(/\bTarget="([^"]*)"/) || [])[1];
                    if (id && tg) ridToTarget[id] = tg;
                    var rm = /^rId(\d+)$/.exec(id || '');
                    if (rm && +rm[1] > maxRidNum) maxRidNum = +rm[1];
                    var sm = /worksheets\/sheet(\d+)\.xml$/.exec(tg || '');
                    if (sm && +sm[1] > maxSheetNum) maxSheetNum = +sm[1];
                });

                // 2) 追加隐藏「类型选项」工作表（inlineStr 写值）
                var newRid = 'rId' + (maxRidNum + 1);
                var newFile = 'sheet' + (maxSheetNum + 1) + '.xml';
                wbXml = wbXml.replace('</sheets>',
                    '<sheet name="' + escXml(OPT_SHEET) + '" sheetId="' + (maxSheetId + 1) +
                    '" state="hidden" r:id="' + newRid + '"/></sheets>');
                relsXml = relsXml.replace('</Relationships>',
                    '<Relationship Id="' + newRid +
                    '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/' +
                    newFile + '"/></Relationships>');
                ctXml = ctXml.replace('</Types>',
                    '<Override PartName="/xl/worksheets/' + newFile +
                    '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
                var rowsXml = '<row r="1"><c r="A1" t="inlineStr"><is><t>' + escXml(OPT_SHEET) + '</t></is></c></row>';
                opt.items.forEach(function (label, i) {
                    rowsXml += '<row r="' + (i + 2) + '"><c r="A' + (i + 2) +
                        '" t="inlineStr"><is><t>' + escXml(label) + '</t></is></c></row>';
                });
                var optXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
                    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
                    '<sheetData>' + rowsXml + '</sheetData></worksheet>';

                // 3) 各目标工作表注入 <dataValidations>
                var formula = "'" + OPT_SHEET + "'!$A$2:$A$" + (opt.items.length + 1);
                var anchors = ['<hyperlinks', '<printOptions', '<pageMargins', '<pageSetup',
                    '<headerFooter', '<rowBreaks', '<colBreaks', '<ignoredErrors', '<drawing'];
                function inject(xml, ranges) {
                    if (xml.indexOf('<dataValidations') >= 0) return xml;
                    var dv = '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="' +
                        escXml(ranges.join(' ')) + '"><formula1>' + escXml(formula) +
                        '</formula1></dataValidation></dataValidations>';
                    for (var i = 0; i < anchors.length; i++) {
                        var p = xml.indexOf(anchors[i]);
                        if (p >= 0) return xml.slice(0, p) + dv + xml.slice(p);
                    }
                    var mc = xml.indexOf('</mergeCells>');
                    if (mc >= 0) return xml.slice(0, mc + 13) + dv + xml.slice(mc + 13);
                    return xml.replace('</worksheet>', dv + '</worksheet>');
                }
                var jobs = [];
                Object.keys(opt.targets).forEach(function (sheetName) {
                    var ranges = opt.targets[sheetName];
                    if (!ranges || !ranges.length) return;
                    var rid = nameToRid[sheetName];
                    var target = rid && ridToTarget[rid];
                    if (!target) return;
                    var path = 'xl/' + target.replace(/^\//, '');
                    jobs.push(zip.file(path).async('string').then(function (xml) {
                        zip.file(path, inject(xml, ranges));
                    }));
                });

                zip.file('xl/workbook.xml', wbXml);
                zip.file('xl/_rels/workbook.xml.rels', relsXml);
                zip.file('[Content_Types].xml', ctXml);
                zip.file('xl/worksheets/' + newFile, optXml);
                return Promise.all(jobs).then(function () {
                    return zip.generateAsync({
                        type: 'blob',
                        mimeType: 'application/octet-stream',
                        compression: 'DEFLATE'
                    });
                });
            });
        }).catch(function (e) {
            console.warn('[ExcelExport] 类型下拉注入失败，按原文件导出：', e);
            return fallback();
        });
    }

    function sanitizeSheetName(name) {
        // Sheet名非法字符：: \ / ? * [ ]
        var safe = String(name).replace(/[:\\\/\?\*\[\]]/g, '_');
        if (safe.length > 31) safe = safe.substring(0, 31);
        return safe;
    }

    /**
     * 统一生成导出/模板文件名：学年 + 校名 + 学期 + 文种.xlsx
     * 例：2026-2027学年榮玲康胶队中小学第一学期全校学生花名册.xlsx
     * @param {string} [term]  学期名（如"2026-2027第一学期"），为空时自动取当前学期
     * @param {string} name    文种（如"学生名册"）
     * @param {string} type    类型："导出"忽略；"分班导出"等以"导出"结尾的→余下部分作前缀；
     *                         "模板/综合/分工作表"等→作文种后缀
     * @param {string} [dept]  已废弃（新规范不含部门段），保留形参仅为兼容旧调用
     */
    // 去除文本中的 emoji（用于导出文件名与文件内标题行，保持文件干净专业）
    function stripEmoji(s) {
        return String(s == null ? '' : s)
            .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu, '')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }

    // 拆分学期字符串："2026-2027第一学期" / "2026-2027学年第一学期" → { year:'2026-2027学年', term:'第一学期' }
    function splitTermParts(term) {
        var m = String(term == null ? '' : term).match(/(\d{4})\s*[-—–~至]\s*(\d{4})\s*(?:学年(?:度)?)?\s*(第一学期|第二学期)/);
        if (!m) return null;
        return { year: m[1] + '-' + m[2] + '学年', term: m[3] };
    }

    // 当前学期（导出文件名/标题兜底用）
    function currentTermSafe() {
        var U = global.SJ && global.SJ.Utils;
        return (U && typeof U.getCurrentTerm === 'function') ? (U.getCurrentTerm() || '') : '';
    }

    // 校名（中文）
    function schoolNameCN() {
        return (global.SJ && global.SJ.SCHOOL && global.SJ.SCHOOL.nameCN) || '';
    }

    /**
     * 统一拼装导出文件首行标题：学年 + 校名 + 学期 + 文种
     * 例：2026-2027学年榮玲康胶队中小学第一学期全校学生花名册
     * @param {string} term    学期（"2026-2027第一学期"），为空时自动取当前学期
     * @param {string} docName 文种（可含范围，如"全校学生花名册"）
     */
    function buildExportTitle(term, docName) {
        if (!term) term = currentTermSafe();
        var parts = splitTermParts(term);
        return (parts ? parts.year : '') + schoolNameCN() + (parts ? parts.term : '') + (docName || '');
    }

    function makeFileName(term, name, type, dept) {
        // 新规范：学年 + 校名 + 学期 + 文种（部门段不再进入文件名）
        if (!term) term = currentTermSafe();
        var docName = stripEmoji(name || '导出数据');
        var t = stripEmoji(type || '');
        if (t && t !== '导出') {
            if (/导出$/.test(t)) {
                var prefix = t.replace(/导出$/, '');
                if (prefix) docName = prefix + docName;   // 分班导出 → 分班学生名册
            } else {
                docName = docName + t;                    // 模板/综合/分工作表 → 文种后缀
            }
        }
        var parts = splitTermParts(term);
        var base = (parts ? parts.year : '') + schoolNameCN() + (parts ? parts.term : '') + docName;
        return base.replace(/[:\\\/\?\*\[\]]/g, '_') + '.xlsx';
    }

    /* ========== 暴露 ========== */
    /**
     * 根据单元格文字内容自动计算列宽，返回 [{wch}]。
     * 注意：applyStandardSheetStyle 使用等线 14pt（表头加粗），而 wch 按 11pt 标准字体标定，
     * 因此中文按 2.6、英文数字按 1.3 折算（14pt 实测比例），再加 2 留白，向上取整。
     * @param {Array<Array>} aoa 工作表数据（含表头）
     * @param {number} [fromRow] 从第几行开始统计（默认 0；有合并标题行时传 1）
     * @param {number} [toRow]   统计到第几行（不含；默认到末尾。用于排除合并的汇总/落款长文本行）
     * @param {number} [minW]    最小列宽（默认 6）
     * @param {number} [maxW]    最大列宽（默认 48）
     */
    function autoColWidths(aoa, fromRow, toRow, minW, maxW) {
        minW = minW || 6; maxW = maxW || 48;
        var start = fromRow || 0;
        var end = (typeof toRow === 'number') ? toRow : aoa.length;
        var widths = [];
        var maxCols = 0;
        for (var r = start; r < end && r < aoa.length; r++) {
            var row = aoa[r] || [];
            if (row.length > maxCols) maxCols = row.length;
            for (var c = 0; c < row.length; c++) {
                var v = row[c];
                if (v === null || v === undefined || v === '') continue;
                var s = String(v), w = 0;
                for (var i = 0; i < s.length; i++) w += (s.charCodeAt(i) > 255 ? 2.6 : 1.3);
                if (widths[c] === undefined || w > widths[c]) widths[c] = w;
            }
        }
        var cols = [];
        for (var j = 0; j < maxCols; j++) {
            cols.push({ wch: Math.min(maxW, Math.max(minW, Math.ceil((widths[j] || 0) + 2))) });
        }
        return cols;
    }

    /**
     * 统一保存工作簿：桌面版走「数据中心归档 + 导出完成弹窗」，浏览器环境才退回下载。
     * 直接 XLSX.writeFile 在 Electron 里等同浏览器下载，文件跑到“下载”文件夹，不归档也没有后续弹窗。
     */
    async function saveWorkbook(wb, fileName) {
        var name = String(fileName || '导出.xlsx');
        try {
            if (global.NativeBridge && typeof global.NativeBridge.saveExport === 'function') {
                var buf = await writeWbAsync(wb);
                var mk = global.__SJ_MODULE_KEY__ ||
                    (String(location.pathname || '').split('/').pop() || '').replace(/\.html?$/i, '') || '台账管理';
                return Promise.resolve(global.NativeBridge.saveExport(name, buf, mk)).then(function (savedPath) {
                    if (savedPath) {
                        if (global.SJ && SJ.Utils && SJ.Utils.exportDone) SJ.Utils.exportDone(name, savedPath);
                        return true;
                    }
                    if (global.SJ && SJ.Utils && SJ.Utils.alert) SJ.Utils.alert('导出失败：未能写入数据中心文件夹，请重试', 'error');
                    return false;
                }).catch(function (e) {
                    console.warn('[导出] 归档失败，回退下载:', e);
                    XLSX.writeFile(wb, name);
                    return true;
                });
            }
        } catch (e) {
            console.warn('[导出] 归档异常，回退下载:', e);
        }
        XLSX.writeFile(wb, name);
        return Promise.resolve(true);
    }

    global.ExcelExport = {
        XLSX: XLSX,
        STUDENT_HEADERS: STUDENT_HEADERS,
        TEACHER_HEADERS: TEACHER_HEADERS,
        ROSTER_STUDENT_HEADERS: ROSTER_STUDENT_HEADERS,
        STUDENT_IMPORT_MAP: STUDENT_IMPORT_MAP,
        TEACHER_IMPORT_MAP: TEACHER_IMPORT_MAP,
        SCORE_IMPORT_MAP: SCORE_IMPORT_MAP,
        buildStudentRows: buildStudentRows,
        exportAllStudents: exportAllStudents,
        exportStudentsByFilter: exportStudentsByFilter,
        exportTeachers: exportTeachers,
        buildTeacherRosterSheet: buildTeacherRosterSheet,
        exportTeacherProfileExcel: exportTeacherProfileExcel,
        readTeacherProfiles: readTeacherProfiles,
        exportStudentRoster: exportStudentRoster,
        exportStudentProfileExcel: exportStudentProfileExcel,
        exportStudentRosterByClass: exportStudentRosterByClass,
        exportCustom: exportCustom,
        exportMoralTable: exportMoralTable,
        exportMealFeeTable: exportMealFeeTable,
        exportTitledTable: exportTitledTable,
        exportTitledSheets: exportTitledSheets,
        withTypeDropdown: withTypeDropdown,
        feeTypeLabels: feeTypeLabels,
        makeFileName: makeFileName,
        buildExportTitle: buildExportTitle,
        splitTermParts: splitTermParts,
        stripEmoji: stripEmoji,
        importExcel: importExcel,
        applyStandardSheetStyle: applyStandardSheetStyle,
        autoColWidths: autoColWidths,
        appendFooterRows: appendFooterRows,
        saveWorkbook: saveWorkbook
    };


    /* [SJ_PERF3] 导出入口统一显示"正在生成 Excel"临时浮层（fixed 定位、结束即移除，不改动页面任何布局） */
    (function () {
        var api = global.ExcelExport;
        ['exportAllStudents', 'exportStudentsByFilter', 'exportTeachers', 'exportTeacherProfileExcel',
         'exportStudentRoster', 'exportStudentProfileExcel', 'exportStudentRosterByClass', 'exportCustom',
         'exportMoralTable', 'exportMealFeeTable', 'exportTitledTable', 'exportTitledSheets'].forEach(function (n) {
            var fn = api[n];
            if (typeof fn !== 'function') return;
            api[n] = function () {
                var r = fn.apply(this, arguments);
                if (r && typeof r.then === 'function') {
                    __busyAdd();
                    r.then(function () { __busyDone(); }, function () { __busyDone(); });
                }
                return r;
            };
        });
    })();

})(window);
