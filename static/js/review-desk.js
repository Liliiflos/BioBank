/* Personal practice papers and optical retests live with the source exam. */
(() => {
'use strict';
const {esc:H,api}=Campus;
const norm=s=>String(s??'').normalize('NFKC').replace(/\s+/g,'').toLowerCase();

function parseSheet(sheet){
    const {rows,rowNumbers}=sheet;
    const header=rows.findIndex(row=>row.some(v=>/^t0*1(?:题)?(?:答案|作答)?$/.test(norm(v))));
    if(header<0)throw Error('请使用包含 t1、t2 等作答列的涂卡表');
    const names=rows[header].map(norm), columns=new Map();
    const labels={paperCode:['个人卷号','卷号','个人试卷编号'],examNo:['考号','准考证号','学号'],name:['姓名','学生姓名','考生姓名'],rawScore:['总成绩','总分']};
    names.forEach((value,i)=>{
        const m=value.match(/^t(\d+)(?:题)?(?:答案|作答)?$/);
        if(!m)return;
        const n=Number(m[1]);
        if(!n||n>2000||columns.has(n))throw Error('请核对涂卡表的题序列 '+value);
        columns.set(n,i);
    });
    if(Math.max(...columns.keys())!==columns.size)throw Error('涂卡题序应从 t1 开始连续排列');
    const fields=Object.entries(labels).map(([key,keys])=>[key,keys.map(k=>names.indexOf(k)).find(i=>i>=0)]);
    return rows.slice(header+1).map((row,index)=>{
        const data={sheetRow:rowNumbers?.[header+1+index]??header+index+2};
        for(const [k,col] of fields)if(col>=0)data[k]=row[col]??'';
        data.answers=Array.from({length:columns.size},(_,n)=>row[columns.get(n+1)]??'');
        return data;
    });
}
async function mount(host,ctx){
    const {data,state,students,table,line,field,input,select,points,pill,dialog,csv,tag}=ctx;
    const root=document.createElement('div');root.className='gb-ret';
    host.replaceChildren(root);
    const $=id=>root.querySelector('#'+id);
    const act=(k,t,cls='',v='')=>'<button type="button" class="gb-btn '+cls+'" data-ret="'+k+'" data-id="'+H(v)+'">'+t+'</button>';
    const base='/exam/'+encodeURIComponent(data.exam.id)+'/reviews';
    const path=id=>'/reviews/'+encodeURIComponent(id);
    const names=data.scores.filter(s=>students.includes(s.studentId)).map(s=>s.name);
    const priorities=[['loss','个人失分最多'],['class','全班得分率最低'],['errors','个人错项最多']];
    let batch, pending, busy=false;
    root.innerHTML='<div class="ret-head"><h2>个人错题卷</h2>'+pill(students.length+' 人')+
        '<span class="gb-meta">'+H(names.slice(0,6).join('、'))+(names.length>6?' 等':'')+'</span>'+tag('tab','选择学生','rank','link')+'</div>'+
        '<div class="ret-form">'+field('批次名称',input('retTitle','','maxlength="120" placeholder="错题复测"'))+
        field('每人最多题数',input('retLimit',Math.min(10,data.items.length),'type="number" min="1" max="2000" required'))+
        field('优先选题',select('retOrder',priorities,'loss'))+
        field('卷面题号',select('retNumber',[['new','重新编号'],['original','保留原题号']],'new'))+act('create','生成错题卷','prime')+'</div>'+
        '<div class="ret-head ret-history"><h2>复测批次</h2><div id="retList"></div></div><div id="retNote" role="status"></div><div id="retBatch"></div>';
    const announce=(t,bad=false)=>{const box=$('retNote');box.textContent=t;box.className=bad?'gb-warning':'gb-meta';};
    const participant=id=>batch.papers.find(p=>p.studentId===id);
    function render(value){
        pending=null;batch=value;
        state.retest=batch.id;
        const results=batch.results;
        const skipped=batch.skipped.map(s=>s.name+' · '+s.reason);
        const fallback=batch.papers.filter(p=>p.warning);
        const summary=priorities.find(i=>i[0]===batch.priority)?.[1]||'';
        $('retBatch').innerHTML='<div class="ret-overview">'+
            '<div><b>'+batch.papers.length+' 份</b> · '+H(summary)+' · '+(batch.numbering==='new'?'重新编号':'保留原题号')+' · 已阅 '+Object.keys(results).length+' 份</div>'+
            '<div class="gb-actions">'+act('word','批量导出 Word')+act('pdf','批量导出 PDF')+act('file','导入复测涂卡','prime')+
            (Object.keys(results).length?act('export','导出成绩'):'')+'</div></div>'+
            (fallback.length?'<p class="gb-warning">'+fallback.length+' 人按个人失分选题 · 逐项作答待补</p>':'')+
            (skipped.length?'<details><summary>跳过 '+skipped.length+' 人</summary>'+H(skipped.join('，'))+'</details>':'')+
            '<input id="retFile" type="file" hidden accept=".xlsx,.xls,.csv,.tsv,.xlsm"><div id="retCheck"></div>'+
            table(['姓名','个人卷号','选题 / 错题','原卷题序','复测分 / 满分','操作'],batch.papers.map(p=>{
                const r=results[p.studentId],id=p.studentId;
                return line(H(p.name),H(p.paperCode),p.count+' / '+p.available,
                    '<span class="ret-nums">'+p.items.map(q=>q.position).join('、')+'</span>',
                    (r?'<b>'+points(r.rawScore)+'</b>':'待阅')+' / '+points(p.totalScore),
                    act('detail','试题与作答','link',id)+act('word','导出 Word','link',id)+act('pdf','导出 PDF','link',id));
            }).join(''));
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
                line('t'+(n+1),H(q.number),q.position,points(q.mark),q.errors??'—',q.rate==null?'—':points(q.rate)+'%',
                     H(q.key||'人工阅卷'),H(r?.responses[n]||'—'),points(r?.marks[n]))).join('')),tag('close','关闭'));
        document.getElementById('gbDialog').classList.add('gb-wide');
    }
    function spreadsheet(){
        const rows=[['个人卷号','姓名','考号','复测总分','满分','涂卡列','打印题号','原卷题序','标准答案','作答','错项','小题得分']];
        for(const p of batch.papers){
            const r=batch.results[p.studentId];
            if(!r)continue;
            p.items.forEach((q,n)=>rows.push([p.paperCode,p.name,r.examNo||p.examNo||p.studentNo,r.rawScore,p.totalScore,'t'+(n+1),q.number,q.position,q.key,r.responses[n],r.errorsPerItem[n],r.marks[n]]));
        }
        csv('复测成绩-'+batch.id.slice(0,8),rows);
    }
    async function check(){
        const params={rows:pending.rows,version:batch.version,replace:$('retReplace').checked};
        const result=await api(path(batch.id)+'/preview',params);
        pending.submission=result.token?{...params,token:result.token}:null;
        $('retPreview').innerHTML=result.errors.map(t=>'<p class="gb-warning">'+H(t)+'</p>').join('')+
            result.warnings.map(t=>'<p>'+H(t)+'</p>').join('')+
            (Object.keys(result.results).length?table(['姓名','个人卷号','复测得分','满分','错项数','操作'],Object.entries(result.results).map(([id,r])=>
                line(H(participant(id).name),H(r.paperCode),points(r.rawScore),points(participant(id).totalScore),
                r.errorsPerItem.reduce((a,b)=>a+b,0),batch.results[id]?'更新':'新增')).join('')):'')+
            (result.token?act('save','确认导入 · '+Object.keys(result.results).length+' 人','prime'):'');
    }
    async function execute(action,id){
        if(action==='init')return history();
        if(action==='switch'){
            const selected=$('retWhich');
            try{render(await api(path(selected.value)));}catch(e){selected.value=batch.id;throw e;}
        }
        if(action==='create'){
            if(!students.length)throw Error('请选择学生');
            const limit=$('retLimit');
            if(!limit.reportValidity())return;
            const value=await api(base,{version:data.exam.version,studentIds:students,limit:Number(limit.value),
                title:$('retTitle').value.trim(),priority:$('retOrder').value,numbering:$('retNumber').value});
            await history(value);
            announce('已生成 '+value.papers.length+' 份错题卷');
        }
        if(action==='word'||action==='pdf'){
            announce('正在导出…');
            const res=await fetch('/api/results'+path(batch.id)+'/download',{method:'POST',
                headers:{'Content-Type':'application/json'},body:JSON.stringify({format:action,studentIds:id?[id]:null})});
            if(!res.ok)throw Error((await res.json().catch(()=>({}))).detail||'请核对试题与导出环境');
            const a=document.createElement('a');a.href=URL.createObjectURL(await res.blob());
            a.download='错题卷-'+(id?participant(id).paperCode:batch.id.slice(0,8))+'-'+action+'.zip';
            a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000);announce('已生成 '+a.download);
        }
        if(action==='detail')detail(id);
        if(action==='export')spreadsheet();
        if(action==='file'){$('retFile').value='';$('retFile').click();}
        if(action==='read'){
            const file=$('retFile').files[0];if(!file)return;
            pending=null;$('retCheck').replaceChildren();
            const form=new FormData();form.append('file',file);
            pending={rows:parseSheet(await api('/decode-sheet',form))};
            $('retCheck').innerHTML='<div class="ret-head"><b>'+H(file.name)+'</b><label><input type="checkbox" id="retReplace"> 更新已有成绩</label>'+act('dismiss','取消','link')+'</div><div id="retPreview"></div>';
            $('retReplace').onchange=()=>run('preview');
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
    root.querySelector('[data-ret=create]').disabled=!students.length;
    await run('init');
}
window.ReviewDesk={mount};
})();
