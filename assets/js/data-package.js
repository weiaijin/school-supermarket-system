/**
 * ===================================================================
 * data-package.js  校超市管理系统 ↔ 主系统 数据包
 * ===================================================================
 * 作用：
 *   1) 导出：把本系统全部台账数据打成 sj-dept-package（dept=cs）JSON，
 *      主系统「系统设置 → 子系统数据导入 → 导入校超市数据包」可直接合并。
 *   2) 导入：读取本系统数据包（换机迁移）或主系统反向导出的校超市数据包，
 *      按台账记录 id 合并，或整表覆盖。
 *
 * 包格式（v2）：
 *   { type:'sj-dept-package', version:2, dept:'cs', source:'校超市管理系统',
 *     exportedAt, term, counts:{datasets,records}, data:{ 数据集名: 数据 } }
 *   data 的键：标准数据集用 SJ.KEYS 名，值与页面直接读写的本地存储结构一致
 *   （按学期存储的台账为 { 学期: [记录] }）。
 * ===================================================================
 */
(function (global) {
    'use strict';

    var SJ = global.SJ;
    if (!SJ || !SJ.Store) return;

    var Store = SJ.Store;
    var KEYS = SJ.KEYS || {};

    var PKG_TYPE = 'sj-dept-package';
    var PKG_VERSION = 2;
    var DEPT = 'cs';
    var DEPT_NAME = '校超市';

    /* 本系统业务数据集：仅这些键会写入 / 接受数据包 */
    var SPEC = [
        { key: 'SUPERMARKET_LEDGER', label: '超市台账', icon: 'bi-cart3' },
        { key: 'SUPERMARKET_BATCHES', label: '进货批次数量', icon: 'bi-box-seam' },
        { key: 'SUPERMARKET_OVERRIDE', label: '进货单金额覆盖', icon: 'bi-cash-coin' }
    ];
    var SPEC_BY = {};
    SPEC.forEach(function (d) { SPEC_BY[d.key] = d; });

    var DEPT_NAMES = { office: '办公室', jwc: '教务处', cwc: '财务处', zjc: '政教处', zwc: '总务处', cs: '校超市', sj: '实时教学运行' };

    /* ================= 基础工具 ================= */
    function storeOf(name) { return KEYS[name] || name; }
    function asArr(v) { return Array.isArray(v) ? v : []; }
    function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
    function clone(v) { try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; } }
    function isEmpty(v) {
        if (v === null || v === undefined) return true;
        if (Array.isArray(v)) return v.length === 0;
        if (typeof v === 'object') return Object.keys(v).length === 0;
        if (typeof v === 'string') return !v.trim();
        return false;
    }
    function msg(e) { return (e && (e.message || e.msg)) || String(e); }
    function fmtNum(n) { return String(n == null ? 0 : n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
    function fmtTerm(t) { return String(t == null ? '' : t); }
    function fmtTime(iso) {
        if (!iso) return '未知';
        try { var d = new Date(iso); if (isNaN(d.getTime())) return String(iso); return d.toLocaleString('zh-CN', { hour12: false }); }
        catch (e) { return String(iso); }
    }
    function esc(v) {
        return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function countOf(v) {
        if (v === null || v === undefined) return 0;
        if (Array.isArray(v)) return v.length;
        if (typeof v === 'object') {
            var n = 0;
            Object.keys(v).forEach(function (k) { n += countOf(v[k]); });
            return n;
        }
        return 1;
    }
    function kindOf(v) {
        if (Array.isArray(v)) return 'array';
        if (isObj(v)) {
            var ks = Object.keys(v);
            if (ks.length && ks.every(function (k) { return Array.isArray(v[k]); })) return 'terms';
            return 'object';
        }
        return 'setting';
    }
    function labelOf(k) { return (SPEC_BY[k] && SPEC_BY[k].label) || k; }
    function acceptKey(k) { return !!SPEC_BY[k]; }
    function normTerm(t) {
        var s = String(t == null ? '' : t).trim();
        if (!s) return s;
        try { if (SJ.Utils && typeof SJ.Utils.normalizeTerm === 'function') return SJ.Utils.normalizeTerm(s) || s; } catch (e) {}
        return s;
    }
    /* 包内学期写法对齐到本系统口径（主系统用「2026-2027学年第一学期」，本系统用「2026-2027第一学期」） */
    function normIncoming(inc) {
        if (Array.isArray(inc)) {
            return inc.map(function (r) {
                if (!r || typeof r !== 'object' || !('term' in r)) return r;
                var c = clone(r);
                c.term = normTerm(c.term);
                return c;
            });
        }
        if (isObj(inc)) {
            var out = {}, termMap = kindOf(inc) === 'terms';
            Object.keys(inc).forEach(function (k) {
                var nk = termMap ? normTerm(k) : k;
                var v = inc[k];
                if (Array.isArray(v)) {
                    out[nk] = v.map(function (r) {
                        if (!r || typeof r !== 'object' || !('term' in r)) return r;
                        var c = clone(r);
                        c.term = nk;
                        return c;
                    });
                } else out[nk] = clone(v);
            });
            return out;
        }
        return inc;
    }

    /* ================= 采集 / 打包 ================= */
    function collect() {
        var data = {}, rows = [];
        SPEC.forEach(function (d) {
            var v = Store.getJSON(storeOf(d.key));
            if (isEmpty(v)) return;
            data[d.key] = v;
            rows.push({ key: d.key, label: d.label, icon: d.icon, count: countOf(v), kind: kindOf(v) });
        });
        return { data: data, rows: rows };
    }

    function buildPackage() {
        var c = collect();
        var total = 0;
        c.rows.forEach(function (r) { total += r.count; });
        var term = (SJ.Utils && SJ.Utils.getCurrentTerm) ? SJ.Utils.getCurrentTerm() : '';
        return {
            type: PKG_TYPE,
            version: PKG_VERSION,
            dept: DEPT,
            app: DEPT_NAME + '管理系统',
            source: DEPT_NAME + '管理系统',
            exportedAt: new Date().toISOString(),
            term: normTerm(term),
            counts: { datasets: c.rows.length, records: total },
            data: c.data
        };
    }

    function pkgData(pkg) {
        if (!pkg) return {};
        if (isObj(pkg.data)) return pkg.data;
        var out = {};
        Object.keys(pkg).forEach(function (k) {
            if (['type', 'version', 'source', 'exportedAt', 'term', 'counts', 'dept', 'app'].indexOf(k) >= 0) return;
            out[k] = pkg[k];
        });
        return out;
    }

    function pkgDept(pkg) {
        if (!pkg) return '';
        if (pkg.dept) return String(pkg.dept);
        var src = String(pkg.source || pkg.app || '');
        if (src.indexOf(DEPT_NAME) >= 0) return DEPT;
        for (var k in DEPT_NAMES) {
            if (k !== DEPT && src.indexOf(DEPT_NAMES[k]) >= 0) return k;
        }
        return '';
    }

    /* 严格校验数据包归属：只接受本系统的数据包（或主系统按本部门白名单反向导出的包） */
    function blockReason(pkg) {
        if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return '文件内容不是有效的数据包。';
        if (pkg.type && pkg.type !== PKG_TYPE) return '这不是本系统的数据包文件，已拒绝导入。';
        var d = pkgDept(pkg);
        if (d) {
            if (d !== DEPT) {
                var dn = DEPT_NAMES[d] || d;
                return '这是「' + dn + '」的数据包，不能导入' + DEPT_NAME + '管理系统。请到「' + dn +
                    '管理系统」中导入；各子系统的数据包互不通用。';
            }
            return '';
        }
        var data = pkgData(pkg);
        var foreign = Object.keys(data).filter(function (k) { return !acceptKey(k) && !isEmpty(data[k]); });
        if (foreign.length) {
            return '这个数据包来源不明，且含有' + DEPT_NAME + '管理系统不使用的数据集（' + foreign.slice(0, 3).join('、') +
                (foreign.length > 3 ? ' 等' : '') + '），已拒绝导入。请使用本系统导出的数据包。';
        }
        return '';
    }

    /* ================= 合并 / 对比 ================= */
    function keyOfRec(r) {
        if (r && typeof r === 'object' && r.id !== undefined && r.id !== null && r.id !== '') return 'id:' + r.id;
        try { return 'j:' + JSON.stringify(r); } catch (e) { return 's:' + String(r); }
    }
    /* 预览统计口径必须与 mergeArray 一致，否则界面显示「新增 N 条」而落库却是更新 */
    function diffArray(local, incoming) {
        var cur = asArr(local), idx = {}, free = [];
        cur.forEach(function (r, i) {
            if (r && typeof r === 'object' && r.id != null) idx['id:' + r.id] = i;
            else free.push(i);
        });
        var add = 0, upd = 0, same = 0, fp = 0;
        asArr(incoming).forEach(function (r) {
            if (r && typeof r === 'object' && r.id != null) {
                var k = 'id:' + r.id;
                if (idx[k] === undefined) { add++; return; }
                if (JSON.stringify(cur[idx[k]]) === JSON.stringify(r)) same++; else upd++;
                return;
            }
            var jk = 'j:' + JSON.stringify(r), hit = false;
            for (var i = 0; i < free.length; i++) {
                if ('j:' + JSON.stringify(cur[free[i]]) === jk) { hit = true; break; }
            }
            if (hit) { same++; return; }
            if (fp < free.length) { upd++; fp++; return; }
            add++;
        });
        return { add: add, upd: upd, same: same };
    }
    function diffValue(local, incoming) {
        if (Array.isArray(incoming)) return diffArray(local, incoming);
        if (isObj(incoming)) {
            var base = isObj(local) ? local : {};
            var add = 0, upd = 0, same = 0, terms = 0;
            Object.keys(incoming).forEach(function (t) {
                var a = incoming[t], b = base[t];
                if (Array.isArray(a)) {
                    terms++;
                    var r = diffArray(b, a);
                    add += r.add; upd += r.upd; same += r.same;
                } else if (JSON.stringify(a) === JSON.stringify(b)) same++;
                else upd++;
            });
            return { add: add, upd: upd, same: same, terms: terms };
        }
        return { add: 0, upd: 1, same: 0 };
    }
    function mergeArray(local, incoming, stat) {
        var cur = clone(asArr(local)), idx = {}, free = [], used = {};
        cur.forEach(function (r, i) {
            if (r && typeof r === 'object' && r.id != null) idx['id:' + r.id] = i;
            else free.push(i);              // 无 id 记录的可更新位置
        });
        var fp = 0;
        asArr(incoming).forEach(function (r) {
            if (!r) return;
            if (typeof r === 'object' && r.id != null) {
                var k = 'id:' + r.id;
                if (idx[k] !== undefined) { cur[idx[k]] = clone(r); used[idx[k]] = 1; }
                else { cur.push(clone(r)); idx[k] = cur.length - 1; used[cur.length - 1] = 1; }
                return;
            }
            /* 无 id 记录没有稳定业务键：内容完全一致则不动（一样的不变），
               内容变了按位置替换（变动的更新）；原实现把变动当成新增追加，
               本机 idx 又没索引无 id 记录，导致每导一次就多一条、只有覆盖导入才对。 */
            var jk = 'j:' + JSON.stringify(r), hit = -1;
            for (var i = 0; i < free.length; i++) {
                if ('j:' + JSON.stringify(cur[free[i]]) === jk) { hit = free[i]; break; }
            }
            if (hit >= 0) { used[hit] = 1; return; }
            if (fp < free.length) { cur[free[fp]] = clone(r); used[free[fp]] = 1; fp++; return; }
            cur.push(clone(r)); free.push(cur.length - 1); used[cur.length - 1] = 1; fp++;
        });
        /* 权威快照对齐：数据包是本部门业务的完整快照，包内没有的本机记录要同步清除，
           与覆盖导入口径一致（上次「一样的不变、变动的更新」之外的另一半）。
           包内该键为空数组时不动本机，避免把整学期台账误清空。 */
        if (asArr(incoming).length) {
            var out = [], removed = 0;
            cur.forEach(function (r, i) { if (used[i]) out.push(r); else removed++; });
            if (removed && stat) stat.removed = (stat.removed || 0) + removed;
            return out;
        }
        return cur;
    }

    /* ================= 导入预览 ================= */
    function analyze(pkg) {
        var raw = pkgData(pkg);
        var rows = [], total = 0, recognized = 0;
        SPEC.forEach(function (d) {
            if (raw[d.key] === undefined || isEmpty(raw[d.key])) return;
            var inc = normIncoming(raw[d.key]);
            var local = Store.getJSON(storeOf(d.key));
            var df = diffValue(local, inc);
            rows.push({
                key: d.key, label: d.label, icon: d.icon,
                inCount: countOf(inc), localCount: countOf(local),
                add: df.add, upd: df.upd, same: df.same,
                terms: df.terms || 0, kind: kindOf(inc)
            });
            total += countOf(inc);
            recognized++;
        });
        return {
            rows: rows, total: total, recognized: recognized,
            dept: pkgDept(pkg),
            source: pkg.source || pkg.app || '未知来源',
            exportedAt: pkg.exportedAt || '',
            term: pkg.term || '',
            version: pkg.version || 1
        };
    }

    /* ================= 导入落库 ================= */
    function applyPackage(pkg, mode) {
        var _blocked = blockReason(pkg);
        if (_blocked) {
            return { added: 0, updated: 0, same: 0, keys: 0, failed: [_blocked], blocked: true };
        }
        var overwrite = mode === 'overwrite';
        var raw = pkgData(pkg);
        var res = { added: 0, updated: 0, same: 0, keys: 0, failed: [], removed: 0 };
        var stat = { removed: 0 };
        SPEC.forEach(function (d) {
            if (raw[d.key] === undefined || isEmpty(raw[d.key])) return;
            try {
                var inc = normIncoming(raw[d.key]);
                var store = storeOf(d.key);
                var local = Store.getJSON(store);
                var df = diffValue(local, inc);
                var out;
                if (overwrite) {
                    out = inc;
                    res.updated += countOf(inc);
                } else if (Array.isArray(inc)) {
                    out = mergeArray(local, inc, stat);
                    res.added += df.add; res.updated += df.upd; res.same += df.same;
                } else if (isObj(inc)) {
                    var base = isObj(local) ? clone(local) : {};
                    Object.keys(inc).forEach(function (t) {
                        var a = inc[t], b = base[t];
                        if (Array.isArray(a)) {
                            var r = diffArray(b, a);
                            res.added += r.add; res.updated += r.upd; res.same += r.same;
                            base[t] = mergeArray(b, a, stat);
                        } else {
                            if (JSON.stringify(a) === JSON.stringify(b)) res.same++;
                            else res.updated++;
                            base[t] = clone(a);
                        }
                    });
                    out = base;
                } else {
                    res.updated++;
                    out = inc;
                }
                Store.setJSON(store, out);
                res.keys++;
            } catch (e) {
                res.failed.push(labelOf(d.key) + '（' + msg(e) + '）');
            }
        });
        res.removed = stat.removed;
        /* 关键：立即落盘，避免「导入完成 → 页面刷新」之间数据还在内存里没写进 IndexedDB */
        try { if (typeof Store.flush === 'function') Store.flush(); } catch (e2) {}
        return res;
    }

    /* ================= 保存文件 ================= */
    function fileName(prefix) {
        var d = new Date();
        var stamp = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
        return DEPT_NAME + '管理系统_' + prefix + '_' + stamp + '.json';
    }

    function saveText(text, name, cb) {
        var B = global.NativeBridge;
        /* 桌面版：直接写入数据中心\当前学期\数据包，不弹任何另存为窗口 */
        if (B && typeof B.savePackage === 'function') {
            try {
                var bufP = new TextEncoder().encode(text);
                B.savePackage(name, bufP.buffer).then(function (r) {
                    if (r && r.ok && r.path) cb({ ok: true, name: name, path: r.path });
                    else cb({ ok: false, msg: (r && r.msg) || '写入文件失败' });
                }).catch(function (e) {
                    try {
                        var blob0 = new Blob([text], { type: 'application/json' });
                        var a0 = document.createElement('a');
                        a0.href = URL.createObjectURL(blob0);
                        a0.download = name;
                        document.body.appendChild(a0); a0.click();
                        setTimeout(function () { URL.revokeObjectURL(a0.href); a0.remove(); }, 1500);
                        cb({ ok: true, name: name });
                    } catch (e3) { cb({ ok: false, msg: msg(e3) }); }
                });
                return;
            } catch (e) { /* 落到下面的旧通道 */ }
        }
        if (B && typeof B.saveFileAs === 'function') {
            try {
                var buf0 = new TextEncoder().encode(text);
                B.saveFileAs(name, buf0.buffer, '数据包').then(function (r) {
                    if (r && r.ok && r.path) cb({ ok: true, name: name, path: r.path });
                    else if (r && r.canceled) cb({ ok: false, canceled: true });
                    else cb({ ok: false, msg: (r && r.msg) || '写入文件失败' });
                }).catch(function (e) { cb({ ok: false, msg: msg(e) }); });
                return;
            } catch (e) { /* 落到下面的旧通道 */ }
        }
        if (B && typeof B.saveFile === 'function') {
            try {
                var buf = new TextEncoder().encode(text);
                B.saveFile(name, buf.buffer).then(function (ok) {
                    cb(ok ? { ok: true, name: name } : { ok: false, canceled: true });
                }).catch(function (e) { cb({ ok: false, msg: msg(e) }); });
                return;
            } catch (e) { /* 落到浏览器下载 */ }
        }
        try {
            var blob = new Blob([text], { type: 'application/json' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = name;
            document.body.appendChild(a); a.click();
            setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
            cb({ ok: true, name: name });
        } catch (e2) { cb({ ok: false, msg: msg(e2) }); }
    }

    /* ================= 界面 ================= */
    var CSS_ID = 'dpCss';

    function ensureCss() {
        if (document.getElementById(CSS_ID)) return;
        var css = [
            '#acctMask .acct-box{background:var(--ds-bg-elev-2,#f7f8fa);color:var(--ds-text,#1f1f1f);}',
            '#acctMask .acct-group{background:var(--ds-bg-elev-1,#fff);border-color:var(--ds-line,#eef0f3);}',
            '#acctMask .acct-item{background:var(--ds-bg-elev-1,#fff);border-bottom-color:var(--ds-line,#f2f3f5);}',
            '#acctMask .acct-item:hover{background:var(--ds-bg-hover,#f8fafc);}',
            '#acctMask .acct-item-name{color:var(--ds-text,#1f1f1f);}',
            '#acctMask .acct-item-desc,#acctMask .acct-group-title{color:var(--ds-text-3,#8c8c8c);}',
            '#acctMask .acct-item-ico{background:color-mix(in srgb,var(--ds-accent,#1677ff) 12%,transparent);color:var(--ds-accent-text,#1677ff);}',
            '#acctMask .acct-subheader h4{color:var(--ds-text,#1f1f1f);}',
            '#acctMask .acct-input{background:var(--ds-bg-elev-1,#fff);border-color:var(--ds-line-2,#d9d9d9);color:var(--ds-text,#1f1f1f);}',
            '#acctMask .acct-back{color:var(--ds-text-2,#595959);}',
            '#acctMask .acct-back:hover{background:var(--ds-bg-hover,#ececf0);}',
            '#acctMask .acct-toast{background:var(--ds-bg-elev-1,#fff);color:var(--ds-text,#1f1f1f);}',

            '.dp{padding-bottom:6px;}',
            '.dp-sub{display:flex;align-items:center;gap:6px;padding:12px 0 4px;}',
            '.dp-sub h4{margin:0;font-size:15px;font-weight:600;color:var(--ds-text,#1f1f1f);}',
            '.dp-hero{display:flex;align-items:center;gap:12px;margin-top:12px;padding:14px;border-radius:12px;',
            '  background:linear-gradient(135deg,color-mix(in srgb,var(--ds-accent,#1e3c72) 16%,transparent),transparent);',
            '  border:1px solid var(--ds-line,#e8ecf2);}',
            '.dp-hero i{width:42px;height:42px;display:grid;place-items:center;border-radius:12px;font-size:20px;',
            '  background:var(--ds-bg-elev-1,#fff);color:var(--ds-accent-text,#2f6fbb);}',
            '.dp-hero b{display:block;font-size:14px;color:var(--ds-text,#1f1f1f);}',
            '.dp-hero span{display:block;margin-top:3px;font-size:12px;color:var(--ds-text-3,#8c8c8c);}',
            '.dp-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:10px;}',
            '.dp-kpi{padding:10px;border-radius:10px;background:var(--ds-bg-elev-1,#fff);border:1px solid var(--ds-line,#eef0f3);text-align:center;}',
            '.dp-kpi b{display:block;font-size:17px;line-height:1.2;color:var(--ds-text,#1f1f1f);}',
            '.dp-kpi span{display:block;margin-top:2px;font-size:11px;color:var(--ds-text-3,#8c8c8c);}',
            '.dp-title{margin:16px 8px 6px;font-size:12px;font-weight:600;color:var(--ds-text-3,#8c8c8c);letter-spacing:.4px;}',
            '.dp-list{max-height:232px;overflow:auto;border:1px solid var(--ds-line,#eef0f3);border-radius:10px;background:var(--ds-bg-elev-1,#fff);}',
            '.dp-row{display:flex;align-items:center;gap:10px;padding:9px 12px;border-bottom:1px solid var(--ds-divider,#f4f5f7);font-size:13px;}',
            '.dp-row:last-child{border-bottom:0;}',
            '.dp-row i{color:var(--ds-accent-text,#2f6fbb);font-size:14px;width:16px;text-align:center;}',
            '.dp-row .dp-name{flex:1;min-width:0;color:var(--ds-text,#1f1f1f);}',
            '.dp-row .dp-count{color:var(--ds-text-3,#8c8c8c);font-size:12px;white-space:nowrap;}',
            '.dp-row .dp-delta{font-size:11px;white-space:nowrap;}',
            '.dp-up{color:var(--ds-ok,#52c41a);}',
            '.dp-add{color:var(--ds-accent-text,#1677ff);}',
            '.dp-nm{color:var(--ds-warn,#faad14);font-weight:600;}',
            '.dp-note{margin-top:10px;padding:10px 12px;border-radius:8px;font-size:12px;line-height:1.7;',
            '  background:var(--ds-bg-sunken,#f5f7fa);color:var(--ds-text-2,#595959);border:1px solid var(--ds-line,#eef0f3);}',
            '.dp-warn{margin-top:10px;padding:10px 12px;border-radius:8px;font-size:12px;line-height:1.7;',
            '  background:color-mix(in srgb,var(--ds-warn,#faad14) 12%,transparent);color:var(--ds-text,#7a5200);}',
            '.dp-actions{display:flex;gap:10px;margin-top:14px;}',
            '.dp-btn{flex:1;height:40px;border-radius:8px;border:1px solid transparent;font-size:14px;font-weight:500;cursor:pointer;font-family:inherit;}',
            '.dp-btn.primary{background:var(--ds-accent,#1677ff);color:var(--ds-accent-ink,#fff);}',
            '.dp-btn.primary:hover{filter:brightness(1.06);}',
            '.dp-btn.primary:disabled{opacity:.55;cursor:not-allowed;}',
            '.dp-btn.ghost{background:var(--ds-bg-elev-3,#eef0f3);color:var(--ds-text-2,#595959);}',
            '.dp-msg{margin-top:10px;font-size:12px;line-height:1.6;display:none;}',
            '.dp-msg.show{display:block;}',
            '.dp-msg.ok{color:var(--ds-ok,#3f9c35);}',
            '.dp-msg.err{color:var(--ds-danger,#ff4d4f);}',
            '.dp-drop{display:flex;flex-direction:column;align-items:center;gap:6px;margin-top:14px;padding:26px 16px;',
            '  border:1px dashed var(--ds-line-2,#cfd8e3);border-radius:12px;background:var(--ds-bg-elev-1,#fff);cursor:pointer;text-align:center;}',
            '.dp-drop:hover{border-color:var(--ds-accent,#1677ff);}',
            '.dp-drop i{font-size:26px;color:var(--ds-accent-text,#1677ff);}',
            '.dp-drop b{font-size:14px;color:var(--ds-text,#1f1f1f);}',
            '.dp-drop span{font-size:12px;color:var(--ds-text-3,#8c8c8c);line-height:1.6;}',
            '.dp-file{display:flex;align-items:center;gap:10px;margin-top:12px;padding:12px;border-radius:10px;',
            '  background:var(--ds-bg-elev-1,#fff);border:1px solid var(--ds-line,#eef0f3);}',
            '.dp-file i{font-size:20px;color:var(--ds-accent-text,#1677ff);}',
            '.dp-file b{display:block;font-size:13px;color:var(--ds-text,#1f1f1f);word-break:break-all;}',
            '.dp-file span{display:block;margin-top:2px;font-size:11px;color:var(--ds-text-3,#8c8c8c);}',
            '.dp-term{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;padding:9px 12px;border-radius:9px;',
            '  background:var(--ds-bg-sunken,#f5f7fa);border:1px solid var(--ds-line,#eef0f3);font-size:12px;color:var(--ds-text-2,#595959);}',
            '.dp-term label{display:flex;align-items:center;gap:7px;cursor:pointer;font-weight:600;color:var(--ds-text,#1f1f1f);}',
            '.dp-term span{font-size:11px;color:var(--ds-text-3,#8c8c8c);}',
            '.dp-modes{display:flex;gap:8px;margin-top:10px;}',
            '.dp-mode{flex:1;display:flex;gap:8px;align-items:flex-start;padding:10px;border-radius:9px;cursor:pointer;',
            '  border:1px solid var(--ds-line,#e8ecf2);background:var(--ds-bg-elev-1,#fff);}',
            '.dp-mode input{margin-top:2px;}',
            '.dp-mode b{display:block;font-size:12px;color:var(--ds-text,#1f1f1f);}',
            '.dp-mode span{display:block;margin-top:2px;font-size:10px;line-height:1.5;color:var(--ds-text-3,#8c8c8c);}',
            '.dp-result{text-align:center;padding:18px 8px 4px;}',
            '.dp-result i{font-size:36px;color:var(--ds-ok,#3f9c35);}',
            '.dp-result h5{margin:8px 0 4px;font-size:16px;color:var(--ds-text,#1f1f1f);}',
            '.dp-result p{margin:0;font-size:12px;color:var(--ds-text-3,#8c8c8c);line-height:1.8;}'
        ].join('');
        var st = document.createElement('style');
        st.id = CSS_ID;
        st.textContent = css;
        document.head.appendChild(st);
    }

    function heroHtml(title, sub, icon) {
        return '<div class="dp-hero"><i class="bi ' + icon + '"></i><div><b>' + esc(title) + '</b><span>' + esc(sub) + '</span></div></div>';
    }

    function backHtml(title) {
        return '<div class="dp-sub"><button type="button" class="acct-back" data-dp="back" aria-label="返回"><i class="bi bi-chevron-left"></i></button><h4>' + esc(title) + '</h4></div>';
    }

    /* ---- 导出面板 ---- */
    function renderExport(host) {
        ensureCss();
        var c = collect();
        var total = 0;
        c.rows.forEach(function (r) { total += r.count; });
        var term = (SJ.Utils && SJ.Utils.getCurrentTerm) ? SJ.Utils.getCurrentTerm() : '';
        var firstKey = SPEC.length ? SPEC[0].key : '';
        var firstCount = firstKey && c.data[firstKey] ? countOf(c.data[firstKey]) : 0;
        function rowsHtml(list) {
            return list.map(function (r) {
                return '<div class="dp-row"><i class="bi ' + r.icon + '"></i>' +
                    '<span class="dp-name">' + esc(r.label) + '</span>' +
                    '<span class="dp-count">' + fmtNum(r.count) + ' 条</span></div>';
            }).join('');
        }

        host.innerHTML = backHtml('导出数据包') +
            heroHtml(DEPT_NAME + '数据包 · .json', '当前学期：' + (fmtTerm(term) || '未设置'), 'bi-box-seam') +
            '<div class="dp-kpis">' +
              '<div class="dp-kpi"><b>' + fmtNum(c.rows.length) + '</b><span>数据集</span></div>' +
              '<div class="dp-kpi"><b>' + fmtNum(total) + '</b><span>记录</span></div>' +
              '<div class="dp-kpi"><b>' + fmtNum(firstCount) + '</b><span>' + esc((SPEC_BY[firstKey] && SPEC_BY[firstKey].label) || '主台账') + '</span></div>' +
            '</div>' +
            (c.rows.length ? '<div class="dp-title">' + DEPT_NAME + '台账数据（全部学期）</div><div class="dp-list">' + rowsHtml(c.rows) + '</div>'
                           : '<div class="dp-note">当前系统还没有可导出的数据，请先录入后再导出。</div>') +
            '<div class="dp-note">导出后直接存到「数据中心 \\ 当前学期 \\ 数据包」，不弹另存为窗口；导出完成后在「导出完成」窗口可一键打开所在文件夹。拿到文件后在主系统「系统设置 → 子系统数据导入 → 导入' + DEPT_NAME + '数据包」选择它，即可把数据合并进主系统；账号与登录状态不会写入数据包。</div>' +
            '<div class="dp-actions">' +
              '<button type="button" class="dp-btn ghost" data-dp="back">返回</button>' +
              '<button type="button" class="dp-btn primary" data-dp="doExport"' + (c.rows.length ? '' : ' disabled') + '>导出数据包</button>' +
            '</div>' +
            '<div class="dp-msg" id="dpExpMsg"></div>';

        var msgEl = host.querySelector('#dpExpMsg');
        var btn = host.querySelector('[data-dp="doExport"]');
        function say(text, type) {
            msgEl.className = 'dp-msg show ' + (type || '');
            msgEl.textContent = text;
        }
        if (btn) btn.addEventListener('click', function () {
            var pkg = buildPackage();
            if (!pkg.counts.datasets) { say('没有可导出的数据。', 'err'); return; }
            btn.disabled = true;
            var old = btn.textContent;
            btn.textContent = '正在导出…';
            var name = fileName('数据包');
            saveText(JSON.stringify(pkg, null, 2), name, function (r) {
                btn.disabled = false;
                btn.textContent = old;
                if (r.ok) {
                    if (r.path && global.SJ && SJ.Utils && SJ.Utils.exportDone) {
                        SJ.Utils.exportDone(r.name, r.path);
                    }
                    say('已导出：' + r.name + '（' + pkg.counts.datasets + ' 个数据集 / ' + pkg.counts.records + ' 条记录）' +
                        (r.path ? ' · ' + r.path : ''), 'ok');
                } else if (r.canceled) {
                    say('已取消导出。', '');
                } else {
                    say('导出失败：' + (r.msg || '未知错误'), 'err');
                }
            });
        });
    }

    /* ---- 导入面板 ---- */
    function renderImport(host) {
        ensureCss();
        host.innerHTML = backHtml('导入数据包') +
            heroHtml('从数据包恢复 / 迁移', '支持本系统导出的数据包，也支持主系统反向导出的' + DEPT_NAME + '数据包', 'bi-box-arrow-in-down') +
            '<label class="dp-drop" id="dpDrop">' +
              '<i class="bi bi-cloud-arrow-up"></i>' +
              '<b>选择数据包文件</b>' +
              '<span>仅支持 .json；文件只在本机读取，不会上传</span>' +
              '<input type="file" accept=".json,application/json" id="dpFile" hidden>' +
            '</label>' +
            '<div class="dp-note">导入只影响本系统数据，不会修改主系统；账号、密码与登录状态不会被数据包覆盖。</div>' +
            '<div class="dp-msg" id="dpImpMsg"></div>';

        var input = host.querySelector('#dpFile');
        var msgEl = host.querySelector('#dpImpMsg');
        function say(text, type) {
            msgEl.className = 'dp-msg show ' + (type || '');
            msgEl.textContent = text;
        }
        if (input) input.addEventListener('change', function () {
            var f = input.files && input.files[0];
            if (!f) return;
            var fr = new FileReader();
            fr.onload = function (e) {
                var pkg;
                try { pkg = JSON.parse(e.target.result); }
                catch (err) { say('文件不是有效的数据包（JSON 解析失败）。', 'err'); return; }
                var blockedMsg = blockReason(pkg);
                if (blockedMsg) { say(blockedMsg, 'err'); try { input.value = ''; } catch (e2) { } return; }
                var info = analyze(pkg);
                if (!info.recognized) {
                    say('这个文件里没有' + DEPT_NAME + '可识别的数据集，请确认选择的是「' + DEPT_NAME + '数据包」。', 'err');
                    return;
                }
                renderPreview(host, pkg, info, f.name);
            };
            fr.onerror = function () { say('文件读取失败，请重试。', 'err'); };
            fr.readAsText(f);
        });
    }

    function renderPreview(host, pkg, info, fileName) {
        var rows = info.rows.map(function (r) {
            var delta = '<span class="dp-delta"><span class="dp-add">新增 ' + fmtNum(r.add) + '</span> · <span class="dp-up">更新 ' + fmtNum(r.upd) + '</span>' +
                (r.terms ? ' · ' + r.terms + ' 个学期' : '') + '</span>';
            return '<div class="dp-row"><i class="bi ' + r.icon + '"></i>' +
                '<span class="dp-name">' + esc(r.label) + '</span>' +
                '<span class="dp-count">包 ' + fmtNum(r.inCount) + ' / 本机 ' + fmtNum(r.localCount) + '</span>' +
                delta + '</div>';
        }).join('');

        host.innerHTML = backHtml('确认导入') +
            '<div class="dp-file"><i class="bi bi-file-earmark-code"></i><div><b>' + esc(fileName) + '</b>' +
              '<span>来源：' + esc(info.source) + '　·　导出时间：' + esc(fmtTime(info.exportedAt)) + '　·　版本 v' + esc(info.version) + '</span>' +
              '<span>数据包学期：' + esc(fmtTerm(info.term) || '未标注') + '　·　数据集：' + info.recognized + ' 个　·　记录：' + fmtNum(info.total) + ' 条</span>' +
            '</div></div>' +
            '<div class="dp-title">导入内容预览</div>' +
            '<div class="dp-list">' + rows + '</div>' +
            '<div class="dp-modes">' +
              '<label class="dp-mode"><input type="radio" name="dpMode" value="merge" checked><span><b>合并导入（推荐）</b><span>按台账记录 id 合并：包内同一条记录覆盖本机对应记录，包内没有的记录同步清除</span></span></label>' +
              '<label class="dp-mode"><input type="radio" name="dpMode" value="overwrite"><span><b>覆盖导入</b><span>整表替换为包内内容，适合换电脑迁移或从备份恢复</span></span></label>' +
            '</div>' +
            '<div class="dp-note">数据包包含全部学期的台账：合并导入不会删除本机已有记录；覆盖导入会把本系统台账整体替换为包内内容，请先导出备份。</div>' +
            '<div class="dp-actions">' +
              '<button type="button" class="dp-btn ghost" data-dp="reselect">重新选择</button>' +
              '<button type="button" class="dp-btn primary" data-dp="doImport">开始导入</button>' +
            '</div>' +
            '<div class="dp-msg" id="dpImpMsg2"></div>';

        var msgEl = host.querySelector('#dpImpMsg2');
        function say(text, type) {
            msgEl.className = 'dp-msg show ' + (type || '');
            msgEl.textContent = text;
        }
        host.querySelector('[data-dp="reselect"]').addEventListener('click', function () { renderImport(host); });
        host.querySelector('[data-dp="doImport"]').addEventListener('click', function () {
            var modeEl = host.querySelector('input[name="dpMode"]:checked');
            var mode = modeEl ? modeEl.value : 'merge';
            var btn = host.querySelector('[data-dp="doImport"]');
            function runImport() {
                btn.disabled = true;
                btn.textContent = '正在导入…';
                say('正在写入，请稍候…', '');
                setTimeout(function () {
                    var res;
                    try { res = applyPackage(pkg, mode); }
                    catch (e) { res = { added: 0, updated: 0, same: 0, keys: 0, failed: [msg(e)] }; }
                    renderResult(host, res);
                }, 30);
            }
            if (mode !== 'overwrite') { runImport(); return; }
            var warns = [];
            (info.rows || []).forEach(function (r) {
                warns.push(r.label + '：本机 ' + fmtNum(r.localCount) + ' 条 → 包内 ' + fmtNum(r.inCount) + ' 条');
            });
            if (SJ.Dialog && typeof SJ.Dialog.importConfirm === 'function') {
                SJ.Dialog.importConfirm({
                    title: '覆盖导入确认',
                    summary: '<div style="line-height:1.7">覆盖导入会把下列台账<b>整表替换</b>为包内内容，' +
                        '本机多出来的记录会被删除，<b>删除后不可撤销</b>。<br>' +
                        '如需保留本机现有数据，请改用「合并导入」。</div>',
                    warnings: warns,
                    okText: '确认覆盖导入',
                    onConfirm: function () { runImport(); }
                });
            } else if (global.confirm('覆盖导入会整表替换为本数据包内容，本机多出的记录将被删除，确定继续吗？')) {
                runImport();
            }
        });
    }

    function renderResult(host, res) {
        var lines = [];
        lines.push('新增 ' + fmtNum(res.added) + ' 条，更新 ' + fmtNum(res.updated) + ' 条' +
            (res.same ? '，未变化 ' + fmtNum(res.same) + ' 条' : '') + '，写入 ' + res.keys + ' 个数据集');
        if (res.removed) lines.push('✓ 按数据包快照清除 ' + fmtNum(res.removed) + ' 条失效记录，与覆盖导入口径一致');
        if (res.failed && res.failed.length) lines.push('⚠ 未写入：' + res.failed.join('；'));
        var failed = (res.failed && res.failed.length) > 0;
        host.innerHTML = backHtml('导入结果') +
            '<div class="dp-result"><i class="bi ' + (failed ? 'bi-exclamation-circle-fill' : 'bi-check-circle-fill') + '"></i>' +
              '<h5>' + (failed ? '导入完成（部分未写入）' : '导入完成') + '</h5>' +
              '<p>' + lines.map(esc).join('<br>') + '</p>' +
            '</div>' +
            '<div class="dp-note">页面即将刷新以显示最新数据。</div>' +
            '<div class="dp-actions">' +
              '<button type="button" class="dp-btn primary" data-dp="done">完成</button>' +
            '</div>';
        var done = false;
        function finish() {
            if (done) return;
            done = true;
            function rel() { location.reload(); }
            try {
                if (typeof Store.flush === 'function') Store.flush().then(rel, rel);
                else rel();
            } catch (e) { rel(); }
        }
        host.querySelector('[data-dp="done"]').addEventListener('click', finish);
        setTimeout(finish, 2800);
    }

    /* ================= 对外 ================= */
    global.SJ.DataPackage = {
        version: PKG_VERSION,
        dept: DEPT,
        spec: SPEC,
        collect: collect,
        build: buildPackage,
        analyze: analyze,
        apply: applyPackage,
        mount: function (kind, host, onBack) {
            if (!host) return;
            host.__dpBack = (typeof onBack === 'function') ? onBack : null;
            if (!host.__dpBound) {
                host.__dpBound = true;
                host.addEventListener('click', function (e) {
                    var t = e.target && e.target.closest ? e.target.closest('[data-dp="back"]') : null;
                    if (!t || !host.contains(t)) return;
                    e.preventDefault();
                    if (typeof host.__dpBack === 'function') host.__dpBack();
                });
            }
            if (kind === 'export') renderExport(host);
            else renderImport(host);
        }
    };
})(window);
