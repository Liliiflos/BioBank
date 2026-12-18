/* Directory changes are staged until both SQLite databases are closed. */
(() => {
    'use strict';
    const byId = id => document.getElementById(id);
    const view = byId('dataLocationForm'), notice = byId('locationStatus');
    let serial = 0;
    const el = (tag, text='', cls='') => {
        const node = document.createElement(tag);
        node.textContent = text;
        if (cls) node.className = cls;
        return node;
    };
    function button(label, run, primary=false) {
        const b = el('button',label,primary?'primary':'');
        b.type = 'button';
        b.onclick = run;
        return b;
    }
    function busy(yes, message='') {
        view.setAttribute('aria-busy', String(yes));
        view.querySelectorAll('input,button').forEach(n => { n.disabled = yes; });
        notice.textContent = message;
        notice.classList.toggle('is-info',yes);
    }
    async function request(action='', data={}) {
        const response = await fetch('/api/storage' + action, action
            ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)}
            : {cache:'no-store'});
        const result = await response.json();
        if (!response.ok) throw new Error(result.detail || result.message || '请核对数据目录');
        return result;
    }
    async function step(text, work) {
        const ticket = ++serial;
        busy(true, text);
        try {
            const result = await work();
            if (serial !== ticket) return;
            busy(false);
            return result;
        } catch (error) {
            if (serial === ticket) busy(false,error.message);
        }
    }
    const describeSize = size => size >= 1024 ** 3
        ? (size / 1024 ** 3).toFixed(2) + ' GiB' : (size / 1024 ** 2).toFixed(1) + ' MiB';
    function renderPlan(plan, box) {
        const copy = plan.mode === 'copy', same = plan.mode === 'current';
        box.hidden = false;
        const heading = same ? '当前资料' : copy ? '复制当前资料到空目录' : '使用目标目录中的资料';
        box.replaceChildren(el('strong',heading), el('p',plan.path,'storage-dir'));
        const counts = el('div','','storage-counts');
        for (const [key,label] of Object.entries({questions:'道题',papers:'份原卷',saved:'份组卷',
            students:'名学生',exams:'场考试',marks:'条成绩',images:'张图片'})) {
            counts.append(el('span',plan.counts[key].toLocaleString('zh-CN') + ' ' + label));
        }
        counts.append(el('b',describeSize(plan.bytes)));
        box.append(counts);
        if (same) return;
        box.append(el('p',copy
            ? '下次启动时复制并校验题库、成绩、配图和设置。原文件夹保留切换前的资料。'
            : '下次启动时直接打开此目录中的题库和设置。当前资料保留在原目录，两份题库各自独立。'));
        const confirm = button(copy ? '确认复制并切换' : '确认使用此目录', async () => {
            const state = await step('正在保存切换计划…',async () => {
                await BioPreferences.flush();
                return request('/switch',{path:plan.path,token:plan.token});
            });
            if (state) render(state);
        },true);
        const actions = el('div','','storage-actions');
        actions.append(confirm,button('返回修改', () => {
            box.hidden = true;
            byId('storagePath').focus();
        }));
        box.append(actions);
        box.scrollIntoView({block:'nearest'});
    }
    function render(state) {
        byId('activePath').textContent = state.path;
        byId('storageState').textContent = state.pending ? '下次启动切换' : state.external ? '自选位置' : '默认位置';
        byId('storageImageDir').textContent = state.imagePath || 'images';
        byId('storageMetadata').textContent = (state.imagePath === 'static/uploads' ? 'data_backup/' : '') + 'custom_metadata.json';
        const folder = byId('storageOpen'), copy = byId('storageCopy');
        folder.disabled = copy.disabled = false;
        folder.onclick = async () => {
            folder.disabled = true;
            try { await request('/open'); }
            catch (error) { notice.textContent = error.message; }
            finally { folder.disabled = false; }
        };
        copy.onclick = async () => {
            try {
                await navigator.clipboard.writeText(state.path);
                window.showToast?.('已复制数据文件夹路径','success');
            } catch {
                const range = document.createRange();
                range.selectNodeContents(byId('activePath'));
                window.getSelection().removeAllRanges();
                window.getSelection().addRange(range);
                notice.classList.add('is-info');
                notice.textContent = '已选中路径，按 Ctrl+C 复制。';
            }
        };
        notice.textContent = state.error || '';
        view.replaceChildren();
        if (state.pending) {
            const box = el('div','','storage-check');
            box.append(el('strong',state.pending.mode === 'copy' ? '下次启动时复制资料并切换' : '下次启动时打开已有资料'),
                el('p',state.pending.path,'storage-dir'),
                el('p','请安全关闭题库，再双击「启动题库系统.bat」。首次复制需要一些时间，完成后将自动打开工作台。'));
            const actions = el('div','','storage-actions');
            actions.append(button('安全关闭题库', () => window.confirmShutdown(), true),
                button('取消切换', async () => {
                    const result = await step('正在取消…', () => request('/cancel'));
                    if (result) render(result);
                }));
            box.append(actions);
            view.append(box);
        } else {
            const label = el('label','更改数据文件夹','storage-label');
            label.htmlFor = 'storagePath';
            const input = el('input');
            input.id = 'storagePath';
            input.type = 'text';
            input.spellcheck = false;
            input.autocomplete = 'off';
            input.placeholder = '例如 D:\\同步盘\\生物题库';
            const box = el('div','','storage-check');
            box.hidden = true;
            input.oninput = () => { box.hidden = true; notice.textContent = ''; };
            async function preview() {
                box.hidden = true;
                const plan = await step('正在核验目录、数据库与可用空间…', async () => {
                    await BioPreferences.flush();
                    return request('/preview',{path:input.value.trim()});
                });
                if (plan) renderPlan(plan,box);
            }
            input.onkeydown = e => {
                if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); preview(); }
            };
            const row = el('div','','storage-path');
            row.append(input,button('浏览…',async () => {
                const result = await step('请在文件夹窗口中选择目录…', () => request('/browse'));
                if (result?.path) {
                    input.value = result.path;
                    await preview();
                }
            }),button('预览目录',preview,true));
            if (state.external) row.append(button('使用默认数据文件夹', () => {
                input.value = state.defaultPath;
                preview();
            }));
            view.append(label,row,el('p','选择空文件夹可复制当前资料。选择带有 biobank.json 的同步文件夹可接入已有资料。','storage-help'),box);
        }
        const guide = el('div','','storage-guide');
        guide.append(el('i','','fa-solid fa-arrows-rotate'),el('p',
            '换电脑时，先点「安全关闭题库」，等同步工具完成整个目录的同步，再在另一台电脑上打开。每次使用一台电脑编辑。'));
        view.append(guide);
    }

    async function open() {
        window.dispatchEvent(new Event('biobank:settings-open'));
        const state = await step('正在读取数据位置…',() => request());
        if (state) render(state);
    }
    let exporting = false;
    async function exportAll(source) {
        if (exporting) return window.showToast?.('正在打包全部数据…','info');
        exporting = true;
        const status = byId('storageExportStatus');
        if (source) source.disabled = true;
        try {
            status.textContent = '正在打包和校验全部数据…';
            window.showToast?.(status.textContent,'info');
            await BioPreferences.flush();
            const result = await request('/export');
            const link = el('a');
            link.href = result.url;
            link.download = '';
            document.body.append(link);
            link.click();
            link.remove();
            status.textContent = '数据包已生成，大小 ' + describeSize(result.bytes) + '。请在浏览器下载列表中查看。';
            window.showToast?.(status.textContent,'success');
        } catch(error) {
            status.textContent = error.message;
            window.showToast?.(error.message,'error');
        } finally {
            if (source) source.disabled = false;
            exporting = false;
        }
    }
    window.DataLocation = {open, exportAll};
    document.addEventListener('DOMContentLoaded', async () => {
        try {
            const state = await request();
            if (state.error || state.pending) {
                window.showToast?.(state.error || '数据目录将在下次启动时切换，请在系统设置中查看。',
                                  state.error ? 'error' : 'info');
            }
        } catch { /* The settings page reports connection issues on demand. */ }
    },{once:true});
})();
