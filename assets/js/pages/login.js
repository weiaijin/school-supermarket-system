
/* ==================== 登录页模块（独立版） ==================== */
window.LoginPage = (function () {
    var rendered = false;

    function html() {
        return '' +
            '<div class="login-wrap">' +
            '  <div class="login-marquee">' +
            '    <div class="login-marquee-track">' +
            '      <span class="login-marquee-text">欢迎使用榮玲康胶队中小学校超市管理系统！本系统涵盖商品台账、进货登记、销售登记、库存盘点、过期损耗与盈利统计等功能；日常操作请及时备份数据，避免数据丢失。</span>' +
            '    </div>' +
            '  </div>' +
            '  <div class="login-toast" id="loginToast" role="status" aria-live="polite">' +
            '    <i class="bi bi-info-circle-fill"></i><span class="login-toast-text"></span>' +
            '  </div>' +
            '  <div class="login-box">' +
            '    <div class="login-header">' +
            '      <img class="login-logo" src="tupian/xuexiaoLOGO.png" alt="学校LOGO">' +
            '      <div class="login-header-text">' +
            '        <h2>校超市管理系统</h2>' +
            '        <p>榮玲康胶队中小学 · 校超市</p>' +
            '      </div>' +
            '    </div>' +
            '    <div class="login-body">' +
            '      <!-- 登录表单 -->' +
            '      <form class="login-form active" id="loginForm" autocomplete="off">' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">账号</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="text" class="form-control" id="loginUsername" placeholder="请输入账号" autocomplete="username">' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">密码</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="password" class="form-control" id="loginPassword" placeholder="请输入密码" autocomplete="current-password">' +
            '            <span class="login-password-toggle" id="toggleLoginPwd" title="显示/隐藏密码"><i class="bi bi-eye"></i></span>' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-row">' +
            '          <label><input type="checkbox" id="loginRemember"> 记住账号</label>' +
            '          <a id="goForgot">忘记密码？</a>' +
            '        </div>' +
            '        <button type="submit" class="login-submit-btn">登 录</button>' +
            '        <div class="login-footer-links">' +
            '          还没有账号？<a id="goRegister">设置账号</a>' +
            '        </div>' +
            '      </form>' +
            '      <!-- 注册 / 设置账号表单 -->' +
            '      <form class="login-form" id="registerForm" autocomplete="off">' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">账号</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="text" class="form-control" id="regUsername" placeholder="请输入账号">' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">密码</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="password" class="form-control" id="regPassword" placeholder="请输入密码（至少 6 位）">' +
            '            <span class="login-password-toggle" id="toggleRegPwd" title="显示/隐藏密码"><i class="bi bi-eye"></i></span>' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">确认密码</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="password" class="form-control" id="regPassword2" placeholder="请再次输入密码">' +
            '            <span class="login-password-toggle" id="toggleRegPwd2" title="显示/隐藏密码"><i class="bi bi-eye"></i></span>' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">密保问题</label>' +
            '          <select class="form-control" id="regQuestion">' +
            '            <option value="">请选择密保问题</option>' +
            '            <option>您的学校名称是？</option>' +
            '            <option>您的出生地是？</option>' +
            '            <option>您的母亲姓名是？</option>' +
            '            <option>您的小学名称是？</option>' +
            '            <option>您最喜欢的颜色是？</option>' +
            '          </select>' +
            '        </div>' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">密保答案</label>' +
            '          <input type="text" class="form-control" id="regAnswer" placeholder="请输入密保答案">' +
            '        </div>' +
            '        <button type="submit" class="login-submit-btn">注 册</button>' +
            '        <div class="login-footer-links">' +
            '          已有账号？<a id="goLoginFromReg">返回登录</a>' +
            '        </div>' +
            '      </form>' +
            '      <!-- 忘记密码表单 -->' +
            '      <form class="login-form" id="forgotForm" autocomplete="off">' +
            '        <div class="login-form-group">' +
            '          <label class="form-label">账号</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="text" class="form-control" id="forgotUsername" placeholder="请输入账号">' +
            '          </div>' +
            '        </div>' +
            '        <div class="login-form-group login-form-group-col" id="forgotQuestionGroup" style="display:none;">' +
            '          <label class="form-label" id="forgotQuestionLabel">密保问题</label>' +
            '          <input type="text" class="form-control" id="forgotAnswer" placeholder="请输入密保答案">' +
            '        </div>' +
            '        <div class="login-form-group" id="forgotNewPwdGroup" style="display:none;">' +
            '          <label class="form-label">新密码</label>' +
            '          <div class="login-input-with-icon">' +
                        '            <input type="password" class="form-control" id="forgotNewPwd" placeholder="请输入新密码（至少 6 位）">' +
            '            <span class="login-password-toggle" id="toggleForgotPwd" title="显示/隐藏密码"><i class="bi bi-eye"></i></span>' +
            '          </div>' +
            '        </div>' +
            '        <button type="submit" class="login-submit-btn" id="forgotSubmitBtn">下一步</button>' +
            '        <div class="login-footer-links">' +
            '          <a id="goLoginFromForgot">返回登录</a>' +
            '        </div>' +
            '      </form>' +
            '    </div>' +
            '  </div>' +
            '</div>';
    }

    var toastTimer = null;
    // 提示条跟随登录面板：显示在面板正下方居中
    function positionToast() {
        var box = document.querySelector('.login-box');
        var $t = $('#loginToast');
        if (!box || !$t.length) return;
        var rect = box.getBoundingClientRect();
        var h = $t.outerHeight() || 40;
        var top = rect.bottom + 14;
        if (top + h > window.innerHeight - 10) top = Math.max(70, window.innerHeight - h - 10);
        $t.css({ left: (rect.left + rect.width / 2) + 'px', top: top + 'px' });
    }
    function showMsg(text, type) {
        var $t = $('#loginToast');
        $t.removeClass('success error').addClass(type);
        $t.find('i').attr('class', 'bi ' + (type === 'success' ? 'bi-check-circle-fill' : 'bi-x-circle-fill'));
        $t.find('.login-toast-text').text(text);
        positionToast();
        $t.addClass('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(hideMsg, 2600);
    }
    function hideMsg() {
        clearTimeout(toastTimer);
        $('#loginToast').removeClass('show success error');
    }

    function switchForm(id) {
        $('.login-form').removeClass('active');
        $('#' + id).addClass('active');
    }

    /* 记住的账号 / 注册入口都依赖 Store 里的数据，而登录页为了不白屏是先画界面、
       后等 IndexedDB 就绪的（legacy-boot.js）。所以这里分成两步：先按当前快照画，
       存储就绪后再刷新一次，否则会出现"账号没回填、还显示『还没有账号？设置账号』"，
       但点登录又能进系统的怪现象。 */
    function applyRemembered() {
        var remembered = '';
        try { remembered = SJ.Auth.getRememberedAccount() || ''; } catch (e) { remembered = ''; }
        var $u = $('#loginUsername');
        if (!$u.length) return;
        if (remembered) {
            // 不清空用户已经敲进去的账号
            if (!$.trim($u.val())) $u.val(remembered);
            $('#loginRemember').prop('checked', true);
        } else {
            $('#loginRemember').prop('checked', false);
        }
    }
    function syncRegisterLink() {
        var hasAccount = false;
        try { hasAccount = (SJ.Auth.getAccounts() || []).length > 0; } catch (e) { hasAccount = false; }
        var $p = $('#goRegister').parent();
        if (!$p.length) return;
        if (hasAccount) $p.hide(); else $p.show();
    }
    function refreshState() {
        applyRemembered();
        syncRegisterLink();
    }

    function bindEvents() {
        // 已存在账号时不再开放「设置账号」入口，只允许登录（存储就绪后会再校正一次）
        syncRegisterLink();
        // 登录弹窗拖动
        (function () {
            var box = document.querySelector('.login-box');
            var header = box.querySelector('.login-header');
            var dragging = false, startX, startY, origLeft, origTop;
            header.addEventListener('mousedown', function (e) {
                if (e.target.closest('a,button,input,label')) return;
                dragging = true;
                var rect = box.getBoundingClientRect();
                box.style.transform = 'none';
                box.style.left = rect.left + 'px';
                box.style.top = rect.top + 'px';
                origLeft = rect.left;
                origTop = rect.top;
                startX = e.clientX;
                startY = e.clientY;
                e.preventDefault();
            });
            document.addEventListener('mousemove', function (e) {
                if (!dragging) return;
                box.style.left = (origLeft + e.clientX - startX) + 'px';
                box.style.top = (origTop + e.clientY - startY) + 'px';
            });
            document.addEventListener('mouseup', function () { dragging = false; });
        })();

        // 密码显示切换
        function togglePwd(inputId, btn) {
            var $i = $('#' + inputId);
            var isPwd = $i.attr('type') === 'password';
            $i.attr('type', isPwd ? 'text' : 'password');
            $(btn).find('i').toggleClass('bi-eye', !isPwd).toggleClass('bi-eye-slash', isPwd);
        }
        $('#toggleLoginPwd').on('click', function () { togglePwd('loginPassword', this); });
        $('#toggleRegPwd').on('click', function () { togglePwd('regPassword', this); });
        $('#toggleRegPwd2').on('click', function () { togglePwd('regPassword2', this); });
        $('#toggleForgotPwd').on('click', function () { togglePwd('forgotNewPwd', this); });

        // 表单切换
        $('#goRegister').on('click', function () { switchForm('registerForm'); });
        $('#goLoginFromReg').on('click', function () { switchForm('loginForm'); });
        $('#goForgot').on('click', function () { resetForgot(); switchForm('forgotForm'); });
        $('#goLoginFromForgot').on('click', function () { resetForgot(); switchForm('loginForm'); });

        // 回车键：跳到当前表单的下一个输入框；已是最后一个输入框时才提交
        $('.login-wrap').on('keydown', '.login-form input[type="text"], .login-form input[type="password"]', function (e) {
            if (e.key !== 'Enter' && e.keyCode !== 13) return;
            var $form = $(this).closest('form');
            var $fields = $form.find('input[type="text"], input[type="password"]').filter(function () {
                return !this.disabled && $(this).is(':visible');
            });
            var idx = $fields.index(this);
            if (idx > -1 && idx < $fields.length - 1) {
                e.preventDefault();
                $fields.eq(idx + 1).focus();
            } else {
                e.preventDefault();
                $form.trigger('submit');
            }
        });

        // 登录提交
        $('#loginForm').on('submit', function (e) {
            e.preventDefault();
            var username = $('#loginUsername').val().trim();
            var password = $('#loginPassword').val();
            var remember = $('#loginRemember').is(':checked');
            if (!username) { showMsg('请输入账号', 'error'); return; }
            if (!password) { showMsg('请输入密码', 'error'); return; }
            var lockLeft = SJ.Auth.lockRemain(username);
            if (lockLeft > 0) {
                showMsg('密码错误次数过多，请 ' + Math.ceil(lockLeft / 60000) + ' 分钟后再试', 'error');
                return;
            }
            var ok = SJ.Auth.login(username, password, remember);
            if (ok) {
                // 每次登录算一次「新进入」：首页校名横幅再播一次，页面内切换则不再重复
                try { sessionStorage.removeItem('sj_school_banner_shown'); } catch (e) {}
                showMsg('登录成功，正在进入系统…', 'success');
                setTimeout(function () { location.reload(); }, 600);
            } else if (SJ.Auth.lockRemain(username) > 0) {
                showMsg('密码连续错误 ' + SJ.Auth._LOCK_MAX + ' 次，账号已锁定 ' + Math.round(SJ.Auth._LOCK_MS / 60000) + ' 分钟', 'error');
            } else {
                showMsg('账号或密码错误', 'error');
            }
        });

        // 注册提交
        $('#registerForm').on('submit', function (e) {
            e.preventDefault();
            if (SJ.Auth.getAccounts().length > 0) {
                showMsg('系统已注册账号，请直接登录', 'error');
                switchForm('loginForm');
                return;
            }
            var username = $('#regUsername').val().trim();
            var password = $('#regPassword').val();
            var password2 = $('#regPassword2').val();
            var question = $('#regQuestion').val();
            var answer = $('#regAnswer').val().trim();
            if (password !== password2) { showMsg('两次输入的密码不一致', 'error'); return; }
            var res = SJ.Auth.register(username, password, question, answer);
            if (res.ok) {
                showMsg('账号注册成功，请登录', 'success');
                $('#goRegister').parent().hide();
                setTimeout(function () {
                    $('#loginUsername').val(username);
                    switchForm('loginForm');
                    showMsg('账号注册成功，请登录', 'success');
                }, 800);
            } else {
                showMsg(res.msg || '注册失败', 'error');
            }
        });

        // 忘记密码流程
        var forgotStep = 1; // 1=输入账号, 2=验证密保, 3=设置新密码
        var forgotAcc = '';
        function resetForgot() {
            forgotStep = 1; forgotAcc = '';
            $('#forgotUsername').val('').prop('disabled', false);
            $('#forgotAnswer').val('');
            $('#forgotNewPwd').val('');
            $('#forgotQuestionGroup').hide();
            $('#forgotNewPwdGroup').hide();
            $('#forgotSubmitBtn').text('下一步');
        }
        $('#forgotForm').on('submit', function (e) {
            e.preventDefault();
            if (forgotStep === 1) {
                var username = $('#forgotUsername').val().trim();
                if (!username) { showMsg('请输入账号', 'error'); return; }
                var acc = SJ.Auth.findAccount(username);
                if (!acc) { showMsg('该账号不存在', 'error'); return; }
                forgotAcc = username;
                $('#forgotUsername').prop('disabled', true);
                $('#forgotQuestionLabel').text('密保问题：' + (acc.securityQuestion || ''));
                $('#forgotQuestionGroup').show();
                forgotStep = 2;
                hideMsg();
            } else if (forgotStep === 2) {
                var answer = $('#forgotAnswer').val().trim();
                if (!answer) { showMsg('请输入密保答案', 'error'); return; }
                var verified = SJ.Auth.verifySecurity(forgotAcc, answer);
                if (!verified) { showMsg('密保答案错误', 'error'); return; }
                $('#forgotNewPwdGroup').show();
                forgotStep = 3;
                $('#forgotSubmitBtn').text('重置密码');
                hideMsg();
            } else {
                var newPwd = $('#forgotNewPwd').val();
                if (!newPwd || newPwd.length < 6) { showMsg('密码至少 6 位', 'error'); return; }
                var ok = SJ.Auth.resetPassword(forgotAcc, newPwd);
                if (ok) {
                    showMsg('密码重置成功，请登录', 'success');
                    setTimeout(function () {
                        resetForgot();
                        $('#loginUsername').val(forgotAcc);
                        switchForm('loginForm');
                    }, 1000);
                } else {
                    showMsg('密码重置失败', 'error');
                }
            }
        });
    }

    return {
        render: function () {
            if (rendered) return;
            rendered = true;
            $('#app-loading').hide();
            var $app = $('#app');
            if ($app.length === 0) { $('body').append('<div id="app"></div>'); $app = $('#app'); }
            $app.html(html());
            // 回填记住的账号
            applyRemembered();
            bindEvents();
            // 存储层就绪后再校正一次（账号列表 / 记住的账号都在这时才读得到）
            try {
                if (SJ && typeof SJ.onReady === 'function') SJ.onReady(refreshState);
                else setTimeout(refreshState, 800);
            } catch (e) { setTimeout(refreshState, 800); }
            // 默认聚焦账号输入框
            setTimeout(function () { $('#loginUsername').focus(); }, 100);
        },
        refresh: refreshState
    };
})();
