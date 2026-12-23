/* [SJ_PERF3] Excel 生成 Worker：在独立线程执行 XLSX.write，避免导出时阻塞界面 */
var __xlsxReady = false;
self.onmessage = function (ev) {
    var d = ev.data || {};
    try {
        if (!__xlsxReady) { importScripts('../lib/xlsx.bundle.js'); __xlsxReady = true; }
        var out = self.XLSX.write(d.wb, { bookType: 'xlsx', type: 'array' });
        var buf;
        if (out instanceof ArrayBuffer) buf = out;
        else if (out && out.buffer) buf = out.buffer.slice(out.byteOffset || 0, (out.byteOffset || 0) + out.byteLength);
        else buf = new Uint8Array(out).buffer;
        self.postMessage({ id: d.id, ok: true, buf: buf }, [buf]);
    } catch (e) {
        self.postMessage({ id: d.id, ok: false, error: String(e && e.message || e) });
    }
};
