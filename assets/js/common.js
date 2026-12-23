/**
 * ===================================================================
 * common.js  公共工具层（存储 / 鉴权 / 路由守卫 / Electron适配 / 通用辅助）
 * 适用：PC网页H5浏览器 + Electron桌面
 * ===================================================================
 * 说明：
 *  - 在普通 H5 浏览器 / Electron 渲染进程下使用 localStorage（支持 IndexedDB 时自动启用大容量存储）；
 *  - 提供 unified 的 API，业务页面无需关心运行环境差异。
 */

(function (global) {
    'use strict';

    /* ========== 1. 运行环境检测 ========== */
    var ENV = {
        isElectron: false,  // 是否运行在 Electron 桌面环境
        isBrowser: false    // 是否运行在普通 H5 浏览器
    };

    function detectEnv() {
        // Electron 渲染进程：开启 contextIsolation 后 window.process 不再暴露，
        // 统一通过 preload 注入的安全桥识别
        if (typeof window !== 'undefined' && window.NativeBridge && window.NativeBridge.isElectron) {
            ENV.isElectron = true;
            return;
        }
        // 兼容旧版 nodeIntegration 环境
        if (typeof window !== 'undefined' && typeof window.process === 'object' && window.process.type) {
            ENV.isElectron = true;
            return;
        }
        ENV.isBrowser = true;
    }
    detectEnv();

    /* ========== 2. 统一本地存储（IndexedDB 大容量 + localStorage 自动回退） ==========
     * 背景：浏览器 localStorage 单来源容量约 5MB，全校多年数据 + 自动备份累积后必然超限，
     *      超限后 setItem 抛 QuotaExceededError，旧逻辑仅 console.error 静默吞掉，
     *      界面仍提示"导入完成"，导致大批量导入"成功但没存上、重启后消失"。
     * 方案：优先 IndexedDB（Chrome/Edge/Electron 均内置，容量上限≈磁盘剩余空间，数百MB~数GB），
     *      启动时全量载入内存，get 同步返回（上层代码零改动），set 同步更新内存 + 微任务合并落盘；
     *      首次启用自动迁移 localStorage 存量数据；不支持 IDB 的环境回退旧存储。
     */
    var Store = (function () {
        var DB_NAME = 'sj_school_db';
        var DB_VERSION = 1;
        var STORE_NAME = 'kv';
        var MIGRATION_FLAG = '__sj_idb_version';
        var LS_AUTHORITATIVE_FLAG = '__sj_ls_authoritative_v4';
        var LS_BACKUP_KEY = 'sj_auto_backup';

        // 浏览器/Electron 环境，且浏览器支持 IndexedDB 时启用
        var idbSupported = (function () {
            try {
                return typeof window !== 'undefined' &&
                    !!window.indexedDB &&
                    typeof window.IDBTransaction !== 'undefined';
            } catch (e) { return false; }
        })();

        var useIndexedDB = false;   // initAsync 成功后置 true
        var db = null;
        var mem = {};               // 内存缓存：key -> 字符串值（与 localStorage 语义一致）
        var jsonParseCache = {};    // JSON.parse 结果缓存：key -> { raw: 原始字符串, val: 解析结果 }
        var dirty = {};             // 待落盘：key -> {v:字符串} | {del:true}
        var flushScheduled = false;
        var initPromise = null;
        var rawRemoveItem = null;   // 原始 localStorage.removeItem（安装桥接前保存，供「恢复系统」物理清残留）
        // 跨标签页数据同步通道（多标签同时打开系统时，把已落盘的键变更广播给其他页面刷新缓存）
        var syncChannel = null;
        try {
            if (typeof window.BroadcastChannel === 'function') {
                syncChannel = new BroadcastChannel('sj_db_sync');
            }
        } catch (e) { syncChannel = null; }

        // ---------- 旧存储（localStorage）直接读写，作为回退路径 ----------
        function legacySet(key, value) {
            try {
                localStorage.setItem(key, value);
                touchMtime(key);
                return null;
            } catch (e) {
                console.error('[Store.set] 存储失败:', e);
                return e;
            }
        }
        function legacyGet(key) {
            try {
                return localStorage.getItem(key);
            } catch (e) {
                console.error('[Store.get] 读取失败:', e);
                return null;
            }
        }
        function legacyRemove(key) {
            try {
                localStorage.removeItem(key);
                touchMtime(key);
            } catch (e) {
                console.error('[Store.remove] 删除失败:', e);
            }
        }

        // 数据最后修改时间收口：无论走 Dao.save、Store 直写还是页面旁路桥接写入/删除，
        // 都刷新 sj_data_mtime，保证"改了台账但旧备份仍被判为更新"的误判不再发生。
        function touchMtime(key) {
            if (!key || key === DATA_MTIME_KEY || key === BACKUP_KEY) return;
            var now = new Date().toISOString();
            if (useIndexedDB) {
                mem[DATA_MTIME_KEY] = now;
                dirty[DATA_MTIME_KEY] = { v: now };
                scheduleFlush();
            } else {
                legacySet(DATA_MTIME_KEY, now);
            }
        }
        // IDB 内存写入/删除的唯一收口（Store 与 localStorage 桥接共用），附带 mtime 刷新
        function writeMem(key, value) {
            mem[key] = value;
            dirty[key] = { v: value };
            scheduleFlush();
            touchMtime(key);
        }
        function deleteMem(key) {
            delete mem[key];
            dirty[key] = { del: true };
            scheduleFlush();
            touchMtime(key);
        }

        // ---------- IndexedDB 落盘 ----------
        // 失败提示节流（同一错误 10 秒内只弹一次，避免批量保存时刷屏）
        var lastStoreErrorAt = 0;
        function reportStoreError(action, err) {
            console.error('[Store] IndexedDB ' + action + '失败:', err);
            var now = Date.now();
            if (now - lastStoreErrorAt > 10000) {
                lastStoreErrorAt = now;
                try {
                    window.alert('数据保存失败！\n\n原因：浏览器本地存储写入失败（存储空间不足、磁盘已满或权限被拒绝）。\n本次操作的数据可能没有保存，请立即：\n1. 先到「数据备份」导出一份备份文件；\n2. 清理磁盘空间后重试；\n3. 若反复出现请更换 Chrome/Edge 浏览器。');
                } catch (e2) {}
            }
        }

        function openDatabase() {
            return new Promise(function (resolve, reject) {
                var req;
                try { req = window.indexedDB.open(DB_NAME, DB_VERSION); }
                catch (e) { reject(e); return; }
                req.onupgradeneeded = function (e) {
                    var d = e.target.result;
                    if (!d.objectStoreNames.contains(STORE_NAME)) {
                        d.createObjectStore(STORE_NAME, { keyPath: 'key' });
                    }
                };
                req.onsuccess = function (e) { resolve(e.target.result); };
                req.onerror = function (e) { reject(e.target.error || new Error('IndexedDB 打开失败')); };
                req.onblocked = function () {
                    console.warn('[Store] IndexedDB 升级被其他标签页阻塞，请关闭本系统的其他页面后重试');
                };
            });
        }

        function getAllRecords(database) {
            return new Promise(function (resolve, reject) {
                var tx = database.transaction(STORE_NAME, 'readonly');
                var req = tx.objectStore(STORE_NAME).getAll();
                req.onsuccess = function () { resolve(req.result || []); };
                req.onerror = function (e) { reject(e.target.error); };
            });
        }

        // 把 dirty 中的全部键在单个事务内提交（保证一批写入的原子性与顺序）
        function commitDirty() {
            var snapshot = dirty;
            dirty = {};
            var keys = Object.keys(snapshot);
            if (!keys.length || !db) return Promise.resolve(true);
            return new Promise(function (resolve) {
                var tx;
                try {
                    tx = db.transaction(STORE_NAME, 'readwrite');
                } catch (e) {
                    rollbackDirty(snapshot);
                    reportStoreError('开启事务', e);
                    resolve(false);
                    return;
                }
                var store = tx.objectStore(STORE_NAME);
                var failed = false;
                keys.forEach(function (k) {
                    var op = snapshot[k];
                    if (op.del) { store.delete(k); }
                    else { store.put({ key: k, value: op.v }); }
                });
                tx.onabort = function (e) {
                    failed = true;
                    rollbackDirty(snapshot);
                    reportStoreError('写入', tx.error || (e.target && e.target.error));
                    // 1.5 秒后自动重试一次（偶发的锁竞争/瞬时 IO 错误）
                    setTimeout(function () { if (Object.keys(dirty).length) commitDirty(); }, 1500);
                    resolve(false);
                };
                tx.onerror = function (e) {
                    failed = true;
                    rollbackDirty(snapshot);
                    reportStoreError('写入', (e.target && e.target.error) || tx.error);
                    resolve(false);
                    e.preventDefault && e.preventDefault();
                };
                tx.oncomplete = function () {
                    resolve(!failed);
                    // 通知其他标签页：这些键已变更，请丢弃旧缓存
                    if (syncChannel) {
                        try { syncChannel.postMessage({ keys: keys }); } catch (e) {}
                    }
                };
            });
        }
        // 收到其他标签页的变更通知：从 IDB 重读最新值刷新本地缓存；
        // 本地尚有未提交修改（键在 dirty 中）时以本地为准，避免被覆盖。
        // 全部键重读完成后派发 sj:store-synced 事件，供页面据此触发重绘（确保读到的是最新 mem）。
        function reloadKeysFromDB(keys) {
            if (!db || !keys || !keys.length) return;
            try {
                var tx = db.transaction(STORE_NAME, 'readonly');
                var store = tx.objectStore(STORE_NAME);
                var pending = keys.length;
                var allDone = function () {
                    pending--;
                    if (pending === 0) {
                        try {
                            document.dispatchEvent(new CustomEvent('sj:store-synced', { detail: { keys: keys } }));
                        } catch (e) {}
                    }
                };
                keys.forEach(function (k) {
                    var req = store.get(k);
                    req.onsuccess = function () {
                        if (!dirty[k]) {
                            if (req.result) mem[k] = req.result.value;
                            else delete mem[k];
                        }
                        allDone();
                    };
                    req.onerror = function () { allDone(); };
                });
            } catch (e) {}
        }
        // 事务失败时把这批键退回脏队列（若期间产生了新版本，则保留新版本不覆盖）
        function rollbackDirty(snapshot) {
            Object.keys(snapshot).forEach(function (k) {
                if (!dirty[k]) dirty[k] = snapshot[k];
            });
        }

        function scheduleFlush() {
            if (flushScheduled) return;
            flushScheduled = true;
            // 微任务：同一同步执行块内的多次 save（如导入时依次保存学生表+班级表）合并为一个事务；
            // 且微任务在当前任务结束、页面跳转之前执行，保证导航前写事务已发出
            var run = function () {
                flushScheduled = false;
                commitDirty();
            };
            if (typeof window.queueMicrotask === 'function') {
                window.queueMicrotask(run);
            } else {
                Promise.resolve().then(run);
            }
        }

        // 首次启用：把 localStorage 中的存量 sj_ 数据一次性迁移到 IndexedDB。
        // [SJ_PERF4] 以当前正在使用的 localStorage 为准：IndexedDB 里可能残留更早版本写入的旧值，
        // 直接拿 IDB 值当 mem 会让用户数据回退；因此同名键用 localStorage 现值覆盖后再提交。
        function migrateFromLocalStorage() {
            if (mem[LS_AUTHORITATIVE_FLAG] === '1') return Promise.resolve();
            var migrated = 0, overwritten = 0;
            try {
                for (var i = 0; i < localStorage.length; i++) {
                    var k = localStorage.key(i);
                    if (!k || k.indexOf('sj_') !== 0) continue;
                    var v = localStorage.getItem(k);
                    if (v === null) continue;
                    if (mem[k] === undefined) { migrated++; }
                    else if (mem[k] !== v) { overwritten++; }
                    else continue;
                    mem[k] = v;
                    dirty[k] = { v: v };
                    delete jsonParseCache[k];
                }
            } catch (e) {
                console.warn('[Store] 遍历 localStorage 失败:', e);
            }
            // 清理调试探针残留的非业务键（不触碰任何 sj_ 业务数据）
            if (Object.prototype.hasOwnProperty.call(mem, '__probe')) {
                delete mem['__probe'];
                dirty['__probe'] = { del: true };
            }
            mem[MIGRATION_FLAG] = '1';
            dirty[MIGRATION_FLAG] = { v: '1' };
            mem[LS_AUTHORITATIVE_FLAG] = '1';
            dirty[LS_AUTHORITATIVE_FLAG] = { v: '1' };
            if (overwritten) console.info('[Store] 迁移：以 localStorage 现值覆盖 IDB 历史值 ' + overwritten + ' 个键');
            return commitDirty().then(function () {
                // 迁移落盘后释放 localStorage 中占用最大的全量自动备份（约为主数据的 5 倍）
                try { localStorage.removeItem(LS_BACKUP_KEY); } catch (e) {}
            });
        }

        // 部分业务页面（收费/伙食费/台账等）直接用 localStorage 读写 sj_ 业务数据而非走 Store。
        // 安装桥接：localStorage 实例上所有 sj_ 前缀键自动改道内存+IndexedDB，
        // 既解除 5MB 限制，又保证与 Store 单一数据源；sessionStorage 与非 sj_ 键不受影响。
        function installLocalStorageBridge() {
            try {
                var proto = window.Storage && window.Storage.prototype;
                if (!proto || proto.__sjBridgeInstalled) return;
                var rawGet = proto.getItem;
                var rawSet = proto.setItem;
                var rawRemove = proto.removeItem;
                rawRemoveItem = rawRemove;
                function isSjBusinessKey(k) { return typeof k === 'string' && k.indexOf('sj_') === 0; }
                function isLocalStore(self) { return self === window.localStorage; }
                proto.getItem = function (key) {
                    if (isLocalStore(this) && useIndexedDB && isSjBusinessKey(key)) {
                        return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
                    }
                    return rawGet.call(this, key);
                };
                proto.setItem = function (key, value) {
                    if (isLocalStore(this) && useIndexedDB && isSjBusinessKey(key)) {
                        var sv = String(value);
                        writeMem(key, sv);
                        return;
                    }
                    return rawSet.call(this, key, value);
                };
                proto.removeItem = function (key) {
                    if (isLocalStore(this) && useIndexedDB && isSjBusinessKey(key)) {
                        deleteMem(key);
                        return;
                    }
                    return rawRemove.call(this, key);
                };
                proto.__sjBridgeInstalled = true;
            } catch (e) {
                console.warn('[Store] localStorage 桥接安装失败，业务页面仍直写 localStorage:', e);
            }
        }

        function initAsync() {
            if (!idbSupported) return Promise.resolve(false);
            if (initPromise) return initPromise;
            initPromise = openDatabase()
                .then(function (database) {
                    db = database;
                    // 浏览器异常关闭等情况下连接出错，后续写入会走 onabort 重试/报错
                    db.onclose = function () { console.warn('[Store] IndexedDB 连接已关闭'); };
                    db.onversionchange = function () {
                        // 另一个标签页正在升级数据库，主动关闭让出锁
                        try { db.close(); } catch (e) {}
                        useIndexedDB = false;
                        db = null;
                        window.alert('检测到本系统在另一个页面/窗口中打开并升级了数据结构，请关闭当前页面后重新进入。');
                    };
                    return getAllRecords(db);
                })
                .then(function (records) {
                    var droppedLegacyBackup = false;
                    records.forEach(function (r) {
                        if (!r || typeof r.key !== 'string') return;
                        // 旧版把最多 5 份全量自动备份（实测约 9.6MB）也塞在同一个库里，
                        // 导致每次切页 initAsync 都要整库读进来再反序列化，是页面切换迟钝的主因。
                        // 桌面版已有 backup.json + 每日快照，这份副本没有存在价值，读到就跳过并清掉。
                        if (r.key === LS_BACKUP_KEY) { droppedLegacyBackup = true; return; }
                        mem[r.key] = r.value;
                    });
                    if (droppedLegacyBackup) {
                        try {
                            var txc = db.transaction(STORE_NAME, 'readwrite');
                            txc.objectStore(STORE_NAME).delete(LS_BACKUP_KEY);
                        } catch (e) { console.warn('[Store] 清理旧备份副本失败:', e); }
                    }
                    return migrateFromLocalStorage();
                })
                .then(function () {
                    useIndexedDB = true;
                    // 迁移完成后再装桥接（迁移过程本身仍需直读原生 localStorage）
                    installLocalStorageBridge();
                    // 申请持久化存储授权，防止浏览器在磁盘紧张时自动清除数据（localhost/https 有效）
                    try {
                        if (navigator.storage && typeof navigator.storage.persist === 'function') {
                            navigator.storage.persist().then(function (persisted) {
                            }).catch(function () {});
                        }
                    } catch (e) {}
                    // 页面隐藏/跳转前确保所有脏数据的写事务已发起（双保险）
                    window.addEventListener('pagehide', function () { commitDirty(); });
                    document.addEventListener('visibilitychange', function () {
                        if (document.visibilityState === 'hidden') commitDirty();
                    });
                    // 多标签页：收到其他页面的数据变更通知后刷新本地缓存
                    if (syncChannel) {
                        syncChannel.onmessage = function (ev) {
                            if (ev.data && ev.data.keys) reloadKeysFromDB(ev.data.keys);
                        };
                    }
                    return true;
                })
                .catch(function (err) {
                    console.warn('[Store] IndexedDB 初始化失败，回退 localStorage（仍受 5MB 限制）:', err);
                    useIndexedDB = false;
                    db = null;
                    initPromise = null; // 允许下次重试
                    return false;
                });
            return initPromise;
        }

        return {
            /** 初始化（应用启动时 await 一次）。不支持 IDB 时解析为 false，自动走旧存储 */
            initAsync: initAsync,
            /** 当前存储后端标识，便于诊断/界面展示 */
            backend: function () {
                return useIndexedDB ? 'indexeddb' : 'localStorage';
            },
            /** 立即把待写数据落盘并返回 Promise（关键操作后可选用以确认保存结果） */
            flush: function () {
                if (!useIndexedDB) return Promise.resolve(true);
                return commitDirty();
            },
            /**
             * 写入数据
             * @param {string} key   键名
             * @param {string} value 值（字符串）
             * @returns {Error|null} 旧存储路径同步返回写入错误；IDB 路径错误经异步弹窗上报
             */
            set: function (key, value) {
                if (useIndexedDB) {
                    writeMem(key, value);
                    return null;
                }
                return legacySet(key, value);
            },
            /**
             * 读取数据
             * @param {string} key 键名
             * @returns {string|null}
             */
            get: function (key) {
                if (useIndexedDB) {
                    return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
                }
                return legacyGet(key);
            },
            /**
             * 删除数据
             * @param {string} key 键名
             */
            remove: function (key) {
                if (useIndexedDB) {
                    deleteMem(key);
                    return;
                }
                legacyRemove(key);
            },
            /** 枚举当前全部键名（IDB 内存缓存 + 原始 localStorage 残留），供账号段备份收集使用 */
            keys: function () {
                var out = {};
                if (useIndexedDB) {
                    Object.keys(mem).forEach(function (k) { out[k] = true; });
                }
                try {
                    for (var i = 0; i < localStorage.length; i++) {
                        var lk = localStorage.key(i);
                        if (lk) out[lk] = true;
                    }
                } catch (e) {}
                return Object.keys(out);
            },
            /**
             * 清空所有 sj_ 前缀的业务数据（供「恢复系统」使用）
             * 同时清理 IndexedDB 内存缓存、待落盘删除项，以及 localStorage 中迁移后的残留副本。
             * @param {string[]} [keepKeys]     需要保留的完整键名
             * @param {string[]} [keepPrefixes] 需要保留的键前缀
             * @returns {number} 清除的键数量
             */
            clearBusinessData: function (keepKeys, keepPrefixes) {
                keepKeys = keepKeys || [];
                keepPrefixes = keepPrefixes || [];
                var keep = {};
                keepKeys.forEach(function (k) { keep[k] = true; });

                // 候选键来源：IDB 内存缓存 + 原始 localStorage（迁移后可能仍有旧副本）+ 已知业务键
                var candidates = {};
                if (useIndexedDB) {
                    Object.keys(mem).forEach(function (k) { candidates[k] = true; });
                }
                try {
                    for (var i = 0; i < localStorage.length; i++) {
                        var lk = localStorage.key(i);
                        if (lk) candidates[lk] = true;
                    }
                } catch (e) {}
                Object.keys(STORAGE_KEYS).forEach(function (k) { candidates[STORAGE_KEYS[k]] = true; });

                // 旁路台账键分组（清库口径开关判定用）
                var ledgerMap = {}, flagMap = {};
                LEGACY_LEDGER_KEYS.forEach(function (k) { ledgerMap[k] = true; });
                MIGRATION_FLAG_KEYS.forEach(function (k) { flagMap[k] = true; });

                var removed = 0;
                Object.keys(candidates).forEach(function (k) {
                    if (k.indexOf('sj_') !== 0 || keep[k]) return;
                    // 口径开关：关闭对应分组时保留这些旁路键（默认清除，待用户裁定）
                    if (!REGISTRY_CLEAR_POLICY.purgeLegacyLedger && ledgerMap[k]) return;
                    if (!REGISTRY_CLEAR_POLICY.purgeMigrationFlags && flagMap[k]) return;
                    for (var p = 0; p < keepPrefixes.length; p++) {
                        if (k.indexOf(keepPrefixes[p]) === 0) return;
                    }
                    if (useIndexedDB) {
                        delete mem[k];
                        dirty[k] = { del: true };
                    } else {
                        legacyRemove(k);
                    }
                    // 物理清除 localStorage 残留（桥接已接管 removeItem，必须用原始方法才能清到底层）
                    if (rawRemoveItem) {
                        try { rawRemoveItem.call(window.localStorage, k); } catch (e) {}
                    }
                    removed++;
                });

                // F5（2026-12-05）：备份白名单内的业务键联动清库。
                // teacher_salary_score_records 不带 sj_ 前缀，上面按前缀的循环清不到，
                // 这里按 BACKUP_EXTRA_KEYS 的 cleanOnReset 口径补删；cleanOnReset=false
                // （如 sj_school_info）与 resetSystem keepKeys 一致，予以保留。
                BACKUP_EXTRA_KEYS.forEach(function (e) {
                    if (!e.cleanOnReset || keep[e.key]) return;
                    if (Store.get(e.key) === null) return;
                    if (useIndexedDB) {
                        delete mem[e.key];
                        dirty[e.key] = { del: true };
                    } else {
                        legacyRemove(e.key);
                    }
                    if (rawRemoveItem) {
                        try { rawRemoveItem.call(window.localStorage, e.key); } catch (e2) {}
                    }
                    removed++;
                });

                if (useIndexedDB) scheduleFlush();
                return removed;
            },
            /**
             * 写入 JSON 对象
             */
            setJSON: function (key, obj) {
                this.set(key, JSON.stringify(obj));
            },
            /**
             * 读取 JSON 对象
             * @returns {object|null}
             */
            getJSON: function (key) {
                var v = this.get(key);
                if (!v) return null;
                /* 同一页面内常反复读取同一张表（列表渲染、下拉选项、统计）：原始字符串没变就直接复用
                   上次的解析结果，把「调用次数 × 表大小」的 JSON.parse 开销降为一次。
                   写入产生新字符串后 raw 不再相等，自动重新解析，无需额外失效逻辑。 */
                var c = jsonParseCache[key];
                if (c && c.raw === v) return c.val;
                try {
                    var val = JSON.parse(v);
                    jsonParseCache[key] = { raw: v, val: val };
                    return val;
                } catch (e) {
                    return null;
                }
            }
        };
    })();

    /* ========== 3. 默认初始化数据（首次运行写入演示数据） ========== */
    var STORAGE_KEYS = {
        GRADES: 'sj_grades',
        CLASSES: 'sj_classes',
        STUDENTS: 'sj_students',
        TEACHERS: 'sj_teachers',
        SCORES: 'sj_scores',
        SUBJECTS: 'sj_subjects',           // 学科配置
        EXAM_TYPES: 'sj_exam_types',       // 考试类型（单元测试/月考/期中/期末等）
        RESUMES: 'sj_resumes',             // 师生履历（多对多：人->多条履历）
        POSITIONS: 'sj_positions',         // 职务字典（可选值列表）
        CARDS: 'sj_cards',                 // 校卡数据（关联学生）
        WORK_CARDS: 'sj_work_cards',       // 工作证数据（关联教职工）
        COURSES: 'sj_courses',             // 教师授课课程：教师-年级-班级-学科关联
        INVIGILATION: 'sj_exam_invigilation', // 监考（安排监考）：{id,term,examName,classId,teachers:[教师id...]}
        EXAM_ROOMS: 'sj_exam_rooms',       // 考场编排：{id,term,examName,rooms:[{name,gradeId,classIds,students,type}]}
        GRADING_TASKS: 'sj_grading_tasks', // 试卷批改安排：{id,term,examName,gradeId,classId,subjectId,teacherId,reviewerId,total,done,deadline,status,remark}
        MORAL_RECORDS: 'sj_moral_records', // 德育量化记录（学生考勤与德育积分）
        MORAL_CUSTOM_RULES: 'sj_moral_custom_rules', // 德育自定义加减分细则
        DISCIPLINE_HANDLINGS: 'sj_discipline_handlings', // 违纪处置登记记录
        TEACHER_DISCIPLINE_HANDLINGS: 'sj_teacher_discipline_handlings', // 教职工违纪处置登记记录
        DORM_MOVEMENTS: 'sj_dorm_movements',     // 住宿异动流水（2026-12-05 新增）：{id,term,type,studentId,date,fromRoom,toRoom,reason,refund,operator,approver,approveDate,remark}
        STUDENT_MOVEMENTS: 'sj_student_movements', // 学籍异动流水（2026-12-05 新增）：{id,type,studentId,term,date,reason,docId,operator,approver,approveDate,returnDate,remark}
        SCORE_RECORDS: 'sj_score_records',       // 加减分统一明细（2026-12-05 新增）：每次一条 {id,term,month,ownerType:student|teacher,ownerId,code,text,score,date,source,recorder,createdAt}
        WEEKEND_STAY: 'sj_weekend_stay_v1',      // 周末留校登记（2026-12-05 新增，按学期+周次 upsert）：{id,term,week,weekStart,weekEnd,records:[{studentId,stay,reason,note}],updatedAt,updatedBy}
        MEAL_FEES: 'sj_meal_fees',         // 伙食费收缴记录（按学生+学期+月份）
        MEAL_FEE_CATS: 'sj_meal_fee_cats', // 伙食费学生类别手动覆盖：{学期:{学生id:类别key}}（仅伙食费页用，不改学生档案）
        MEAL_FEE_STD: 'sj_meal_fee_std',   // 伙食费各类别收费标准（用户可调，按学期隔离）：{学期:{类别key:{amount:满月金额,half:末月金额}}}
        MEAL_FIN_INCOME: 'sj_meal_fin_income', // 伙食费收支-其他来款记录（按学期+月份）：{id,term,month,date,project,amount,remark,...}
        MEAL_FIN_EXPENSE: 'sj_meal_fin_expense', // 伙食费收支-支出记录（按学期+月份）：{id,term,month,date,project,amount,remark,...}
        FIN_LEDGER: 'sj_fin_ledger',             // 收支账记录（全校收支流水，按学期+月份）：{id,term,month,date,kind,project,category,amount,handler,remark,...}
        PAYROLL: 'sj_payroll',                   // 工资表（按学期+月份）：{id,term,month,seq,salaryType,empNo,name,...,netPay}
        FEES: 'sj_fees',                          // 收费管理-综合收费记录（按学期+学生）：{id,term,studentId,items:{报名|学费|借读|教材|学杂|校服|图书|住校:{amount,paid}},type,remark}
        FEE_STD: 'sj_fee_std',                    // 收费管理-各年级收费标准（按学期隔离）：{学期:{gradeId:{jiaobao,xuefei,jiedu,jiaocai,xueza,xiaofu,tushu,zhuxiao},_default:{...}}}
        FEE_TYPE_STD: 'sj_fee_type_std',         // 收费管理-各学生类型收费标准（按学期隔离）：{学期:{typeKey:{jiaobao,xuefei,...}}}，留空=回退年级标准
        SCHEDULE_HOURS: 'sj_schedule_hours', // 各班级学科周课时配置：{term, gradeId, classId, subjectId, hoursPerWeek}
        SCHEDULE_TIMETABLE: 'sj_schedule_timetable', // 排课结果：{term, classId, dayIndex, periodIndex, courseId, subjectId, teacherId, isSelfStudy}
        SCHEDULE_ROUTINE: 'sj_schedule_routine', // 全天作息时间（按顺序）：[{label, start, end}]，由实时教学运行页「设置作息时间」维护
        SCHEDULE_TEMPLATE: 'sj_schedule_template', // 周课时推荐模板设置：主科/副科/文艺/体育等各类型的默认节数
        CLASS_EVAL_ITEMS: 'sj_class_eval_items',   // 班级评比维度（全局）：{id,name,maxScore}
        CLASS_EVAL_RECORDS: 'sj_class_eval_records', // 班级周评分（按学期）：{id,term,week,classId,scores:{维度id:分},total,remark}
        DORM_ROOMS: 'sj_dorm_rooms',               // 宿舍房间（按学期）：{id,term,building,roomNo,gender,capacity}
        DORM_BEDS: 'sj_dorm_beds',                 // 住宿入住记录（按学期）：{id,term,roomId,bedNo,studentId,checkInDate,status,checkOutDate}
        TEACHER_ATTENDANCE: 'sj_teacher_attendance', // 教师月度考勤（按学期+月份）：{id,term,month,teacherId,attendDays,lateTimes,earlyTimes,sickDays,personalDays,absentTimes,remark}
        TEACHER_EVAL_ITEMS: 'sj_teacher_eval_items',   // 教师考核维度（全局）：{id,name,category,maxScore,weight}
        TEACHER_EVAL_ROUNDS: 'sj_teacher_eval_rounds', // 教师考核轮次（按学期）：{id,term,name,roundNo,date,status}
        TEACHER_EVAL_RECORDS: 'sj_teacher_eval_records', // 教师考核评分（按学期）：{id,term,roundId,teacherId,scores:{维度id:分},evaluator,total,level,remark}
        // ===== 台账/档案/旁路直写键（原页面经 localStorage 桥接写入 IDB，未登记进全局备份；第三批补登） =====
        FIN_LEDGER_V1: 'sj_fin_ledger_v1',                 // 财务处台账：{学期:[{id,qty,flows,...}]}
        SCHOOL_ASSETS_V1: 'sj_school_assets_v1',           // 校产台账：{学期:[...]}
        OFFICE_ASSETS_V1: 'sj_office_assets_v1',          // 办公室台账：{学期:[...]}
        MORAL_LEDGER_V1: 'sj_moral_ledger_v1',            // 政教处台账：{学期:[...]}
        SUPERMARKET_LEDGER: 'sj_supermarket_ledger',      // 超市台账主表
        SUPERMARKET_BATCHES: 'sj_supermarket_ledger_batches', // 各学期进货批次数量
        SUPERMARKET_OVERRIDE: 'sj_supermarket_ledger_override', // 进货单总金额手工覆盖：{学期:{...}}
        LIBRARY_BOOKS_V1: 'sj_library_books_v1',           // 图书台账：{学期:[...]}
        UNIFORM_ITEMS_V1: 'sj_uniform_items_v1',          // 校服台账：{学期:[...]}
        CANTEEN_ASSETS_V1: 'sj_canteen_assets_v1',        // 食堂资产台账：{学期:[...]}
        TEXTBOOK_BOOKS_V1: 'sj_textbook_books_v1',          // 教材台账：{学期:[...]}
        SCHOOL_DOCS_V1: 'sj_school_docs_v1',              // 档案元数据（附件本体在独立 blob IDB 库）
        SCHOOL_DOC_CATS_V1: 'sj_school_doc_cats_v1',     // 档案分类字典
        DORM_ROOM_CFG_V1: 'sj_dorm_room_cfg_v1',          // 宿舍房间配置（工资/宿舍页只读依赖）
        DORM_STAY_V1: 'sj_dorm_stay_v1',                  // 现行住宿在住名单（v1 平铺键）
        WEEK_DUTY_V1: 'sj_week_duty_v1',                   // 值周安排（按学期+周次）
        WEEK_DUTY_SETTINGS_V1: 'sj_week_duty_settings_v1', // 值周规则设置
        // 监考/批改配置旁路键（第五批通读定性：业务配置，通知模块跨页读取；补登记进备份往返）
        INVIG_OUTSIDE: 'sj_exam_invig_outside',          // 场外监考：{学期||考试名:[教师id]}
        INVIG_NOJOIN: 'sj_exam_invig_nojoin',            // 不监考开关：{学期||考试名:[教师id]}
        GRADING_LEADS: 'sj_grading_subject_leads',      // 学科组长：{学期:{学科id:教师id}}
        GRADING_EXCLUDED: 'sj_grading_excluded_subjects', // 不批改学科：[学科id]
        // 一次性迁移标记（'1'）：随主数据备份往返保留；清库后随业务数据一并重置，以便重新跑迁移
        FEE_TYPE_KEYS_V3: 'sj_fee_type_keys_v3',          // 收费学生类型拆分迁移标记
        FEE_XIAOFU_210: 'sj_fee_xiaofu_210',             // 校服费 210 补额迁移标记
        MEAL_CAT_KEYS_V3: 'sj_meal_cat_keys_v3',        // 伙食费类别拆分迁移标记
        ADMIN: 'sj_admin',
        LOGIN_FLAG: 'sj_login_flag',
        LOGIN_USER: 'sj_login_user',
        CURRENT_TERM: 'sj_current_term',   // 当前学年学期
        TERMS: 'sj_terms'                  // 自定义学年学期列表（用户手动增加的）
    };

    // 按学期隔离的业务表（记录带 term 字段）：删除/占用学期扫描时统一遍历
    var TERM_ISOLATION_KEYS = [
        STORAGE_KEYS.GRADES, STORAGE_KEYS.CLASSES, STORAGE_KEYS.STUDENTS, STORAGE_KEYS.TEACHERS,
        STORAGE_KEYS.SCORES, STORAGE_KEYS.COURSES, STORAGE_KEYS.INVIGILATION, STORAGE_KEYS.EXAM_ROOMS,
        STORAGE_KEYS.GRADING_TASKS, STORAGE_KEYS.MORAL_RECORDS, STORAGE_KEYS.DISCIPLINE_HANDLINGS,
        STORAGE_KEYS.MEAL_FEES, STORAGE_KEYS.MEAL_FIN_INCOME, STORAGE_KEYS.MEAL_FIN_EXPENSE,
        STORAGE_KEYS.FIN_LEDGER, STORAGE_KEYS.PAYROLL, STORAGE_KEYS.FEES,
        STORAGE_KEYS.SCHEDULE_HOURS, STORAGE_KEYS.SCHEDULE_TIMETABLE, STORAGE_KEYS.CLASS_EVAL_RECORDS,
        STORAGE_KEYS.DORM_ROOMS, STORAGE_KEYS.DORM_BEDS, STORAGE_KEYS.TEACHER_ATTENDANCE,
        STORAGE_KEYS.TEACHER_EVAL_ROUNDS, STORAGE_KEYS.TEACHER_EVAL_RECORDS,
        STORAGE_KEYS.DORM_MOVEMENTS, STORAGE_KEYS.STUDENT_MOVEMENTS,
        STORAGE_KEYS.SCORE_RECORDS, STORAGE_KEYS.WEEKEND_STAY
    ];

    // 嵌套 {学期:{...}} 结构：删除学期时清理对应学期子键（配置/标准残留，非历史业务记录）
    var TERM_NESTED_KEYS = [
        STORAGE_KEYS.MEAL_FEE_CATS, STORAGE_KEYS.MEAL_FEE_STD,
        STORAGE_KEYS.FEE_TYPE_STD, STORAGE_KEYS.FEE_STD
    ];

    /**
     * 备份附加键白名单（与 STORAGE_KEYS 注册表分离，2026-12-05 补）。
     *
     * 为什么单列、不塞进 STORAGE_KEYS：
     * - STORAGE_KEYS 同时是「学期隔离扫描 / 人员删除级联 / 清库分组开关」的注册表；
     *   把历史页面直写的非 sj_ 前缀键塞进去，会牵连 resetSystem 清库口径与
     *   TERM_ISOLATION 学期隔离的既有语义，风险面扩大。
     * - 本白名单只参与三件事：导出收集（_collectAllData）、导入回写（importAll）、
     *   备份清单自检（_keyManifest / selfCheck）；不进学期隔离扫描，不进人员级联删除。
     *
     * 以后新增需要随备份往返的键：按下方格式加进本数组即可。
     *   - cleanOnReset: true  → 「恢复系统」清库时一并清除（属业务数据，不保留）；
     *   - cleanOnReset: false → 清库时保留（如学校信息，与 resetSystem keepKeys 一致）。
     * 若新键是带 term 的业务流水，再单独评估是否登记进 TERM_ISOLATION_KEYS。
     */
    var BACKUP_EXTRA_KEYS = [
        { key: 'teacher_salary_score_records', label: '教职工加减分明细', cleanOnReset: true },
        { key: 'sj_school_info',               label: '学校信息（三语校名+校徽）', cleanOnReset: false },
        { key: 'sj_exam_invig_settings',       label: '监考编排配置', cleanOnReset: true },
        { key: 'sj_legal_org_v1',              label: '运营者/关于信息', cleanOnReset: true },
        { key: 'sj_sl_carry_mirrored',         label: '超市结转镜像标记', cleanOnReset: true }
    ];

    // 现行宿舍在住名单（已登记进 STORAGE_KEYS.DORM_STAY_V1；dormitory.html 经 Dao/Store 读写）
    var DORM_STAY_V1_KEY = STORAGE_KEYS.DORM_STAY_V1;

    // 独立 blob IndexedDB 库：档案附件二进制本体（非键值，不进 JSON 主备份；清库时整库删除）
    var BLOB_DB_NAME = 'sj_blob_db';
    var BLOB_STORE_NAME = 'doc_blobs';
    // 附件删除墓碑（Store 内数组，不随主 JSON 导出）：被删附件不被旧附件包回填
    var BLOB_TOMBSTONE_KEY = 'sj_blob_tombstones';
    // 附件包体积守卫阈值（200MB，可调）：超过仍照常生成、不截断，仅给出提示
    var BLOB_PACKAGE_MAX_BYTES = 200 * 1024 * 1024;

    /**
     * 旁路台账键清库口径开关（默认 true = 随业务数据一并清除）。
     * 口径待裁定：清空业务数据时，台账/档案/住宿/值周配置与一次性迁移标记是否一并清除；
     * 裁定前按"清除"实现，关闭对应开关即可保留。sj_terms 学期字典继续保留不动。
     * 详见 audit/20261201-data/13-fix-severe.md 第 9 节。
     */
    var REGISTRY_CLEAR_POLICY = {
        purgeLegacyLedger: true,      // 台账/档案/住宿/值周/宿舍配置键
        purgeMigrationFlags: true      // 一次性迁移标记（fee/meal 类型拆分、校服 210 补额）
    };

    // 台账/档案等旁路业务键集合（供清库口径开关分组判定）
    var LEGACY_LEDGER_KEYS = [
        STORAGE_KEYS.FIN_LEDGER_V1, STORAGE_KEYS.SCHOOL_ASSETS_V1, STORAGE_KEYS.OFFICE_ASSETS_V1,
        STORAGE_KEYS.SUPERMARKET_LEDGER, STORAGE_KEYS.SUPERMARKET_BATCHES, STORAGE_KEYS.SUPERMARKET_OVERRIDE,
        STORAGE_KEYS.LIBRARY_BOOKS_V1, STORAGE_KEYS.UNIFORM_ITEMS_V1, STORAGE_KEYS.CANTEEN_ASSETS_V1,
        STORAGE_KEYS.TEXTBOOK_BOOKS_V1, STORAGE_KEYS.SCHOOL_DOCS_V1, STORAGE_KEYS.SCHOOL_DOC_CATS_V1,
        STORAGE_KEYS.DORM_ROOM_CFG_V1, STORAGE_KEYS.DORM_STAY_V1,
        STORAGE_KEYS.WEEK_DUTY_V1, STORAGE_KEYS.WEEK_DUTY_SETTINGS_V1
    ];
    // 一次性迁移标记键集合
    var MIGRATION_FLAG_KEYS = [
        STORAGE_KEYS.FEE_TYPE_KEYS_V3, STORAGE_KEYS.FEE_XIAOFU_210, STORAGE_KEYS.MEAL_CAT_KEYS_V3
    ];

    // v3 迁移段会整体清除的旧结构业务表（低版本备份导入时的强确认清单与事后审计清单共用）
    var LEGACY_V3_CLEANUP_KEYS = [
        { key: STORAGE_KEYS.GRADES, label: '年级' },
        { key: STORAGE_KEYS.CLASSES, label: '班级' },
        { key: STORAGE_KEYS.STUDENTS, label: '学生名册' },
        { key: STORAGE_KEYS.TEACHERS, label: '教师名册' },
        { key: STORAGE_KEYS.SCORES, label: '成绩记录' },
        { key: STORAGE_KEYS.RESUMES, label: '师生履历' },
        { key: STORAGE_KEYS.CURRENT_TERM, label: '当前学期' }
    ];
    // 最近一次 migrateSchema 实际清除的键（事后可审计；每次迁移先重置）
    var _lastLegacyCleaned = [];

    /**
     * v3 安全阀：判定一条记录是否带「真实数据」特征（演示数据缺这些字段）。
     * - 年级/班级/学生/教师/成绩：真实记录带非空 term 字符串；
     * - 师生履历：真实记录带 ownerType（student/teacher）与 ownerId（履历本身不带 term）。
     */
    function _isRealV3Record(key, r) {
        if (!r || typeof r !== 'object') return false;
        if (key === STORAGE_KEYS.RESUMES) {
            return (r.ownerType === 'student' || r.ownerType === 'teacher') && !!r.ownerId;
        }
        return typeof r.term === 'string' && !!r.term;
    }

    /**
     * 人员删除级联口径开关（默认 true = 一并清除）。
     * 口径待裁定：教师离职/删除后，历史工资条、考勤、考核记录是留快照还是清除；
     * 学生校卡/履历在学期级删除时是否一并清除。裁定前按"清除"实现，关闭对应开关即可保留。
     * 详见 audit/20261201-data/13-fix-severe.md 第 7 节。
     */
    var CASCADE_POLICY = {
        purgeTeacherEvalRecords: true,   // 教师考核记录 sj_teacher_eval_records（teacherId）
        purgeTeacherAttendance: true,   // 教师考勤 sj_teacher_attendance（teacherId）
        purgeTeacherPayroll: true,       // 教师工资条 sj_payroll（teacherId）
        purgeTeacherGradingTasks: true,  // 批改任务 sj_grading_tasks（teacherId）
        purgeTeacherInvigilation: true,  // 监考安排 sj_exam_invigilation（teachers[] 数组）
        purgeTeacherWorkCards: true,     // 工作证 sj_work_cards（teacherId，终身数据）
        purgeTeacherResumes: true,        // 教师履历 sj_resumes（ownerType=teacher）
        purgeStudentCards: true,          // 校卡 sj_cards（studentId，终身数据）
        purgeStudentResumes: true,       // 学生履历 sj_resumes（ownerType=student）
        purgeStudentDormStay: true        // 现行住宿名单 sj_dorm_stay_v1（studentId）
    };

    /**
     * 数据结构版本键（migrateSchema 使用）。
     * 备份文件会携带 _schemaVersion；导入/读盘恢复时若备份版本低于当前版本，
     * 会回退该标记并重跑 migrateSchema，把旧结构数据迁移到最新，
     * 避免"一恢复备份，系统就回到开发调整之前"。
     */
    var SCHEMA_VERSION_KEY = 'sj_schema_version';
    /**
     * 当前业务数据最后修改时间（ISO 字符串）：导入/恢复备份前据此比对新旧，
     * 防止旧备份把较新录入的数据整体回退。
     */
    var DATA_MTIME_KEY = 'sj_data_mtime';
    /**
     * 无版本标记的历史备份一律按此版本处理。
     * 取值原则：只能选"其后所有迁移均为幂等且非破坏性"的版本——
     * v3 会清空业务数据，绝不能被旧备份盲触发；v22 之后的迁移（如 v23 考核维度规范化）
     * 均为按名称更新的幂等操作，重跑安全。
     */
    var LEGACY_BACKUP_SCHEMA_VERSION = '22';

    /**
     * 学校创建/开学日（用于年级、班级等组织架构的默认创建时间）
     */
    var SCHOOL_START_DATE = '2024-09-20';

    /**
     * 默认职务字典（校领导置顶 → 班委 → 学生会干部）
     * type: teacher=教职工 / student=学生 / all=通用
     * initDefaultData 与 migrateSchema 共用
     */
    /**
     * 职务分组（字典与「职务管理」页统一按此顺序展示）：
     * 校级领导 → 中层处室 → 教研/年级组 → 班级岗位 → 教学岗位 → 教辅后勤 → 学生干部
     */
    var POSITION_GROUPS = [
        { key: 'leader',    label: '校级领导' },
        { key: 'dept',      label: '中层处室' },
        { key: 'committee', label: '教研/年级组' },
        { key: 'class',     label: '班级岗位' },
        { key: 'teach',     label: '教学岗位' },
        { key: 'support',   label: '教辅后勤' },
        { key: 'student',   label: '学生干部' }
    ];

    /**
     * 按名称推断职务分组（旧数据、自定义职务兜底用）
     * 注意顺序：班主任要先于「主任」判断，避免被当中层
     */
    function inferPositionGroup(name, type) {
        var n = String(name || '');
        if (type === 'student') return 'student';
        if (/班主任/.test(n)) return 'class';
        if (/校长|园长|书记|董事|理事长|总管|校务/.test(n)) return 'leader';
        if (/主任|主管/.test(n)) return 'dept';
        if (/组长|教研|年级/.test(n)) return 'committee';
        if (/厨|食堂|超市|宿管|保安|门卫|司机|保洁|维修|后勤|校医/.test(n)) return 'support';
        if (/干事|管理员|会计|出纳|档案|图书|实验|文印|学籍/.test(n)) return 'support';
        return 'teach';
    }

    var DEFAULT_POSITIONS = [
        // 一、校级领导
        { name: '校长', type: 'teacher', group: 'leader' },
        { name: '副校长', type: 'teacher', group: 'leader' },
        { name: '缅文总管', type: 'teacher', group: 'leader' },
        // 二、中层处室
        { name: '教务主任', type: 'teacher', group: 'dept' },
        { name: '教务副主任', type: 'teacher', group: 'dept' },
        { name: '政教主任', type: 'teacher', group: 'dept' },
        { name: '政教副主任', type: 'teacher', group: 'dept' },
        { name: '总务主任', type: 'teacher', group: 'dept' },
        { name: '总务副主任', type: 'teacher', group: 'dept' },
        { name: '财务主管', type: 'teacher', group: 'dept' },
        { name: '办公室主任', type: 'teacher', group: 'dept' },
        { name: '办公室副主任', type: 'teacher', group: 'dept' },
        { name: '教研主任', type: 'teacher', group: 'dept' },
        { name: '教研副主任', type: 'teacher', group: 'dept' },
        // 三、教研组 / 年级组
        { name: '教研组长', type: 'teacher', group: 'committee' },
        { name: '年级组长', type: 'teacher', group: 'committee' },
        // 四、班级岗位（教职工）
        { name: '班主任', type: 'teacher', group: 'class' },
        { name: '副班主任', type: 'teacher', group: 'class' },
        // 五、教学岗位
        { name: '科任教师', type: 'teacher', group: 'teach' },
        // 六、教辅 / 后勤
        { name: '教务干事', type: 'teacher', group: 'support' },
        { name: '政教干事', type: 'teacher', group: 'support' },
        { name: '会计', type: 'teacher', group: 'support' },
        { name: '出纳', type: 'teacher', group: 'support' },
        { name: '图书管理员', type: 'teacher', group: 'support' },
        { name: '学籍管理员', type: 'teacher', group: 'support' },
        { name: '宿管员', type: 'teacher', group: 'support' },
        { name: '食堂管理员', type: 'teacher', group: 'support' },
        { name: '厨师', type: 'teacher', group: 'support' },
        { name: '帮厨', type: 'teacher', group: 'support' },
        { name: '超市管理员', type: 'teacher', group: 'support' },
        { name: '保安', type: 'teacher', group: 'support' },
        { name: '门卫', type: 'teacher', group: 'support' },
        { name: '司机', type: 'teacher', group: 'support' },
        { name: '保洁员', type: 'teacher', group: 'support' },
        { name: '维修工', type: 'teacher', group: 'support' },
        { name: '校医', type: 'teacher', group: 'support' },
        // 七、学生干部
        { name: '班长', type: 'student', group: 'student' },
        { name: '副班长', type: 'student', group: 'student' },
        { name: '学习委员', type: 'student', group: 'student' },
        { name: '纪律委员', type: 'student', group: 'student' },
        { name: '劳动委员', type: 'student', group: 'student' },
        { name: '卫生委员', type: 'student', group: 'student' },
        { name: '文艺委员', type: 'student', group: 'student' },
        { name: '体育委员', type: 'student', group: 'student' },
        { name: '生活委员', type: 'student', group: 'student' },
        { name: '宣传委员', type: 'student', group: 'student' },
        { name: '课代表', type: 'student', group: 'student' },
        { name: '小组长', type: 'student', group: 'student' },
        { name: '宿舍长', type: 'student', group: 'student' },
        { name: '学生会', type: 'student', group: 'student' },
        { name: '学生会会长', type: 'student', group: 'student' },
        { name: '学生会副会长', type: 'student', group: 'student' },
        { name: '学生会部长', type: 'student', group: 'student' }
    ];
    /**
     * 按 DEFAULT_POSITIONS 重建职务字典：
     * 标准岗位按「分组顺序」重排并补全，用户自定义职务保留、自动归组，旧的非职务项清掉
     */
    function rebuildPositionDict() {
        var old = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
        var drop = { '副主管': 1, '中文老师': 1, '佤文老师': 1, '缅文老师': 1, '英文老师': 1, '音乐老师': 1, '体育老师': 1, '美术老师': 1 };   // 已撤销的旧职务 / 语种类不再算职务
        var seen = {};
        var out = [];
        DEFAULT_POSITIONS.forEach(function (d) {
            out.push({ name: d.name, type: d.type, group: d.group });
            seen[d.name] = 1;
        });
        old.forEach(function (p) {
            if (!p) return;
            var nm = (typeof p === 'string') ? p : (p.name || '');
            nm = String(nm).trim();
            if (!nm || seen[nm] || drop[nm]) return;
            seen[nm] = 1;
            var ty = (typeof p === 'string') ? 'teacher' : (p.type || 'teacher');
            var gp = (typeof p === 'object' && p.group) ? p.group : inferPositionGroup(nm, ty);
            out.push({ name: nm, type: ty, group: gp });
        });
        Store.setJSON(STORAGE_KEYS.POSITIONS, out);
    }

    // 学生职务名称集合（用于旧字符串数组迁移时归类）
    var STUDENT_POSITION_NAMES = DEFAULT_POSITIONS
        .filter(function (p) { return p.type === 'student'; })
        .map(function (p) { return p.name; });

    /**
     * 初始化默认数据，仅首次运行时写入
     * 注意：不写入任何演示数据，所有业务数据（年级/班级/学生/教师/成绩/履历）
     *       均由用户自行按学期录入。只初始化系统配置项。
     */
    function initDefaultData() {
        // 旧版 sj_admin 明文管理员已彻底停用：不再写入，并清理历史遗留键。
        // 真正的权限账号由 legacy-auth.js 管理（最高权限 rlkjdzxx）。
        try { Store.remove(STORAGE_KEYS.ADMIN); } catch (e) {}
        // 以下均为全局配置项，不按学期隔离
        if (!Store.get(STORAGE_KEYS.SUBJECTS)) {
            Store.setJSON(STORAGE_KEYS.SUBJECTS, [
                { id: 'SUB01', name: '语文',  fullScore: 100, enabled: true, sort: 1,  type: '主科' },
                { id: 'SUB02', name: '数学',  fullScore: 100, enabled: true, sort: 2,  type: '主科' },
                { id: 'SUB16', name: '语言',  fullScore: 100, enabled: true, sort: 3,  type: '主科' },
                { id: 'SUB17', name: '拼音',  fullScore: 100, enabled: true, sort: 4,  type: '主科' },
                { id: 'SUB04', name: '道法',  fullScore: 100, enabled: true, sort: 5,  type: '副科' },
                { id: 'SUB03', name: '科学',  fullScore: 100, enabled: true, sort: 6,  type: '副科' },
                { id: 'SUB09', name: '体育',  fullScore: 100, enabled: true, sort: 7,  type: '体育' },
                { id: 'SUB08', name: '文化',  fullScore: 100, enabled: true, sort: 8,  type: '其他' },
                { id: 'SUB10', name: '音乐',  fullScore: 100, enabled: true, sort: 9,  type: '文艺' },
                { id: 'SUB11', name: '劳动',  fullScore: 100, enabled: true, sort: 10, type: '其他' },
                { id: 'SUB12', name: '历史',  fullScore: 100, enabled: true, sort: 11, type: '副科' },
                { id: 'SUB13', name: '地理',  fullScore: 100, enabled: true, sort: 12, type: '副科' },
                { id: 'SUB14', name: '物理',  fullScore: 100, enabled: true, sort: 13, type: '副科' },
                { id: 'SUB15', name: '化学',  fullScore: 100, enabled: true, sort: 14, type: '副科' },
                { id: 'SUB19', name: '舞蹈',  fullScore: 100, enabled: true, sort: 15, type: '文艺' },
                { id: 'SUB05', name: '佤语',  fullScore: 100, enabled: true, sort: 16, type: '民族' },
                { id: 'SUB20', name: '佤数',  fullScore: 100, enabled: true, sort: 17, type: '民族' },
                { id: 'SUB06', name: '缅文',  fullScore: 100, enabled: true, sort: 18, type: '国语' },
                { id: 'SUB07', name: '英文',  fullScore: 100, enabled: true, sort: 19, type: '外语' },
                { id: 'SUB18', name: '班会',  fullScore: 0,   enabled: true, sort: 20, type: '其他', noExam: true }
            ]);
        }
        if (!Store.get(STORAGE_KEYS.EXAM_TYPES)) {
            Store.setJSON(STORAGE_KEYS.EXAM_TYPES, [
                { id: 'ET01', name: '第一单元测试', sort: 1,  enabled: true },
                { id: 'ET02', name: '第二单元测试', sort: 2,  enabled: true },
                { id: 'ET03', name: '第三单元测试', sort: 3,  enabled: true },
                { id: 'ET04', name: '第四单元测试', sort: 4,  enabled: true },
                { id: 'ET05', name: '期中考试',     sort: 5,  enabled: true },
                { id: 'ET06', name: '第五单元测试', sort: 6,  enabled: true },
                { id: 'ET07', name: '第六单元测试', sort: 7,  enabled: true },
                { id: 'ET08', name: '第七单元测试', sort: 8,  enabled: true },
                { id: 'ET09', name: '第八单元测试', sort: 9,  enabled: true },
                { id: 'ET11', name: '期末考试',     sort: 10, enabled: true }
            ]);
        }
        if (!Store.get(STORAGE_KEYS.POSITIONS)) {
            Store.setJSON(STORAGE_KEYS.POSITIONS, DEFAULT_POSITIONS.slice());
        }
        // 不再写入演示数据：GRADES / CLASSES / STUDENTS / TEACHERS / SCORES / RESUMES
        // 这些数据由用户在对应学期内自行录入
    }

    /**
     * 默认年级列表（幼儿园至九年级，共11个）
     * 当某学期下尚无任何年级数据时，自动填充此列表
     * 幼儿园排在学前班上方
     */
    var DEFAULT_GRADE_NAMES = [
        '幼儿园', '学前班', '一年级', '二年级', '三年级', '四年级',
        '五年级', '六年级', '七年级', '八年级', '九年级'
    ];
    function ensureDefaultGrades(term) {
        // 学期归一 + 拦截「文件名当学期」：曾出现过 GRADES 里建出
        // term = "2026-2027第一学期全校课程表.xlsx" 的 11 条默认年级，进而把
        // 这个文件名当成一个"学期"显示在学期下拉里。
        if (term && Utils && typeof Utils.tidyTerm === 'function') {
            var _t = Utils.tidyTerm(term);
            if (!_t) {
                console.warn('[ensureDefaultGrades] 学期值不是有效学期，已忽略：' + term);
                return false;
            }
            term = _t;
        }
        if (!term) return false;
        var existingGrades = Store.getJSON(STORAGE_KEYS.GRADES) || [];
        var gradeCreated = false;

        // 查找该学期已存在的年级名集合
        var termGrades = existingGrades.filter(function (g) { return g.term === term; });
        var existingNames = {};
        termGrades.forEach(function (g) { existingNames[g.name] = true; });

        var gradeTime = Date.now();
        DEFAULT_GRADE_NAMES.forEach(function (name, idx) {
            if (!existingNames[name]) {
                existingGrades.push({
                    id: 'G' + gradeTime + '_' + idx + '_' + Math.floor(Math.random() * 1000),
                    name: name,
                    status: '1',
                    createTime: SCHOOL_START_DATE,
                    term: term,
                    sort: idx + 1
                });
                gradeCreated = true;
            }
        });

        if (gradeCreated) {
            Store.setJSON(STORAGE_KEYS.GRADES, existingGrades);
        }

        // 班级不预置 1/2/3 班，但尝试从该学期已有的学生数据中补回班级记录
        // （可能因 v14 清理空班级或导入时序问题，出现"有学生但缺班级"的情况）
        ensureClassesFromStudents(term);
        return gradeCreated;
    }

    /**
     * 根据某学期已有的学生数据，补回 CLASSES 表中缺失的班级记录
     * 场景：
     *   1. v14 迁移清理空班级后，若学生的 classId 指向的班级被删除，可从学生数据恢复
     *   2. 名册/学籍导入学生时，CLASSES 写入失败或顺序错乱导致缺班级
     *   3. 切换到某学期后，名册已显示学生/班级，但课程管理等页面因班级缺失选不到
     * 规则（严格保持学期隔离）：
     *   - 只处理 term === 指定学期的学生
     *   - 学生的 gradeId/classId 若不在班级表中，且能在学生记录上取到 className，则补班级
     *   - 补入的班级 term 严格等于传入学期，gradeId 取该学期下对应年级名的年级 id
     * @param {string} term  学年学期
     * @returns {number}     补回的班级数量
     */
    function ensureClassesFromStudents(term) {
        if (!term) return 0;
        var allGrades   = Store.getJSON(STORAGE_KEYS.GRADES)   || [];
        var allClasses  = Store.getJSON(STORAGE_KEYS.CLASSES)  || [];
        var allStudents = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];

        // 学期名写法可能不一致（「2026-2027学年第一学期」vs「2026-2027第一学期」），
        // 用 normTerm 归一后再过滤，避免漏判导致重复补班级。
        var _nt = function (t) { return Utils.normTerm ? Utils.normTerm(t) : String(t || ''); };
        var termGrades  = allGrades.filter(function (g)  { return _nt(g.term) === _nt(term); });
        var termClasses = allClasses.filter(function (c) { return _nt(c.term) === _nt(term); });
        var termStudents = allStudents.filter(function (s) { return _nt(s.term) === _nt(term); });
        if (termGrades.length === 0 || termStudents.length === 0) return 0;

        // 当前学期：年级名→id 映射
        var gradeNameToId = {};
        termGrades.forEach(function (g) { gradeNameToId[g.name] = g.id; });

        // 当前学期：班级索引（用于判重）key = gradeId + '|' + className
        var existingClassKeys = {};
        termClasses.forEach(function (c) {
            existingClassKeys[(c.gradeId || '') + '|' + (c.name || '')] = true;
        });
        // 也记录已存在的 classId（避免重复使用同一个 id）
        var existingClassIds = {};
        allClasses.forEach(function (c) { if (c.id) existingClassIds[c.id] = true; });

        // 从学生数据中提取 班级信息：按 classId 或 (gradeId + className) 聚合
        var stuClassMap = {};  // key -> { id, gradeId, name, headTeacher }
        termStudents.forEach(function (s) {
            var sid = s.classId || '';
            // 兼容学生记录中可能存的 className 字段
            var sname = s.className || '';
            var gid = s.gradeId || '';
            // 如果学生记录中没有 className 文本，但有 classId，尝试在 allClasses 中反查班级名
            if (!sname && sid) {
                var cobj = allClasses.filter(function (c) { return c.id === sid; })[0];
                if (cobj) sname = cobj.name;
            }
            if (!sname) return;  // 实在不知道班级名，跳过

            var useGid = gid;
            // 如果学生有 gradeId 但不在当前学期的 grade 集合中，尝试用学生的 gradeName 映射
            if (useGid && !termGrades.some(function (g) { return g.id === useGid; }) && s.gradeName) {
                useGid = gradeNameToId[s.gradeName] || '';
            }
            // 再兼容：通过 getGradeCodeByName 或其他方式不可靠，直接尝试从 className 解析
            if (!useGid) return;

            var key = useGid + '|' + sname;
            if (existingClassKeys[key] || stuClassMap[key]) return;

            stuClassMap[key] = {
                id: sid && !existingClassIds[sid] ? sid : Utils.genId('C'),
                gradeId: useGid,
                name: sname,
                headTeacher: s.headTeacher || ''
            };
        });

        if (Object.keys(stuClassMap).length === 0) return 0;

        // 把缺失的班级加回 allClasses
        var added = 0;
        Object.keys(stuClassMap).forEach(function (k) {
            var c = stuClassMap[k];
            if (existingClassKeys[k]) return;
            allClasses.push({
                id: c.id,
                gradeId: c.gradeId,
                name: c.name,
                headTeacher: c.headTeacher,
                createTime: SCHOOL_START_DATE,
                term: term
            });
            added++;
        });
        if (added > 0) {
            Store.setJSON(STORAGE_KEYS.CLASSES, allClasses);
        }
        return added;
    }

    /**
     * 清理指定学期中无学生引用的班级记录
     * 场景：学生转班/删除后，旧班级记录残留导致下拉框显示不存在的班级
     * 规则：仅清理指定学期内，无学生引用且无课程/课时/班主任引用的班级
     * @param {string} term  学年学期
     * @returns {number}     清理的班级数量
     */
    function cleanupOrphanedClasses(term) {
        if (!term) return 0;
        var allClasses  = Store.getJSON(STORAGE_KEYS.CLASSES)  || [];
        var allStudents = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
        var allCourses  = Store.getJSON(STORAGE_KEYS.COURSES)  || [];
        var allHours    = Store.getJSON(STORAGE_KEYS.SCHEDULE_HOURS) || [];

        var termClasses = allClasses.filter(function (c) { return c.term === term; });
        if (termClasses.length === 0) return 0;

        // 建立引用索引
        var stuRef = {}, courseRef = {}, hourRef = {};
        allStudents.forEach(function (s) { if (s.classId) stuRef[s.classId] = true; });
        allCourses.forEach(function (c) { if (c.classId) courseRef[c.classId] = true; });
        allHours.forEach(function (h) { if (h.classId) hourRef[h.classId] = true; });

        var removedIds = {};
        termClasses.forEach(function (c) {
            var hasRef = stuRef[c.id] || courseRef[c.id] || hourRef[c.id] || c.headTeacher;
            if (!hasRef) removedIds[c.id] = true;
        });

        if (Object.keys(removedIds).length === 0) return 0;

        var kept = allClasses.filter(function (c) { return !removedIds[c.id]; });
        Store.setJSON(STORAGE_KEYS.CLASSES, kept);

        // 同步清理引用了已删班级的学生记录（置空classId）
        var changed = false;
        var newStudents = allStudents.map(function (s) {
            if (s.classId && removedIds[s.classId]) {
                s.classId = null;
                changed = true;
            }
            return s;
        });
        if (changed) Store.setJSON(STORAGE_KEYS.STUDENTS, newStudents);

        return Object.keys(removedIds).length;
    }

    /**
     * 修复/清除「幽灵班级」——本学期名册（学生数据）中不存在的班级
     * 场景：名册只有 二年级3班，但课程管理/课程编排下拉仍显示 二年级1班
     * 规则（严格学期隔离）：
     *   1. 本学期没有任何学生引用的班级 → 一律判定为幽灵班级，从班级表移除，
     *      并同步清除指向它的 课程/周课时/课表 残留记录
     *   2. 有学生引用但年级悬空（gradeId 不在本学期年级列表）→
     *      尝试通过学生的 gradeId / gradeName 把班级挂回正确年级（修复）
     *   3. 本学期年级列表为空时（异常状态）不做任何清除，避免误删
     * @param {string} term 学年学期
     * @returns {{fixed: number, removed: number}} 修复与移除的班级数量
     */
    function repairDanglingClasses(term) {
        if (!term) return { fixed: 0, removed: 0 };
        var allGrades = Store.getJSON(STORAGE_KEYS.GRADES) || [];
        var allClasses = Store.getJSON(STORAGE_KEYS.CLASSES) || [];
        var allStudents = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];

        var termGrades = allGrades.filter(function (g) { return g.term === term; });
        var termClasses = allClasses.filter(function (c) { return c.term === term; });
        // 年级列表为空时（异常状态）不做修复，避免误删
        if (termClasses.length === 0 || termGrades.length === 0) return { fixed: 0, removed: 0 };

        var validGradeIds = {};
        var gradeNameToId = {};
        termGrades.forEach(function (g) {
            validGradeIds[g.id] = true;
            gradeNameToId[g.name] = g.id;
        });

        // 本学期学生索引：classId -> 学生数
        var termStuCount = {};
        allStudents.forEach(function (s) {
            if (s.term === term && s.classId) {
                termStuCount[s.classId] = (termStuCount[s.classId] || 0) + 1;
            }
        });

        // 全量学生索引：classId -> [student]（规则2按需构建）
        var _allStuByClass = null;
        function stuByClassAll(cid) {
            if (!_allStuByClass) {
                _allStuByClass = {};
                allStudents.forEach(function (s) {
                    if (s.classId) {
                        if (!_allStuByClass[s.classId]) _allStuByClass[s.classId] = [];
                        _allStuByClass[s.classId].push(s);
                    }
                });
            }
            return _allStuByClass[cid] || [];
        }

        var fixed = 0, removed = 0;
        var removedIds = {};
        var changed = false;
        termClasses.forEach(function (c) {
            // 规则1：本学期无学生引用 → 幽灵班级，移除（无论年级是否正常）
            if (!termStuCount[c.id]) {
                removedIds[c.id] = true;
                removed++;
                return;
            }
            // 规则2：有学生引用但年级悬空 → 尝试通过学生的年级信息重新挂靠
            if (!validGradeIds[c.gradeId]) {
                var stus = stuByClassAll(c.id);
                var newGid = '';
                for (var i = 0; i < stus.length && !newGid; i++) {
                    var s = stus[i];
                    if (s.gradeId && validGradeIds[s.gradeId]) {
                        newGid = s.gradeId;
                    } else if (s.gradeName && gradeNameToId[s.gradeName]) {
                        newGid = gradeNameToId[s.gradeName];
                    }
                }
                if (newGid) {
                    c.gradeId = newGid;
                    fixed++;
                    changed = true;
                }
            }
        });

        if (changed || removed > 0) {
            Store.setJSON(STORAGE_KEYS.CLASSES, allClasses.filter(function (c) { return !removedIds[c.id]; }));
        }
        if (removed > 0) {
            // 同步清除指向幽灵班级的 课程/周课时/课表 残留记录
            [STORAGE_KEYS.COURSES, STORAGE_KEYS.SCHEDULE_HOURS, STORAGE_KEYS.SCHEDULE_TIMETABLE].forEach(function (key) {
                var arr = Store.getJSON(key) || [];
                var kept = arr.filter(function (x) { return !x.classId || !removedIds[x.classId]; });
                if (kept.length !== arr.length) Store.setJSON(key, kept);
            });
        }
        return { fixed: fixed, removed: removed };
    }

    /**
     * 数据结构版本迁移
     * v3: 取消演示数据，所有业务数据按学期隔离
     * v4: 职务字典顺序调整 — 校领导置顶（仅当数据等于旧默认值时替换，自定义数据保留）
     * v5: 修复学籍号中错误的年级编码（中文年级名无法被正则匹配导致全使用00）
     * v6: 一人一籍：学籍号统一为 S+年份+3位全局序号（终身不变，不随年级/班级变化）
     * v7: 学籍号改为 R + 8位入学年月日 + 校全局递增序号（序号最少2位前补0，无上限）
     * v8: 学科默认科目调整：电脑→体育，sort顺序改为 语文/数学/佤文/缅文/英文/科学/道法/体育/文化
     * v11: 学籍号前缀 R→L（教职工工号改用 R 前缀）；教职工工号统一为 R+8位入职年月日+全局序号
     * v14: ensureDefaultGrades 不再自动建班；清理已存在的空默认班级（无学生/课程/课时/班主任引用）
     * v21: 学籍号日期段与入学日期不一致的全校修正（入学日期为权威，日期段联动，序号不变，跨学期同号同步）
     */
    function migrateSchema() {
        var VERSION_KEY = SCHEMA_VERSION_KEY;
        var current = parseInt(Store.get(VERSION_KEY) || '0', 10);
        _lastLegacyCleaned = [];

        // 自愈：考核维度若被误存成单个对象（历史写入 bug），尝试从自动备份恢复数组，避免整站崩溃
        (function () {
            var raw = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS);
            if (raw === null || raw === undefined || Array.isArray(raw)) return;
            var backups = Store.getJSON(BACKUP_KEY) || [];
            for (var i = 0; i < backups.length; i++) {
                var v = backups[i] && backups[i].TEACHER_EVAL_ITEMS;
                if (Array.isArray(v) && v.length) {
                    Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, v);
                    return;
                }
            }
            Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, []);
        })();

        // 分类更名兼容：旧数据「德育班级管理」→「德育管理」（含班级与宿舍）
        (function () {
            var _catItems = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            var _catChanged = false;
            if (!Array.isArray(_catItems)) _catItems = [];
            _catItems.forEach(function (it) {
                if (it && it.category === '德育班级管理') { it.category = '德育管理'; _catChanged = true; }
            });
            if (_catChanged) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _catItems);
        })();

        // v3: 清除旧版演示数据（无 term 字段的年级/班级/学生/教师/成绩/履历）
        // 保留全局配置：学科/考试类型/职务字典/学校信息/管理员
        //
        // 安全阀（2026-12-05，F4）：sj_schema_version 一旦丢失（清库未带 keepKeys、
        // 手动清浏览器数据等），current 回落到 0，旧逻辑会无条件清表，把真实主档
        // 静默清空（实测复现：清库→导入→重载后学生/教师/班级/年级归零）。
        // 现按记录特征判定：表内存在真实数据特征的记录一律跳过并 console.warn，
        // 仅整表都是演示数据特征（或空表）时才清除；v3 以外的迁移行为不变。
        if (current < 3) {
            LEGACY_V3_CLEANUP_KEYS.forEach(function (entry) {
                // 当前学期为标量配置，按原口径直接清除（不参与记录特征判定）
                if (entry.key === STORAGE_KEYS.CURRENT_TERM) {
                    _lastLegacyCleaned.push(entry);
                    Store.remove(entry.key);
                    return;
                }
                var arr = Store.getJSON(entry.key);
                if (!Array.isArray(arr) || arr.length === 0) {
                    _lastLegacyCleaned.push(entry);
                    Store.remove(entry.key);
                    return;
                }
                var hasReal = arr.some(function (r) { return _isRealV3Record(entry.key, r); });
                if (hasReal) {
                    console.warn('[migrateSchema] v3 安全阀：' + entry.label + '（' + entry.key +
                        '）含真实数据 ' + arr.length + ' 条，跳过清理，未删除任何记录。');
                    return;
                }
                _lastLegacyCleaned.push(entry);
                Store.remove(entry.key);
            });
        }

        // v4: 职务字典顺序调整
        // 旧默认值（学生会→班委→校领导）替换为新默认值（校领导→班委→学生会）
        // 用户自定义过的职务字典（与旧默认值不完全一致）保留不动
        if (current < 4) {
            var LEGACY_POSITIONS = [
                '学生会会长', '学生会副会长', '学生会部长',
                '班长', '副班长', '学习委员', '纪律委员',
                '劳动委员', '文艺委员', '体育委员', '生活委员', '课代表',
                '校长', '副校长', '教务主任', '政教主任', '总务主任',
                '教研主任', '年级组长', '教研组长', '班主任', '副班主任'
            ];
            var posNow = Store.getJSON(STORAGE_KEYS.POSITIONS);
            var isLegacy = posNow && posNow.length === LEGACY_POSITIONS.length &&
                posNow.every(function (p, i) { return p === LEGACY_POSITIONS[i]; });
            if (isLegacy) {
                Store.setJSON(STORAGE_KEYS.POSITIONS, DEFAULT_POSITIONS.slice());
            }
        }

        if (current < 4) Store.set(VERSION_KEY, '4');

        // v5: 修复学籍号中错误的年级编码
        // 中文年级名（如"一年级"）无法被正则(\d+)匹配，导致所有年级编码错误地使用00
        if (current < 5) {
            var _grades = Store.getJSON(STORAGE_KEYS.GRADES) || [];
            var _classes = Store.getJSON(STORAGE_KEYS.CLASSES) || [];
            var _students = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            var _fixCount = 0;

            for (var _i = 0; _i < _students.length; _i++) {
                var _s = _students[_i];
                if (!_s.studentNo || !_s.gradeId || !_s.classId) continue;

                var _gradeObj = _grades.filter(function (g) { return g.id === _s.gradeId; })[0];
                var _gradeCode = Utils.getGradeCodeByName(_gradeObj ? _gradeObj.name : '');
                var _classObj = _classes.filter(function (c) { return c.id === _s.classId; })[0];
                var _classCode = Utils.getClassCodeByName(_classObj ? _classObj.name : '');

                var _oldNo = _s.studentNo;
                if (_oldNo.length >= 9 && /^\d{4}/.test(_oldNo)) {
                    var _oldGradeCode = _oldNo.substring(4, 6);
                    var _oldClassCode = _oldNo.substring(6, 8);
                    var _seq = _oldNo.substring(8);

                    if (_oldGradeCode !== _gradeCode || _oldClassCode !== _classCode) {
                        var _year = _oldNo.substring(0, 4);
                        _s.studentNo = _year + _gradeCode + _classCode + _seq;
                        _fixCount++;
                    }
                }
            }

            if (_fixCount > 0) {
                Store.setJSON(STORAGE_KEYS.STUDENTS, _students);
            }
        }

        if (current < 5) Store.set(VERSION_KEY, '5');

        // v6: 一人一籍 — 将学籍号统一为 S+年份+3位全局序号（终身不变）
        // 原来的旧格式：年份(4)+年级(2)+班级(2)+序号，例 202601011 → 新格式 S2026001
        if (current < 6) {
            var _allStudents = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];

            // 按 createTime 升序排序，保证编号顺序 = 创建时间顺序
            var _sorted = _allStudents.slice().sort(function (a, b) {
                var ta = typeof a.createTime === 'number' ? a.createTime : (new Date(a.createTime || 0).getTime());
                var tb = typeof b.createTime === 'number' ? b.createTime : (new Date(b.createTime || 0).getTime());
                return ta - tb;
            });

            var _seqCounter = 0;
            var _prefixYear = new Date().getFullYear();

            // 先找出现有 S+年份+3位序号格式中的最大序号，避免重复
            _allStudents.forEach(function (_s) {
                var _no = _s.studentNo || '';
                if (/^S\d{4}\d{3}$/.test(_no)) {
                    var _yearPart = _no.substring(1, 5);
                    _prefixYear = Math.max(_prefixYear, parseInt(_yearPart, 10));
                    var _existSeq = parseInt(_no.substring(5), 10);
                    if (_existSeq > _seqCounter) _seqCounter = _existSeq;
                }
            });

            var _usedNos = {}; // 记录已使用的新学号，防重复
            _allStudents.forEach(function (_s) {
                if (_s.studentNo) _usedNos[_s.studentNo] = true;
            });

            var _changeCount = 0;
            _sorted.forEach(function (_s) {
                var _curNo = _s.studentNo || '';
                // 已是 S+年份+3位序号 格式，跳过
                if (/^S\d{4}\d{3}$/.test(_curNo)) return;

                // 尝试从旧学籍号中提取年份；提取不到则用当前年
                var _enrollYear = _prefixYear;
                var _yearMatch = _curNo.match(/^(\d{4})/);
                if (_yearMatch) {
                    _enrollYear = parseInt(_yearMatch[1], 10) || _prefixYear;
                }

                // 生成唯一新学号
                var _tryCount = 0;
                while (_tryCount < 9999) {
                    _seqCounter += 1;
                    if (_seqCounter > 999) {
                        // 序号超3位时，将年份+1并重置序号
                        _enrollYear += 1;
                        _seqCounter = 1;
                    }
                    var _prefix = 'S' + _enrollYear;
                    var _newNo = _prefix + ('00' + _seqCounter).slice(-3);
                    if (!_usedNos[_newNo]) {
                        _usedNos[_newNo] = true;
                        _s.studentNo = _newNo;
                        _changeCount++;
                        break;
                    }
                    _tryCount++;
                }
            });

            if (_changeCount > 0) {
                Store.setJSON(STORAGE_KEYS.STUDENTS, _allStudents);
            }
        }

        if (current < 6) Store.set(VERSION_KEY, '6');

        // v7: 学籍号统一为 R + 8位入学年月日 + 校全局递增序号（序号不补零）
        if (current < 7) {
            var _stu = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];

            // 把日期（各种格式）解析成 Date
            function _parseDateStr(str) {
                if (!str) return null;
                var s = String(str).trim();
                var cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/);
                if (cn) return new Date(parseInt(cn[1], 10), parseInt(cn[2], 10) - 1, parseInt(cn[3], 10));
                var parts = s.split(/[-/.]/);
                if (parts.length === 3 && parts[0].length === 4) {
                    return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                }
                var d = new Date(s);
                return isNaN(d.getTime()) ? null : d;
            }

            // 先找到已有 R+8位日期+序号 格式的最大全局序号
            var _maxSeq = 0;
            var _usedNos = {};
            _stu.forEach(function (_s) {
                var _no = _s.studentNo || '';
                if (_no) _usedNos[_no] = true;
                if (/^R\d{8}\d+$/.test(_no)) {
                    var _seq = parseInt(_no.substring(9), 10);
                    if (_seq > _maxSeq) _maxSeq = _seq;
                }
            });

            // 序号最少2位前补0的辅助
            function _padSeq(n) { var s = '' + n; return s.length < 2 ? '0' + s : s; }

            // 按 createTime 升序处理，保证编号顺序对应创建时间
            var _sorted = _stu.slice().sort(function (a, b) {
                var ta = typeof a.createTime === 'number' ? a.createTime : (new Date(a.createTime || 0).getTime());
                var tb = typeof b.createTime === 'number' ? b.createTime : (new Date(b.createTime || 0).getTime());
                return ta - tb;
            });

            var _changed = 0;
            _sorted.forEach(function (_s) {
                var _cur = _s.studentNo || '';
                // 已是 R+8位日期+序号 格式：检查序号是否需要补零规范化
                if (/^R\d{8}\d+$/.test(_cur)) {
                    var _curSeqStr = _cur.substring(9);
                    var _curSeqNum = parseInt(_curSeqStr, 10);
                    var _normalized = _padSeq(_curSeqNum);
                    if (_normalized !== _curSeqStr) {
                        var _fixedNo = _cur.substring(0, 9) + _normalized;
                        if (!_usedNos[_fixedNo]) {
                            delete _usedNos[_cur];
                            _usedNos[_fixedNo] = true;
                            _s.studentNo = _fixedNo;
                            _changed++;
                        }
                    }
                    return;
                }

                // 入学日期优先取 enrollDate，其次用 createTime，再次用今天
                var _dateObj = _parseDateStr(_s.enrollDate);
                if (!_dateObj && typeof _s.createTime === 'number') _dateObj = new Date(_s.createTime);
                if (!_dateObj) {
                    var _ct = _parseDateStr(_s.createTime);
                    if (_ct) _dateObj = _ct;
                }
                if (!_dateObj) _dateObj = new Date();

                var _ymd = _dateObj.getFullYear() + ('0' + (_dateObj.getMonth() + 1)).slice(-2) + ('0' + _dateObj.getDate()).slice(-2);

                // 找一个未使用的全局序号（最少2位前补0，无上限）
                var _safe = 0;
                while (_safe < 999999) {
                    _maxSeq += 1;
                    var _newNo = 'R' + _ymd + _padSeq(_maxSeq);
                    if (!_usedNos[_newNo]) {
                        _usedNos[_newNo] = true;
                        _s.studentNo = _newNo;
                        _changed++;
                        break;
                    }
                    _safe++;
                }
            });

            if (_changed > 0) {
                Store.setJSON(STORAGE_KEYS.STUDENTS, _stu);
            }
        }

        if (current < 7) Store.set(VERSION_KEY, '7');

        // v8: 学科科目调整：电脑→体育，sort顺序为 语文(1)/数学(2)/佤文(3)/缅文(4)/英文(5)/科学(6)/道法(7)/体育(8)/文化(9)
        if (current < 8) {
            var _subs = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _LEGACY_SUB_SORT = { '语文': 1, '数学': 2, '科学': 3, '道法': 4, '佤文': 5, '缅文': 6, '英文': 7, '文化': 8, '电脑': 9 };
            var _NEW_SORT = { '语文': 1, '数学': 2, '佤文': 3, '缅文': 4, '英文': 5, '科学': 6, '道法': 7, '体育': 8, '文化': 9 };
            var _matchLegacy = _subs.length === 9 && _subs.every(function (s) { return _LEGACY_SUB_SORT[s.name] === s.sort; });
            if (_matchLegacy) {
                _subs.forEach(function (s) {
                    if (s.name === '电脑') s.name = '体育';
                    s.sort = _NEW_SORT[s.name] || s.sort;
                    if (s.name === '体育' && s.id === 'SUB09') s.type = '综合';
                });
                Store.setJSON(STORAGE_KEYS.SUBJECTS, _subs);
            }
        }

        if (current < 8) Store.set(VERSION_KEY, '8');

        // v9: 修复班级 term 字段丢失问题（旧版编辑保存时未带 term，导致 listByTerm 过滤不到）
        if (current < 9) {
            var _cls = Store.getJSON(STORAGE_KEYS.CLASSES) || [];
            var _grd = Store.getJSON(STORAGE_KEYS.GRADES) || [];
            var _grdTermMap = {};
            _grd.forEach(function (g) { if (g.id && g.term) _grdTermMap[g.id] = g.term; });
            var _fixed = 0;
            _cls.forEach(function (c) {
                if (!c.term && c.gradeId && _grdTermMap[c.gradeId]) {
                    c.term = _grdTermMap[c.gradeId];
                    _fixed++;
                }
            });
            if (_fixed > 0) {
                Store.setJSON(STORAGE_KEYS.CLASSES, _cls);
            }
        }

        if (current < 9) Store.set(VERSION_KEY, '9');

        // v10: 清理学生重复数据（同一学生被多次导入导致的重复记录）
        // 规则：多维度判重 —— 学籍号 → 姓名+性别+出生日期 → 姓名+年级+班级+学期
        //       保留 createTime 最早的记录
        if (current < 10) {
            var _students = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            if (_students.length > 0) {
                // 按 createTime 升序排序（最早的在前）
                var _sorted = _students.slice().sort(function (a, b) {
                    var ta = typeof a.createTime === 'number' ? a.createTime : (new Date(a.createTime || 0).getTime());
                    var tb = typeof b.createTime === 'number' ? b.createTime : (new Date(b.createTime || 0).getTime());
                    return ta - tb;
                });

                var _seenNos = {};
                var _seenIdentity = {};  // 姓名+性别+出生日期
                var _seenNameCls = {};   // 姓名+年级+班级+学期
                var _deduped = [];
                var _removedCount = 0;

                _sorted.forEach(function (_s) {
                    var _no = _s.studentNo || '';
                    var _nm = String(_s.name || '').trim();
                    var _gd = String(_s.gender || '').trim();
                    var _bd = String(_s.birthday || '').trim();
                    var _nk = _nm + '|' + (_s.gradeId || '') + '|' + (_s.classId || '') + '|' + (_s.term || '');
                    var _ik = _nm + '|' + _gd + '|' + _bd;

                    // 1. 学籍号判重（最可靠）
                    if (_no && _seenNos[_no]) {
                        _removedCount++;
                        return;
                    }
                    // 2. 核心身份判重：姓名+性别+出生日期 三者一致（有出生日期时启用）
                    if (_bd && _seenIdentity[_ik]) {
                        _removedCount++;
                        return;
                    }
                    // 3. 组织关系判重：姓名+年级+班级+学期
                    if (_seenNameCls[_nk]) {
                        _removedCount++;
                        return;
                    }

                    if (_no) _seenNos[_no] = true;
                    if (_bd) _seenIdentity[_ik] = true;
                    _seenNameCls[_nk] = true;
                    _deduped.push(_s);
                });

                if (_removedCount > 0) {
                    Store.setJSON(STORAGE_KEYS.STUDENTS, _deduped);
                }
            }
        }

        if (current < 10) Store.set(VERSION_KEY, '10');

        // v11: 学籍号前缀 R→L；教职工工号统一为 R+8位入职年月日+全局序号
        if (current < 11) {
            // --- 学生：R 前缀 → L 前缀 ---
            var _stu11 = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            var _stuChanged = 0;
            _stu11.forEach(function (_s) {
                var _no = _s.studentNo || '';
                if (/^R\d{8}\d+$/.test(_no)) {
                    _s.studentNo = 'L' + _no.substring(1);
                    _stuChanged++;
                }
            });
            if (_stuChanged > 0) {
                Store.setJSON(STORAGE_KEYS.STUDENTS, _stu11);
            }

            // --- 教师：旧格式（T+年份+序号）→ R+8位入职年月日+全局序号 ---
            var _tea11 = Store.getJSON(STORAGE_KEYS.TEACHERS) || [];

            function _parseDateStr11(str) {
                if (!str) return null;
                var s = String(str).trim();
                var cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/);
                if (cn) return new Date(parseInt(cn[1], 10), parseInt(cn[2], 10) - 1, parseInt(cn[3], 10));
                var parts = s.split(/[-/.]/);
                if (parts.length === 3 && parts[0].length === 4) {
                    return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                }
                var d = new Date(s);
                return isNaN(d.getTime()) ? null : d;
            }

            function _padSeq11(n) { var s = '' + n; return s.length < 2 ? '0' + s : s; }

            // 查找已有 R+8位日期+序号 格式的最大全局序号
            var _teaMaxSeq = 0;
            var _teaUsedNos = {};
            _tea11.forEach(function (_t) {
                var _no = _t.teacherNo || '';
                if (_no) _teaUsedNos[_no] = true;
                if (/^R\d{8}\d+$/.test(_no)) {
                    var _seq = parseInt(_no.substring(9), 10);
                    if (_seq > _teaMaxSeq) _teaMaxSeq = _seq;
                }
            });

            // 按 createTime 升序处理
            var _teaSorted = _tea11.slice().sort(function (a, b) {
                var ta = typeof a.createTime === 'number' ? a.createTime : (new Date(a.createTime || 0).getTime());
                var tb = typeof b.createTime === 'number' ? b.createTime : (new Date(b.createTime || 0).getTime());
                return ta - tb;
            });

            var _teaChanged = 0;
            _teaSorted.forEach(function (_t) {
                var _cur = _t.teacherNo || '';
                // 已是 R+8位日期+序号 格式：跳过
                if (/^R\d{8}\d+$/.test(_cur)) return;

                // 入职日期优先取 hireDate，其次 createTime，再次用今天
                var _dateObj = _parseDateStr11(_t.hireDate);
                if (!_dateObj && typeof _t.createTime === 'number') _dateObj = new Date(_t.createTime);
                if (!_dateObj) {
                    var _ct = _parseDateStr11(_t.createTime);
                    if (_ct) _dateObj = _ct;
                }
                if (!_dateObj) _dateObj = new Date();

                var _ymd = _dateObj.getFullYear() + ('0' + (_dateObj.getMonth() + 1)).slice(-2) + ('0' + _dateObj.getDate()).slice(-2);

                // 找一个未使用的全局序号
                var _safe = 0;
                while (_safe < 999999) {
                    _teaMaxSeq += 1;
                    var _newNo = 'R' + _ymd + _padSeq11(_teaMaxSeq);
                    if (!_teaUsedNos[_newNo]) {
                        _teaUsedNos[_newNo] = true;
                        if (_cur) delete _teaUsedNos[_cur];
                        _t.teacherNo = _newNo;
                        _teaChanged++;
                        break;
                    }
                    _safe++;
                }
            });

            if (_teaChanged > 0) {
                Store.setJSON(STORAGE_KEYS.TEACHERS, _tea11);
            }
        }

        if (current < 11) Store.set(VERSION_KEY, '11');

        // v12: 职务字典结构升级 — 字符串数组 → {name, type} 对象数组
        // type: teacher=教职工 / student=学生；已知学生职务归类，其余默认 teacher
        if (current < 12) {
            var _posArr = Store.getJSON(STORAGE_KEYS.POSITIONS);
            if (_posArr && _posArr.length && typeof _posArr[0] === 'string') {
                _posArr = _posArr.map(function (p) {
                    return { name: p, type: STUDENT_POSITION_NAMES.indexOf(p) >= 0 ? 'student' : 'teacher' };
                });
                Store.setJSON(STORAGE_KEYS.POSITIONS, _posArr);
            }
        }
        if (current < 12) Store.set(VERSION_KEY, '12');

        // v13: 班级去重 — 按 (gradeId + name + term) 去重，保留第一条
        // 同时修复 ensureDefaultGrades 创建的默认班级可能与已有数据重复的问题
        if (current < 13) {
            var _clsArr = Store.getJSON(STORAGE_KEYS.CLASSES);
            if (_clsArr && _clsArr.length) {
                var _seen = {};
                var _deduped = [];
                var _removedIds = [];
                _clsArr.forEach(function (_c) {
                    var _key = (_c.term || '') + '|' + (_c.gradeId || '') + '|' + (_c.name || '');
                    if (_seen[_key]) {
                        _removedIds.push(_c.id);
                    } else {
                        _seen[_key] = true;
                        _deduped.push(_c);
                    }
                });
                if (_removedIds.length) {
                    Store.setJSON(STORAGE_KEYS.CLASSES, _deduped);
                    // 被删班级的学生改为保留第一个班级（或置空）
                    var _stuArr = Store.getJSON(STORAGE_KEYS.STUDENTS);
                    if (_stuArr && _stuArr.length) {
                        var _remSet = {};
                        _removedIds.forEach(function (_id) { _remSet[_id] = true; });
                        var _changed = false;
                        _stuArr.forEach(function (_s) {
                            if (_s.classId && _remSet[_s.classId]) {
                                _s.classId = null;
                                _changed = true;
                            }
                        });
                        if (_changed) Store.setJSON(STORAGE_KEYS.STUDENTS, _stuArr);
                    }
                    // 教职工部门引用清理
                    var _teaArr = Store.getJSON(STORAGE_KEYS.TEACHERS);
                    if (_teaArr && _teaArr.length) {
                        var _remSet2 = {};
                        _removedIds.forEach(function (_id) { _remSet2[_id] = true; });
                        var _changed2 = false;
                        _teaArr.forEach(function (_t) {
                            if (_t.department && _remSet2[_t.department]) {
                                _t.department = '';
                                _changed2 = true;
                            }
                        });
                        if (_changed2) Store.setJSON(STORAGE_KEYS.TEACHERS, _teaArr);
                    }
                }
            }
        }
        if (current < 13) Store.set(VERSION_KEY, '13');

        // v14: 清理 ensureDefaultGrades 旧版本自动生成的"空默认班级"
        // 判定为空默认班级需同时满足：无学生引用、无课程引用、无周课时配置、无班主任
        // （班级记录现由名册编辑保存学生时按需创建，不再需要预置）
        if (current < 14) {
            var _clsAll = Store.getJSON(STORAGE_KEYS.CLASSES);
            if (_clsAll && _clsAll.length) {
                var _stuAll = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
                var _courseAll = Store.getJSON(STORAGE_KEYS.COURSES) || [];
                var _hoursAll = Store.getJSON(STORAGE_KEYS.SCHEDULE_HOURS) || [];
                var _hasStu = {}, _hasCourse = {}, _hasHours = {};
                _stuAll.forEach(function (s) { if (s.classId) _hasStu[s.classId] = true; });
                _courseAll.forEach(function (c) { if (c.classId) _hasCourse[c.classId] = true; });
                _hoursAll.forEach(function (h) { if (h.classId) _hasHours[h.classId] = true; });
                var _kept = [];
                _clsAll.forEach(function (c) {
                    var unused = !_hasStu[c.id] && !_hasCourse[c.id] && !_hasHours[c.id] && !c.headTeacher;
                    if (!unused) _kept.push(c);
                });
                if (_kept.length !== _clsAll.length) {
                    Store.setJSON(STORAGE_KEYS.CLASSES, _kept);
                }
            }
        }
        if (current < 14) Store.set(VERSION_KEY, '14');

        // v15: 添加新职务：中文老师、缅文老师、佤文老师、音乐老师（插入到教师职务区域）
        if (current < 15) {
            var _posNow = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
            var _newPositions = [
                { name: '中文老师', type: 'teacher' },
                { name: '缅文老师', type: 'teacher' },
                { name: '佤文老师', type: 'teacher' },
                { name: '音乐老师', type: 'teacher' }
            ];
            var _posNames = {};
            _posNow.forEach(function (p) { _posNames[p.name] = true; });
            // 找到最后一个教师职务的位置，在其后面插入
            var _lastTeacherIdx = -1;
            for (var _ti = 0; _ti < _posNow.length; _ti++) {
                if (_posNow[_ti].type === 'teacher') _lastTeacherIdx = _ti;
            }
            var _insertIdx = _lastTeacherIdx + 1;
            var _added = 0;
            // 先收集需要插入的新职务
            var _toInsert = [];
            _newPositions.forEach(function (np) {
                if (!_posNames[np.name]) {
                    _toInsert.push(np);
                    _added++;
                }
            });
            // 在最后一个教师职务之后插入
            if (_added > 0) {
                for (var _ii = _toInsert.length - 1; _ii >= 0; _ii--) {
                    _posNow.splice(_insertIdx, 0, _toInsert[_ii]);
                }
                Store.setJSON(STORAGE_KEYS.POSITIONS, _posNow);
            }
        }
        if (current < 15) Store.set(VERSION_KEY, '15');

        // v16: 新增学科：语言、拼音（不覆盖已有数据，仅追加缺失的学科）
        if (current < 16) {
            var _subsNow = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _subNames = {};
            _subsNow.forEach(function (s) { _subNames[s.name] = true; });
            var _newSubjects = [
                { id: 'SUB16', name: '语言', fullScore: 100, enabled: true, sort: 16, type: '主科' },
                { id: 'SUB17', name: '拼音', fullScore: 100, enabled: true, sort: 17, type: '主科' }
            ];
            _newSubjects.forEach(function (ns) {
                if (!_subNames[ns.name]) {
                    // 避免 id 冲突
                    var _nid = ns.id;
                    while (_subsNow.some(function (s) { return s.id === _nid; })) {
                        _nid = 'SUB' + Math.random().toString(36).substr(2, 6).toUpperCase();
                    }
                    _subsNow.push({
                        id: _nid, name: ns.name, fullScore: ns.fullScore,
                        enabled: ns.enabled, sort: ns.sort, type: ns.type,
                        includeTeacherAward: true
                    });
                }
            });
            Store.setJSON(STORAGE_KEYS.SUBJECTS, _subsNow);
        }
        if (current < 16) Store.set(VERSION_KEY, '16');

        // v17: 新增学科：班会（每周一第一节统一课程，不参与考试，不出现在成绩录入中）
        if (current < 17) {
            var _subsBan = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _hasBan = _subsBan.some(function (s) { return s.name === '班会'; });
            if (!_hasBan) {
                var _banId = 'SUB18';
                while (_subsBan.some(function (s) { return s.id === _banId; })) {
                    _banId = 'SUB' + Math.random().toString(36).substr(2, 6).toUpperCase();
                }
                _subsBan.push({
                    id: _banId, name: '班会', fullScore: 0,
                    enabled: true, sort: 18, type: '其他', noExam: true
                });
                Store.setJSON(STORAGE_KEYS.SUBJECTS, _subsBan);
            }
        }
        if (current < 17) Store.set(VERSION_KEY, '17');

        // v18: 修复历史撞号数据 —— 旧版 genId（时间戳+0~999随机数）在名册批量导入
        // 同毫秒内连续调用会让两位教师/学生共用同一个 ID。系统按 id 建映射时后者覆盖
        // 前者，导致课程编排/课程管理里"老师名字挂在别人课程下"、编辑删除误伤。
        // 本迁移：同 id 的多人记录，保留首条 id，其余重新分配唯一 id；
        // 所有引用该 id 的业务数据统一指向保留 id（同一批导入的记录必然同学期，
        // 业务上无法再区分，归并到首位人员，与系统此前的显示/编辑行为一致）。
        if (current < 18) {
            (function repairDuplicatePeople() {
                // 通用：给"人"列表去重。prefix：新 ID 前缀；existing：全部已占用 id
                function dedupPeople(listKey, prefix) {
                    var people = Store.getJSON(listKey) || [];
                    var usedIds = {};
                    people.forEach(function (p) { if (p && p.id) usedIds[p.id] = true; });
                    var groups = {};
                    people.forEach(function (p, idx) {
                        if (!p || !p.id) return;
                        (groups[p.id] = groups[p.id] || []).push(idx);
                    });
                    var idMap = {}; // 旧 id -> 保留 id
                    var changed = false;
                    Object.keys(groups).forEach(function (id) {
                        var idxs = groups[id];
                        if (idxs.length <= 1) return;
                        idMap[id] = id; // 首条保留原 id
                        for (var k = 1; k < idxs.length; k++) {
                            var nid = Utils.genId(prefix);
                            var guard = 0;
                            while (usedIds[nid] && guard++ < 50) nid = Utils.genId(prefix);
                            usedIds[nid] = true;
                            people[idxs[k]].id = nid;
                            changed = true;
                        }
                    });
                    if (changed) Store.setJSON(listKey, people);
                    return { idMap: idMap, changed: changed };
                }
                // 通用：把引用表中 refField 字段属于旧 id 的值改为保留 id
                function remapRefs(listKey, refField, idMap) {
                    var list = Store.getJSON(listKey);
                    if (!Array.isArray(list)) return false;
                    var changed = false;
                    list.forEach(function (r) {
                        if (r && r[refField] && idMap[r[refField]] && r[refField] !== idMap[r[refField]]) {
                            r[refField] = idMap[r[refField]];
                            changed = true;
                        }
                    });
                    if (changed) Store.setJSON(listKey, list);
                    return changed;
                }
                // 履历表：ownerType/ownerId 多态引用
                function remapResumes(ownerType, idMap) {
                    var list = Store.getJSON(STORAGE_KEYS.RESUMES);
                    if (!Array.isArray(list)) return false;
                    var changed = false;
                    list.forEach(function (r) {
                        if (r && r.ownerType === ownerType && r.ownerId && idMap[r.ownerId] &&
                            r.ownerId !== idMap[r.ownerId]) {
                            r.ownerId = idMap[r.ownerId];
                            changed = true;
                        }
                    });
                    if (changed) Store.setJSON(STORAGE_KEYS.RESUMES, list);
                    return changed;
                }

                // —— 教师：修 sj_teachers，级联 课程/课表/工作证/履历 ——
                var tRes = dedupPeople(STORAGE_KEYS.TEACHERS, 'T');
                if (tRes.changed) {
                    remapRefs(STORAGE_KEYS.COURSES, 'teacherId', tRes.idMap);
                    remapRefs(STORAGE_KEYS.SCHEDULE_TIMETABLE, 'teacherId', tRes.idMap);
                    remapRefs(STORAGE_KEYS.WORK_CARDS, 'teacherId', tRes.idMap);
                    remapResumes('teacher', tRes.idMap);
                }
                // —— 学生：修 sj_students，级联 成绩/校卡/德育/履历 ——
                var sRes = dedupPeople(STORAGE_KEYS.STUDENTS, 'S');
                if (sRes.changed) {
                    remapRefs(STORAGE_KEYS.SCORES, 'studentId', sRes.idMap);
                    remapRefs(STORAGE_KEYS.CARDS, 'studentId', sRes.idMap);
                    remapRefs(STORAGE_KEYS.MORAL_RECORDS, 'studentId', sRes.idMap);
                    remapResumes('student', sRes.idMap);
                }
            })();
        }
        if (current < 18) Store.set(VERSION_KEY, '18');

        // v19: 新增学科：舞蹈（文艺类，可在课程管理/课程编排中分配任课教师，不覆盖已有同名学科）
        if (current < 19) {
            var _subsDance = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _hasDance = _subsDance.some(function (s) { return s.name === '舞蹈'; });
            if (!_hasDance) {
                var _danceId = 'SUB19';
                while (_subsDance.some(function (s) { return s.id === _danceId; })) {
                    _danceId = 'SUB' + Math.random().toString(36).substr(2, 6).toUpperCase();
                }
                _subsDance.push({
                    id: _danceId, name: '舞蹈', fullScore: 100,
                    enabled: true, sort: 19, type: '文艺'
                });
                Store.setJSON(STORAGE_KEYS.SUBJECTS, _subsDance);
            }
        }
        if (current < 19) Store.set(VERSION_KEY, '19');

        // v20: 学科「佤文」拆分为「佤语」「佤数」
        // 1) 佤文直接改名为佤语（保留原 SUB05 id，历史成绩/课程/课表按 id 关联，全部保留）
        // 2) 新增佤数（民族类，插在佤语之后 sort=4），原 sort>=4 的学科整体后移 1 位保持自然顺序
        if (current < 20) {
            var _subsWa = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _nameSetWa = {};
            _subsWa.forEach(function (s) { _nameSetWa[s.name] = true; });
            var _changedWa = false;
            // —— 佤文 → 佤语（用户已自建佤语时不改名，避免重名） ——
            if (_nameSetWa['佤文'] && !_nameSetWa['佤语']) {
                _subsWa.forEach(function (s) {
                    if (s.name === '佤文') { s.name = '佤语'; _changedWa = true; }
                });
            }
            // —— 补充佤数 ——
            var _hasWaMath = _subsWa.some(function (s) { return s.name === '佤数'; });
            if (!_hasWaMath) {
                // 腾出 sort=4：数字型 sort>=4 的学科整体后移 1（相对顺序不变）
                _subsWa.forEach(function (s) {
                    var _sv = Number(s.sort);
                    if (!isNaN(_sv) && _sv >= 4) { s.sort = _sv + 1; }
                });
                var _waMathId = 'SUB20';
                while (_subsWa.some(function (s) { return s.id === _waMathId; })) {
                    _waMathId = 'SUB' + Math.random().toString(36).substr(2, 6).toUpperCase();
                }
                _subsWa.push({
                    id: _waMathId, name: '佤数', fullScore: 100,
                    enabled: true, sort: 4, type: '民族'
                });
                _changedWa = true;
            }
            if (_changedWa) Store.setJSON(STORAGE_KEYS.SUBJECTS, _subsWa);
        }
        if (current < 20) Store.set(VERSION_KEY, '20');

        // v21: 学籍号日期段与入学日期不一致的全校修正
        // 背景：旧版本修改/导入更新入学日期不会联动学籍号，产生如 L20250830214（日期段08-30）与入学时间2025-09-01不一致的存量数据
        // 规则：入学日期为权威 → 学籍号仅替换日期段（序号不变）；同一学籍号的跨学期记录（一人一籍）一并同步；
        //      与他人新号冲突时序号自动顺延；入学日期缺失/无法解析、日期段已一致、旧号不合规的一律不动
        if (current < 21) {
            var _studentsV21 = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            var _v21Used = {};   // 全校学籍号占用表（动态维护，防止修正过程中互相撞号）
            _studentsV21.forEach(function (s) { if (s.studentNo) _v21Used[s.studentNo] = true; });
            var _v21Fixed = 0;
            // 按学籍号分组（一人一籍：同号跨学期记录一并处理）
            var _v21ByNo = {};
            _studentsV21.forEach(function (s) {
                var _no = $.trim(s.studentNo || '');
                if (_no && /^L\d{8}\d+$/.test(_no)) {
                    (_v21ByNo[_no] = _v21ByNo[_no] || []).push(s);
                }
            });
            Object.keys(_v21ByNo).forEach(function (_oldNo) {
                var _recs = _v21ByNo[_oldNo];
                // 取该号下第一条可解析的入学日期作为权威日期
                var _ymd = '';
                for (var _i = 0; _i < _recs.length; _i++) {
                    var _ed = $.trim(_recs[_i].enrollDate || '');
                    if (!_ed) continue;
                    var _m = _ed.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
                    if (_m) {
                        var _y = parseInt(_m[1], 10), _mo = parseInt(_m[2], 10), _d = parseInt(_m[3], 10);
                        if (_y > 1900 && _mo >= 1 && _mo <= 12 && _d >= 1 && _d <= 31) {
                            _ymd = _y + ('0' + _mo).slice(-2) + ('0' + _d).slice(-2);
                            break;
                        }
                    }
                }
                if (!_ymd) return;                          // 无可解析入学日期，不动
                if (_oldNo.substring(1, 9) === _ymd) return; // 日期段已一致，不动
                var _seqStr = _oldNo.substring(9);
                var _seq = parseInt(_seqStr, 10);
                delete _v21Used[_oldNo];                    // 释放旧号，再找不冲突的新号
                var _cand = 'L' + _ymd + _seqStr;
                while (_v21Used[_cand]) {
                    _seq++;
                    _seqStr = '' + _seq;
                    if (_seqStr.length < 2) _seqStr = '0' + _seqStr;
                    _cand = 'L' + _ymd + _seqStr;
                }
                _recs.forEach(function (s) { s.studentNo = _cand; });
                _v21Used[_cand] = true;
                _v21Fixed++;
            });
            if (_v21Fixed > 0) Store.setJSON(STORAGE_KEYS.STUDENTS, _studentsV21);
        }
        if (current < 21) Store.set(VERSION_KEY, '21');

        // v22: 教师考核维度体系升级——从"德能勤绩廉"五大类10项，升级为四大板块12项的新版体系
        // 同时清掉旧评分记录（维度全换了，旧分没意义）
        if (current < 22) {
            var _oldEvalItems = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            var _IS_OLD_SYS = _oldEvalItems.some(function (x) {
                return ['师德师风', '出勤情况', '教学实绩', '政治表现', '工作量', '廉洁自律'].indexOf(x.name) >= 0;
            });
            if (_IS_OLD_SYS || _oldEvalItems.length === 0) {
                var _NEW_EVAL_ITEMS = [
                    { id: 'TI2301', name: '爱国守法',       category: '师德与职业行为', maxScore: 3, weight: 3 },
                    { id: 'TI2302', name: '爱岗敬业',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                    { id: 'TI2303', name: '关爱学生',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                    { id: 'TI2304', name: '为人师表',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                    { id: 'TI2201', name: '备课教案',       category: '教学常规',     maxScore: 9, weight: 9 },
                    { id: 'TI2202', name: '班级黑板报',       category: '教学常规',     maxScore: 3, weight: 3 },
                    { id: 'TI2203', name: '作业布置批改',   category: '教学常规',     maxScore: 9, weight: 9 },
                    { id: 'TI2204', name: '同步指导同步度', category: '教学常规',     maxScore: 9, weight: 9 },
                    { id: 'TI2205', name: '学情达成情况',   category: '教学成效',     maxScore: 15, weight: 15 },
                    { id: 'TI2206', name: '学生进步转化',   category: '教学成效',     maxScore: 10, weight: 10 },
                    { id: 'TI2207', name: '卫生',           category: '德育管理', maxScore: 4,  weight: 4  },
                    { id: 'TI2208', name: '两操',           category: '德育管理', maxScore: 4,  weight: 4  },
                    { id: 'TI2209', name: '纪律',           category: '德育管理', maxScore: 4,  weight: 4  },
                    { id: 'TI2210', name: '出勤',           category: '德育管理', maxScore: 4,  weight: 4  },
                    { id: 'TI2211', name: '校服',           category: '德育管理', maxScore: 2,  weight: 2  },
                    { id: 'TI2212', name: '校卡',           category: '德育管理', maxScore: 2,  weight: 2  },
                ];
                Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _NEW_EVAL_ITEMS);
                // 清掉旧评分记录（维度 id 全换了，旧分没意义）
                Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS, []);
                // 清掉旧 INIT_FLAG，让 teacher-evaluation.html 里的懒初始化也同步
                localStorage.removeItem('sj_teacher_eval_inited');
            }
        }
        if (current < 22) Store.set(VERSION_KEY, '22');

        // v23: 教师考核分值体系按权威规范重构（师德15 + 教学常规30 + 教学成效25 + 德育20 + 考勤10 = 100）
        // 依据：
        //  1) 教育部《新时代中小学教师职业行为十项准则》：师德失范“一票否决”；
        //  2) 《济南市中小学教师师德考核办法》：师德按不低于年度考核 15% 的权重计入，师德优秀方可评优秀；
        //  3) 人社部发〔2023〕6号《事业单位工作人员考核规定》第十五条：优秀等次一般不超过参评人数的 20%；
        //  4) 地方教育行政部门考核方案（如霍山县、金寨县）：师德15~30分、考勤约10分。
        // 迁移原则：不清空历史评分记录；按“板块+名称”更新分值/权重、补齐师德维度，并按新权重重算板块总分。
        if (current < 23) {
            var _v23Target = [
                { id: 'TI2301', name: '爱国守法',       category: '师德与职业行为', maxScore: 3, weight: 3 },
                { id: 'TI2302', name: '爱岗敬业',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                { id: 'TI2303', name: '关爱学生',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                { id: 'TI2304', name: '为人师表',       category: '师德与职业行为', maxScore: 4, weight: 4 },
                { id: 'TI2201', name: '备课教案',       category: '教学常规',       maxScore: 9, weight: 9 },
                { id: 'TI2202', name: '班级黑板报',     category: '教学常规',       maxScore: 3, weight: 3 },
                { id: 'TI2203', name: '作业布置批改',   category: '教学常规',       maxScore: 9, weight: 9 },
                { id: 'TI2204', name: '同步指导同步度', category: '教学常规',       maxScore: 9, weight: 9 },
                { id: 'TI2205', name: '学情达成情况',   category: '教学成效',       maxScore: 15, weight: 15 },
                { id: 'TI2206', name: '学生进步转化',   category: '教学成效',       maxScore: 10, weight: 10 },
                { id: 'TI2207', name: '卫生',           category: '德育管理',   maxScore: 4, weight: 4 },
                { id: 'TI2208', name: '两操',           category: '德育管理',   maxScore: 4, weight: 4 },
                { id: 'TI2209', name: '纪律',           category: '德育管理',   maxScore: 4, weight: 4 },
                { id: 'TI2210', name: '出勤',           category: '德育管理',   maxScore: 4, weight: 4 },
                { id: 'TI2211', name: '校服',           category: '德育管理',   maxScore: 2, weight: 2 },
                { id: 'TI2212', name: '校卡',           category: '德育管理',   maxScore: 2, weight: 2 },
            ];
            var _v23Categories = ['师德与职业行为', '教学常规', '教学成效', '德育管理'];
            var _v23KeyOf = function (it) { return it.category + '|' + it.name; };

            var _v23Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            // 移除旧版遗留板块（考勤已独立成页，不再作为评分维度）
            _v23Items = _v23Items.filter(function (it) { return _v23Categories.indexOf(it.category) >= 0; });
            if (_v23Items.length === 0) {
                _v23Items = JSON.parse(JSON.stringify(_v23Target));
            } else {
                var _v23Map = {};
                _v23Items.forEach(function (it) { _v23Map[_v23KeyOf(it)] = it; });
                // 按板块+名称更新既有维度；缺失的补齐（旧库没有师德维度）
                _v23Target.forEach(function (t) {
                    var hit = _v23Map[_v23KeyOf(t)];
                    if (hit) {
                        hit.maxScore = t.maxScore;
                        hit.weight = t.weight;
                    } else {
                        _v23Items.push(JSON.parse(JSON.stringify(t)));
                    }
                });
                // 同一板块+名称去重，避免历史迁移产生重复列
                var _v23Seen = {};
                _v23Items = _v23Items.filter(function (it) {
                    var k = _v23KeyOf(it);
                    if (_v23Seen[k]) return false;
                    _v23Seen[k] = true;
                    return true;
                });
            }
            Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v23Items);

            // 按新权重重算历史记录板块总分（不清空记录）
            var _v23Recs = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS) || [];
            if (_v23Recs.length) {
                var _v23ById = {};
                _v23Items.forEach(function (it) { _v23ById[it.id] = it; });
                var _v23HeadNames = {};
                (Store.getJSON(STORAGE_KEYS.CLASSES) || []).forEach(function (c) {
                    if (c && c.headTeacher) _v23HeadNames[c.headTeacher] = true;
                });
                var _v23TeacherById = {};
                (Store.getJSON(STORAGE_KEYS.TEACHERS) || []).forEach(function (t) {
                    if (t && t.id) _v23TeacherById[t.id] = t;
                });
                var _v23IsHead = function (t) {
                    if (!t) return false;
                    return (String(t.position || '') + String(t.jobTitle || '')).indexOf('班主任') !== -1 || !!_v23HeadNames[t.name];
                };
                _v23Recs.forEach(function (r) {
                    if (!r || !r.scores) return;
                    var cats = {}, total = 0, hasVal = false;
                    Object.keys(r.scores).forEach(function (iid) {
                        var it = _v23ById[iid];
                        if (!it || !it.maxScore) return;
                        cats[it.category] = true;
                        var v = Number(r.scores[iid]);
                        if (isNaN(v)) return;
                        v = Math.min(it.maxScore, Math.max(0, v));
                        total += (v / it.maxScore) * (it.weight || it.maxScore);
                        hasVal = true;
                    });
                    if (!hasVal) return;
                    var sec = r.sectionKey;
                    if (!sec) {
                        if (cats['师德与职业行为']) sec = 'ethics';
                        else if (cats['教学常规']) sec = 'routine';
                        else if (cats['教学成效']) sec = 'effect';
                        else if (cats['德育管理']) sec = 'moral';
                    }
                    if (!sec) return;
                    if (sec === 'moral') {
                        var mt = _v23TeacherById[r.teacherId];
                        // 无法确认教师身份时保留原值，避免误改历史数据
                        if (!mt) return;
                        if (!_v23IsHead(mt)) total = total / 2;   // 科任按 50% 折算（海阳市/五莲县班级管理考核口径）
                    }
                    if (sec === 'ethics' && r.ethics_veto) total = 0;
                    r[sec + '_total'] = Math.round(total * 10) / 10;
                    r.sectionKey = sec;
                });
                Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS, _v23Recs);
            }
        }
        if (current < 23) Store.set(VERSION_KEY, '23');

        // v24: 德育管理「卫生(4分)」拆分为「文明班级(2分)」「环境区卫生(2分)」，板块满分保持 20 分
        // 保留原「卫生」维度 id 改名为「文明班级」（历史评分记录按 id 沿用），再补一个「环境区卫生」维度；
        // 历史记录已保存的板块总分不重算，避免影响已完成的考核结果。
        if (current < 24) {
            var _v24Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v24Items.length) {
                var _v24Old = null, _v24OldAt = -1, _v24HasClass = false, _v24HasArea = false;
                _v24Items.forEach(function (it, i) {
                    if (!it || it.category !== '德育管理') return;
                    if (it.name === '文明班级') _v24HasClass = true;
                    if (it.name === '环境区卫生') _v24HasArea = true;
                    if (it.name === '卫生' && !_v24Old) { _v24Old = it; _v24OldAt = i; }
                });
                if (_v24Old) {
                    _v24Old.name = '文明班级';
                    _v24Old.maxScore = 2;
                    _v24Old.weight = 2;
                    _v24HasClass = true;
                }
                if (_v24HasClass && !_v24HasArea) {
                    var _v24Id = 'TI2213';
                    while (_v24Items.some(function (it) { return it && it.id === _v24Id; })) {
                        _v24Id = 'TI' + Math.random().toString(36).substr(2, 6).toUpperCase();
                    }
                    var _v24New = { id: _v24Id, name: '环境区卫生', category: '德育管理', maxScore: 2, weight: 2 };
                    // 紧跟“文明班级”排列，避免新维度落到表尾
                    if (_v24OldAt >= 0) _v24Items.splice(_v24OldAt + 1, 0, _v24New);
                    else _v24Items.push(_v24New);
                }
                Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v24Items);
            }
        }
        if (current < 24) Store.set(VERSION_KEY, '24');

        // v25: 学科名称统一：「劳动课」→「劳动」（学科库中已有「劳动」时不动，避免重名）
        if (current < 25) {
            var _v25Subjects = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            if (!_v25Subjects.some(function (s) { return s && s.name === '劳动'; })) {
                var _v25Renamed = false;
                _v25Subjects.forEach(function (s) {
                    if (s && s.name === '劳动课') { s.name = '劳动'; _v25Renamed = true; }
                });
                if (_v25Renamed) Store.setJSON(STORAGE_KEYS.SUBJECTS, _v25Subjects);
            }
        }
        if (current < 25) Store.set(VERSION_KEY, '25');

        // v26: 职务字典追加「学生会」（学生通用标签）
        if (current < 26) {
            var _v26Positions = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
            if (_v26Positions.length && !_v26Positions.some(function (p) { return p && p.name === '学生会'; })) {
                // 插到学生会会长前面
                var _v26Idx = _v26Positions.findIndex(function (p) { return p && p.name === '学生会会长'; });
                var _v26Insert = { name: '学生会', type: 'student' };
                if (_v26Idx >= 0) {
                    _v26Positions.splice(_v26Idx, 0, _v26Insert);
                } else {
                    _v26Positions.push(_v26Insert);
                }
                Store.setJSON(STORAGE_KEYS.POSITIONS, _v26Positions);
            }
        }
        if (current < 26) Store.set(VERSION_KEY, '26');

        // v27: 德育管理新增「文明宿舍(2分)」，校服/校卡各由 2 分调整为 1 分，板块满分保持 20 分
        // 依据：政教处学生违纪扣分标准中「宿舍卫生不合格」按 2 分记；板块满分不变，不重算历史考核结果。
        if (current < 27) {
            var _v27Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v27Items.length) {
                var _v27Changed = false;
                _v27Items.forEach(function (it) {
                    if (!it || it.category !== '德育管理') return;
                    if ((it.name === '校服' || it.name === '校卡') && (it.maxScore !== 1 || it.weight !== 1)) {
                        it.maxScore = 1; it.weight = 1; _v27Changed = true;
                    }
                    if (it.name === '文明宿舍' && (it.maxScore !== 2 || it.weight !== 2)) {
                        it.maxScore = 2; it.weight = 2; _v27Changed = true;
                    }
                });
                var _v27Has = _v27Items.some(function (it) {
                    return it && it.category === '德育管理' && it.name === '文明宿舍';
                });
                if (!_v27Has) {
                    var _v27At = -1;
                    for (var _v27i = 0; _v27i < _v27Items.length; _v27i++) {
                        if (_v27Items[_v27i] && _v27Items[_v27i].category === '德育管理' && _v27Items[_v27i].name === '环境区卫生') { _v27At = _v27i; break; }
                    }
                    var _v27Id = 'TI2214';
                    while (_v27Items.some(function (it) { return it && it.id === _v27Id; })) {
                        _v27Id = 'TI' + Math.random().toString(36).substr(2, 6).toUpperCase();
                    }
                    var _v27New = { id: _v27Id, name: '文明宿舍', category: '德育管理', maxScore: 2, weight: 2 };
                    // 紧跟“环境区卫生”排列，避免新维度落到表尾
                    if (_v27At >= 0) _v27Items.splice(_v27At + 1, 0, _v27New);
                    else _v27Items.push(_v27New);
                    _v27Changed = true;
                }
                if (_v27Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v27Items);
            }
        }
        if (current < 27) Store.set(VERSION_KEY, '27');

        // v28: 教师考核分值规范化（板块满分不变 15/30/25/20/10，合计 100）
        // 依据：人社部发〔2023〕6号“德能勤绩廉”考核结构、教育部《新时代中小学教师职业行为十项准则》
        //   （师德第一标准）、人社部发〔2015〕79号“师德为先、能力为重、业绩导向”。
        // 调整：师德 4/4/4/3；教学常规三项各 10 分；班级黑板报由教学常规迁入德育（3分）；
        //       德育“出勤”更名“学生出勤”，两操/纪律/学生出勤各 3 分，德育 9 项合计 20 分；校服/校卡各 1 分。
        // 不重算历史考核结果（既有 section_total 保持原值）。
        if (current < 28) {
            var _v28Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v28Items.length) {
                var _v28Changed = false;
                var _v28Set = function (it, score) {
                    if (it.maxScore !== score || it.weight !== score) {
                        it.maxScore = score; it.weight = score; _v28Changed = true;
                    }
                };
                _v28Items.forEach(function (it) {
                    if (!it) return;
                    var n = it.name || '';
                    if (n === '爱国守法') { _v28Set(it, 4); }
                    else if (n === '为人师表') { _v28Set(it, 3); }
                    else if (n === '备课教案' || n === '作业布置批改' || n === '同步指导同步度') { _v28Set(it, 10); }
                });
                _v28Items.forEach(function (it) {
                    if (!it || it.category !== '德育管理') return;
                    var n = it.name || '';
                    if (n === '卫生') { it.name = '文明班级'; n = '文明班级'; _v28Changed = true; }
                    if (n === '校服管控') { it.name = '校服'; n = '校服'; _v28Changed = true; }
                    if (n === '出勤') { it.name = '学生出勤'; n = '学生出勤'; _v28Changed = true; }
                    if (n.indexOf('卫生') >= 0) { _v28Set(it, 2); }
                    if (n === '两操' || n === '纪律' || n === '学生出勤') { _v28Set(it, 3); }
                    if (n === '班级黑板报') { _v28Set(it, 3); }
                    if (n === '校服' || n === '校卡') { _v28Set(it, 1); }
                });
                // 班级黑板报：教学常规 → 德育管理，排在“文明宿舍”之后
                var _v28BbAt = -1;
                for (var _v28i = 0; _v28i < _v28Items.length; _v28i++) {
                    if (_v28Items[_v28i] && _v28Items[_v28i].name === '班级黑板报' && _v28Items[_v28i].category === '教学常规') { _v28BbAt = _v28i; break; }
                }
                if (_v28BbAt >= 0) {
                    var _v28Bb = _v28Items.splice(_v28BbAt, 1)[0];
                    _v28Bb.category = '德育管理';
                    _v28Bb.maxScore = 3; _v28Bb.weight = 3;
                    var _v28Ins = -1;
                    for (var _v28j = 0; _v28j < _v28Items.length; _v28j++) {
                        if (_v28Items[_v28j] && _v28Items[_v28j].category === '德育管理' && _v28Items[_v28j].name === '文明宿舍') { _v28Ins = _v28j + 1; break; }
                    }
                    if (_v28Ins >= 0) _v28Items.splice(_v28Ins, 0, _v28Bb);
                    else _v28Items.push(_v28Bb);
                    _v28Changed = true;
                }
                var _v28HasBb = _v28Items.some(function (it) { return it && it.category === '德育管理' && it.name === '班级黑板报'; });
                if (!_v28HasBb) {
                    var _v28Id = 'TI2215';
                    while (_v28Items.some(function (it) { return it && it.id === _v28Id; })) {
                        _v28Id = 'TI' + Math.random().toString(36).substr(2, 6).toUpperCase();
                    }
                    _v28Items.push({ id: _v28Id, name: '班级黑板报', category: '德育管理', maxScore: 3, weight: 3 });
                    _v28Changed = true;
                }
                if (_v28Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v28Items);
            }
        }
        if (current < 28) Store.set(VERSION_KEY, '28');

        // v29: 教学常规、教学成效分值细化（板块满分不变，历史考核结果不重算）
        // 教学常规 30 = 备课教案8 + 课堂教学组织9 + 作业布置批改7 + 同步指导同步度6
        // 教学成效 25 = 学情达成情况10 + 学生进步转化8 + 学科培优成果7
        if (current < 29) {
            var _v29Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v29Items.length) {
                var _v29Changed = false;
                var _v29Set = function (it, score) {
                    if (it.maxScore !== score || it.weight !== score) { it.maxScore = score; it.weight = score; _v29Changed = true; }
                };
                var _v29Score = {
                    '备课教案': 8, '课堂教学组织': 9, '作业布置批改': 7, '同步指导同步度': 6,
                    '学情达成情况': 10, '学生进步转化': 8, '学科培优成果': 7
                };
                _v29Items.forEach(function (it) {
                    if (!it || _v29Score[it.name] === undefined) return;
                    _v29Set(it, _v29Score[it.name]);
                });
                var _v29Ins = function (cat, name, score) {
                    if (_v29Items.some(function (x) { return x && x.category === cat && x.name === name; })) return;
                    var last = -1;
                    for (var i = 0; i < _v29Items.length; i++) {
                        if (_v29Items[i] && _v29Items[i].category === cat) last = i;
                    }
                    var id = 'TI2216';
                    while (_v29Items.some(function (x) { return x && x.id === id; })) {
                        id = 'TI' + Math.random().toString(36).substr(2, 6).toUpperCase();
                    }
                    var item = { id: id, name: name, category: cat, maxScore: score, weight: score };
                    if (last >= 0) _v29Items.splice(last + 1, 0, item); else _v29Items.push(item);
                    _v29Changed = true;
                };
                _v29Ins('教学常规', '课堂教学组织', 9);
                _v29Ins('教学成效', '学科培优成果', 7);
                if (_v29Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v29Items);
            }
        }
        if (current < 29) Store.set(VERSION_KEY, '29');

        // v30: 教学常规、教学成效调减的分值并入“值周登记”（德育管理），总分仍 100
        // 教学常规 21 = 备课教案8 + 作业布置批改7 + 同步指导同步度6（移除“课堂教学组织”）
        // 教学成效 24 = 学情达成情况10 + 学生进步转化8 + 学科培优成果6
        // 德育 30 = 卫生3项各3 + 班级黑板报4 + 两操4 + 纪律4 + 学生出勤5 + 校服2 + 校卡2
        // 历史考核结果不重算。
        if (current < 30) {
            var _v30Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v30Items.length) {
                var _v30Changed = false;
                var _v30Score = {
                    '爱国守法': 4, '为人师表': 3,
                    '备课教案': 8, '作业布置批改': 7, '同步指导同步度': 6,
                    '学情达成情况': 10, '学生进步转化': 8, '学科培优成果': 6,
                    '文明班级': 3, '环境区卫生': 3, '文明宿舍': 8,
                    '教室卫生': 3, '宿舍卫生': 2,
                    '班级黑板报': 4, '两操': 6, '纪律': 6, '学生出勤': 8,
                    '校服': 2, '校卡': 2
                };
                _v30Items.forEach(function (it) {
                    if (!it) return;
                    if (it.category === '教学常规' && it.name === '课堂教学组织') return;
                    if (_v30Score[it.name] === undefined) return;
                    if (it.maxScore !== _v30Score[it.name] || it.weight !== _v30Score[it.name]) {
                        it.maxScore = _v30Score[it.name];
                        it.weight = _v30Score[it.name];
                        _v30Changed = true;
                    }
                });
                // 移除不再使用的“课堂教学组织”
                var _v30Before = _v30Items.length;
                _v30Items = _v30Items.filter(function (it) {
                    return !(it && it.category === '教学常规' && it.name === '课堂教学组织');
                });
                if (_v30Items.length !== _v30Before) _v30Changed = true;
                if (_v30Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v30Items);
            }
        }
        if (current < 30) Store.set(VERSION_KEY, '30');

        // v31: 值周登记项目更名，保留维度 id，历史评分记录按 id 自动沿用
        if (current < 31) {
            var _v31Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            var _v31Changed = false;
            _v31Items.forEach(function (it) {
                if (!it || it.category !== '德育管理') return;
                if (it.name === '教室卫生') { it.name = '文明班级'; _v31Changed = true; }
            });
            if (_v31Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v31Items);
        }
        if (current < 31) Store.set(VERSION_KEY, '31');

        // v32: 值周登记前三项统一排序并清理重复维度（黑板报已于 v43 迁至德育管理，此处不再处理）
        // 重复维度合并后，将被移除维度的历史评分转移到保留 id；已保存的板块总分不重算。
        // 每次启动都幂等执行，避免版本号已为 32 或同版本旧备份仍残留错误分类和重复项。
        {
            var _v32Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            var _v32Before = JSON.stringify(_v32Items);
            if (_v32Items.length) {
                var _v32IdMap = {};
                var _v32Keep = {};
                var _v32Specs = [
                    { name: '文明班级', category: '德育管理', score: 3, id: 'TI2207' },
                    { name: '文明宿舍', category: '德育管理', score: 8, id: 'TI2214' },
                    { name: '宿舍卫生', category: '德育管理', score: 2, id: 'TI2215' },
                    { name: '内务整理', category: '德育管理', score: 2, id: 'TI2216' },
                    { name: '就寝纪律', category: '德育管理', score: 2, id: 'TI2217' },
                    { name: '安全用电', category: '德育管理', score: 2, id: 'TI2218' },
                    { name: '环境区卫生', category: '德育管理', score: 3, id: 'TI2213' },
                    { name: '两操', category: '德育管理', score: 6, id: 'TI2208' },
                    { name: '纪律', category: '德育管理', score: 6, id: 'TI2209' },
                    { name: '学生出勤', category: '德育管理', score: 8, id: 'TI2210' },
                    { name: '校服', category: '德育管理', score: 2, id: 'TI2211' },
                    { name: '校卡', category: '德育管理', score: 2, id: 'TI2212' }
                    // 「班级黑板报」已迁入德育管理（值周登记·文明班级页签），不在本清单内，
                    // 由 v43 迁移维护，避免本块每次启动把它强拉回教学常规。
                ];
                _v32Items.forEach(function (it) {
                    if (!it || it.category !== '德育管理') return;
                    if (it.name === '教室卫生' || it.name === '卫生') it.name = '文明班级';
                    else if (it.name === '出勤') it.name = '学生出勤';
                    else if (it.name === '校服管控') it.name = '校服';
                });
                _v32Specs.forEach(function (spec) {
                    var keep = null;
                    _v32Items.forEach(function (it) {
                        if (!it || it.name !== spec.name) return;
                        if (!keep || (keep.category !== spec.category && it.category === spec.category)) keep = it;
                    });
                    if (!keep) {
                        var newId = spec.id;
                        while (_v32Items.some(function (it) { return it && it.id === newId; })) {
                            newId = 'TI' + Math.random().toString(36).substr(2, 6).toUpperCase();
                        }
                        keep = { id: newId, name: spec.name, category: spec.category, maxScore: spec.score, weight: spec.score };
                        _v32Items.push(keep);
                    }
                    keep.category = spec.category;
                    keep.maxScore = spec.score;
                    keep.weight = spec.score;
                    _v32Keep[spec.name] = keep;
                    _v32Items = _v32Items.filter(function (it) {
                        if (!it || it.name !== spec.name || it === keep) return true;
                        if (it.id && keep.id && it.id !== keep.id) _v32IdMap[it.id] = keep.id;
                        return false;
                    });
                });

                // 值周登记前三项：文明班级、文明宿舍、环境区卫生，其余项目维持原顺序。
                var _v32Front = [_v32Keep['文明班级'], _v32Keep['文明宿舍'], _v32Keep['环境区卫生']];
                _v32Items = _v32Items.filter(function (it) { return _v32Front.indexOf(it) < 0; });
                var _v32MoralAt = -1;
                for (var _v32j = 0; _v32j < _v32Items.length; _v32j++) {
                    if (_v32Items[_v32j] && _v32Items[_v32j].category === '德育管理') { _v32MoralAt = _v32j; break; }
                }
                var _v32InsertAt = _v32MoralAt >= 0 ? _v32MoralAt : _v32Items.length;
                for (var _v32k = _v32Front.length - 1; _v32k >= 0; _v32k--) {
                    _v32Items.splice(_v32InsertAt, 0, _v32Front[_v32k]);
                }
                if (JSON.stringify(_v32Items) !== _v32Before) {
                    Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v32Items);
                }

                var _v32OldIds = Object.keys(_v32IdMap);
                if (_v32OldIds.length) {
                    var _v32Records = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS) || [];
                    var _v32RecChanged = false;
                    _v32Records.forEach(function (r) {
                        if (!r || !r.scores) return;
                        _v32OldIds.forEach(function (oldId) {
                            var newId = _v32IdMap[oldId];
                            if (!newId || oldId === newId || !Object.prototype.hasOwnProperty.call(r.scores, oldId)) return;
                            if (!Object.prototype.hasOwnProperty.call(r.scores, newId) || r.scores[newId] === '' || r.scores[newId] === null) {
                                r.scores[newId] = r.scores[oldId];
                            }
                            delete r.scores[oldId];
                            _v32RecChanged = true;
                        });
                    });
                    if (_v32RecChanged) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS, _v32Records);
                }
            }
        }
        if (current < 32) Store.set(VERSION_KEY, '32');

        // v33: 统一默认学科显示顺序；自定义学科及学科其他设置保持不变
        if (current < 33) {
            var _v33Subjects = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _v33Sort = {
                '语文': 1, '数学': 2, '语言': 3, '拼音': 4, '道法': 5,
                '科学': 6, '体育': 7, '文化': 8, '音乐': 9, '劳动': 10,
                '历史': 11, '地理': 12, '物理': 13, '化学': 14, '舞蹈': 15,
                '佤语': 16, '佤数': 17, '缅文': 18, '英文': 19, '班会': 20
            };
            var _v33Changed = false;
            _v33Subjects.forEach(function (s) {
                if (s && _v33Sort[s.name] && s.sort !== _v33Sort[s.name]) {
                    s.sort = _v33Sort[s.name];
                    _v33Changed = true;
                }
            });
            if (_v33Changed) Store.setJSON(STORAGE_KEYS.SUBJECTS, _v33Subjects);
            Store.set(VERSION_KEY, '33');
        }

        // v34: 职务字典新增「副主管」（行政副职，待遇级别同副主任，不属于副校长）
        if (current < 34) {
            var _v34Positions = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
            if (_v34Positions.length && !_v34Positions.some(function (p) { return p && p.name === '副主管'; })) {
                var _v34Idx = _v34Positions.findIndex(function (p) { return p && p.name === '副校长'; });
                var _v34Insert = { name: '副主管', type: 'teacher' };
                if (_v34Idx >= 0) _v34Positions.splice(_v34Idx + 1, 0, _v34Insert);
                else _v34Positions.push(_v34Insert);
                Store.setJSON(STORAGE_KEYS.POSITIONS, _v34Positions);
            }
            Store.set(VERSION_KEY, '34');
        }

        // v35: 「文明教室」统一更名为「文明班级」；评分记录按项目 ID 关联，无需改写
        if (current < 35) {
            var _v35Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            var _v35Changed = false;
            _v35Items.forEach(function (it) {
                if (it && it.category === '德育管理' && it.name === '文明教室') {
                    it.name = '文明班级';
                    _v35Changed = true;
                }
            });
            if (_v35Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v35Items);
            Store.set(VERSION_KEY, '35');
        }

        // v36: 职务字典新增「缅文总管」（缅文教学总管，行政排序紧随副主管）
        if (current < 36) {
            var _v36Positions = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
            if (_v36Positions.length && !_v36Positions.some(function (p) { return p && p.name === '缅文总管'; })) {
                var _v36Idx = _v36Positions.findIndex(function (p) { return p && p.name === '副主管'; });
                if (_v36Idx < 0) _v36Idx = _v36Positions.findIndex(function (p) { return p && p.name === '副校长'; });
                var _v36Insert = { name: '缅文总管', type: 'teacher' };
                if (_v36Idx >= 0) _v36Positions.splice(_v36Idx + 1, 0, _v36Insert);
                else _v36Positions.push(_v36Insert);
                Store.setJSON(STORAGE_KEYS.POSITIONS, _v36Positions);
            }
            Store.set(VERSION_KEY, '36');
        }

        // v37: 移除职务「副主管」，原使用该职务的教职工改任「缅文总管」
        if (current < 37) {
            var _v37Positions = Store.getJSON(STORAGE_KEYS.POSITIONS) || [];
            var _v37Filtered = _v37Positions.filter(function (p) { return !(p && p.name === '副主管'); });
            if (_v37Filtered.length !== _v37Positions.length) {
                Store.setJSON(STORAGE_KEYS.POSITIONS, _v37Filtered);
            }

            var _v37Teachers = Store.getJSON(STORAGE_KEYS.TEACHERS) || [];
            var _v37Changed = false;
            _v37Teachers.forEach(function (t) {
                if (!t || !t.position) return;
                if (Array.isArray(t.position)) {
                    t.position = t.position.map(function (p) {
                        var n = (p && p.name) || p;
                        if (n !== '副主管') return p;
                        _v37Changed = true;
                        return (p && typeof p === 'object') ? { name: '缅文总管', type: p.type || 'teacher' } : '缅文总管';
                    });
                } else if (t.position === '副主管') {
                    t.position = '缅文总管';
                    _v37Changed = true;
                }
            });
            if (_v37Changed) Store.setJSON(STORAGE_KEYS.TEACHERS, _v37Teachers);
            Store.set(VERSION_KEY, '37');
        }

        // v38: 语文、数学及学前班语言、拼音统一明确为「主科」分类
        if (current < 38) {
            var _v38Subjects = Store.getJSON(STORAGE_KEYS.SUBJECTS) || [];
            var _v38MainNames = { '语文': true, '数学': true, '语言': true, '拼音': true };
            var _v38Changed = false;
            _v38Subjects.forEach(function (s) {
                if (s && _v38MainNames[s.name] && s.type !== '主科') {
                    s.type = '主科';
                    _v38Changed = true;
                }
            });
            if (_v38Changed) Store.setJSON(STORAGE_KEYS.SUBJECTS, _v38Subjects);
            Store.set(VERSION_KEY, '38');
        }

        // v39: 职务字典规范化——按 校级领导→中层处室→教研/年级组→班级岗位→教学岗位→教辅后勤→学生干部 重建，
        // 补全标准岗位、去掉重复项；用户自行新增的职务保留并归入对应分组
        if (current < 39) {
            rebuildPositionDict();
            Store.set(VERSION_KEY, '39');
        }

        // v40: 有主任即配副主任（教务/政教/总务/办公室/教研），并补会计、出纳
        if (current < 40) {
            rebuildPositionDict();
            Store.set(VERSION_KEY, '40');
        }

        // v41: 学生职务补「学生会」（学生会成员统一挂这个职务）
        if (current < 41) {
            rebuildPositionDict();
            Store.set(VERSION_KEY, '41');
        }

        // v42: 「中文/佤文/缅文/英文/音乐/体育/美术老师」不再作为职务，统一由「任教类别」体现
        if (current < 42) {
            rebuildPositionDict();
            Store.set(VERSION_KEY, '42');
        }

        // v43/v44: 「班级黑板报」由教务处·教学常规迁入政教处·值周登记「文明班级」页签（班主任职责）
        //   1) 维度改归德育管理，满分4、权重4（每周按 0~4 打分，计入考核「德育」板块 4 分）——
        //      每次启动幂等执行，防止任一页面的懒初始化/历史迁移把黑板报重新塞回教学常规；
        //   2) 教学常规恢复 25 分口径以外的结构调整：备课教案8 + 作业布置批改7 + 同步指导同步度6 = 21；
        //      师德15 + 常规21 + 成效25 + 德育4 + 考勤35 = 100；
        //   3) 历史教学常规记录中的黑板报分数逐条清除（板块总分已保存，不受影响）。
        {
            var _v43Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v43Items.length) {
                var _v43Changed = false;
                if (current < 44) {
                    var _v43RoutineScore = { '备课教案': 8, '作业布置批改': 7, '同步指导同步度': 6 };
                    _v43Items.forEach(function (it) {
                        if (!it || !it.name) return;
                        if (_v43RoutineScore[it.name] !== undefined && it.category === '教学常规') {
                            if (Number(it.maxScore) !== _v43RoutineScore[it.name] || Number(it.weight) !== _v43RoutineScore[it.name]) {
                                it.maxScore = _v43RoutineScore[it.name];
                                it.weight = _v43RoutineScore[it.name];
                                _v43Changed = true;
                            }
                        }
                    });
                }
                // 黑板报：定位唯一一条，改归德育管理
                var _v43Bb = null;
                _v43Items.forEach(function (it) {
                    if (!it || it.name !== '班级黑板报') return;
                    if (!_v43Bb || (it.category === '德育管理' && _v43Bb.category !== '德育管理')) _v43Bb = it;
                });
                if (!_v43Bb) {
                    _v43Bb = { id: 'TI2202', name: '班级黑板报', category: '德育管理', maxScore: 4, weight: 4 };
                    _v43Items.push(_v43Bb);
                    _v43Changed = true;
                } else if (_v43Bb.category !== '德育管理' || Number(_v43Bb.maxScore) !== 4 || Number(_v43Bb.weight) !== 4) {
                    _v43Bb.category = '德育管理';
                    _v43Bb.maxScore = 4;
                    _v43Bb.weight = 4;
                    _v43Changed = true;
                }
                // 去重：同名只留一条
                _v43Items = _v43Items.filter(function (it) {
                    if (!it || it.name !== '班级黑板报') return true;
                    return it === _v43Bb;
                });
                // 放到德育管理的「校卡」之后，作为文明班级页签的末项
                if (_v43Bb) {
                    _v43Items = _v43Items.filter(function (it) { return it !== _v43Bb; });
                    var _v43At = -1;
                    for (var _v43i = 0; _v43i < _v43Items.length; _v43i++) {
                        if (_v43Items[_v43i] && _v43Items[_v43i].category === '德育管理' && _v43Items[_v43i].name === '校卡') { _v43At = _v43i; }
                    }
                    if (_v43At >= 0) _v43Items.splice(_v43At + 1, 0, _v43Bb);
                    else _v43Items.push(_v43Bb);
                }
                if (_v43Changed) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v43Items);

                // 清除教学常规记录里的黑板报分数
                var _v43Recs = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS) || [];
                var _v43RecChanged = false;
                var _v43BbIds = {};
                Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS).forEach(function (it) {
                    if (it && it.name === '班级黑板报') _v43BbIds[it.id] = true;
                });
                _v43BbIds['TI2202'] = true;
                _v43Recs.forEach(function (r) {
                    if (!r || !r.scores || r.sectionKey !== 'routine') return;
                    Object.keys(_v43BbIds).forEach(function (id) {
                        if (Object.prototype.hasOwnProperty.call(r.scores, id)) {
                            delete r.scores[id];
                            _v43RecChanged = true;
                        }
                    });
                });
                if (_v43RecChanged) Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_RECORDS, _v43Recs);
            }
            Store.set(VERSION_KEY, '44');
        }

        // v45: 分值再配平 —— 黑板报 8 分、两操 12 分真正计入「德育」，总分仍为 100：
        //   师德15 + 教学常规25（10/8/7） + 教学成效25 + 德育20（两操12 + 黑板报8） + 考勤15 = 100
        //   德育只在班主任身上计（两操、黑板报均为班级职责），纪律/学生出勤等其余值周项仍只映射考勤。
        //   每次启动幂等执行；同时按「名称+类别」去重，防止重复维度导致考核表出现两列同名列。
        {
            var _v45Items = Store.getJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS) || [];
            if (_v45Items.length) {
                var _v45Changed = false;
                var _v45Spec = {
                    '备课教案': ['教学常规', 10, 10], '作业布置批改': ['教学常规', 8, 8], '同步指导同步度': ['教学常规', 7, 7],
                    '两操': ['德育管理', 20, 12], '纪律': ['德育管理', 20, 0], '学生出勤': ['德育管理', 20, 0],
                    '班级黑板报': ['德育管理', 8, 8],
                    '学情达成情况': ['教学成效', 10, 10], '学生进步转化': ['教学成效', 8, 8], '学科培优成果': ['教学成效', 7, 7]
                };
                var _v45Seen = {}, _v45Out = [];
                _v45Items.forEach(function (it) {
                    if (!it || !it.name) { _v45Out.push(it); return; }
                    var key = String(it.category || '') + '|' + it.name;
                    if (_v45Seen[key]) { _v45Changed = true; return; }
                    _v45Seen[key] = true;
                    var sp = _v45Spec[it.name];
                    if (sp && it.category === sp[0]) {
                        if (Number(it.maxScore) !== sp[1] || Number(it.weight) !== sp[2]) {
                            it.maxScore = sp[1]; it.weight = sp[2]; _v45Changed = true;
                        }
                    }
                    _v45Out.push(it);
                });
                _v45Items = _v45Out;
                var _v45Bb = null;
                _v45Items.forEach(function (it) { if (it && it.name === '班级黑板报') _v45Bb = it; });
                if (_v45Bb) {
                    _v45Items = _v45Items.filter(function (it) { return it !== _v45Bb; });
                    var _v45At = -1;
                    for (var _v45i = 0; _v45i < _v45Items.length; _v45i++) {
                        if (_v45Items[_v45i] && _v45Items[_v45i].category === '德育管理' && _v45Items[_v45i].name === '校卡') { _v45At = _v45i; }
                    }
                    if (_v45At >= 0) _v45Items.splice(_v45At + 1, 0, _v45Bb);
                    else _v45Items.push(_v45Bb);
                }
                Store.setJSON(STORAGE_KEYS.TEACHER_EVAL_ITEMS, _v45Items);
                void _v45Changed;
            }
            // 只在版本低于 45 时推进版本号：这一段本身每次启动都会幂等重跑（配平分值），
            // 但无条件写 '45' 会把已经升到 46+ 的版本号打回去，导致更高版本迁移每次都重跑。
            if (current < 45) Store.set(VERSION_KEY, '45');
        }

        // v46: 学期写法归一 + 清理「文件名当学期」的脏数据
        // 现象：学期下拉里出现「2026-2027 第一学期全校课程表.xlsx」这种条目，且同一学期
        // 同时以「2026-2027学年第一学期」「2026-2027第一学期」两种写法各占一行。
        // 根因：导入链路某处把文件名（或带"学年"的写法）直接当 term 写进了 GRADES 等表，
        // ensureDefaultGrades 又照着它建了 11 条默认年级；listTerms 按原字符串去重，
        // 于是这些写法各成一个"学期"。
        // 处理：全部改写为存储规范「2026-2027第一学期」，并把因此产生的重复年级/班级合并。
        if (current < 46) {
            var _v46Tidy = function (s) {
                var c = Utils.canonicalTerm(s);
                return c || s;
            };
            var _v46NormName = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ''); };
            var _v46Changed = 0;

            // 1) 所有按学期隔离的表：term 统一写法
            TERM_ISOLATION_KEYS.forEach(function (k) {
                var arr = Store.getJSON(k);
                if (!Array.isArray(arr) || !arr.length) return;
                var touched = false;
                arr.forEach(function (r) {
                    if (!r || typeof r.term !== 'string' || !r.term) return;
                    var t = _v46Tidy(r.term);
                    if (t !== r.term) { r.term = t; touched = true; _v46Changed++; }
                });
                if (touched) Store.setJSON(k, arr);
            });

            if (_v46Changed > 0) {
                // 2) 合并因写法归一产生的重复年级/班级，并把引用改到保留的那条上
                var _v46Grades = Store.getJSON(STORAGE_KEYS.GRADES) || [];
                var _v46Classes = Store.getJSON(STORAGE_KEYS.CLASSES) || [];
                var _v46Students = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
                var _v46Courses = Store.getJSON(STORAGE_KEYS.COURSES) || [];
                var _v46TT = Store.getJSON(STORAGE_KEYS.SCHEDULE_TIMETABLE) || [];

                var _v46GradeRef = {}, _v46ClassRef = {};
                _v46Classes.forEach(function (c) { if (c && c.gradeId) _v46GradeRef[c.gradeId] = 1; });
                _v46Students.forEach(function (s) {
                    if (s && s.gradeId) _v46GradeRef[s.gradeId] = 1;
                    if (s && s.classId) _v46ClassRef[s.classId] = 1;
                });
                _v46Courses.forEach(function (c) { if (c && c.classId) _v46ClassRef[c.classId] = 1; });
                _v46TT.forEach(function (c) { if (c && c.classId) _v46ClassRef[c.classId] = 1; });

                var _v46Dedupe = function (list, keyOf, isRef) {
                    var keep = {}, out = [], remap = {};
                    list.forEach(function (r) {
                        if (!r || !r.id) { out.push(r); return; }
                        var key = keyOf(r);
                        var prev = keep[key];
                        if (!prev) { keep[key] = r; out.push(r); return; }
                        // 有引用的一方保留；都无引用时保留先出现的（createTime 更早）
                        var prevRef = isRef(prev), curRef = isRef(r);
                        if (!prevRef && curRef) {
                            remap[prev.id] = r.id;
                            out[out.indexOf(prev)] = r;
                            keep[key] = r;
                        } else {
                            remap[r.id] = prev.id;
                        }
                    });
                    return { list: out, remap: remap };
                };

                var _g = _v46Dedupe(_v46Grades,
                    function (g) { return _v46Tidy(g.term) + '|' + _v46NormName(g.name); },
                    function (g) { return !!_v46GradeRef[g.id]; });
                var _c = _v46Dedupe(_v46Classes,
                    function (c) { return _v46Tidy(c.term) + '|' + (c.gradeId || '') + '|' + _v46NormName(c.name); },
                    function (c) { return !!_v46ClassRef[c.id]; });

                var _gRemap = _g.remap, _cRemap = _c.remap;
                var _nG = Object.keys(_gRemap).length, _nC = Object.keys(_cRemap).length;
                if (_nG || _nC) {
                    var _fixRef = function (arr, field, map) {
                        var n = 0;
                        (arr || []).forEach(function (r) {
                            if (r && r[field] && map[r[field]]) { r[field] = map[r[field]]; n++; }
                        });
                        return n;
                    };
                    _fixRef(_v46Classes, 'gradeId', _gRemap);
                    _fixRef(_v46Students, 'gradeId', _gRemap);
                    _fixRef(_v46Courses, 'gradeId', _gRemap);
                    _fixRef(_v46Students, 'classId', _cRemap);
                    _fixRef(_v46Courses, 'classId', _cRemap);
                    _fixRef(_v46TT, 'classId', _cRemap);

                    Store.setJSON(STORAGE_KEYS.GRADES, _g.list);
                    Store.setJSON(STORAGE_KEYS.CLASSES, _c.list);
                    Store.setJSON(STORAGE_KEYS.STUDENTS, _v46Students);
                    Store.setJSON(STORAGE_KEYS.COURSES, _v46Courses);
                    Store.setJSON(STORAGE_KEYS.SCHEDULE_TIMETABLE, _v46TT);
                }
            }

            // 3) 自定义学期字典 + 当前学期：同样归一，脏值丢弃
            var _v46Terms = Store.getJSON(STORAGE_KEYS.TERMS);
            if (Array.isArray(_v46Terms)) {
                var _v46Seen = {}, _v46Out = [];
                _v46Terms.forEach(function (t) {
                    if (typeof t !== 'string' || !t) return;
                    var c = Utils.tidyTerm(t);
                    if (!c || _v46Seen[Utils.normTerm(c)]) return;
                    _v46Seen[Utils.normTerm(c)] = 1;
                    _v46Out.push(c);
                });
                Store.setJSON(STORAGE_KEYS.TERMS, _v46Out);
            }
            var _v46Cur = Store.get(STORAGE_KEYS.CURRENT_TERM);
            if (_v46Cur) {
                var _v46CurT = Utils.tidyTerm(_v46Cur);
                if (_v46CurT && _v46CurT !== _v46Cur) Store.set(STORAGE_KEYS.CURRENT_TERM, _v46CurT);
            }
            Store.set(VERSION_KEY, '46');
        }

        // v47: 学期写法统一为「2026-2027学年第一学期」（必须带「学年」）。
        // 原来子系统存短名、主系统存带学年的全称，导入导出每次都要互相换算，页面上也是两套写法。
        // 现在两边统一：canonicalTerm 输出全称；已有数据一次性改写——term 字段、以学期为键的字典、
        // 名称里嵌了学期的字符串（考核轮次、值周周次）、学期列表、当前学期。
        // 比较仍走 normTerm（忽略「学年」），所以写法变了也不会出现「查不到数据」。
        if (current < 47) {
            var _v47Full = function (s) {
                return String(s == null ? '' : s).replace(
                    /(20\d{2})\s*[-—–~至]\s*(20\d{2})\s*(?:学年|学年度)?\s*第\s*([一二12])\s*学期/g,
                    function (all, y1, y2, n) {
                        if (parseInt(y2, 10) !== parseInt(y1, 10) + 1) return all;
                        return y1 + '-' + y2 + '学年第' + (n === '二' || n === '2' ? '二' : '一') + '学期';
                    });
            };
            var _v47Hit = 0;
            var _v47Fix = function (v, depth) {
                if (v === null || v === undefined || depth > 3) return v;
                if (typeof v === 'string') {
                    var nv = _v47Full(v);
                    if (nv !== v) { _v47Hit++; return nv; }
                    return v;
                }
                if (Array.isArray(v)) {
                    for (var i = 0; i < v.length; i++) {
                        var a = _v47Fix(v[i], depth + 1);
                        if (a !== v[i]) v[i] = a;
                    }
                    return v;
                }
                if (typeof v === 'object') {
                    var ren = null;
                    Object.keys(v).forEach(function (k) {
                        var nk = _v47Full(k);
                        if (nk !== k) { if (!ren) ren = {}; ren[k] = nk; }
                        var a = _v47Fix(v[k], depth + 1);
                        if (a !== v[k]) v[k] = a;
                    });
                    if (ren) {
                        Object.keys(ren).forEach(function (ok) {
                            var nk = ren[ok];
                            if (nk === ok) return;
                            v[nk] = v[ok];
                            try { delete v[ok]; } catch (e) { }
                        });
                    }
                    return v;
                }
                return v;
            };
            var _v47Done = {};
            Object.keys(STORAGE_KEYS).forEach(function (n) {
                var k = STORAGE_KEYS[n];
                if (typeof k !== 'string' || !k || _v47Done[k]) return;
                _v47Done[k] = 1;
                if (k === STORAGE_KEYS.CURRENT_TERM) return;   // 纯字符串，下面单独处理
                if (/^(sj_login|sj_auth|sj_accounts|sj_admin|sj_remember|sj_auto_backup|sj_schema)/i.test(k)) return;
                var v = Store.getJSON(k);
                if (v === null || v === undefined) return;
                var before = _v47Hit;
                var out = _v47Fix(v, 0);
                if (_v47Hit > before) Store.setJSON(k, out);
            });
            var _v47Cur = Store.get(STORAGE_KEYS.CURRENT_TERM);
            if (_v47Cur) {
                var _v47CurF = _v47Full(_v47Cur);
                if (_v47CurF && _v47CurF !== _v47Cur) Store.set(STORAGE_KEYS.CURRENT_TERM, _v47CurF);
            }
            Store.set(VERSION_KEY, '47');
        }

        // v48: 班级按 id 去重（数据包重复追加导致同一条班级记录写两遍）
        // 重复项 id 与内容完全相同，直接丢弃多余副本；学生/课程/周课时按班级 id 引用，
        // 因 id 与被保留 record 一致，无需迁移引用。
        if (current < 48) {
            try {
                var _v48Cls = Store.getJSON(STORAGE_KEYS.CLASSES);
                if (Array.isArray(_v48Cls) && _v48Cls.length) {
                    var _v48Seen = Object.create(null), _v48Kept = [], _v48Dup = 0;
                    _v48Cls.forEach(function (_c) {
                        var _k = _c && _c.id != null ? ('id:' + _c.id)
                               : ('raw:' + JSON.stringify(_c));
                        if (_v48Seen[_k]) { _v48Dup++; return; }
                        _v48Seen[_k] = 1;
                        _v48Kept.push(_c);
                    });
                    if (_v48Dup) {
                        Store.setJSON(STORAGE_KEYS.CLASSES, _v48Kept);
                        try { console.info('[v48] 班级去重，移除重复记录', _v48Dup, '条'); } catch (e) {}
                    }
                }
            } catch (e) { try { console.warn('[v48] 班级去重失败', e); } catch (e2) {} }
            Store.set(VERSION_KEY, '48');
        }

        // v49: 按「人」的固有身份去重，收敛导入脏数据包造成的重复名册与明细
        // 幂等：只在版本低于 49 时跑一次；干净数据不留痕迹。
        if (current < 49) {
            try {
                var _v49 = Identity.sanitizeLocal();
                if (_v49.teachers || _v49.students || _v49.courses || _v49.byId) {
                    try { console.info('[v49] 智能去重：合并教职工 ' + _v49.teachers +
                        ' 条、学生 ' + _v49.students + ' 条，清理重复课程 ' + _v49.courses +
                        ' 条、重复档案 ' + _v49.byId + ' 条，修正引用 ' + _v49.refs + ' 处'); } catch (e) {}
                }
            } catch (e49) { try { console.warn('[v49] 去重失败', e49); } catch (e) {} }
            Store.set(VERSION_KEY, '49');
        }
    }

    /* ========== 4. 鉴权与路由守卫 ========== */
    var Auth = {
        /**
         * 登录校验
         * @param {string} username
         * @param {string} password
         * @returns {boolean}
         */
        login: function (username, password) {
            var admin = Store.getJSON(STORAGE_KEYS.ADMIN);
            if (admin && admin.username === username && admin.password === password) {
                Store.set(STORAGE_KEYS.LOGIN_FLAG, '1');
                Store.setJSON(STORAGE_KEYS.LOGIN_USER, { username: username });
                return true;
            }
            return false;
        },
        /**
         * 退出登录
         */
        logout: function () {
            Store.remove(STORAGE_KEYS.LOGIN_FLAG);
            Store.remove(STORAGE_KEYS.LOGIN_USER);
            // 回收管理员二次授权态（sessionStorage）：登出后同标签页不得残留管理员权限
            try { sessionStorage.removeItem(ADMIN_AUTH_KEY); } catch (e) {}
        },
        /**
         * 是否已登录
         * @returns {boolean}
         */
        isLogin: function () {
            return Store.get(STORAGE_KEYS.LOGIN_FLAG) === '1';
        },
        /**
         * 获取当前登录用户
         */
        currentUser: function () {
            return Store.getJSON(STORAGE_KEYS.LOGIN_USER);
        },
        /**
         * 修改密码
         */
        changePassword: function (oldPwd, newPwd) {
            var admin = Store.getJSON(STORAGE_KEYS.ADMIN);
            if (!admin || admin.password !== oldPwd) {
                return { ok: false, msg: '原密码不正确' };
            }
            admin.password = newPwd;
            Store.setJSON(STORAGE_KEYS.ADMIN, admin);
            return { ok: true, msg: '密码修改成功' };
        },
        /**
         * 路由守卫：未登录跳转登录页
         * 在每个受保护页面顶部调用 Auth.guard()
         */
        guard: function () {
            if (!this.isLogin()) {
                // 跳转到根目录登录页
                location.replace('../index.html');
                return false;
            }
            return true;
        }
    };

    /* ========== 5. 文件保存适配（H5浏览器 / Electron桌面） ========== */
    var FileSaver = {
        /**
         * 触发文件下载/另存为（异步，返回 Promise<boolean>）
         * @param {Blob} blob     文件二进制对象
         * @param {string} fileName 文件名（含扩展名，支持中文）
         * @returns {Promise<boolean>}
         */
        save: function (blob, fileName, opts) {
            opts = opts || {};
            // 政教处独立版：导出文件自动归入数据中心对应学期/项目文件夹
            // 模块键由 layout 按菜单设置；直接打开页面时用文件名兜底，保证仍能归档
            if (ENV.isElectron && global.NativeBridge && typeof global.NativeBridge.saveExport === 'function') {
                var moduleKey = opts.moduleKey || global.__SJ_MODULE_KEY__ ||
                    (String(location.pathname || '').split('/').pop() || '').replace(/\.html?$/i, '') || '超市台账';
                return new Promise(function (resolve) {
                    try {
                        var reader = new FileReader();
                        reader.onload = function () {
                            Promise.resolve(global.NativeBridge.saveExport(fileName, reader.result, moduleKey))
                                .then(function (savedPath) {
                                    if (savedPath && !opts.silent && global.SJ && SJ.Utils && SJ.Utils.exportDone) {
                                        SJ.Utils.exportDone(fileName, savedPath);
                                    }
                                    resolve(!!savedPath);
                                })
                                .catch(function () { resolve(false); });
                        };
                        reader.onerror = function () { resolve(false); };
                        reader.readAsArrayBuffer(blob);
                    } catch (e) { resolve(false); }
                });
            }
            var self = this;
            // Electron 桌面环境（contextIsolation 安全桥）：调用系统另存为对话框
            if (ENV.isElectron && global.NativeBridge && typeof global.NativeBridge.saveFile === 'function') {
                return new Promise(function (resolve) {
                    try {
                        var reader0 = new FileReader();
                        reader0.onload = function () {
                            Promise.resolve(global.NativeBridge.saveFile(fileName, reader0.result))
                                .then(function (ok2) { resolve(!!ok2); })
                                .catch(function () { resolve(browserDownload(blob, fileName)); });
                        };
                        reader0.onerror = function () { resolve(browserDownload(blob, fileName)); };
                        reader0.readAsArrayBuffer(blob);
                    } catch (e) {
                        console.warn('[FileSaver] 安全桥保存异常，回退浏览器下载:', e);
                        resolve(browserDownload(blob, fileName));
                    }
                });
            }
            // 兼容旧版 nodeIntegration 环境：调用系统另存为对话框，自选存储路径
            if (ENV.isElectron && typeof global.require === 'function') {
                return new Promise(function (resolve) {
                    try {
                        var remote = global.require('@electron/remote');
                        var fs = global.require('fs');
                        var win = remote.getCurrentWindow();
                        var result = remote.dialog.showSaveDialogSync(win, {
                            title: '保存文件',
                            defaultPath: fileName,
                            filters: [{ name: '文件', extensions: [fileName.split('.').pop()] }]
                        });
                        if (!result) { resolve(false); return; }
                        // Blob -> ArrayBuffer（异步 FileReader）
                        var reader = new FileReader();
                        reader.onload = function () {
                            try {
                                fs.writeFileSync(result, Buffer.from(reader.result));
                                resolve(true);
                            } catch (e) {
                                console.warn('[FileSaver] Electron写文件失败，回退浏览器下载:', e);
                                resolve(browserDownload(blob, fileName));
                            }
                        };
                        reader.readAsArrayBuffer(blob);
                    } catch (e) {
                        console.warn('[FileSaver] Electron另存为异常，回退浏览器下载:', e);
                        resolve(browserDownload(blob, fileName));
                    }
                });
            }
            // H5 浏览器
            return Promise.resolve(browserDownload(blob, fileName));
        }
    };

    /**
     * 浏览器原生下载（兼容中文文件名，多策略容错）
     */
    function browserDownload(blob, fileName) {
        if (!blob || blob.size === 0) {
            console.error('[browserDownload] blob 为空，无法下载');
            SJ.Utils.alert('导出失败：文件内容为空，请重试', 'error');
            return false;
        }

        // 策略1：IE/Edge 的 msSaveBlob
        if (window.navigator && window.navigator.msSaveOrOpenBlob) {
            try {
                window.navigator.msSaveOrOpenBlob(blob, fileName);
                return true;
            } catch (e) {
                console.warn('[browserDownload] msSaveBlob 失败，回退到 a.click()', e);
            }
        }

        // 策略2：创建 <a> 标签触发下载（用 MouseEvent 更可靠）
        try {
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            a.rel = 'noopener';
            a.style.display = 'none';
            document.body.appendChild(a);
            // 用 dispatchEvent 替代 click()，兼容性更好
            var evt = new MouseEvent('click', {
                bubbles: true,
                cancelable: true,
                view: window
            });
            a.dispatchEvent(evt);

            // 延长清理时间，确保下载已启动
            setTimeout(function () {
                if (a.parentNode) document.body.removeChild(a);
                URL.revokeObjectURL(url);
            }, 5000);
            return true;
        } catch (e) {
            console.error('[browserDownload] a.click() 下载失败:', e);
        }

        // 策略3：直接打开 blob URL（兜底）
        try {
            var url2 = URL.createObjectURL(blob);
            window.open(url2, '_blank');
            setTimeout(function () { URL.revokeObjectURL(url2); }, 10000);
            return true;
        } catch (e2) {
            console.error('[browserDownload] 所有下载策略均失败:', e2);
            SJ.Utils.alert('文件下载失败，请尝试使用 Chrome/Edge 浏览器打开本系统', 'error');
            return false;
        }
    }

    /* ========== 6. 通用辅助函数 ========== */
    // ID 生成：页面级递增计数器 + 本会话随机基数 + 时间戳。
    // 旧实现仅用 时间戳+0~999随机数，批量导入（如名册逐条落库）在同一毫秒内
    // 连续调用必然撞号，导致两位教师/学生共用一个 ID —— 课程编排、课程管理中
    // 按 id 建映射时后者覆盖前者，出现"老师名字挂在别人课程下"的错乱。
    var __genIdSeq = 0;
    var __genIdBase = Math.floor(Math.random() * 100000);

    /* ---------- 姓名相似度工具（导入时找不到精确匹配时给出可能性候选） ---------- */
    // 同音字组：不计声调、前后鼻音、平翘舌，同一组内字互换时代价 0.3（最接近"同一个人"）
    var _HOMOPHONE_GROUPS = [
        '天田填添甜', '明名鸣铭茗', '华花化桦划', '伟维围违威微巍薇',
        '峰锋蜂烽风丰封枫疯', '莉丽利俐立力历励厉', '燕艳雁彦验焰',
        '婷亭庭停廷挺艇', '浩皓昊耗好号', '宇雨语羽玉育域裕浴',
        '晨辰沉陈臣尘', '阳扬洋杨羊氧', '林临邻淋麟鳞',
        '涛滔绦掏', '波玻菠拨播', '静净镜境径竟竞敬', '云云芸耘允陨',
        '杰洁捷节结截', '军均君菌钧', '强墙蔷抢', '磊雷蕾镭累',
        '鹏朋棚蓬膨', '飞非菲妃肥', '龙隆聋笼拢', '刚钢岗纲港',
        '文纹闻蚊雯', '平评萍苹凭', '新薪心欣锌', '博搏薄伯驳',
        '瑞锐睿蕊', '琪棋其奇齐骑', '瑶摇遥谣窑', '莹萤营颖英樱婴',
        '佳嘉家加珈', '怡宜遗移依仪', '轩宣喧暄萱', '涵寒韩含函',
        '露路陆录禄', '雅亚哑押娅', '哲泽折辙浙', '凯恺铠垲楷',
        '进近尽劲晋', '远院愿怨元园圆袁源', '高膏糕羔睾',
        '白百柏佰伯', '报抱暴爆鲍', '必毕闭壁璧', '变便遍辨辩辫',
        '标彪镖膘表', '宾滨槟缤彬', '冰兵丙柄秉', '才材财裁',
        '采彩踩菜', '仓苍沧舱', '长常偿场尝肠', '成城程承诚盛呈',
        '冲充虫宠', '出初除厨橱', '传船喘串', '垂锤捶陲', '春椿纯唇醇',
        '从丛匆葱聪', '达答搭瘩', '带待代袋贷戴', '胆旦但弹淡',
        '当挡党荡档', '刀导岛捣倒', '倒道到稻悼', '灯登等蹬凳',
        '敌笛狄涤迪', '底抵弟帝第', '递第缔蒂谛', '点碘电店垫',
        '垫惦奠殿', '丁叮盯钉', '顶鼎定锭', '丢东冬董懂',
        '动栋冻洞', '都兜抖斗', '豆逗痘窦', '督毒独读',
        '赌堵睹杜肚', '肚度渡镀', '端短段锻', '堆队对兑',
        '吨蹲敦墩', '钝顿盾遁', '多夺朵躲', '堕舵惰剁',
        '国果裹', '过锅郭', '孩海亥害', '汉汗旱悍', '好号浩耗',
        '喝禾和何河合', '黑嘿嗨', '红洪宏鸿虹', '后厚候猴',
        '湖胡糊葫', '虎户护沪', '花华化画', '画话划桦',
        '坏环还', '欢还环换', '黄皇荒慌煌', '回会汇绘慧',
        '活火伙获', '机基鸡激', '及级极急集', '急集吉籍',
        '几己挤济', '计记纪技际继季', '家加佳嘉', '假架价嫁',
        '尖坚间艰奸', '见建件健剑', '江将姜僵', '交脚教娇',
        '接节街阶', '姐解结洁', '今金斤巾', '紧仅尽锦',
        '进近劲晋', '经惊京睛晶', '井景警景', '净静境敬',
        '九久酒玖', '旧就舅', '局举句', '巨具剧聚',
        '决觉绝掘', '开凯楷', '看康糠慷', '考烤靠',
        '科棵颗', '可克客课刻', '肯坑空', '口扣寇',
        '枯哭苦', '库裤酷', '快块筷', '宽款匡',
        '狂框况矿', '亏葵魁', '困扩阔括', '拉啦腊蜡',
        '来莱赖', '蓝篮兰拦', '烂滥浪', '老劳牢捞',
        '乐勒雷磊', '冷愣棱', '里理礼李', '力立丽利',
        '历厉励立', '连联怜莲廉', '脸炼链', '凉良梁粱',
        '两亮辆', '量晾谅', '疗聊辽', '了料列烈',
        '烈裂猎', '临林邻淋', '零灵铃龄', '领岭令',
        '留流刘柳', '六陆录', '龙隆聋笼', '楼搂篓',
        '芦卢庐炉', '鲁路陆录', '驴旅吕', '绿律虑',
        '乱卵掠', '轮论伦', '罗萝螺螺', '落洛络骆',
        '清青轻倾卿', '请情晴', '全泉拳', '群裙',
        '然燃', '让壤', '热惹', '人仁', '忍认刃',
        '仍扔', '日', '容熔溶', '柔揉', '肉', '如茹',
        '软阮', '瑞锐睿', '润闰', '若弱', '撒洒',
        '赛塞', '三叁伞', '桑嗓', '扫嫂', '色瑟',
        '森僧', '杀沙纱', '傻啥', '晒', '山删衫',
        '闪陕', '善膳', '伤商', '上尚', '烧稍',
        '少绍', '奢赊', '蛇舌', '舍设社', '申伸身深',
        '神审', '甚慎肾', '生声升', '绳省', '圣胜盛',
        '尸失师诗施', '十时石识实拾', '食史使始', '士氏世市示视事试',
        '收手首守', '受瘦兽', '书叔殊梳', '熟署蜀鼠', '术树束数',
        '刷耍', '摔甩', '双霜', '谁水', '睡税', '顺舜',
        '说硕', '丝私司思', '死', '四寺似饲', '松耸',
        '宋送颂诵', '搜艘', '苏酥俗', '素速宿诉肃', '酸蒜',
        '算', '虽随绥', '岁碎穗遂隧', '孙损笋', '缩所锁',
        '他她它塌', '台抬胎苔', '太态泰', '贪摊滩瘫', '谈弹坛痰',
        '坦毯', '叹探炭碳', '汤塘唐堂', '逃桃陶淘', '套',
        '特', '疼腾', '提题蹄啼', '体替', '天田填添',
        '条跳', '贴铁帖', '厅听', '亭庭停', '挺艇',
        '通同铜桐童', '统桶捅', '痛', '偷投头', '透',
        '突秃图涂途', '土吐', '兔', '团', '推',
        '退', '吞', '托拖脱', '妥', '挖蛙洼',
        '娃瓦袜', '歪', '外', '弯湾完玩', '丸',
        '万', '亡忙芒', '王网往', '望忘妄旺', '危威微为',
        '为围违唯维', '伟尾委', '卫未位味畏喂', '温文纹闻',
        '稳', '问', '翁', '窝蜗我', '沃卧握', '乌污屋',
        '无吴吾', '五伍午武舞', '务物误悟雾', '夕西希息吸',
        '希悉惜', '习席袭', '洗喜', '系细隙戏', '虾瞎',
        '峡狭', '下夏吓', '仙先鲜掀', '闲贤弦', '显险',
        '现县限线宪陷', '香乡相厢', '详祥翔', '想响享',
        '向项象像', '削宵销消', '小晓', '笑效校', '些歇',
        '斜鞋协', '写泄卸谢屑', '心新薪欣辛', '信', '兴星腥猩',
        '行形邢型', '醒', '幸性姓', '兄凶胸雄', '休修羞',
        '秀绣袖', '虚需须', '徐', '许', '蓄续叙旭序',
        '宣悬旋', '选', '穴学', '雪血', '寻循', '训讯迅汛',
        '压押鸦鸭', '呀牙芽', '哑雅亚', '咽烟淹', '严言岩炎沿',
        '颜', '掩眼演', '厌验艳燕', '央秧殃', '羊阳扬洋杨',
        '仰养氧痒', '样', '腰妖邀', '摇遥瑶谣', '咬',
        '药要耀', '也野冶', '业叶夜液', '一医衣依', '宜仪怡姨',
        '以已椅蚁', '亿忆义艺议易异译', '因音阴姻茵', '银',
        '引饮隐', '印', '应英婴樱鹰', '迎盈营萤莹', '影',
        '映硬', '哟', '拥庸佣', '永勇涌蛹', '用', '优悠忧',
        '尤由油游邮', '友有', '又右幼诱', '鱼于余愉俞', '渔',
        '与予宇', '羽雨语', '玉育域', '欲遇愈御', '元园员原圆袁源援缘',
        '远', '院愿怨', '约', '月越跃悦阅', '云芸耘匀',
        '陨孕运', '韵', '杂砸', '灾栽', '宰载', '再在',
        '咱', '脏', '葬', '遭糟', '早枣澡', '灶造噪燥',
        '则择责', '怎', '增曾', '扎炸渣札', '眨', '窄',
        '寨', '占站战栈', '张章彰樟', '长掌涨', '丈仗帐胀',
        '招朝', '着', '找', '照', '折哲泽', '者',
        '这浙', '贞针侦珍真甄', '诊枕', '振震阵镇', '争睁征挣蒸',
        '整', '正证政郑', '芝枝知织肢脂', '汁', '执直侄职植殖',
        '止只旨址指纸', '至志治制质致智滞', '中忠终钟', '种肿重',
        '仲', '周州洲粥', '肘', '咒宙昼骤', '朱珠株蛛', '竹烛逐',
        '主煮嘱', '住注驻柱助铸祝', '抓', '爪', '专砖',
        '转赚', '装庄桩', '壮状撞', '追', '准', '捉桌',
        '资姿滋', '子紫籽', '字自', '宗综棕踪', '总', '纵',
        '走奏揍', '租足族阻', '组', '钻', '嘴', '最罪醉',
        '尊遵', '昨左佐', '做作坐座'
    ];
    // 形近字组：字形相近但读音不同，互换时代价 0.5
    var _SHAPESIMILAR_GROUPS = [
        '日曰', '土士', '未末', '已己', '戊戌', '拔拨',
        '历厉', '壮状', '休体', '准淮', '晴睛', '清青',
        '问间', '因困', '木本', '大太', '千干', '王玉',
        '天夫', '元无', '甲乙', '内肉', '冈网', '包匀'
    ];

    var _HOMOPHONE_MAP = {};
    _HOMOPHONE_GROUPS.forEach(function (g) {
        for (var i = 0; i < g.length; i++) {
            for (var j = 0; j < g.length; j++) {
                if (i !== j) _HOMOPHONE_MAP[g[i] + g[j]] = true;
            }
        }
    });
    var _SHAPESIMILAR_MAP = {};
    _SHAPESIMILAR_GROUPS.forEach(function (g) {
        for (var i = 0; i < g.length; i++) {
            for (var j = 0; j < g.length; j++) {
                if (i !== j) _SHAPESIMILAR_MAP[g[i] + g[j]] = true;
            }
        }
    });

    // 编辑距离（Levenshtein），替换代价：相同字=0，同音字=0.3，形近字=0.5，其他=1
    function _levenshtein(a, b) {
        if (a === b) return 0;
        if (!a.length) return b.length;
        if (!b.length) return a.length;
        var prev = new Array(b.length + 1);
        var curr = new Array(b.length + 1);
        for (var j = 0; j <= b.length; j++) prev[j] = j;
        for (var i = 1; i <= a.length; i++) {
            curr[0] = i;
            for (var k = 1; k <= b.length; k++) {
                var ca = a[i - 1], cb = b[k - 1];
                var cost;
                if (ca === cb) cost = 0;
                else if (_HOMOPHONE_MAP[ca + cb]) cost = 0.3;      // 同音字
                else if (_SHAPESIMILAR_MAP[ca + cb]) cost = 0.5;  // 形近字
                else cost = 1;
                curr[k] = Math.min(prev[k] + 1, curr[k - 1] + 1, prev[k - 1] + cost);
            }
            var tmp = prev; prev = curr; curr = tmp;
        }
        return prev[b.length];
    }

    var Utils = {
        /**
         * 证件照兜底路径：档案里没有照片时，自动去工程根目录的
         * 「学生证件照/教职工证件照 → {学年}{学期}…证件照 → 姓名.JPG」找图。
         * 浏览器不允许列目录，所以按 姓名 × 常见扩展名 生成候选路径逐张试。
         */
        photoFallbackUrls: function (kind, term, name) {
            name = String(name || '').trim();
            if (!name) return [];
            var root = '../证件照/' + (kind === 'student' ? '学生' : '教职工');
            var terms = [];
            function addTerm(t) { if (t && terms.indexOf(t) < 0) terms.push(t); }
            addTerm(term);
            addTerm(Utils.getCurrentTerm ? Utils.getCurrentTerm() : '');
            try {
                (SJ.Dao.list(SJ.KEYS.TERMS) || []).forEach(function (t) { addTerm(typeof t === 'string' ? t : (t && t.name)); });
            } catch (e) { }
            var names = ['.JPG', '.jpg', '.JPEG', '.jpeg', '.PNG', '.png'];
            var urls = [];
            // 当前实际使用：证件照/学生|教职工/姓名.JPG（无学期子目录），优先命中
            names.forEach(function (e) { urls.push(root + '/' + name + e); });
            terms.forEach(function (t) {
                var m = String(t).match(/^(\d{4}-\d{4})(.*)$/);
                if (!m) return;
                var folder = m[1] + '学年' + m[2] + (kind === 'student' ? '学生证件照' : '教师证件照');
                names.forEach(function (e) { urls.push(root + '/' + folder + '/' + name + e); });
            });
            // 兜底：直接放在 证件照/学生|教职工 下、或再套一层学年学期目录的情况
            names.forEach(function (e) { urls.push(root + '/' + name + e); });
            return urls;
        },
        /** <img> onerror 依次重试候选路径，全部失败则退回占位文字 */
        photoFallback: function (img) {
            var fb = (img.getAttribute('data-fb') || '').split('|').filter(Boolean);
            if (!fb.length) {
                img.onerror = null;
                img.removeAttribute('src');
                img.parentNode.innerHTML = '<span>照片</span>';
                return;
            }
            img.setAttribute('data-fb', fb.slice(1).join('|'));
            img.src = fb[0];
        },
        /** 生成证件照 <img>：优先用档案里的照片，否则从根目录自动匹配 */
        photoImgHtml: function (photo, kind, term, name) {
            if (photo) return '<img src="' + photo + '" alt="证件照">';
            /* 子系统：证件照统一放数据中心，按姓名自动调用 */
            var __NBp = (typeof window !== 'undefined') ? window.NativeBridge : null;
            if (__NBp && typeof __NBp.findPhoto === 'function') {
                try {
                    var __up = (typeof __NBp.findPhotoThumb === 'function')
                        ? __NBp.findPhotoThumb(kind, name, term, 160)
                        : __NBp.findPhoto(kind, name, term);
                    if (__up) return '<img src="' + __up + '" alt="证件照">';
                } catch (e) { }
            }
            var cands = Utils.photoFallbackUrls(kind, term, name);
            if (!cands.length) return '<span>照片</span>';
            return '<img src="' + cands[0] + '" alt="证件照" data-fb="' + cands.slice(1).join('|') + '" onerror="SJ.Utils.photoFallback(this)">';
        },
        /**
         * 生成唯一ID（时间戳 + 会话随机基数 + 同毫秒递增序号）
         * 同一页面会话内严格不重复；跨会话靠时间戳+随机基数区分。
         */
        genId: function (prefix) {
            __genIdSeq = (__genIdSeq + 1) % 100000;
            return (prefix || 'ID') + Date.now() +
                ('00000' + (__genIdBase + __genIdSeq) % 100000).slice(-5) +
                ('0000' + (__genIdSeq % 10000)).slice(-4);
        },
        /**
         * HTML 转义，防止 XSS
         */
        escape: function (str) {
            if (str === null || str === undefined) return '';
            return String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
        },
        /**
         * 自定义下拉自动补全（替代原生 datalist）
         * @param {string} inputSelector  - jQuery 选择器（输入框）
         * @param {string} dropdownSelector - jQuery 选择器（下拉容器）
         * @param {Array}  data           - 可选值字符串数组
         * @param {Function} onSelect    - 选中回调 function(value, inputEl)
         */
        autocomplete: function (inputSelector, dropdownSelector, data, onSelect) {
            var $input = $(inputSelector);
            var $dropdown = $(dropdownSelector);
            var activeIdx = -1;

            function render(keyword, excludeVal) {
                keyword = (keyword || '').toLowerCase();
                var list = keyword
                    ? data.filter(function (item) { return item.toLowerCase().indexOf(keyword) > -1; })
                    : data;
                if (excludeVal) {
                    list = list.filter(function (item) { return item !== excludeVal; });
                }
                if (list.length === 0) {
                    $dropdown.html('<div class="autocomplete-empty">无匹配项</div>').show();
                } else {
                    var html = list.map(function (item, idx) {
                        return '<div class="autocomplete-item' + (idx === 0 ? ' active' : '') + '" data-value="' + Utils.escape(item) + '">' + Utils.escape(item) + '</div>';
                    }).join('');
                    $dropdown.html(html).show();
                    activeIdx = 0;
                }
            }

            $input.on('focus', function () {
                var val = $(this).val();
                // focus 时显示全部选项，但排除当前已选值，避免重复
                render('', val);
            });
            $input.on('input', function () {
                // 输入时根据内容过滤
                render($(this).val());
            });

            $input.on('keydown', function (e) {
                var $items = $dropdown.find('.autocomplete-item');
                if (!$items.length) return;
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    activeIdx = (activeIdx + 1) % $items.length;
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    activeIdx = (activeIdx - 1 + $items.length) % $items.length;
                } else if (e.key === 'Enter') {
                    if (activeIdx >= 0 && activeIdx < $items.length) {
                        e.preventDefault();
                        $items.eq(activeIdx).click();
                    }
                    return;
                } else {
                    return;
                }
                $items.removeClass('active').eq(activeIdx).addClass('active');
            });

            $dropdown.on('mousedown', '.autocomplete-item', function (e) {
                e.preventDefault();
                var val = $(this).data('value');
                if (typeof onSelect === 'function') {
                    // 有回调时不自动替换值，交给回调决定如何处理（如多选追加）
                    onSelect(val, $input[0]);
                } else {
                    $input.val(val);
                }
                $dropdown.hide();
            });

            // 关闭时机：只有焦点真正离开「输入框 + 下拉」才收起
            // 拖动下拉里的滚动条会让输入框失焦，若直接 hide 会导致拖不动（原来就是这样）
            var hideTimer = null;
            function cancelHide() {
                if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
            }
            $dropdown.on('mousedown', function () { cancelHide(); });
            $dropdown.on('scroll', function () { cancelHide(); });
            $input.on('blur', function () {
                cancelHide();
                hideTimer = setTimeout(function () {
                    hideTimer = null;
                    var ae = document.activeElement;
                    if (ae === $input[0]) return;                 // 焦点回到输入框
                    if ($dropdown.is(':hover')) return;           // 鼠标仍在下拉里（含按着滚动条）
                    if (ae && $dropdown[0] && $dropdown[0].contains(ae)) return;
                    $dropdown.hide();
                }, 150);
            });
            $input.on('focus', cancelHide);
        },
        /**
         * 简易分页
         * @param {Array} list 全量数据
         * @param {number} page 当前页（1开始）
         * @param {number} size 每页条数
         * @returns {{list:Array, total:number, page:number, size:number, pages:number}}
         */
        paginate: function (list, page, size) {
            page = parseInt(page, 10) || 1;
            size = parseInt(size, 10) || 10;
            var total = list.length;
            var pages = Math.max(1, Math.ceil(total / size));
            if (page > pages) page = pages;
            if (page < 1) page = 1;
            var start = (page - 1) * size;
            return {
                list: list.slice(start, start + size),
                total: total,
                page: page,
                size: size,
                pages: pages
            };
        },
        /**
         * 日期格式化 YYYY-MM-DD
         */
        today: function () {
            var d = new Date();
            var m = ('0' + (d.getMonth() + 1)).slice(-2);
            var day = '0' + d.getDate();
            day = day.slice(-2);
            return d.getFullYear() + '-' + m + '-' + day;
        },
        /**
         * 籍贯规范化：单独写"佤邦"时自动补全为"缅甸佤邦"，其余原样返回
         * @param {*} v 原始籍贯文本
         * @returns {string}
         */
        normalizeNativePlace: function (v) {
            var s = (v === undefined || v === null) ? '' : String(v).trim();
            return s === '佤邦' ? '缅甸佤邦' : s;
        },
        /**
         * 自动生成学生学籍号（一人一籍：L + 8位入学年月日 + 校全局递增序号，序号最少2位前补0，如 L2024090101、L20240901150）
         * @param {string} [enrollDate] 入学日期，支持 YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD / YYYY年MM月DD日，不传则用今天
         */
        nextStudentNo: function (enrollDate) {
            // 1. 解析入学日期为 YYYYMMDD 8位
            var d = new Date();
            if (enrollDate) {
                var s = String(enrollDate).trim();
                // 中文格式 YYYY年MM月DD日
                var cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/);
                if (cn) { d = new Date(parseInt(cn[1], 10), parseInt(cn[2], 10) - 1, parseInt(cn[3], 10)); }
                else {
                    var parts = s.split(/[-/.]/);
                    if (parts.length === 3 && parts[0].length === 4) {
                        d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                    }
                }
                if (isNaN(d.getTime())) d = new Date();
            }
            var ymd = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);

            // 2. 查找全校 L 开头学籍号的最大序号（全局递增，不按日期分组）
            var all = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            var maxSeq = 0;
            for (var i = 0; i < all.length; i++) {
                var no = all[i].studentNo || '';
                if (/^L\d{8}\d+$/.test(no)) {
                    var seq = parseInt(no.substring(9), 10);
                    if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
                }
            }
            // 序号最少2位，不足前补0（01~09），10及以上不补
            var seqStr = '' + (maxSeq + 1);
            if (seqStr.length < 2) seqStr = '0' + seqStr;
            return 'L' + ymd + seqStr;
        },
        /**
         * 入学日期变更时联动更新学籍号（一人一籍：仅替换日期段，序号保持不变，如 L2024090101 入学日期改为2025-09-01 → L2025090101）
         * 新号与他人冲突时序号自动顺延；原号不合规或日期无法解析时原样返回。
         * @param {string} oldNo 原学籍号
         * @param {string} newEnrollDate 新入学日期（YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD / YYYY年MM月DD日）
         * @param {string} [excludeId] 查重时排除的学生记录ID（本人当前记录）
         * @returns {string} 联动后的学籍号
         */
        rebuildStudentNoByEnroll: function (oldNo, newEnrollDate, excludeId) {
            oldNo = $.trim(oldNo || '');
            if (!/^L\d{8}\d+$/.test(oldNo)) return oldNo; // 非标准学籍号不改动
            var ymd = '';
            if (newEnrollDate) {
                var s = String(newEnrollDate).trim();
                var m = s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
                if (m) {
                    var _y = parseInt(m[1], 10), _mo = parseInt(m[2], 10), _d = parseInt(m[3], 10);
                    if (_y > 1900 && _mo >= 1 && _mo <= 12 && _d >= 1 && _d <= 31) {
                        ymd = _y + ('0' + _mo).slice(-2) + ('0' + _d).slice(-2);
                    }
                }
            }
            if (!ymd) return oldNo;               // 日期无法解析，不改号
            if (oldNo.substring(1, 9) === ymd) return oldNo; // 日期没变，号不变
            var seqStr = oldNo.substring(9);
            var seq = parseInt(seqStr, 10);
            // 全校（跨学期）查重：新号不能与他人重复，冲突则序号顺延
            var all = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            var used = {};
            for (var i = 0; i < all.length; i++) {
                if (excludeId && all[i].id === excludeId) continue;
                if (all[i].studentNo) used[all[i].studentNo] = true;
            }
            var cand = 'L' + ymd + seqStr;
            while (used[cand]) {
                seq++;
                seqStr = '' + seq;
                if (seqStr.length < 2) seqStr = '0' + seqStr;
                cand = 'L' + ymd + seqStr;
            }
            return cand;
        },
        /**
         * 自动生成教师工号（一人一号：R + 8位入职年月日 + 校全局递增序号，序号最少2位前补0，如 R2024090101、R20240901150）
         * @param {string} [hireDate] 入职日期，支持 YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD / YYYY年MM月DD日，不传则用今天
         */
        nextTeacherNo: function (hireDate) {
            // 1. 解析入职日期为 YYYYMMDD 8位
            var d = new Date();
            if (hireDate) {
                var s = String(hireDate).trim();
                var cn = s.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日/);
                if (cn) { d = new Date(parseInt(cn[1], 10), parseInt(cn[2], 10) - 1, parseInt(cn[3], 10)); }
                else {
                    var parts = s.split(/[-/.]/);
                    if (parts.length === 3 && parts[0].length === 4) {
                        d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                    }
                }
                if (isNaN(d.getTime())) d = new Date();
            }
            var ymd = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);

            // 2. 查找全校 R 开头工号的最大序号（全局递增，不按日期分组）
            var all = Store.getJSON(STORAGE_KEYS.TEACHERS) || [];
            var maxSeq = 0;
            for (var i = 0; i < all.length; i++) {
                var no = all[i].teacherNo || '';
                if (/^R\d{8}\d+$/.test(no)) {
                    var seq = parseInt(no.substring(9), 10);
                    if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
                }
            }
            var seqStr = '' + (maxSeq + 1);
            if (seqStr.length < 2) seqStr = '0' + seqStr;
            return 'R' + ymd + seqStr;
        },
        /**
         * 全校跨学期识别同一学生，返回其已存在的学籍号（"一人一籍，终身不变"）
         * 多字段加权匹配（任一字段为空则跳过该字段），按学籍号去重后判唯一性。
         * 同一人在不同学期会有多条记录但学籍号相同，去重后仍为 1 个号即视为同一人。
         *
         * 匹配优先级（高 → 低）：
         *   1) 姓名 + 性别 + 入学日期 + 出生日期 + 籍贯 + 民族（最严格：核心身份 + 入学信息 + 家庭背景）
         *   2) 姓名 + 性别 + 入学日期 + 出生日期（核心身份 + 入学信息）
         *   3) 姓名 + 性别 + 入学日期 + 籍贯 + 民族（入学 + 家庭背景）
         *   4) 姓名 + 性别 + 入学日期 + 监护人姓名（入学 + 家庭关系）
         *   5) 姓名 + 性别 + 入学日期（学籍号本身编码了入学日期，最可靠单项）
         *   6) 姓名 + 性别 + 出生日期 + 籍贯 + 民族（无入学日期时：身份 + 家庭背景）
         *   7) 姓名 + 性别 + 出生日期（无入学日期时的身份匹配）
         *   8) 姓名 + 性别 + 籍贯 + 民族（无入学日期、无出生日期时：家庭背景）
         *   9) 姓名 + 性别（最宽松兜底）
         *
         * @param {object} info 学生身份信息（至少包含 name）
         *   { name, gender, birthday, enrollDate, nativePlace, ethnicity, guardianName }
         * @param {string} [excludeId] 编辑时排除自身 id
         * @returns {string|null}
         */
        findExistingStudentNo: function (info, excludeId) {
            var all = Store.getJSON(STORAGE_KEYS.STUDENTS) || [];
            if (!info || !info.name) return null;
            var _n   = $.trim(info.name || '');
            var _g   = $.trim(info.gender || '');
            var _b   = $.trim(info.birthday || '');
            var _ed  = $.trim(info.enrollDate || '');
            var _np  = $.trim(info.nativePlace || '');
            var _et  = $.trim(info.ethnicity || '');
            var _gn  = $.trim(info.guardianName || '');
            if (!_n) return null;

            // 辅助：从匹配记录中按学籍号去重，返回唯一学籍号或 null
            function uniqueNoFrom(list) {
                var nos = {};
                list.forEach(function (s) {
                    if (s.studentNo) nos[s.studentNo] = true;
                });
                var keys = Object.keys(nos);
                return keys.length === 1 ? keys[0] : null;
            }
            // 辅助：构建一个匹配函数（仅当传入字段非空时才参与匹配）
            function makeMatcher(spec) {
                return function (s) {
                    if (s.id === excludeId) return false;
                    if ($.trim(s.name || '') !== _n) return false;
                    if (spec.gender   && $.trim(s.gender || '')       !== _g)  return false;
                    if (spec.birthday && $.trim(s.birthday || '')     !== _b)  return false;
                    if (spec.enroll   && $.trim(s.enrollDate || '')  !== _ed) return false;
                    if (spec.native   && $.trim(s.nativePlace || '') !== _np) return false;
                    if (spec.ethnic   && $.trim(s.ethnicity || '')   !== _et) return false;
                    if (spec.guardian && $.trim(s.guardianName || '')!== _gn) return false;
                    return true;
                };
            }
            // 按优先级逐级匹配，命中即返回
            var levels = [
                // 1) 最严格：核心身份 + 入学信息 + 家庭背景
                { gender:true, birthday:true, enroll:true, native:true, ethnic:true, guardian:true, requires:function(){ return _g&&_b&&_ed&&_np&&_et&&_gn; } },
                // 2) 核心身份 + 入学信息
                { gender:true, birthday:true, enroll:true, requires:function(){ return _g&&_b&&_ed; } },
                // 3) 入学 + 家庭背景
                { gender:true, enroll:true, native:true, ethnic:true, requires:function(){ return _g&&_ed&&_np&&_et; } },
                // 4) 入学 + 家庭关系
                { gender:true, enroll:true, guardian:true, requires:function(){ return _g&&_ed&&_gn; } },
                // 5) 学籍号本身编码了入学日期 → 最可靠单项
                { gender:true, enroll:true, requires:function(){ return _g&&_ed; } },
                // 6) 无入学日期时：身份 + 家庭背景
                { gender:true, birthday:true, native:true, ethnic:true, requires:function(){ return _g&&_b&&_np&&_et; } },
                // 7) 无入学日期时：身份匹配
                { gender:true, birthday:true, requires:function(){ return _g&&_b; } },
                // 8) 无入学/出生日期时：家庭背景
                { gender:true, native:true, ethnic:true, requires:function(){ return _g&&_np&&_et; } },
                // 9) 最宽松兜底
                { gender:true, requires:function(){ return _g; } }
            ];
            for (var i = 0; i < levels.length; i++) {
                var lv = levels[i];
                if (!lv.requires()) continue;
                var matcher = makeMatcher(lv);
                var matched = all.filter(matcher);
                var no = uniqueNoFrom(matched);
                if (no) return no;
            }
            // 仅姓名也能唯一命中时（极端兜底）
            var mOnly = all.filter(function (s) {
                return s.id !== excludeId && $.trim(s.name || '') === _n;
            });
            return uniqueNoFrom(mOnly);
        },
        /**
         * 全校跨学期识别同一教师，返回其已存在的工号（"一人一号，终身不变"）
         * 多字段加权匹配，按工号去重后判唯一性。
         *
         * 匹配优先级（高 → 低）：
         *   1) 身份证号（最可靠）
         *   2) 姓名 + 性别 + 出生日期 + 入职日期 + 籍贯 + 民族（核心身份 + 入职 + 背景）
         *   3) 姓名 + 性别 + 出生日期 + 入职日期
         *   4) 姓名 + 性别 + 出生日期 + 籍贯 + 民族
         *   5) 姓名 + 性别 + 出生日期
         *   6) 姓名 + 性别 + 籍贯 + 民族
         *   7) 姓名 + 性别
         *
         * @param {object} info 教师身份信息
         *   { name, gender, birthday, hireDate, nativePlace, ethnicity, idCard }
         * @param {string} [excludeId] 编辑时排除自身 id
         * @returns {string|null}
         */
        findExistingTeacherNo: function (info, excludeId) {
            var all = Store.getJSON(STORAGE_KEYS.TEACHERS) || [];
            if (!info || !info.name) return null;
            var _n  = $.trim(info.name || '');
            var _g  = $.trim(info.gender || '');
            var _b  = $.trim(info.birthday || '');
            var _hd = $.trim(info.hireDate || '');
            var _np = $.trim(info.nativePlace || '');
            var _et = $.trim(info.ethnicity || '');
            var _id = $.trim(info.idCard || '');
            if (!_n) return null;

            function uniqueNoFrom(list) {
                var nos = {};
                list.forEach(function (t) {
                    if (t.teacherNo) nos[t.teacherNo] = true;
                });
                var keys = Object.keys(nos);
                return keys.length === 1 ? keys[0] : null;
            }
            function makeMatcher(spec) {
                return function (t) {
                    if (t.id === excludeId) return false;
                    if ($.trim(t.name || '') !== _n) return false;
                    if (spec.idCard    && $.trim(t.idCard || '')       !== _id)  return false;
                    if (spec.gender    && $.trim(t.gender || '')       !== _g)   return false;
                    if (spec.birthday  && $.trim(t.birthday || '')     !== _b)   return false;
                    if (spec.hire      && $.trim(t.hireDate || '')     !== _hd)  return false;
                    if (spec.native    && $.trim(t.nativePlace || '')  !== _np)  return false;
                    if (spec.ethnic    && $.trim(t.ethnicity || '')    !== _et)  return false;
                    return true;
                };
            }
            // 1) 身份证号（最可靠）
            if (_id) {
                var m0 = all.filter(function (t) {
                    return t.id !== excludeId && $.trim(t.idCard || '') === _id;
                });
                var no0 = uniqueNoFrom(m0);
                if (no0) return no0;
            }
            var levels = [
                // 2) 核心身份 + 入职 + 背景
                { idCard:false, gender:true, birthday:true, hire:true, native:true, ethnic:true, requires:function(){ return _g&&_b&&_hd&&_np&&_et; } },
                // 3) 核心身份 + 入职
                { idCard:false, gender:true, birthday:true, hire:true, requires:function(){ return _g&&_b&&_hd; } },
                // 4) 核心身份 + 背景
                { idCard:false, gender:true, birthday:true, native:true, ethnic:true, requires:function(){ return _g&&_b&&_np&&_et; } },
                // 5) 核心身份
                { idCard:false, gender:true, birthday:true, requires:function(){ return _g&&_b; } },
                // 6) 身份 + 背景
                { idCard:false, gender:true, native:true, ethnic:true, requires:function(){ return _g&&_np&&_et; } },
                // 7) 最宽松
                { idCard:false, gender:true, requires:function(){ return _g; } }
            ];
            for (var i = 0; i < levels.length; i++) {
                var lv = levels[i];
                if (!lv.requires()) continue;
                var matcher = makeMatcher(lv);
                var matched = all.filter(matcher);
                var no = uniqueNoFrom(matched);
                if (no) return no;
            }
            var mOnly = all.filter(function (t) {
                return t.id !== excludeId && $.trim(t.name || '') === _n;
            });
            return uniqueNoFrom(mOnly);
        },
        /**
         * 根据年级名称获取年级编码（幼儿园/学前班=00, 一年级=01, ..., 九年级=09）
         * 注：学籍号已改为 L+入学年月日+全局序号，不再依赖此编码；此处仅用于兼容性排序兜底
         */
        getGradeCodeByName: function (name) {
            if (!name) return '00';
            if (name.indexOf('学前') >= 0 || name.indexOf('幼儿') >= 0) return '00';
            var cnMap = { '一': '01', '二': '02', '三': '03', '四': '04', '五': '05', '六': '06', '七': '07', '八': '08', '九': '09' };
            for (var k in cnMap) { if (name.indexOf(k) >= 0) return cnMap[k]; }
            var m = name.match(/(\d+)/);
            if (m) return ('0' + parseInt(m[1], 10)).slice(-2);
            return '00';
        },
        /**
         * 根据班级名称获取班级编码（1班/一班=01, 2班/二班=02, ...）
         */
        getClassCodeByName: function (name) {
            if (!name) return '01';
            var m = name.match(/(\d+)/);
            if (m) return ('0' + parseInt(m[1], 10)).slice(-2);
            var cnMap = { '一': '01', '二': '02', '三': '03', '四': '04', '五': '05', '六': '06', '七': '07', '八': '08', '九': '09', '十': '10' };
            for (var k in cnMap) { if (name.indexOf(k) >= 0) return cnMap[k]; }
            return '01';
        },
        /**
         * 班级排序：按班级号数字升序（1班,2班,...,100班）
         * 用法：classes.sort(SJ.Utils.sortByClassName)
         */
        sortByClassName: function (a, b) {
            function _num(nm) {
                if (!nm) return 9999;
                var m = String(nm).match(/(\d+)/);
                return m ? parseInt(m[1], 10) : 9999;
            }
            var d = _num(a.name) - _num(b.name);
            if (d !== 0) return d;
            return (a.name || '').localeCompare(b.name || '');
        },
        /**
         * 职务分组定义（校级领导 → 中层处室 → 教研/年级组 → 班级岗位 → 教学岗位 → 教辅后勤 → 学生干部）
         */
        positionGroups: function () { return POSITION_GROUPS.slice(); },
        /**
         * 取职务所属分组 key：优先读记录里的 group，旧数据按名称推断
         */
        positionGroupKey: function (p) {
            if (!p) return 'teach';
            var g = String(p.group || '').trim();
            if (g && POSITION_GROUPS.some(function (x) { return x.key === g; })) return g;
            var nm = (typeof p === 'string') ? p : (p.name || '');
            var ty = (typeof p === 'string') ? 'teacher' : (p.type || 'teacher');
            return inferPositionGroup(nm, ty);
        },
        positionGroupLabel: function (p) {
            var key = Utils.positionGroupKey(p);
            for (var i = 0; i < POSITION_GROUPS.length; i++) {
                if (POSITION_GROUPS[i].key === key) return POSITION_GROUPS[i].label;
            }
            return '教学岗位';
        },
        positionGroupRank: function (p) {
            var key = Utils.positionGroupKey(p);
            for (var i = 0; i < POSITION_GROUPS.length; i++) {
                if (POSITION_GROUPS[i].key === key) return i;
            }
            return 4;
        },
        /**
         * 教职工类别（名册「任教类别」列）：校领导 / 行政教辅 / 中文老师 / 缅英文老师 / 佤文老师 / 后勤
         * 优先读 t.staffCat（名册里手工选定），为空才回退到职务/职称关键词判断
         */
        staffCatName: function (t) {
            if (!t) return '中文老师';
            // 任教类别只认名册里实际存的值；「行政教辅」只是排序分组，不写进任教类别，避免影响其他模块
            var c = Utils.staffCatValue(t);
            if (c) return c;
            var r = Utils.staffRank(t);
            return r === 0 ? '校领导'
                : (r === 3 ? '缅英文老师'
                : (r === 4 ? '佤文老师'
                : (r === 5 ? '后勤' : '中文老师')));
        },
        /**
         * 任教类别取值（不含回退推断）：旧数据里的「缅文/英文老师」统一显示为「缅英文老师」
         */
        staffCatValue: function (t) {
            var c = String((t && t.staffCat) || '').trim();
            if (c === '缅文/英文老师') return '缅英文老师';
            return c;
        },
        /**
         * 职务文本（数组安全）：只取「职务」，不含部门、职称
         */
        positionText: function (t) {
            var pos = (t && t.position) || '';
            if (Array.isArray(pos)) pos = pos.map(function (p) { return (p && p.name) || p || ''; }).join('、');
            return String(pos || '');
        },
        /**
         * 是否教学人员（全站唯一口径：值班、监考、课程、考核、班主任、通知等一律调这个）
         * 判定顺序：①名册「任教类别」 ②职务/职称中的教学岗 ③教辅/管理岗 ④纯后勤服务岗
         * 绝不使用「部门」：部门写「财务·超市」「政教·总务」只代表兼管范围，不代表身份
         * 关键规则：「会计/出纳/文员」等教辅岗不算后勤，所以「超市会计」不会被误判成厨房工
         */
        isTeachingStaff: function (t) {
            if (!t) return true;
            var cat = Utils.staffCatValue(t);
            if (cat) {
                if (/后勤/.test(cat)) return false;
                if (/校领导|中文|佤文|佤语|缅文|缅语|缅英|英文|英语|老师|教师/.test(cat)) return true;
            }
            var text = Utils.positionText(t) + '、' + String(t.jobTitle || '');
            // ② 明确的教学岗（兼任仓库、超市监管也算老师）
            if (/老师|教师|教员|任课|科任|班主任|教研|备课|年级组长|学科组长/.test(text)) return true;
            // ③ 教辅/管理岗：会计、出纳、文员、图书、实验、学籍等，属教学支持，不是后勤工人
            if (/会计|出纳|文员|干事|档案|图书|实验|学籍|校医|文印/.test(text)) return true;
            // ④ 纯后勤服务岗
            if (/厨房|食堂|炊事|厨师|帮厨|厨工|后厨|小卖部|售货|营业员|收银员|保安|门卫|保洁|清洁|司机|维修|水电|物业|工勤|后勤|宿管|宿舍阿姨|保育|勤杂/.test(text)) return false;
            return true;
        },
        /**
         * 是否后勤服务人员（isTeachingStaff 的反面，供各处直接调用）
         */
        isLogisticsStaff: function (t) {
            return !Utils.isTeachingStaff(t);
        },
        /**
         * 教职工类别 → 排序键：0 校领导 → 1 中文老师 → 3 佤文老师 → 2 缅英文老师 → 4 后勤
         * 注意：先认「老师/教师」再认「后勤」类字样，避免「中文老师（兼超市会计）」被判成后勤
         */
        staffCatRank: function (t) {
            // 职务/职称明确是校领导（含公司派驻的董事长、总经理）时，任教类别填什么都不影响置顶
            var r0 = Utils.staffRank(t);
            if (r0 === 0) return 0;
            // 职务明确是行政教辅岗（会计/出纳/文员/图书/校医等，且不带「老师/教师/任课」字样）→ 压过任教类别
            var ptext = Utils.positionText(t) + ' ' + String((t && t.jobTitle) || '');
            if (/会计|出纳|文员|干事|档案|图书|实验|学籍|校医|文印|采购|仓管|保管/.test(ptext) &&
                !/老师|教师|教员|任课|科任|班主任/.test(ptext)) return 1;
            var c = String((t && t.staffCat) || '').trim();
            if (!c) return r0;
            if (/校领导|领导|校务/.test(c)) return 0;
            // 语言类要先判，否则「佤文老师」「缅英文老师」会因含「老师」被误判成中文老师
            if (/佤文|佤语/.test(c)) return 4;
            if (/缅文|缅语|英文|英语|缅英/.test(c)) return 3;
            if (/中文|老师|教师|教员/.test(c)) return 2;
            if (/后勤|厨房|食堂|超市|保安|保洁/.test(c)) return 5;
            return r0;
        },
        /**
         * 校领导内部层级（越小越靠前）：0 董事长/总经理/校董 → 1 校长/园长/书记 → 2 副职 → 3 主任/主管
         */
        leaderTier: function (t) {
            var text = (Utils.positionText(t) + ' ' + String((t && t.jobTitle) || '')).replace(/副?班主任/g, '');
            if (/董事长|董事|总经理|校董|监事|理事长|总校长/.test(text)) return 0;
            if (/副校长|副园长|副书记|副主任|副总经理/.test(text)) return 2;
            if (/校长|园长|书记|院长/.test(text)) return 1;
            return 3;
        },
        /**
         * 教职工岗位类别排序键（全站统一）：
         * 0 校领导 → 1 行政教辅（会计/出纳/文员/图书/校医等）→ 2 中文老师 → 3 缅英文老师 → 4 佤文老师 → 5 后勤
         * 判断依据：职务(position)、职称(jobTitle)、部门(department)文本中的关键词
         */
        staffRank: function (t) {
            if (!t) return 2;
            var pos = t.position;
            if (Array.isArray(pos)) {
                pos = pos.map(function (p) { return (p && p.name) || p || ''; }).join('、');
            }
            // 只依据职务(position)/职称(jobTitle)排序，不使用部门(department)
            var text = String(pos || '') + ' ' + String(t.jobTitle || '');
            // 学校领导：校长/副校长/园长/书记/董事/董事长/总经理/主任/主管等；「班主任」不算校领导
            var leaderText = text.replace(/副?班主任/g, '')
                .replace(/厨房|食堂|超市|后勤|宿舍|保安|保洁|门卫/g, '');
            if (/校长|园长|书记|董事|理事长|院长|校务|领导|主任|总管|总经理|经理|主管|监事/.test(leaderText)) return 0;
            // 语言类教师：缅文优先，其次佤文，其余默认为中文老师
            if (/缅文|缅语|缅甸/.test(text)) return 3;
            if (/佤文|佤语|佤数/.test(text)) return 4;
            // 明确的中文教师/任课教师，即使兼任超市、仓库等监管工作也归中文老师
            if (/中文|老师|教师|教员|任课|科任|班主任/.test(text)) return 2;
            // 行政教辅岗（会计、出纳、文员、图书、实验、学籍、校医等）：单列一档，排在老师前面、后勤后面
            if (/会计|出纳|文员|干事|档案|图书|实验|学籍|校医|文印|财务|后勤管理|采购|仓管|保管/.test(text)) return 1;
            // 后勤服务岗位（厨房、食堂、超市、保安、保洁等）
            var support = ['厨房', '食堂', '炊事', '厨师', '帮厨', '超市', '保安', '门卫', '保洁', '清洁',
                           '司机', '维修', '水电', '物业', '工勤', '后勤', '宿管', '宿舍阿姨'];
            for (var i = 0; i < support.length; i++) {
                if (text.indexOf(support[i]) >= 0) return 5;
            }
            return 2;
        },
        /**
         * 工号排序：R+日期+序号 → 序号数字升序 → 日期升序 → 姓名
         */
        compareTeacherNo: function (a, b) {
            var na = ((a && a.teacherNo) || '').replace(/^R/, '');
            var nb = ((b && b.teacherNo) || '').replace(/^R/, '');
            if (na.length < 9 && nb.length < 9) {
                var d0 = na.localeCompare(nb);
                return d0 !== 0 ? d0 : ((a && a.name) || '').localeCompare((b && b.name) || '', 'zh-CN');
            }
            var seqA = parseInt(na.substring(8), 10) || 0;
            var seqB = parseInt(nb.substring(8), 10) || 0;
            if (seqA !== seqB) return seqA - seqB;
            var dateA = na.substring(0, 8), dateB = nb.substring(0, 8);
            if (dateA !== dateB) return dateA.localeCompare(dateB);
            return ((a && a.name) || '').localeCompare((b && b.name) || '', 'zh-CN');
        },
        /**
         * 教职工统一排序：校领导（董事长/总经理 → 校长 → 副职 → 主任）→ 行政教辅 → 中文 → 缅英文 → 佤文 → 后勤，同类按工号 → 姓名
         * 用法：teachers.sort(SJ.Utils.compareStaff)
         */
        compareStaff: function (a, b) {
            var ra = Utils.staffCatRank(a), rb = Utils.staffCatRank(b);
            if (ra !== rb) return ra - rb;
            if (ra === 0) {
                var ta = Utils.leaderTier(a), tb = Utils.leaderTier(b);
                if (ta !== tb) return ta - tb;
            }
            return Utils.compareTeacherNo(a, b);
        },
        /**
         * 教职工下拉统一分组：校领导 → 中文老师 → 佤文老师 → 缅英文老师 → 后勤（厨房、超市）
         * 每项显示「姓名（工号）」，可按需追加后缀（如「（无课）」）
         * opt = { value: fn(t)->value（默认 t.id）, selected, placeholder, suffix: fn(t)->附加文字 }
         * 返回带 <optgroup> 的完整 option HTML
         */
        staffOptionGroups: function (list, opt) {
            opt = opt || {};
            var val = opt.value || function (t) { return t.id; };
            var suffix = opt.suffix || function () { return ''; };
            var picked = opt.selected === undefined || opt.selected === null ? '' : String(opt.selected);
            var GROUPS = [[0, '校领导'], [1, '行政教辅'], [2, '中文老师'], [3, '缅英文老师'], [4, '佤文老师'], [5, '后勤（厨房、超市）']];
            var bucket = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [] };
            (list || []).slice().sort(Utils.compareStaff).forEach(function (t) {
                if (!t) return;
                var r = Utils.staffCatRank(t);
                (bucket[r] || bucket[2]).push(t);
            });
            var h = opt.placeholder === false ? '' : '<option value="">' + (opt.placeholder || '请选择教职工') + '</option>';
            GROUPS.forEach(function (g) {
                var arr = bucket[g[0]] || [];
                if (!arr.length) return;
                h += '<optgroup label="' + g[1] + '">';
                arr.forEach(function (t) {
                    var label = (t.name || '') + (t.teacherNo ? '（' + t.teacherNo + '）' : '') + suffix(t);
                    var v = val(t);
                    h += '<option value="' + Utils.escape(v) + '"' + (String(v) === picked ? ' selected' : '') + '>'
                        + Utils.escape(label) + '</option>';
                });
                h += '</optgroup>';
            });
            return h;
        },
        /**
         * 学期名 → 证件照目录名：2026-2027第一学期 → 2026-2027学年第一学期
         * term 可传字符串/对象/空（空则取当前学期）
         */
        termDirName: function (term) {
            var t = term;
            if (!t && Utils.getCurrentTerm) { try { t = Utils.getCurrentTerm(); } catch (e) { t = ''; } }
            if (t && typeof t === 'object') t = t.name || '';
            t = String(t || '').trim();
            if (!t) return '';
            return t.replace(/^(\d{4}-\d{4})(?!学年)/, '$1学年');
        },
        /**
         * 证件照候选路径（相对项目根，页面上用的时候前面补 ../）
         * 约定目录（现行）：证件照/教职工/{姓名}.jpg、证件照/学生/{姓名}.jpg
         * 兼容旧约定：教职工证件照/{学期}教师证件照/{姓名}.jpg
         * 扩展名同时兼容 .jpg/.JPG/.png/.jpeg（Windows 上大小写都可能有）
         * kind: 'teacher' | 'student'
         */
        photoCandidates: function (kind, name, term) {
            name = String(name || '').trim();
            if (!name) return [];
            var EXTS = ['.jpg', '.JPG', '.png', '.jpeg'];
            var dirs = [];
            var tm = Utils.termDirName(term);
            if (kind === 'student') {
                dirs.push('证件照/学生/');
                if (tm) dirs.push('学生证件照/' + tm + '学生证件照/');
            } else {
                dirs.push('证件照/教职工/');
                if (tm) dirs.push('教职工证件照/' + tm + '教师证件照/');
            }
            var out = [];
            dirs.forEach(function (d) {
                EXTS.forEach(function (e) { out.push(d + name + e); });
            });
            return out;
        },
        /**
         * 取证件照地址：Electron 下走 NativeBridge 读盘转 dataURL（导出/合成不失真），
         * 纯浏览器（file:// 直接打开）下用 <img> 试探，命中返回相对 URL。
         * cb(url) —— 找不到传空字符串。用法：SJ.Utils.idPhotoDataUrl('teacher', '鲍娜伞', fn)
         */
        idPhotoDataUrl: function (kind, name, cb, term) {
            cb = typeof cb === 'function' ? cb : function () {};
            var __NBq = (typeof window !== 'undefined') ? window.NativeBridge : null;
            if (__NBq && typeof __NBq.findPhoto === 'function') {
                try { var __uq = __NBq.findPhoto(kind, name, term); if (__uq) { cb(__uq); return; } } catch (e) { }
            }
            var list = Utils.photoCandidates(kind, name, term);
            if (!list.length) { cb(''); return; }
            var NB = (typeof window !== 'undefined') ? window.NativeBridge : null;
            if (NB && typeof NB.readImageDataUrl === 'function') {
                for (var i = 0; i < list.length; i++) {
                    try {
                        var u = NB.readImageDataUrl(list[i]);
                        if (u) { cb(u); return; }
                    } catch (e) { /* 继续试下一张 */ }
                }
                cb('');
                return;
            }
            var idx = 0;
            function next() {
                if (idx >= list.length) { cb(''); return; }
                var rel = '../' + list[idx++];
                var img = new Image();
                img.onload = function () { cb(rel); };
                img.onerror = next;
                img.src = rel;
            }
            next();
        },
        /**
         * 导出用证件照（同步）：档案里有照片直接用；没有则按姓名去数据中心证件照目录自动取。
         * 页面展示走 photoImgHtml 会自动兜底，但 Excel / Word 导出只认记录里的 photo 字段，
         * 所以导出前必须补一次，否则导出的简历表 / 学籍表照片位是空白的。
         * 用法：SJ.Utils.photoForExport(rec, 'teacher' | 'student', term)
         */
        photoForExport: function (rec, kind, term) {
            var item = rec || {};
            if (item.photo) return item.photo;
            var nm = String(item.name || '').trim();
            if (!nm) return '';
            var NB = (typeof window !== 'undefined') ? window.NativeBridge : null;
            if (NB && typeof NB.findPhoto === 'function') {
                try {
                    var url = NB.findPhoto(kind === 'student' ? 'student' : 'teacher', nm, term || item.term);
                    if (url) return url;
                } catch (e) { }
            }
            return '';
        },
        /**
         * 规范年级排序键：幼儿园=0 → 学前班=1 → 一年级=2 → ... → 九年级=10
         * 未匹配的自定义年级返回 99（排在标准年级之后）
         * 支持年级名中包含关键词（如 "一年级 " "一年级（1）" 均可匹配）
         * 用法：SJ.Utils.gradeOrderByName('三年级') === 4
         * 页面展示、打印预览、Excel 导出必须共用此排序键，避免按拼音排序导致年级乱序
         */
        gradeOrderByName: function (name) {
            if (!name) return 99;
            var ORDER = ['幼儿园', '学前班', '一年级', '二年级', '三年级', '四年级',
                         '五年级', '六年级', '七年级', '八年级', '九年级'];
            for (var i = 0; i < ORDER.length; i++) {
                if (name.indexOf(ORDER[i]) >= 0) return i;
            }
            // 兼容数字写法：1年级→2(一年级=2)，9年级→10(九年级=10)
            var m = String(name).match(/(\d+)\s*年级/);
            if (m) {
                var n = parseInt(m[1], 10);
                if (n >= 1 && n <= 9) return n + 1;
            }
            return 99;
        },
        /**
         * 学生收费类型（学杂费管理/名册统计/导入导出共用的唯一数据源）
         * 按开学收费标准三大类规范为 13 类；alias 用于识别名册备注/旧版类别名
         */
        FEE_TYPES: [
            { key: 'chairman',           label: '董事长家学生（免收）',    cls: 'fee-cat-chairman',    alias: ['董事长家学生', '董事长家', '董事长', '董事长家 · 住校', '董事长家 · 走读'] },
            { key: 'foreign',            label: '佤邦户籍 · 住校',     cls: 'fee-cat-foreign',     alias: ['住校佤邦外籍', '住校佤邦户籍'] },
            { key: 'dayForeign',         label: '佤邦户籍 · 走读',     cls: 'fee-cat-dayforeign',  alias: ['走读佤邦外籍', '走读佤邦户籍'] },
            { key: 'nonStaff',           label: '外地户籍 · 住校',     cls: 'fee-cat-nonstaff',    alias: ['住校非职员子女', '住校外地户籍'] },
            { key: 'dayNonStaff',        label: '外地户籍 · 走读',     cls: 'fee-cat-daynonstaff', alias: ['走读非职员子女', '走读外地户籍'] },
            { key: 'staff',              label: '普通职工子女 · 住校', cls: 'fee-cat-staff',       alias: ['住校普通职员子女', '住校普通职工子女', '住校普通胶农/职员子女'] },
            { key: 'dayStaff',           label: '普通职工子女 · 走读', cls: 'fee-cat-daystaff',    alias: ['走读普通职员子女', '走读普通职工子女', '走读普通胶农/职员子女'] },
            { key: 'rubber',             label: '普通胶农子女 · 住校', cls: 'fee-cat-rubber',      alias: ['住校普通胶农子女', '住校胶农子女'] },
            { key: 'dayRubber',          label: '普通胶农子女 · 走读', cls: 'fee-cat-dayrubber',   alias: ['走读普通胶农子女', '走读胶农子女'] },
            { key: 'staffExcellent',     label: '优等职工子女 · 住校', cls: 'fee-cat-excellent',   alias: ['住校优等职员子女', '住校优等职工子女', '住校优等胶农/职员子女'] },
            { key: 'dayStaffExcellent',  label: '优等职工子女 · 走读', cls: 'fee-cat-dayexcellent', alias: ['走读优等职员子女', '走读优等职工子女', '走读优等胶农/职员子女'] },
            { key: 'rubberExcellent',    label: '优等胶农子女 · 住校', cls: 'fee-cat-excellent',   alias: ['住校优等胶农子女'] },
            { key: 'dayRubberExcellent', label: '优等胶农子女 · 走读', cls: 'fee-cat-dayexcellent', alias: ['走读优等胶农子女'] },
            { key: 'unknown',            label: '未分类',             cls: 'fee-cat-unknown',     alias: [] }
        ],
        /**
         * 类型文字归一化：剥离"（退学）"与一切标点（只保留中英文/数字），任何变体都能识别
         */
        normTypeText: function (t) {
            return String(t || '')
                .replace(/（退学）|\(退学\)/g, '')
                .replace(/[^一-龥a-zA-Z0-9]/g, '');
        },
        /**
         * 名册类型文字（学生档案 remark）→ 收费类型 key；识别不出返回 null
         */
        rosterTypeKeyOf: function (s) {
            var t = this.normTypeText(s && s.remark);
            if (!t) return null;
            var i, j, ty, als;
            // 1) 精确匹配 label / alias
            for (i = 0; i < this.FEE_TYPES.length; i++) {
                ty = this.FEE_TYPES[i];
                if (ty.key === 'unknown') continue;
                if (this.normTypeText(ty.label) === t) return ty.key;
                als = ty.alias || [];
                for (j = 0; j < als.length; j++) {
                    if (this.normTypeText(als[j]) === t) return ty.key;
                }
            }
            // 2) 包含匹配：名册文字里包着某个完整类型名也算（如尾部多了备注）
            for (i = 0; i < this.FEE_TYPES.length; i++) {
                ty = this.FEE_TYPES[i];
                if (ty.key === 'unknown') continue;
                var nl = this.normTypeText(ty.label);
                if (nl && t.indexOf(nl) >= 0) return ty.key;
            }
            return null;
        },
        /**
         * 学生名册分类统计（打印预览 / 打印 / Excel 导出必须共用同一口径）
         * 返回值含两部分：
         *   ① 旧 8 类：all/boarder/day/rubber/foreign/staffChild/nonStaffChild/chairman（按备注关键词识别）
         *   ② feeTypes：按学杂费管理 13 类收费类型统计（口径 = rosterTypeKeyOf），外加 dropout（退学）
         */
        computeStudentRosterStats: function (students) {
            students = students || [];
            function blank() { return { total: 0, male: 0, female: 0 }; }
            var stats = {
                all: blank(),
                boarder: blank(),
                day: blank(),
                rubber: blank(),
                foreign: blank(),
                staffChild: blank(),
                nonStaffChild: blank(),
                chairman: blank(),
                dropout: blank()   // 退学学生
            };
            // 收费类型统计（feeTypes）：口径与学杂费管理一致（rosterTypeKeyOf）
            var feeTypes = {};
            (this.FEE_TYPES || []).forEach(function (t) { feeTypes[t.key] = blank(); });
            stats.feeTypes = feeTypes;
            function add(group, s) {
                var g = stats[group];
                g.total++;
                if (s.gender === '男') g.male++;
                else if (s.gender === '女') g.female++;
            }
            function addFee(key, s) {
                var g = feeTypes[key] || feeTypes.unknown;
                g.total++;
                if (s.gender === '男') g.male++;
                else if (s.gender === '女') g.female++;
            }
            var self = this;
            students.forEach(function (s) {
                var b = (s.boarder === null || s.boarder === undefined) ? '' : String(s.boarder);
                var remark = String(s.remark || '').replace(/\s/g, '');
                // 住校/走读/胶农：住校情况字段与备注关键词双通道识别
                var isBoarder = (b === '1' || b === '4' || s.liveInSchool === '1' || remark.indexOf('住校') >= 0);
                var isDay = (b === '0' || b === '3' || remark.indexOf('走读') >= 0);
                var isRubber = (b === '2' || b === '3' || b === '4' || remark.indexOf('胶农') >= 0);
                var isForeign = remark.indexOf('外籍') >= 0;
                // "非职员子女"含"职员子女"子串，必须先判"非职员"；非职员子女只按备注原文统计，不取补集
                var isNonStaff = remark.indexOf('非职员') >= 0;
                var isStaff = !isNonStaff && remark.indexOf('职员') >= 0;
                var isChairman = remark.indexOf('董事长') >= 0;
                var isDropout = !!s.dropout;

                add('all', s);
                if (isBoarder) add('boarder', s);
                if (isDay) add('day', s);
                if (isRubber) add('rubber', s);
                if (isForeign) add('foreign', s);
                if (isStaff) add('staffChild', s);
                if (isNonStaff) add('nonStaffChild', s);
                if (isChairman) add('chairman', s);
                if (isDropout) add('dropout', s);
                // 收费类型：识别不出归入 unknown（未分类）
                addFee(self.rosterTypeKeyOf(s) || 'unknown', s);
            });
            return stats;
        },
        /**
         * 身份证号简单校验（6~30位，支持数字、字母及符号；不允许空格和汉字）
         */
        isValidIdCard: function (id) {
            // 允许数字、字母及各类符号（如 / ( ) - . 等），禁止空格、汉字及中文标点
            return /^[^\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]{6,30}$/.test(id);
        },
        /**
         * 电话号码校验（支持手机号和座机号）
         * 手机号：1开头的11位数字
         * 座机号：区号-号码（如 0692-8888888、010-87654321）
         */
        isValidPhone: function (phone) {
            if (!phone) return false;
            phone = $.trim(phone);
            if (!phone) return false;
            // 白名单：明确表示"没有/无"的说明性文字，视为有效
            var NO_PHONE_WORDS = /^(无|没有|未提供|无联系方式|无联系|暂无|无电话|未知)$/;
            if (NO_PHONE_WORDS.test(phone)) return true;
            // 手机号：1[3-9]开头共11位
            if (/^1[3-9]\d{9}$/.test(phone)) return true;
            // 座机号：3-4位区号 + 7-8位号码，可带横杠
            if (/^\d{3,4}-?\d{7,8}$/.test(phone)) return true;
            return false;
        },
        /**
         * 系统自定义弹窗提示（Toast，自动消失）
         */
        alert: function (msg, type, onOk, opts) {
            Dialog.alert(msg, type || 'info', onOk, opts);
        },
        /**
         * 「导出完成」弹窗：文件已写入数据中心后，告知保存位置并提供
         * 「打开所在文件夹 / 打开文件 / 关闭」，与旧版系统导出后的提示一致。
         * 仅在 Electron 桌面版（能拿到真实路径）调用。
         */
        exportDone: function (fileName, filePath) {
            var p = String(filePath || '');
            var name = String(fileName || '') || p.split(/[\\/]/).pop() || '导出文件';
            var dir = p.replace(/[\\/][^\\/]*$/, '');
            function h(s) {
                return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            }
            $('#sj-export-done').remove();
            var css =
                '#sj-export-done{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;background:rgba(4,6,10,.5);backdrop-filter:blur(2px);padding:20px;}' +
                '#sj-export-done .ed-card{position:relative;width:min(92vw,520px);background:var(--ds-bg-elev-1,#141821);border:1px solid var(--ds-line-2,#333c4a);border-radius:14px;box-shadow:0 18px 48px rgba(0,0,0,.55);padding:22px 22px 18px;animation:sjEdIn .18s ease;}' +
                '@keyframes sjEdIn{from{opacity:0;transform:translateY(8px);}to{opacity:1;transform:translateY(0);}}' +
                '#sj-export-done .ed-close{position:absolute;top:10px;right:12px;width:28px;height:28px;border:0;background:transparent;color:var(--ds-text-3,#7d8a9e);font-size:20px;line-height:1;cursor:pointer;border-radius:6px;}' +
                '#sj-export-done .ed-close:hover{background:var(--ds-bg-hover,#1e2430);color:var(--ds-text,#e7ecf4);}' +
                '#sj-export-done .ed-head{display:flex;align-items:center;gap:12px;margin-bottom:16px;}' +
                '#sj-export-done .ed-ic{flex:0 0 40px;width:40px;height:40px;border-radius:50%;background:var(--ds-ok,#3aa06a);color:#fff;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;}' +
                '#sj-export-done .ed-title{font-size:18px;font-weight:700;color:var(--ds-text,#e7ecf4);line-height:1.3;}' +
                '#sj-export-done .ed-sub{font-size:12.5px;color:var(--ds-text-3,#7d8a9e);margin-top:3px;}' +
                '#sj-export-done .ed-file{background:color-mix(in srgb,var(--ds-info,#5b9dcb) 10%,transparent);border-left:3px solid var(--ds-info,#5b9dcb);border-radius:8px;padding:10px 12px;margin-bottom:16px;}' +
                '#sj-export-done .ed-name{font-size:14px;font-weight:600;color:var(--ds-info-text,#7ab8ff);word-break:break-all;line-height:1.5;}' +
                '#sj-export-done .ed-path{font-size:12px;color:var(--ds-text-3,#7d8a9e);margin-top:4px;word-break:break-all;line-height:1.5;}' +
                '#sj-export-done .ed-foot{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;}' +
                '#sj-export-done .ed-btn{height:34px;padding:0 16px;border-radius:8px;font-size:13px;font-family:inherit;cursor:pointer;border:1px solid var(--ds-line-2,#333c4a);background:var(--ds-bg-elev-2,#1a1f29);color:var(--ds-text,#e7ecf4);transition:background .14s ease;}' +
                '#sj-export-done .ed-btn:hover{background:var(--ds-bg-hover,#1e2430);}' +
                '#sj-export-done .ed-btn.primary{background:var(--ds-accent,#d8a24a);border-color:transparent;color:var(--ds-accent-ink,#171207);font-weight:600;}' +
                '#sj-export-done .ed-btn.primary:hover{background:color-mix(in srgb,var(--ds-accent,#d8a24a) 88%,#fff);}' +
                '#sj-export-done .ed-tip{margin-top:10px;font-size:12px;line-height:1.5;text-align:right;color:var(--ds-text-3,#7d8a9e);min-height:16px;}';
            if (!$('#sj-ed-style').length) $('head').append('<style id="sj-ed-style">' + css + '</style>');
            $('body').append(
                '<div id="sj-export-done">' +
                  '<div class="ed-card" role="dialog" aria-modal="true" aria-label="导出完成">' +
                    '<button type="button" class="ed-close" data-ed="close" aria-label="关闭">×</button>' +
                    '<div class="ed-head">' +
                      '<span class="ed-ic">✓</span>' +
                      '<div><div class="ed-title">导出完成</div>' +
                      '<div class="ed-sub">文件已保存到数据中心对应文件夹</div></div>' +
                    '</div>' +
                    '<div class="ed-file">' +
                      '<div class="ed-name">' + h(name) + '</div>' +
                      '<div class="ed-path">' + h(dir) + '</div>' +
                    '</div>' +
                    '<div class="ed-foot">' +
                      '<button type="button" class="ed-btn" data-ed="folder">打开所在文件夹</button>' +
                      '<button type="button" class="ed-btn" data-ed="open">打开文件</button>' +
                      '<button type="button" class="ed-btn primary" data-ed="close">关闭</button>' +
                    '</div>' +
                  '</div>' +
                '</div>'
            );
            var $m = $('#sj-export-done');
            function close() { $m.remove(); }
            $m.on('click', '[data-ed="close"]', close);
            $m.on('click', function (e) { if (e.target === this) close(); });
            // 只在失败时提示原因；成功保持安静（资源管理器/默认程序会自己弹出）
            function edTip(msg, isErr) {
                var $t = $m.find('.ed-tip');
                if (!$t.length) { $t = $('<div class="ed-tip"></div>'); $m.find('.ed-foot').after($t); }
                if (!msg) { $t.text('').hide(); return; }
                $t.text(msg).css('color', isErr ? 'var(--ds-danger,#d9534f)' : 'var(--ds-text-3,#7d8a9e)').show();
            }
            $m.on('click', '[data-ed="folder"]', function () {
                if (!p) { edTip('文件路径为空，无法定位', true); return; }
                try {
                    if (global.NativeBridge && NativeBridge.showItemInFolder) {
                        Promise.resolve(NativeBridge.showItemInFolder(p)).then(function (ok) {
                            edTip(ok ? '' : '定位失败：文件可能已被移动或删除', !ok);
                        }).catch(function () { edTip('定位失败，请手动前往上方路径', true); });
                    } else { edTip('当前环境不支持打开文件夹', true); }
                } catch (e) { edTip('定位失败：' + ((e && e.message) || e), true); }
            });
            $m.on('click', '[data-ed="open"]', function () {
                if (!p) { edTip('文件路径为空，无法打开', true); return; }
                try {
                    if (global.NativeBridge && NativeBridge.openFile) {
                        Promise.resolve(NativeBridge.openFile(p)).then(function (res) {
                            var ok = (res === true) || !!(res && res.ok);
                            var msg = (res && res.msg) || '';
                            edTip(ok ? '' : ('打开失败：' + (msg || '文件不存在或没有可用的打开方式')), !ok);
                        }).catch(function () { edTip('打开失败，请手动前往上方路径', true); });
                    } else { edTip('当前环境不支持打开文件', true); }
                } catch (e) { edTip('打开失败：' + ((e && e.message) || e), true); }
            });
        },
        /**
         * 系统自定义确认弹窗（回调式，异步）
         */
        confirm: function (msg, onOk, onCancel, title) {
            Dialog.confirm(msg, onOk, onCancel, title);
        },
        /**
         * 导入前确认：文件有问题时「确定」禁用，只能取消
         */
        importConfirm: function (opts) {
            Dialog.importConfirm(opts || {});
        },
        /**
         * 空数据守卫：系统没有数据时禁用「导出」「清除」，只保留「下载模板」
         * @param {boolean} empty 是否无数据
         * @param {Array<string>} exportSels 导出按钮选择器
         * @param {Array<string>} clearSels 清除按钮选择器
         */
        emptyActionGuard: function (empty, exportSels, clearSels) {
            var hint = '暂无数据，无法导出或清除';
            var sels = [].concat(exportSels || [], clearSels || []);
            sels.forEach(function (sel) {
                $(sel).each(function () {
                    var $b = $(this);
                    if (!$b.data('sjOrigTitle') && $b.data('sjOrigTitle') !== '') {
                        $b.data('sjOrigTitle', $b.attr('title') || '');
                    }
                    if (empty) {
                        $b.prop('disabled', true).attr('aria-disabled', 'true')
                            .attr('title', hint).css({ 'pointer-events': 'none', 'opacity': 0.5 });
                    } else {
                        $b.prop('disabled', false).removeAttr('aria-disabled')
                            .attr('title', $b.data('sjOrigTitle') || '')
                            .css({ 'pointer-events': '', 'opacity': '' });
                    }
                });
            });
        },
        /**
         * 系统自定义输入弹窗（回调式，异步）
         */
        prompt: function (msg, defaultValue, onOk, onCancel, title) {
            Dialog.prompt(msg, defaultValue, onOk, onCancel, title);
        },
        /**
         * 默认学期（根据学校实际开学日期智能判断）
         * 学校开学日：第一学期 8月26日，第二学期 2月26日
         * - 8月26日（含）~ 次年2月25日：第一学期（如 2026/8/26 → 2026-2027第一学期）
         * - 2月26日（含）~ 当年8月25日：第二学期（如 2026/2/26 → 2025-2026第二学期）
         */
        defaultTerm: function () {
            var d = new Date(); var y = d.getFullYear(); var m = d.getMonth() + 1; var day = d.getDate();
            // 第一学期开始：8月26日
            var term1Start = (m === 8 && day >= 26) || m >= 9;
            // 第二学期开始：2月26日
            var term2Start = (m === 2 && day >= 26) || (m >= 3 && m <= 7) || (m === 8 && day < 26);
            if (term1Start) {
                return y + '-' + (y + 1) + '第一学期';
            } else if (term2Start) {
                return (y - 1) + '-' + y + '第二学期';
            } else {
                // 1月1日 ~ 2月25日：仍属于上一学年的第二学期
                return (y - 1) + '-' + y + '第二学期';
            }
        },
        /**
         * 学期显示名：统一成「2026-2027学年第一学期」
         * 仅用于界面与文件展示，不改存储值（存储仍为 2026-2027第一学期，避免历史数据错位）
         */
        termLabel: function (term) {
            var s = String(term == null ? '' : term).trim();
            if (!s) return '';
            var m = s.match(/^(\d{4})\s*[-—–~]\s*(\d{4})\s*(?:学年(?:度)?)?\s*(第[一二]学期)$/);
            if (!m) return s;
            return m[1] + '-' + m[2] + '学年' + m[3];
        },
        /**
         * 从任意文本里提取学期，并归一成存储写法「2026-2027第一学期」。
         * 兼容：
         *   「2026-2027学年第一学期」「2026-2027 第一学期」「2026-2027学年度第一学期」
         *   「2026-2027第一学期全校课程表.xlsx」（导出文件名/工作表标题被误当学期的情况）
         * 认不出学年结构（学年必须相邻，如 2026-2027）时返回 ''。
         */
        canonicalTerm: function (raw) {
            var s = String(raw == null ? '' : raw).replace(/\u3000/g, ' ').trim();
            if (!s) return '';
            var m = /(20\d{2})\s*[-—–~至]\s*(20\d{2})\s*(?:学年|学年度)?\s*第\s*([一二12])\s*学期/.exec(s);
            if (!m) return '';
            var y1 = parseInt(m[1], 10), y2 = parseInt(m[2], 10);
            if (y2 !== y1 + 1) return '';
            /* 统一口径：必须带「学年」，与主系统一致（2026-2027学年第一学期） */
            return y1 + '-' + y2 + '学年第' + (m[3] === '二' || m[3] === '2' ? '二' : '一') + '学期';
        },
        /**
         * 是否像「文件名 / 整段标题」而不是学期。
         * 用于拦住「导入时把 xxx.xlsx 当成学期写进数据」这类污染：
         * 带扩展名、含路径分隔符、或长度明显超过学期名的，都判为不是学期。
         */
        looksLikeFileName: function (raw) {
            var s = String(raw == null ? '' : raw).replace(/\s+/g, '');
            if (!s) return false;
            if (/\.(xlsx?|xlsm|csv|docx?|pdf|json|zip|rar|txt|png|jpe?g)$/i.test(s)) return true;
            if (/[\\/]/.test(s)) return true;
            return s.length > 22;
        },
        /**
         * 学期值清洗：能识别就归一为「2026-2027第一学期」；识别不出但不像文件名的自定义写法原样保留；
         * 像文件名的返回 ''（调用方据此丢弃或退回当前学期）。
         */
        tidyTerm: function (raw) {
            var s = String(raw == null ? '' : raw).trim();
            if (!s) return '';
            var c = this.canonicalTerm(s);
            if (c) return c;
            return this.looksLikeFileName(s) ? '' : s;
        },
        /**
         * 学期写法归一：能识别就返回「2026-2027第一学期」，否则原样返回（排课/课程表页要用）
         */
        normalizeTerm: function (term) {
            var s = String(term == null ? '' : term).trim();
            if (!s) return '';
            return this.canonicalTerm(s) || s;
        },
        /**
         * 获取当前学年学期（从 localStorage 读取，未设置则返回空字符串）
         */
        /** [子系统] 学期写法归一：「2026-2027学年第一学期」与「2026-2027第一学期」视为同一学期 */
        normTerm: function (t) {
            return String(t == null ? '' : t).replace(/\s+/g, '').replace(/学年度|学年/g, '');
        },
        sameTerm: function (a, b) { return this.normTerm(a) === this.normTerm(b); },
        getCurrentTerm: function () {
            var t = Store.get(STORAGE_KEYS.CURRENT_TERM) || '';
            if (!t) return '';
            var all = [];
            try { all = this.listTerms() || []; } catch (e) { all = []; }
            for (var i = 0; i < all.length; i++) { if (all[i] === t) return t; }
            var nt = this.normTerm(t);
            for (var j = 0; j < all.length; j++) {
                if (this.normTerm(all[j]) === nt) {
                    try { Store.set(STORAGE_KEYS.CURRENT_TERM, all[j]); } catch (e) { }
                    return all[j];
                }
            }
            return t;
        },
        /**
         * 设置当前学年学期
         */
        setCurrentTerm: function (term) {
            // 归一写法并拦掉「文件名当学期」的脏值（导入链路上偶发），否则会把脏学期写进数据
            var t = this.tidyTerm(term);
            if (!t) return;
            Store.set(STORAGE_KEYS.CURRENT_TERM, t);
            // 镜像一份到 sessionStorage：外壳缓存（shell-cache.js）在 common.js 之前就要读学期，
            // 用来判断上一页缓存的外壳是否还能贴（学期变了就不贴，避免顶栏先闪旧学期）
            try { sessionStorage.setItem('sj_term_mirror', t); } catch (e) {}
        },
        /**
         * 生成默认学年学期列表（从学校开学学年起算，到 2100 学年）
         * 学校开学日：SCHOOL_START_DATE（默认 2024-09-20，对应 2024-2025 学年）
         * 按时间升序排列（旧学期在前）
         */
        defaultTerms: function () {
            var startYear = parseInt(SCHOOL_START_DATE.split('-')[0], 10);
            // 预置到 2100-2101 学年第二学期：远期学期也能直接在下拉里选到
            // （起始学年之前的学期不预置，需要时可用「学期管理」手动添加）
            var endYear = 2100;
            var terms = [];
            for (var sy = endYear; sy >= startYear; sy--) {
                terms.push(sy + '-' + (sy + 1) + '第一学期');
                terms.push(sy + '-' + (sy + 1) + '第二学期');
            }
            return terms;
        },
        /**
         * 学期排序键（按起始学年×10 + 学期序号，第一学期=1，第二学期=2）
         * 用于升序排序：旧学期在前，同年内第一学期在前
         */
        _termSortKey: function (t) {
            var m = /^(\d+)-(\d+)(?:学年(?:度)?)?第([一二])学期$/.exec(String(t || '').replace(/\s+/g, ''));
            if (!m) return -1;
            return parseInt(m[1], 10) * 10 + (m[3] === '一' ? 1 : 2);
        },
        /**
         * 获取可选学年学期列表
         * 合并：系统默认学期（从学校开学学年起）+ 用户手动添加的自定义学期 + 成绩数据中已使用的学期
         * 按时间升序排列（旧学期在前，同年内第一学期在前），去重
         */
        listTerms: function () {
            var self = this;
            var defaults = this.defaultTerms();
            var custom = Store.getJSON(STORAGE_KEYS.TERMS) || [];
            // 从所有实际业务数据中自动发现已使用的学期（保持学期列表与数据一致）
            var collectTerms = [];
            TERM_ISOLATION_KEYS.forEach(function (k) {
                var list = Store.getJSON(k) || [];
                if (!Array.isArray(list)) return;
                list.forEach(function (rec) {
                    if (rec && rec.term && collectTerms.indexOf(rec.term) < 0) {
                        collectTerms.push(rec.term);
                    }
                });
            });
            // 合并：默认学期 + 自定义学期 + 业务数据中出现的学期
            // 统一用规范写法去重（「2026-2027学年第一学期」与「2026-2027第一学期」算同一个），
            // 像文件名的脏值（导入时把 xxx.xlsx 当学期写进数据）直接丢弃，避免污染下拉。
            var all = [], seen = {};
            function push(t) {
                if (typeof t !== 'string' || !t) return;
                var c = self.canonicalTerm(t);
                if (!c) {
                    if (self.looksLikeFileName(t)) return;
                    c = t.trim();
                    if (!c) return;
                }
                var key = self.normTerm(c);
                if (!key || seen[key]) return;
                seen[key] = 1;
                all.push(c);
            }
            defaults.forEach(push);
            (Array.isArray(custom) ? custom : []).forEach(push);
            collectTerms.forEach(push);
            // 按时间升序排列：旧学期在前，同年内第一学期在前
            var keyFn = this._termSortKey;
            all.sort(function (a, b) { return keyFn(a) - keyFn(b); });
            return all;
        },
        /**
         * 判断某学期是否为系统默认学期（来自 defaultTerms）
         */
        isDefaultTerm: function (term) {
            return this.defaultTerms().indexOf(term) >= 0;
        },
        /**
         * 判断某学期是否为用户手动添加的自定义学期
         */
        isCustomTerm: function (term) {
            var custom = Store.getJSON(STORAGE_KEYS.TERMS) || [];
            return custom.indexOf(term) >= 0;
        },
        /**
         * 扫描某学期在各隔离业务表中的占用情况（供删除前明确提示占用面）
         * @returns {Array<{key:string,count:number,nested?:boolean}>} 有记录的表清单
         */
        termUsage: function (term) {
            var report = [];
            TERM_ISOLATION_KEYS.forEach(function (k) {
                var arr = Store.getJSON(k);
                if (!Array.isArray(arr)) return;
                var n = arr.filter(function (r) { return r && r.term === term; }).length;
                if (n > 0) report.push({ key: k, count: n });
            });
            TERM_NESTED_KEYS.forEach(function (k) {
                var obj = Store.getJSON(k);
                if (obj && typeof obj === 'object' && !Array.isArray(obj) &&
                    Object.prototype.hasOwnProperty.call(obj, term)) {
                    report.push({ key: k, count: 1, nested: true });
                }
            });
            return report;
        },
        /**
         * 判断某学期是否被业务数据占用（隔离表中有记录即视为占用）。
         * 嵌套标准/类别表的学期子键属于配置残留，不计入占用（删除时自动清理）。
         */
        isTermInUse: function (term) {
            return TERM_ISOLATION_KEYS.some(function (k) {
                var arr = Store.getJSON(k);
                if (!Array.isArray(arr)) return false;
                return arr.some(function (r) { return r && r.term === term; });
            });
        },
        /**
         * 新增自定义学期（已存在则返回 false）
         */
        addTerm: function (term) {
            term = this.tidyTerm(term);
            if (!term) return false;
            if (this.listTerms().indexOf(term) >= 0) return false;
            var custom = Store.getJSON(STORAGE_KEYS.TERMS) || [];
            custom.push(term);
            Store.setJSON(STORAGE_KEYS.TERMS, custom);
            return true;
        },
        /**
         * 删除自定义学期。
         * 占用口径：隔离业务表（成绩/名册/收费/工资/考勤/考核/排课等）仍有该学期记录时，
         * 拒绝删除（历史业务数据不随删学期自动清除，是否级联清理属业务口径，待裁定）；
         * 无业务记录时：从自定义列表摘除，并清理嵌套标准/类别表中的该学期子键（配置残留）。
         */
        removeTerm: function (term) {
            // 有业务数据的学期不允许删除
            if (this.isTermInUse(term)) return false;
            var custom = Store.getJSON(STORAGE_KEYS.TERMS) || [];
            var idx = custom.indexOf(term);
            if (idx < 0) return false;
            custom.splice(idx, 1);
            Store.setJSON(STORAGE_KEYS.TERMS, custom);
            // 清理嵌套 {学期:{...}} 配置表中该学期的子键
            TERM_NESTED_KEYS.forEach(function (k) {
                var obj = Store.getJSON(k);
                if (obj && typeof obj === 'object' && !Array.isArray(obj) &&
                    Object.prototype.hasOwnProperty.call(obj, term)) {
                    delete obj[term];
                    Store.setJSON(k, obj);
                }
            });
            // 如果删除的恰好是当前学期，清空当前学期与会话内手动覆盖
            if (this.getCurrentTerm() === term) {
                Store.remove(STORAGE_KEYS.CURRENT_TERM);
            }
            try {
                sessionStorage.removeItem('sj_manual_term');
                sessionStorage.removeItem('sj_manual_term_date');
            } catch (e) {}
            return true;
        },
        /**
         * 压缩照片（canvas 缩放 + JPEG 降质），避免 localStorage 配额超限
         * @param {string} dataUrl 原始 base64 dataUrl
         * @param {number} maxWidth 最大宽度（默认300）
         * @param {number} quality JPEG 质量 0-1（默认0.7）
         * @returns {string} 压缩后的 base64 dataUrl
         */
        compressPhoto: function (dataUrl, maxWidth, quality) {
            maxWidth = maxWidth || 300;
            quality = quality || 0.7;
            try {
                var img = new Image();
                img.src = dataUrl;
                // 同步处理：如果图片已加载完成直接处理，否则返回原图
                if (!img.complete || img.width === 0) return dataUrl;
                var w = img.width, h = img.height;
                if (w > maxWidth) { h = Math.round(h * maxWidth / w); w = maxWidth; }
                var canvas = document.createElement('canvas');
                canvas.width = w; canvas.height = h;
                var ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                return canvas.toDataURL('image/jpeg', quality);
            } catch (e) {
                return dataUrl;
            }
        },
        /**
         * 异步压缩照片（确保图片加载完成后再压缩）
         * @param {string} dataUrl 原始 base64 dataUrl
         * @param {number} maxWidth 最大宽度（默认300）
         * @param {number} quality JPEG 质量 0-1（默认0.7）
         * @param {function} callback 回调函数，接收压缩后的 dataUrl
         */
        compressPhotoAsync: function (dataUrl, maxWidth, quality, callback) {
            maxWidth = maxWidth || 300;
            quality = quality || 0.7;
            var img = new Image();
            img.onload = function () {
                try {
                    var w = img.width, h = img.height;
                    if (w > maxWidth) { h = Math.round(h * maxWidth / w); w = maxWidth; }
                    var canvas = document.createElement('canvas');
                    canvas.width = w; canvas.height = h;
                    var ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, w, h);
                    callback(canvas.toDataURL('image/jpeg', quality));
                } catch (e) {
                    callback(dataUrl);
                }
            };
            img.onerror = function () { callback(dataUrl); };
            img.src = dataUrl;
        },

        /**
         * 计算两个姓名的相似度（0~1）
         * 基于编辑距离，同音字/形近字互换惩罚减半
         * @param {string} a 姓名A
         * @param {string} b 姓名B
         * @returns {number} 0~1，越大越相似
         */
        nameSimilarity: function (a, b) {
            a = (a || '').trim();
            b = (b || '').trim();
            if (!a || !b) return 0;
            if (a === b) return 1;
            var dist = _levenshtein(a, b);
            var maxLen = Math.max(a.length, b.length);
            var sim = 1 - dist / maxLen;
            // 长度相同且只差一个字（含易混字）时，相似度保底 0.7，保证能进入候选
            if (a.length === b.length && dist <= 1.5) {
                sim = Math.max(sim, 0.7);
            }
            return Math.max(0, Math.min(1, sim));
        },

        /**
         * 从列表中找出与目标姓名最相似的若干项（用于导入时精确匹配失败后的可能性提示）
         * @param {string} name 目标姓名
         * @param {Array} list 候选列表
         * @param {Object} [options] { threshold: 0.5, topN: 5, nameGetter: fn }
         * @returns {Array<{item:*, name:string, similarity:number}>} 按相似度降序
         */
        findSimilarNames: function (name, list, options) {
            options = options || {};
            var threshold = options.threshold || 0.5;
            var topN = options.topN || 5;
            var nameGetter = options.nameGetter || function (item) { return item.name || item; };
            var results = [];
            for (var i = 0; i < list.length; i++) {
                var item = list[i];
                var n = nameGetter(item);
                if (!n) continue;
                var sim = this.nameSimilarity(name, n);
                if (sim >= threshold) {
                    results.push({ item: item, name: n, similarity: sim });
                }
            }
            results.sort(function (x, y) { return y.similarity - x.similarity; });
            return results.slice(0, topN);
        }
    };

    /* ========== 7. 数据访问层（CRUD 统一封装） ========== */
    var _backupTimer = null;
    /* [SJ_PERF2] 学期筛选结果记忆：以「整表解析对象」身份为键（WeakMap）。
       数据写入后 getJSON 会重新解析出新对象，旧索引随之失效并由 GC 回收，无需手工清理；
       返回数组为副本，页面就地修改不会污染缓存。 */
    var _termIdx = (typeof WeakMap === 'function') ? new WeakMap() : null;
    function _termIndex(all) {
        if (!_termIdx) return {};
        var m = _termIdx.get(all);
        if (!m) { m = {}; _termIdx.set(all, m); }
        return m;
    }
    var Dao = {
        list: function (key) {
            var arr = Store.getJSON(key) || [];
            if (!Array.isArray(arr)) arr = [];
            // 解析结果来自 getJSON 缓存：返回浅拷贝，页面就地 push/splice 不会污染缓存，排序也不会改动缓存顺序
            arr = arr.slice();
            // 教职工统一排序：学校领导→中文→缅文→佤→后勤
            if (key === STORAGE_KEYS.TEACHERS) return arr.sort(Utils.compareStaff);
            return arr;
        },
        /**
         * 按学期过滤数据（每条记录需有 term 字段）
         * @param {string} key  存储键
         * @param {string} term 学年学期，为空则返回空数组
         */
        listByTerm: function (key, term) {
            var all = Store.getJSON(key) || [];
            if (!term) return [];
            /* [子系统] 学期可能带/不带「学年」，按归一值比较，否则整页查不到数据 */
            var nt = Utils.normTerm(term);
            var idx = _termIndex(all);
            var arr = idx[nt];
            if (!arr) {
                arr = all.filter(function (x) { return Utils.normTerm(x && x.term) === nt; });
                idx[nt] = arr;
            }
            // 教职工统一排序：学校领导→中文→缅文→佤→后勤
            if (key === STORAGE_KEYS.TEACHERS) {
                var sk = '~' + nt, sorted = idx[sk];
                if (!sorted) { sorted = arr.slice().sort(Utils.compareStaff); idx[sk] = sorted; }
                return sorted.slice();
            }
            return arr.slice();
        },

        /**
         * 获取学期内"可参加考核"的教师列表
         * 规则：任教类别优先（后勤/校领导排除），其余按职务/职称判断；部门一律不参与；未离职
         * @param {string} term 学年学期
         * @returns {Array}
         */
        listTeachersForEval: function (term) {
            var all = Store.getJSON(STORAGE_KEYS.TEACHERS) || [];
            // 有任课（含校领导代课）的教师一律计入考核，不受职务关键词排除
            var courseTids = {};
            (Store.getJSON(STORAGE_KEYS.COURSES) || []).forEach(function (c) {
                if (c && c.teacherId && (!c.term || c.term === term)) courseTids[c.teacherId] = 1;
            });
            return all.filter(function (t) {
                if (t.term !== term) return false;
                if (t.resign) return false;
                // 任教类别是唯一权威口径：标了后勤才排除，标了中文/佤文/缅英文/校领导一律计入
                var cat = Utils.staffCatValue(t);
                if (/后勤/.test(cat)) return false;
                if (courseTids[t.id]) return true;
                // 独立部署时若无课程/排课数据，名册中标注“任课/代课/科任”的也计入
                if (/任课|代课|科任/.test([Utils.positionText(t), t.jobTitle || '', t.remark || ''].join(' '))) return true;
                if (/校领导/.test(cat)) return false;
                // 任教类别为空时，才按职务/职称判断（部门一律不参与，「财务·超市」不等于后勤）
                if (Utils.isTeachingStaff(t)) {
                    // 校长/副校长/校务等纯管理岗不参加教师考核
                    var mgmt = [Utils.positionText(t), t.jobTitle || ''].join(' ').replace(/副?班主任/g, '');
                    if (/校长|园长|书记|董事|理事长|院长|校务|总管/.test(mgmt)) return false;
                    return true;
                }
                return false;
            }).sort(Utils.compareStaff);
        },
        save: function (key, arr) {
            var oldArr = Store.getJSON(key);
            var oldLen = Array.isArray(oldArr) ? oldArr.length : 0;
            var newLen = Array.isArray(arr) ? arr.length : 0;
            var dataRemoved = newLen < oldLen; // 有数据被移除（无论是 Dao.remove 还是 filter-save 模式）
            Store.setJSON(key, arr);
            // 自动备份（防抖：5秒内多次保存只备份一次，避免频繁写入）
            if (key !== BACKUP_KEY && key !== STORAGE_KEYS.LOGIN_FLAG && key !== STORAGE_KEYS.LOGIN_USER) {
                Store.set(DATA_MTIME_KEY, new Date().toISOString()); // 记录业务数据最后修改时间，供备份新旧比对
                if (_backupTimer) clearTimeout(_backupTimer);
                _backupTimer = setTimeout(function () {
                    if (global.SJ && global.SJ.DataBackup) {
                        global.SJ.DataBackup.autoBackup();
                    }
                    _backupTimer = null;
                }, 5000);
                // 数据被移除时立即同步磁盘备份（绕过防抖），
                // 防止应用快速关闭 → backup.json 还是旧的 → 下次启动已删数据复活
                if (dataRemoved && global.SJ && global.SJ.DataBackup && global.SJ.DataBackup.autoBackupToDisk) {
                    global.SJ.DataBackup.autoBackupToDisk();
                }
            }
        },
        add: function (key, item) {
            var arr = this.list(key);
            arr.push(item);
            this.save(key, arr);
        },
        update: function (key, id, newItem) {
            var arr = this.list(key);
            for (var i = 0; i < arr.length; i++) {
                if (arr[i].id === id) {
                    newItem.id = id;
                    arr[i] = newItem;
                    this.save(key, arr);
                    return true;
                }
            }
            return false;
        },
        /**
         * 合并（patch）语义：读取旧记录 → 浅合并 patchObj → 写回。
         * 旧记录上未被 patchObj 覆盖的字段原样保留；仅 id 强制回填。
         * 注意：Dao.update 仍是整条替换语义（有调用点依赖），未改动；
         *       只改部分字段（如只改分数）的调用点应改用本方法，避免静默丢字段。
         * @param {string} key     存储键
         * @param {string} id       记录 id
         * @param {object} patchObj 待合并的部分字段对象
         * @returns {boolean} 是否命中并写回
         */
        patch: function (key, id, patchObj) {
            var arr = this.list(key);
            for (var i = 0; i < arr.length; i++) {
                if (arr[i].id === id) {
                    var merged = Object.assign({}, arr[i], patchObj || {}, { id: id });
                    arr[i] = merged;
                    this.save(key, arr);
                    return true;
                }
            }
            return false;
        },
        remove: function (key, id) {
            var arr = this.list(key);
            var filtered = arr.filter(function (x) { return x.id !== id; });
            if (filtered.length === arr.length) return false;
            this.save(key, filtered); // Dao.save 内已自动检测数据量减少并立即同步磁盘备份
            return true;
        },
        batchRemove: function (key, ids) {
            var arr = this.list(key);
            var filtered = arr.filter(function (x) { return ids.indexOf(x.id) === -1; });
            var removed = arr.length - filtered.length;
            if (removed === 0) return 0;
            this.save(key, filtered); // Dao.save 内已自动检测数据量减少并立即同步磁盘备份
            return removed;
        },
        /**
         * 删除学生/教职工时，级联清理其关联数据，避免留下"孤儿记录"影响导出/导入。
         * 学期隔离表（成绩/德育/违纪/伙食费/综合收费/课程/批改/考勤/考核/工资/监考/住宿等）：
         *   传 term 只清该学期关联；传 null（彻底移除）跨学期全清。
         * 终身数据（校卡/工作证/履历）：默认随删除一并清除（CASCADE_POLICY 开关可关）；
         *   开关关闭时维持原口径——仅彻底移除（term=null）时清理。
         * 监考 teachers[]：摘除已删教师 id，数组清空后删除空壳记录。
         * 课表：保留课节，仅清除该教师的任课引用。
         * @param {'student'|'teacher'} type 人员类型
         * @param {Array} ids 人员 id 列表
         * @param {string|null} term 当前学期；传 null = 彻底移出系统（跨学期全清）；传具体学期 = 只清该学期关联数据
         */
        cascadeRemovePeople: function (type, ids, term) {
            if (!ids || !ids.length) return;
            var idMap = {};
            ids.forEach(function (id) { if (id != null) idMap[String(id)] = true; });
            var isPurgeAll = (term == null);  // 无学期 = 彻底移出系统

            function dropByTerm(key, idField) {
                var all = Store.getJSON(key);
                if (!Array.isArray(all)) return;
                var kept = all.filter(function (r) {
                    if (!r || !idMap[String(r[idField])]) return true;
                    return !isPurgeAll && r.term !== term;
                });
                if (kept.length !== all.length) Store.setJSON(key, kept);
            }
            function dropAll(key, idField) {
                var all = Store.getJSON(key);
                if (!Array.isArray(all)) return;
                var kept = all.filter(function (r) { return !(r && idMap[String(r[idField])]); });
                if (kept.length !== all.length) Store.setJSON(key, kept);
            }

            if (type === 'student') {
                dropByTerm(STORAGE_KEYS.SCORES, 'studentId');
                dropByTerm(STORAGE_KEYS.MORAL_RECORDS, 'studentId');
                dropByTerm(STORAGE_KEYS.DISCIPLINE_HANDLINGS, 'studentId');
                dropByTerm(STORAGE_KEYS.MEAL_FEES, 'studentId');
                dropByTerm(STORAGE_KEYS.FEES, 'studentId');
                dropByTerm(STORAGE_KEYS.DORM_BEDS, 'studentId');
                // 现行 v1 住宿名单（Store 直写键；旧键 sj_dorm_beds 仍保留级联）
                if (CASCADE_POLICY.purgeStudentDormStay) dropByTerm(DORM_STAY_V1_KEY, 'studentId');
                // 校卡（终身数据；开关关闭时维持原口径：仅彻底移除时清理）
                if (CASCADE_POLICY.purgeStudentCards) dropAll(STORAGE_KEYS.CARDS, 'studentId');
                else if (isPurgeAll) dropAll(STORAGE_KEYS.CARDS, 'studentId');
                // 伙食费类别覆盖：{学期:{学生id:类别key}}，删除该学期下对应学生的键
                var cats = Store.getJSON(STORAGE_KEYS.MEAL_FEE_CATS);
                if (cats && typeof cats === 'object' && cats[term] && typeof cats[term] === 'object') {
                    var catChanged = false;
                    Object.keys(idMap).forEach(function (id) {
                        if (Object.prototype.hasOwnProperty.call(cats[term], id)) {
                            delete cats[term][id];
                            catChanged = true;
                        }
                    });
                    if (catChanged) Store.setJSON(STORAGE_KEYS.MEAL_FEE_CATS, cats);
                }
            } else if (type === 'teacher') {
                dropByTerm(STORAGE_KEYS.COURSES, 'teacherId');
                // 批改任务 / 考勤 / 考核记录 / 工资条（按学期隔离；彻底移除跨学期全清）
                if (CASCADE_POLICY.purgeTeacherGradingTasks) dropByTerm(STORAGE_KEYS.GRADING_TASKS, 'teacherId');
                if (CASCADE_POLICY.purgeTeacherAttendance) dropByTerm(STORAGE_KEYS.TEACHER_ATTENDANCE, 'teacherId');
                if (CASCADE_POLICY.purgeTeacherEvalRecords) dropByTerm(STORAGE_KEYS.TEACHER_EVAL_RECORDS, 'teacherId');
                if (CASCADE_POLICY.purgeTeacherPayroll) dropByTerm(STORAGE_KEYS.PAYROLL, 'teacherId');
                // 监考安排：teachers[] 数组摘除已删教师 id；摘除后数组为空则删除空壳记录
                if (CASCADE_POLICY.purgeTeacherInvigilation) {
                    var inv = Store.getJSON(STORAGE_KEYS.INVIGILATION);
                    if (Array.isArray(inv)) {
                        var invChanged = false;
                        var invKept = inv.filter(function (r) {
                            if (!r) return false;
                            if (!Array.isArray(r.teachers)) return true;
                            if (!isPurgeAll && r.term !== term) return true;
                            var before = r.teachers.length;
                            r.teachers = r.teachers.filter(function (tid) { return !idMap[String(tid)]; });
                            if (r.teachers.length !== before) invChanged = true;
                            if (r.teachers.length === 0) { invChanged = true; return false; }
                            return true;
                        });
                        if (invChanged) Store.setJSON(STORAGE_KEYS.INVIGILATION, invKept);
                    }
                }
                // 工作证（终身数据；开关关闭时维持原口径：仅彻底移除时清理）
                if (CASCADE_POLICY.purgeTeacherWorkCards) dropAll(STORAGE_KEYS.WORK_CARDS, 'teacherId');
                else if (isPurgeAll) dropAll(STORAGE_KEYS.WORK_CARDS, 'teacherId');
                // 课表保留课节，清除该教师的任课引用，避免导出出现无效教师
                var timetable = Store.getJSON(STORAGE_KEYS.SCHEDULE_TIMETABLE);
                if (Array.isArray(timetable)) {
                    var ttChanged = false;
                    timetable.forEach(function (r) {
                        if (r && r.term === term && idMap[String(r.teacherId)]) {
                            r.teacherId = '';
                            r.isSelfStudy = true;
                            ttChanged = true;
                        }
                    });
                    if (ttChanged) Store.setJSON(STORAGE_KEYS.SCHEDULE_TIMETABLE, timetable);
                }
                // 班级班主任引用：清除已删教师的班主任分配，避免名册/班主任管理/教师考核仍显示已删教师
                var delNames = {};
                (Store.getJSON(STORAGE_KEYS.TEACHERS) || []).forEach(function (t) {
                    if (t && idMap[String(t.id)] && t.name) delNames[String(t.name).trim()] = true;
                });
                var allCls = Store.getJSON(STORAGE_KEYS.CLASSES);
                if (Array.isArray(allCls)) {
                    var clsChanged = false;
                    allCls.forEach(function (c) {
                        if (!c) return;
                        var byId = c.headTeacherId && idMap[String(c.headTeacherId)];
                        var byName = c.headTeacher && delNames[String(c.headTeacher).trim()];
                        if (byId || byName) {
                            c.headTeacher = '';
                            c.headTeacherId = '';
                            clsChanged = true;
                        }
                    });
                    if (clsChanged) Store.setJSON(STORAGE_KEYS.CLASSES, allCls);
                }
            }
            // 履历：ownerType=student/teacher + ownerId（终身数据；按类型开关，
            // 开关关闭时维持原口径：仅彻底移除时清理）
            var resumeSwitch = type === 'teacher' ? CASCADE_POLICY.purgeTeacherResumes : CASCADE_POLICY.purgeStudentResumes;
            if (isPurgeAll || resumeSwitch) {
                var resumes = Store.getJSON(STORAGE_KEYS.RESUMES);
                if (Array.isArray(resumes)) {
                    var keptResumes = resumes.filter(function (r) {
                        return !(r && r.ownerType === type && idMap[String(r.ownerId)]);
                    });
                    if (keptResumes.length !== resumes.length) Store.setJSON(STORAGE_KEYS.RESUMES, keptResumes);
                }
            }
        }
    };

    /* ========== 8. 暴露到全局 ========== */
    function onReady(cb) {
        // 先完成存储层初始化（IndexedDB 打开 + 全量载入内存 + localStorage 存量迁移），
        // 之后所有 Store/Dao 读写才指向大容量存储；不支持 IDB 时自动回退 localStorage。
        Store.initAsync().then(function () {
            // Electron 环境：启动时优先从根目录 backup.json 自动载入（覆盖当前存储）
            // 注意：必须在 initDefaultData/migrateSchema 之前载入，否则默认数据会覆盖磁盘备份
            // 性能：同一应用会话内只载入一次，避免每次点菜单都全量读盘+解析+回写的卡顿。
            if (ENV.isElectron && global.SJ && global.SJ.DataBackup &&
                !sessionStorage.getItem('sj_disk_restored')) {
                var _diskLoaded = global.SJ.DataBackup.loadFromDisk();
                // 仅在确实载入成功后置标记；backup.json 尚不存在时允许后续页面再试
                if (_diskLoaded) sessionStorage.setItem('sj_disk_restored', '1');
            }
            initDefaultData();
            migrateSchema();
            cb && cb();
        });
    }

    /* ========== 8. 数据备份与恢复模块 ========== */
    var BACKUP_KEY = 'sj_auto_backup';
    var BACKUP_MAX = 5; // 最多保留5份自动备份

    // Electron 环境下用于读写本地磁盘备份的 Node 模块（懒加载，仅在 Electron 下可用）
    var _nodeFs = null, _nodePath = null;
    function _getNodeModules() {
        if (!ENV.isElectron) return null;
        try {
            if (!_nodeFs) {
                _nodeFs = (typeof global !== 'undefined' && global.require) ? global.require('fs') : require('fs');
                _nodePath = (typeof global !== 'undefined' && global.require) ? global.require('path') : require('path');
            }
            return { fs: _nodeFs, path: _nodePath };
        } catch (e) {
            console.warn('[DataBackup] Node 模块加载失败，磁盘备份不可用:', e);
            return null;
        }
    }

    /**
     * 获取磁盘备份文件路径（项目根目录 / exe 所在目录下的 backup.json）
     * - 开发模式：index.html 所在目录，即项目根目录
     * - 打包后：exe 所在目录
     */
    function _getBackupFilePath() {
        // 安全桥环境：路径由 preload 计算，避免渲染进程直接访问路径/进程信息
        if (global.NativeBridge && typeof global.NativeBridge.getBackupPath === 'function') {
            try { return global.NativeBridge.getBackupPath(); } catch (e) { /* fallthrough */ }
        }
        var mods = _getNodeModules();
        if (!mods) return null;
        try {
            // 优先用 process.execPath 定位 exe 所在目录（打包后最直观）
            if (typeof process !== 'undefined' && process.execPath) {
                return mods.path.join(mods.path.dirname(process.execPath), 'backup.json');
            }
            // 回退：用 index.html 路径推导
            var loc = window.location.pathname.replace(/^\//, '');
            var rootDir = mods.path.dirname(decodeURIComponent(loc));
            return mods.path.join(rootDir, 'backup.json');
        } catch (e) {
            console.warn('[DataBackup] 获取备份路径失败:', e);
            return null;
        }
    }

    /** 读取备份文本：优先安全桥，回退旧版 Node */
    function _readTextFileSync(p) {
        if (global.NativeBridge && typeof global.NativeBridge.readTextFile === 'function') {
            try { return global.NativeBridge.readTextFile(p); } catch (e) { return null; }
        }
        var mods = _getNodeModules();
        if (!mods) return null;
        try {
            if (!mods.fs.existsSync(p)) return null;
            return mods.fs.readFileSync(p, 'utf8');
        } catch (e) { return null; }
    }

    /** 写入备份文本：优先安全桥，回退旧版 Node */
    function _writeTextFileSync(p, text) {
        if (global.NativeBridge && typeof global.NativeBridge.writeTextFile === 'function') {
            try { return !!global.NativeBridge.writeTextFile(p, text); } catch (e) { return false; }
        }
        var mods = _getNodeModules();
        if (!mods) return false;
        try { mods.fs.writeFileSync(p, text, 'utf8'); return true; } catch (e) { return false; }
    }

    /** 备份文件信息：优先安全桥，回退旧版 Node */
    function _fileInfoSync(p) {
        if (global.NativeBridge && typeof global.NativeBridge.fileInfo === 'function') {
            try { return global.NativeBridge.fileInfo(p); } catch (e) { return null; }
        }
        var mods = _getNodeModules();
        if (!mods) return null;
        try {
            if (!mods.fs.existsSync(p)) return { exists: false, size: 0, mtime: null };
            var st = mods.fs.statSync(p);
            return { exists: true, size: st.size, mtime: st.mtime ? st.mtime.toISOString() : null };
        } catch (e) { return null; }
    }

    /** 附件旁路包磁盘路径：与 backup.json 同目录的 backup-blobs.json（最新一份） */
    function _getBlobSidecarFilePath() {
        var main = _getBackupFilePath();
        if (!main) return null;
        if (global.NativeBridge && typeof global.NativeBridge.getBackupPath === 'function') {
            try {
                var dir = global.NativeBridge.getBackupDir ? global.NativeBridge.getBackupDir() : null;
                if (!dir) { var bp = global.NativeBridge.getBackupPath(); if (bp) dir = bp.replace(/[\\/][^\\/]*$/, ''); }
                if (dir) return dir + (/[\\/]$/.test(dir) ? '' : (dir.indexOf('\\') >= 0 ? '\\' : '/')) + 'backup-blobs.json';
            } catch (e) { /* fallthrough */ }
        }
        var mods = _getNodeModules();
        if (!mods) return null;
        try { return mods.path.join(mods.path.dirname(main), 'backup-blobs.json'); } catch (e) { return null; }
    }

    function _removeFileSync(p) {
        if (!p) return false;
        if (global.NativeBridge && typeof global.NativeBridge.removeFile === 'function') {
            try { return !!global.NativeBridge.removeFile(p); } catch (e) { return false; }
        }
        var mods = _getNodeModules();
        if (!mods) return false;
        try { if (mods.fs.existsSync(p)) mods.fs.unlinkSync(p); return true; } catch (e) { return false; }
    }

    function _blobToDataUrl(blob) {
        return new Promise(function (resolve, reject) {
            var r = new FileReader();
            r.onload = function () { resolve(r.result); };
            r.onerror = function () { reject(r.error || new Error('文件读取失败')); };
            r.readAsDataURL(blob);
        });
    }

    function _dataUrlToBlob(dataUrl, type, name) {
        var m = /^data:([^;]+);base64,(.*)$/.exec(String(dataUrl || ''));
        var mime = m ? m[1] : (type || 'application/octet-stream');
        var b64 = m ? m[2] : String(dataUrl || '');
        var bin = atob(b64);
        var arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        var blob = new Blob([arr], { type: mime });
        try { blob.name = name || ''; } catch (e) { /* 部分环境 name 只读 */ }
        return blob;
    }

    /* ===================================================================
     * 纯前端 ZIP 工具（store 不压缩 + CRC32）：不引外部库、不依赖 CDN，离线可用。
     * 仅用于备份打包：主 JSON + 附件包打成单个 zip；导入时按本地头/中央目录解析。
     * =================================================================== */
    var _crcTable = null;
    function _crc32Init() {
        if (_crcTable) return _crcTable;
        _crcTable = new Uint32Array(256);
        for (var n = 0; n < 256; n++) {
            var c = n;
            for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            _crcTable[n] = c >>> 0;
        }
        return _crcTable;
    }
    function _crc32Bytes(bytes) {
        var tbl = _crc32Init();
        var crc = 0xFFFFFFFF;
        for (var i = 0; i < bytes.length; i++) {
            crc = tbl[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    function _utf8Encode(str) {
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(str));
        var out = [];
        for (var i = 0; i < str.length; i++) {
            var code = str.charCodeAt(i);
            if (code < 0x80) out.push(code);
            else if (code < 0x800) { out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F)); }
            else { out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F)); }
        }
        return new Uint8Array(out);
    }
    function _utf8Decode(bytes) {
        if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
        var bin = Array.prototype.map.call(bytes, function (b) { return String.fromCharCode(b); }).join('');
        return decodeURIComponent(escape(bin));
    }
    function _zipDosDateTime(d) {
        d = d || new Date();
        var time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
        var date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
        return { time: time & 0xFFFF, date: date & 0xFFFF };
    }
    function _zipConcat(parts) {
        var total = 0;
        parts.forEach(function (p) { total += p.length; });
        var out = new Uint8Array(total);
        var o = 0;
        parts.forEach(function (p) { out.set(p, o); o += p.length; });
        return out;
    }
    /**
     * 构建 ZIP（store 方式，不压缩）。entries: [{name:string, data:Uint8Array}]
     * @returns {Uint8Array}
     */
    function _zipBuild(entries) {
        var localParts = [], centralParts = [];
        var localSize = 0;
        entries.forEach(function (entry) {
            var nameBytes = _utf8Encode(entry.name);
            var data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
            var crc = _crc32Bytes(data);
            var dos = _zipDosDateTime();
            var localOffset = localSize;

            var lh = new ArrayBuffer(30);
            var lv = new DataView(lh);
            lv.setUint32(0, 0x04034b50, true);
            lv.setUint16(4, 20, true);          // 解压所需版本
            lv.setUint16(6, 0x0800, true);      // UTF-8 文件名标志
            lv.setUint16(8, 0, true);           // 0 = store 不压缩
            lv.setUint16(10, dos.time, true);
            lv.setUint16(12, dos.date, true);
            lv.setUint32(14, crc, true);
            lv.setUint32(18, data.length, true); // 压缩后大小
            lv.setUint32(22, data.length, true); // 未压缩大小
            lv.setUint16(26, nameBytes.length, true);
            lv.setUint16(28, 0, true);           // extra 长度
            localParts.push(new Uint8Array(lh), nameBytes, data);
            localSize += 30 + nameBytes.length + data.length;

            var ch = new ArrayBuffer(46);
            var cv = new DataView(ch);
            cv.setUint32(0, 0x02014b50, true);
            cv.setUint16(4, 20, true);           // 制作版本
            cv.setUint16(6, 20, true);           // 解压所需版本
            cv.setUint16(8, 0x0800, true);
            cv.setUint16(10, 0, true);
            cv.setUint16(12, dos.time, true);
            cv.setUint16(14, dos.date, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, data.length, true);
            cv.setUint32(24, data.length, true);
            cv.setUint16(28, nameBytes.length, true);
            cv.setUint16(30, 0, true);           // extra
            cv.setUint16(32, 0, true);           // comment
            cv.setUint16(34, 0, true);           // 起始盘号
            cv.setUint16(36, 0, true);           // 内部属性
            cv.setUint32(38, 0, true);            // 外部属性
            cv.setUint32(42, localOffset, true);
            centralParts.push(new Uint8Array(ch), nameBytes);
        });

        var localBytes = _zipConcat(localParts);
        var centralBytes = _zipConcat(centralParts);
        var eocd = new ArrayBuffer(22);
        var ev = new DataView(eocd);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, entries.length, true);
        ev.setUint16(10, entries.length, true);
        ev.setUint32(12, centralBytes.length, true);
        ev.setUint32(16, localBytes.length, true);
        ev.setUint16(20, 0, true);
        return _zipConcat([localBytes, centralBytes, new Uint8Array(eocd)]);
    }
    /**
     * 解析 ZIP（store / deflate 均按本地头取数据，CRC32 复核）。
     * @returns {Array<{name:string,data:Uint8Array,crc32:number,crcOk:boolean,size:number,method:number}>}
     */
    function _zipParse(buf) {
        var bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
        var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        var eocd = -1;
        for (var i = bytes.length - 22; i >= 0; i--) {
            if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到 EOCD 记录）');
        var total = dv.getUint16(eocd + 10, true);
        var cdOffset = dv.getUint32(eocd + 16, true);
        var entries = [];
        var p = cdOffset;
        for (var n = 0; n < total; n++) {
            if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('zip 中央目录记录签名不符（第 ' + (n + 1) + ' 项）');
            var method = dv.getUint16(p + 10, true);
            var crc = dv.getUint32(p + 16, true);
            var compSize = dv.getUint32(p + 20, true);
            var nameLen = dv.getUint16(p + 28, true);
            var extraLen = dv.getUint16(p + 30, true);
            var commentLen = dv.getUint16(p + 32, true);
            var localOffset = dv.getUint32(p + 42, true);
            var name = _utf8Decode(bytes.subarray(p + 46, p + 46 + nameLen));
            var lh = localOffset;
            if (dv.getUint32(lh, true) !== 0x04034b50) throw new Error('zip 本地文件头签名不符：' + name);
            var lNameLen = dv.getUint16(lh + 26, true);
            var lExtraLen = dv.getUint16(lh + 28, true);
            var dataStart = lh + 30 + lNameLen + lExtraLen;
            var data = bytes.subarray(dataStart, dataStart + compSize).slice();
            var crcOk = _crc32Bytes(data) === crc;
            entries.push({ name: name, data: data, crc32: crc, crcOk: crcOk, size: compSize, method: method });
            p += 46 + nameLen + extraLen + commentLen;
        }
        return entries;
    }
    /** 附件旁路包文件名（与旧版分文件导出口径一致：本地时间戳） */
    function _blobSidecarName() {
        function pad(x) { return (x < 10 ? '0' : '') + x; }
        var d = new Date();
        var stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
            '-' + pad(d.getHours()) + '-' + pad(d.getMinutes()) + '-' + pad(d.getSeconds());
        return '师生管理系统附件包-' + stamp + '.json';
    }
    /** 打包 zip 文件名时间戳：YYYYMMDD-HHmm（本地时间） */
    function _bundleZipStamp() {
        function pad(x) { return (x < 10 ? '0' : '') + x; }
        var d = new Date();
        return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
    }

    /**
     * 附件二进制库（独立 IndexedDB：sj_blob_db / doc_blobs）。
     * 附件不进 JSON 主备份；备份走旁路附件包，恢复按 id 回写，遵守墓碑判定。
     */
    var BlobStore = {
        DB_NAME: BLOB_DB_NAME,
        STORE: BLOB_STORE_NAME,

        openDb: function () {
            return new Promise(function (resolve, reject) {
                if (!window.indexedDB) { reject(new Error('IndexedDB 不可用')); return; }
                var req = window.indexedDB.open(BLOB_DB_NAME, 1);
                req.onupgradeneeded = function () {
                    var db = req.result;
                    if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) {
                        db.createObjectStore(BLOB_STORE_NAME, { keyPath: 'id' });
                    }
                };
                req.onsuccess = function () { resolve(req.result); };
                req.onerror = function () { reject(req.error); };
            });
        },

        /** 列出全部附件记录：{id, blob, name, type, size} */
        listAll: function () {
            var self = this;
            return this.openDb().then(function (db) {
                return new Promise(function (resolve, reject) {
                    var tx = db.transaction(BLOB_STORE_NAME, 'readonly');
                    var q = tx.objectStore(BLOB_STORE_NAME).getAll();
                    q.onsuccess = function () {
                        resolve((q.result || []).map(function (rec) {
                            var b = rec.blob || {};
                            return { id: rec.id, blob: rec.blob, name: b.name || '', type: b.type || '', size: b.size || 0 };
                        }));
                    };
                    q.onerror = function () { reject(q.error); };
                });
            });
        },

        _pkgCache: null,   // 上次构建的附件包缓存：{ sig, pkg }

        /** 附件库指纹：只用 openKeyCursor 遍历主键（不读附件本体），判断缓存是否仍然有效 */
        _sig: function () {
            return this.openDb().then(function (db) {
                return new Promise(function (resolve) {
                    try {
                        var tx = db.transaction(BLOB_STORE_NAME, 'readonly');
                        var st = tx.objectStore(BLOB_STORE_NAME);
                        var req = (typeof st.openKeyCursor === 'function') ? st.openKeyCursor() : null;
                        if (!req) { resolve(''); return; }
                        var cnt = 0, h = 5381;
                        req.onsuccess = function () {
                            var cur = req.result;
                            if (!cur) { resolve(cnt + ':' + (h >>> 0)); return; }
                            var k = String(cur.key);
                            cnt++;
                            for (var i = 0; i < k.length; i++) { h = ((h * 33) ^ k.charCodeAt(i)) >>> 0; }
                            cur.continue();
                        };
                        req.onerror = function () { resolve(''); };
                    } catch (e) { resolve(''); }
                });
            }).catch(function () { return ''; });
        },

        /** 构建旁路附件包：{type,version,exportedAt,dbName,store,count,totalBytes,items:[{id,name,type,size,data}]}
         *  每次保存都会调用：附件没有增删时直接复用上次结果，避免反复把全部附件读成 base64 */
        buildPackage: async function () {
            var sig = '';
            try { sig = await this._sig(); } catch (e) { sig = ''; }
            if (sig && this._pkgCache && this._pkgCache.sig === sig) return this._pkgCache.pkg;
            var all = await this.listAll();
            // 元数据（文件名/大小）以档案表为准，Blob 对象本身在合成/迁移场景可能不带 name
            var metaMap = {};
            try {
                (Store.getJSON(STORAGE_KEYS.SCHOOL_DOCS_V1) || []).forEach(function (m) {
                    if (m && m.id) metaMap[m.id] = m;
                });
            } catch (e) { /* noop */ }
            var items = [];
            var totalBytes = 0;
            for (var i = 0; i < all.length; i++) {
                var rec = all[i];
                var m = metaMap[rec.id] || {};
                var data = await _blobToDataUrl(rec.blob);
                var size = m.size || rec.size || 0;
                totalBytes += size;
                items.push({ id: rec.id, name: m.name || rec.name, type: rec.type, size: size, data: data });
            }
            var pkg = {
                type: 'sj-blob-package', version: 1,
                exportedAt: new Date().toISOString(),
                dbName: BLOB_DB_NAME, store: BLOB_STORE_NAME,
                count: items.length, totalBytes: totalBytes, items: items
            };
            // 只在附件总量不大时缓存（≤8MB），避免常驻内存过高
            if (sig && totalBytes <= 8 * 1024 * 1024) this._pkgCache = { sig: sig, pkg: pkg };
            return pkg;
        },

        /** 主 JSON 内的附件清单（不含二进制）：条数/总字节/条目 id/name/type/size */
        manifestOf: function (pkg) {
            pkg = pkg || {};
            return {
                count: pkg.count || 0,
                totalBytes: pkg.totalBytes || 0,
                items: (pkg.items || []).map(function (x) {
                    return { id: x.id, name: x.name, type: x.type, size: x.size };
                })
            };
        },

        tombstones: function () { return Store.getJSON(BLOB_TOMBSTONE_KEY) || []; },

        markDeleted: function (id) {
            if (!id) return;
            var t = this.tombstones();
            if (t.indexOf(id) < 0) { t.push(id); Store.setJSON(BLOB_TOMBSTONE_KEY, t); }
        },

        /**
         * 按附件包回写 blob 库。
         * 墓碑判定：被标记删除的 id 不回填；库内已存在的记录不覆盖。
         * @returns {{restored:number, skippedTombstone:number, skippedExisting:number, items:Array}}
         */
        restorePackage: async function (pkg) {
            if (!pkg || !Array.isArray(pkg.items)) {
                return { restored: 0, skippedTombstone: 0, skippedExisting: 0, items: [] };
            }
            var self = this;
            var tombMap = {};
            this.tombstones().forEach(function (x) { tombMap[x] = true; });
            var db = await this.openDb();
            var restored = [], skippedTombstone = 0, skippedExisting = 0;

            for (var i = 0; i < pkg.items.length; i++) {
                var it = pkg.items[i];
                if (!it || !it.id) continue;
                if (tombMap[it.id]) { skippedTombstone++; continue; }
                var existing = await new Promise(function (res) {
                    try {
                        var tx = db.transaction(BLOB_STORE_NAME, 'readonly');
                        var q = tx.objectStore(BLOB_STORE_NAME).get(it.id);
                        q.onsuccess = function () { res(q.result); };
                        q.onerror = function () { res(null); };
                    } catch (e) { res(null); }
                });
                if (existing) { skippedExisting++; continue; }
                var blob = _dataUrlToBlob(it.data, it.type, it.name);
                await new Promise(function (res, rej) {
                    var tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
                    tx.objectStore(BLOB_STORE_NAME).put({ id: it.id, blob: blob });
                    tx.oncomplete = function () { res(); };
                    tx.onerror = function () { rej(tx.error); };
                });
                restored.push({ id: it.id, name: it.name, size: it.size });
            }

            // 成功恢复的 id 解除墓碑
            if (restored.length) {
                var restoredIds = {};
                restored.forEach(function (r) { restoredIds[r.id] = true; });
                Store.setJSON(BLOB_TOMBSTONE_KEY, self.tombstones().filter(function (x) { return !restoredIds[x]; }));
            }
            return { restored: restored.length, skippedTombstone: skippedTombstone, skippedExisting: skippedExisting, items: restored };
        },

        /** 删除单个附件：记墓碑 + 删本体（供页面删除路径接入） */
        remove: async function (id) {
            this.markDeleted(id);
            try {
                var db = await this.openDb();
                await new Promise(function (res) {
                    try {
                        var tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
                        tx.objectStore(BLOB_STORE_NAME)['delete'](id);
                        tx.oncomplete = function () { res(); };
                        tx.onerror = function () { res(); };
                    } catch (e) { res(); }
                });
            } catch (e) { /* 本体删除失败不阻塞墓碑记录 */ }
        },

        /** 清库：整库删除并清空墓碑（resetSystem/clearBusinessData 口径不变） */
        clearAll: function () {
            try {
                if (window.indexedDB && window.indexedDB.deleteDatabase) {
                    window.indexedDB.deleteDatabase(BLOB_DB_NAME);
                }
            } catch (e) { /* noop */ }
            Store.remove(BLOB_TOMBSTONE_KEY);
        }
    };

    var DataBackup = {
        /**
         * 自动备份（每次保存数据时触发，存储到 localStorage）
         * 若处于 Electron 环境，会同步落盘到根目录 backup.json
         */
        autoBackup: function () {
            try {
                // Electron：磁盘上的 backup.json 就是备份本体（另有每日/退出快照），直接走磁盘快速通道，
                // 不再先 _collectAllData()（整库 parse）再 stringify
                if (ENV.isElectron) { this.autoBackupToDisk(); return; }
                var allData = this._collectAllData();
                allData._backupTime = new Date().toISOString();
                allData._backupVersion = '2';
                // 浏览器：没有磁盘备份通道，保留最近 5 份在本地库
                var backups = Store.getJSON(BACKUP_KEY) || [];
                backups.unshift(allData);
                if (backups.length > BACKUP_MAX) backups = backups.slice(0, BACKUP_MAX);
                Store.setJSON(BACKUP_KEY, backups);
            } catch (e) {
                console.warn('[DataBackup] 自动备份失败:', e);
            }
        },

        /**
         * Electron 专用：将备份数据写入 backup.json；附件走旁路附件包 backup-blobs.json
         * 附件二进制不进主 JSON，主 JSON 仅附清单（条数/总字节/条目 id/name/type/size）。
         * @param {object} [allData] 已收集的完整数据；不传则由 _buildDiskBackupBody() 用原始文本快速拼接
         */
        autoBackupToDisk: async function (allData) {
            if (!ENV.isElectron) return false;
            var filePath = _getBackupFilePath();
            if (!filePath) return false;
            try {
                // 先汇总附件包（含清单），再写主 JSON；附件本体旁路落盘
                var pkg = null;
                try { pkg = await BlobStore.buildPackage(); } catch (e) { pkg = null; }
                var manifest = pkg ? BlobStore.manifestOf(pkg) : null;
                var side = _getBlobSidecarFilePath();
                var pkgCount = pkg ? pkg.count : 0;
                var pkgName = (pkg && pkg.count > 0 && side) ? side.split(/[\\/]/).pop() : '';
                var json;
                if (allData) {
                    // 兼容旧调用：调用方已收集好对象时照旧序列化
                    allData._diskBackupTime = new Date().toISOString();
                    allData._backupVersion = '2';
                    allData._blobManifest = manifest;
                    allData._blobPkgCount = pkgCount;
                    allData._blobPkgName = pkgName;
                    json = JSON.stringify(allData, null, 2);
                } else {
                    var tail = [];
                    tail.push('"_diskBackupTime":' + JSON.stringify(new Date().toISOString()));
                    tail.push('"_backupVersion":"2"');
                    if (manifest) tail.push('"_blobManifest":' + JSON.stringify(manifest));
                    tail.push('"_blobPkgCount":' + Number(pkgCount));
                    tail.push('"_blobPkgName":' + JSON.stringify(pkgName));
                    var body = this._buildDiskBackupBody();
                    json = '{' + (body ? body + ',' : '') + tail.join(',') + '}';
                    // 兜底校验：快速拼接结果必须能被标准 JSON 解析，否则回退到完整序列化，绝不把坏文件写进 backup.json
                    try {
                        JSON.parse(json);
                    } catch (eFast) {
                        console.warn('[DataBackup] 快速序列化校验未通过，回退完整序列化:', eFast && eFast.message);
                        var all2 = this._collectAllData();
                        all2._diskBackupTime = new Date().toISOString();
                        all2._backupVersion = '2';
                        all2._blobManifest = manifest;
                        all2._blobPkgCount = pkgCount;
                        all2._blobPkgName = pkgName;
                        json = JSON.stringify(all2, null, 2);
                    }
                }
                if (!_writeTextFileSync(filePath, json)) return false;

                if (pkg && side) {
                    if (pkg.count === 0) {
                        _removeFileSync(side);
                    } else {
                        if (pkg.totalBytes > BLOB_PACKAGE_MAX_BYTES) {
                            console.warn('[DataBackup] 附件包超过体积阈值（' + pkg.totalBytes + ' 字节 / 上限 ' +
                                BLOB_PACKAGE_MAX_BYTES + '），仍照常生成，未截断');
                        }
                        var sideJson = JSON.stringify(pkg);
                        _writeTextFileSync(side, sideJson);
                    }
                }
                return true;
            } catch (e) {
                console.warn('[DataBackup] 磁盘备份失败:', e);
                return false;
            }
        },

        /**
         * Electron 专用：启动时从根目录 backup.json 自动载入数据到 localStorage
         * @returns {boolean} 是否成功载入
         */
        loadFromDisk: function () {
            if (!ENV.isElectron) return false;
            var filePath = _getBackupFilePath();
            if (!filePath) return false;
            try {
                var json = _readTextFileSync(filePath);
                if (!json) {
                    return false;
                }
                var data = JSON.parse(json);
                if (!data || typeof data !== 'object') {
                    console.warn('[DataBackup] backup.json 格式无效');
                    return false;
                }
                // 增量恢复：仅当该 key 在存储中【从未写入】时才从 backup.json 恢复。
                // 注意：键存在但为空数组/空对象，属于用户主动删空的结果，不能再从旧备份
                // 把已删记录复活；只有键不存在/无值（从未录入）才回填。
                var restored = 0, skipped = 0;
                Object.keys(STORAGE_KEYS).forEach(function (k) {
                    if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                    if (data[k] === undefined || data[k] === null) return;
                    var raw = Store.get(STORAGE_KEYS[k]);
                    var neverEntered = (raw === null || raw === undefined || raw === '' || raw === 'null');
                    if (neverEntered) {
                        Store.setJSON(STORAGE_KEYS[k], data[k]);
                        restored++;
                    } else {
                        skipped++;
                    }
                });
                // 账号段合并恢复：本机已有账号/摘要优先，备份只补缺（旧备份无 _auth 段时跳过）
                this._mergeAuth(data._auth);
                // 结构版本过滤：磁盘备份若是旧结构（版本号低于当前），先回退版本标记，
                // onReady 随后执行的 migrateSchema 会把恢复出的旧数据迁移到最新结构，
                // 防止旧备份把"已开发调整掉的内容"带回来。
                // 无版本标记的历史备份按 LEGACY_BACKUP_SCHEMA_VERSION 处理（其后的迁移均幂等安全）。
                if (restored > 0) {
                    var diskBackupVer = data._schemaVersion !== undefined
                        ? String(data._schemaVersion)
                        : LEGACY_BACKUP_SCHEMA_VERSION;
                    var storedVer = Store.get(SCHEMA_VERSION_KEY) || '0';
                    if (parseInt(diskBackupVer, 10) < parseInt(storedVer, 10)) {
                        Store.set(SCHEMA_VERSION_KEY, diskBackupVer);
                    }
                }

                // 附件旁路包：清单有条目但附件包缺失时明确告警；存在则按 id 回写（遵守墓碑判定）
                var manifest = data._blobManifest;
                if (manifest && manifest.count > 0) {
                    var sidePath = _getBlobSidecarFilePath();
                    var sideJson = sidePath ? _readTextFileSync(sidePath) : null;
                    if (!sideJson) {
                        console.warn('[DataBackup] 主备份登记 ' + manifest.count +
                            ' 个附件，但附件包缺失，附件本体未恢复');
                    } else {
                        try {
                            var sidePkg = JSON.parse(sideJson);
                            BlobStore.restorePackage(sidePkg).then(function (br) {
                            }).catch(function (e) { console.warn('[DataBackup] 附件包恢复失败:', e); });
                        } catch (e2) { console.warn('[DataBackup] 附件包解析失败:', e2); }
                    }
                }
                return restored > 0;
            } catch (e) {
                console.warn('[DataBackup] 磁盘载入失败:', e);
                return false;
            }
        },

        /**
         * 获取磁盘备份信息（Electron 环境；非 Electron 返回 null）
         */
        getDiskBackupInfo: function () {
            if (!ENV.isElectron) return null;
            var filePath = _getBackupFilePath();
            if (!filePath) return null;
            try {
                var info = _fileInfoSync(filePath);
                if (!info || !info.exists) {
                    return { exists: false, path: filePath, time: null, size: 0 };
                }
                var json = _readTextFileSync(filePath);
                var time = null;
                try {
                    var data = JSON.parse(json || '{}');
                    time = data._diskBackupTime || data._backupTime || null;
                } catch (e) {}
                return {
                    exists: true,
                    path: filePath,
                    time: time,
                    size: info.size
                };
            } catch (e) {
                return { exists: false, path: filePath, time: null, size: 0, error: String(e) };
            }
        },

        /**
         * 计算一个备份值的记录条数（数组=长度；普通对象=键数；空值=0）
         */
        _recordCount: function (v) {
            if (v === null || v === undefined) return 0;
            if (Array.isArray(v)) return v.length;
            if (typeof v === 'object') return Object.keys(v).length;
            return 1;
        },

        /**
         * 生成备份键清单 _keyManifest：每个注册表键 + 白名单附加键的条数与中文名。
         * 供导入前后自检比对（selfCheck）；不含登录态键与 UI 偏好键。
         */
        _buildKeyManifest: function (data) {
            var manifest = {};
            Object.keys(STORAGE_KEYS).forEach(function (k) {
                if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                manifest[STORAGE_KEYS[k]] = { count: this._recordCount(data[k]), label: k };
            }.bind(this));
            BACKUP_EXTRA_KEYS.forEach(function (e) {
                manifest[e.key] = { count: this._recordCount(data[e.key]), label: e.label };
            }.bind(this));
            return manifest;
        },

        // ===== 账号段独立备份/合并（2026-12-22） =====
        // 账号表、密码摘要、记住账号、登录锁定随数据中心 backup.json 往返；
        // 不进业务注册表（学期隔离/人员级联删除/清库口径不受牵连）。
        // 密码仅存 SHA-256 摘要，不存明文；合并时本机已有摘要不被备份覆盖。
        _collectAuth: function () {
            var accounts = Store.getJSON('sj_accounts') || [];
            var pwd = {};
            Store.keys().forEach(function (k) {
                if (k.indexOf('sj_pwd_') === 0) { pwd[k.slice(8)] = Store.get(k) || ''; }
            });
            return {
                accounts: accounts,
                pwd: pwd,
                remember: Store.get('sj_remember_account') || '',
                lock: Store.getJSON('sj_login_lock') || {}
            };
        },
        _mergeAuth: function (auth) {
            if (!auth || typeof auth !== 'object') return;
            var local = Store.getJSON('sj_accounts') || [];
            var localNames = {};
            local.forEach(function (a) { if (a && a.username) localNames[a.username] = true; });
            (auth.accounts || []).forEach(function (a) {
                if (a && a.username && !localNames[a.username]) { local.push(a); localNames[a.username] = true; }
            });
            Store.setJSON('sj_accounts', local);
            Object.keys(auth.pwd || {}).forEach(function (u) {
                if (!u) return;
                var k = 'sj_pwd_' + u;
                if (!Store.get(k)) Store.set(k, auth.pwd[u]);
            });
            if (auth.remember && !Store.get('sj_remember_account')) Store.set('sj_remember_account', auth.remember);
            if (auth.lock && !Store.getJSON('sj_login_lock')) Store.setJSON('sj_login_lock', auth.lock);
        },

        /**
         * 快速组装磁盘备份的键值对片段（"K":值,...，不含最外层花括号）。
         * 不整库 JSON.parse → JSON.stringify：业务键直接取 Store 中未解析的原始 JSON 文本拼接，
         * 仅账号段等少量动态字段现场序列化。输出紧凑 JSON，体积比缩进格式小约三成，写入与下次启动解析都更快。
         * 口径与 _collectAllData 保持一致：跳过登录态键；空值/无效值写 null；附加白名单键一并带上。
         */
        _buildDiskBackupBody: function () {
            var parts = [];
            function pushRaw(k, raw) {
                var out = 'null';
                if (typeof raw === 'string' && raw !== '') {
                    var ch = raw.charAt(0), last = raw.charAt(raw.length - 1);
                    var ok = false;
                    if (ch === '[') ok = (last === ']');
                    else if (ch === '{') ok = (last === '}');
                    else if (ch === '"') ok = (raw.length > 1 && last === '"');
                    else if (ch === 't') ok = (raw === 'true');
                    else if (ch === 'f') ok = (raw === 'false');
                    else if (ch === 'n') ok = (raw === 'null');
                    else if (ch === '-' || (ch >= '0' && ch <= '9')) ok = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(raw);
                    if (ok) {
                        out = raw;
                    } else {
                        /* 业务键里存在非 JSON 原文（如历史页面直接 localStorage.setItem 写入的纯文本学期名）：
                           与旧口径 Store.getJSON() 一致——解析失败按 null 处理 */
                        try { out = JSON.stringify(JSON.parse(raw)); } catch (e1) { out = 'null'; }
                    }
                }
                parts.push(JSON.stringify(String(k)) + ':' + out);
            }
            Object.keys(STORAGE_KEYS).forEach(function (k) {
                if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                pushRaw(k, Store.get(STORAGE_KEYS[k]));
            });
            // F1: 备份附加白名单键（历史页面直写、未进注册表；按实际键名进 JSON）
            BACKUP_EXTRA_KEYS.forEach(function (e) {
                pushRaw(e.key, Store.get(e.key));
            });
            parts.push('"_schemaVersion":' + JSON.stringify(Store.get(SCHEMA_VERSION_KEY) || '0'));
            parts.push('"_currentTerm":' + JSON.stringify(Store.get(STORAGE_KEYS.CURRENT_TERM) || ''));
            parts.push('"_auth":' + JSON.stringify(this._collectAuth()));
            return parts.join(',');
        },

        /**
         * 收集所有数据
         */
        _collectAllData: function () {
            var data = {};
            Object.keys(STORAGE_KEYS).forEach(function (k) {
                var key = STORAGE_KEYS[k];
                // 跳过登录相关键
                if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                data[k] = Store.getJSON(key);
            });
            // F1: 备份附加白名单键（历史页面直写、未进注册表；按实际键名进 JSON）
            BACKUP_EXTRA_KEYS.forEach(function (e) {
                data[e.key] = Store.getJSON(e.key);
            });
            // 记录数据结构版本：导入旧备份时据此判断是否需要重跑结构迁移
            data._schemaVersion = Store.get(SCHEMA_VERSION_KEY) || '0';
            // 记录导出时所在学期：恢复备份后直接定位到该学期，避免"导入成功却看不到数据"
            data._currentTerm = Store.get(STORAGE_KEYS.CURRENT_TERM) || '';
            // F3: 键清单与条数（含白名单键），供导入前后自检
            data._keyManifest = this._buildKeyManifest(data);
            // 账号段随备份往返（独立于业务注册表，合并恢复）
            data._auth = this._collectAuth();
            return data;
        },

        /**
         * 手动导出全部数据为 JSON 文件；附件另出旁路附件包（附件二进制不进主 JSON）。
         * 主 JSON 同时写 _blobManifest / _blobPkgName / _blobPkgCount，供成对校验与 zip 拆分核对。
         * @returns {{ok:boolean, blobCount:number, blobPkgName:string, mainName:string}}
         */
        exportAll: async function () {
            var data = this._collectAllData();
            data._exportTime = new Date().toISOString();
            data._exportVersion = '2';
            data._appVersion = '1.0';

            // 汇总附件包与清单：主 JSON 只带清单，本体在旁路附件包
            var pkg = null;
            try { pkg = await BlobStore.buildPackage(); } catch (e) { pkg = null; }
            var pkgName = '';
            if (pkg) {
                data._blobManifest = BlobStore.manifestOf(pkg);
                pkgName = pkg.count > 0 ? _blobSidecarName() : '';
                data._blobPkgName = pkgName;
                data._blobPkgCount = pkg.count;
            } else {
                data._blobPkgName = '';
                data._blobPkgCount = 0;
            }

            var json = JSON.stringify(data, null, 2);
            var blob = new Blob([json], { type: 'application/json' });
            var fileName = '师生管理系统数据备份.json';

            FileSaver.save(blob, fileName);

            // 旁路附件包（有附件才产出）
            if (pkg && pkg.count > 0) {
                if (pkg.totalBytes > BLOB_PACKAGE_MAX_BYTES) {
                    SJ.Utils.alert('附件包体积 ' + Math.round(pkg.totalBytes / 1024 / 1024) +
                        ' MB，超过阈值 ' + Math.round(BLOB_PACKAGE_MAX_BYTES / 1024 / 1024) +
                        ' MB；仍照常生成，未截断，请注意备份文件体积。', 'warning');
                }
                var pkgBlob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' });
                FileSaver.save(pkgBlob, pkgName);
            }
            return { ok: true, blobCount: pkg ? pkg.count : 0, blobPkgName: pkgName, mainName: fileName };
        },

        /**
         * 一键打包（推荐）：主 JSON + 附件包打成单个 zip（store 方式 + CRC32，纯前端，无外部库/CDN）。
         * 文件名：师生管理系统数据备份-YYYYMMDD-HHmm.zip
         * @returns {Promise<{ok:boolean, fileName:string, mainName:string, pkgName:string, blobCount:number, entries:number}>}
         */
        exportBundleZip: async function () {
            var data = this._collectAllData();
            data._exportTime = new Date().toISOString();
            data._exportVersion = '2';
            data._appVersion = '1.0';

            var pkg = null;
            try { pkg = await BlobStore.buildPackage(); } catch (e) { pkg = null; }
            var pkgName = '';
            if (pkg) {
                data._blobManifest = BlobStore.manifestOf(pkg);
                pkgName = pkg.count > 0 ? _blobSidecarName() : '';
                data._blobPkgName = pkgName;
                data._blobPkgCount = pkg.count;
            } else {
                data._blobPkgName = '';
                data._blobPkgCount = 0;
            }

            var mainName = '师生管理系统数据备份.json';
            var entries = [{ name: mainName, data: _utf8Encode(JSON.stringify(data, null, 2)) }];
            if (pkg && pkg.count > 0) {
                entries.push({ name: pkgName, data: _utf8Encode(JSON.stringify(pkg, null, 2)) });
            }

            var zipName = '师生管理系统数据备份-' + _bundleZipStamp() + '.zip';
            var zipBytes = _zipBuild(entries);
            var zipBlob = new Blob([zipBytes], { type: 'application/zip' });
            await FileSaver.save(zipBlob, zipName);
            return { ok: true, fileName: zipName, mainName: mainName, pkgName: pkgName,
                blobCount: pkg ? pkg.count : 0, entries: entries.length };
        },

        /**
         * 解析一键打包产出的 zip：自动拆分主 JSON 与附件包，并核对 _blobPkgName 与包内文件名、CRC32。
         * @param {ArrayBuffer|Uint8Array} input zip 二进制
         * @returns {{mainText:string, mainName:string, blobPkg:object|null, pkgName:string,
         *            nameMatch:boolean, warnings:string[], entries:Array}}
         */
        parseBundleZip: function (input) {
            var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
            var parsed = _zipParse(bytes);
            var mainText = '', mainName = '', blobPkg = null, pkgName = '';
            var warnings = [];

            parsed.forEach(function (en) {
                var text = _utf8Decode(en.data);
                var obj = null;
                try { obj = JSON.parse(text); } catch (e) { obj = null; }
                if (obj && obj.type === 'sj-blob-package' && Array.isArray(obj.items)) {
                    blobPkg = obj;
                    pkgName = en.name;
                } else if (obj && typeof obj === 'object') {
                    mainText = text;
                    mainName = en.name;
                }
                if (!en.crcOk) warnings.push('zip 内文件「' + en.name + '」CRC32 校验不通过');
            });

            if (!mainText) throw new Error('zip 内未找到主数据 JSON');
            var mainObj = JSON.parse(mainText);
            var declaredPkgName = mainObj._blobPkgName || '';
            var nameMatch = true;
            if (declaredPkgName && blobPkg) {
                nameMatch = (declaredPkgName === pkgName);
                if (!nameMatch) {
                    warnings.push('主 JSON 登记的附件包名「' + declaredPkgName +
                        '」与 zip 内文件名「' + pkgName + '」不一致');
                }
            }
            if (mainObj._blobManifest && mainObj._blobManifest.count > 0 && !blobPkg) {
                warnings.push('zip 内未找到附件包（备份登记 ' + mainObj._blobManifest.count + ' 个附件）');
            }
            return {
                mainText: mainText, mainName: mainName, blobPkg: blobPkg, pkgName: pkgName,
                nameMatch: nameMatch, warnings: warnings,
                entries: parsed.map(function (e) { return { name: e.name, size: e.size, crcOk: e.crcOk }; })
            };
        },

        /**
         * 解析备份数据中的时间戳（自动备份/导出/磁盘备份任一标记）
         * @returns {number|null} 毫秒时间戳，无法解析返回 null
         */
        _backupTimeMs: function (data) {
            if (!data) return null;
            var t = data._backupTime || data._exportTime || data._diskBackupTime;
            if (!t) return null;
            var ms = Date.parse(t);
            return isNaN(ms) ? null : ms;
        },

        /**
         * 导入前预检：判断该备份是否属于"低版本、导入会触发旧结构清理"，需要强二次确认。
         * 仅 v3 迁移段会整体清除旧结构业务表（年级/班级/名册/成绩/履历/当前学期）；
         * v4 及以后迁移为字段修复/字典顺序调整，不做破坏性清表，不弹强确认。
         * @returns {{needsConfirm:boolean, backupVer:string, storedVer:string, destructive:boolean, cleanedKeys:Array}}
         */
        planLegacyImport: function (jsonString) {
            var data = typeof jsonString === 'string' ? JSON.parse(jsonString) : jsonString;
            var empty = { needsConfirm: false, backupVer: '0', storedVer: '0', destructive: false, cleanedKeys: [] };
            if (!data || typeof data !== 'object') return empty;
            var backupVer = data._schemaVersion !== undefined
                ? String(data._schemaVersion) : LEGACY_BACKUP_SCHEMA_VERSION;
            var storedVer = Store.get(SCHEMA_VERSION_KEY) || '0';
            var bv = parseInt(backupVer, 10) || 0;
            var sv = parseInt(storedVer, 10) || 0;
            var destructive = bv < 3;
            return {
                needsConfirm: bv < sv && destructive,
                backupVer: backupVer,
                storedVer: storedVer,
                destructive: destructive,
                cleanedKeys: destructive ? LEGACY_V3_CLEANUP_KEYS.map(function (e) {
                    return { key: e.key, label: e.label };
                }) : []
            };
        },

        /** 最近一次结构迁移实际清除的键（事后审计；未发生破坏性迁移时为空数组） */
        lastLegacyCleanup: function () { return _lastLegacyCleaned.slice(); },

        /**
         * 备份前后自检（F3，2026-12-05）：比对备份清单与本机当前存储，产出结构化差异报告。
         * @param {object} [data] 备份 JSON（含 _keyManifest）；不传则只盘点本机当前存储
         * @param {object} [opts]
         * @param {string[]} [opts.preserve]          保留键（账号/版本/学期/登录态/学校信息/UI 偏好），不计入残留
         * @param {string[]} [opts.preservePrefixes]  保留前缀（界面偏好键）
         * @returns {{restored:Array, skipped:Array, missing:Array, residual:Array,
         *            counts:object, summary:{restoredCount:number, missingCount:number, residualCount:number}}}
         *  - restored  备份中存在且非 null、可回写（或已回写）的键
         *  - skipped   备份显式为 null/undefined（合并模式下保留本地；覆盖模式下应被清掉）
         *  - missing   注册表/白名单中、备份里完全没有该键的
         *  - residual  本机仍有记录、但备份未提供的键（保留键除外）
         *  - counts    各键条数：{ key: { backup, local } }
         */
        selfCheck: function (data, opts) {
            opts = opts || {};
            var preserve = {};
            (opts.preserve || []).forEach(function (k) { preserve[k] = true; });
            var preservePrefixes = opts.preservePrefixes || [];

            function isPreserved(key) {
                if (preserve[key]) return true;
                return preservePrefixes.some(function (p) { return key.indexOf(p) === 0; });
            }

            var registryKeys = Object.keys(STORAGE_KEYS)
                .filter(function (k) { return k !== 'LOGIN_FLAG' && k !== 'LOGIN_USER'; })
                .map(function (k) { return STORAGE_KEYS[k]; });
            var extraKeys = BACKUP_EXTRA_KEYS.map(function (e) { return e.key; });
            var allKeys = registryKeys.concat(extraKeys);

            // 注册表键在备份 JSON 里按属性名存放（如 STUDENTS），这里做 实际键名 → 属性名 反向映射
            var propByKey = {};
            Object.keys(STORAGE_KEYS).forEach(function (k) { propByKey[STORAGE_KEYS[k]] = k; });

            var manifest = data && data._keyManifest ? data._keyManifest : null;
            var restored = [], skipped = [], missing = [], residual = [], counts = {};

            allKeys.forEach(function (key) {
                var prop = propByKey[key];
                var backupVal = data ? (prop ? data[prop] : data[key]) : undefined;
                var localVal = Store.getJSON(key);
                var backupCount = manifest && manifest[key]
                    ? manifest[key].count : this._recordCount(backupVal);
                var localCount = this._recordCount(localVal);
                counts[key] = { backup: backupCount, local: localCount };

                var inBackup = data ? Object.prototype.hasOwnProperty.call(data, prop || key) : false;
                var provided = inBackup && backupVal !== null && backupVal !== undefined;

                if (provided) {
                    restored.push(key);
                } else {
                    if (inBackup) skipped.push(key); else missing.push(key);
                    if (localCount > 0 && !isPreserved(key)) residual.push(key);
                }
            }.bind(this));

            return {
                restored: restored,
                skipped: skipped,
                missing: missing,
                residual: residual,
                counts: counts,
                summary: {
                    restoredCount: restored.length,
                    missingCount: missing.length + skipped.length,
                    residualCount: residual.length
                }
            };
        },

        /**
         * 从 JSON 数据恢复
         * 过滤机制：
         * 1) 只恢复当前系统仍存在的数据集（STORAGE_KEYS 内的键 + BACKUP_EXTRA_KEYS 白名单）；
         *    备份里已下架功能的旧键会被自动忽略，不会写回存储。
         * 2) 备份若是在旧结构上导出的（_schemaVersion 低于当前），先回退版本标记
         *    再重跑 migrateSchema，让旧数据补齐其后的全部结构迁移，
         *    避免"一导入就回到开发调整之前"。
         * 3) 新旧校验：备份时间早于当前数据最后修改时间时拒绝覆盖，防止旧备份回退新数据；
         *    opts.force = true 可跳过该校验（仅限内部/管理员确认后的强制恢复）。
         * 4) 导入口径 opts.mode：'replace'（默认）先清业务键再写入，备份缺失的键一并清掉；
         *    'merge' 走旧条件合并，本地旧值保留。导入结果含自检报告 report。
         */
        importAll: function (jsonString, opts) {
            try {
                var data = typeof jsonString === 'string' ? JSON.parse(jsonString) : jsonString;
                if (!data || typeof data !== 'object') {
                    SJ.Utils.alert('数据格式错误：不是有效的JSON对象', 'error');
                    return false;
                }

                // 新旧校验：旧于当前数据的备份默认拒绝覆盖
                if (!opts || !opts.force) {
                    var backupMs = this._backupTimeMs(data);
                    var currentMs = this._backupTimeMs({ _backupTime: Store.get(DATA_MTIME_KEY) });
                    if (backupMs && currentMs && backupMs < currentMs) {
                        SJ.Utils.alert('该备份时间（' + new Date(backupMs).toLocaleString('zh-CN') +
                            '）早于当前数据时间（' + new Date(currentMs).toLocaleString('zh-CN') +
                            '），导入会回退现有数据，已取消。', 'error');
                        return false;
                    }
                }

                // 旧版本破坏性迁移强确认兜底：入口已弹过二次确认（opts.legacyConfirmed）；
                // 未带该标记直接调用 importAll 时一律拒绝，禁止静默迁移清表。
                var plan = this.planLegacyImport(data);
                if (plan.needsConfirm && !(opts && opts.legacyConfirmed)) {
                    SJ.Utils.alert('该备份为旧版本（v' + plan.backupVer + '），导入将重建结构并清除旧结构数据；' +
                        '需在导入入口完成二次确认后才能继续，本次已取消，未写入数据。', 'warning');
                    return false;
                }

                // 附件成对校验（第 6 节）：主备份登记了附件但未提供附件包时，默认阻断，
                // 不写任何业务数据；入口弹窗由用户确认后带 opts.blobConfirmed 再次调用才继续。
                var manifest = data._blobManifest;
                var blobPkg = opts && opts.blobPackage
                    ? (typeof opts.blobPackage === 'string' ? JSON.parse(opts.blobPackage) : opts.blobPackage)
                    : null;
                var missingBlobs = (manifest && manifest.count > 0 && !blobPkg) ? manifest.count : 0;
                if (missingBlobs > 0 && !(opts && opts.blobConfirmed)) {
                    return { blocked: 'missingBlobs', missingBlobs: missingBlobs, manifest: manifest };
                }

                // 导入口径 opts.mode（F2，2026-12-05）：
                //  - 'replace'（默认，全量覆盖）：先清空注册表业务键 + 白名单业务键，再写入备份；
                //    备份里没有的注册表键必须被清掉，不允许残留本地旧数据。
                //  - 'merge'（旧行为）：条件合并，仅在备份非 null 时覆盖，本地旧值保留。
                var mode = (opts && opts.mode) || 'replace';

                // replace 模式下保留的键：账号 / 结构版本 / 学期字典 / 登录态 / 学校信息 / UI 偏好
                var PRESERVE_KEYS = {
                    'sj_admin': 1, 'sj_schema_version': 1, 'sj_terms': 1,
                    'sj_login_flag': 1, 'sj_login_user': 1, 'sj_school_info': 1,
                    'sj_sidebar_collapsed': 1, 'sj_ticker_entered': 1
                };
                var PRESERVE_PREFIXES = ['sj_layout_ensured_'];

                if (mode === 'replace') {
                    Object.keys(STORAGE_KEYS).forEach(function (k) {
                        if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                        var key = STORAGE_KEYS[k];
                        // 当前学期为标量指针，稍后按备份 _currentTerm 恢复，不参与清表
                        if (PRESERVE_KEYS[key] || key === STORAGE_KEYS.CURRENT_TERM) return;
                        Store.remove(key);
                    });
                    BACKUP_EXTRA_KEYS.forEach(function (e) {
                        if (PRESERVE_KEYS[e.key]) return;
                        Store.remove(e.key);
                    });
                }

                var restored = 0;
                Object.keys(STORAGE_KEYS).forEach(function (k) {
                    if (k === 'LOGIN_FLAG' || k === 'LOGIN_USER') return;
                    if (data[k] !== undefined && data[k] !== null) {
                        Store.setJSON(STORAGE_KEYS[k], data[k]);
                        restored++;
                    }
                });
                // F1: 回写白名单附加键
                BACKUP_EXTRA_KEYS.forEach(function (e) {
                    if (data[e.key] !== undefined && data[e.key] !== null) {
                        Store.setJSON(e.key, data[e.key]);
                        restored++;
                    }
                });
                // 账号段合并恢复：本机已有账号/摘要优先，备份只补缺
                this._mergeAuth(data._auth);

                // 恢复导出时所在学期：导入后直接切换过去，便于马上看到数据
                var restoreTerm = typeof data._currentTerm === 'string' ? data._currentTerm : '';
                if (!restoreTerm) {
                    // 兼容旧备份（无 _currentTerm）：取恢复数据中出现次数最多的学期
                    var termCounts = {};
                    Object.keys(STORAGE_KEYS).forEach(function (k) {
                        var arr = Store.getJSON(STORAGE_KEYS[k]);
                        if (!Array.isArray(arr)) return;
                        arr.forEach(function (r) {
                            if (r && typeof r.term === 'string' && r.term) {
                                termCounts[r.term] = (termCounts[r.term] || 0) + 1;
                            }
                        });
                    });
                    Object.keys(termCounts).forEach(function (t) {
                        if (!restoreTerm || termCounts[t] > termCounts[restoreTerm]) restoreTerm = t;
                    });
                }
                if (restoreTerm) {
                    var termList = Store.getJSON(STORAGE_KEYS.TERMS) || [];
                    if (termList.indexOf(restoreTerm) < 0) {
                        termList.push(restoreTerm);
                        Store.setJSON(STORAGE_KEYS.TERMS, termList);
                    }
                    Store.set(STORAGE_KEYS.CURRENT_TERM, restoreTerm);
                }

                // 结构版本过滤：旧备份数据必须补齐其后的结构迁移
                // 无版本标记的历史备份按 LEGACY_BACKUP_SCHEMA_VERSION 处理（其后的迁移均幂等安全）
                var backupVer = data._schemaVersion !== undefined
                    ? String(data._schemaVersion)
                    : LEGACY_BACKUP_SCHEMA_VERSION;
                var storedVer = Store.get(SCHEMA_VERSION_KEY) || '0';
                if (parseInt(backupVer, 10) < parseInt(storedVer, 10)) {
                    _lastLegacyCleaned = [];
                    Store.set(SCHEMA_VERSION_KEY, backupVer);
                    migrateSchema();
                } else {
                    _lastLegacyCleaned = [];
                }

                // 恢复完成后刷新数据最后修改时间
                Store.set(DATA_MTIME_KEY, new Date().toISOString());

                // 附件旁路包恢复：主 JSON 清单有条目时，按附件包 id 回写 blob 库（遵守墓碑判定）。
                // 缺附件包且用户已在确认框选择继续时，提示附件不可用；恢复结果经 blobPromise 透出，
                // 供导入结果弹窗汇总「附件恢复数 / 附件缺失数」。
                var blobPromise = null;
                if (manifest && manifest.count > 0) {
                    if (!blobPkg) {
                        SJ.Utils.alert('备份登记 ' + manifest.count +
                            ' 个附件，未选择附件包；继续将只恢复主数据，附件不可用。', 'warning');
                        console.warn('[DataBackup] 附件包缺失，清单条目:', manifest.count);
                    } else {
                        blobPromise = this.restoreBlobs(blobPkg).then(function (br) {
                            return br;
                        }).catch(function (e) {
                            console.warn('[DataBackup] 附件包恢复失败:', e);
                            return { restored: 0, skippedTombstone: 0, skippedExisting: 0, items: [] };
                        });
                    }
                }

                // F3: 导入前后自检，产出恢复/跳过/缺失/残留清单与各表条数，供弹窗摘要与后续「备份体检」页使用
                var report = this.selfCheck(data, {
                    preserve: Object.keys(PRESERVE_KEYS),
                    preservePrefixes: PRESERVE_PREFIXES
                });
                // 附件缺失计数进自检结果：登记条数 - 本次提供附件包情况（未提供即全缺）
                report.missingBlobs = missingBlobs;

                // Electron 环境下，手动导入后立即同步到根目录 backup.json
                // 注意：写入迁移后的最新数据，而非备份里的原始旧数据，避免磁盘备份回退为旧结构
                if (ENV.isElectron) {
                    this.autoBackupToDisk(this._collectAllData());
                }
                return {
                    ok: true, restored: restored, report: report,
                    blobPromise: blobPromise,
                    blobExpected: manifest ? manifest.count : 0,
                    missingBlobs: missingBlobs
                };
            } catch (e) {
                console.error('[DataBackup] 恢复失败:', e);
                SJ.Utils.alert('恢复失败：' + (e.message || e), 'error');
                return false;
            }
        },

        /**
         * 按附件包回写 blob 库（异步，返回恢复结果）。
         * importAll 收到 opts.blobPackage 时内部异步调用；需要显式等待恢复完成时可直接调用本方法。
         */
        restoreBlobs: function (pkg) { return BlobStore.restorePackage(pkg); },

        /**
         * 获取自动备份信息
         */
        getBackupInfo: function () {
            var backups = Store.getJSON(BACKUP_KEY) || [];
            if (backups.length === 0) return { count: 0, latest: null };
            return {
                count: backups.length,
                latest: backups[0]._backupTime || null
            };
        },

        /**
         * 从最近的自动备份恢复
         */
        restoreFromAutoBackup: function (index) {
            var backups = Store.getJSON(BACKUP_KEY) || [];
            if (backups.length === 0) {
                SJ.Utils.alert('没有可用的自动备份', 'error');
                return false;
            }
            var idx = index || 0;
            if (idx >= backups.length) {
                SJ.Utils.alert('备份索引超出范围', 'error');
                return false;
            }
            return this.importAll(backups[idx]);
        },

        /**
         * 清除所有自动备份
         */
        clearAutoBackups: function () {
            Store.remove(BACKUP_KEY);
        },

        /**
         * 恢复系统：清空全部业务数据，回到首次使用时的初始化状态。
         * 保留：管理员账号、学校信息（校名/LOGO）、数据结构版本、登录状态与界面偏好；
         * 恢复系统：清空全部业务数据，回到首次使用时的初始化状态（等同全新系统）。
         * 保留：学校信息（三语校名 + LOGO）、数据结构版本、学期字典、界面偏好；
         * 清除：所有业务数据 + 所有注册的普通账号与密码摘要（最高权限 rlkjdzxx
         *       为内置账号，不依赖 sj_accounts，清空后仍可用原始密码登录）。
         * Electron 环境下同步、可靠地覆盖根目录 backup.json，避免重启后旧数据复活。
         * @returns {boolean} 是否成功
         */
        resetSystem: function () {
            try {
                var keepKeys = [
                    'sj_school_info',       // 学校信息（三语校名 + LOGO）
                    'sj_schema_version',    // 数据结构版本（避免重跑破坏性迁移）
                    'sj_terms',             // 学期字典（结构配置，不属于业务数据，清库后保留）
                    'sj_sidebar_collapsed', // 界面偏好
                    'sj_ticker_entered'
                    // 注：teacher_salary_score_records（教职工加减分明细）属业务数据，
                    // 不在保留名单内；清库时由 clearBusinessData 的 BACKUP_EXTRA_KEYS
                    // 白名单联动一并清除（见 F5）。
                ];
                // 重置 = 全新系统：普通注册账号、记住账号、登录态、全部密码摘要一律清除。
                // 最高权限 rlkjdzxx 走 legacy-auth.js 内置摘要校验，不依赖这些键，仍可登录。
                var removed = Store.clearBusinessData(keepKeys, ['sj_layout_ensured_']);

                // 兜底清除自动备份（正常情况下已随业务键清空）
                Store.remove(BACKUP_KEY);

                // 清除学期手动覆盖（sessionStorage）
                try {
                    sessionStorage.removeItem('sj_manual_term');
                    sessionStorage.removeItem('sj_manual_term_date');
                    sessionStorage.removeItem('sj_disk_restored');
                } catch (e) {}

                // 学校档案的文件本体存放在独立的 IndexedDB 中，一并删除（含墓碑记录）
                BlobStore.clearAll();

                // 重新写入系统默认配置（学科/考试类型/职务字典）
                initDefaultData();
                // 当前学期恢复为系统默认学期
                var defTerm = Utils.defaultTerm();
                Utils.setCurrentTerm(defTerm);
                // 重建默认年级（否则重启后名册导入会因"年级不存在"全部跳过）
                ensureDefaultGrades(defTerm);
                // 重置后刷新数据最后修改时间，避免旧备份被误判为"更新"
                Store.set(DATA_MTIME_KEY, new Date().toISOString());

                // Electron：同步覆盖根目录 backup.json，确保函数返回时磁盘已是干净数据。
                // 不能用 async 的 autoBackupToDisk（内部 await 会让写盘延后到页面跳转之后，
                // 导致新页面 loadFromDisk 又把旧的全量数据恢复回来）。
                if (ENV.isElectron) {
                    var filePath = _getBackupFilePath();
                    if (filePath) {
                        try {
                            var clean = this._collectAllData();
                            clean._diskBackupTime = new Date().toISOString();
                            clean._backupVersion = '2';
                            clean._blobManifest = undefined;
                            clean._blobPkgCount = 0;
                            clean._blobPkgName = '';
                            _writeTextFileSync(filePath, JSON.stringify(clean, null, 2));
                            // 附件本体已随 BlobStore.clearAll 清空，删除旧附件旁路包
                            _removeFileSync(_getBlobSidecarFilePath());
                        } catch (e) { console.warn('[DataBackup] 重置写盘失败:', e); }
                    }
                }

                return true;
            } catch (e) {
                console.error('[DataBackup] 恢复系统失败:', e);
                return false;
            }
        }
    };

    /* ========== 管理员操作权限验证（删除/修改已录入数据需管理员登录） ==========
     * 说明：管理员权限密码不再硬编码在前端，统一校验当前管理员账号的登录密码，
     *      避免源码泄露即等同于拿到删除/修改权限。
     */
    var ADMIN_AUTH_KEY = 'sj_admin_authed'; // sessionStorage 键名

    var AdminGuard = {
        // 待验证请求队列（弹窗已打开时，后续 requireAuth 排队等待，验证通过后一并放行）
        _authQueue: [],
        /** [子系统] 兼容旧脚本的同步式校验：未授权先弹密码框，通过后自动重放点击 */
        pass: function (actionName, el, evt, onPass) {
            if (this._getAuthed()) return true;
            var replay = (el && evt)
                ? function () { try { $(el).trigger(evt); } catch (e) { } }
                : (typeof onPass === 'function' ? onPass : function () { });
            this._authQueue.push({ actionName: actionName || '该操作', onPass: replay });
            if (!this._authShowing) this._showAuthDialog();
            return false;
        },
        _authShowing: false,

        /**
         * 读取登录状态（从 sessionStorage，跨页面保持，关闭浏览器失效）
         */
        _getAuthed: function () {
            try { return sessionStorage.getItem(ADMIN_AUTH_KEY) === '1'; }
            catch (e) { return false; }
        },
        _setAuthed: function (v) {
            try {
                if (v) sessionStorage.setItem(ADMIN_AUTH_KEY, '1');
                else sessionStorage.removeItem(ADMIN_AUTH_KEY);
            } catch (e) {}
        },

        /**
         * 请求执行敏感操作（删除/修改）
         * 已登录管理员则直接执行；未登录则【就地弹出密码验证窗】，密码正确后执行，
         * 无需再跑到"系统设置"页登录；密码错误时弹窗保持打开可重试。
         * @param {string}   actionName 操作名称（用于弹窗提示）
         * @param {Function} onPass     验证通过后执行的回调
         */
        requireAuth: function (actionName, onPass) {
            if (this._getAuthed()) {
                onPass && onPass();
                return;
            }
            this._authQueue.push({ actionName: actionName || '该操作', onPass: onPass });
            if (!this._authShowing) this._showAuthDialog();
        },

        /**
         * 构建并显示管理员密码验证弹窗（独立于 SJ.Dialog 队列，
         * 因为通用弹窗点"确定"必然关闭，无法支持密码错误后原地重试）
         */
        _showAuthDialog: function () {
            var self = this;
            var req = this._authQueue[0];
            if (!req) return;
            this._authShowing = true;
            var curUser = (window.SJ && SJ.Auth && typeof SJ.Auth.currentUser === 'function')
                ? SJ.Auth.currentUser() : null;
            var authIsAdmin = !!(curUser && (curUser.role === 'admin' || curUser.username === 'rlkjdzxx'));
            var authTitle = authIsAdmin ? '需要管理员权限' : '需要身份验证';
            var authPlaceholder = authIsAdmin ? '请输入管理员密码' : '请输入当前账号密码';
            var authMsg = authIsAdmin
                ? '您正在执行【' + req.actionName + '】，该操作需要管理员权限，请输入管理员密码：'
                : '您正在执行【' + req.actionName + '】，请输入当前登录账号的密码以确认：';

            if ($('#sj-admin-auth-wrap').length === 0) {
                var css =
                    '#sj-admin-auth-wrap{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:20px;}' +
                    '#sj-admin-auth-wrap .sj-auth-mask{position:absolute;inset:0;background:rgba(0,0,0,0.55);}' +
                    '#sj-admin-auth-wrap .sj-auth-box{position:relative;background:var(--ds-bg-elev-1,#fff);color:var(--ds-text,#1f2937);border:1px solid var(--ds-line,#e5e7eb);border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,0.45);width:400px;max-width:92vw;padding:26px 28px 20px;text-align:center;animation:sj-auth-in .18s ease;}' +
                    '@keyframes sj-auth-in{from{opacity:0;transform:scale(0.94);}to{opacity:1;transform:scale(1);}}' +
                    '#sj-admin-auth-wrap .sj-auth-icon{width:44px;height:44px;margin:0 auto 10px;display:grid;place-items:center;border-radius:50%;background:var(--ds-accent-wash,rgba(0,0,0,.05));}' +
                    '#sj-admin-auth-wrap .sj-auth-icon svg{width:22px;height:22px;stroke:var(--ds-accent,#2563eb);fill:none;stroke-width:1.8;}' +
                    '#sj-admin-auth-wrap .sj-auth-title{font-size:16px;font-weight:600;color:var(--ds-text,#1f2937);margin-bottom:8px;letter-spacing:.02em;}' +
                    '#sj-admin-auth-wrap .sj-auth-msg{font-size:13px;color:var(--ds-text-2,#6b7280);line-height:1.6;margin-bottom:14px;}' +
                    '#sj-admin-auth-wrap .sj-auth-input{user-select:text;-webkit-user-select:text;width:100%;height:38px;padding:0 12px;background:var(--ds-bg-elev-2,var(--ds-bg-elev-1,#fff));border:1px solid var(--ds-line-2,#d1d5db);border-radius:8px;color:var(--ds-text,#111827);font-size:14px;outline:none;box-sizing:border-box;text-align:center;letter-spacing:2px;}' +
                    '#sj-admin-auth-wrap .sj-auth-input::placeholder{color:var(--ds-text-3,#9ca3af);letter-spacing:normal;}' +
                    '#sj-admin-auth-wrap .sj-auth-input:focus{border-color:var(--ds-accent,#2563eb);box-shadow:var(--ds-ring,0 0 0 3px rgba(37,99,235,.12));}' +
                    '#sj-admin-auth-wrap .sj-auth-err{display:none;margin-top:10px;padding:7px 10px;background:color-mix(in srgb, var(--ds-danger,#dc2626) 12%, transparent);border:1px solid color-mix(in srgb, var(--ds-danger,#dc2626) 40%, transparent);border-radius:6px;color:var(--ds-danger,#dc2626);font-size:12px;}' +
                    '#sj-admin-auth-wrap .sj-auth-footer{display:flex;justify-content:center;gap:12px;margin-top:16px;}' +
                    '#sj-admin-auth-wrap .sj-auth-btn{min-width:96px;height:34px;padding:0 16px;border-radius:7px;font-size:13px;cursor:pointer;border:1px solid transparent;transition:filter .15s,border-color .15s,color .15s;}' +
                    '#sj-admin-auth-wrap .sj-auth-btn-ok{background:var(--ds-accent,#2563eb);color:var(--ds-accent-ink,#fff);font-weight:600;}' +
                    '#sj-admin-auth-wrap .sj-auth-btn-ok:hover{filter:brightness(1.06);}' +
                    '#sj-admin-auth-wrap .sj-auth-btn-cancel{background:transparent;border-color:var(--ds-line-2,#d1d5db);color:var(--ds-text-2,#4b5563);}' +
                    '#sj-admin-auth-wrap .sj-auth-btn-cancel:hover{border-color:var(--ds-accent,#2563eb);color:var(--ds-accent,#2563eb);}' +
                    '#sj-admin-auth-wrap .sj-auth-tip{margin-top:12px;font-size:11px;color:var(--ds-text-3,#9ca3af);}';
                var authStyleEl = document.createElement('style');
                authStyleEl.id = 'sj-admin-auth-style';
                authStyleEl.textContent = css;
                document.head.appendChild(authStyleEl);
                $('body').append(
                    '<div id="sj-admin-auth-wrap" style="display:none;">' +
                        '<div class="sj-auth-mask"></div>' +
                        '<div class="sj-auth-box">' +
                            '<div class="sj-auth-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10.5" width="16" height="10" rx="2"></rect><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"></path></svg></div>' +
                            '<div class="sj-auth-title">' + authTitle + '</div>' +
                            '<div class="sj-auth-msg" id="sj-auth-msg"></div>' +
                            '<input type="password" class="sj-auth-input" id="sj-auth-pwd" placeholder="' + authPlaceholder + '" maxlength="30" autocomplete="off">' +
                            '<div class="sj-auth-err" id="sj-auth-err"></div>' +
                            '<div class="sj-auth-footer">' +
                                '<button type="button" class="sj-auth-btn sj-auth-btn-cancel" id="sj-auth-cancel">取消</button>' +
                                '<button type="button" class="sj-auth-btn sj-auth-btn-ok" id="sj-auth-ok">验证并执行</button>' +
                            '</div>' +
                            '<div class="sj-auth-tip">验证状态在本次浏览器会话内保持有效，关闭浏览器后自动失效</div>' +
                        '</div>' +
                    '</div>'
                );
                $('#sj-auth-ok').on('click', function () { self._submitAuth(); });
                $('#sj-auth-cancel').on('click', function () { self._cancelAuth(); });
                // 关键修复：必须用【原生 addEventListener（冒泡阶段）】，不能用 jQuery 的 .on('focusin')。
                // 原因1：jQuery 的 focusin 是靠"捕获阶段监听原生 focus"模拟出来的，
                //        在其中 stopPropagation 拦不到冒泡到 document 的原生 focusin。
                // 原因2：Bootstrap5 Modal 打开期间在 document 上挂了 focusin/mousedown/click 三类监听：
                //        focusin 跑到弹窗外会被强行抢回焦点（密码框无法输入）；
                //        mousedown/click 发生在弹窗+遮罩之外会被判定为"点击遮罩"而直接关闭底层弹窗。
                // 本验证窗挂在 body 下、不属于 Bootstrap Modal 的 DOM，故在弹窗容器上截断这些事件，
                // 使其到不了 document；容器内部按钮/输入框自身的事件在冒泡途中已先触发，不受影响。
                var authWrapEl = document.getElementById('sj-admin-auth-wrap');
                ['focusin', 'mousedown', 'click', 'keydown'].forEach(function (evName) {
                    authWrapEl.addEventListener(evName, function (e) { e.stopPropagation(); });
                });
                $('#sj-auth-pwd').on('keydown', function (e) {
                    e.stopPropagation(); // 防止底层弹窗（如 bootstrap modal）响应按键
                    if (e.keyCode === 13) { e.preventDefault(); self._submitAuth(); }
                    else if (e.keyCode === 27) { e.preventDefault(); self._cancelAuth(); }
                });
            }

            $('#sj-auth-msg').text(authMsg);
            $('#sj-auth-err').text('').hide();
            $('#sj-auth-pwd').val('');
            $('#sj-admin-auth-wrap').show();
            setTimeout(function () { $('#sj-auth-pwd').focus(); }, 60);
        },

        /**
         * 提交密码：正确则放行队列中全部待执行操作；错误则原地提示并重试
         */
        _submitAuth: function () {
            var pwd = ($('#sj-auth-pwd').val() || '').replace(/^\s+|\s+$/g, '');
            if (!pwd) {
                $('#sj-auth-err').text('请输入密码').show();
                $('#sj-auth-pwd').focus();
                return;
            }
            if (!this.login(pwd)) {
                $('#sj-auth-err').text('密码错误，请重新输入').show();
                $('#sj-auth-pwd').val('').focus();
                return;
            }
            // 验证通过：取出全部排队请求，关闭弹窗后依次执行
            var reqs = this._authQueue.splice(0, this._authQueue.length);
            this._authShowing = false;
            $('#sj-admin-auth-wrap').hide();
            reqs.forEach(function (r) {
                try { r.onPass && r.onPass(); } catch (e) { console.error('[AdminGuard] 操作执行异常：', e); }
            });
        },

        /**
         * 取消验证：清空排队请求并关闭弹窗（不执行任何待操作）
         */
        _cancelAuth: function () {
            this._authQueue = [];
            this._authShowing = false;
            $('#sj-admin-auth-wrap').hide();
        },

        /**
         * 二次授权校验：
         * - 当前登录为超级管理员（rlkjdzxx）：仍校验超管原始密码 / 摘要；
         * - 当前登录为普通账号：校验当前登录账号本人的密码。
         * 重置系统不在此列，仍单独校验超管密码。
         * @param {string} password
         * @returns {boolean} 登录是否成功
         */
                login: function (password) {
            var cur = (window.SJ && SJ.Auth && typeof SJ.Auth.currentUser === 'function')
                ? SJ.Auth.currentUser() : null;
            var isAdmin = !!(cur && (cur.role === 'admin' || cur.username === 'rlkjdzxx'));

            if (isAdmin) {
                // 只认最高权限账号 rlkjdzxx 的原始密码（或用户在账户管理中修改后的摘要）。
                try {
                    if (window.SJ && SJ.Auth && typeof SJ.Auth._isOriginalAdminPwd === 'function'
                        && SJ.Auth._isOriginalAdminPwd(password)) {
                        this._setAuthed(true);
                        return true;
                    }
                } catch (e) {}
                try {
                    if (window.SJ && SJ.Auth && typeof SJ.Auth.verifyPwd === 'function') {
                        var names = ['rlkjdzxx', 'admin'];
                        for (var _i = 0; _i < names.length; _i++) {
                            if (!names[_i]) continue;
                            if (SJ.Auth.verifyPwd(names[_i], password)) {
                                this._setAuthed(true);
                                return true;
                            }
                        }
                    }
                } catch (e) {}
                return false;
            }

            // 普通账号：校验本人密码（摘要比对，不回读明文）
            if (cur && cur.username && window.SJ && SJ.Auth
                && typeof SJ.Auth.verifyPwd === 'function'
                && SJ.Auth.verifyPwd(cur.username, password)) {
                this._setAuthed(true);
                return true;
            }
            return false;
        },

        /**
         * 当前是否已登录管理员
         * @returns {boolean}
         */
        isAdmin: function () {
            return this._getAuthed();
        }
    };

    /* ========== 统一弹窗系统 SJ.Dialog ========== */
    var Dialog = (function () {
        var _queue = [];
        var _current = null;
        var _toastTimer = null;

        function ensureHtml() {
            if ($('#sj-dialog-root').length > 0) return;
            var html =
                '<div id="sj-dialog-root">' +
                    '<div id="sj-toast-box"></div>' +
                    '<div id="sj-modal-wrap" style="display:none;">' +
                        '<div class="sj-modal-mask"></div>' +
                        '<div class="sj-modal-box">' +
                            '<div class="sj-modal-icon" id="sj-modal-icon">ℹ️</div>' +
                            '<div class="sj-modal-title" id="sj-modal-title">提示</div>' +
                            '<div class="sj-modal-body" id="sj-modal-body"></div>' +
                            '<div class="sj-modal-input-wrap" id="sj-modal-input-wrap" style="display:none;">' +
                                '<input type="text" class="sj-modal-input" id="sj-modal-input">' +
                            '</div>' +
                            '<div class="sj-modal-footer" id="sj-modal-footer">' +
                                '<button class="sj-btn sj-btn-cancel" id="sj-modal-cancel" style="display:none;">取消</button>' +
                                '<button class="sj-btn sj-btn-ok" id="sj-modal-ok">确定</button>' +
                            '</div>' +
                        '</div>' +
                    '</div>' +
                '</div>';
            $('body').append(html);
            bindModalEvents();
        }

        function ensureCss() {
            var css =
                '#sj-toast-box{position:fixed;top:16px;right:16px;z-index:99999;display:flex;flex-direction:column;gap:8px;}' +
                '.sj-toast{padding:9px 14px;border-radius:var(--ds-r-2,8px);color:var(--ds-text,#e7ecf4);background:var(--ds-bg-elev-3,#222833);border:1px solid var(--ds-line-2,#333c4a);border-left:2px solid var(--ds-accent,#d8a24a);font-size:13px;line-height:1.5;box-shadow:var(--ds-sh-2,0 8px 24px rgba(0,0,0,.45));min-width:200px;max-width:min(420px,80vw);animation:sj-toast-in .2s ease;}' +
                '.sj-toast-success{border-left-color:var(--ds-ok,#4fae7d);}' +
                '.sj-toast-error{border-left-color:var(--ds-danger,#d9615c);}' +
                '.sj-toast-warning{border-left-color:var(--ds-warn,#d5a03f);}' +
                '.sj-toast-info{border-left-color:var(--ds-info,#5b9dcb);}' +
                '@keyframes sj-toast-in{from{opacity:0;transform:translateY(-12px);}to{opacity:1;transform:translateY(0);}}' +
                '@keyframes sj-toast-out{from{opacity:1;transform:translateY(0);}to{opacity:0;transform:translateY(-12px);}}' +
                '#sj-modal-wrap{position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;padding:20px 0;overflow:auto;}' +
                '.sj-modal-mask{position:absolute;inset:0;background:rgba(4,6,10,0.62);backdrop-filter:blur(2px);}' +
                '.sj-modal-box{position:relative;background:var(--ds-bg-elev-1,#141821);border:1px solid var(--ds-line-2,#333c4a);border-radius:var(--ds-r-4,14px);box-shadow:var(--ds-sh-3,0 18px 48px rgba(0,0,0,.55));min-width:320px;max-width:min(90vw,520px);width:520px;max-height:85vh;padding:20px 22px 14px;text-align:left;animation:sj-modal-in .18s ease;display:flex;flex-direction:column;overflow:hidden;}' +
                '@keyframes sj-modal-in{from{opacity:0;transform:translateY(6px);}to{opacity:1;transform:translateY(0);}}' +
                '.sj-modal-icon{display:none;}' +
                '.sj-modal-title{font-size:var(--ds-fs-lg,16px);font-weight:600;color:var(--ds-text,#e7ecf4);margin:0 0 8px;padding-left:10px;border-left:3px solid var(--ds-accent,#d8a24a);line-height:1.4;flex-shrink:0;}' +
                '#sj-modal-wrap[data-kind="success"] .sj-modal-title{border-left-color:var(--ds-ok,#4fae7d);}' +
                '#sj-modal-wrap[data-kind="error"] .sj-modal-title{border-left-color:var(--ds-danger,#d9615c);}' +
                '#sj-modal-wrap[data-kind="warning"] .sj-modal-title{border-left-color:var(--ds-warn,#d5a03f);}' +
                '.sj-modal-body{font-size:var(--ds-fs-sm,13px);color:var(--ds-text-2,#a9b5c7);line-height:1.65;margin:0 0 14px;white-space:pre-wrap;flex:1 1 auto;min-height:0;max-height:60vh;overflow:auto;padding:2px 0 2px 10px;text-align:left;}' +
                '.sj-modal-body::-webkit-scrollbar{width:8px;}' +
                '.sj-modal-body::-webkit-scrollbar-thumb{background:var(--ds-line-2,#333c4a);border-radius:4px;}' +
                '.sj-modal-body::-webkit-scrollbar-track{background:transparent;}' +
                '.sj-modal-input-wrap{margin-bottom:14px;flex-shrink:0;}' +
                '.sj-modal-input{width:100%;height:34px;padding:0 10px;border:1px solid var(--ds-line,#262d38);border-radius:var(--ds-r-2,8px);background:var(--ds-bg-elev-2,#1a1f29);color:var(--ds-text,#e7ecf4);font-size:var(--ds-fs-sm,13px);font-family:inherit;outline:none;box-sizing:border-box;}' +
                '.sj-modal-input:focus{border-color:var(--ds-accent,#d8a24a);box-shadow:0 0 0 2px color-mix(in srgb,var(--ds-accent,#d8a24a) 30%,transparent);}' +
                '.sj-modal-footer{display:flex;justify-content:flex-end;gap:8px;flex-shrink:0;}' +
                '.sj-btn{min-width:78px;height:32px;padding:0 16px;border-radius:var(--ds-r-2,8px);font-size:var(--ds-fs-sm,13px);font-family:inherit;cursor:pointer;border:1px solid transparent;transition:background .14s ease,color .14s ease;}' +
                '.sj-btn-ok{background:var(--ds-accent,#d8a24a);color:var(--ds-accent-ink,#171207);}' +
                '.sj-btn-ok:hover{background:color-mix(in srgb,var(--ds-accent,#d8a24a) 88%,#fff);}' +
                '.sj-btn-ok:disabled{background:var(--ds-bg-elev-3,#222833);color:var(--ds-text-3,#7d8a9e);cursor:not-allowed;}' +
                '.sj-btn-cancel{background:var(--ds-bg-elev-3,#222833);border-color:var(--ds-line-2,#333c4a);color:var(--ds-text,#e7ecf4);}' +
                '.sj-btn-cancel:hover{background:var(--ds-bg-hover,#1e2430);border-color:var(--ds-line-2,#333c4a);color:var(--ds-text,#e7ecf4);}' +
                '.sj-modal-box.sj-modal-wide{width:960px;max-width:95vw;}' +
                '.sj-modal-box.sj-modal-wide .sj-modal-body{overflow-x:auto;}';
            var $style = $('#sj-dialog-style');
            if ($style.length > 0) {
                $style.text(css);
            } else {
                var dlgStyleEl = document.createElement('style');
                dlgStyleEl.id = 'sj-dialog-style';
                dlgStyleEl.textContent = css;
                document.head.appendChild(dlgStyleEl);
            }
        }

        function bindModalEvents() {
            $('#sj-modal-ok').on('click', function () {
                var keepOpen = false;
                if (_current && _current.onOk) {
                    try {
                        var val = _current.inputEl ? $('#sj-modal-input').val() : undefined;
                        // 回调返回 false 表示不关闭弹窗（例如导入确认后原地切换为导入结果）
                        keepOpen = _current.onOk(val) === false;
                    } catch (err) {
                        console.error('[SJ.Dialog] onOk 回调异常：', err);
                        // 回调抛异常也不能让弹窗锁死，继续关闭
                    }
                }
                if (!keepOpen) { closeModal(); next(); }
            });
            $('#sj-modal-cancel').on('click', function () {
                if (_current && _current.onCancel) {
                    try {
                        _current.onCancel();
                    } catch (err) {
                        console.error('[SJ.Dialog] onCancel 回调异常：', err);
                    }
                }
                closeModal();
                next();
            });
            $('#sj-modal-input').on('keydown', function (e) {
                if (e.keyCode === 13) $('#sj-modal-ok').click();
                else if (e.keyCode === 27) $('#sj-modal-cancel').click();
            });
        }

        function showModal(item) {
            ensureHtml();
            ensureCss();
            _current = item;

            $('#sj-modal-icon').text(item.icon || 'ℹ️');
            $('#sj-modal-wrap').attr('data-kind', item.type || 'info');
            $('#sj-modal-title').text(item.title || '提示');
            var msg = item.message || '';
            $('#sj-modal-body').html(msg);

            if (item.input) {
                $('#sj-modal-input-wrap').show();
                $('#sj-modal-input').val(item.defaultValue || '');
                $('#sj-modal-input').prop('type', item.inputType || 'text');
            } else {
                $('#sj-modal-input-wrap').hide();
            }

            if (item.showCancel) {
                $('#sj-modal-cancel').show();
            } else {
                $('#sj-modal-cancel').hide();
            }

            $('#sj-modal-ok').text(item.okText || '确定')
                .prop('disabled', !!item.okDisabled)
                .css('pointer-events', item.okDisabled ? 'none' : '');
            // 宽版弹窗：内容以表格为主时用，避免列被挤到换行
            $('#sj-modal-wrap .sj-modal-box').toggleClass('sj-modal-wide', !!item.wide);
            $('#sj-modal-wrap').show();

            if (item.input) {
                setTimeout(function () { $('#sj-modal-input').focus(); }, 50);
            } else if (!item.okDisabled) {
                setTimeout(function () { $('#sj-modal-ok').focus(); }, 50);
            } else {
                setTimeout(function () { $('#sj-modal-cancel').focus(); }, 50);
            }
        }

        function closeModal() {
            $('#sj-modal-wrap').hide();
            _current = null;
        }

        function next() {
            if (_queue.length > 0) {
                var item = _queue.shift();
                showModal(item);
            }
        }

        /** 轻量 Toast（右上角自动消失），用于短提示 */
        function toast(msg, type, duration) {
            ensureHtml();
            ensureCss();
            var $box = $('#sj-toast-box');
            var cls = 'sj-toast-' + (type || 'info');
            var $t = $('<div class="sj-toast ' + cls + '"></div>').text(String(msg || ''));
            $box.append($t);
            var dur = duration || 2500;
            setTimeout(function () {
                $t.css('animation', 'sj-toast-out .25s ease forwards');
                setTimeout(function () { $t.remove(); }, 260);
            }, dur);
        }

        function alert(msg, type, onOk, opts) {
            var iconMap = { success: '✅', error: '❌', warning: '⚠️', info: 'ℹ️' };
            var item = {
                title: '提示',
                message: msg,
                icon: iconMap[type] || 'ℹ️',
                type: type || 'info',
                showCancel: false,
                okText: (opts && opts.okText) || '我知道了',
                wide: !!(opts && opts.wide),
                onOk: onOk || null
            };
            if (_current) {
                _queue.push(item);
            } else {
                showModal(item);
            }
        }

        function confirm(msg, onOk, onCancel, title) {
            var item = {
                title: title || '操作确认',
                message: msg,
                icon: '⚠️',
                type: 'warning',
                showCancel: true,
                okText: '确定',
                onOk: onOk,
                onCancel: onCancel
            };
            if (_current) {
                _queue.push(item);
            } else {
                showModal(item);
            }
        }

        function prompt(msg, defaultValue, onOk, onCancel, title) {
            var item = {
                title: title || '请输入',
                message: msg,
                icon: '✏️',
                type: 'info',
                showCancel: true,
                okText: '确定',
                input: true,
                defaultValue: defaultValue || '',
                onOk: onOk,
                onCancel: onCancel
            };
            if (_current) {
                _queue.push(item);
            } else {
                showModal(item);
            }
        }

        /**
         * 导入前确认弹窗：
         * - errors 非空：文件有问题 → 「确定」按钮禁用，只能点「取消」返回修改文件
         * - errors 为空：展示将导入的摘要/提醒，点「确定」才真正写入
         * @param {object} opts { title, summary, errors:[], warnings:[], okText, onConfirm, onCancel }
         */
        function importConfirm(opts) {
            opts = opts || {};
            var errors = (opts.errors || []).filter(function (x) { return x; });
            var warnings = (opts.warnings || []).filter(function (x) { return x; });
            var esc = function (s) { return Utils.escape(String(s)); };
            var resultShown = false; // 导入结果是否已追加到当前弹窗（用于第二次点击「我知道了」关闭）
            var html = '';
            if (opts.summary) {
                html += '<div style="text-align:center;margin-bottom:6px;">' + opts.summary + '</div>';
            }
            if (errors.length) {
                var list = errors.slice(0, 30).map(function (e) { return '<div style="margin:2px 0;">· ' + esc(e) + '</div>'; }).join('');
                if (errors.length > 30) list += '<div style="margin-top:4px;">… 共 ' + errors.length + ' 处问题</div>';
                html += '<div style="text-align:left;margin-top:8px;padding:8px 10px;background:color-mix(in srgb,var(--ds-danger,#d9615c) 10%,var(--ds-bg-elev-1,#fff));border:1px solid color-mix(in srgb,var(--ds-danger,#d9615c) 40%,transparent);border-radius:var(--ds-r-2,6px);color:var(--ds-danger,#a8071a);max-height:38vh;overflow:auto;">' +
                    '<div style="font-weight:700;margin-bottom:4px;">文件有 ' + errors.length + ' 处问题，已禁止导入，请核实并修改文件后重新导入：</div>' +
                    list + '</div>';
            }
            if (warnings.length) {
                var wlist = warnings.slice(0, 20).map(function (w) { return '<div style="margin:2px 0;">· ' + w + '</div>'; }).join('');
                if (warnings.length > 20) wlist += '<div style="margin-top:4px;">… 共 ' + warnings.length + ' 处提醒</div>';
                html += '<div style="text-align:left;margin-top:8px;padding:8px 10px;background:color-mix(in srgb,var(--ds-warn,#d5a03f) 14%,var(--ds-bg-elev-1,#fff));border:1px solid color-mix(in srgb,var(--ds-warn,#d5a03f) 45%,transparent);border-radius:var(--ds-r-2,6px);color:var(--ds-warn,#8d5b00);max-height:24vh;overflow:auto;">' +
                    wlist + '</div>';
            }
            var item = {
                title: opts.title || '导入前确认',
                message: html,
                icon: errors.length ? '⛔' : '📥',
                showCancel: true,
                okText: errors.length ? '确定（需先修正文件）' : (opts.okText || '确认导入'),
                okDisabled: errors.length > 0,
                onOk: function () {
                    if (errors.length) return;
                    if (resultShown) return; // 第二次点击「我知道了」：交给弹窗默认逻辑关闭
                    if (!opts.onConfirm) return;
                    var ret = opts.onConfirm();
                    // 回调返回 { message } → 不关闭、不重开弹窗，直接在同一个弹窗下方追加导入结果
                    if (ret && typeof ret === 'object' && ret.message) {
                        $('#sj-modal-body').append(
                            '<div style="margin-top:14px;padding-top:10px;border-top:1px solid var(--ds-line,#d9d9d9);text-align:left;font-size:13px;line-height:1.8;white-space:pre-wrap;">' +
                            '<div style="font-weight:600;margin-bottom:4px;color:' + (ret.type === 'warning' ? 'var(--ds-warn,#ad6800)' : 'var(--ds-ok,#237804)') + ';">' +
                            '导入结果</div>' +
                            esc(ret.message) + '</div>'
                        );
                        $('#sj-modal-cancel').hide();
                        $('#sj-modal-ok').text('我知道了');
                        resultShown = true;
                        return false;
                    }
                },
                onCancel: opts.onCancel || null
            };
            if (_current) {
                _queue.push(item);
            } else {
                showModal(item);
            }
        }

        return {
            alert: alert,
            confirm: confirm,
            prompt: prompt,
            importConfirm: importConfirm,
            toast: toast
        };
    })();

    /* ========== 学校信息（三语校名 + LOGO，存 localStorage 可编辑） ========== */
    var SCHOOL_KEY = 'sj_school_info';
    var SCHOOL_DEFAULT = {
        nameMM: 'ရုံလင်ခန်းကျောင်းတွေ.အလယ်တန်းကျောင်း',                       // 缅文校名
        nameWA: "NYIEX` GAU` LAI` GREUNG` IAK MA KHAOX RONG` LING KHANG",      // 佤文校名
        nameCN: '榮玲康胶队中小学',                                                  // 中文校名
        logo: 'tupian/xuexiaoLOGO.png'                                         // LOGO（默认文件路径，可替换为 base64）
    };
    var SCHOOL = Store.getJSON(SCHOOL_KEY) || {};
    Object.keys(SCHOOL_DEFAULT).forEach(function (k) {
        if (!SCHOOL[k]) SCHOOL[k] = SCHOOL_DEFAULT[k];
    });
    // 保存学校信息（系统设置页调用）
    function saveSchool(info) {
        Object.keys(SCHOOL_DEFAULT).forEach(function (k) {
            if (info[k] !== undefined) SCHOOL[k] = info[k];
        });
        Store.setJSON(SCHOOL_KEY, SCHOOL);
        try { DataBackup.autoBackup(); } catch (e) {}
    }

    /* 教师成绩奖扣：严格依据校内现行《教职工薪酬制度》，工资与奖项管理共用。 */
    var ScorePayPolicy = (function () {
        var MAIN_LABEL = '主科';
        var OTHER_LABEL = '副科、缅、佤、英';
        /* OTHER_LABEL 只用于制度表格里的类别原文；具体教师显示的类别名用 SIDE_LABEL + 实际任教科目 */
        var SIDE_LABEL = '副科';
        var MAIN_SUBJECTS = ['语文', '数学', '语言', '拼音'];
        /* 学科分类字段优先：学前班/幼儿园的「语言、拼音」在学科设置里就是主科 */
        var SIDE_TYPES = ['副科', '外语', '国语', '民族', '民族语', '文艺', '体育', '艺体', '综合'];
        var DISCIPLINE_TEXT = '结合平时工作态度，给予留职查看处分并扣除当月工资 1000 元；连续三次班级平均分在 30 分以下（不含 30 分），不论何种原因，学校予以辞退。';
        var RULES = [
            { min: 90, band: '90 分及以上', type: 'reward', main: 800, other: 500 },
            { min: 80, band: '80 分（含）-90 分（不含）', type: 'reward', main: 600, other: 400 },
            { min: 70, band: '70 分（含）-80 分（不含）', type: 'reward', main: 400, other: 300 },
            { min: 60, band: '60 分（含）-70 分（不含）', type: 'reward', main: 200, other: 100 },
            { min: 50, band: '50 分（含）-60 分（不含）', type: 'penalty', main: 100, other: 200 },
            { min: 40, band: '50 分以下（不含 50 分）', type: 'penalty', main: 200, other: 400 },
            { min: 35, band: '40 分以下（不含 40 分）', type: 'penalty', main: 400, other: 600 },
            { min: 30, band: '35 分以下（不含 35 分）', type: 'penalty', main: 600, other: 800 },
            { min: 0, band: '30 分以下（不含 30 分）', type: 'penalty', main: 1000, other: 1000, discipline: true }
        ];
        function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
        function norm(v) { return String(v == null ? '' : v).trim(); }
        function monthOf(v) {
            var m = /^(\d{4})[-/.](\d{1,2})/.exec(norm(v));
            return m ? m[1] + '-' + ('0' + m[2]).slice(-2) : '';
        }
        function subjectKind(name, type) {
            var n = norm(name).replace(/\s+/g, ''), t = norm(type);
            /* 主科名优先：语文/数学/语言/拼音，即使学科资料里的分类没维护也不会算成副科 */
            if (n === '语文' || n === '数学' || n === '语言' || n === '拼音') return 'main';
            if (t === '主科') return 'main';
            if (SIDE_TYPES.indexOf(t) >= 0) return 'other';
            return MAIN_SUBJECTS.some(function (s) { return n.indexOf(s) >= 0; }) ? 'main' : 'other';
        }
        function getRule(subjectName, avgScore, kindOverride) {
            var score = Number(avgScore) || 0;
            var kind = kindOverride || subjectKind(subjectName);
            var band = RULES.find(function (r) { return score >= r.min; }) || RULES[RULES.length - 1];
            var amount = kind === 'main' ? band.main : band.other;
            return { type: band.type, amount: amount, band: band.band, kind: kind,
                label: (band.type === 'reward' ? '奖励 ' : '罚款 ') + amount + ' 元', discipline: !!band.discipline };
        }
        function average(rows) {
            return rows.length ? rows.reduce(function (sum, r) { return sum + (Number(r.score) || 0); }, 0) / rows.length : 0;
        }
        function emptyResult(term, examName, month, message) {
            return { term: term, examName: examName, month: month, exams: [], rows: [], categoryResults: [],
                summaryRows: [], byTeacher: {}, byName: {}, byNo: {}, totalTeachers: 0, totalCourses: 0,
                totalRewardAmount: 0, totalPenaltyAmount: 0, message: message || '' };
        }
        /* 按所教班级 / 科目的综合平均分计算奖励或处罚。 */
        function calculate(options) {
            options = options || {};
            var data = options.data || {};
            var term = norm(options.term), examName = norm(options.examName), month = norm(options.month);
            if (examName && !/期中|期末/.test(examName)) return emptyResult(term, examName, month, '成绩奖扣仅核算期中、期末考试');
            var courses = data.courses || Dao.list(STORAGE_KEYS.COURSES);
            var subjects = data.subjects || Dao.list(STORAGE_KEYS.SUBJECTS);
            var students = data.students || Dao.list(STORAGE_KEYS.STUDENTS);
            var teachers = data.teachers || Dao.list(STORAGE_KEYS.TEACHERS);
            var scores = data.scores || Dao.list(STORAGE_KEYS.SCORES);
            var subjectMap = {}, teacherMap = {}, studentMap = {};
            subjects.forEach(function (s) { subjectMap[String(s.id)] = s; });
            teachers.forEach(function (t) { teacherMap[String(t.id)] = t; });
            students.forEach(function (s) { studentMap[String(s.id)] = s; });
            var examMap = {}, scoreIndex = {};
            scores.forEach(function (sc) {
                if (norm(sc.term) !== term) return;
                var en = norm(sc.examName || sc.examType);
                if (examName && en !== examName) return;
                if (!examName && !/期中|期末/.test(en)) return;
                if (month && monthOf(sc.examDate) !== month) return;
                var st = studentMap[String(sc.studentId)];
                if (!st || st.dropout || (st.status || '').indexOf('辍学') >= 0) return;
                if (sc.score === '' || sc.score == null || !Number.isFinite(Number(sc.score))) return;
                var examKey = en + '|' + norm(sc.examDate);
                examMap[examKey] = { key: examKey, name: en, date: norm(sc.examDate) };
                var scoreSubject = norm(sc.subjectId) || norm(sc.subject);
                var key = (norm(sc.classId) || norm(st.classId)) + '|' + scoreSubject + '|' + examKey;
                (scoreIndex[key] || (scoreIndex[key] = [])).push(sc);
            });
            var aggregate = {}, courseCount = 0;
            courses.filter(function (c) { return norm(c.term) === term; }).forEach(function (c) {
                var sub = subjectMap[String(c.subjectId)];
                if (!sub || sub.noExam || sub.includeTeacherAward === false || !c.teacherId || c.includeTeacherAward === false) return;
                var teacher = teacherMap[String(c.teacherId)];
                if (!teacher) return;
                Object.keys(examMap).forEach(function (examKey) {
                    var rows = scoreIndex[norm(c.classId) + '|' + norm(c.subjectId) + '|' + examKey] ||
                        scoreIndex[norm(c.classId) + '|' + norm(sub.name) + '|' + examKey] || [];
                    if (!rows.length) return;
                    var fullScore = Number(rows[0].fullScore) || Number(sub.fullScore) || 100;
                    var normalized = Math.max(0, Math.min(100, average(rows) / fullScore * 100));
                    var kind = subjectKind(sub.name, sub.type), groupKey = kind === 'main' ? 'MAIN' : 'OTHER';
                    var key = examKey + '|' + String(teacher.id) + '|' + groupKey;
                    var agg = aggregate[key];
                    /* 类别名只写"主科/副科"，具体科目由 courses 里的 subjectName 汇总，
                       不能拿制度里的固定标签"副科、缅、佤、英"顶替实际任教学科 */
                    if (!agg) agg = aggregate[key] = { teacher: teacher, exam: examMap[examKey], kind: kind,
                        groupKey: groupKey, groupName: kind === 'main' ? MAIN_LABEL : SIDE_LABEL,
                        scoreTotal: 0, count: 0, studentCount: 0, courses: [] };
                    agg.scoreTotal += normalized;
                    agg.count += 1;
                    agg.studentCount += rows.length;
                    agg.courses.push({ courseId: c.id, classId: c.classId, className: c.className, subjectId: sub.id,
                        subjectName: sub.name, average: round2(normalized), avgScore: round2(normalized), normAvg: round2(normalized),
                        fullClassName: c.fullClassName || c.className || norm(c.classId), fullScore: fullScore, studentCount: rows.length,
                        examName: examMap[examKey].name, examDate: examMap[examKey].date });
                    courseCount++;
                });
            });
            var rows = Object.keys(aggregate).map(function (key) {
                var agg = aggregate[key], rawAvg = agg.count ? agg.scoreTotal / agg.count : 0, t = agg.teacher;
                /* 该教师在这一类别里实际教的科目（去重），用于界面显示真实学科 */
                var subjNames = [];
                agg.courses.forEach(function (c) {
                    var n = norm(c.subjectName);
                    if (n && subjNames.indexOf(n) < 0) subjNames.push(n);
                });
                return { teacherId: String(t.id), teacherName: t.name || '', teacherNo: t.empNo || t.teacherNo || '', teacherPhoto: t.photo || '',
                    examName: agg.exam.name, examDate: agg.exam.date, kind: agg.kind, groupKey: agg.groupKey, groupName: agg.groupName,
                    subjects: subjNames.join('、'), courseCount: agg.courses.length, studentCount: agg.studentCount,
                    avgScore: round2(rawAvg), scoreLevel: round2(rawAvg),
                    reward: getRule(agg.kind === 'main' ? '语文' : agg.groupName, rawAvg, agg.kind), courses: agg.courses };
            });
            /* 乙方案（校内制度附则）：同一教师同一次考试兼教主科与副科时，
               主科按 70%、副科按 30% 折算，两笔合并为一笔后再计入工资 */
            var MIX_WEIGHT = { main: 0.7, other: 0.3 };
            var mixIndex = {};
            rows.forEach(function (r) {
                var mk = r.teacherId + '|' + r.examName + '|' + r.examDate;
                var m = mixIndex[mk] || (mixIndex[mk] = {});
                m[r.kind] = r;
            });
            Object.keys(mixIndex).forEach(function (mk) {
                var m = mixIndex[mk];
                if (!m.main || !m.other) return;
                [['main', '主科×70%'], ['other', '副科×30%']].forEach(function (pair) {
                    var r = m[pair[0]];
                    if (!r) return;
                    var base = r.reward.amount;
                    var weighted = Math.round(base * MIX_WEIGHT[pair[0]]);
                    r.reward.baseAmount = base;
                    r.reward.weight = MIX_WEIGHT[pair[0]];
                    r.reward.amount = weighted;
                    r.reward.mixed = true;
                    r.reward.weightLabel = pair[1];
                    r.reward.label = (r.reward.type === 'reward' ? '奖励 ' : '罚款 ') + weighted + ' 元（' + pair[1] + '，原 ' + base + ' 元）';
                });
            });

            var byTeacher = {}, byName = {}, byNo = {};
            rows.forEach(function (r) {
                var s = byTeacher[r.teacherId];
                if (!s) s = byTeacher[r.teacherId] = { teacherId: r.teacherId, teacherName: r.teacherName, teacherNo: r.teacherNo,
                    reward: 0, penalty: 0, net: 0, details: [], exams: {} };
                if (r.reward.type === 'reward') s.reward += r.reward.amount; else s.penalty += r.reward.amount;
                s.net = round2(s.reward - s.penalty); s.details.push(r);
                s.exams[r.examName + (r.examDate ? '（' + r.examDate + '）' : '')] = true;
            });
            var summaryRows = Object.keys(byTeacher).map(function (id) {
                var s = byTeacher[id];
                s.reward = round2(s.reward); s.penalty = round2(s.penalty); s.net = round2(s.reward - s.penalty);
                s.examNames = Object.keys(s.exams);
                s.totalReward = s.reward; s.totalPenalty = s.penalty; s.netAmount = s.net;
                s.categories = s.details.map(function (r) {
                    return { catKey: r.kind, catName: r.groupName, subjects: r.subjects, badge: r.reward.type === 'reward' ? '奖励' : '罚款',
                        color: r.reward.type === 'reward' ? '#10b981' : '#ef4444', avgScore: r.avgScore,
                        scoreLevel: r.scoreLevel, reward: r.reward, courseCount: r.courseCount, studentCount: r.studentCount };
                });
                if (norm(s.teacherName)) byName[norm(s.teacherName)] = s;
                if (norm(s.teacherNo)) byNo[norm(s.teacherNo)] = s;
                return s;
            });
            var categoryResults = [];
            [['main', MAIN_LABEL], ['other', SIDE_LABEL]].forEach(function (pair) {
                ['reward', 'penalty'].forEach(function (type) {
                    var list = rows.filter(function (r) { return r.kind === pair[0] && r.reward.type === type; });
                    list.sort(function (a, b) { return type === 'reward' ? b.avgScore - a.avgScore : a.avgScore - b.avgScore; });
                    if (list.length) categoryResults.push({ cat: { key: pair[0] + '_' + type,
                        name: pair[1] + ' · ' + (type === 'reward' ? '奖励' : '罚款'), badge: type === 'reward' ? '奖励' : '罚款',
                        color: type === 'reward' ? '#10b981' : '#ef4444' }, teachers: list, count: list.length });
                });
            });
            return { term: term, examName: examName, month: month,
                exams: Object.keys(examMap).map(function (k) { return examMap[k]; }), rows: rows,
                categoryResults: categoryResults, summaryRows: summaryRows, byTeacher: byTeacher, byName: byName, byNo: byNo,
                totalTeachers: summaryRows.length, totalCourses: courseCount,
                totalRewardAmount: round2(summaryRows.reduce(function (sum, s) { return sum + s.reward; }, 0)),
                totalPenaltyAmount: round2(summaryRows.reduce(function (sum, s) { return sum + s.penalty; }, 0)),
                netAmount: round2(summaryRows.reduce(function (sum, s) { return sum + s.net; }, 0)),
                message: summaryRows.length ? '' : (month ? '该月份没有可用于核算的期中、期末成绩' : '没有可用于核算的期中、期末成绩') };
        }
        return { MAIN_LABEL: MAIN_LABEL, OTHER_LABEL: OTHER_LABEL, SIDE_LABEL: SIDE_LABEL, RULES: RULES, DISCIPLINE_TEXT: DISCIPLINE_TEXT,
            subjectKind: subjectKind, getRule: getRule, calculate: calculate };
    })();

    // ===== 周末留校登记（2026-12-05）=====
    // 口径：开学后第一个周一为第 1 周；同一 term+week 只存一条（upsert）。
    // 记录里只登记「留校」的人（stay:true + 可选 note），默认全部离校，不写条目。
    var WeekendStay = {
        _pad: function (n) { return (n < 10 ? '0' : '') + n; },
        iso: function (d) {
            return d.getFullYear() + '-' + this._pad(d.getMonth() + 1) + '-' + this._pad(d.getDate());
        },
        termStartDate: function (term) {
            var s = String(term || '');
            var m = s.match(/(\d{4})\s*[-—–~]\s*(\d{4})/);
            var y1 = m ? parseInt(m[1], 10) : new Date().getFullYear();
            return /第二学期/.test(s) ? new Date(y1 + 1, 1, 26) : new Date(y1, 7, 26);
        },
        firstMonday: function (term) {
            var d = this.termStartDate(term);
            var dow = d.getDay(); // 0=周日 1=周一
            var add = dow === 1 ? 0 : (8 - dow) % 7;
            return new Date(d.getFullYear(), d.getMonth(), d.getDate() + add);
        },
        weekRange: function (term, week) {
            var w = Math.max(1, parseInt(week, 10) || 1);
            var fm = this.firstMonday(term);
            var start = new Date(fm.getFullYear(), fm.getMonth(), fm.getDate() + (w - 1) * 7);
            var end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
            return { week: w, weekStart: this.iso(start), weekEnd: this.iso(end) };
        },
        weekOfDate: function (term, dateStr) {
            var d = dateStr ? new Date(String(dateStr).replace(/-/g, '/')) : new Date();
            var fm = this.firstMonday(term);
            var diff = Math.floor((d - fm) / 86400000);
            return diff < 0 ? 1 : Math.floor(diff / 7) + 1;
        },
        list: function (term) {
            var all = Store.getJSON(STORAGE_KEYS.WEEKEND_STAY) || [];
            if (!Array.isArray(all)) all = [];
            return all.filter(function (r) { return r && r.term === term; });
        },
        get: function (term, week) {
            var w = Math.max(1, parseInt(week, 10) || 1);
            var hit = this.list(term).filter(function (r) { return Number(r.week) === w; })[0];
            return hit || null;
        },
        save: function (term, week, records, by) {
            var w = Math.max(1, parseInt(week, 10) || 1);
            var rng = this.weekRange(term, w);
            var all = Store.getJSON(STORAGE_KEYS.WEEKEND_STAY) || [];
            if (!Array.isArray(all)) all = [];
            var doc = {
                id: 'WS-' + String(term || '') + '-' + w,
                term: term,
                week: w,
                weekStart: rng.weekStart,
                weekEnd: rng.weekEnd,
                records: (records || []).filter(function (x) { return x && x.studentId; }),
                updatedAt: new Date().toISOString(),
                updatedBy: by || ''
            };
            var idx = -1;
            for (var i = 0; i < all.length; i++) {
                if (all[i] && all[i].term === term && Number(all[i].week) === w) { idx = i; break; }
            }
            if (idx >= 0) all[idx] = doc; else all.push(doc);
            Store.setJSON(STORAGE_KEYS.WEEKEND_STAY, all);
            return doc;
        },
        summary: function (term, week, boarders) {
            var n = Math.max(0, parseInt(boarders, 10) || 0);
            var doc = this.get(term, week);
            // 口径（最终版）：默认全部留校，records 只登记离校的人（stay:false + reason）
            if (!doc) return { registered: false, boarders: n, stay: n, left: 0, doc: null };
            var left = (doc.records || []).filter(function (r) { return r && r.stay === false; }).length;
            if (left > n) left = n;
            return { registered: true, boarders: n, stay: n - left, left: left, doc: doc };
        }
    };


    /* ========== 智能身份识别（v49）==========
       同一个人在不同批次导出的名册里，工号、内部 id、职务写法都可能不同。
       只按「工号 / id」认人，就会把同一人当成两个人写进名册，课程、考勤、
       绩效等明细随之翻倍。这里按「人」的固有属性建立强身份键：
         证件号 > 姓名+手机 > 姓名+生日+性别 > 姓名+入职日期+部门 > 姓名+地址
       判定规则（严格，绝不误合并真同名）：
         · 姓名不同            -> 一定不是同一人
         · 证件号相同且非空    -> 同一人（铁证）
         · 证件号冲突且都非空  -> 需 2 项以上其它强键吻合才认（容忍录入笔误）
         · 至少一方无证件号    -> 1 项其它强键吻合即认
         · 完全无吻合键        -> 保留两条，交人工核对（宁可留，不可错并）
       合并时保留字段最完整的一条，其余记录登记 id/工号别名，
       所有明细引用统一改写到保留记录，信息不丢。 */
    var Identity = (function () {
        function norm(v) {
            return String(v == null ? '' : v).replace(/[\s\-]/g, '').toUpperCase();
        }
        function strongKeys(r) {
            var n = norm(r.name), idc = norm(r.idCard), ph = norm(r.phone),
                bir = norm(r.birthday), hire = norm(r.hireDate), dep = norm(r.department),
                addr = norm(r.address), g = norm(r.gender);
            var o = [];
            if (idc) o.push('IDC|' + idc);
            if (ph && n) o.push('PH|' + n + '|' + ph);
            if (bir && n && g) o.push('BIR|' + n + '|' + g + '|' + bir);
            if (hire && n && dep) o.push('HIR|' + n + '|' + dep + '|' + hire);
            if (addr && n) o.push('ADDR|' + n + '|' + addr);
            return o;
        }
        function samePerson(a, b) {
            if (!a || !b) return false;
            var na = norm(a.name), nb = norm(b.name);
            if (!na || na !== nb) return false;
            var ia = norm(a.idCard), ib = norm(b.idCard);
            if (ia && ib && ia === ib) return true;
            var ka = strongKeys(a).filter(function (x) { return x.indexOf('IDC|') !== 0; });
            var kb = {}; strongKeys(b).forEach(function (x) { kb[x] = 1; });
            var hits = 0;
            ka.forEach(function (x) { if (kb[x]) hits++; });
            if (ia && ib && ia !== ib) return hits >= 2;
            return hits >= 1;
        }
        function fullness(r) {
            var f = ['teacherNo', 'studentNo', 'name', 'gender', 'idCard', 'nativePlace',
                'ethnicity', 'education', 'birthday', 'address', 'position', 'phone',
                'phone2', 'hireDate', 'department', 'remark', 'staffCat', 'noTeach',
                'term', 'photo'];
            var n = 0;
            f.forEach(function (k) { if (r[k] != null && String(r[k]).trim() !== '') n++; });
            if (r.staffCat) n += 3;
            if (r.noTeach !== undefined) n += 1;
            if (/学年/.test(String(r.term || ''))) n += 2;
            return n;
        }
        function fillEmpty(keep, other) {
            Object.keys(other).forEach(function (k) {
                if (k === 'id' || k === 'aliasNos') return;
                if (keep[k] == null || String(keep[k]).trim() === '') {
                    var v = other[k];
                    if (v != null && String(v).trim() !== '') keep[k] = v;
                }
            });
        }
        /* 学生用更严的判定：学号或证件号其一相同才认。
           学生地址是「二队」这类粗粒度村队名，同名不同人极常见；
           生日/监护人/班级也常不同，绝不能拿教职工那套强键去套，
           否则会把两个真学生并成一个（丢人比留重复严重得多）。 */
        function sameStudent(a, b) {
            if (!a || !b) return false;
            var na = norm(a.name), nb = norm(b.name);
            if (!na || na !== nb) return false;
            var ia = norm(a.idCard), ib = norm(b.idCard);
            if (ia && ib && ia === ib) return true;
            var sa = norm(a.studentNo || a.sid || a.no);
            var sb = norm(b.studentNo || b.sid || b.no);
            if (sa && sb && sa === sb) return true;
            return false;
        }
        function dedupePeople(list, kind) {
            var isStu = (kind === 'STUDENTS');
            var isSame = isStu ? sameStudent : samePerson;
            var groups = [];
            (list || []).forEach(function (r) {
                if (!r || typeof r !== 'object') return;
                var hit = null;
                for (var i = 0; i < groups.length; i++) {
                    if (isSame(groups[i].keep, r)) { hit = groups[i]; break; }
                }
                if (!hit) { groups.push({ keep: r, members: [r] }); return; }
                hit.members.push(r);
                if (fullness(r) > fullness(hit.keep)) hit.keep = r;
            });
            var alias = {}, noAlias = {}, kept = [], merged = 0;
            groups.forEach(function (g) {
                var k = g.keep, aliasNos = [];
                var kno = k.teacherNo || k.studentNo;
                g.members.forEach(function (m) {
                    if (m === k) return;
                    merged++;
                    if (m.id != null && k.id != null && String(m.id) !== String(k.id)) {
                        alias[String(m.id)] = String(k.id);
                    }
                    var no = m.teacherNo || m.studentNo;
                    if (no && String(no) !== String(kno || '')) {
                        aliasNos.push(String(no));
                        if (kno) noAlias[String(no)] = String(kno);
                    }
                    fillEmpty(k, m);
                });
                if (aliasNos.length) {
                    k.aliasNos = (k.aliasNos || []).concat(aliasNos.filter(function (x) {
                        return (k.aliasNos || []).indexOf(x) < 0;
                    }));
                }
                kept.push(k);
            });
            return { kept: kept, alias: alias, noAlias: noAlias, merged: merged };
        }
        function dedupeById(list) {
            var seen = {}, kept = [], dropped = 0;
            (list || []).forEach(function (r) {
                if (!r) return;
                var k = (r.id != null) ? ('id:' + String(r.id)) : ('raw:' + JSON.stringify(r));
                if (seen[k]) { dropped++; return; }
                seen[k] = 1; kept.push(r);
            });
            return { kept: kept, dropped: dropped };
        }
        function courseKey(r) {
            return [r.term, r.teacherId, r.classId, r.subjectId]
                .map(function (x) { return String(x == null ? '' : x); }).join('|');
        }
        function dedupeCourses(list) {
            var seen = {}, kept = [], dropped = 0;
            (list || []).forEach(function (r) {
                if (!r) return;
                var k = courseKey(r);
                if (seen[k]) { dropped++; return; }
                seen[k] = 1; kept.push(r);
            });
            return { kept: kept, dropped: dropped };
        }
        /* 递归按别名改写引用：只改「值恰好等于某个旧 id/工号」的字符串，
           不动字段名，也不会误伤 scores 之类以 item id 为键的对象。 */
        function rewriteRefs(v, alias) {
            if (v == null) return v;
            if (typeof v === 'string') return alias[v] != null ? alias[v] : v;
            if (Array.isArray(v)) {
                for (var i = 0; i < v.length; i++) v[i] = rewriteRefs(v[i], alias);
                return v;
            }
            if (typeof v === 'object') {
                Object.keys(v).forEach(function (k) { v[k] = rewriteRefs(v[k], alias); });
                return v;
            }
            return v;
        }
        /* 对「数据集名 -> 数据」的对象做整体净化（包内 / 本机通用） */
        function sanitizeData(data) {
            var stat = { teachers: 0, students: 0, courses: 0, byId: 0, refs: 0, alias: {} };
            var alias = {};
            ['TEACHERS', 'STUDENTS'].forEach(function (kind) {
                var list = data[kind];
                if (!Array.isArray(list) || !list.length) return;
                var res = dedupePeople(list, kind);
                if (!res.merged) return;
                data[kind] = res.kept;
                stat[kind === 'TEACHERS' ? 'teachers' : 'students'] = res.merged;
                /* 只把「旧 id → 保留 id」放进全局改写表。旧工号只记在档案的
                   aliasNos 里备查，不参与全局字符串替换：工号短、可能与
                   其它字段的值偶然相同，严格起见不做模糊改写。 */
                Object.keys(res.alias).forEach(function (k) { alias[k] = res.alias[k]; });
            });
            ['CLASSES', 'GRADES', 'SUBJECTS', 'TEACHER_EVAL_ITEMS', 'CLASS_EVAL_ITEMS',
                'TEACHER_EVAL_ROUNDS', 'DORM_ROOMS', 'DISCIPLINE_HANDLINGS'].forEach(function (kind) {
                var list = data[kind];
                if (!Array.isArray(list) || !list.length) return;
                var res = dedupeById(list);
                if (res.dropped) { data[kind] = res.kept; stat.byId += res.dropped; }
            });
            if (Object.keys(alias).length) {
                Object.keys(data).forEach(function (k) {
                    if (k === 'TEACHERS' || k === 'STUDENTS') return;
                    try {
                        var before = JSON.stringify(data[k]);
                        data[k] = rewriteRefs(data[k], alias);
                        if (JSON.stringify(data[k]) !== before) stat.refs++;
                    } catch (e) { }
                });
            }
            if (Array.isArray(data.COURSES) && data.COURSES.length) {
                var c = dedupeCourses(data.COURSES);
                if (c.dropped) { data.COURSES = c.kept; stat.courses = c.dropped; }
            }
            stat.alias = alias;
            return stat;
        }
        /* 本机全库自愈：读出所有已登记数据集 -> 净化 -> 写回有变化的部分 */
        function sanitizeLocal() {
            var keyOf = {};
            Object.keys(STORAGE_KEYS).forEach(function (name) { keyOf[name] = STORAGE_KEYS[name]; });
            var extra = ['teacher_salary_score_records', 'sj_moral_ledger_v1', 'sj_weekend_stay_v1',
                'sj_dorm_room_cfg_v1', 'sj_dorm_movements', 'sj_student_movements',
                'sj_teacher_discipline_handlings', 'sj_class_eval_records',
                'sj_teacher_eval_records', 'sj_teacher_attendance', 'sj_exam_invigilation',
                'sj_grading_tasks', 'sj_schedule_timetable', 'sj_schedule_hours',
                'sj_week_duty_v1', 'sj_dorm_stay_v1', 'sj_weekend_stay'];
            extra.forEach(function (k) { if (!keyOf[k]) keyOf[k] = k; });
            var data = {}, storeFor = {};
            Object.keys(keyOf).forEach(function (name) {
                var key = keyOf[name];
                var v = Store.getJSON(key);
                if (v !== null && v !== undefined) { data[name] = v; storeFor[name] = key; }
            });
            var stat = sanitizeData(data);
            Object.keys(data).forEach(function (name) {
                var key = storeFor[name];
                var old = null;
                try { old = Store.getJSON(key); } catch (e) { }
                if (JSON.stringify(old) !== JSON.stringify(data[name])) {
                    Store.setJSON(key, data[name]);
                }
            });
            return stat;
        }
        return {
            norm: norm, strongKeys: strongKeys, samePerson: samePerson,
            fullness: fullness, dedupePeople: dedupePeople, dedupeById: dedupeById,
            dedupeCourses: dedupeCourses, courseKey: courseKey, rewriteRefs: rewriteRefs,
            sanitizeData: sanitizeData, sanitizeLocal: sanitizeLocal
        };
    })();

    global.SJ = {
        ENV: ENV,
        Store: Store,
        Auth: Auth,
        FileSaver: FileSaver,
        Identity: Identity,
        Utils: Utils,
        Dao: Dao,
        ScorePayPolicy: ScorePayPolicy,
        KEYS: STORAGE_KEYS,
        CascadePolicy: CASCADE_POLICY,
        RegistryClearPolicy: REGISTRY_CLEAR_POLICY,
        BlobDbName: BLOB_DB_NAME,
        BlobStore: BlobStore,
        DataBackup: DataBackup,
        WeekendStay: WeekendStay,
        AdminGuard: AdminGuard,
        Dialog: Dialog,
        SCHOOL: SCHOOL,
        SCHOOL_KEY: SCHOOL_KEY,
        SCHOOL_START_DATE: SCHOOL_START_DATE,
        saveSchool: saveSchool,
        onReady: onReady,
        initDefaultData: initDefaultData,
        ensureDefaultGrades: ensureDefaultGrades,
        ensureClassesFromStudents: ensureClassesFromStudents,
        cleanupOrphanedClasses: cleanupOrphanedClasses,
        repairDanglingClasses: repairDanglingClasses
    };

    // 数字输入框：鼠标滚轮滚动页面时不误改数值（聚焦时滚轮先失焦）
    document.addEventListener('wheel', function (e) {
        var el = e.target;
        if (el && el.tagName === 'INPUT' && el.type === 'number' && document.activeElement === el) el.blur();
    }, { passive: true });

    // 表格页操作按钮归位：页头的按钮并进表格工具条，不再悬在表格上方留一排空白
    (function () {
        var SKIP_PAGES = /student-detail|teacher-detail|award-management|week-duty/; // 详情页/报表页的按钮本就属于页头
        var dock = function () {
            if (SKIP_PAGES.test(location.pathname)) return;
            var heads = document.querySelectorAll('.page-header .ds-head-actions');
            for (var i = 0; i < heads.length; i++) {
                var head = heads[i];
                if (head.getAttribute('data-sj-docked') === '1') continue;
                var header = head.closest('.page-header');
                if (!header) continue;
                // 页头下面可能先有一排统计条，真正的表格面板在后，往后找最多 4 个兄弟
                var panel = null, sib = header.nextElementSibling, guard = 0;
                while (sib && guard++ < 4) {
                    if (sib.classList && sib.classList.contains('panel') && sib.querySelectorAll('.panel-toolbar').length === 1) { panel = sib; break; }
                    sib = sib.nextElementSibling;
                }
                if (!panel) continue;
                var toolbar = panel.querySelector('.panel-toolbar');
                var act = toolbar.querySelector('.btn-group-action');
                if (!act) {
                    act = document.createElement('div');
                    act.className = 'btn-group-action';
                    toolbar.appendChild(act);
                }
                while (head.firstElementChild) {
                    var node = head.firstElementChild;
                    var label = (node.textContent || '').trim();
                    // 搜索/重置这类按钮跟着搜索框走，其余操作按钮并到工具条右侧动作组
                    if (/^(搜索|重置|查询|筛选)$/.test(label) && toolbar.querySelector('.search-box')) {
                        toolbar.querySelector('.search-box').appendChild(node);
                    } else {
                        act.appendChild(node);
                    }
                }
                head.parentNode.removeChild(head);
                head.setAttribute('data-sj-docked', '1');
                // 动作组排序：主按钮在前，次要在后，「更多」永远收在最后
                var rank = function (el) {
                    if (el.classList && el.classList.contains('ds-more')) return 3;
                    if (el.classList && el.classList.contains('btn-primary')) return 0;
                    return 1;
                };
                Array.prototype.slice.call(act.children)
                    .sort(function (a, b) { return rank(a) - rank(b); })
                    .forEach(function (el) { act.appendChild(el); });
            }
        };
        var run = function () {
            if (window.MutationObserver) {
                var queued = false;
                new MutationObserver(function () {
                    if (queued) return; queued = true;
                    requestAnimationFrame(function () { queued = false; dock(); });
                }).observe(document.body, { childList: true, subtree: true });
            }
            dock();
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
        else run();
    })();

    // 下拉占位态：未选值（value === ''）时文字走次要色，选后回到正文色，避免“请选择X”与真实选项一样亮
    (function () {
        var mark = function (sel) {
            var s = sel || document.querySelectorAll('.form-select');
            for (var i = 0; i < s.length; i++) {
                var el = s[i];
                if (!el.getAttribute('data-sj-ph')) { el.setAttribute('data-sj-ph', '1'); }
                el.classList.toggle('is-placeholder', el.value === '');
            }
        };
        var ready = function () {
            mark();
            document.addEventListener('change', function (e) {
                var t = e.target;
                if (t && t.classList && t.classList.contains('form-select')) mark([t]);
            }, true);
            if (window.MutationObserver) {
                var queued = false;
                new MutationObserver(function () {
                    if (queued) return;
                    queued = true;
                    requestAnimationFrame(function () { queued = false; mark(); });
                }).observe(document.body, { childList: true, subtree: true });
            }
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
        else ready();
    })();

    // ===== 教师考核维度分值统一口径（唯一权威，任何页面打开后都归一到此表，避免多页互相覆盖） =====
    // 文明班级 100 = 环境区卫生20 + 两操20 + 纪律20 + 学生出勤20 + 校服10 + 校卡10
    // 文明宿舍 100 = 宿舍卫生30 + 内务整理25 + 就寝纪律25 + 安全用电20
    // 环境区卫生/校服/校卡 登记「不合格人次/次数」，得分 = 满分 − 满分×人次÷（3×5）
    SJ.EvalItems = SJ.EvalItems || {};
    SJ.EvalItems.MORAL_SPEC = {
        '文明班级': [100, 100],
        '文明宿舍': [100, 100],
        '环境区卫生': [20, 3],
        '两操': [20, 12],
        '纪律': [20, 0],
        '学生出勤': [20, 0],
        '校服': [10, 2],
        '校卡': [10, 2],
        '宿舍卫生': [30, 0],
        '内务整理': [25, 0],
        '就寝纪律': [25, 0],
        '安全用电': [20, 0],
        // 「两操」12 + 「班级黑板报」8 = 考核「德育」20 分（班主任班级职责，值周登记每周打分）
        '班级黑板报': [8, 8]
    };
    SJ.EvalItems.normalizeMoral = function (silent) {
        var list = SJ.Dao.list(SJ.KEYS.TEACHER_EVAL_ITEMS);
        if (!Array.isArray(list) || !list.length) return false;
        var changed = false;
        list.forEach(function (it) {
            if (!it || it.category !== '德育管理') return;
            var spec = SJ.EvalItems.MORAL_SPEC[it.name];
            if (!spec) return;
            if (parseFloat(it.maxScore) !== spec[0]) { it.maxScore = spec[0]; changed = true; }
            if (parseFloat(it.weight) !== spec[1]) { it.weight = spec[1]; changed = true; }
        });
        if (changed && !silent) SJ.Dao.save(SJ.KEYS.TEACHER_EVAL_ITEMS, list);
        else if (changed) SJ.Dao.save(SJ.KEYS.TEACHER_EVAL_ITEMS, list);
        return changed;
    };
    (function () {
        var run = function () { try { SJ.EvalItems.normalizeMoral(true); } catch (e) { } };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
        else run();
        // 各页面内的历史迁移在解析阶段会改写德育分值，这里在解析完成后（0ms / 150ms）再归一一次，保证任何打开顺序最终一致
        setTimeout(run, 0);
        setTimeout(run, 150);
    })();

    /* ========== 证件照目录同步（File System Access API）==========
     * 浏览器不允许脚本直接读本地图片，但允许用户**手动授权一次文件夹**。
     * 授权后句柄存 IndexedDB，之后打开详情/导出可自动取到图片并写入档案。
     */
    SJ.PhotoDir = (function () {
        var DB_NAME = 'sj_photo_dir';
        var STORE = 'handles';
        var KEY = 'root';

        function openDb() {
            return new Promise(function (resolve, reject) {
                var req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = function () {
                    if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
                };
                req.onsuccess = function () { resolve(req.result); };
                req.onerror = function () { reject(req.error); };
            });
        }

        function idbGet(key) {
            return openDb().then(function (db) {
                return new Promise(function (resolve) {
                    var tx = db.transaction(STORE, 'readonly');
                    var r = tx.objectStore(STORE).get(key);
                    r.onsuccess = function () { resolve(r.result || null); };
                    r.onerror = function () { resolve(null); };
                });
            }).catch(function () { return null; });
        }

        function idbSet(key, val) {
            return openDb().then(function (db) {
                return new Promise(function (resolve) {
                    var tx = db.transaction(STORE, 'readwrite');
                    tx.objectStore(STORE).put(val, key);
                    tx.oncomplete = function () { resolve(true); };
                    tx.onerror = function () { resolve(false); };
                });
            }).catch(function () { return false; });
        }

        /** 让用户选一次证件照根目录，并记下句柄 */
        function pick() {
            if (!window.showDirectoryPicker) {
                return Promise.reject(new Error('当前浏览器不支持文件夹授权，请用「导入证件照」按钮'));
            }
            return window.showDirectoryPicker({ id: 'sj-photo-dir', mode: 'read' })
                .then(function (handle) {
                    return idbSet(KEY, handle).then(function () { return handle; });
                });
        }

        function getSaved() {
            return idbGet(KEY);
        }

        /** 校验/申请读权限 */
        function ensurePermission(handle) {
            var opts = { mode: 'read' };
            if (!handle || !handle.queryPermission) return Promise.resolve(false);
            return handle.queryPermission(opts).catch(function () { return 'denied'; }).then(function (st) {
                if (st === 'granted') return true;
                if (!handle.requestPermission) return false;
                return handle.requestPermission(opts).catch(function () { return 'denied'; }).then(function (s2) {
                    return s2 === 'granted';
                });
            });
        }

        function isImg(name) { return /\.(jpe?g|png|webp|bmp)$/i.test(name || ''); }

        function collect(dir, depth, out) {
            out = out || [];
            if (depth < 0) return Promise.resolve(out);
            var it = dir.entries();
            function step() {
                return it.next().then(function (res) {
                    if (res.done) return out;
                    var name = res.value[0];
                    var handle = res.value[1];
                    if (handle.kind === 'directory') {
                        return collect(handle, depth - 1, out).then(step);
                    }
                    if (isImg(name)) out.push({ name: name, handle: handle });
                    return step();
                });
            }
            return step();
        }

        function keyOf(name) {
            return String(name || '').replace(/\.[^.]+$/, '').replace(/\s+/g, '').toLowerCase();
        }

        /** File → 压缩后的 dataURL（400px 长边，JPEG） */
        function toDataUrl(file, maxSize, quality) {
            return new Promise(function (resolve) {
                var url = URL.createObjectURL(file);
                var img = new Image();
                img.onload = function () {
                    try {
                        var w = img.naturalWidth, h = img.naturalHeight;
                        var scale = Math.min(1, (maxSize || 400) / Math.max(w, h));
                        var c = document.createElement('canvas');
                        c.width = Math.max(1, Math.round(w * scale));
                        c.height = Math.max(1, Math.round(h * scale));
                        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                        var d = c.toDataURL('image/jpeg', quality || 0.86);
                        URL.revokeObjectURL(url);
                        resolve(d);
                    } catch (e) {
                        URL.revokeObjectURL(url);
                        resolve('');
                    }
                };
                img.onerror = function () { URL.revokeObjectURL(url); resolve(''); };
                img.src = url;
            });
        }

        var _index = null;

        /** 建索引：文件名 → {handle} */
        function buildIndex(handle, force) {
            if (_index && !force) return Promise.resolve(_index);
            return collect(handle, 2, []).then(function (list) {
                var map = {};
                list.forEach(function (f) { map[keyOf(f.name)] = f.handle; });
                _index = map;
                return map;
            });
        }

        function fileFor(handle, name) {
            return buildIndex(handle).then(function (map) {
                var h = map[keyOf(name)];
                if (!h) return null;
                return h.getFile();
            });
        }

        /** 取某个人的证件照 dataURL（优先数据中心自动查找；无授权/无文件返回 ''） */
        function getPhotoFor(name, kind, term) {
            if (!name) return Promise.resolve('');
            // 优先：Electron 数据中心「证件照\{学期}\学生|教职工\{姓名}.jpg」自动查找，
            // 无需在页面手动绑定目录；找不到再回退到旧的绑定目录方式。
            try {
                var __nb = window.NativeBridge;
                if (__nb && typeof __nb.findPhoto === 'function') {
                    var __term = term || (SJ.Utils && SJ.Utils.getCurrentTerm && SJ.Utils.getCurrentTerm());
                    var __kinds = kind ? [kind] : ['teacher', 'student'];
                    for (var __i = 0; __i < __kinds.length; __i++) {
                        var __auto = __nb.findPhoto(__kinds[__i], name, __term);
                        if (__auto) return Promise.resolve(__auto);
                    }
                }
            } catch (e) {}
            return getSaved().then(function (handle) {
                if (!handle) return '';
                return ensurePermission(handle).then(function (ok) {
                    if (!ok) return '';
                    return fileFor(handle, name).then(function (file) {
                        if (!file) return '';
                        return toDataUrl(file, 1200, 0.92);
                    });
                });
            }).catch(function () { return ''; });
        }

        /** 批量同步：把目录里能对上名字的照片写入档案，返回 {matched, total, unmatched} */
        function syncAll(handle, kinds) {
            kinds = kinds || ['student', 'teacher'];
            return buildIndex(handle, true).then(function (map) {
                var result = { matched: 0, unmatched: [], total: 0 };
                var tasks = [];
                kinds.forEach(function (kind) {
                    var key = kind === 'student' ? SJ.KEYS.STUDENTS : SJ.KEYS.TEACHERS;
                    var people = (SJ.Utils && SJ.Utils.getCurrentTerm)
                        ? (SJ.Dao.listByTerm(key, SJ.Utils.getCurrentTerm()) || [])
                        : (SJ.Dao.list(key) || []);
                    if (!people.length) people = SJ.Dao.list(key) || [];
                    people.forEach(function (p) {
                        var k = keyOf(p.name);
                        if (!k || !map[k]) return;
                        result.total++;
                        tasks.push(map[k].getFile().then(function (file) {
                            return toDataUrl(file, 1200, 0.92);
                        }).then(function (dataUrl) {
                            if (dataUrl) {
                                SJ.Dao.patch(key, p.id, { photo: dataUrl });
                                result.matched++;
                            }
                        }).catch(function () { }));
                    });
                });
                return Promise.all(tasks).then(function () { return result; });
            });
        }

        return {
            pick: pick,
            getSaved: getSaved,
            ensurePermission: ensurePermission,
            getPhotoFor: getPhotoFor,
            syncAll: syncAll,
            toDataUrl: toDataUrl,
            supported: function () { return !!window.showDirectoryPicker; }
        };
    })();


    /* ===== 学籍异动 → 名册「备注」列：跟随最近一次异动（五个系统共用口径） =====
       规则：
       1) 取该生最近一条「非入学」异动（比较 日期 + 创建时间），显示「类型 日期（原因）」；
       2) 无流水（历史导入/手工改状态）时回退到主档状态：退学 / 开除；
       3) 同时供：名册表格（带色标签）、打印、TXT / Excel 导出、列表搜索。 */
    var MoveNote = (function () {
        var _cache = { key: null, map: null };
        function all() {
            try { return (global.SJ.Dao.list(global.SJ.KEYS.STUDENT_MOVEMENTS) || []); } catch (e) { return []; }
        }
        function lastMap() {
            var arr = all();
            var last = arr.length ? arr[arr.length - 1] : null;
            var key = arr.length + '#' + (last ? (last.createdAt || '') + '#' + (last.id || '') : '');
            if (_cache.key === key && _cache.map) return _cache.map;
            var map = {};
            arr.forEach(function (m) {
                if (!m || !m.studentId || !m.type || m.type === '入学') return;
                var k = String(m.date || '') + '#' + String(m.createdAt || 0);
                if (!map[m.studentId] || k >= map[m.studentId].k) map[m.studentId] = { m: m, k: k };
            });
            _cache.key = key; _cache.map = map;
            return map;
        }
        function of(s) {
            if (!s || !s.id) return null;
            var hit = lastMap()[s.id];
            if (hit) return hit.m;
            var st = s.status || (s.dropout ? '退学' : '在读');
            if (st === '退学' || st === '开除') {
                return { type: st, date: s.statusDate || s.dropoutDate || '', reason: '', _fallback: true };
            }
            return null;
        }
        function label(m) {
            if (!m) return '';
            return (m.type || '') + (m.date ? ' ' + m.date : '') + (m.reason ? '（' + m.reason + '）' : '');
        }
        function cls(m) {
            return ({ '退学': 'tag-dropout', '开除': 'tag-expel', '休学': 'tag-suspend', '转学': 'tag-transfer', '复学': 'tag-reading' })[m && m.type] || 'tag-reading';
        }
        function tip(m) {
            return [m.type, m.date,
                m.reason ? '原因：' + m.reason : '',
                m.returnDate ? '返校：' + m.returnDate : '',
                m.operator ? '经办：' + m.operator : '',
                m.approver ? '审批：' + m.approver : '',
                m.docId ? '单据：' + m.docId : '',
                m.remark ? '描述：' + m.remark : ''
            ].filter(function (x) { return x; }).join(' · ');
        }
        // 纯文本（打印 / 导出 / 搜索）
        function text(s) { return label(of(s)); }
        // 带色标签（名册表格）
        function html(s) {
            var m = of(s);
            if (!m) return '';
            return '<span class="roster-status-tag ' + cls(m) + '" title="' +
                global.SJ.Utils.escape(tip(m)) + '">' + global.SJ.Utils.escape(label(m)) + '</span>';
        }
        return { of: of, label: label, text: text, html: html, cls: cls, tip: tip };
    })();
    global.SJ.MoveNote = MoveNote;


    /* ===== [SJ_PERF5] 大表格条件窗口化 + 打印让出界面线程 ===== */
    (function () {
        if (global.__sjPerf5Installed) return;
        global.__sjPerf5Installed = 1;
        global.__sjTwRendering = false;

        // 浏览器 window.print 无法放进 Worker；先让出一帧让按钮状态/提示绘制完成再弹对话框。
        try {
            var rawPrint = global.print ? global.print.bind(global) : null;
            if (rawPrint) global.print = function () { global.setTimeout(function () { rawPrint(); }, 0); };
        } catch (e) {}

        var THRESHOLD = 1000, BUFFER = 20;
        function scrollerOf(el) {
            var p = el.parentElement;
            while (p && p !== document.body) {
                try {
                    var st = getComputedStyle(p);
                    if (/(auto|scroll)/.test(st.overflowY) && p.scrollHeight > p.clientHeight + 40) return p;
                } catch (e) {}
                p = p.parentElement;
            }
            return null;
        }
        function attach(tb) {
            if (tb.__sjTw || global.__SJ_TABLE_WINDOW_OFF__ || global.__sjTwRendering) return;
            var body = tb.tBodies[0];
            if (!body || body.rows.length <= THRESHOLD) return;
            var layoutFixed = false;
            try { layoutFixed = getComputedStyle(tb).tableLayout === 'fixed'; } catch (e) {}
            // 没有明确列宽定义时跳过，避免窗口化后列宽随可视行内容抖动
            if (!layoutFixed && !tb.querySelector('colgroup')) return;
            var first = body.rows[0];
            var cols = first && first.cells ? first.cells.length : 0;
            if (!cols) return;
            var rowH = 30;
            try { rowH = first.getBoundingClientRect().height || first.offsetHeight || 30; } catch (e) {}
            if (!(rowH > 0)) rowH = 30;
            var htmls = [];
            for (var i = 0; i < body.rows.length; i++) htmls.push(body.rows[i].outerHTML);
            tb.__sjTw = { htmls: htmls, rowH: rowH, cols: cols, sc: scrollerOf(tb), body: body, last: -1, lastEnd: -1 };
            render(tb, true);
            var ticking = false;
            function onScroll() {
                if (ticking) return;
                ticking = true;
                (global.requestAnimationFrame || function (f) { global.setTimeout(f, 16); })(function () {
                    ticking = false; render(tb, false);
                });
            }
            global.addEventListener('scroll', onScroll, true);
            global.addEventListener('resize', onScroll, true);
        }
        function render(tb, force) {
            var st = tb.__sjTw;
            if (!st || !st.body.isConnected) return;
            var scNow = scrollerOf(tb);
            if (scNow !== st.sc) { st.sc = scNow; st.last = -1; }
            var pos, view, srTop = 0;
            if (st.sc) {
                pos = st.sc.scrollTop || 0; view = st.sc.clientHeight;
                try { srTop = st.sc.getBoundingClientRect().top; } catch (e) {}
            } else { pos = global.scrollY || document.documentElement.scrollTop || 0; view = global.innerHeight; }
            var top = 0;
            try { top = tb.getBoundingClientRect().top; } catch (e) {}
            var offset = top - srTop + pos;
            var start = Math.max(0, Math.floor((pos - offset) / st.rowH) - BUFFER);
            var count = Math.ceil(view / st.rowH) + BUFFER * 2 + 2;
            var end = Math.min(st.htmls.length, start + count);
            if (!force && st.last === start && st.lastEnd === end) return;
            st.last = start; st.lastEnd = end;
            var topH = start * st.rowH, botH = (st.htmls.length - end) * st.rowH;
            var spacerTop = topH > 0 ? '<tr class="sj-tw-spacer" style="height:' + topH + 'px"><td colspan="' + st.cols + '" style="padding:0;border:0;height:' + topH + 'px"></td></tr>' : '';
            var spacerBot = botH > 0 ? '<tr class="sj-tw-spacer" style="height:' + botH + 'px"><td colspan="' + st.cols + '" style="padding:0;border:0;height:' + botH + 'px"></td></tr>' : '';
            global.__sjTwRendering = true;
            try { st.body.innerHTML = spacerTop + st.htmls.slice(start, end).join('') + spacerBot; }
            finally { global.__sjTwRendering = false; }
        }
        var pending = false;
        function scan() {
            try { var tbs = document.querySelectorAll('table'); for (var i = 0; i < tbs.length; i++) attach(tbs[i]); } catch (e) {}
        }
        function scheduleScan() {
            if (pending) return;
            pending = true;
            global.setTimeout(function () { pending = false; scan(); }, 120);
        }
        function boot() {
            try {
                if (global.MutationObserver && document.body) {
                    var mo = new MutationObserver(function (muts) {
                        if (global.__sjTwRendering) return;
                        for (var i = 0; i < muts.length; i++) {
                            var n = muts[i].target;
                            if (n && (n.nodeName === 'TBODY' || n.nodeName === 'TABLE' || (n.querySelector && n.querySelector('table')))) { scheduleScan(); return; }
                        }
                    });
                    mo.observe(document.body, { childList: true, subtree: true });
                }
            } catch (e) {}
            scheduleScan();
            document.addEventListener('sj:store-synced', scheduleScan, false);
        }
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, false);
        else boot();
        global.SJ.TableWindow = { scan: scan, threshold: THRESHOLD };
    })();

})(window);
