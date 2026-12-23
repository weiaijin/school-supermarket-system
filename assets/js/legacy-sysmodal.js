(function () {
    'use strict';
    var B = window.NativeBridge || {};
    if (!B.onSysDialog) return;
    var CSS = '.sjsys-mask{position:fixed;inset:0;background:rgba(6,10,18,.55);z-index:2147483000;display:flex;align-items:center;justify-content:center;}'
        + '.sjsys-card{width:620px;max-width:92vw;height:480px;max-height:88vh;background:var(--ds-bg-elev-1,#fff);border:1px solid var(--ds-line,#e6ebf2);border-radius:12px;overflow:hidden;'
        + 'box-shadow:var(--ds-sh-3,0 24px 70px rgba(0,0,0,.32));display:flex;flex-direction:column;font-family:"Microsoft YaHei",sans-serif;font-size:13px;color:var(--ds-text,#3c485a);}'
        + '.sjsys-bar{height:40px;background:var(--ds-accent,#2f6fbb);color:var(--ds-accent-ink,#fff);display:flex;align-items:center;padding:0 14px;font-size:14px;font-weight:600;flex:none;}'
        + '.sjsys-bar span{flex:1;}.sjsys-bar button{border:0;background:transparent;color:inherit;font-size:18px;cursor:pointer;width:34px;height:34px;border-radius:6px;}'
        + '.sjsys-bar button:hover{background:rgba(255,255,255,.2);}'
        + '.sjsys-body{padding:18px 26px 12px;flex:1;overflow:auto;}'
        + '.sjsys-body h1{font-size:22px;color:var(--ds-text,#1e406e);margin:0 0 4px;}'
        + '.sjsys-sub{color:var(--ds-text-3,#788494);font-size:12px;margin-bottom:12px;}'
        + '.sjsys-desc{line-height:1.8;margin-bottom:10px;}.sjsys-body hr{border:0;border-top:1px solid var(--ds-divider,#e8edf4);margin:12px 0;}'
        + '.sjsys-row{display:flex;margin:10px 0;line-height:1.7;}.sjsys-row b{color:var(--ds-accent-text,#2f6fbb);width:100px;flex:none;}.sjsys-row span{flex:1;}'
        + '.sjsys-muted{color:var(--ds-text-3,#96a0af);font-size:11px;margin-top:6px;}'
        + '.sjsys-foot{height:56px;border-top:1px solid var(--ds-line,#eef1f6);display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:0 22px;flex:none;}'
        + '.sjsys-btn{border:1px solid var(--ds-line-2,#d8e0ea);background:var(--ds-bg-elev-2,#f3f6fa);color:var(--ds-text-2,#46525e);font:12px "Microsoft YaHei";padding:7px 18px;border-radius:6px;cursor:pointer;}'
        + '.sjsys-btn:hover{background:var(--ds-bg-hover,#e6edf6);}.sjsys-btn.pri{background:var(--ds-accent,#2f6fbb);border-color:var(--ds-accent,#2f6fbb);color:var(--ds-accent-ink,#fff);}.sjsys-btn.pri:hover{filter:brightness(1.08);}'
        + '.sjsys-input{width:100%;padding:8px 10px;border:1px solid var(--ds-input-border,#d8e0ea);border-radius:6px;background:var(--ds-input-bg,#f8fafd);font:12px "Microsoft YaHei";color:var(--ds-text,#3c485a);box-sizing:border-box;}'
        + '.sjsys-table{width:100%;border-collapse:collapse;font-size:12px;}'
        + '.sjsys-table th,.sjsys-table td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--ds-line,#eef1f6);}'
        + '.sjsys-table th{color:var(--ds-text-3,#788494);font-weight:600;background:var(--ds-table-head-bg,#fafbfd);}'
        + '.sjsys-table tr.sel td{background:var(--ds-accent-wash,#eaf3ff);}.sjsys-table tr:hover td{background:var(--ds-bg-hover,#f4f8ff);cursor:pointer;}'
        + '.sjsys-tip{color:var(--ds-text-3,#788494);font-size:12px;margin-bottom:8px;}.sjsys-empty{color:var(--ds-text-3,#96a0af);padding:24px;text-align:center;}';
    var TITLES = { about: '关于应用', settings: '数据中心设置', restore: '数据恢复' };
    var mask = null, body = null, foot = null, barTitle = null;
    function btn(text, pri, fn) {
        var b = document.createElement('button'); b.className = 'sjsys-btn' + (pri ? ' pri' : ''); b.textContent = text;
        b.onclick = fn; foot.appendChild(b); return b;
    }
    function close() { if (mask && mask.parentNode) mask.parentNode.removeChild(mask); mask = null; }
    function show(kind) {
        close();
        var st = document.getElementById('sjsys-css');
        if (!st) { st = document.createElement('style'); st.id = 'sjsys-css'; st.textContent = CSS; document.head.appendChild(st); }
        mask = document.createElement('div'); mask.className = 'sjsys-mask';
        mask.innerHTML = '<div class="sjsys-card"><div class="sjsys-bar"><span id="sjsys-title"></span>'
            + '<button type="button" id="sjsys-x">✕</button></div><div class="sjsys-body"></div><div class="sjsys-foot"></div></div>';
        document.body.appendChild(mask);
        body = mask.querySelector('.sjsys-body'); foot = mask.querySelector('.sjsys-foot');
        barTitle = document.getElementById('sjsys-title');
        barTitle.textContent = TITLES[kind] || '校超市管理系统';
        document.getElementById('sjsys-x').onclick = close;
        mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
        if (kind === 'about') renderAbout();
        else if (kind === 'settings') renderSettings();
        else renderRestore();
    }
    function renderAbout() {
        body.innerHTML = '<h1>校超市管理系统</h1><div class="sjsys-sub">超市台账与进销存 · 单机桌面版</div>'
            + '<div class="sjsys-desc">面向学校校超市的一体化管理工具，覆盖商品进货、销售、库存、过期损耗与盈利统计。<br>本机运行，数据不上传，打开即用。</div><hr>'
            + '<div class="sjsys-row"><b>功能涵盖</b><span>商品台账与进货登记、按月进货批次、<br>销售与库存盘点、盈利汇总与导出。</span></div>'
            + '<div class="sjsys-row"><b>数据与文件</b><span>按学期自动建项目文件夹；导出自动归类，模板覆盖下载；<br>数据自动备份，误删可回滚到历史时点。</span></div>'
            + '<div class="sjsys-muted" id="sjsys-center">数据位置：</div><div class="sjsys-muted">校超市管理系统 · 本地版</div>';
        btn('检查更新', false, openUpdateDialog);
        btn('知道了', true, close);
        if (B.getCenter) B.getCenter().then(function (r) {
            var el = document.getElementById('sjsys-center');
            if (r && el) el.textContent = '数据位置：' + r.center;
        });
    }
    function renderSettings() {
        body.innerHTML = '<div style="font-size:13px;font-weight:700;color:var(--ds-text,#374252);margin-bottom:8px;">数据中心位置</div>'
            + '<div style="display:flex;gap:8px;"><input type="text" class="sjsys-input" id="sjsys-input" readonly>'
            + '<button class="sjsys-btn" id="sjsys-pick" style="flex:none;">更改…</button></div>'
            + '<div class="sjsys-muted" style="margin-top:12px;line-height:1.8;">系统数据、学期项目文件夹、导出文件与历史快照均存放于此。<br>更改后新数据写入新位置，原位置文件不会移动。</div>';
        var pending = '';
        if (B.getCenter) B.getCenter().then(function (r) {
            if (r) { pending = r.center; document.getElementById('sjsys-input').value = r.center; }
        });
        document.getElementById('sjsys-pick').onclick = function () {
            if (!B.pickFolder) return;
            B.pickFolder().then(function (p) { if (p) { pending = p; document.getElementById('sjsys-input').value = p; } });
        };
        btn('取消', false, close);
        btn('保存', true, function () {
            if (!B.setCenter || !pending) { close(); return; }
            B.setCenter(pending).then(function (r) { if (r && !r.ok) alert(r.msg || '保存失败'); else close(); });
        });
    }
    function renderRestore() {
        body.innerHTML = '<div class="sjsys-tip">选择一个时间点，把系统数据恢复到那一刻。恢复前当前状态会自动另存。</div>'
            + '<table class="sjsys-table"><thead><tr><th>时间</th><th>类型</th><th>数据条数</th><th>大小</th></tr></thead><tbody id="sjsys-list"></tbody></table>'
            + '<div class="sjsys-empty" id="sjsys-empty" style="display:none;">暂无历史快照，系统运行一会儿后会自动生成。</div>'
            + '<div class="sjsys-muted">红色为数据大幅减少时自动保留的恢复点，不会被自动清理。</div>';
        var selected = null, rows = [];
        function render(items) {
            var tb = document.getElementById('sjsys-list'); if (!tb) return;
            tb.innerHTML = ''; rows = [];
            document.getElementById('sjsys-empty').style.display = items.length ? 'none' : 'block';
            items.forEach(function (it) {
                var tr = document.createElement('tr');
                var t = String(it.mtime || '').replace('T', ' ').slice(0, 19);
                tr.innerHTML = '<td>' + t + '</td><td>' + it.kind + '</td><td>' + (it.count || '—') + '</td><td>'
                    + (it.size ? (it.size / 1024).toFixed(1) + ' KB' : '—') + '</td>';
                if (it.kind === '误删前保护点') tr.style.color = 'var(--ds-danger,#c84637)';
                tr.onclick = function () { rows.forEach(function (x) { x.classList.remove('sel'); }); tr.classList.add('sel'); selected = it; };
                rows.push(tr); tb.appendChild(tr);
            });
        }
        if (B.snapshots) B.snapshots().then(render); else render([]);
        btn('打开所在文件夹', false, function () { if (B.openFolder) B.openFolder(''); });
        btn('取消', false, close);
        btn('恢复到此时', true, function () {
            if (!selected) { alert('请先选择一个时间点'); return; }
            if (!confirm('确定把系统数据恢复到所选时间点吗？')) return;
            if (!B.restore) return;
            B.restore(selected.path).then(function (r) { if (r && !r.ok) alert(r.msg || '恢复失败'); else close(); });
        });
    }
    // ===== 应用内更新（主进程负责检查/下载/安装，面板只做展示与交互） =====
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function fmtSize(n) {
        n = Number(n) || 0;
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
    }
    var upd = { state: 'idle', percent: 0, received: 0, total: 0, path: '', latest: '', notes: '', assetUrl: '', assetName: '', size: 0, panel: null, trayBar: null };

    function updateEls() {
        if (!upd.panel) return null;
        return {
            status: upd.panel.querySelector('#ud-status'),
            note: upd.panel.querySelector('#ud-note'),
            progress: upd.panel.querySelector('#ud-progress'),
            bar: upd.panel.querySelector('#ud-bar'),
            percent: upd.panel.querySelector('#ud-percent'),
            size: upd.panel.querySelector('#ud-size'),
            action: upd.panel.querySelector('#ud-action')
        };
    }
    function btnIn(container, text, pri, fn) {
        var b = document.createElement('button');
        b.className = 'sjsys-btn' + (pri ? ' pri' : '');
        b.textContent = text;
        b.onclick = fn;
        container.appendChild(b);
        return b;
    }
    function renderUpdate() {
        var el = updateEls(); if (!el) return;
        el.action.innerHTML = '';
        if (upd.state === 'checking') {
            el.status.textContent = '正在检查更新…';
            el.note.textContent = '';
            el.progress.style.display = 'none';
        } else if (upd.state === 'latest') {
            el.status.textContent = '当前已是最新版本（v' + esc(upd.latest || (B.appVersion ? B.appVersion() : '1.0.0')) + '）';
            el.note.textContent = '';
            el.progress.style.display = 'none';
        } else if (upd.state === 'available') {
            el.status.innerHTML = '发现新版本 <b>v' + esc(upd.latest) + '</b>（当前 v' + esc(B.appVersion ? B.appVersion() : '1.0.0') + '）';
            el.note.textContent = upd.notes ? '更新说明：' + upd.notes : '暂无更新说明。';
            el.progress.style.display = 'none';
            btnIn(el.action, '后台下载', false, closeUpdatePanel);
            btnIn(el.action, '开始更新', true, startDownload);
        } else if (upd.state === 'downloading') {
            el.status.textContent = '正在下载更新包…';
            el.note.textContent = upd.latest ? '新版本 v' + esc(upd.latest) : '';
            el.progress.style.display = 'block';
            el.bar.style.width = upd.percent + '%';
            el.percent.textContent = upd.percent + '%';
            el.size.textContent = fmtSize(upd.received) + ' / ' + (upd.total ? fmtSize(upd.total) : '未知大小');
            btnIn(el.action, '后台下载', false, closeUpdatePanel);
        } else if (upd.state === 'ready') {
            el.status.innerHTML = '更新包已就绪 <b>v' + esc(upd.latest) + '</b>';
            el.note.textContent = '退出当前程序后将运行安装器覆盖安装，本机数据与账号会保留。';
            el.progress.style.display = 'block';
            el.bar.style.width = '100%';
            el.percent.textContent = '100%';
            el.size.textContent = fmtSize(upd.size);
            btnIn(el.action, '立即更新', true, applyNow);
        } else if (upd.state === 'error') {
            el.status.textContent = '更新失败：' + esc(upd.error || '网络或仓库不可达');
            el.note.textContent = '';
            el.progress.style.display = 'none';
            btnIn(el.action, '重试', true, checkForUpdate);
        }
        renderTrayBar();
    }
    function checkForUpdate() {
        upd.state = 'checking'; renderUpdate();
        if (!B.checkUpdate) { upd.state = 'error'; upd.error = '当前版本不支持应用内更新'; renderUpdate(); return; }
        B.checkUpdate().then(function (r) {
            if (!r || !r.ok) { upd.state = 'error'; upd.error = (r && r.msg) || '检查更新失败'; renderUpdate(); return; }
            upd.latest = r.latest; upd.notes = r.notes; upd.assetUrl = r.assetUrl; upd.assetName = r.assetName; upd.size = r.size;
            upd.state = r.hasUpdate ? 'available' : 'latest';
            renderUpdate();
        }).catch(function (e) { upd.state = 'error'; upd.error = String(e && e.message || e); renderUpdate(); });
    }
    function startDownload() {
        if (!upd.assetUrl) return;
        upd.state = 'downloading'; renderUpdate();
        B.downloadUpdate(upd.assetUrl, upd.assetName).then(function (r) {
            if (r && r.ok) { upd.state = 'ready'; upd.path = r.path; }
            else { upd.state = 'error'; upd.error = (r && r.msg) || '下载失败'; }
            renderUpdate();
        }).catch(function (e) { upd.state = 'error'; upd.error = String(e && e.message || e); renderUpdate(); });
    }
    function applyNow() { if (B.applyUpdate) B.applyUpdate(); }

    // 右下角悬浮条：面板隐藏后后台继续下载，点击重新打开面板
    function renderTrayBar() {
        var show = (upd.state === 'downloading' || upd.state === 'ready');
        if (!show) { if (upd.trayBar && upd.trayBar.parentNode) upd.trayBar.parentNode.removeChild(upd.trayBar); upd.trayBar = null; return; }
        if (!upd.trayBar) {
            var t = document.createElement('div');
            t.id = 'ud-traybar';
            t.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483002;background:var(--ds-bg-elev-1,#141821);border:1px solid var(--ds-line-2,#333c4a);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.45);padding:12px 14px;min-width:230px;cursor:pointer;font-family:"Microsoft YaHei",sans-serif;';
            t.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;"><b style="font-size:13px;color:var(--ds-text,#e6ecf3);">应用更新</b><span id="ud-tp" style="font-size:12px;color:var(--ds-accent,#4f9cf0);"></span></div><div style="height:6px;border-radius:3px;background:var(--ds-line-2,#2a3340);overflow:hidden;"><div id="ud-tbar" style="height:100%;width:0;background:var(--ds-accent,#2f6fbb);border-radius:3px;"></div></div><div id="ud-tsize" style="margin-top:6px;font-size:11px;color:var(--ds-text-3,#96a0af);"></div>';
            t.onclick = openUpdateDialog;
            document.body.appendChild(t);
            upd.trayBar = t;
        }
        var tp = upd.trayBar.querySelector('#ud-tp'), tb = upd.trayBar.querySelector('#ud-tbar'), ts = upd.trayBar.querySelector('#ud-tsize');
        if (upd.state === 'ready') { tp.textContent = '已就绪'; tb.style.width = '100%'; ts.textContent = '点击打开并立即更新'; }
        else { tp.textContent = upd.percent + '%'; tb.style.width = upd.percent + '%'; ts.textContent = fmtSize(upd.received) + ' / ' + (upd.total ? fmtSize(upd.total) : '未知大小'); }
    }

    function openUpdateDialog() {
        if (upd.panel && upd.panel.parentNode) return;
        var m = document.createElement('div');
        m.className = 'sjsys-mask'; m.style.zIndex = '2147483001';
        m.innerHTML = '<div class="sjsys-card" style="width:430px;height:auto;max-height:72vh;">'
            + '<div class="sjsys-bar"><span>检查更新</span><button type="button" id="ud-x">✕</button></div>'
            + '<div class="sjsys-body">'
            + '<div class="sjsys-row"><b>更新检查</b><span id="ud-status">正在检查更新…</span></div>'
            + '<div class="sjsys-muted" id="ud-note" style="margin-bottom:8px;line-height:1.8;"></div>'
            + '<div id="ud-progress" style="display:none;margin-bottom:10px;"><div style="height:8px;border-radius:4px;background:var(--ds-line-2,#e8edf4);overflow:hidden;"><div id="ud-bar" style="height:100%;width:0;background:var(--ds-accent,#2f6fbb);border-radius:4px;"></div></div><div style="display:flex;justify-content:space-between;margin-top:6px;font-size:12px;color:var(--ds-text-3,#788494);"><span id="ud-percent">0%</span><span id="ud-size"></span></div></div>'
            + '</div>'
            +'<div class="sjsys-foot"><div id="ud-action" style="display:flex;gap:10px;"></div><button class="sjsys-btn pri" id="ud-close">关闭</button></div></div>';
        document.body.appendChild(m);
        upd.panel = m;
        var closeUd = function () { closeUpdatePanel(); };
        m.querySelector('#ud-x').onclick = closeUd;
        m.querySelector('#ud-close').onclick = closeUd;
        m.addEventListener('click', function (e) { if (e.target === m) closeUd(); });
        if (B.onUpdateProgress) B.onUpdateProgress(function (p) {
            if (!p) return;
            upd.state = p.state; upd.percent = p.percent || 0; upd.received = p.received || 0; upd.total = p.total || 0; upd.path = p.path || upd.path;
            renderUpdate();
        });
        if (B.updateState) B.updateState().then(function (st) {
            if (st && (st.state === 'downloading' || st.state === 'ready')) {
                upd.state = st.state; upd.percent = st.percent; upd.received = st.received; upd.total = st.total; upd.path = st.path;
                renderUpdate();
            } else {
                checkForUpdate();
            }
        }).catch(checkForUpdate);
    }

    function closeUpdatePanel() {
        if (upd.panel && upd.panel.parentNode) upd.panel.parentNode.removeChild(upd.panel);
        upd.panel = null;
        if (upd.state !== 'downloading' && upd.state !== 'ready') {
            if (upd.trayBar && upd.trayBar.parentNode) upd.trayBar.parentNode.removeChild(upd.trayBar);
            upd.trayBar = null;
        } else {
            renderTrayBar();
        }
    }
    B.onSysDialog(show);
})();
