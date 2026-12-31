/* Close only the local service that served this tab. All graphics are already local
   before the service stops accepting requests. */
(() => {
    'use strict';
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const reload = () => location.reload();
    const SESSION_ENDED = 'biobank-session-ended';

    window.confirmShutdown = function confirmShutdown() {
        if (document.getElementById('mdShutdown')) return;
        const instance = window.__serverInstanceId;
        const update = document.activeElement?.id === 'githubUpdateShutdown';
        const dialog = document.createElement('dialog');
        dialog.id = 'mdShutdown';
        dialog.setAttribute('aria-labelledby', 'mdShutdownTitle');
        dialog.setAttribute('aria-describedby', 'mdShutdownDetail');
        dialog.innerHTML =
            '<div class="exit-content">' +
                '<i class="md-icon exit-symbol" aria-hidden="true"></i>' +
                '<div class="exit-brand" aria-hidden="true">' +
                    '<svg viewBox="0 0 64 64"><use href="#brandLeaf"/></svg>' +
                    '<svg class="exit-check" viewBox="0 0 24 24"><path d="M5 12l4.5 4.5L19 7"/></svg>' +
                '</div>' +
                '<div role="status" aria-live="polite" aria-atomic="true">' +
                    '<h2 id="mdShutdownTitle" tabindex="-1"></h2><p id="mdShutdownDetail"></p>' +
                '</div>' +
                '<div class="exit-progress" role="progressbar" aria-labelledby="mdShutdownTitle"></div>' +
                '<div class="exit-actions"></div>' +
            '</div>';
        document.body.append(dialog);
        const title = dialog.querySelector('h2'), detail = dialog.querySelector('p');
        const actions = dialog.querySelector('.exit-actions'), icon = dialog.querySelector('.exit-symbol');
        const dismiss = () => dialog.close();
        let locked = false;

        function show(state, heading, text, buttons = []) {
            locked = !buttons.some(([, action]) => action === dismiss);
            dialog.dataset.state = state;
            icon.textContent = state === 'confirm' ? 'power_settings_new' : 'error';
            title.textContent = heading;
            detail.textContent = text;
            actions.replaceChildren(...buttons.map(([label, action], i) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = i === buttons.length - 1 ? 'md-btn' : 'md-text';
                button.textContent = label;
                button.onclick = action;
                return button;
            }));
            if (!dialog.open) dialog.showModal();
            (actions.firstElementChild || title).focus({preventScroll:true});
        }

        function changed() {
            window.dispatchEvent(new Event(SESSION_ENDED));
            show('changed', '题库服务已更新', '刷新页面后可连接当前服务。', [['刷新页面', reload]]);
        }

        function complete() {
            window.dispatchEvent(new Event(SESSION_ENDED));
            document.title = 'BioBank 已关闭';
            show('done', document.title, update ? '双击「启动题库系统.bat」安装更新。' : '可以关闭此标签页。');
        }

        async function waitForStop() {
            show('stopping', '正在关闭 BioBank', '');
            const deadline = Date.now() + 150000;
            let disconnected = false;
            while (Date.now() < deadline) {
                await delay(800);
                try {
                    const status = await fetch('/healthz', {cache:'no-store', signal:AbortSignal.timeout(4000)});
                    disconnected = false;
                    const data = await status.json();
                    if (data?.server_instance_id && data.server_instance_id !== instance) return changed();
                } catch (error) {
                    // A single missed probe, slow response or malformed JSON is inconclusive.
                    const refused = error instanceof TypeError;
                    if (disconnected && refused) return complete();
                    disconnected = refused;
                }
            }
            show('timeout', '关闭进度待确认', '请再次检查本机题库服务的状态。',
                [['刷新页面', reload], ['继续检查', waitForStop]]);
        }

        async function requestStop() {
            show('stopping', '正在关闭 BioBank', '');
            try {
                const response = await fetch('/api/shutdown', {
                    method:'POST', signal:AbortSignal.timeout(30000),
                    headers:{'X-MathBank-Launch-ID':instance || ''}
                });
                if ([401,403,409].includes(response.status)) return changed();
                const result = await response.json();
                if (response.ok && ['success','already_stopping'].includes(result?.status)) {
                    return waitForStop();
                }
            } catch { /* A connection loss before acknowledgement requires an explicit retry. */ }
            show('error', '关闭请求遇到问题', '请检查本机题库服务后重试。', [['返回', dismiss], ['重试', save]]);
        }

        async function save() {
            show('saving', '正在保存设置', '');
            let timer;
            try {
                await Promise.race([
                    BioPreferences.flush(),
                    new Promise((_, reject) => {timer = setTimeout(reject, 30000);})
                ]);
            } catch {
                show('pending', '设置待保存', '继续关闭将保留上次保存的设置。',
                    [['返回', dismiss], ['继续关闭', requestStop], ['重试保存', save]]);
                return;
            } finally {
                clearTimeout(timer);
            }
            return requestStop();
        }

        dialog.addEventListener('keydown', event => event.stopPropagation());
        dialog.addEventListener('cancel', event => {if (locked) event.preventDefault();});
        dialog.addEventListener('close', () => dialog.remove(), {once:true});
        dialog.addEventListener('click', event => {
            if (locked || event.target !== dialog) return;
            const r = dialog.getBoundingClientRect();
            if (event.clientX < r.left || event.clientX > r.right ||
                event.clientY < r.top || event.clientY > r.bottom) dismiss();
        });
        show('confirm', '关闭题库？', '所有使用本机题库的页面都会断开连接。', [
            ['取消', dismiss], ['关闭题库', save]
        ]);
    };
})();
