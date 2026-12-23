/** electron/photo-thumb.js  证件照缩略图生成（主进程/预加载共用）
 *  原件常为 6000×4000 大图，界面只显示小头像：等比缩小到 160px 后按 EXIF 方向转正，
 *  缓存到 数据中心/.系统数据/缩略图缓存，按 文件大小+修改时间 失效。
 */
var fs = require('fs');
var path = require('path');
var nativeImage = null;
try { nativeImage = require('electron').nativeImage; } catch (e) {}
var MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };

/* 读取 JPEG 的 EXIF 方向（0x0112）：手机/相机拍的照片常把方向写在这里，
   像素本身是横的，忽略它会让人像侧躺。非 JPEG 或无标记按 1 处理。 */
function readExifOrientation(file) {
    try {
        var buf = fs.readFileSync(file);
        if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return 1;
        var off = 2;
        while (off + 4 < buf.length) {
            if (buf[off] !== 0xFF) { off++; continue; }
            var marker = buf[off + 1];
            if (marker === 0xDA || marker === 0xD9) break;
            if (marker === 0xFF) { off++; continue; }
            var len = buf.readUInt16BE(off + 2);
            if (len < 2) break;
            if (marker === 0xE1 && len > 16) {
                var p = off + 4;
                if (buf[p] === 0x45 && buf[p + 1] === 0x78 && buf[p + 2] === 0x69 && buf[p + 3] === 0x66 && buf[p + 4] === 0 && buf[p + 5] === 0) {
                    var t = p + 6;
                    var le = (buf[t] === 0x49 && buf[t + 1] === 0x49);
                    var be = (buf[t] === 0x4D && buf[t + 1] === 0x4D);
                    if (le || be) {
                        var u16 = function (o) { return le ? buf.readUInt16LE(o) : buf.readUInt16BE(o); };
                        var u32 = function (o) { return le ? buf.readUInt32LE(o) : buf.readUInt32BE(o); };
                        var ifd = t + u32(t + 4);
                        if (ifd > 0 && ifd + 2 < buf.length) {
                            var n = u16(ifd);
                            for (var i = 0; i < n; i++) {
                                var e = ifd + 2 + i * 12;
                                if (e + 12 > buf.length) break;
                                if (u16(e) === 0x0112) return u16(e + 8) || 1;
                            }
                        }
                    }
                }
            }
            off += 2 + len;
        }
    } catch (e) {}
    return 1;
}

/* 按 EXIF 方向把位图转正（1 正常 / 2 水平翻转 / 3 旋转180 / 4 垂直翻转 /
   5 转置 / 6 顺时针90 / 7 反转置 / 8 逆时针90） */
function orientBitmap(img, o) {
    if (!o || o === 1) return img;
    try {
        var sz = img.getSize(), W = sz.width, H = sz.height;
        var buf = img.getBitmap();
        var swap = (o >= 5 && o <= 8);
        var OW = swap ? H : W, OH = swap ? W : H;
        var out = Buffer.alloc(OW * OH * 4);
        for (var y = 0; y < OH; y++) {
            for (var x = 0; x < OW; x++) {
                var sx, sy;
                switch (o) {
                    case 2: sx = W - 1 - x; sy = y; break;
                    case 3: sx = W - 1 - x; sy = H - 1 - y; break;
                    case 4: sx = x; sy = H - 1 - y; break;
                    case 5: sx = y; sy = x; break;
                    case 6: sx = y; sy = H - 1 - x; break;
                    case 7: sx = W - 1 - y; sy = H - 1 - x; break;
                    case 8: sx = W - 1 - y; sy = x; break;
                    default: sx = x; sy = y;
                }
                var si = (sy * W + sx) * 4, di = (y * OW + x) * 4;
                out[di] = buf[si]; out[di + 1] = buf[si + 1]; out[di + 2] = buf[si + 2]; out[di + 3] = buf[si + 3];
            }
        }
        return nativeImage.createFromBitmap(out, { width: OW, height: OH });
    } catch (e) { return img; }
}

function thumbCachePath(abs, size, systemData) {
    try {
        if (!systemData) return '';
        var st = fs.statSync(abs);
        var dir = path.join(systemData, '缩略图缓存');
        fs.mkdirSync(dir, { recursive: true });
        var full = String(abs);
        var h = 5381;
        for (var i = 0; i < full.length; i++) h = ((h * 33) ^ full.charCodeAt(i)) >>> 0;
        return path.join(dir, size + '_' + h.toString(36) + '_' + st.size + '_' + Math.round(st.mtimeMs || 0) + '.jpg');
    } catch (e) { return ''; }
}

/* [SJ_PERF2] 缩略图缓存上限：超过 600 张或 200MB 时按最久未用（mtime）淘汰；最多每 60 秒检查一次 */
var _thumbPruneAt = 0;
function pruneThumbCache(dir) {
    var now = Date.now();
    if (now - _thumbPruneAt < 60000) return;
    _thumbPruneAt = now;
    try {
        var names = fs.readdirSync(dir).filter(function (n) { return /\.jpg$/i.test(n); });
        if (names.length <= 600) return;
        var arr = names.map(function (n) {
            var p = path.join(dir, n), st = null;
            try { st = fs.statSync(p); } catch (e) {}
            return st ? { p: p, t: st.mtimeMs, s: st.size } : null;
        }).filter(Boolean).sort(function (a, b) { return a.t - b.t; });
        var total = 0; arr.forEach(function (x) { total += x.s; });
        var over = names.length - 600, i = 0;
        while (i < arr.length && (over > 0 || total > 200 * 1024 * 1024)) {
            try { fs.unlinkSync(arr[i].p); total -= arr[i].s; over--; } catch (e) {}
            i++;
        }
    } catch (e) {}
}

/** 返回证件照缩略图 dataURL；cacheOnly=true 时只读缓存不生成，用于后台预热 */
function thumbDataUrl(abs, size, systemData, cacheOnly) {
    size = size || 160;
    var cache = thumbCachePath(abs, size, systemData);
    try {
        if (cache && fs.existsSync(cache)) {
            var hit = fs.readFileSync(cache);
            if (hit && hit.length) return 'data:image/jpeg;base64,' + hit.toString('base64');
        }
    } catch (e) {}
    if (cacheOnly) return '';
    try {
        if (nativeImage) {
            var img = nativeImage.createFromPath(abs);
            if (img && !img.isEmpty()) {
                var sz = img.getSize();
                if (sz.width > size || sz.height > size) {
                    var ratio = Math.min(size / sz.width, size / sz.height);
                    img = img.resize({ width: Math.max(1, Math.round(sz.width * ratio)), height: Math.max(1, Math.round(sz.height * ratio)), quality: 'good' });
                }
                img = orientBitmap(img, readExifOrientation(abs));
                var jpg = img.toJPEG(82);
                if (jpg && jpg.length) {
                    try { if (cache) { fs.writeFileSync(cache, jpg); pruneThumbCache(path.dirname(cache)); } } catch (e2) {}
                    return 'data:image/jpeg;base64,' + jpg.toString('base64');
                }
            }
        }
    } catch (e) {}
    var ext = path.extname(abs).slice(1).toLowerCase();
    return 'data:' + (MIME[ext] || ('image/' + ext)) + ';base64,' + fs.readFileSync(abs).toString('base64');
}

module.exports = { thumbDataUrl: thumbDataUrl, readExifOrientation: readExifOrientation, orientBitmap: orientBitmap };
