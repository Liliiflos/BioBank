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
        notice.classList.remove('is-success');
        notice.textContent = message;
        notice.classList.toggle('is-info',yes);
    }
    async function request(action='', data={}) {
        const response = await fetch('/api/storage' + action, action
            ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)}
            : {cache:'no-store'});
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.detail || result.message || '请核对数据目录'),{path:result.path});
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
    function progress() {
        const dlg = el('dialog','','storage-restarting');
        const title = el('strong'), folder = el('p','','storage-dir'), info = el('p');
        dlg.setAttribute('aria-label','切换数据文件夹');
        dlg.setAttribute('aria-live','polite');
        dlg.append(title, folder, el('progress'), info);
        dlg.oncancel = e => e.preventDefault();
        document.body.appendChild(dlg);
        dlg.showModal();
        return {
            update(heading, path, detail) {
                title.textContent = heading;
                folder.textContent = path;
                info.textContent = detail;
            },
            close() { dlg.close(); dlg.remove(); }
        };
    }

    function confirmCopy(result) {
        const dlg = el('dialog','','storage-restarting storage-handoff');
        dlg.setAttribute('aria-label','接入同步题库');
        const actions = el('div','','storage-actions');
        const when = Number.isFinite(result.opened) ? new Date(result.opened*1000).toLocaleString('zh-CN') : '';
        const confirm = button('确认接入并重启',()=>dlg.close('recover'),true);
        confirm.disabled = true;
        const check = el('input');
        check.type = 'checkbox';
        check.onchange = () => { confirm.disabled = !check.checked; };
        const label = el('label');
        label.append(check,el('span','我已在原电脑关闭题库，并确认两端同步完成'));
        dlg.append(el('strong','接入同步题库'),el('p',result.path,'storage-dir'));
        if (result.counts) dlg.append(counts(result));
        dlg.append(el('p','文件校验通过。目录保留了上次运行标记' + (when ? '（'+when+'）' : '') + '。'),
            el('p','接入后使用此目录的题目、成绩和设置，原目录保留原有资料。'), label, actions);
        return new Promise(resolve => {
            actions.append(button('取消',()=>dlg.close('cancel')),
                           confirm);
            dlg.onclose = () => { dlg.remove(); resolve(dlg.returnValue==='recover'); };
            document.body.appendChild(dlg);
            dlg.showModal();
        });
    }

    const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
    const resultKey = 'biobank.locationResult';
    function remember(path) {
        try { sessionStorage.setItem(resultKey,path); } catch { /* The server retains the result. */ }
    }

    async function waitForSwitch(path, modal) {
        remember(path);
        let stopped=false;
        modal.update('正在切换数据文件夹',path,'正在保存资料。题库将自动重启、核验文件并刷新本页。');
        for (let n=0;n<1800;n++) {
            await delay(n<12 ? 800 : 2000);
            try {
                const response=await fetch('/healthz',{cache:'no-store'});
                const info=await response.json();
                if (!info.ready) continue;
                if (info.server_instance_id!==window.__serverInstanceId) {
                    const current=await request();
                    if (current.instance && current.instance!==info.server_instance_id) continue;
                    location.reload();
                    return;
                }
                if (!stopped && n>40) break;
            } catch {
                if (!stopped) modal.update('正在准备目标目录',path,
                    '正在复制或核验题库、图片和设置。大型题库可能需要几分钟，完成后将自动显示实际使用的目录。');
                stopped=true;
            }
        }
        throw new Error('目标路径已保存。请双击启动脚本查看切换进度和核验结果。');
    }

    let switching=false;
    async function change(payload, resume=false) {
        if (switching) return;
        switching=true;
        busy(true);
        let modal, monitor, polling=false;
        const update = path => {
            modal?.update('正在核验所选目录',path,'正在核对题库分块、图片、成绩和设置。首次接入时会在本机重建查询缓存，大型题库可能需要几分钟。');
            const input=byId('storagePath');
            if (input) input.value=path;
        };
        try {
            await BioPreferences.flush();
            modal=progress();
            if (payload.browse) {
                modal.update('请选择数据文件夹','','在 Windows 窗口中选择文件夹，点击「选择文件夹」后自动保存并切换。');
                monitor=setInterval(async()=>{
                    if (polling) return;
                    polling=true;
                    try {
                        const path=(await request()).selecting;
                        if (path && monitor) { clearInterval(monitor); monitor=null; update(path); }
                    } catch { /* The selection request reports errors. */ }
                    finally { polling=false; }
                },600);
            } else update(payload.path);
            payload.instance=window.__serverInstanceId;
            let result=await request(resume ? '/restart' : '/change',payload);
            clearInterval(monitor);
            monitor=null;
            if (result.cancelled) return;
            if (result.confirmation==='recover') {
                update(result.path);
                modal.close();
                modal=null;
                if (!await confirmCopy(result)) {
                    notice.classList.add('is-info');
                    notice.textContent='已保留当前目录。同步完成后可点击「切换到此路径」。';
                    return;
                }
                modal=progress();
                update(result.path);
                result=await request('/change',{path:result.path,instance:payload.instance,
                    recover:true,revision:result.revision});
            }
            if (result.restarting) {
                await waitForSwitch(result.pending?.path || payload.path,modal);
                return;
            }
            render(result);
            if (result.plan?.mode==='current') {
                notice.classList.add('is-info');
                notice.textContent='当前正在使用这个文件夹。';
            }
        } catch (error) {
            if (error.path && byId('storagePath')) byId('storagePath').value=error.path;
            notice.classList.remove('is-info','is-success');
            notice.textContent=error.message;
            notice.scrollIntoView({block:'nearest'});
            window.showToast?.(error.message,'error');
        } finally {
            clearInterval(monitor);
            monitor=null;
            modal?.close();
            switching=false;
            view.setAttribute('aria-busy','false');
            view.querySelectorAll('button,input').forEach(n=>{n.disabled=false;});
        }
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
        notice.classList.remove('is-info','is-success');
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
            actions.append(button('立即切换并重启', () => change({path:state.pending.path},true), true),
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
            const select = (browse=false) => change(browse ? {browse:true} : {path:input.value.trim()});
            input.onkeydown=e=>{
                if(e.key==='Enter'&&!e.isComposing){e.preventDefault();select();}
            };
            const row=el('div','','storage-path');
            row.append(input,button('浏览并切换…',()=>select(true),true),button('切换到此路径',()=>select()));
            if(state.external) row.append(button('使用默认数据文件夹',()=>{
                input.value=state.defaultPath;
                select();
            }));
            view.append(label,row,el('p','选定后自动保存并重启。选择空目录会复制当前资料，选择含 biobank.json 的目录会打开其中的题库。原文件夹保留原有资料。','storage-help'));
        }
        const guide = el('div','','storage-guide');
        guide.append(el('i','','fa-solid fa-arrows-rotate'),el('p',
            '换电脑时，请先点左下角「关闭题库」并确认，等同步工具完成整个目录的同步，再在另一台电脑上打开。每次使用一台电脑编辑。'));
        view.append(guide);
    }

    async function open() {
        if (switching) return;
        window.dispatchEvent(new Event('biobank:settings-open'));
        const state = await step('正在读取数据位置…',() => request());
        if (!state || switching) return;
        if (state.instance && state.instance!==window.__serverInstanceId) {
            remember(state.path);
            location.reload();
            return;
        }
        render(state);
        let requested;
        try { requested=sessionStorage.getItem(resultKey); } catch { return; }
        if (requested) {
            sessionStorage.removeItem(resultKey);
            if (!state.error && !state.pending) {
                const success=state.path===requested;
                notice.classList.toggle('is-success',success);
                notice.textContent=success ? '已核验并启用所选数据文件夹。' : '当前打开的目录为 '+state.path+'，上次选择的目录为 '+requested;
                window.showToast?.(notice.textContent,success?'success':'error');
            }
        }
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
            let requested;
            try { requested=sessionStorage.getItem(resultKey); } catch { /* Show status on demand. */ }
            if (requested) byId('appNavSettings')?.click();
            if (state.error || state.pending) {
                window.showToast?.(state.error || '数据目录将在下次启动时切换，请在系统设置中查看。',
                                  state.error ? 'error' : 'info');
            }
        } catch { /* The settings page reports connection issues on demand. */ }
    },{once:true});
})();
