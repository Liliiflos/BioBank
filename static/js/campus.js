(() => {
    'use strict';
    const el = id => document.getElementById(id);
    const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
    const fmt = value => value == null || value === '' ? '—' : Number(value).toLocaleString('zh-CN', {maximumFractionDigits:2});
    async function api(path, data, method) {
        const opts = {method:method || (data ? 'POST' : 'GET'),cache:'no-store'};
        if (data instanceof FormData) opts.body = data;
        else if (data) {opts.body = JSON.stringify(data); opts.headers = {'Content-Type':'application/json'};}
        const res = await fetch(path.startsWith('/api/') ? path : '/api/results' + path, opts);
        const value = await res.json().catch(()=>({detail:'数据读取失败'}));
        if(!res.ok) throw Error(value.detail || value.message || '操作失败');
        return value;
    }
    const cache = {exams:[],papers:[],usage:new Map()};
    let pending, seq=0;
    function refresh(force=false,notify=true){
        if (pending && !force) return pending;
        const order=++seq;
        pending = api('').then(data=>{
            if(order!==seq) return cache;
            const usage = new Map();
            for (const e of data.exams) {
                if (!e.paperKey || e.paperState!=='current') continue;
                const u=usage.get(e.paperKey) || {count:0,lastDate:e.date};
                u.count++; usage.set(e.paperKey,u);
            }
            Object.assign(cache,data,{usage});
            if(notify)window.PaperHub?.refreshUsage?.();
            return cache;
        }).finally(()=>{if(order===seq) pending=null;});
        return pending;
    }
    function paperCode(key){
        if (!key) return '';
        if(key.startsWith('saved:')) return 'Z-'+key.slice(6).padStart(5,'0');
        // Display shorthand only. All relationships use the complete bank key.
        let h=2166136261;
        for (const c of key) h=Math.imul(h^c.charCodeAt(0),16777619);
        return 'Y-'+(h>>>0).toString(36).toUpperCase().padStart(7,'0');
    }
    const trail=[];
    const navId=Date.now().toString(36);
    let current, next, restoring=false, cursor=-1, first=0;
    history.scrollRestoration='manual';
    function go(id,args={}){
        next=args;
        window.selectWorkspace(id,pageName(id));
    }
    function capture(){
        if(!current)return;
        current.scroll=el(current.id+'WorkspaceSection')?.scrollTop || 0;
        if(current.id==='bank') current.view={opened:el('bankWorkspaceSection').classList.contains('bank-detail-open'),selected:document.querySelector('.bank-detail-panel [data-usage-id]')?.dataset.usageId,top:el('questionsList').scrollTop};
        if(current.id==='paper'){
            const list=el('paperQuestionStream');
            current.view={top:list.scrollTop,tab:window.PaperStore.filters.tab};
        }
        if(current.id==='records')current.view={
            fields: ['savedPaperSearch','savedPaperType','savedPaperSort'].map(key=>[key,el(key).value]),
            top: el('savedPapersListContainer').scrollTop
        };
        if(current.id==='originals')current.view=window.PaperHub.capture();
        if(current.id==='insights')current.view=window.Insights.capture();
        if(current.id==='analysis'){
            current.view=window.BioAnalysis.capture();
            current.positions=analysisLists().map(node=>[node.scrollLeft,node.scrollTop]);
        }
        if(current.id==='results')current.view=window.Gradebook.capture();
        if(current.id==='roster'){
            current.view=window.Roster.capture();
            current.args.studentId=window.Roster.currentId();
        }
    }
    const pageName=id=>document.querySelector('#appNavigation [data-app-nav-target="'+id+'"] span')?.textContent||id;
    const analysisLists=()=>[...el('analysisWorkspaceSection').querySelectorAll('#anSelected,#anAvailable,#anRanking,.an-table-scroll,.an-legend,.an-plot-scroll')];
    function importPage(tab){
        if(current?.id==='import'&&(current.args.tab||'paper')===tab)return;
        go('import',{tab});
    }
    function showImport(tab='paper'){
        const selected=tab==='share'?'shareImportGrid':'paperImportGrid';
        for(const button of document.querySelectorAll('.camp-import-tabs [aria-controls]')){
            const grid=el(button.getAttribute('aria-controls'));
            grid.hidden=grid.id!==selected;
            if(grid.hidden)button.removeAttribute('aria-current');
            else button.setAttribute('aria-current','page');
        }
        if(tab==='share')switchLibraryTransferPane('import');
    }
    function arrows(){
        for(const [key,delta,label] of [['campBack',-1,'返回'],['campForward',1,'前进']]){
            const dest=trail[cursor+delta];
            el(key).hidden=!dest;
            el(key).title=dest?label+' · '+pageName(dest.id):label;
        }
    }
    function enter(id){
        if(!restoring&&(!current||current.id!==id||next)){
            capture();
            current={id,args:next||{},scroll:0};
            cursor++;
            trail.splice(cursor,trail.length,current);
            if(cursor-first>=64)trail[first++]=null;
            const key={bio:navId,index:cursor};
            if(cursor)history.pushState(key,'');else history.replaceState(key,'');
        }
        next=null;restoring=false;
        arrows();
    }
    const modalOpen=()=>Array.from(document.querySelectorAll(
        'dialog[open],[aria-modal=true]:not([aria-hidden=true]),.modal-overlay:not(.hidden):not([hidden])'
    )).some(node=>node.getClientRects().length && getComputedStyle(node).visibility!=='hidden');
    function back(expectedPage){
        const previous=trail[cursor-1];
        if(!previous || (expectedPage && previous.id!==expectedPage) || modalOpen())return false;
        history.back();
        return true;
    }
    function forward(){if(trail[cursor+1]&&!modalOpen())history.forward();}
    window.addEventListener('popstate',event=>{
        const key=event.state;
        if(key?.bio!==navId||!trail[key.index]||cursor===key.index)return;
        if(modalOpen()){
            history.go(cursor-key.index);
            return;
        }
        capture();
        cursor=key.index;
        current=trail[cursor];
        restoring=true;
        if(current.id==='records'){
            const entry=current;
            for(const [id,value] of entry.view?.fields || [])el(id).value=value;
            window.openSavedPapersModal().then(()=>{
                if(current===entry && entry.view)el('savedPapersListContainer').scrollTop=entry.view.top;
            });
        }
        else window.selectWorkspace(current.id,pageName(current.id));
    });
    // Chromium handles hardware navigation through popstate. Handle mouse drivers
    // that expose the buttons as normal auxiliary DOM events as well.
    let sideStart=null;
    window.addEventListener('mousedown',e=>{
        if(e.button!==3&&e.button!==4)return;
        e.preventDefault();sideStart={index:cursor,button:e.button};
    },true);
    function sideRelease(e){
        if(e.button!==3&&e.button!==4)return;
        e.preventDefault();
        const source=sideStart?.button===e.button?sideStart:{index:cursor,button:e.button};
        if(e.type==='auxclick')sideStart=null;
        else sideStart=source;
        if(source.handled||modalOpen())return;
        source.handled=true;
        setTimeout(()=>{if(cursor===source.index)(source.button===3?back:forward)();},60);
    }
    window.addEventListener('mouseup',sideRelease,true);
    window.addEventListener('auxclick',sideRelease,true);
    window.addEventListener('blur',()=>{sideStart=null;});
    let homeView=null,homeToken=0;
    function cohortView({students,exams,scores},by){
        const section=el('campGroups');
        exams=exams.filter(e=>e.count>0&&e.totalScore>0).slice(-10);
        section.hidden=!exams.length;
        if(section.hidden){homeView=null;return;}
        const examIds=exams.map(e=>e.id);
        const who=new Map(students.map(s=>[s.id,s[by]||'待补']));
        const columns=new Map(exams.map((e,i)=>[e.id,i]));
        const groups=new Map();
        for(const row of scores){
            if(!columns.has(row.examId)||row.rawScore==null)continue;
            const i=columns.get(row.examId),name=who.get(row.studentId);
            if(!groups.has(name))groups.set(name,{people:new Set(),cells:exams.map(()=>[])});
            const group=groups.get(name);
            group.people.add(row.studentId);
            group.cells[i].push(row.rawScore/exams[i].totalScore*100);
        }
        const entries=[...groups].sort(([a],[b])=>String(a).localeCompare(String(b),'zh-CN',{numeric:true}));
        const mode=by==='currentGrade'?'当前届别':'竞赛班';
        const summary=[[mode,'参考人数',...exams.map(e=>e.date+' · '+examCode(e)+' · '+e.name)]];
        const host=el('campHeat');
        const title=e=>e.name;
        let html='<table><thead><tr><th>'+mode+'</th><th>人数</th>'+exams.map((e,i)=>
            '<th><button type="button" data-viz="'+esc(title(e))+'" data-note="'+esc(e.date)+'" data-exam="'+i+'">'+esc(e.date.slice(5))+'<span>'+esc(e.name)+'</span></button></th>').join('')+'</tr></thead><tbody>';
        entries.forEach(([label,g],j)=>{
            const row=[label,g.people.size];
            html+='<tr><th><button type="button" data-group="'+j+'">'+esc(label)+'</button></th><td>'+g.people.size+'</td>';
            g.cells.forEach((vals,i)=>{
                const rate=vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:null;
                row.push(rate==null?null:+rate.toFixed(3));
                if(rate==null){html+='<td>·</td>';return;}
                html+='<td style="'+VisualTheme.heatStyle(rate/100)+'"><button type="button" data-exam="'+i+'" data-group="'+j+
                    '" data-viz="'+esc(label+' · '+vals.length+' 人')+'" data-note="'+esc(title(exams[i]))+
                    '" data-stat="得分率 '+rate.toFixed(1)+'%">'+rate.toFixed(1)+'%</button></td>';
            });
            html+='</tr>';summary.push(row);
        });
        host.style.setProperty('--camp-cols',exams.length);
        host.innerHTML=html+'</tbody></table>';
        host.onclick=event=>{
            const cell=event.target.closest('button');if(!cell)return;
            const {exam,group}=cell.dataset;
            if(group==null)return results(examIds[exam]);
            go('insights',{examIds:exam==null?examIds:[examIds[exam]],studentIds:[...entries[group][1].people],metric:'rate'});
        };
        el('cgTrend').onclick=()=>go('insights',{examIds,tab:'compare',metric:'rate'});
        homeView={title:'近期成绩 · '+mode,examIds,tables:[{name:mode+'得分率（%）',rows:summary}],
            charts:[{name:mode+'得分率',node:host.firstChild,subtitle:exams[0].date+' — '+exams.at(-1).date}]};
    }
    async function home(){
        const rec=el('campRecent');
        try {
            const token=++homeToken;
            const people = await api('/api/roster/summary?dashboard=true');
            if(token!==homeToken)return;
            const options=el('campGroups').querySelectorAll('[data-by]');
            options.forEach(btn=>btn.onclick=()=>{
                options.forEach(other=>other.setAttribute('aria-pressed',String(other===btn)));
                cohortView(people,btn.dataset.by);
            });
            cohortView(people,el('campGroups').querySelector('[aria-pressed=true]').dataset.by);
            el('homePeople').textContent=people.students.length;
            el('homeGrades').textContent=people.exams.length;
            rec.replaceChildren(...people.exams.slice(-4).reverse().map(e=>{
                const btn=document.createElement('button');
                btn.type='button';
                btn.innerHTML='<time>'+esc(e.date.slice(5))+'</time><span>'+esc(e.name)+'</span><b>'+e.count+' 人</b><i class="fa-solid fa-arrow-right"></i>';
                btn.onclick=()=>results(e.id);
                return btn;
            }));
            if(!people.exams.length) {
                const add=document.createElement('button');
                add.type='button';
                add.className='md-tonal md-start-exam';
                add.textContent='导入成绩';
                add.onclick=()=>window.Campus.importScores();
                rec.append(add);
            }
        }catch(err){rec.textContent=err.message;}
    }
    // A history restore can outlive a slow data request. A newer visit or
    // interaction takes ownership of the scroll position immediately.
    let restoreToken;
    for (const type of ['wheel','touchmove','pointerdown','keydown']) {
        document.querySelector('#appContentShell > main')?.addEventListener(type, () => {
            restoreToken = null;
        }, {capture:true, passive:true});
    }
    async function show(id){
        const entry=current, section=el(id+'WorkspaceSection');
        const token=restoreToken={};
        const mayRestore=()=>entry===current && token===restoreToken;
        if(section) section.scrollTop=entry.scroll || 0;
        if(section && !matchMedia('(prefers-reduced-motion: reduce)').matches){
            section.animate([{opacity:.55,transform:'translateY(5px)'},{opacity:1,transform:'translateY(0)'}],{duration:205,easing:'ease-out'});
        }
        if(id==='export')await ExportCenter.render(entry.args);
        if(id==='insights') await window.Insights.open(entry.args,entry.view);
        if(id==='analysis'){
            if(entry.view)window.BioAnalysis.restore(entry.view);
            await window.BioAnalysis.show();
            if(mayRestore()&&entry.positions)analysisLists().forEach((node,i)=>{
                if(entry.positions[i])[node.scrollLeft,node.scrollTop]=entry.positions[i];
            });
        }
        if(id==='import')showImport(entry.args.tab);
        if(id==='paper'){
            await window.renderPaperWorkspace?.(()=>
                entry.view && mayRestore() && entry.view.tab===window.PaperStore.filters.tab ? entry.view.top : null
            );
        }
        if(id==='stats')await window.refreshStatsWorkspace();
        if(id==='settings')await window.DataLocation.open();
        if(id==='results') await window.Gradebook.open(entry.args,entry.view);
        if(id==='bank'&&entry.view){
            const selected=Number(entry.view.selected);
            const changed=selected && selected!==Number(document.querySelector('.bank-detail-panel [data-usage-id]')?.dataset.usageId);
            const locate=changed && !el('questionsList').querySelector('.bank-question-card[data-id="'+selected+'"]');
            if(changed)await Promise.all([
                window.selectQuestion({id:selected},{silent:true}),
                locate && window.clearBankFilters({},'', '',selected)
            ]);
            if(mayRestore()){
                if(entry.view.opened) window.showBankDetail?.();
                if(!locate) el('questionsList').scrollTop=entry.view.top;
            }
        }
        if(id==='roster'){
            await window.Roster.open(entry.args.studentId || '',entry.view,entry.args.compareStudents);
            if(entry===current&&entry.args.importKind){window.Roster.importDialog(entry.args.importKind);delete entry.args.importKind;}
        }
        if(id==='dashboard')await Promise.all([home(),window.loadDashboardData?.()]);
        if(id==='originals'){
            if(entry.view)window.PaperHub.restore(entry.view);
            await window.BioBank.loadPapers();
        }
        if(id==='records') refresh().catch(()=>{});
        if(section && entry.scroll>0 && mayRestore())requestAnimationFrame(()=>{if(mayRestore()) section.scrollTop=entry.scroll;});
    }
    function cart(){
        const tab=window.PaperStore.cart.length ? 'selected' : 'all';
        window.setPaperMobilePane('questions');
        if(current?.id==='paper')return window.switchPaperStreamTab(tab);
        window.PaperStore.filters.tab=tab;
        return window.selectWorkspace('paper','选题组卷');
    }
    function results(examId='',paperKey=''){go('results',{examId,paperKey});}
    function importScores(paperKey='',examId=''){go('results',{mode:'import',paperKey,examId});}
    function student(studentId=''){go('roster',{studentId});}
    function paper(key){
        if(key.startsWith('source:')) return window.PaperHub.open(key.slice(7));
        window.ReviewDesk?.showSaved?.();
        el('savedPaperSearch').value=paperCode(key);
        el('savedPaperType').value='';
        window.openSavedPapersModal();
    }
    function question(id){
        return window.BioBank.locateQuestion({id});
    }
    const examCode=e=>'C-'+(/^[0-9a-f]{32}$/.test(e.id)?e.id.slice(0,12):e.id);
    function analysisLinks(keys){
        const host=el('campAnalysisActions'); host.replaceChildren();
        const active=keys.filter(k=>/^(saved|source):/.test(k));
        const key=active[0];
        const actions=active.length===1?[[paperCode(key),()=>paper(key)],['成绩分析',()=>results('',key)],['导入成绩',()=>importScores(key)]]:[];
        const ids=cache.exams.filter(e=>e.paperState==='current'&&active.includes(e.paperKey)).map(e=>e.id);
        if(ids.length)actions.push(['学情分析 · '+ids.length+' 场',()=>go('insights',{examIds:ids})]);
        for(const [label,act] of actions){
            const b=document.createElement('button'); b.textContent=label; b.onclick=act; host.append(b);
        }
    }
    // Use the exam-wide percentile so tied ranks share a colour, even after filtering.
    function rankBadge({rank,percentile},count){
        if(!Number.isFinite(rank))return '—';
        const bg=window.VisualTheme?.heatStyle(percentile/100)||'';
        return '<span class="camp-rank" style="'+bg+'">第 <strong>'+rank+'</strong> 名</span>'+
            (count?'<span class="camp-rank-count"> / '+fmt(count)+' 人</span>':'');
    }
    async function refreshSynced(manual=false){
        const page=current?.id;
        if(!page || modalOpen())return false;
        if(!manual && document.activeElement?.matches('input,textarea,select,[contenteditable=true]'))return false;
        if(page==='import' || page==='export')return true;
        if(page==='bank' && el('editorSection')?.getClientRects().length)return false;
        if(page==='results' && (window.Gradebook.capture().state.mode==='import'
           || document.querySelector('#retTitle,#retFile,#gbRanks [data-pick=student]:checked')))return false;
        if(page==='paper' && !manual)return false;
        capture();
        await refresh(true);
        if(current?.id!==page)return true;
        if(page==='bank')window.loadQuestions?.();
        if(page==='records')await window.reloadSavedPaperList?.();
        if(page==='paper')await window.renderPaperWorkspace?.();
        if(!['settings','export','import','paper'].includes(page))await show(page);
        return true;
    }
    window.Campus={refreshSynced,api,esc,fmt,rankBadge,cart,cache,refresh,paperCode,examCode,enter,show,back,forward,exportPage:args=>go('export',args),results,importScores,importPage,student,paper,question,analysisLinks,
        mark:(examId,studentId)=>go('results',{examId,studentId,tab:'rank'}),
        resultItem:(examId,position)=>go('results',{examId,tab:position?'items':'rank',position}),
        reviews:args=>go('results',{...args,mode:'review'}),
        insights:(args={})=>go('insights',args),
        studentImport:importKind=>go('roster',{importKind}),
        compareStudents:compareStudents=>go('roster',{compareStudents}),
        homeView:()=>homeView,usage:key=>cache.usage.get(key)||{count:0,lastDate:''}};
})();
