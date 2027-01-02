/* Personal practice papers and optical retests live with the source exam. */
(() => {
'use strict';
const {esc:H,api}=Campus;
const norm=s=>String(s??'').normalize('NFKC').replace(/\s+/g,'').toLowerCase();

// Selection belongs to the displayed results. Re-filtering or changing tabs
// drops the selection so an off-screen record can never be deleted by mistake.
function pickBox(id,label){
    return '<label class="collection-pick"><input type="checkbox" data-pick-paper="'+H(id)+'" aria-label="选择'+H(label)+'"></label>';
}
function selection(bar,host,rows,remove,unit){
    if(!bar)return;
    bar.hidden=!rows.length;
    bar.innerHTML='<label><input type="checkbox" data-pick-all>全选</label>'+
        '<span role="status"></span><button type="button" class="md-text" data-pick-none>取消选择</button>'+
        '<button type="button" class="md-text collection-remove" data-pick-remove><i class="fa-solid fa-trash-can" aria-hidden="true"></i>删除所选</button>';
    const all=bar.querySelector('[data-pick-all]'), none=bar.querySelector('[data-pick-none]'),
        del=bar.querySelector('[data-pick-remove]'), counter=bar.querySelector('[role=status]');
    const checks=[...host.querySelectorAll('[data-pick-paper]')];
    const byId=new Map(rows.map(row=>[String(row.id??row.studentId),row]));
    const chosen=()=>checks.filter(cb=>cb.checked).map(cb=>byId.get(cb.dataset.pickPaper)).filter(Boolean);
    function update(){
        const n=chosen().length;
        all.checked=n===rows.length&&n>0;
        all.indeterminate=n>0&&!all.checked;
        none.hidden=del.hidden=counter.hidden=!n;
        counter.textContent='已选 '+n+' '+unit;
        if(host.id==='retPapers')for(const [action,label] of [['word','Word'],['pdf','PDF']]){
            const button=host.closest('#retBatch').querySelector('.ret-overview [data-ret='+action+']');
            if(button)button.textContent=(n?'导出所选 ':'批量导出 ')+label;
        }
    }
    function toggle(on){
        for(const cb of checks)cb.checked=on;
        update();
    }
    host.onchange=update;
    all.onchange=()=>toggle(all.checked);
    bar.resetSelection=()=>toggle(false);
    none.onclick=()=>{toggle(false);all.focus({preventScroll:true});};
    del.onclick=()=>remove(chosen());
    update();
}
function confirmDeletion(title,items,summary){
    const dialog=document.createElement('dialog');
    dialog.className='collection-dialog';
    dialog.setAttribute('aria-labelledby','collectionDeleteTitle');
    dialog.setAttribute('aria-describedby','collectionDeleteScope');
    dialog.innerHTML='<h2 id="collectionDeleteTitle">'+H(title)+'？</h2><p id="collectionDeleteScope">'+H(summary)+'</p>'+
        '<ul>'+items.map(s=>'<li>'+H(s)+'</li>').join('')+'</ul>'+
        '<form method="dialog"><button class="md-text" value="cancel" autofocus>取消</button>'+
        '<button class="md-text collection-remove" value="delete">确认删除</button></form>';
    document.body.append(dialog);
    return new Promise(resolve=>{
        dialog.onclose=()=>{dialog.remove();resolve(dialog.returnValue==='delete');};
        dialog.showModal();
    });
}

function parseSheet(sheet){
    const {rows,rowNumbers}=sheet;
    const totals=['总成绩','总分','复测总分','复测得分'];
    const header=rows.findIndex(row=>row.some(v=>/^t0*1(?:题)?(?:答案|作答|得分)?$/.test(norm(v))||totals.includes(norm(v))));
    if(header<0)throw Error('请提供总分列或 t1、t2 等题序列');
    const names=rows[header].map(norm), columns=new Map();
    const labels={paperCode:['个人卷号','卷号','个人试卷编号'],examNo:['考号','准考证号','学号'],name:['姓名','学生姓名','考生姓名'],rawScore:totals};
    names.forEach((value,i)=>{
        const m=value.match(/^t(\d+)(?:题)?(?:答案|作答|得分)?$/);
        if(!m)return;
        const n=Number(m[1]);
        if(!n||n>2000||columns.has(n))throw Error('请核对涂卡表的题序列 '+value);
        columns.set(n,i);
    });
    if(columns.size&&Math.max(...columns.keys())!==columns.size)throw Error('题序应从 t1 开始连续排列');
    const fields=Object.entries(labels).map(([key,keys])=>[key,keys.map(k=>names.indexOf(k)).find(i=>i>=0)]);
    return rows.slice(header+1).map((row,index)=>{
        const data={sheetRow:rowNumbers?.[header+1+index]??header+index+2};
        for(const [k,col] of fields)if(col>=0)data[k]=row[col]??'';
        data.answers=Array.from({length:columns.size},(_,n)=>row[columns.get(n+1)]??'');
        return data;
    });
}
async function mount(host,ctx){
    const {data,state,table,line,field,input,select,points,pill,dialog,csv,tag,sources,batchId,file}=ctx;
    const root=document.createElement('div');root.className='gb-ret';
    host.replaceChildren(root);
    const $=id=>root.querySelector('#'+id);
    const act=(k,t,cls='',v='')=>'<button type="button" class="gb-btn '+cls+'" data-ret="'+k+'" data-id="'+H(v)+'">'+t+'</button>';
    const origin=data?.exam||sources?.[0];
    const base=origin?'/exam/'+encodeURIComponent(origin.id)+'/reviews':'';
    const path=id=>'/reviews/'+encodeURIComponent(id);
    const students=new Set(ctx.students||state.reviewIds||[]);
    const names=data?.scores.filter(s=>students.has(s.studentId)).map(s=>s.name)||[];
    const priorities=[['loss','个人失分最多'],['class','全班得分率最低'],['errors','个人错项最多']];
    let batch, pending, busy=false;
    const sourceList=rows=>rows.length?'<div class="ret-sources">'+rows.map((s,i)=>
        '<span><b>卷'+(i+1)+'</b> '+H(s.name)+(s.date?' · '+H(s.date):'')+'</span>').join('')+'</div>':'';
    const count=sources?sources.reduce((n,e)=>n+e.itemCount,0):data?.items.length;
    const form=batchId?'':(sources ?
        '<h2>选中考试 · '+sources.length+' 场</h2>'+sourceList(sources)+'<div id="retPeople"></div>':
        '<div class="ret-head"><h2>个人错题卷</h2>'+pill(students.size+' 人')+
        '<span class="gb-meta">'+H(names.slice(0,6).join('、'))+(names.length>6?' 等':'')+'</span>'+tag('tab','选择学生','rank','link')+'</div>')+
        '<div class="ret-form">'+field('批次名称',input('retTitle',state.reviewTitle||'','maxlength="120" placeholder="错题复测"'))+
        field('每人优先错题数（整组补齐）',input('retLimit',state.reviewLimit||Math.min(10,count),'type="number" min="1" max="2000" required'))+
        field('优先选题',select('retOrder',priorities,state.reviewOrder||'loss'))+
        field('卷面题号',select('retNumber',[['new','重新编号'],['original','保留原题号']],state.reviewNumber||'new'))+
        act('create','生成错题卷','prime')+'</div>';
    root.innerHTML=form+'<div class="ret-head ret-history" '+(sources||batchId?'hidden':'')+'><h2>'+
        (batchId?'':'复测批次')+'</h2><div id="retList"></div>'+tag('reviewGroups','我的试卷 · 错题卷组合','','link')+'</div>'+
        '<div id="retNote" role="status"></div><div id="retBatch"></div>';
    if(!batchId){
        root.querySelector('.ret-form').oninput=()=>Object.assign(state,{reviewTitle:$('retTitle').value,
            reviewLimit:$('retLimit').value,reviewOrder:$('retOrder').value,reviewNumber:$('retNumber').value});
    }
    const create=root.querySelector('[data-ret=create]');
    function choosePeople(people){
        if(!state.reviewIds)people.forEach(p=>students.add(p.studentId));
        const groups=Array.from(new Set(people.flatMap(p=>p.groups))).sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}));
        $('retPeople').innerHTML='<div class="ret-head"><h2 id="retPicked"></h2>'+
            input('retSearch','','type="search" placeholder="姓名、学号" aria-label="搜索学生"')+
            select('retClass',[['','全部竞赛班'],...groups.map(g=>[g,g])],'','aria-label="筛选竞赛班"')+
            select('retCoverage',[['','全部学生'],['all','参加全部考试']],'','aria-label="参试范围"')+
            act('pickGroup','选择筛选结果','link')+act('clearGroup','取消选择','link')+
            '</div><div id="retStudentGrid"></div>';
        const filtered=()=>people.filter(p=>(!$('retClass').value||p.groups.includes($('retClass').value))&&
            (!$('retCoverage').value||p.count===sources.length)&&norm(p.name+p.studentNo).includes(norm($('retSearch').value)));
        const update=()=>{
            state.reviewIds=[...students];
            $('retPicked').textContent='已选 '+students.size+' / '+people.length+' 人';
            create.disabled=!students.size;
        };
        const draw=()=>{
            const rows=filtered();
            $('retStudentGrid').innerHTML=rows.map(p=>'<label><input type="checkbox" value="'+H(p.studentId)+'" '+
                (students.has(p.studentId)?'checked':'')+'><span>'+H(p.name)+(p.studentNo?' · '+H(p.studentNo):'')+
                '</span><b title="含小题分的考试场数">'+p.count+' 场</b></label>').join('')||'<p>筛选结果 0 人</p>';
            update();
        };
        $('retSearch').oninput=$('retClass').onchange=$('retCoverage').onchange=draw;
        $('retStudentGrid').onchange=e=>{
            const cb=e.target;
            if(cb.checked)students.add(cb.value);else students.delete(cb.value);
            update();
        };
        root.querySelector('[data-ret=pickGroup]').onclick=e=>{
            e.stopPropagation();students.clear();
            filtered().forEach(p=>students.add(p.studentId));draw();
        };
        root.querySelector('[data-ret=clearGroup]').onclick=e=>{
            e.stopPropagation();students.clear();draw();
        };
        draw();
    }
    const sourcePos=q=>(q.sourceIndex?'卷'+q.sourceIndex+'·':'')+(q.outsideExam?'补题':q.position);
    const announce=(t,bad=false)=>{const box=$('retNote');box.textContent=t;box.className=bad?'gb-warning':'gb-meta';};
    const participant=id=>batch.papers.find(p=>p.studentId===id);
    function render(value){
        pending=null;
        const names=new Intl.Collator('zh-CN',{numeric:true});
        batch={...value,papers:[...value.papers].sort((a,b)=>names.compare(a.name,b.name)
            ||names.compare(a.studentNo||a.examNo||'',b.studentNo||b.examNo||'')
            ||a.paperCode.localeCompare(b.paperCode))};
        state.retest=batch.id;
        const results=batch.results;
        const skipped=batch.skipped.map(s=>s.name+' · '+s.reason);
        const fallback=batch.papers.filter(p=>p.warning);
        const summary=priorities.find(i=>i[0]===batch.priority)?.[1]||'';
        if(batchId)document.querySelector('#resultsView .gb-head h1').textContent=value.title;
        $('retBatch').innerHTML=((!sources&&(batchId||batch.sources?.length>1))?sourceList(batch.sources||[]):'')+
            '<div class="ret-overview">'+
            '<div><b>'+batch.papers.length+' 份</b> · '+H(summary)+' · '+(batch.numbering==='new'?'重新编号':'保留原题号')+' · 已阅 '+Object.keys(results).length+' 份</div>'+
            '<div class="gb-actions">'+act('word','批量导出 Word')+act('pdf','批量导出 PDF')+act('file','导入成绩','prime')+
            (Object.keys(results).length?act('export','导出成绩'):'')+'</div></div>'+
            (fallback.length?'<p class="gb-warning">'+fallback.length+' 人按个人失分选题 · 逐项作答待补</p>':'')+
            (skipped.length?'<details><summary>跳过 '+skipped.length+' 人</summary>'+H(skipped.join('，'))+'</details>':'')+
            '<input id="retFile" type="file" hidden accept=".xlsx,.xls,.csv,.tsv,.xlsm"><div id="retCheck"></div>'+
            '<div class="ret-head ret-filter">'+input('retFind','','type="search" placeholder="姓名、考号、个人卷号" aria-label="搜索个人错题卷"')+
            select('retStatus',[['','全部试卷'],['todo','待阅'],['done','已阅']],'','aria-label="阅卷状态"')+
            '<span role="status" id="retFound"></span><div class="collection-actions" id="retPaperActions"></div></div><div id="retPapers"></div>';
        const drawPapers=()=>{
            const query=norm($('retFind').value),status=$('retStatus').value;
            const papers=batch.papers.filter(p=>(!status||!!results[p.studentId]===(status==='done'))&&norm([p.name,p.studentNo,p.examNo,p.paperCode].join(' ')).includes(query));
            $('retFound').textContent=papers.length+' / '+batch.papers.length+' 份';
            $('retPapers').innerHTML=table(['选择','姓名','个人卷号','选中 / 错题','卷面题量','原卷题序','复测分 / 满分','操作'],papers.map(p=>{
                const r=results[p.studentId],id=p.studentId;
                return line(pickBox(id,p.name+' '+p.paperCode),H(p.name),H(p.paperCode),(p.selectedCount??p.count)+' / '+p.available,p.count+' 题',
                    '<span class="ret-nums">'+p.items.map(sourcePos).join('、')+'</span>',
                    (r?'<b>'+points(r.rawScore)+'</b>':'待阅')+' / '+points(p.totalScore),
                    act('detail','试题与作答','link',id)+act('word','导出 Word','link',id)+act('pdf','导出 PDF','link',id)+
                    act('remove','删除','link danger',id));
            }).join(''));
            selection($('retPaperActions'),$('retPapers'),papers,selected=>run('remove',selected),'份');
        };
        $('retFind').oninput=$('retStatus').onchange=drawPapers;
        drawPapers();
        $('retFile').onchange=()=>run('read');
    }
    async function history(current){
        const list=await api(base);
        if(!root.isConnected)return;
        if(!list.length){
            $('retBatch').innerHTML='<p class="gb-blank">暂无复测批次</p>';return;
        }
        const id=current?.id||list.find(r=>r.id===state.retest)?.id||list[0].id;
        const result=current||await api(path(id));
        if(!root.isConnected)return;
        $('retList').innerHTML=select('retWhich',list.map(r=>[r.id,r.created.replace('T',' ')+' · '+r.title]),id,'aria-label="复测批次"');
        $('retWhich').onchange=()=>run('switch');
        render(result);
    }
    function detail(id){
        const p=participant(id),r=batch.results[id];
        dialog(p.name+' · '+p.paperCode,(p.warning?'<p>'+H(p.warning)+'</p>':'')+
            table(['涂卡列','打印题号','原卷题序','原得分','错项','班级得分率','答案','复测作答','复测得分'],p.items.map((q,n)=>
                line('t'+(n+1),H(q.number),sourcePos(q),points(q.mark),q.errors??'—',q.rate==null?'—':points(q.rate)+'%',
                     H(q.key||'人工阅卷'),H(r?.responses[n]||'—'),points(r?.marks[n]))).join('')),tag('close','关闭'));
        document.getElementById('gbDialog').classList.add('gb-wide');
    }
    function spreadsheet(){
        const rows=[['个人卷号','姓名','考号','复测总分','满分','涂卡列','打印题号','原卷题序','标准答案','作答','错项','小题得分']];
        for(const p of batch.papers){
            const r=batch.results[p.studentId];
            if(!r)continue;
            p.items.forEach((q,n)=>rows.push([p.paperCode,p.name,r.examNo||p.examNo||p.studentNo,r.rawScore,p.totalScore,'t'+(n+1),q.number,sourcePos(q),q.key,r.responses[n],r.errorsPerItem[n],r.marks[n]]));
        }
        csv('复测成绩-'+batch.id.slice(0,8),rows);
    }
    async function check(){
        const params={rows:pending.rows,version:batch.version,replace:$('retReplace').checked,kind:$('retKind').value};
        const picker=$('retKind'), replace=$('retReplace');
        picker.disabled=replace.disabled=true;
        let result;
        try{result=await api(path(batch.id)+'/preview',params);}
        finally{picker.disabled=replace.disabled=false;}
        if(!root.isConnected||!pending)return;
        pending.submission=result.token?{...params,token:result.token}:null;
        $('retPreview').innerHTML=result.errors.map(t=>'<p class="gb-warning">'+H(t)+'</p>').join('')+
            result.warnings.map(t=>'<p>'+H(t)+'</p>').join('')+
            (Object.keys(result.results).length?table(['姓名','个人卷号','复测得分','满分','错项数','操作'],Object.entries(result.results).map(([id,r])=>
                line(H(participant(id).name),H(r.paperCode),points(r.rawScore),points(participant(id).totalScore),
                r.kind?'—':r.errorsPerItem.reduce((a,b)=>a+b,0),batch.results[id]?'更新':'新增')).join('')):'')+
            (result.token?act('save','确认导入 · '+Object.keys(result.results).length+' 人','prime'):'');
    }
    async function execute(action,id){
        if(action==='init'){
            if(batchId){
                const info=await api(path(batchId));
                if(!root.isConnected)return;
                render(info);
                if(file)return execute('read',file);
                return;
            }
            if(sources){
                const result=await api('/reviews/students',{sources});
                if(!root.isConnected)return;
                choosePeople(result.students);
                if(state.retest){const saved=await api(path(state.retest));if(root.isConnected)render(saved);}
                return;
            }
            return history();
        }
        if(action==='switch'){
            const selected=$('retWhich');
            try{render(await api(path(selected.value)));}catch(e){selected.value=batch.id;throw e;}
        }
        if(action==='remove'){
            if(pending)throw Error('请先完成或取消成绩导入');
            const selected=Array.isArray(id)?id:[participant(id)];
            const deleteGroup=selected.length===batch.papers.length;
            const graded=selected.filter(p=>batch.results[p.studentId]).length;
            const message=(deleteGroup?'已选全部个人卷，同时删除组合「'+batch.title+'」。':'')+
                (graded?'同时删除所选个人卷的 '+graded+' 份复测成绩及作答记录。':'')+
                (deleteGroup?'':'其余学生的卷号和复测成绩保留。')+'原考试成绩和题库试题保留。';
            if(!await confirmDeletion('删除 '+selected.length+' 份个人错题卷',
                    selected.map(p=>p.name+' · '+p.paperCode),message))return;
            const result=await api(path(batch.id)+'/delete-papers',{
                version:batch.version,studentIds:selected.map(p=>p.studentId),deleteGroup});
            if(!root.isConnected)return;
            window.showToast?.('已删除 '+result.deleted+' 份个人错题卷','success');
            if(result.groupRemoved){
                delete state.retest;
                if(batchId)return showGroups();
                $('retList').replaceChildren();
                return history();
            }
            const term=$('retFind').value, status=$('retStatus').value, top=$('retPapers').firstElementChild.scrollTop;
            render(result.group);
            $('retStatus').value=status;
            $('retFind').value=term;
            $('retFind').oninput();
            $('retPapers').firstElementChild.scrollTop=top;
        }
        if(action==='create'){
            if(!students.size)throw Error('请选择学生');
            const limit=$('retLimit');
            if(!limit.reportValidity())return;
            const value=await api(base,{version:origin.version,sources,studentIds:[...students],limit:Number(limit.value),
                title:$('retTitle').value.trim(),priority:$('retOrder').value,numbering:$('retNumber').value});
            if(!root.isConnected)return;
            if(sources){
                state.retest=value.id;
                return Campus.reviews({batchId:value.id});
            }
            await history(value);
            announce('已生成 '+value.papers.length+' 份错题卷');
        }
        if(action==='word'||action==='pdf'){
            const picked=[...$('retPapers').querySelectorAll('[data-pick-paper]:checked')].map(cb=>cb.dataset.pickPaper);
            const studentIds=id?[id]:(picked.length?picked:null);
            const settings=await window.ReviewLayout.open({format:action,batch,studentIds});
            if(!settings)return;
            announce('正在导出…');
            const res=await fetch('/api/results'+path(batch.id)+'/download',{method:'POST',
                headers:{'Content-Type':'application/json'},body:JSON.stringify({...settings,format:action,studentIds})});
            if(!res.ok)throw Error((await res.json().catch(()=>({}))).detail||'请核对试题与导出环境');
            const a=document.createElement('a');a.href=URL.createObjectURL(await res.blob());
            const person=studentIds?.length===1?participant(studentIds[0]):null;
            const label=person?(settings.show_paper_code?person.paperCode+' ':'')+(person.exportName||person.name):batch.id.slice(0,8);
            a.download='错题卷-'+label+'-'+action+'.zip';
            a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000);announce('已生成 '+a.download);
        }
        if(action==='detail')detail(id);
        if(action==='export')spreadsheet();
        if(action==='file'){$('retFile').value='';$('retFile').click();}
        if(action==='read'){
            const file=id instanceof File?id:$('retFile').files[0];if(!file)return;
            pending=null;$('retCheck').replaceChildren();
            const form=new FormData();form.append('file',file);
            pending={rows:parseSheet(await api('/decode-sheet',form))};
            const modes=pending.rows[0]?.answers.length?[['scan','涂卡作答'],['marks','小题分'],['total','仅总分']]:[['total','仅总分']];
            $('retCheck').innerHTML='<div class="ret-head"><b>'+H(file.name)+'</b>'+
                select('retKind',modes,modes[0][0],'aria-label="成绩格式"')+
                '<label><input type="checkbox" id="retReplace"> 更新已有成绩</label>'+act('dismiss','取消','link')+'</div><div id="retPreview"></div>';
            $('retKind').onchange=$('retReplace').onchange=()=>run('preview');
            return check();
        }
        if(action==='dismiss'){pending=null;$('retCheck').replaceChildren();}
        if(action==='preview'){pending.submission=null;$('retPreview').replaceChildren();return check();}
        if(action==='save'&&pending?.submission){
            render(await api(path(batch.id)+'/save',pending.submission));
            announce('复测成绩已导入');
        }
    }
    async function run(action,id){
        if(busy)return;
        busy=true;announce('');
        root.setAttribute('aria-busy','true');
        const controls=[...root.querySelectorAll('button:enabled,select:enabled,#retReplace:enabled')];
        controls.forEach(el=>el.disabled=true);
        try{await execute(action,id);}
        catch(e){announce(e.message,true);}
        finally{busy=false;controls.forEach(el=>el.disabled=false);root.removeAttribute('aria-busy');}
    }
    root.onclick=e=>{const btn=e.target.closest('[data-ret]');if(btn)run(btn.dataset.ret,btn.dataset.id);};
    if(create)create.disabled=!students.size;
    await run('init');
}
let groupsOpen=false, recordsTicket=0, groupRows=[];
function showSaved(){groupsOpen=false;applyTab();}
function showGroups(){
    groupsOpen=true;
    if(document.body.dataset.workspace==='records')return applyTab();
    return window.openSavedPapersModal();
}
function applyTab(){
    const list=document.getElementById('savedPapersListContainer');
    const panel=list?.closest('.records-list-panel');
    if(!panel)return;
    panel.classList.toggle('ret-browsing',groupsOpen);
    panel.querySelector(groupsOpen?'#savedSelection':'#retSelection')?.resetSelection?.();
    panel.querySelectorAll('[data-ret-tab]').forEach(el=>el.setAttribute('aria-pressed',String((el.dataset.retTab==='groups')===groupsOpen)));
}
async function removeGroups(rows){
    const count=rows.reduce((sum,row)=>sum+row.total,0);
    const marked=rows.reduce((sum,row)=>sum+row.marked,0);
    if(!await confirmDeletion('删除 '+rows.length+' 个错题卷组合',rows.map(g=>g.title+' · '+g.total+' 份'),
            '将删除 '+count+' 份个人错题卷'+(marked?'及 '+marked+' 份复测成绩和作答记录':'')+'。原考试成绩和题库试题保留。'))return;
    try{
        const result=await api('/reviews/delete',{groups:rows.map(({id,version})=>({id,version}))});
        window.showToast?.('已删除 '+result.deleted+' 个错题卷组合','success');
        await records();
    }catch(error){window.showToast?.(error.message,'error');}
}
function renderCards(){
    const el=id=>document.getElementById(id);
    const keyword=norm(el('retGroupSearch').value), filter=el('retGroupStatus').value;
    const rows=groupRows.filter(g=>(!filter||(filter==='done'?g.marked===g.total:g.marked<g.total))&&
        norm([g.title,g.created,...g.names,...g.sources.map(s=>s.name)].join(' ')).includes(keyword));
    el('retGroupCards').innerHTML=rows.map(g=>{
        const amount=g.minItems===g.maxItems?g.minItems:g.minItems+'–'+g.maxItems;
        return '<article class="saved-paper-card ret-card">'+
            '<div class="saved-paper-card-heading">'+pickBox(g.id,g.title)+
            '<span class="saved-paper-type-badge">'+g.sources.length+' 场考试</span>'+
            '<h4 title="'+H(g.title)+'">'+H(g.title)+'</h4></div>'+
            '<div class="ret-card-meta"><span>'+H(g.created.replace('T',' ').slice(0,16))+'</span><span>'+g.total+' 人</span><span>每人 '+amount+' 题</span></div>'+
            '<details><summary>来源试卷 · '+g.sources.length+' 场</summary>'+
            g.sources.map((s,i)=>'<div>卷'+(i+1)+' · '+H(s.name)+(s.date?' · '+H(s.date):'')+'</div>').join('')+'</details>'+
            '<progress class="ret-progress" aria-label="阅卷进度" max="'+Math.max(1,g.total)+'" value="'+g.marked+'"></progress>'+
            '<div class="ret-card-actions"><span>已阅 '+g.marked+' / '+g.total+'</span>'+
            '<button type="button" data-review-open="'+H(g.id)+'">查看与导出</button>'+
            '<button type="button" class="ret-main" data-review-file="'+H(g.id)+'">导入成绩</button>'+
            '<button type="button" class="collection-remove" data-review-delete="'+H(g.id)+'" aria-label="删除组合 '+H(g.title)+'" title="删除组合">'+
            '<i class="fa-solid fa-trash-can" aria-hidden="true"></i></button></div></article>';
    }).join('')||'<div class="gb-blank">'+(groupRows.length?'筛选结果 0 组':'暂无错题卷组合')+'</div>';
    selection(el('retSelection'),el('retGroupCards'),rows,removeGroups,'组');
}
async function records(){
    const list=document.getElementById('savedPapersListContainer'),panel=list?.closest('.records-list-panel');
    if(!panel)return;
    if(!document.getElementById('retRecords')){
        const tabs=document.createElement('div');
        tabs.id='retRecordTabs';
        tabs.className='md-segments';
        tabs.setAttribute('role','group');
        tabs.setAttribute('aria-label','试卷类别');
        tabs.innerHTML='<button type="button" data-ret-tab="saved">已保存试卷 <span id="savedPaperTotalCount"></span></button><button type="button" data-ret-tab="groups">错题卷组合 <span id="retTotal"></span></button>';
        tabs.onclick=e=>{
            const tab=e.target.closest('[data-ret-tab]');
            if(tab){groupsOpen=tab.dataset.retTab==='groups';applyTab();}
        };
        const toolbar=document.createElement('div');
        toolbar.className='collection-bar';
        toolbar.innerHTML='<div class="collection-actions" id="savedSelection" hidden></div><div class="collection-actions" id="retSelection" hidden></div>';
        toolbar.prepend(tabs);
        panel.prepend(toolbar);
        const box=document.createElement('div');
        box.id='retRecords';
        box.innerHTML='<div class="ret-card-filters"><input class="glass-input" type="search" id="retGroupSearch" placeholder="组合名称、考试或姓名" aria-label="搜索错题卷组合">'+
            '<select id="retGroupStatus" class="glass-select" aria-label="阅卷状态"><option value="">全部状态</option><option value="pending">待阅</option><option value="done">全部已阅</option></select>'+
            '<button type="button" id="retReload">刷新</button><button type="button" class="ret-main" id="retBuild">选择考试组卷</button></div>'+
            '<div class="records-list-container"><div class="records-paper-grid" id="retGroupCards"></div></div>'+
            '<input hidden type="file" id="retGroupUpload" accept=".xlsx,.xls,.csv,.tsv,.xlsm">';
        panel.append(box);
        const upload=document.getElementById('retGroupUpload');
        document.getElementById('retBuild').onclick=()=>Campus.results();
        document.getElementById('retReload').onclick=records;
        document.getElementById('retGroupSearch').oninput=renderCards;
        document.getElementById('retGroupStatus').onchange=renderCards;
        box.onclick=e=>{
            const open=e.target.closest('[data-review-open]'), pick=e.target.closest('[data-review-file]'), del=e.target.closest('[data-review-delete]');
            if(del)return removeGroups(groupRows.filter(g=>g.id===del.dataset.reviewDelete));
            if(open)return Campus.reviews({batchId:open.dataset.reviewOpen});
            if(pick){
                upload.value='';
                upload.onchange=()=>{
                    if(upload.files[0])Campus.reviews({batchId:pick.dataset.reviewFile,file:upload.files[0]});
                };
                upload.click();
            }
        };
    }
    applyTab();
    const ticket=++recordsTicket, cards=document.getElementById('retGroupCards'), top=cards.parentElement.scrollTop;
    groupRows=[];
    cards.onchange=null;
    document.getElementById('retSelection').hidden=true;
    cards.textContent='正在读取错题卷组合…';
    try{
        const response=await api('/reviews');
        if(ticket!==recordsTicket)return;
        groupRows=response.groups;
        document.getElementById('retTotal').textContent=groupRows.length;
        renderCards();
        cards.parentElement.scrollTop=top;
    }catch(e){
        if(ticket===recordsTicket)cards.textContent=e.message;
    }
}
window.ReviewDesk={mount,records,showSaved,showGroups,pickBox,selection,confirmDeletion};
})();
