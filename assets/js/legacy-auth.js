(function (global) {
'use strict';
var Store = global.SJ.Store;
var STORAGE_KEYS = { ACCOUNTS: "sj_accounts", LOGIN_FLAG: "sj_login_flag", LOGIN_USER: "sj_login_user" };
/* ========== 4. 鉴权与路由守卫 ========== */
    var Auth = {
        /**
         * 获取所有账号
         * @returns {Array}
         */
        getAccounts: function () {
            return Store.getJSON(STORAGE_KEYS.ACCOUNTS) || [];
        },
        /**
         * 保存所有账号
         */
        saveAccounts: function (accounts) {
            Store.setJSON(STORAGE_KEYS.ACCOUNTS, accounts);
        },
        /**
         * 密码以 SHA-256 摘要持久保存在本地（不保存明文），关闭浏览器后仍可登录
         */
        _pwdKey: function (username) { return 'sj_pwd_' + String(username || '').trim(); },
        _sha256: function (str) {
            var bytes = [];
            for (var i = 0; i < str.length; i++) {
                var c = str.charCodeAt(i);
                if (c < 0x80) bytes.push(c);
                else if (c < 0x800) { bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63)); }
                else if (c < 0xd800 || c >= 0xe000) { bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); }
                else {
                    i++;
                    var d = 0x10000 + (((c & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
                    bytes.push(0xf0 | (d >> 18), 0x80 | ((d >> 12) & 63), 0x80 | ((d >> 6) & 63), 0x80 | (d & 63));
                }
            }
            var bitLen = bytes.length * 8;
            bytes.push(0x80);
            while (bytes.length % 64 !== 56) bytes.push(0);
            bytes.push(0, 0, 0, 0, (bitLen >>> 24) & 255, (bitLen >>> 16) & 255, (bitLen >>> 8) & 255, bitLen & 255);
            var K = [
                0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
                0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
                0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
                0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
                0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
                0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
                0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
                0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
            ];
            var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
            function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
            for (var off = 0; off < bytes.length; off += 64) {
                var w = new Array(64);
                for (var t = 0; t < 16; t++) {
                    w[t] = (bytes[off + t * 4] << 24) | (bytes[off + t * 4 + 1] << 16) | (bytes[off + t * 4 + 2] << 8) | bytes[off + t * 4 + 3];
                }
                for (t = 16; t < 64; t++) {
                    var s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
                    var s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
                    w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
                }
                var a = H[0], b = H[1], c2 = H[2], d2 = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
                for (t = 0; t < 64; t++) {
                    var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
                    var ch = (e & f) ^ (~e & g);
                    var t1 = (h + S1 + ch + K[t] + w[t]) | 0;
                    var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
                    var maj = (a & b) ^ (a & c2) ^ (b & c2);
                    var t2 = (S0 + maj) | 0;
                    h = g; g = f; f = e; e = (d2 + t1) | 0;
                    d2 = c2; c2 = b; b = a; a = (t1 + t2) | 0;
                }
                H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c2) | 0; H[3] = (H[3] + d2) | 0;
                H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
            }
            return H.map(function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
        },
        _hashPwd: function (password) {
            return this._sha256('sj_pwd_v1$' + String(password || ''));
        },
        _getPwdHash: function (username) {
            try { return Store.get(this._pwdKey(username)) || ''; } catch (e) { return ''; }
        },
        _setPwdHash: function (username, hash) {
            try { Store.set(this._pwdKey(username), String(hash || '')); } catch (e) {}
        },
        /**
         * 校验密码：只比对摘要，不保存也不回读明文
         * @returns {boolean}
         */
        verifyPwd: function (username, password) {
            var saved = this._getPwdHash(username);
            return !!saved && saved === this._hashPwd(password);
        },
        /**
         * 校验系统内置的管理员原始密码
         * 源码中只保存 SHA-256 摘要，不出现密码明文
         * @returns {boolean}
         */
        _isOriginalAdminPwd: function (password) {
            return !!password && this._hashPwd(password) === '491bac81e7db7fba527a15da1624a5c88c6bba644a27b99ca7f09fbf39db73fd';
        },
        _setPwd: function (username, password) {
            this._setPwdHash(username, this._hashPwd(password));
            // 重设密码后清除错误次数锁定
            try { this._lockClear(username); } catch (e) {}
        },
        /**
         * 登录态仅保存在 sessionStorage，关闭浏览器/标签页后自动清除，需重新登录
         */
        _sesGet: function (key) {
            try { return sessionStorage.getItem(key); } catch (e) { return null; }
        },
        _sesSet: function (key, val) {
            try { sessionStorage.setItem(key, val); } catch (e) {}
        },
        _sesRemove: function (key) {
            try { sessionStorage.removeItem(key); } catch (e) {}
        },
        /**
         * 确保账号存储已初始化，并清除遗留的默认管理员账号
         */
        ensureDefaultAdmin: function () {
            var accounts = this.getAccounts();
            // 清除早期版本自动创建的默认管理员账号 admin / admin123
            accounts = accounts.filter(function (a) {
                return !(a.username === 'admin' && a.password === 'admin123');
            });
            // 账号表不保存明文密码，密码摘要单独存储
            accounts.forEach(function (a) { a.password = ''; });
            this.saveAccounts(accounts);
            // 清除旧版本持久化的登录态，确保每次打开系统都需要重新登录
            Store.remove(STORAGE_KEYS.LOGIN_FLAG);
            Store.remove(STORAGE_KEYS.LOGIN_USER);
        },
        /**
         * 查找账号
         */
        findAccount: function (username) {
            var accounts = this.getAccounts();
            for (var i = 0; i < accounts.length; i++) {
                if (accounts[i].username === username) return accounts[i];
            }
            return null;
        },
        /**
         * 修改账号名（高权限管理员 rlkjdzxx 不允许改名）
         * @returns {{ok:boolean, msg?:string}}
         */
        renameAccount: function (oldName, newName) {
            newName = (newName || '').trim();
            if (!newName) return { ok: false, msg: '请输入新账号' };
            if (oldName === 'rlkjdzxx') return { ok: false, msg: '高权限管理员账号不允许修改' };
            if (newName === 'rlkjdzxx') return { ok: false, msg: '新账号名不可使用' };
            if (newName === oldName) return { ok: true };
            var lowerName = newName.toLowerCase();
            var nameExists = this.getAccounts().some(function (a) {
                return String(a.username || '').trim().toLowerCase() === lowerName;
            });
            if (nameExists) return { ok: false, msg: '该账号已存在' };
            var accounts = this.getAccounts();
            for (var i = 0; i < accounts.length; i++) {
                if (accounts[i].username === oldName) {
                    accounts[i].username = newName;
                    this.saveAccounts(accounts);
                    // 迁移已保存的密码摘要
                    var pwdHash = this._getPwdHash(oldName);
                    if (pwdHash) {
                        this._setPwdHash(newName, pwdHash);
                        try { Store.remove(this._pwdKey(oldName)); } catch (e) {}
                    }
                    // 更新记住的账号
                    if (this.getRememberedAccount() === oldName) {
                        Store.set('sj_remember_account', newName);
                    }
                    // 更新当前登录用户信息
                    var cur = this.currentUser();
                    if (cur && cur.username === oldName) {
                        cur.username = newName;
                        this._sesSet(STORAGE_KEYS.LOGIN_USER, JSON.stringify(cur));
                    }
                    return { ok: true };
                }
            }
            return { ok: false, msg: '账号不存在' };
        },
        /* ---------- 登录失败锁定：普通账号连续错误 5 次锁定 5 分钟，管理员账号不受限 ---------- */
        _LOCK_KEY: 'sj_login_lock',
        _LOCK_MAX: 5,
        _LOCK_MS: 5 * 60 * 1000,
        _lockGet: function () {
            try { return Store.getJSON(this._LOCK_KEY) || {}; } catch (e) { return {}; }
        },
        _lockSave: function (obj) {
            try { Store.setJSON(this._LOCK_KEY, obj); } catch (e) {}
        },
        // 剩余锁定毫秒数；管理员账号返回 0
        lockRemain: function (username) {
            var name = String(username || '').trim();
            if (!name || name === 'rlkjdzxx') return 0;
            var rec = this._lockGet()[name];
            if (!rec || !rec.until) return 0;
            var left = rec.until - Date.now();
            return left > 0 ? left : 0;
        },
        _lockFail: function (username) {
            var name = String(username || '').trim();
            if (!name || name === 'rlkjdzxx') return;
            var all = this._lockGet();
            var rec = all[name] || { count: 0, until: 0 };
            rec.count = (parseInt(rec.count, 10) || 0) + 1;
            if (rec.count >= this._LOCK_MAX) {
                rec.count = 0;
                rec.until = Date.now() + this._LOCK_MS;
            }
            all[name] = rec;
            this._lockSave(all);
        },
        _lockClear: function (username) {
            var name = String(username || '').trim();
            if (!name) return;
            var all = this._lockGet();
            if (all[name]) { delete all[name]; this._lockSave(all); }
        },
        /**
         * 登录
         * @param {string} username
         * @param {string} password
         * @param {boolean} remember 是否记住账号
         * @returns {boolean}
         */
        login: function (username, password, remember) {
            // 重新登录后需重新验证操作密码
            try { sessionStorage.removeItem('sj_admin_authed'); } catch (e) {}
            username = String(username || '').trim();
            // 高权限超级管理员账号（硬编码，不受密码不持久化机制影响，也不受错误次数限制）
            // 支持系统内置原始密码或用户在账户管理中修改后的密码
            if (username === 'rlkjdzxx' && (this._isOriginalAdminPwd(password) || (!!password && this.verifyPwd(username, password)))) {
                this._lockClear(username);
                this._sesSet(STORAGE_KEYS.LOGIN_FLAG, '1');
                this._sesSet(STORAGE_KEYS.LOGIN_USER, JSON.stringify({
                    username: username,
                    role: 'admin',
                    loginAt: new Date().toISOString()
                }));
                // 高权限管理员账号默认不保留账号名；用户主动勾选「记住账号」时照常记住
                try {
                    if (remember) Store.set('sj_remember_account', username);
                    else Store.remove('sj_remember_account');
                    if (Store.flush) Store.flush();
                } catch (e) {}
                return true;
            }
            // 连续输错锁定：普通账号错误 5 次锁定 5 分钟，管理员账号不受限
            if (username !== 'rlkjdzxx' && this.lockRemain(username) > 0) return false;
            var acc = this.findAccount(username);
            // 密码摘要已持久保存，关闭浏览器后仍可登录
            if (!acc || !this.verifyPwd(username, password)) {
                if (username !== 'rlkjdzxx') this._lockFail(username);
                return false;
            }
            if (username !== 'rlkjdzxx') this._lockClear(username);
            this._sesSet(STORAGE_KEYS.LOGIN_FLAG, '1');
            this._sesSet(STORAGE_KEYS.LOGIN_USER, JSON.stringify({
                username: acc.username,
                role: acc.role || 'user',
                loginAt: new Date().toISOString()
            }));
            // 勾了「记住账号」才保留账号名，没勾就清掉（以前无论勾没勾都记住）
            try {
                if (remember) Store.set('sj_remember_account', username);
                else Store.remove('sj_remember_account');
                // 立刻落盘：登录成功后页面 600ms 就会刷新，不能只依赖延迟批量写
                if (Store.flush) Store.flush();
            } catch (e) {}
            return true;
        },
        /**
         * 注册 / 设置账号
         * @returns {{ok:boolean, msg?:string}}
         */
        register: function (username, password, securityQuestion, securityAnswer) {
            username = (username || '').trim();
            if (this.getAccounts().length > 0) return { ok: false, msg: '系统已注册账号，请直接登录' };
            if (!username) return { ok: false, msg: '请输入账号' };
            if (!password || password.length < 6) return { ok: false, msg: '密码至少 6 位' };
            if (!securityQuestion) return { ok: false, msg: '请设置密保问题' };
            if (!securityAnswer) return { ok: false, msg: '请填写密保答案' };
            if (username.toLowerCase() === 'rlkjdzxx') return { ok: false, msg: '该账号名不可使用' };
            var lower = username.toLowerCase();
            var exists = this.getAccounts().some(function (a) {
                return String(a.username || '').trim().toLowerCase() === lower;
            });
            if (exists) return { ok: false, msg: '该账号已存在' };
            var accounts = this.getAccounts();
            accounts.push({
                username: username,
                password: '',
                role: 'user',
                securityQuestion: securityQuestion,
                securityAnswer: securityAnswer,
                createdAt: new Date().toISOString()
            });
            this.saveAccounts(accounts);
            // 密码以摘要形式持久保存，关闭浏览器后仍可登录
            this._setPwd(username, password);
            return { ok: true };
        },
        /**
         * 验证密保答案
         * @returns {object|null} 验证成功返回账号对象，否则返回 null
         */
        verifySecurity: function (username, securityAnswer) {
            var acc = this.findAccount(username);
            if (acc && acc.securityAnswer === securityAnswer) return acc;
            return null;
        },
        /**
         * 重置密码（通过密保验证后）
         * @returns {boolean}
         */
        resetPassword: function (username, newPassword) {
            if (!newPassword || newPassword.length < 6) return false;
            var acc = this.findAccount(username);
            if (!acc) return false;
            // 密码以摘要形式持久保存
            this._setPwd(username, newPassword);
            return true;
        },
        /**
         * 修改密码（已登录用户）
         * @returns {boolean}
         */
        changePassword: function (username, oldPassword, newPassword) {
            if (!newPassword || newPassword.length < 6) return false;
            // 高权限管理员：旧密码用硬编码验证，新密码以摘要形式覆盖保存
            if (username === 'rlkjdzxx') {
                if (!this._isOriginalAdminPwd(oldPassword) && !this.verifyPwd(username, oldPassword)) return false;
                this._setPwd(username, newPassword);
                return true;
            }
            // 普通账号：旧密码从 sessionStorage 验证
            if (!this.verifyPwd(username, oldPassword)) return false;
            this._setPwd(username, newPassword);
            return true;
        },
        /**
         * 注销账号（需验证当前密码，高权限管理员不允许注销）
         * @returns {{ok:boolean, msg?:string}}
         */
        deleteAccount: function (username, password) {
            if (username === 'rlkjdzxx') return { ok: false, msg: '高权限管理员账号不允许注销' };
            var accounts = this.getAccounts();
            var index = -1;
            for (var i = 0; i < accounts.length; i++) {
                if (accounts[i].username === username) { index = i; break; }
            }
            if (index < 0) return { ok: false, msg: '账号不存在' };
            if (!this.verifyPwd(username, password)) return { ok: false, msg: '密码错误' };
            // 注销账号：清除本机浏览器保存的全部数据（账号、业务数据、登录状态与缓存）
            try { Store.clearBusinessData([], []); } catch (e) {}
            try { localStorage.clear(); } catch (e) {}
            try { sessionStorage.clear(); } catch (e) {}
            // 学校档案等文件本体存放在独立的 IndexedDB 中，一并删除
            try {
                if (window.indexedDB && window.indexedDB.deleteDatabase) {
                    window.indexedDB.deleteDatabase('sj_blob_db');
                }
            } catch (e) {}
            return { ok: true };
        },
        /**
         * 获取记住的账号
         */
        getRememberedAccount: function () {
            return Store.get('sj_remember_account') || '';
        },
        /**
         * 退出登录
         */
        logout: function () {
            this._sesRemove(STORAGE_KEYS.LOGIN_FLAG);
            this._sesRemove(STORAGE_KEYS.LOGIN_USER);
            Store.remove(STORAGE_KEYS.LOGIN_FLAG);
            Store.remove(STORAGE_KEYS.LOGIN_USER);
            // 退出登录后清除操作验证状态，下次登录需重新验证
            try { sessionStorage.removeItem('sj_admin_authed'); } catch (e) {}
            // 密码保留在本次会话中（关闭标签页自动清除），便于管理员重置密码后用户直接登录
        },
        /**
         * 是否已登录
         * @returns {boolean}
         */
        isLogin: function () {
            return this._sesGet(STORAGE_KEYS.LOGIN_FLAG) === '1';
        },
        /**
         * 获取当前登录用户
         */
        currentUser: function () {
            var raw = this._sesGet(STORAGE_KEYS.LOGIN_USER);
            try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
        },
        /**
         * 路由守卫：未登录不跳转（独立版登录页在本文件内渲染），返回是否已登录
         */
        guard: function () {
            return this.isLogin();
        }
    };
    
var _change = Auth.changePassword;
Auth.changePassword = function (a, b, c) {
    if (arguments.length === 2) { var u = this.currentUser() || {}; return _change.call(this, u.username, a, b); }
    return _change.call(this, a, b, c);
};
Auth.guard = function () {
    if (!this.isLogin()) { try { location.replace("../index.html"); } catch (e) {} return false; }
    return true;
};
global.SJ.Auth = Auth;
})(window);
