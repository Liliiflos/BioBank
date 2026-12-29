/* Opening settings only reads local state. Remote checks and downloads are explicit actions. */
(() => {
    'use strict';
    const root = document.getElementById('githubUpdates');
    const get = id => root.querySelector('#githubUpdate' + id);
    const check = get('Check'), status = get('Status'), plan = get('Plan');
    const title = plan.querySelector('strong'), info = plan.querySelector('.gh-info');
    const progress = plan.querySelector('progress');
    const confirm = get('Confirm'), back = get('Back'), shutdown = get('Shutdown'), cancel = get('Cancel');
    const labels = {program:'软件', data:'题库'};
    const rows = [...root.querySelectorAll('.gh-product')];
    let state, selection, timer;
    let busy = false, exporting = false;
    const size = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + ' GiB'
        : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MiB' : Math.ceil(n / 1024) + ' KiB';

    function announce(message = '', error = false) {
        status.textContent = message;
        status.classList.toggle('gh-error', error);
    }
    function precedes(version, target) {
        const parse = value => /^(\d+)\.(\d+)\.(\d+)(?:\+biobank\.\d+)?$/.exec(value)?.slice(1).map(Number);
        const a = parse(version), b = parse(target);
        if (!a || !b) return false;
        const index = a.findIndex((part, i) => part !== b[i]);
        return index >= 0 && a[index] < b[index];
    }

    // A previous service can read the new HTML from disk before its Python
    // process restarts. Keep its reported runtime distinct from the UI build.
    function reconcileVersions(result) {
        const {program, task} = result;
        const installed = root.dataset.uiVersion;
        if (precedes(program.current, installed)) {
            program.running = program.current;
            program.current = installed;
        }
        if (precedes(program.latest, program.current)) {
            Object.assign(program, {latest:'', available:false, notes:'', stale:true});
        }
        if (task?.kind === 'program' && task.status === 'applied' && precedes(task.version, program.current)) {
            result.task = null;
        }
    }

    function controls() {
        const locked = busy || exporting || !!selection || ['downloading','ready'].includes(state?.task?.status);
        check.disabled = locked || !!state?.program?.running;
        for (const row of rows) {
            const item = state?.[row.dataset.kind];
            row.querySelector('button').disabled = locked || !!state?.program?.running || !item?.available || !item.latest;
        }
        get('Export').disabled = confirm.disabled = back.disabled = shutdown.disabled = cancel.disabled = busy || exporting;
    }

    function showPlan() {
        const task = selection || state?.task;
        const choosing = !!selection, ready = task?.status === 'ready', loading = task?.status === 'downloading';
        plan.hidden = !(choosing || ready || loading);
        if (plan.hidden) return;
        const data = task.kind === 'data';
        const name = labels[task.kind] + ' ' + task.version;
        confirm.hidden = back.hidden = !choosing;
        shutdown.hidden = cancel.hidden = !ready;
        progress.hidden = !loading;
        plan.querySelector('.storage-actions').hidden = loading;
        plan.querySelector('.gh-replace').hidden = !data || loading;
        get('Export').hidden = !data || !choosing;
        if (choosing) {
            const bytes = state[task.kind].bytes;
            title.textContent = '更新至' + name + (bytes ? ' · ' + size(bytes) : '');
            info.textContent = '下次启动时安装更新。';
            confirm.textContent = data ? '确认替换题库' : '确认更新软件';
            title.focus({preventScroll:true});
            plan.scrollIntoView({block:'nearest'});
        } else if (ready) {
            title.textContent = name + ' 已就绪';
            info.textContent = '关闭题库后，双击「启动题库系统.bat」安装更新。';
        } else {
            title.textContent = '正在下载' + name;
            const done = Math.max(0, Number(task.done) || 0);
            const total = Number(task.total) || 0;
            info.textContent = size(done);
            if (total > 0) {
                progress.max = total;
                progress.value = done;
                info.textContent += ' / ' + size(total) + ' · ' + Math.min(100,Math.floor(100 * done / total)) + '%';
            } else progress.removeAttribute('value');
            if (task.message) info.textContent += '　' + task.message;
        }
    }

    function display(result, action) {
        if (!result.program || !result.data) throw new Error('请重新读取更新状态。');
        reconcileVersions(result);
        const {repo, auth, checkedAt, task} = result;
        state = result;
        get('Repo').textContent = repo;
        get('Auth').textContent = auth;
        get('Checked').textContent = checkedAt
            ? '上次检查 ' + new Date(checkedAt * 1000).toLocaleString('zh-CN',{dateStyle:'short',timeStyle:'short'})
            : '';
        for (const row of rows) {
            const kind = row.dataset.kind, item = state[kind];
            row.querySelector('.gh-current').previousElementSibling.textContent = item.running ? '已安装版本' : '当前版本';
            row.querySelector('.gh-current').textContent = item.current || (kind === 'data' ? '本地题库' : '本机软件');
            row.querySelector('.gh-latest').textContent = item.latest || (checkedAt && !item.stale ? '待发布' : '待检查');
            if (kind==='data' && item.page?.startsWith('https://github.com/Liliiflos/BioBank/releases/tag/')){
                get('Catalog').href = item.page;
                get('Catalog').title = item.latest;
            }
            const notes = row.querySelector('details');
            notes.hidden = !item.notes;
            notes.querySelector('p').textContent = item.notes || '';
            row.querySelector('button').textContent = item.running ? '待重启' :
                !item.available && item.latest ? '已是最新' : '更新' + labels[kind];
        }
        showPlan();
        if (task?.status === 'error') announce(task.message || '下载中断，请重新检查更新。',true);
        else if (state.program.running) {
            announce('后台正在运行 ' + state.program.running + '。请保存编辑，重新运行「启动题库系统.bat」切换至 ' + state.program.current + '。');
        }
        else if (task?.status === 'applied') announce(task.message || labels[task.kind] + '已更新至 ' + task.version);
        else if (action === '/cancel') announce('已取消本次更新。');
        else if (action === '/check') {
            const available = rows.filter(row => state[row.dataset.kind].available);
            announce(available.length ? '可更新' + available.map(row => labels[row.dataset.kind]).join('和') + '。' : '版本检查完成。');
        } else announce();
    }

    // Serialize operations so a poll cannot overwrite a newer prepare/cancel response.
    async function request(action = '', body = {}) {
        if (busy) return;
        clearTimeout(timer);
        busy = true;
        selection = null;
        controls();
        const message = {'/check':'正在检查 GitHub 发布版本…','/prepare':'正在准备下载…','/cancel':'正在取消更新…'};
        if (action) announce(message[action]);
        root.setAttribute('aria-busy','true');
        try {
            const response = await fetch('/api/updates' + action, action
                ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}
                : {cache:'no-store'});
            const result = await response.json();
            if (!response.ok) throw new Error(result.detail || '请重新检查更新。');
            display(result, action);
        } catch (error) {
            showPlan();
            announce(error.message || '请检查本机服务后重试。', true);
        } finally {
            root.setAttribute('aria-busy','false');
            busy = false;
            controls();
            if (state?.task?.status === 'downloading') {
                timer = setTimeout(() => {
                    if (document.body.dataset.workspace === 'settings') request();
                }, 1200);
            }
        }
    }
    check.onclick = () => request('/check');
    for (const row of rows) {
        const kind = row.dataset.kind;
        row.querySelector('button').onclick = () => {
            selection = {kind,version:state[kind].latest};
            announce();
            controls();
            showPlan();
        };
    }
    back.onclick = () => {
        const row = rows.find(el => el.dataset.kind === selection.kind);
        selection = null;
        showPlan();
        controls();
        row.querySelector('button').focus({preventScroll:true});
    };
    get('Export').onclick = async () => {
        if (busy || exporting || !selection) return;
        exporting = true;
        controls();
        try { await window.DataLocation.exportAll(get('Export')); }
        finally { exporting = false; controls(); }
    };
    confirm.onclick = () => request('/prepare', selection);
    shutdown.onclick = () => window.confirmShutdown();
    cancel.onclick = () => request('/cancel');
    window.addEventListener('biobank:settings-open', () => request(), true);
})();
