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
    function counts(plan) {
        const row = el('div','','storage-counts');
        for (const [key,label] of Object.entries({questions:'道题',papers:'份原卷',saved:'份组卷',
            students:'名学生',exams:'场考试',marks:'条成绩',images:'张图片'})) {
            row.append(el('span',plan.counts[key].toLocaleString('zh-CN') + ' ' + label));
        }
        row.append(el('b',describeSize(plan.bytes)));
        return row;
    }
    async function restart(path) {
        const result = await step('正在保存当前资料…', async () => {
            await BioPreferences.flush();
            return request('/restart',{path});
        });
        if (!result?.restarting) return;
        busy(true,'正在重启并切换目录，复制和核验大型题库需要一些时间。');
        const dlg = el('dialog','','storage-restarting');
        dlg.append(el('strong','正在切换数据文件夹'),el('p',path,'storage-dir'),
            el('p','BioBank 正在保存当前资料并核验目标文件夹，完成后将自动刷新页面。'));
        dlg.oncancel = e => e.preventDefault();
        document.body.appendChild(dlg);
        dlg.showModal();
        let stopped=false;
        for (let n=0;n<1800;n++) {
            await new Promise(resolve=>setTimeout(resolve,n<20?900:2000));
            try {
                const response=await fetch('/healthz',{cache:'no-store'});
                const info=await response.json();
                if (!info.ready) continue;
                if (info.server_instance_id!==window.__serverInstanceId) {
                    sessionStorage.setItem('biobank.locationResult',path);
                    location.reload();
                    return;
                }
                if (!stopped && n>35) break;
            } catch { stopped=true; }
        }
        dlg.close();
        dlg.remove();
        busy(false,'目标路径已保存。请双击启动脚本查看切换进度和核验结果。');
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
        notice.classList.toggle('is-info',false);
        notice.textContent = state.error || '';
        view.replaceChildren();
        if (state.pending) {
            const box = el('div','','storage-check');
            const copyData=state.pending.mode==='copy';
            box.append(el('strong','已保存 · ' + (copyData?'将复制当前资料到':'将使用此目录的已有资料')),
                el('p',state.pending.path,'storage-dir'));
            if (state.plan) box.append(counts(state.plan));
            box.append(el('p','重启后生效。也可以稍后双击启动脚本切换。当前文件夹将保留原有资料。'));
            const actions = el('div','','storage-actions');
            actions.append(button('立即切换并重启', () => restart(state.pending.path), true),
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
            input.value=state.attempted || '';
            input.oninput=()=>{notice.textContent='';};
            async function select(browse=false) {
                const result=await step(browse?'请在系统窗口中选择数据文件夹…':'正在核验并保存目录…',async()=>{
                    await BioPreferences.flush();
                    if(browse) {
                        const picked=await request('/browse');
                        if (!picked.path) return;
                        input.value=picked.path;
                    }
                    notice.textContent='正在核验目录、同步状态和可用空间，完成后将保存路径…';
                    return request('/select',{path:input.value.trim()});
                });
                if(!result)return;
                if (result.plan?.mode==='current') {
                    notice.classList.add('is-info');
                    notice.textContent='当前正在使用这个文件夹。';
                    return;
                }
                render(result);
                window.showToast?.('数据目录已保存，重启后生效。','success');
                view.scrollIntoView({block:'nearest'});
            }
            input.onkeydown=e=>{
                if(e.key==='Enter'&&!e.isComposing){e.preventDefault();select();}
            };
            const row=el('div','','storage-path');
            row.append(input,button('浏览并保存…',()=>select(true)),button('保存路径',()=>select(),true));
            if(state.external) row.append(button('使用默认数据文件夹',()=>{
                input.value=state.defaultPath;
                select();
            }));
            view.append(label,row,el('p','浏览选定后自动保存，手动填写后点击「保存路径」。空目录将接收当前资料，含 biobank.json 的目录将直接接入。','storage-help'));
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
            const requested=sessionStorage.getItem('biobank.locationResult');
            if (requested) {
                sessionStorage.removeItem('biobank.locationResult');
                byId('appNavSettings')?.click();
                if (!state.error && state.path===requested) window.showToast?.('已切换至 '+state.path,'success');
            }
            if (state.error || state.pending) {
                window.showToast?.(state.error || '数据目录将在下次启动时切换，请在系统设置中查看。',
                                  state.error ? 'error' : 'info');
            }
        } catch { /* The settings page reports connection issues on demand. */ }
    },{once:true});
})();
