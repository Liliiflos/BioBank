(() => {
'use strict';
const {api,esc:H,fmt:N,cache,refresh,paperCode:code}=Campus;
const root=document.getElementById('resultsView');
const $=id=>root.querySelector('#'+id);
const url=id=>'/exam/'+encodeURIComponent(id);
const tag=(a,t,v='',css='',extra='')=>`<button type="button" class="gb-btn ${css}" data-act="${a}" data-val="${H(v)}" ${extra}>${t}</button>`;
const icon=k=>'<i class="fa-solid fa-'+k+'" aria-hidden="true"></i>';
const primary=(a,t,v='')=>tag(a,t,v,'prime');
const link=(a,t,v)=>tag(a,t,v,'link');
const field=(t,s,c='')=>`<label class="gb-field ${c}"><span>${t}</span>${s}</label>`;
const input=(id,v='',attr='')=>`<input id="${id}" value="${H(v)}" ${attr}>`;
const options=(pairs,v)=>pairs.map(([key,t])=>`<option value="${H(key)}" ${String(key)===String(v)?'selected':''}>${H(t)}</option>`).join('');
const select=(id,pairs,v='',extra='')=>`<select id="${id}" ${extra}>${options(pairs,v)}</select>`;
const table=(heads,body)=>`<div class="gb-grid"><table><thead><tr>${heads.map(t=>'<th>'+t+'</th>').join('')}</tr></thead><tbody>${body||'<tr><td colspan="'+heads.length+'" class="gb-blank">暂无记录</td></tr>'}</tbody></table></div>`;
const line=(...cells)=>'<tr>'+cells.map(t=>'<td>'+t+'</td>').join('')+'</tr>';
const blank=t=>'<div class="gb-blank">'+H(t)+'</div>';
const pill=(t,c='')=>'<span class="gb-pill '+c+'">'+H(t)+'</span>';
const header=(t,sub,a)=>`<div class="gb-head"><div><h1>${H(t)}</h1>${sub?'<div class="gb-meta">'+sub+'</div>':''}</div><div class="gb-actions">${a}</div></div><div role="alert" id="gbError" hidden></div>`;
const stats=arr=>'<div class="gb-stats">'+arr.map(([t,v])=>'<article><span>'+t+'</span><b>'+v+'</b></article>').join('')+'</div>';
const rate=n=>n==null?'—':N(n)+'%';
const scoreFormat=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:4});
const points=n=>n==null||n===''?'—':scoreFormat.format(n);
const bar=(n,title)=>n==null?'—':`<span class="gb-bar" data-viz="${H(title)}" data-stat="得分率 ${rate(n)}">${rate(n)}</span>`;
const match=(raw,q)=>String(raw).toLowerCase().includes(q.trim().toLowerCase());
const paper=k=>cache.papers.find(p=>p.paperKey===k);
const paperName=e=>(e.paperState==='current'&&paper(e.paperKey)?.title)||e.paperTitle||'';
const keyText=e=>[e.id,e.name,e.date,e.paperType,e.paperTitle,paperName(e),e.paperKey,code(e.paperKey)].join(' ');
function paperRef(e){
    if(!e.paperKey)return pill(e.paperType||'待关联','muted');
    const title=H(paperName(e)||code(e.paperKey));
    const text=state.trash||e.paperState!=='current'?title:link('paper',title,e.paperKey);
    return '<div class="gb-paper-ref">'+text+'<small>'+H(code(e.paperKey))+'</small></div>';
}
const examNo=Campus.examCode;
const shortItem=i=>i.position+' · '+i.number;
let state={}, data=null, comparison=null, all=[], version=0, draft=null;
function notice(message){
    const e=$('gbError');
    if(!e){root.textContent=message;return;}
    e.textContent=message;e.hidden=!message;
    if(message) e.scrollIntoView({block:'nearest'});
}
function capture(){
    return {state:{...state},draft:state.mode==='import'?draft:null,grids:[...root.querySelectorAll('.gb-grid')].map(el=>[el.scrollTop,el.scrollLeft])};
}
async function open(args={},snapshot=null,forceRefresh=false){
    const seq=++version;
    state=snapshot?.state||{...args}; draft=snapshot?.draft||null;
    const now=state;
    root.innerHTML=blank('读取成绩…');root.parentElement.scrollTop=0;
    comparison=null;data=null;
    try{
        if(now.mode==='review'){
            const {sources,batchId}=now, file=args.file;
            delete args.file;delete now.file;
            const title=batchId?'错题卷组合':sources.length>1?'多卷错题组卷':'组错题卷';
            root.innerHTML=header(title,'',tag('return','返回')+tag('reviewGroups','我的试卷'))+
                '<section class="gb-panel"><div id="gbBody"></div></section>';
            return await window.ReviewDesk.mount($('gbBody'),{state,sources,batchId,file,
                tag,primary,table,line,field,input,select,points,pill,dialog,link,csv});
        }
        const [list,exam]=await Promise.all([refresh(forceRefresh),now.examId?api(url(now.examId)):null]);
        if(version!==seq)return;
        data=exam;
        if(now.mode==='import') return await openImport(now.paperKey,exam);
        if(exam){
            detail(); restoreGrids(snapshot);
            if(now.position!=null){details('item',String(now.position));delete now.position;}
            else if(now.studentId){details('marks',now.studentId);delete now.studentId;}
            return;
        }
        all=now.trash?(await api('?deleted=true')).exams:list.exams;
        if(seq===version){listPage();restoreGrids(snapshot);}
    }catch(e){if(seq===version)root.innerHTML=header('成绩分析','',tag('all','全部成绩'))+blank(e.message);}
}
function restoreGrids(snapshot){
    const entries=snapshot?.grids||[];
    root.querySelectorAll('.gb-grid').forEach((g,i)=>{if(entries[i]){g.scrollTop=entries[i][0];g.scrollLeft=entries[i][1];}});
}
const unique=values=>[...new Set(values.filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN',{numeric:true}));
const choices=(allLabel,values)=>[['',allLabel],...unique(values).map(v=>[v,v])];
const tick=(key,val,label,checked)=>'<input type="checkbox" aria-label="'+H(label)+'" data-pick="'+key+'" value="'+H(val)+'" '+(checked?'checked':'')+'>';
const exportButton=()=>tag('export',icon('arrow-up-from-bracket')+' 导出');
function filteredExams(level=state.level){
    const linked=state.linkedKeys && new Set(state.linkedKeys);
    const rows=all.filter(e=>(!linked || (e.paperState==='current' && linked.has(e.paperKey))) && (!state.paperKey||(e.paperKey===state.paperKey&&e.paperState==='current')) &&
        match(keyText(e)+' '+examNo(e),state.query||'') && e.date.startsWith(state.year||'') &&
        (!state.from || e.date>=state.from) && (!state.to || e.date<=state.to) &&
        (!state.kind||(e.paperKey.split(':')[0]||'other')===state.kind) &&
        (!level||e.hasItems===(level==='item')) &&
        ((!state.className&&!state.cohort)||e.groups?.some(([g,c])=>
            (!state.className||c===state.className)&&(!state.cohort||g===state.cohort))));
    const sort=state.listOrder;
    if(sort==='name')rows.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
    if(sort==='count')rows.sort((a,b)=>b.count-a.count);
    if(sort==='rate')rows.sort((a,b)=>b.mean/b.totalScore-a.mean/a.totalScore);
    if(sort==='old')rows.reverse();
    return rows;
}
function selected(rows,key='id'){
    return rows.filter(r=>state.picks?.includes(r[key]));
}
const gradePapers=rows=>[...new Set(rows.filter(e=>e.paperState==='current'&&e.paperKey).map(e=>e.paperKey))];
function selectionBar(rows,key){
    const count=selected(rows,key).length, target=key==='id'?'batch':'student';
    const box=root.querySelector('[data-pick="'+target+'All"]');
    if(box){box.disabled=!rows.length;box.indeterminate=count>0&&count<rows.length;box.checked=count>0&&count===rows.length;}
    const el=$('gbBatch');
    el.hidden=!count;
    if(!count)return;
    const keys=key==='id'?gradePapers(selected(rows)):[];
    el.innerHTML='<strong>已选 '+count+(key==='id'?' 份成绩':' 人')+'</strong>'+tag('cancelSelection','取消选择','','link')+
        (state.trash?tag('batch','恢复','restore'):
            tag('insights','学情分析')+(keys.length?tag('paperCompare','考点分析 · '+keys.length+' 卷'):'')+exportButton()+
            (key==='id'?tag('editMeta','批量编辑')+primary('reviewExams','组错题卷'):
                data.exam.hasItems?primary('reviewSelected','组错题卷'):'')+
            tag('batch',key==='id'?'移至回收站':'删除成绩',key==='id'?'remove':'removeStudents','danger'));
}
function listPage(){
    const current=paper(state.paperKey);
    const years=unique(all.map(e=>e.date.slice(0,4))).reverse();
    const groups=all.flatMap(e=>e.groups||[]);
    root.innerHTML=header(state.trash?'回收站':current?.title||'考试记录',
        (state.paperKey?link('all','全部成绩')+pill(code(state.paperKey)):'')+'<span id="gbCount"></span>',
        state.trash?tag('all','全部成绩'):(current?tag('paper','查看试卷',state.paperKey)+tag('analysis','考点分析',state.paperKey):tag('trash',icon('box-archive')+' 回收站'))+
            tag('insights','学情分析')+exportButton()+primary('import',icon('file-import')+' 导入成绩',state.paperKey||''))+
        '<section class="gb-panel"><div class="gb-filter gb-list-filters">'+
        input('gbSearch',state.query,'placeholder="搜索成绩、卷名或编号" type="search" aria-label="搜索成绩"')+
        select('gbYear',[['','全部年份'],...years.map(y=>[y,y+' 年'])],state.year,'aria-label="年份"')+
        select('gbCohort',choices('全部年级',groups.map(g=>g[0])),state.cohort,'aria-label="年级"')+
        select('gbClass',choices('全部竞赛班',groups.map(g=>g[1])),state.className,'aria-label="竞赛班"')+
        select('gbKind',[['','全部试卷'],['source','原卷'],['saved','我的试卷'],['other','待关联']],state.kind,'aria-label="试卷来源"')+

        select('gbListOrder',[['','日期降序'],['old','日期升序'],['name','按名称'],['count','人数降序'],['rate','得分率降序']],state.listOrder,'aria-label="考试排序"')+
        tag('period',icon('calendar-days')+' 日期区间','',state.from||state.to?'chosen':'','aria-controls="gbPeriod" aria-expanded="'+Boolean(state.from||state.to)+'"')+tag('reset','重置','','link')+
        '<div class="gb-period" id="gbPeriod" '+(state.from||state.to?'':'hidden')+'>'+
        input('gbFrom',state.from,'type="date" aria-label="开始日期"')+' 至 '+input('gbTo',state.to,'type="date" aria-label="结束日期"')+
        '</div></div><div class="gb-scope"><div id="gbMode" role="group" aria-label="成绩类型">'+
        [['','全部成绩'],['item','含小题分'],['total','仅总分']].map(([key,title])=>
            '<button type="button" data-gb-mode="'+key+'">'+title+' <span></span></button>').join('')+
        '</div><div id="gbLinkedPapers"></div></div><div id="gbList"></div><div id="gbBatch" hidden></div></section>';
    const draw=()=>{
        Object.assign(state,{query:$('gbSearch').value,year:$('gbYear').value,kind:$('gbKind').value,
            cohort:$('gbCohort').value,className:$('gbClass').value,from:$('gbFrom').value,to:$('gbTo').value,listOrder:$('gbListOrder').value});
        const available=filteredExams(''),items=available.filter(e=>e.hasItems);
        const byLevel={'':available,item:items,total:available.filter(e=>!e.hasItems)};
        for(const button of $('gbMode').children){
            const key=button.dataset.gbMode;
            button.setAttribute('aria-pressed',String(key===(state.level||'')));
            button.querySelector('span').textContent=byLevel[key].length;
        }
        const rows=byLevel[state.level||''];
        state.picks=selected(rows).map(e=>e.id);
        $('gbCount').textContent=rows.length+' 份成绩 · '+rows.reduce((v,e)=>v+e.count,0).toLocaleString()+' 人次';
        $('gbList').innerHTML=table([tick('batchAll','','全选筛选结果'),'日期','成绩名称','关联试卷','人数','均分 / 满分','得分率','操作'],rows.map(e=>
            line(tick('batch',e.id,e.name,state.picks.includes(e.id)),H(e.date), (state.trash?H(e.name):link('detail',H(e.name),e.id))+(e.hasItems?' '+pill('小题分'):''),
              paperRef(e),
              e.count,N(e.mean)+' / '+points(e.totalScore),bar(e.mean==null?null:e.mean*100/e.totalScore,e.name),
              state.trash?tag('restore','恢复',e.id):link('detail','分析',e.id)+link('editMeta','编辑信息',e.id)+(e.paperKey?'':link('bind','关联试卷',e.id)))
        ).join(''));
        selectionBar(rows,'id');
    };
    window.BioSources?.examFilter?.($('gbLinkedPapers'),all,(keys,settings)=>{
        state.linkedKeys=keys;
        state.linkedFilters=settings;
        draw();
    },state.linkedFilters);
    $('gbMode').onclick=e=>{
        const btn=e.target.closest('[data-gb-mode]');
        if(btn){state.level=btn.dataset.gbMode;draw();}
    };
    root.querySelector('.gb-filter').oninput=draw;draw();
}
function peersOf(e){
    return cache.exams.filter(p=>p.id!==e.id&&(e.paperKey?
        p.paperKey===e.paperKey&&p.paperRevision===e.paperRevision:
        !p.paperKey&&e.paperType&&p.paperType===e.paperType));
}
function detail(){
    const {exam:e,scores}=data;
    const live=e.paperState==='current'&&paper(e.paperKey);
    const peers=peersOf(e);
    const fields=[['rank','学生成绩'],...(e.hasItems?[['items','小题分析'],['topics','考点表现'],['review','错题卷与复测']]:[]),...(peers.length?[['compare',e.paperKey?'同卷对比':'同编号对比']]:[])];
    if(!fields.some(t=>t[0]===state.tab)) state.tab='rank';
    root.innerHTML=header(e.name,H(e.date)+' '+pill(examNo(e),'muted')+(!e.paperKey&&e.paperType?pill('旧卷号 '+e.paperType,'muted'):'')+(e.paperKey?pill(code(e.paperKey)):pill('待关联','warm')),
      tag('all','全部成绩')+tag('editMeta','编辑信息',e.id)+tag('insights','学情分析')+exportButton()+primary('supplement','补录成绩',e.id))+
      `<section class="gb-context"><div>${live?link('paper',H(paperName(e)),e.paperKey):H(e.paperTitle||'外部成绩')+(e.paperKey?' '+pill('历史卷面','warm'):'')}
        ${live?link('analysis','考点分析',e.paperKey):''}${live?link('related','同卷成绩',e.paperKey):''}</div>
        <div>${e.hasItems?'':tag('bind',e.paperKey?'修改关联':'关联试卷',e.id)}${e.canUndo?tag('undo','撤销上次变更',e.id):''}${tag('delete',icon('trash-can')+' 移至回收站',e.id,'danger')}</div></section>`+
      stats([['有效人数',e.count],['满分',points(e.totalScore)],['平均分',N(e.mean)],['中位数',N(e.median)],['最高分',N(e.max)],['最低分',N(e.min)]])+
      '<section class="gb-panel"><div class="gb-tabs">'+fields.map(([k,t])=>tag('tab',t,k,state.tab===k?'chosen':'','aria-pressed="'+(state.tab===k)+'"')).join('')+'</div><div id="gbBody"></div></section>';
    body();
}
function mapHeat(items){
    if(!items.length)return '';
    return '<div class="gb-heat">'+items.map(i=>{
        const title='第 '+i.position+' 题 · '+(i.topic||'')+' · '+rate(i.rate);
        const grade=i.rate==null?'blank':i.rate>=85?'high':i.rate>=65?'mid':i.rate>=45?'low':'weak';
        return tag('item',i.position,i.position,'heat-'+grade,'data-viz="'+H('第 '+i.position+' 题'+(i.topic?' · '+i.topic:''))+'" data-stat="得分率 '+rate(i.rate)+'" aria-label="'+H(title)+'"');
    }).join('')+'</div>';
}
function quantile(a,p){
    if(!a.length)return null;
    const pos=(a.length-1)*p, i=Math.floor(pos);
    return a[i]+(pos-i)*((a[i+1]??a[i])-a[i]);
}
function distribution(rows,total,binCount=10){
    const values=rows.map(s=>s.rawScore).sort((a,b)=>a-b);
    const count=values.length,mean=count?values.reduce((a,b)=>a+b,0)/count:null;
    const sd=count?Math.sqrt(values.reduce((a,b)=>a+(b-mean)**2,0)/count):null;
    const threshold=fn=>count?100*values.filter(v=>fn(v/total)).length/count:null;
    const bins=Array.from({length:binCount},(_,i)=>({lo:i*total/binCount,hi:(i+1)*total/binCount,n:0}));
    for(const v of values)bins[Math.min(Math.floor(v*binCount/total),binCount-1)].n++;
    return {values,count,mean,sd,cv:mean?sd/mean*100:null,min:values[0],max:values.at(-1),
        q1:quantile(values,.25),median:quantile(values,.5),q3:quantile(values,.75),
        excellent:threshold(x=>x>=.85),pass:threshold(x=>x>=.6),low:threshold(x=>x<.45),bins};
}
const scoreX=(v,total)=>24+520*v/total;
function scoreAxis(total,base){
    const ticks=total>10000?4:5;
    return `<path class="gb-axis" d="M24 ${base}H544"/>`+Array.from({length:ticks+1},(_,i)=>{
        const v=i*total/ticks,at=scoreX(v,total);
        return `<path class="gb-axis" d="M${at} ${base}v5"/><text class="gb-tick" x="${at}" y="${base+23}">${H(N(v))}</text>`;
    }).join('');
}
function histogram(st,total){
    const n=st.bins.length,w=520/n,maximum=Math.max(1,...st.bins.map(t=>t.n));
    const marks=[.5,1].map(t=>`<path class="gb-guide" d="M24 ${168-132*t}H544"/>`).join('');
    const columns=st.bins.map(({lo,hi,n:count},i)=>{
        const h=132*count/maximum,x=scoreX(lo,total),mid=x+w/2;
        const interval=H(N(lo)+' – '+N(hi)+' 分'),size=count+' 人'+(st.count?' · '+rate(count*100/st.count):'');
        const left=x+2,right=x+w-2,y=168-h,r=Math.min(6,h,w/4);
        const bar=`M${left} 168V${y+r}Q${left} ${y} ${left+r} ${y}H${right-r}Q${right} ${y} ${right} ${y+r}V168Z`;
        return `<g tabindex="${i?-1:0}" role="button" aria-label="${interval} · ${size}" data-bin="${i}" data-viz="${interval}" data-stat="${size}">
            <rect class="gb-column-hit" x="${x}" y="6" width="${w}" height="162" rx="7" fill="transparent"/>
            ${count?`<path class="gb-column" d="${bar}"/><text class="gb-frequency" x="${mid}" y="${y-9}">${count}</text>`:''}</g>`;
    }).join('');
    return `<svg class="gb-plot" id="gbHistogram" data-chart="成绩直方图" viewBox="0 0 568 202" role="group" aria-label="分数段直方图，左右方向键切换，回车筛选">
        ${marks}${scoreAxis(total,168)}${columns}<rect id="gbBrush" y="6" height="162" rx="6" width="0" pointer-events="none"/></svg>`;
}
function densityChart(st,total){
    if(!st.count)return blank('暂无成绩');
    const bandwidth=Math.max(total/120,1.06*(st.sd||total/15)*Math.pow(st.count,-.2));
    const smooth=Array.from({length:121},(_,i)=>{
        const x=i*total/120;
        return st.values.reduce((s,v)=>s+Math.exp(-.5*((x-v)/bandwidth)**2),0)/(st.count*bandwidth*Math.sqrt(2*Math.PI));
    });
    const top=Math.max(...smooth),xs=smooth.map((v,i)=>[scoreX(i,120),168-122*v/top]);
    const pts=xs.map(([x,y])=>x.toFixed(2)+','+y.toFixed(2)).join(' ');
    const avg=scoreX(st.mean,total);
    return `<svg class="gb-plot" data-chart="概率密度" viewBox="0 0 568 202" role="group" aria-label="概率密度">
        <g class="gb-probability">
            <polygon points="24,168 ${pts} 544,168" fill="var(--camp-accent)" fill-opacity=".13"/>
            <polyline points="${pts}" class="gb-density-line" stroke="var(--camp-accent)" fill="none" stroke-width="2.8"/>
        </g>${scoreAxis(total,168)}
        <path class="gb-average" d="M${avg} 29V168" stroke-dasharray="4 4"/>
        <text class="gb-average-label" x="${Math.max(70,Math.min(498,avg))}" y="20">均分 ${H(N(st.mean))}</text>
        <g class="gb-cursor" pointer-events="none" visibility="hidden"><path class="gb-axis" d="M0 30V168"/><circle r="5" fill="var(--camp-accent)"/></g>
        <rect class="gb-query" role="slider" tabindex="0" aria-label="查询分数对应的累计人数" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${st.mean}"
            data-viz="概率密度" data-stat="均分 ${H(N(st.mean))} · 标准差 ${H(N(st.sd))}" x="24" y="5" width="520" height="163" fill="transparent"/>
    </svg>`;
}
function connectDensity(st,total){
    const query=$('gbBands').querySelector('.gb-query');
    if(!query)return;
    const svg=query.ownerSVGElement,cursor=svg.querySelector('.gb-cursor'),samples=svg.querySelector('polyline').points;
    const readout=$('gbBands').querySelector('.gb-readout');
    function read(number){
        const v=Math.min(total,Math.max(0,number)),x=scoreX(v,total);
        const position=120*v/total,i=Math.min(119,Math.floor(position));
        const y=samples[i].y+(samples[i+1].y-samples[i].y)*(position-i);
        // Upper bound on ascending scores includes every student tied at v.
        let lo=0,hi=st.count;
        while(lo<hi){
            const m=(lo+hi)>>1;
            if(st.values[m]<=v)lo=m+1;else hi=m;
        }
        const value=N(v)+' 分及以下 · '+lo+' 人';
        cursor.setAttribute('transform','translate('+x+' 0)');
        cursor.querySelector('circle').setAttribute('cy',String(y));
        cursor.setAttribute('visibility','visible');
        query.setAttribute('aria-valuenow',String(v));
        query.setAttribute('aria-valuetext',value);
        readout.textContent=value;
    }
    query.onpointermove=ev=>{
        const dx=new DOMPoint(ev.clientX,ev.clientY).matrixTransform(svg.getScreenCTM().inverse()).x-24;
        read(Math.round(dx*total*10/520)/10);
    };
    query.onpointerleave=query.onblur=()=>{
        cursor.setAttribute('visibility','hidden');
        readout.textContent='';
    };
    query.onfocus=()=>read(+query.getAttribute('aria-valuenow'));
    query.onkeydown=ev=>{
        const v=+query.getAttribute('aria-valuenow'),step=total<=10?.1:1;
        const dest={ArrowLeft:v-step,ArrowRight:v+step,ArrowUp:v+step,ArrowDown:v-step,Home:0,End:total}[ev.key];
        if(!Number.isFinite(dest))return;
        ev.preventDefault();read(Math.round(dest*10)/10);
    };
}
function boxChart(st,rows,total){
    if(!st.count)return blank('暂无成绩');
    const x=v=>scoreX(v,total);
    // Stack nearby scores in symmetric lanes while retaining each exact x value.
    const sorted=rows.slice().sort((a,b)=>a.rawScore-b.rawScore),lanes=Array(9).fill(-Infinity);
    const dots=sorted.map((s,i)=>{
        const X=x(s.rawScore);
        let lane=lanes.findIndex(end=>X-end>=10);
        if(lane<0)lane=lanes.indexOf(Math.min(...lanes));
        lanes[lane]=X;
        const Y=55+Math.ceil(lane/2)*(lane%2?-10:10);
        return `<circle class="gb-student-dot" data-dot="${H(s.studentId)}" data-viz="${H(s.name)}" data-stat="${H(points(s.rawScore))} 分" tabindex="${i?-1:0}" role="button" aria-label="${H(s.name+' · '+points(s.rawScore)+' 分')}" cx="${X}" cy="${Y}" r="4.4" fill="var(--camp-accent)"/>`;
    }).join('');
    const box=`<path class="gb-whisker" d="M${x(st.min)} 133H${x(st.max)}M${x(st.min)} 122v22 M${x(st.max)} 122v22"/>
        <rect data-viz="中位数 ${H(N(st.median))}" data-stat="Q1 ${H(N(st.q1))} · Q3 ${H(N(st.q3))}" tabindex="0" x="${x(st.q1)}" width="${Math.max(1,x(st.q3)-x(st.q1))}" y="115" height="36" rx="6" fill="var(--camp-soft)" stroke="var(--camp-accent)" stroke-width="2"/>
        <path d="M${x(st.median)} 114v38" stroke="var(--camp-accent)" stroke-width="3" pointer-events="none"/>`;
    return `<svg class="gb-plot" data-chart="散点箱线图" viewBox="0 0 568 202" role="group" aria-label="成绩箱线图">
        ${scoreAxis(total,168)}${dots}${box}</svg>`;
}
function inBand(s){
    const r=state.range;
    if(!r)return true;
    return s.rawScore>=r.lo && (r.upperOpen?s.rawScore<r.hi:s.rawScore<=r.hi);
}
function currentScores(range=true){
    const rows=data.scores.filter(s=>(!state.group||s.competitionClass===state.group)&&(!state.grade||s.grade===state.grade)&&
      match([s.name,s.studentNo,s.studentId].join(' '),state.name||'')&&(!range||inBand(s)));
    if(state.order==='name')rows.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
    if(state.order==='rawScore')rows.sort((a,b)=>a.rawScore-b.rawScore);
    if(state.order==='class')rows.sort((a,b)=>a.competitionClass.localeCompare(b.competitionClass,'zh-CN',{numeric:true}));
    return rows;
}
function rankTable(){
    const rows=currentScores(),total=data.exam.totalScore;
    state.picks=selected(rows,'studentId').map(s=>s.studentId);
    $('gbRanks').innerHTML=table([tick('studentAll','','全选当前学生'),'总排名','姓名','年级','竞赛班','总分','得分率','百分等级','T 值','操作'],rows.map(s=>line(
        tick('student',s.studentId,s.name,state.picks.includes(s.studentId)),Campus.rankBadge(s),link('student',H(s.name),s.studentId),
        H(s.grade||'—'),H(s.competitionClass||'—'),'<strong>'+points(s.rawScore)+'</strong>',bar(s.rawScore*100/total,s.name),N(s.percentile),N(s.t),
        (s.marks.length?link('marks','小题分',s.studentId)+link('reviewSelected','组错题卷',s.studentId):'')+link('editOne','编辑',s.studentId)+tag('removeOne','删除',s.studentId,'link danger'))).join(''));
    selectionBar(rows,'studentId');
    $('gbChosen').innerHTML=(state.range?tag('clearRange',N(state.range.lo)+' – '+N(state.range.hi)+' 分 '+icon('xmark'),'','chosen'):'')+
        '<b>'+rows.length+' 人</b>'+(window.VisualTheme?'<span class="gb-rank-key">全场百分等级　低<i aria-hidden="true"><b></b><b></b><b></b><b></b><b></b></i>高</span>':'');
}
function drawDistribution(){
    const total=data.exam.totalScore,rows=currentScores(false),st=distribution(rows,total,state.binCount);
    const chart=(t,html,option='')=>'<article><div class="gb-block"><h3>'+t+'</h3>'+option+'</div>'+html+'</article>';
    const pair=(a,b)=>'<div><dt>'+a+'</dt><dd>'+b+'</dd></div>';
    $('gbBands').innerHTML='<div class="gb-plots">'+chart('成绩直方图',histogram(st,total),select('gbBins',[[6,'6 段'],[10,'10 段'],[15,'15 段'],[20,'20 段']],state.binCount||10))+
        chart('概率密度',densityChart(st,total),'<span class="gb-readout"></span>')+
        chart('散点箱线图',boxChart(st,rows,total),st.count?'<span class="gb-quartiles">Q1 '+N(st.q1)+'　·　中位数 '+N(st.median)+'　·　Q3 '+N(st.q3)+'</span>':'')+
        chart('分布指标','<dl class="gb-measures">'+pair('样本数',st.count)+pair('平均分',N(st.mean))+pair('中位数',N(st.median))+pair('标准差',N(st.sd))+
          pair('变异系数',rate(st.cv))+pair('优秀 ≥85%',rate(st.excellent))+pair('及格 ≥60%',rate(st.pass))+pair('低分 ＜45%',rate(st.low))+'</dl>')+'</div>';
    connectDensity(st,total);
    const svg=$('gbHistogram'),brush=$('gbBrush');
    const pos=ev=>{
        const point=new DOMPoint(ev.clientX,ev.clientY).matrixTransform(svg.getScreenCTM().inverse());
        return Math.max(0,Math.min(1,(point.x-24)/520));
    };
    let start=null;
    function show(range){
        for(const point of svg.querySelectorAll('[data-bin]')){
            const bin=st.bins[+point.dataset.bin];
            const selected=!!range&&bin.hi>range.lo&&bin.lo<range.hi;
            point.setAttribute('aria-pressed',String(selected));
        }
        brush.setAttribute('x',24+520*(range?.lo||0)/total);
        brush.setAttribute('width',range?520*(range.hi-range.lo)/total:0);
    }
    function apply(lo,hi,upperOpen=false){
        const prior=state.range;
        state.range=prior?.lo===lo&&prior?.hi===hi?null:{lo,hi,upperOpen};
        show(state.range);
        rankTable();
    }
    function pick(i){
        const bin=st.bins[i];apply(bin.lo,bin.hi,i+1<st.bins.length);
    }
    svg.onpointerdown=ev=>{
        if(ev.button!==0)return;
        svg.setPointerCapture(ev.pointerId);start=pos(ev);
    };
    const bounds=ev=>{
        const end=pos(ev);
        return {lo:Math.floor(Math.min(start,end)*total*10)/10,hi:Math.min(total,Math.ceil(Math.max(start,end)*total*10)/10)};
    };
    svg.onpointermove=ev=>{
        if(start===null)return;
        const r=bounds(ev);show(r);
        $('gbChosen').textContent=N(r.lo)+' – '+N(r.hi)+' 分 · '+rows.filter(s=>s.rawScore>=r.lo&&s.rawScore<=r.hi).length+' 人';
    };
    svg.onpointerup=ev=>{
        if(start===null)return;
        const r=bounds(ev);
        if(Math.abs(pos(ev)-start)<.01)pick(Math.min(st.bins.length-1,Math.floor(pos(ev)*st.bins.length)));
        else apply(r.lo,r.hi);
        start=null;
    };
    svg.onpointercancel=()=>{start=null;show(state.range);rankTable();};
    svg.addEventListener('focusin',ev=>{
        if(!ev.target.hasAttribute('data-bin'))return;
        svg.querySelector('[tabindex="0"]')?.setAttribute('tabindex','-1');
        ev.target.setAttribute('tabindex','0');
    });
    svg.onkeydown=ev=>{
        const bin=ev.target.dataset.bin;
        if(bin===undefined)return;
        if([' ','Enter'].includes(ev.key)){ev.preventDefault();pick(+bin);}
        if(ev.key==='ArrowLeft'||ev.key==='ArrowRight'){
            ev.preventDefault();
            svg.querySelector('[data-bin="'+(+bin+(ev.key==='ArrowLeft'?-1:1))+'"]')?.focus({preventScroll:true});
        }
        if(ev.key==='Escape'&&state.range){ev.preventDefault();state.range=null;show(null);rankTable();}
    };
    show(state.range);
    $('gbBins').onchange=()=>{state.binCount=+$('gbBins').value;state.range=null;drawDistribution();$('gbBins').focus({preventScroll:true});};
    rankTable();
}
function body(){
    const {exam:e,scores}=data;
    const host=$('gbBody');
    if(state.tab==='review'){
        return window.ReviewDesk.mount(host,{data,state,students:state.reviewIds||pickedOrView().map(s=>s.studentId),
            tag,primary,table,line,field,input,select,points,pill,dialog,link,csv});
    }
    if(state.tab==='rank'){
        host.innerHTML='<div class="gb-filter">'+input('gbName',state.name,'placeholder="姓名、学号" type="search" aria-label="搜索学生"')+
            select('gbGrade',choices('全部年级',scores.map(s=>s.grade)),state.grade)+
            select('gbGroup',choices('全部竞赛班',scores.map(s=>s.competitionClass)),state.group)+
            select('gbOrder',[['rank','按名次'],['rawScore','得分升序'],['name','按姓名'],['class','按班级']],state.order)+
            tag('clearRank','重置','','link')+tag('plots',state.collapsed?'展开图表':'收起图表')+
            '</div><div id="gbBands" '+(state.collapsed?'hidden':'')+'></div>'+
            '<div class="gb-rank-actions"><div id="gbChosen"></div>'+tag('quick',icon('paste')+' 粘贴补录')+
            tag('editGrid',icon('pen-to-square')+' 编辑成绩表')+'</div><div id="gbRanks"></div><div id="gbBatch" hidden></div>';
        host.querySelector('.gb-filter').oninput=ev=>{
            Object.assign(state,{name:$('gbName').value,group:$('gbGroup').value,grade:$('gbGrade').value,order:$('gbOrder').value});
            if(ev.target.id!=='gbOrder')state.range=null;
            drawDistribution();
        };
        drawDistribution();
    }else if(state.tab==='compare'){
        const peers=peersOf(e);
        host.innerHTML='<div class="gb-filter">'+select('gbPeer',peers.map(r=>[r.id,r.date+' · '+r.name]),state.peer)+tag('peerTrends','学情分析')+tag('peerExport','导出成绩')+'</div><div id="gbDiff"></div>';
        $('gbPeer').onchange=compare;compare();
    }else{
        const topicMode=state.tab==='topics';
        host.innerHTML='<div class="gb-filter">'+input('gbFind',state.find,'placeholder="题号、学科或知识点" type="search"')+
         (topicMode?select('gbDepth',[['subject','学科'],['module','专题'],['topic','主考点']],state.depth):'')+
         select('gbSort',[['position','按卷面顺序'],['rate','得分率升序'],['loss','总失分降序']],state.sort)+'</div><div id="gbRows"></div>';
        host.querySelector('.gb-filter').oninput=itemRows;itemRows();
    }
}
function itemRows(){
    state.find=$('gbFind').value; state.sort=$('gbSort').value;state.depth=$('gbDepth')?.value||state.depth;
    const rows=data.items.filter(i=>match([i.position,i.number,i.topic,i.module,i.subject,i.section].join(' '),state.find));
    const bySubject=state.tab==='topics', agg=new Map();
    if(bySubject)for(const i of rows){
        const k=[i.subject,i.module,i.topic].slice(0,{subject:1,module:2,topic:3}[state.depth]).filter(Boolean).join(' / ')||'待分类';
        if(!agg.has(k))agg.set(k,{name:k,qs:[],count:0,possible:0,earned:0});
        const g=agg.get(k);g.qs.push(i);
        if(i.possible>0){g.possible+=i.possible;g.earned+=i.earned;g.count+=i.count;g.rate=100*g.earned/g.possible;}
    }
    const view=bySubject?[...agg.values()]:rows;
    if(state.sort==='rate')view.sort((a,b)=>(a.rate??Infinity)-(b.rate??Infinity));
    if(state.sort==='loss')view.sort((a,b)=>(b.possible-b.earned)-(a.possible-a.earned));
    const loss=i=>i.possible>0?N(i.possible-i.earned):'—';
    $('gbRows').innerHTML=bySubject?table(['分类','题数','有效人题','得分率','总失分','明细'],view.map(g=>line(H(g.name),g.qs.length,g.count,bar(g.rate,g.name),loss(g),link('subset','试题列表',g.qs.map(i=>i.position).join(',')))).join('')):
      '<div class="gb-map-title"><strong>各题得分率</strong><span><i class="heat-weak"></i> ＜45%</span><span><i class="heat-low"></i> 45–65%</span><span><i class="heat-mid"></i> 65–85%</span><span><i class="heat-high"></i> ≥85%</span></div>'+mapHeat(view)+table(['题序 · 原题号','主考点','人数','均分 / 满分','得分率','总失分','操作'],view.map(i=>line(H(shortItem(i)),H(i.topic||'—'),i.count,N(i.mean)+' / '+points(i.score),bar(i.rate,'第 '+i.position+' 题'),loss(i),link('item','学生明细',i.position)+(i.questionId?link('question','查看试题',i.questionId):''))).join(''));
}

function sameQuestions(current,candidate){
    return !!current.exam.paperKey&&current.exam.paperKey===candidate.exam.paperKey&&
        current.items.length===candidate.items.length&&current.items.every((item,n)=>{
            const other=candidate.items[n];
            return item.questionId===other.questionId&&item.number===other.number&&item.score===other.score;
        });
}
async function compare(){
    const peer=state.peer=$('gbPeer').value,view=$('gbDiff');
    comparison=null;
    view.textContent='正在读取成绩…';
    try{
        const c=await api(url(peer));
        if($('gbDiff')!==view||$('gbPeer')?.value!==peer)return;
        comparison=c;
        const pair=[data.exam,c.exam];
        const equivalent=sameQuestions(data,c);
        view.innerHTML=table(['成绩记录','成绩编号','日期','人数','满分','均分','中位数','得分率'],pair.map(e=>line(link('detail',H(e.name),e.id),H(examNo(e)),H(e.date),e.count,points(e.totalScore),N(e.mean),N(e.median),bar(e.mean==null?null:e.mean*100/e.totalScore,e.name))).join(''));
        if(equivalent&&pair.every(e=>e.hasItems)){
            view.innerHTML+=table(['题序 · 原题号','主考点','当前得分率','对照得分率','变化（百分点）'],data.items.map((i,n)=>line(link('item',H(shortItem(i)),i.position),H(i.topic),bar(i.rate,'当前 · 第 '+i.position+' 题'),bar(c.items[n].rate,'对照 · 第 '+i.position+' 题'),i.rate==null||c.items[n].rate==null?'—':N(i.rate-c.items[n].rate))).join(''));
        }else if(!equivalent&&data.exam.paperKey)view.innerHTML+=blank('卷面或分值版本有差异 · 按整卷统计');
    }catch(err){if($('gbDiff')===view&&$('gbPeer')?.value===peer)view.textContent=err.message;}
}
function closeDialog(){const d=$('gbDialog');if(d){d.close();d.remove();}}
function dialog(title,content,buttons=''){
    closeDialog();
    const d=document.createElement('dialog');
    d.id='gbDialog';
    d.innerHTML='<div class="gb-dialog-head"><h2>'+H(title)+'</h2>'+tag('close',icon('xmark'),'','','aria-label="关闭"')+'</div><div class="gb-dialog-body">'+content+'</div><div class="gb-dialog-actions"><span role="alert" id="gbProblem"></span>'+buttons+'</div>';
    d.oncancel=()=>d.remove();
    root.append(d);d.showModal();return d;
}
function choosePaper(value,onChange){
    const sel=$('gbPaper'),search=$('gbLookup');
    const aliases=new Map();
    for(const e of cache.exams){
        if(e.paperState!=='current')continue;
        const names=aliases.get(e.paperKey)||[];
        names.push(e.paperType,e.paperTitle,e.name);
        aliases.set(e.paperKey,names);
    }
    let picker;
    const draw=()=>{
        const prev=sel.value||value;
        const choices=picker?.filter()||cache.papers.filter(p=>match([p.paperKey,code(p.paperKey),p.title,p.year,p.source,...(aliases.get(p.paperKey)||[])].join(' '),search.value));
        const title=p=>code(p.paperKey)+'  '+(window.BioSources?.corrected?.(p.title)||p.title)+' · '+(picker?.summary(p)||p.count+' 题');
        const current=prev && !choices.some(p=>p.paperKey===prev) && cache.papers.find(p=>p.paperKey===prev);
        const entries=[['','外部成绩 · 待关联']];
        if(current)entries.push([prev,'当前选择 · '+title(current)]);
        sel.innerHTML=options([...entries,...choices.map(p=>[p.paperKey,title(p)])],prev);
        const found=choices.find(p=>code(p.paperKey).toLowerCase()===search.value.trim().toLowerCase()||p.paperKey===search.value.trim());
        if(found)sel.value=found.paperKey;
        if(sel.value!==value){value=sel.value;onChange(value);}
    };
    picker=window.BioSources?.paperFilter?.($('gbPaperFilters'),{papers:cache.papers,search,onChange:draw,
        aliases:p=>(aliases.get(p.paperKey)||[]).join(' ')});
    sel.onchange=()=>{value=sel.value;onChange(value);};
    search.oninput=draw;draw();
}
const chooseFields=()=>field('搜索试卷',input('gbLookup','','type="search" placeholder="新旧卷号、年份或名称"'))+
    '<div class="wide" id="gbPaperFilters"></div>'+field('关联试卷','<select id="gbPaper"></select>','wide');
let binding;
async function bind(id){
    binding=cache.exams.find(e=>e.id===id);
    const e=binding;
    dialog('关联试卷','<h3>'+H(e.name)+'</h3><p class="gb-meta">'+H(e.date)+' · '+points(e.totalScore)+' 分 · '+H(e.paperType||examNo(e))+'</p><div class="gb-fields">'+chooseFields()+'</div><div id="gbHint"></div>',tag('close','取消')+primary('saveLink','确认关联',id));
    const same=cache.exams.filter(r=>r.paperType&&r.paperType===e.paperType&&r.paperState==='current');
    const matches=cache.papers.filter(p=>same.some(r=>p.paperKey===r.paperKey)||[p.title,p.paperKey,code(p.paperKey)].some(t=>t&&[e.name,e.paperType].includes(t)));
    choosePaper(e.paperKey,()=>hint());
    if(!e.paperKey&&matches.length){
        const suggestions=document.createElement('div');suggestions.className='gb-filter';
        suggestions.innerHTML=pill('同名或同编号');
        for(const p of matches){
            const item=document.createElement('button');
            item.type='button'; item.className='gb-btn link';
            item.textContent=code(p.paperKey)+' · '+p.title;
            item.onclick=()=>{$('gbLookup').value=code(p.paperKey);$('gbLookup').dispatchEvent(new Event('input'));hint();};
            suggestions.append(item);
        }
        $('gbHint').before(suggestions);
    }
    hint();
    function hint(){
        const p=paper($('gbPaper').value);
        $('gbHint').innerHTML=p?pill(p.paperKey.startsWith('source:') && window.BioSources?.label ? BioSources.label(p):p.source)+' '+pill(p.count+' 题')+' '+pill('卷面满分 '+points(p.totalScore),p.totalScore!==e.totalScore?'warm':''):'';
        const btn=root.querySelector('[data-act=saveLink]');
        btn.disabled=$('gbPaper').value===e.paperKey;
        btn.textContent=p?'确认关联':'解除关联';
    }
}
function details(action,value){
    const {exam:e,scores,items}=data;
    if(action==='marks'){
        const s=scores.find(r=>r.studentId===value);
        if(!s)return;
        const meta='<p class="gb-meta">'+H(e.date)+' · '+H(e.name)+' · '+H(examNo(e))+'</p>';
        const summary=table(['得分 / 满分','名次','班组','T 值','百分等级'],line(points(s.rawScore)+' / '+points(e.totalScore),Campus.rankBadge(s,e.count),H(s.competitionClass||'—'),N(s.t),N(s.percentile)));
        const marks=s.marks.length?table(['题序 · 原题号','主考点',...(s.scan?['作答','答案','错项']:[]),'得分','满分','试题'],items.map((i,n)=>line(H(shortItem(i)),H(i.topic),
          ...(s.scan?[H(s.scan.responses[n]??'—'),H(s.scan.keys[n]??'—'),s.scan.errorsPerItem[n]??'—']:[]),
          points(s.marks[n]),points(i.score),i.questionId?link('question','查看试题',i.questionId):'—')).join('')):'';
        dialog(s.name+' · '+points(s.rawScore)+' 分',meta+summary+marks,tag('close','关闭')+tag('student','学生档案',value));
    }else if(action==='item'){
        const n=items.findIndex(i=>String(i.position)===value),i=items[n];
        if(!i)return notice('请核对试卷题序');
        dialog('第 '+i.position+' 题 · '+i.topic,'<p>'+H(i.section||'')+'　原题号 '+H(i.number)+'</p>'+table(['学生','班组','小题分','满分'],scores.map(s=>line(link('student',H(s.name),s.studentId),H(s.competitionClass||'—'),points(s.marks[n]),points(i.score))).join('')),
        (i.questionId?tag('question','查看试题',i.questionId):'')+(e.paperKey.startsWith('source:')&&i.questionId&&paper(e.paperKey)?primary('sourceItem','定位原卷',i.questionId):''));
    }else{
        const set=new Set(value.split(','));
        dialog('考点对应试题',table(['题序 · 原题号','主考点','得分率','明细'],items.filter(i=>set.has(String(i.position))).map(i=>line(H(shortItem(i)),H(i.topic),bar(i.rate,'第 '+i.position+' 题'),link('item','学生明细',i.position)+(i.questionId?link('question','查看试题',i.questionId):''))).join('')));
    }
}
function csv(name,rows){
    const clean=v=>{
        let t=String(v??'');
        if(typeof v==='string'&&/^[\s]*[=+@-]/.test(t))t="'"+t;
        return '"'+t.replaceAll('"','""')+'"';
    };
    const blob=new Blob(['\uFEFF'+rows.map(r=>r.map(clean).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
    const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),3000);
}
const identityFields=['成绩编号','试卷编号','旧卷号','名称','日期','满分'];
const identity=e=>[examNo(e),code(e.paperKey),e.paperType,e.name,e.date,e.totalScore];
const studentFields=['学生编号','姓名','学号','年级','竞赛班'];
const person=s=>[s.studentId,s.name,s.studentNo,s.grade,s.competitionClass];
const scoreFields=['总分','排名','百分等级','T值'];
const scoreInfo=s=>[s.rawScore,s.rank,s.percentile,s.t];
const asTable=(name,heads,rows)=>({name,rows:[heads,...rows]});
function scoped(scope,filtered,whole,key='id'){
    const chosen=selected(filtered,key);
    if(scope==='all')return whole;
    if(scope==='selected'||(scope==='current'&&chosen.length))return chosen;
    return filtered;
}
function batchHeader(exams){
    return asTable('成绩汇总',[...identityFields,'人数','平均分','中位数','最高分','最低分','得分率%'],
        exams.map(e=>[...identity(e),e.count,e.mean,e.median,e.max,e.min,e.mean==null?null:e.mean*100/e.totalScore]));
}
async function exportBatch(ids){
    if(!ids?.length)return [];
    const {details}=await api('/export',{ids});
    const matrix=new Map(),rows=[];
    let questions=0;
    details.forEach(({exam,scores},i)=>{
        for(const s of scores){
            if(!matrix.has(s.studentId))matrix.set(s.studentId,{student:s,marks:Array(details.length).fill(null)});
            matrix.get(s.studentId).marks[i]=s;
            questions=Math.max(questions,s.marks.length);
            rows.push([...identity(exam),...person(s),...scoreInfo(s),...s.marks]);
        }
    });
    const raw=asTable('成绩明细',[...identityFields,...studentFields,...scoreFields,...Array.from({length:questions},(_,i)=>'第'+(i+1)+'题')],
        rows.map(r=>[...r,...Array(identityFields.length+studentFields.length+scoreFields.length+questions-r.length).fill(null)]));
    const members=[...matrix.values()].sort((a,b)=>a.student.name.localeCompare(b.student.name,'zh-CN'));
    const fields=details.map(({exam:e})=>[examNo(e),code(e.paperKey)||e.paperType,e.date,e.name].filter(Boolean).join(' · '));
    const tables=Object.entries({rawScore:'原始分',rank:'排名',t:'T值',percentile:'百分等级'}).map(([field,name])=>
        asTable(name+'矩阵',[...studentFields.slice(0,3),...fields],
            members.map(({student,marks})=>[...person(student).slice(0,3),...marks.map(s=>s?.[field]??null)])));
    return [raw,...tables];
}
function exportContext(scope='current'){
    if(!data){
        const filtered=filteredExams(),exams=scoped(scope,filtered,all);
        return {title:paper(state.paperKey)?.title||'成绩分析',examId:'',examIds:exams.map(e=>e.id),tab:'list',
            tables:[batchHeader(exams)],charts:[],filteredCount:filtered.length,selectedCount:selected(filtered).length};
    }
    const e=data.exam, filtered=currentScores();
    const scores=scoped(scope,filtered,data.scores,'studentId');
    const items=data.items.map((item,n)=>{
        const marks=scores.map(s=>s.marks[n]).filter(v=>v!=null);
        const earned=+marks.reduce((a,b)=>a+b,0).toFixed(4);
        const possible=item.score==null?null:+(marks.length*item.score).toFixed(4);
        return {...item,earned,possible,count:marks.length,mean:marks.length?earned/marks.length:null,rate:possible?100*earned/possible:null};
    });
    const common=identity(e),tables=[];
    function add(name,head,rows){
        tables.push(asTable(name,[...identityFields,...head],rows.map(r=>[...common,...r])));
    }
    add('成绩明细',[...studentFields,...scoreFields,...(e.hasItems?items.map(i=>'第'+i.position+'题'):[])],
        scores.map(s=>[...person(s),...scoreInfo(s),...(e.hasItems&&s.marks.length===0?items.map(()=>null):s.marks)]));
    const st=distribution(scores,e.totalScore,state.binCount);
    add('分数分布',['分数下界','分数上界','上界计入','人数','占比%'],
        st.bins.map(({lo,hi,n},i)=>[lo,hi,i===st.bins.length-1?'是':'否',n,st.count?100*n/st.count:null]));
    add('统计指标',['人数','平均分','中位数','标准差','Q1','Q3','最高分','最低分','变异系数%','优秀率%','及格率%','低分率%'],
        [[st.count,st.mean,st.median,st.sd,st.q1,st.q3,st.max,st.min,st.cv,st.excellent,st.pass,st.low]]);
    if(e.hasItems){
        const subset=scope!=='all'&&['topics','items'].includes(state.tab)&&state.find?
            items.filter(i=>match([i.position,i.number,i.topic,i.module,i.subject,i.section].join(' '),state.find)):items;
        add('小题分统计',['卷面位置','原题号','原分节','学科','专题','主考点','人数','均分','小题满分','得分率%','总失分'],
          subset.map(i=>[i.position,i.number,i.section,i.subject,i.module,i.topic,i.count,i.mean,i.score,i.rate,i.possible==null?null:i.possible-i.earned]));
        const groups=new Map();
        for(const i of subset){
            const k=JSON.stringify([i.subject,i.module,i.topic]);
            if(!groups.has(k))groups.set(k,{count:0,people:0,earned:0,possible:0});
            const g=groups.get(k);g.count++;
            if(i.possible>0){g.people+=i.count;g.earned+=i.earned;g.possible+=i.possible;}
        }
        add('考点表现',['学科','专题','主考点','题数','有效人题','总得分','有效满分','得分率%'],
            [...groups].map(([k,g])=>[...JSON.parse(k),g.count,g.people,+g.earned.toFixed(4),+g.possible.toFixed(4),g.possible?100*g.earned/g.possible:null]));
    }
    const peers=peersOf(e).filter(p=>state.tab!=='compare'||p.id===state.peer);
    if(peers.length){
        add(e.paperKey?'同卷对比':'同编号对比',['对照编号','对照卷名','对照日期','当前人数','对照人数','当前得分率%','对照得分率%','变化（百分点）'],
            peers.map(p=>{
                const a=st.count?st.mean*100/e.totalScore:null,b=p.mean==null?null:p.mean*100/p.totalScore;
                return [examNo(p),p.name,p.date,st.count,p.count,a,b,a==null||b==null?null:a-b];
            }));
        if(comparison&&comparison.exam.id===state.peer&&comparison.exam.hasItems&&e.hasItems&&
           sameQuestions(data,comparison))
            add('同卷小题对比',['对照编号','题序','主考点','当前得分率%','对照得分率%','变化（百分点）'],items.map((i,n)=>{
                const r=comparison.items[n].rate;
                return [examNo(comparison.exam),i.position,i.topic,i.rate,r,i.rate==null||r==null?null:i.rate-r];
            }));
    }
    const box=document.createElement('div');
    box.innerHTML=histogram(st,e.totalScore)+densityChart(st,e.totalScore)+boxChart(st,scores,e.totalScore);
    const charts=[...box.querySelectorAll('svg')].map(node=>{
        node.removeAttribute('id');
        node.querySelector('#gbBrush')?.remove();
        node.querySelector('.gb-query')?.remove();
        node.querySelector('.gb-cursor')?.remove();
        node.querySelectorAll('[data-dot]').forEach(dot=>dot.removeAttribute('data-dot'));
        node.querySelectorAll('[data-bin]').forEach(group=>{
            group.removeAttribute('role');group.removeAttribute('tabindex');group.removeAttribute('data-bin');
        });
        const quantiles=node.dataset.chart==='散点箱线图'?' · Q1 '+N(st.q1)+' · 中位数 '+N(st.median)+' · Q3 '+N(st.q3):'';
        return {node,name:node.dataset.chart,subtitle:e.name+' · '+scores.length+' 人'+quantiles};
    });
    return {title:e.name,examId:e.id,examIds:[e.id],tab:state.tab,tables,charts,studentIds:scores.map(s=>s.studentId),
        filteredCount:filtered.length,selectedCount:selected(filtered,'studentId').length};
}
function dateToday(){
    const d=new Date();return new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,10);
}
async function openImport(key,detail){
    const e=detail?.exam;
    if(!draft)draft={paperKey:key||'',name:e?.name||paper(key)?.title||'',date:e?.date||dateToday(),total:e?.totalScore||paper(key)?.totalScore||'',alias:e?.paperType||'',rows:[],sheets:[],header:0,mapped:[],max:[],items:detail?.items||[]};
    importPage();
    if(!e && draft.paperKey && !draft.items.length)await loadItems(draft.paperKey);
}
async function loadItems(key){
    const d=draft;
    d.items=[];d.max=[];d.start='';
    updateHint();
    if(key&&d.rows.length)mapPage(true);
    if(key){
        const p=await api('/paper?paperKey='+encodeURIComponent(key));
        if(d!==draft||!$('gbMap')||key!==d.paperKey)return;
        d.items=p.items;
    }
    if(d.rows.length)mapPage(true);
    updateHint();
}
function updateHint(){
    const items=draft.items;
    $('gbInfo').innerHTML=items.length?pill(items.length+' 题')+' '+pill(items.every(i=>i.score!=null)?'卷面 '+N(items.reduce((v,i)=>v+i.score,0))+' 分':'分值待补')+' '+pill(code(draft.paperKey)):'';
}
function importPage(){
    const d=draft,e=data?.exam;
    root.innerHTML=header(e?'补录成绩':'导入成绩',e?pill(examNo(e)):'',tag('return','返回')+tag('template',icon('download')+' 下载模板'))+
    `<div class="gb-panel gb-import"><div class="gb-block"><h2>成绩归属</h2><span id="gbInfo"></span></div>
    <div class="gb-fields">${e?field('关联试卷',input('gbFixed',e.paperTitle||'外部成绩','readonly'),'wide'):chooseFields()}
    ${field('成绩名称',input('gbTitle',d.name,'maxlength="160"'),'wide')}
    ${field('日期',input('gbDate',d.date,'type="date"'))}
    ${field('满分',input('gbTotal',d.total,'type="number" min="0" step="any"'))}
    ${field('旧卷号',input('gbAlias',d.alias))}</div></div>
    <section class="gb-panel gb-import"><div class="gb-block"><h2>机读成绩</h2><div class="gb-actions">
    <input id="gbFile" type="file" hidden accept=".csv,.tsv,.txt,.xlsx,.xls,.xlsm">
    ${tag('file',icon('file-excel')+' 选择文件')}${tag('paste',icon('paste')+' 粘贴表格')}</div></div>
    <div id="gbPasteBox" ${d.rows.length?'hidden':''}><textarea id="gbPaste" rows="4" placeholder="考号　姓名　班级　总成绩　t1　t2　t3 …"></textarea>${tag('decode','读取表格')}</div>
    <div id="gbScanMode" class="gb-scan" hidden>
        <label class="gb-field">读取方式<select id="gbReadMode"><option value="marks">导入分数</option><option value="scan">涂卡判分</option></select></label>
        <label class="gb-field" id="gbStartBox">起始题序<input id="gbStart" type="number" step="1" min="1" placeholder="自动匹配"></label>
    </div>
    <div id="gbMap"></div></section>
    <div id="gbReview"></div><div class="gb-bottom"><span role="status" id="gbStatus"></span>${primary('check','预检')}${primary('commit','确认导入','','')}</div>`;
    $('gbPaste').value=d.text||'';
    $('gbPaste').oninput=()=>{d.text=$('gbPaste').value;resetSheet(d);};
    for(const [id,key] of Object.entries({gbTitle:'name',gbDate:'date',gbTotal:'total',gbAlias:'alias'}))$(id).oninput=()=>{d[key]=$(id).value;if(key==='total'){d.manualTotal=true;delete d.beforeScan;}invalidate();};
    if(!e)choosePaper(d.paperKey,async key=>{
        if(key===d.paperKey)return;
        const prev=paper(d.paperKey);d.paperKey=key;invalidate();
        const p=paper(key);
        if(!d.name||d.name===prev?.title)$('gbTitle').value=d.name=p?.title||'';
        d.manualTotal=false;delete d.beforeScan;
        $('gbTotal').value=d.total=p?.totalScore||'';
        try{await loadItems(key);}catch(err){notice(err.message);}
    });
    $('gbReadMode').onchange=()=>{d.readMode=$('gbReadMode').value;mapPage(true);};
    $('gbStart').oninput=()=>{d.start=$('gbStart').value;mapPage(true);};
    $('gbFile').onchange=()=>{
        const file=$('gbFile').files[0];
        if(!file)return;
        $('gbPaste').value=d.text='';
        $('gbPasteBox').hidden=true;
        decode(file,0);
    };
    updateHint();
    if(d.rows.length)mapPage(!d.mapped.length);
    invalidate();
}
function invalidate(){
    if(draft && 'beforeScan' in draft && $('gbTotal')){
        $('gbTotal').value=draft.total=draft.beforeScan;
        delete draft.beforeScan;
    }
    version++;
    if(!$('gbReview'))return;
    draft.submission=null;
    $('gbReview').replaceChildren();$('gbStatus').textContent=draft.rows.length?Math.max(draft.rows.length-draft.header-1,0)+' 行':'';
    root.querySelector('[data-act=commit]').hidden=true;
    const check=root.querySelector('[data-act=check]');check.hidden=false;check.disabled=!draft.rows.length;
    notice('');
}
function resetSheet(d){
    // A new source invalidates the old preview before any asynchronous reads.
    Object.assign(d,{request:(d.request||0)+1,rows:[],rowNumbers:[],header:0,mapped:[],max:[],readMode:null,start:'',sheets:[],file:null});
    $('gbMap').replaceChildren();
    $('gbScanMode').hidden=true;
    invalidate();
}
async function decode(file,page){
    const d=draft;
    resetSheet(d);
    const ticket=d.request, active=()=>draft===d&&ticket===d.request&&!!$('gbMap');
    $('gbStatus').textContent='正在读取…';
    try{
        const form=new FormData();form.append('file',file);
        const result=await api('/decode-sheet?page='+page,form);
        if(!active())return;
        Object.assign(d,{file,page,sheets:result.sheets,rows:result.rows,rowNumbers:result.rowNumbers});
        const line=d.rows.findIndex(r=>r.some(c=>/^(学生姓名|姓名|考生姓名|学号|学生编号|准考证号|考号|总分|总成绩)$/.test(normalizedHeader(c))));
        if(line>=0)d.header=line;
        else if(d.rows.length&&d.rows[0].length>1&&!isNaN(Number(d.rows[0][1])))d.header=-1;
        if(d.rows.length)$('gbPasteBox').hidden=true;
        if(!data&&!d.paperKey){
            const c=d.rows[d.header]?.findIndex(v=>v.trim()==='试卷编号')??-1;
            const fileCode=d.file.name.match(/^([YZ]-[A-Z0-9]+)-成绩模板/i)?.[1];
            if(c>=0||fileCode){
                const keys=c>=0?[...new Set(d.rows.slice(d.header+1).map(r=>r[c]?.trim()).filter(Boolean))]:[fileCode];
                const matches=cache.papers.filter(p=>[code(p.paperKey),p.paperKey].includes(keys[0]));
                const target=keys.length===1&&matches.length===1?matches[0]:null;
                if(target){
                    const full=await api('/paper?paperKey='+encodeURIComponent(target.paperKey));
                    if(!active())return;
                    if(!d.paperKey){
                        d.paperKey=target.paperKey;d.name ||=target.title;d.total ||=target.totalScore||'';
                        d.items=full.items;importPage();return;
                    }
                }
            }
        }
        mapPage(true);
        if(!d.rows.length)$('gbStatus').textContent='当前表格为空';
    }catch(err){
        if(!active())return;
        resetSheet(d);
        notice(err.message);
    }
}

const core=[['','忽略'],['name','姓名'],['studentNo','档案学号'],['examNo','机读考号'],['studentId','学生编号'],['competitionClass','竞赛班'],['classHint','班级 · 区分同名'],['grade','年级'],['rawScore','总分']];
const normalizedHeader=t=>String(t??'').normalize('NFKC').replace(/\s+/g,'');
const ticketMark=t=>normalizedHeader(t).match(/^t(\d+)(?:题)?(?:得分|分数|分|答案|作答)?$/i);
function guess(t,index){
    const text=normalizedHeader(t);
    if(draft.header===-1)return ['name','rawScore'][index]||'';
    if(/^(学生|考生)?姓名$|^name$/i.test(text))return 'name';
    if(/^(总分数?|合计|总成绩|得分|分数|成绩|rawScore|score|total)$/i.test(text))return 'rawScore';
    if(/^(学号|学生学号|studentNo)$/i.test(text))return 'studentNo';
    if(/^(考号|准考证号?|考生号|examNo)$/i.test(text))return 'examNo';
    if(/^(班级|行政班)$/i.test(text))return 'classHint';
    if(/^(学生编号|学生ID|studentId)$/i.test(text))return 'studentId';
    if(/^(竞赛班|训练组|competitionClass)$/i.test(text))return 'competitionClass';
    if(/^(年级|grade)$/i.test(text))return 'grade';
    const m=ticketMark(text)||text.match(/^(?:Q|小题|第|题)?0*(\d+)(?:题)?(?:得分|分数|分)?$/i);
    const pos=m&&(+m[1]+(draft.readMode==='scan'&&draft.start?Number(draft.start)-1:0));
    return m&&draft.items[pos-1]?'m'+pos:'';
}
function machineStatus(){
    const d=draft;
    const names=d.rows[d.header]||[];
    const columns=names.map((t,i)=>ticketMark(t)?i:-1).filter(i=>i>=0);
    if(!columns.length)return null;
    const skipped=columns.filter(i=>!/^m\d+$/.test(d.mapped[i])).map(i=>names[i]);
    const positions=columns.map(i=>d.mapped[i]).filter(v=>/^m\d+$/.test(v));
    const heading='识别到 '+columns.length+(d.readMode==='scan'?' 列涂卡':' 列机读小题分');
    let problem='',detail='';
    if(d.totalOnly)detail='仅导入总分';
    else if(!d.items.length)problem=d.readMode==='scan'?'请选择试卷':'请选择试卷或仅导入总分';
    else if(skipped.length){
        problem=skipped.slice(0,4).join('、')+(skipped.length>4?' 等 '+skipped.length+' 列':'')+' 待对应，请核对试卷和题号。';
    }else if(new Set(positions).size!==positions.length)problem='小题分重复对应到同一题，请核对题号。';
    else{
        detail='已对应 '+positions.length+' / '+d.items.length+' 题';
        if(d.readMode==='scan'&&!d.manualMap&&!d.start&&positions.length<d.items.length)detail='自动匹配 · '+positions.length+' / '+d.items.length+' 题';
    }
    return {heading,problem,detail};
}
function refreshMachineStatus(){
    const bar=$('gbMachine'),status=machineStatus();
    bar.hidden=!status;
    if(!status)return;
    bar.innerHTML='<div>'+pill(status.heading)+' <span class="'+(status.problem?'gb-warning':'')+'">'+
        H(status.problem||status.detail)+'</span></div>'+
        (draft.readMode==='scan'?'':tag('modeScores',draft.totalOnly?'按题号对应':'仅导入总分',draft.totalOnly?'items':'total'));
}
function sampleValue(value,field){
    // Show spreadsheet tails consistently for pasted text and CSV. The server
    // validates the original cells, even when the user changes the mapping.
    if(!/^(rawScore|m\d+)$/.test(field)||!/^\+?\d*\.\d{5,}$/.test(value))return value||'—';
    const n=Number(value),rounded=Number(n.toFixed(4));
    const step=Number.EPSILON*2**Math.floor(Math.log2(n));
    return rounded>0&&n<=1e7&&Math.abs(rounded-n)<=Math.max(1e-12,8*step)?String(rounded):value;
}
function mapPage(reset){
    invalidate();
    const d=draft, rows=d.rows.slice(d.header+1);
    const cols=rows.reduce((n,r)=>Math.max(n,r.length),d.rows[d.header]?.length||0);
    const names=Array.from({length:cols},(_,i)=>d.rows[d.header]?.[i]||'第 '+(i+1)+' 列');
    if(!d.readMode){
        const columns=names.flatMap((v,i)=>ticketMark(v)?[i]:[]);
        const raw=rows.slice(0,25).some(row=>columns.some(i=>/^[a-z.。、,\s]+$/i.test(normalizedHeader(row[i]))));
        d.readMode=raw?'scan':'marks';
    }
    const scan=d.readMode==='scan';
    $('gbScanMode').hidden=!cols;
    $('gbReadMode').value=d.readMode;
    $('gbStartBox').hidden=!scan;
    $('gbStart').value=d.start||'';
    if(scan&&!data&&!d.total&&d.items.length){
        const total=d.items.reduce((a,item)=>a+(item.score??2),0);
        $('gbTotal').value=d.total=Number(total.toFixed(4));
    }
    if(reset){d.totalOnly=false;d.mapped=names.map(guess);d.manualMap=false;}
    const choices=core.concat(d.items.map(i=>['m'+i.position,'题序 '+i.position+' · 原题号 '+i.number]));
    const sample=rows.slice(0,3);
    const max=d.items.length&&!data?.exam.hasItems;
    $('gbMap').innerHTML='<div class="gb-filter">'+H(d.file.name)+' '+(d.sheets.length>1?select('gbSheet',d.sheets.map((v,i)=>[i,v]),d.page):'')+
        select('gbHeader',[[-1,'无表头'],...d.rows.slice(0,Math.max(15,d.header+1)).map((r,i)=>[i,'表头 · 第 '+(d.rowNumbers?.[i]??i+1)+' 行'])],d.header)+
        (d.items.length?select('gbAuto',[['',scan?'批量对应涂卡':'批量对应小题分'],...names.map((n,i)=>[i,'从第 '+(i+1)+' 列开始 · '+n])]):'')+'</div>'+
        '<div class="gb-block" id="gbMachine" role="status" hidden></div>'+
        table(['原始列','对应字段',...(max?['小题满分']:[]),...sample.map((_,i)=>'样本 '+(i+1))],names.map((n,i)=>line(H(n),
          select('gbCol'+i,choices.length>100?choices.filter(([k])=>k===d.mapped[i]||!/^m[0-9]/.test(k)):choices,d.mapped[i],'data-column="'+i+'"'),...(max?['<div id="gbMax'+i+'"></div>']:[]),...sample.map(r=>H(sampleValue(r[i],d.mapped[i]))))).join(''));
    const showMax=i=>{
        if(!max)return;
        const n=/^m\d+$/.test(d.mapped[i])?Number(d.mapped[i].slice(1))-1:-1;
        const item=d.items[n];
        $('gbMax'+i).innerHTML=item?input('gbPoints'+n,d.max[n]??item.score??(scan?2:''),'type="number" min="0" step="any" data-max="'+n+'"'):'';
    };
    names.forEach((_,i)=>showMax(i));
    refreshMachineStatus();
    $('gbMap').onfocusin=ev=>{
        const sel=ev.target;
        if(sel.dataset.column!==undefined&&sel.options.length<choices.length)sel.innerHTML=options(choices,sel.value);
    };
    $('gbMap').onchange=ev=>{
        const el=ev.target, i=el.dataset.column;
        if(el.id==='gbSheet')return decode(d.file,+el.value);
        if(el.id==='gbHeader'){d.header=+el.value;d.readMode=null;d.start='';mapPage(true);return;}
        if(el.id==='gbAuto'&&el.value!==''){
            const start=+el.value;
            d.manualMap=true;d.totalOnly=false;
            d.mapped=d.mapped.map((x,i)=>i>=start&&i-start<d.items.length?'m'+(i-start+1):/^m\d+$/.test(x)?'':x);
            mapPage(false);return;
        }
        if(i!==undefined){
            if(/^m\d+$/.test(el.value)||/^m\d+$/.test(d.mapped[i]))d.manualMap=true;
            d.mapped[i]=el.value;
            const cells=el.closest('tr').cells;
            sample.forEach((row,k)=>cells[cells.length-sample.length+k].textContent=sampleValue(row[i],el.value));
            if(/^m\d+$/.test(el.value))d.totalOnly=false;
            showMax(i);invalidate();refreshMachineStatus();
        }
    };
    $('gbMap').oninput=ev=>{
        if(ev.target.dataset.max!==undefined){d.max[+ev.target.dataset.max]=ev.target.value;invalidate();}
    };
}
async function preview(){
    const d=draft, mapped=d.mapped.filter(Boolean);
    if(!d.rows.length)return;
    const machine=machineStatus();
    if(machine?.problem)throw Error(machine.problem);
    const keys=d.rows[d.header]||[];
    const column=keys.findIndex(v=>v.trim()==='试卷编号');
    const batch=keys.findIndex(v=>v.trim()==='成绩编号');
    const cells=n=>n<0?[]:[...new Set(d.rows.slice(d.header+1).map(r=>r[n]?.trim()).filter(Boolean))];
    const keyValues=cells(column),batchValues=cells(batch);
    if(keyValues.length>1||batchValues.length>1)throw Error('本表包含多份成绩，请按编号分表');
    if(batchValues.length&&(!data||![examNo(data.exam),data.exam.id].includes(batchValues[0]))){
        const matches=cache.exams.filter(e=>[examNo(e),e.id].includes(batchValues[0]));
        const found=matches.length===1?matches[0]:null;
        if(found){
            dialog('匹配到已有成绩','<p>'+H(found.name)+' · '+H(found.date)+'</p>',tag('close','取消')+primary('reuse','对应到本次成绩',found.id));
            return;
        }
        throw Error('请核对成绩编号 '+batchValues[0]);
    }
    if(keyValues.length&&![code(d.paperKey),d.paperKey,d.alias].filter(Boolean).includes(keyValues[0])){
        throw Error('表内试卷编号为 '+keyValues[0]+'，请核对当前试卷');
    }
    if(new Set(mapped).size!==mapped.length) throw Error('重复对应的字段需改为其他题位或忽略');
    const rows=d.rows.slice(d.header+1).map((row,index)=>{
        const pos=d.header+1+index;
        const r={sheetRow:d.rowNumbers?.[pos]??pos+1};
        d.mapped.forEach((attr,i)=>{
            if(!attr)return;
            const val=row[i]?.trim()||null;
            if(/^m\d+$/.test(attr)){
                r.marks??=Array(d.items.length).fill(null);
                r.marks[Number(attr.slice(1))-1]=val;
            }else r[attr]=val;
        });return r;
    });
    if(!mapped.some(v=>v==='rawScore'||/^m\d+$/.test(v)))throw Error('请选择总分或小题分字段');
    const params={name:d.name.trim(),date:d.date,totalScore:d.total,paperType:d.alias.trim(),paperKey:d.paperKey,rows};
    if(d.readMode==='scan'){
        const positions=mapped.filter(k=>/^m\d+$/.test(k)).map(k=>Number(k.slice(1))).sort((a,b)=>a-b);
        if(!positions.length)throw Error('请先选择试卷并对应涂卡列');
        if(d.start&&(!Number.isInteger(+d.start)||+d.start<1))throw Error('起始题序请填写正整数');
        params.scanPositions=positions;
        params.autoScanTotal=!d.manualTotal;
        params.autoStart=!d.start&&!d.manualMap&&positions.every((p,i)=>p===i+1);
        for(const r of rows){r.answers=positions.map(n=>r.marks[n-1]);delete r.marks;}
    }
    if(d.max.length)params.maxScores=d.items.map((i,n)=>d.max[n]??i.score);
    if(data) Object.assign(params,{id:data.exam.id,version:data.exam.version});
    const ticket=++version;
    const result=await api('/preview',params);
    if(d!==draft||ticket!==version||!$('gbReview'))return;
    if(params.autoStart&&result.scanPositions?.length&&result.scanPositions.length<d.items.length){
        // Reflect the actual matched range in the mapping before confirmation.
        const map=new Map(params.scanPositions.map((n,i)=>['m'+n,'m'+result.scanPositions[i]]));
        d.start=String(result.scanPositions[0]);
        d.mapped=d.mapped.map(k=>map.get(k)||k);
        mapPage(false);
    }
    if(params.autoScanTotal&&result.ok&&result.scanTotalScore!=null){
        d.beforeScan=d.total;
        $('gbTotal').value=d.total=result.scanTotalScore;
    }
    const tickets=mapped.includes('examNo'), scan=!!params.scanPositions;
    $('gbReview').innerHTML='<section class="gb-panel gb-import"><h2>预检结果</h2>'+
        result.errors.map(t=>'<p class="gb-warning">'+H(t)+'</p>').join('')+
        result.warnings.map(t=>'<p>'+H(t)+'</p>').join('')+
        (result.rows.length?table(['姓名',...(tickets?['考号']:[]),'学号','原总分',...(scan?['表内总分']:[]),'本次总分',...(scan?['错项']:[]),'已录题数','处理'],result.rows.map(r=>line(H(r.name),...(tickets?[H(r.examNo||'—')]:[]),H(r.studentNo||'—'),points(r.previous),...(scan?[H(r.reported??'—')]:[]),points(r.rawScore),...(scan?[r.scan.errorsPerItem.reduce((a,b)=>a+(b||0),0)]:[]),r.marks.filter(m=>m!=null).length,pill(({added:'新增',updated:'更新',same:'一致'})[r.change],r.change==='updated'?'warm':''))).join('')):'')+'</section>';
    $('gbStatus').textContent='新增 '+result.added+' · 更新 '+result.updated+' · 异常 '+result.errors.length;
    if(result.ok){
        d.submission={...params,token:result.token};
        root.querySelector('[data-act=commit]').hidden=false;
        root.querySelector('[data-act=check]').hidden=true;
    }
    $('gbReview').scrollIntoView({block:'start',behavior:'instant'});
}
async function change(act,v){
    if(act==='saveLink'){
        await api(url(v)+'/link',{version:binding.version,paperKey:$('gbPaper').value});
    }else if(act==='removeOne'){
        const r=await api(url(data.exam.id)+'/student/'+encodeURIComponent(v)+'?version='+data.exam.version,null,'DELETE');
        v=r.deleted?'':data.exam.id;
    }else if(act==='delete'){
        await api(url(v)+'?version='+data.exam.version,null,'DELETE');v='';
    }else{
        const e=act==='restore'?all.find(r=>r.id===v):data.exam;
        await api(url(v)+'/undo',{version:e.version});
    }
    closeDialog();await open({examId:v},null,true);
}
function activeRows(){
    return data?currentScores():filteredExams();
}
function pickedOrView(){
    const rows=activeRows(), key=data?'studentId':'id';
    const picked=selected(rows,key);
    return picked.length?picked:rows;
}
function resetPicks(){
    state.picks=[];
    for(const box of root.querySelectorAll('input[data-pick]'))box.checked=false;
    selectionBar(activeRows(),data?'studentId':'id');
    root.querySelector('input[data-pick$="All"]')?.focus({preventScroll:true});
}
root.addEventListener('change',ev=>{
    const target=ev.target,key=target.dataset.pick;
    if(!key)return;
    const id=data?'studentId':'id',rows=activeRows(),set=new Set(state.picks||[]);
    if(key.endsWith('All')){
        state.picks=target.checked?rows.map(s=>s[id]):[];
        root.querySelectorAll('[data-pick="'+key.slice(0,-3)+'"]').forEach(el=>el.checked=target.checked);
    }else{
        if(target.checked)set.add(target.value);else set.delete(target.value);
        state.picks=[...set];
    }
    selectionBar(rows,id);
});
root.addEventListener('click',ev=>{
    const dot=ev.target.closest('[data-dot]');
    if(dot)Campus.student(dot.dataset.dot);
});
root.addEventListener('keydown',ev=>{
    const dot=ev.target.closest('[data-dot]');
    if(dot&&['Enter',' '].includes(ev.key)){ev.preventDefault();Campus.student(dot.dataset.dot);}
});
function editMeta(id){
    const rows=data?[data.exam]:id?all.filter(e=>e.id===id):selected(filteredExams());
    const fields=(e,n)=>line(input('gbMetaName'+n,e.name,'aria-label="名称" maxlength="160"'),
        input('gbMetaDate'+n,e.date,'type="date" aria-label="成绩日期"'),
        input('gbMetaMax'+n,e.totalScore,'type="number" min="0" step="any" aria-label="满分"'),
        input('gbMetaAlias'+n,e.paperType,'aria-label="旧卷号"'));
    const d=dialog('编辑成绩信息 · '+rows.length+' 份',table(['名称','日期','满分','旧卷号'],rows.map(fields).join('')),
        tag('close','取消')+primary('saveMetadata','保存'));
    d.classList.add('gb-wide','gb-meta-edit');
    d.entries=()=>rows.map((e,i)=>({id:e.id,version:e.version,name:$('gbMetaName'+i).value,
        date:$('gbMetaDate'+i).value,totalScore:$('gbMetaMax'+i).value,paperType:$('gbMetaAlias'+i).value}));
    $('gbMetaName0').focus();
}
function confirmBatch(kind){
    const list=selected(activeRows(),data?'studentId':'id');
    const entries=data?[{id:data.exam.id,version:data.exam.version,studentIds:list.map(s=>s.studentId)}]:
        list.map(e=>({id:e.id,version:e.version}));
    const label=kind==='restore'?'恢复':data?'删除成绩':'移至回收站';
    dialog(label,'<p>'+list.length+(data?' 条成绩':' 份成绩')+'</p>'+
        '<div class="gb-confirm">'+list.map(e=>pill(e.name)).join('')+'</div>',tag('close','取消')+primary('commitBatch',label,kind)).entries=()=>entries;
}
async function manage(kind){
    const payload={action:kind,entries:$('gbDialog').entries()};
    const result=await api('/batch',payload);
    closeDialog();
    if(data&&result.removed.includes(data.exam.id))return open();
    await open({...state,picks:[]});
}
async function applyChanges(rows){
    if(!rows.length)throw Error('请填写变更的分数');
    const e=data.exam,body={id:e.id,version:e.version,rows},d=$('gbDialog');
    const res=await api('/preview',body);
    if(d!==$('gbDialog'))return;
    if(!res.ok)throw Error(res.errors.slice(0,4).join('　'));
    await api('/import',{...body,token:res.token});
    if(d!==$('gbDialog'))return;
    closeDialog();
    await open({...state,picks:[],range:null});
}
function editOne(sid){
    const s=data.scores.find(x=>x.studentId===sid),e=data.exam;
    const full=s.marks.length&&s.marks.every((m,i)=>m!=null||data.items[i].score===0);
    const top=field('总分 · 满分 '+points(e.totalScore),input('gbCorrect',s.rawScore,'type="number" step="any" min="0" '+(full?'readonly':'')));
    let body=top;
    if(s.marks.length)body+='<div class="gb-mark-inputs">'+data.items.map((item,n)=>
        field('第 '+item.position+' 题 / '+points(item.score),input('gbItem'+n,s.marks[n],'type="number" step="any" min="0" data-q="'+n+'"'))).join('')+'</div>';
    const d=dialog('编辑成绩 · '+s.name,body,tag('close','取消')+primary('saveGrid','保存'));
    function marks(){
        return s.marks.map((v,n)=>{
            const val=$('gbItem'+n).value;
            if(!val&&v!=null)throw Error('请填写第 '+(n+1)+' 题分数');
            return val||null;
        });
    }
    if(s.marks.length)d.oninput=()=>{
        try{
            const vals=marks();
            if(full||vals.every((m,i)=>m!=null||data.items[i].score===0))
                $('gbCorrect').value=+vals.reduce((v,x)=>v+Number(x),0).toFixed(4);
            $('gbProblem').textContent='';
        }catch(err){$('gbProblem').textContent=err.message;}
    };
    d.entries=()=>[{studentId:sid,rawScore:$('gbCorrect').value,marks:marks()}];
    (full?$('gbItem0'):$('gbCorrect')).select();
}
async function editGrid(){
    const e=data.exam,active=pickedOrView(),seen=new Set(data.scores.map(s=>s.studentId));
    const box=dialog('编辑成绩表 · '+e.name,
        '<div class="gb-editor-filters"><input id="gbEditFilter" type="search" aria-label="筛选学生" placeholder="姓名、学号、班级">'+
        '<label><input id="gbMore" type="checkbox"> 显示待补学生</label><span id="gbChanges"></span></div><div id="gbGridContent"></div>',
        tag('close','取消')+primary('saveGrid','保存'));
    box.classList.add('gb-wide');
    const save=box.querySelector('[data-act=saveGrid]');
    save.disabled=true;
    const result=await api('/api/roster/students');
    if(box!==$('gbDialog'))return;
    const others=result.students.filter(s=>s.isActive&&!seen.has(s.id)).map(s=>({...s,studentId:s.id}));
    const students=[...active,...others],updates=new Map(),invalid=new Map();
    save.disabled=false;
    function setValue(el,raw){
        const i=+el.dataset.idx,student=students[i];
        if(raw!==''&&(!Number.isFinite(Number(raw))||+raw<0||+raw>e.totalScore))
            throw Error(student.name+' · 分数范围为 0 至 '+points(e.totalScore));
        if(raw===''&&student.rawScore!=null)throw Error(student.name+' · 请填写分数');
        if(raw!==''&&+raw!==student.rawScore)updates.set(i,{studentId:student.studentId,rawScore:raw});
        else updates.delete(i);
        el.classList.toggle('changed',updates.has(i));
        $('gbChanges').textContent=updates.size+' 处变更';
    }
    function draw(){
        const q=$('gbEditFilter').value,extra=$('gbMore').checked;
        const rows=students.map((s,i)=>{
            if((i>=active.length&&!extra)||!match([s.name,s.studentNo,s.grade,s.competitionClass].join(' '),q))return '';
            const value=invalid.get(i)?.raw??updates.get(i)?.rawScore??s.rawScore;
            return line(H(s.name),H(s.studentNo||'—'),H(s.grade||'—'),H(s.competitionClass||'—'),points(s.rawScore),
                s.marks?.length?pill('小题分'):input('gbRaw'+i,value,'aria-label="'+H(s.name)+' 总分" inputmode="decimal" data-idx="'+i+'" class="'+(updates.has(i)?'changed':'')+'"'));
        });
        $('gbGridContent').innerHTML=table(['姓名','学号','年级','竞赛班','原分','本次总分'],rows.join(''));
    }
    $('gbEditFilter').oninput=draw;$('gbMore').onchange=draw;
    const inputs=()=>[...box.querySelectorAll('input[data-idx]')];
    $('gbGridContent').onkeydown=ev=>{
        if(!['Enter','ArrowDown','ArrowUp'].includes(ev.key))return;
        ev.preventDefault();const els=inputs();
        els[els.indexOf(ev.target)+(ev.key==='ArrowUp'||ev.shiftKey?-1:1)]?.select();
    };
    $('gbGridContent').oninput=ev=>{
        const el=ev.target;
        const i=+el.dataset.idx;
        try{setValue(el,el.value.trim());invalid.delete(i);el.setCustomValidity('');}
        catch(err){invalid.set(i,{message:err.message,raw:el.value});el.setCustomValidity(err.message);}
        $('gbProblem').textContent=invalid.values().next().value?.message||'';
        save.disabled=!!invalid.size;
    };
    $('gbGridContent').onpaste=ev=>{
        const text=ev.clipboardData.getData('text/plain').trimEnd();
        if(!/[\r\n\t]/.test(text))return;
        ev.preventDefault();
        const list=inputs(),start=list.indexOf(ev.target),values=text.split(/\r?\n/);
        if(start<0||values.length+start>list.length||values.some(v=>v.includes('\t'))){
            $('gbProblem').textContent='请粘贴单列分数，当前可填 '+(list.length-start)+' 行';return;
        }
        values.forEach((v,k)=>{
            if(!v.trim())return;
            const el=list[start+k];el.value=v.trim();el.dispatchEvent(new Event('input',{bubbles:true}));
        });
    };
    box.entries=()=>{
        if(invalid.size)throw Error(invalid.values().next().value.message);
        for(const el of inputs())setValue(el,el.value.trim());
        return [...updates.values()];
    };
    draw();
}
function pasteScores(){
    const d=dialog('粘贴补录 · '+data.exam.name,'<textarea id="gbFast" rows="7" placeholder="姓名&#9;总分" aria-label="姓名和总分"></textarea><div id="gbFastResult"></div>',
        tag('close','取消')+tag('fastCheck','预检')+primary('fastApply','确认导入'));
    d.querySelector('[data-act=fastApply]').disabled=true;
    $('gbFast').oninput=()=>{d.revision=(d.revision||0)+1;d.submission=null;d.querySelector('[data-act=fastApply]').disabled=true;$('gbFastResult').innerHTML='';};
    $('gbFast').focus();
}
async function fastCheck(){
    const d=$('gbDialog'),rev=d.revision,text=$('gbFast').value.trim();
    if(!text)throw Error('请粘贴成绩');
    const values=text.split(/\r?\n/).map(r=>r.split(/[\t,，;； ]+/).map(v=>v.trim()));
    const kind=values[0][0];
    const key=kind==='考号'?'examNo':kind==='学号'?'studentNo':kind==='学生编号'?'studentId':'name';
    if(/^(姓名|学生|考生姓名|学生姓名|学号|考号|学生编号)$/.test(kind))values.shift();
    if(values.some(v=>v.length!==2))throw Error('粘贴补录采用两列，机读小题分可从「补录成绩」导入');
    const body={id:data.exam.id,version:data.exam.version,rows:values.map(v=>({[key]:v[0],rawScore:v[1]}))};
    const reply=await api('/preview',body);
    if(d!==$('gbDialog')||rev!==d.revision)return;
    $('gbFastResult').innerHTML=reply.errors.map(t=>'<p class="gb-warning">'+H(t)+'</p>').join('')+
      table(['姓名','原分','本次总分','处理'],reply.rows.map(r=>line(H(r.name),points(r.previous),points(r.rawScore),
        pill(({added:'新增',updated:'更新',same:'一致'})[r.change]))).join(''));
    if(reply.ok){d.submission={...body,token:reply.token};d.querySelector('[data-act=fastApply]').disabled=false;}
}
async function action(name,v){
    if(['all','detail','paper','related','student','analysis','question','sourceItem','import','supplement','return'].includes(name))closeDialog();
    switch(name){
        case 'reuse':{
            closeDialog();
            const target=await api(url(v));
            data=target;const e=target.exam;
            Object.assign(state,{examId:v,paperKey:e.paperKey});
            draft.manualTotal=false;delete draft.beforeScan;
            Object.assign(draft,{name:e.name,date:e.date,total:e.totalScore,alias:e.paperType,paperKey:e.paperKey,items:target.items,max:[]});
            importPage();mapPage(true);return;
        }
        case 'return':return Campus.back();
        case 'all':return Campus.results();
        case 'detail':return Campus.results(v);
        case 'paper':return Campus.paper(v);
        case 'related':return Campus.results('',v);
        case 'paperCompare':return BioAnalysis.comparePapers(gradePapers(pickedOrView()));
        case 'peerTrends':return Campus.insights({examIds:[data.exam.id,$('gbPeer').value],tab:'compare',metric:'rate'});
        case 'peerExport':return window.ExportCenter.open('grades',{examIds:[data.exam.id,$('gbPeer').value]});
        case 'analysis':return BioAnalysis.openPaper(v);
        case 'student':return Campus.student(v);
        case 'question':return Campus.question(v);
        case 'sourceItem':return PaperHub.open(data.exam.paperKey.slice(7),Number(v));
        case 'import':return Campus.importScores(v);
        case 'supplement':return Campus.importScores(data.exam.paperKey,v);
        case 'trash':return open({trash:true});
        case 'reset':return open({paperKey:state.paperKey,trash:state.trash});
        case 'bind':return bind(v);
        case 'saveLink':return change(name,v);
        case 'restore':return change(name,v);
        case 'delete':case 'undo':case 'removeOne':{
            const label=({delete:'移至回收站',undo:'撤销上次变更',removeOne:'删除成绩'})[name];
            const s=data.scores.find(s=>s.studentId===v);
            return dialog(label,'<p>'+H(data.exam.name)+(s?' · '+H(s.name)+' · '+points(s.rawScore)+' 分':' · '+data.exam.count+' 人')+'</p>',
                tag('close','取消')+primary('confirm-'+name,label,v));
        }
        case 'close':return closeDialog();
        case 'reviewGroups':return window.ReviewDesk.showGroups();
        case 'reviewExams':{
            const exams=selected(filteredExams());
            const missing=exams.filter(e=>!e.hasItems || e.paperState!=='current');
            if(missing.length)return notice('请为以下考试关联当前试卷并导入小题分，或取消勾选。'+missing.map(e=>e.name).join('、'));
            if(exams.length)Campus.reviews({sources:exams.map(({id,name,date,version,paperKey,itemCount})=>
                ({id,name,date,version,paperKey,itemCount}))});
            return;
        }
        case 'reviewSelected':
            state.reviewIds=v?[v]:pickedOrView().map(s=>s.studentId);
            state.tab='review';return detail();
        case 'tab':delete state.reviewIds;state.tab=v;detail();
            root.querySelector('.gb-tabs .chosen')?.focus({preventScroll:true});return;
        case 'clearRank':Object.assign(state,{name:'',group:'',grade:'',order:'',range:null,picks:[]});return body();
        case 'clearRange':state.range=null;return drawDistribution();
        case 'plots':state.collapsed=!state.collapsed;return body();
        case 'period':{
            const period=$('gbPeriod');
            period.hidden=!period.hidden;
            const toggle=root.querySelector('[data-act=period]');
            toggle.setAttribute('aria-expanded',String(!period.hidden));
            toggle.classList.toggle('chosen',!period.hidden);
            if(!period.hidden)$('gbFrom').focus({preventScroll:true});
            if(period.hidden){
                $('gbFrom').value='';$('gbTo').value='';
                $('gbFrom').dispatchEvent(new Event('input',{bubbles:true}));
            }
            return;
        }
        case 'batch':return confirmBatch(v);
        case 'commitBatch':return manage(v);
        case 'cancelSelection':return resetPicks();
        case 'editMeta':return editMeta(v);
        case 'saveMetadata':return manage('edit');
        case 'editOne':return editOne(v);
        case 'editGrid':return editGrid();
        case 'saveGrid':return applyChanges($('gbDialog').entries());
        case 'quick':return pasteScores();
        case 'fastCheck':return fastCheck();
        case 'fastApply':{
            const d=$('gbDialog');
            if(!d.submission)return;
            await api('/import',d.submission);
            if(d!==$('gbDialog'))return;
            closeDialog();return open({...state,range:null,picks:[]});
        }
        case 'insights':{
            const rows=pickedOrView();
            if(!rows.length)throw Error('当前范围为空');
            return Campus.insights({examIds:data?[data.exam.id]:rows.map(r=>r.id),studentIds:data?rows.map(s=>s.studentId):[]});
        }
        case 'marks':case 'item':case 'subset':return details(name,v);
        case 'export':return window.ExportCenter.open('results');
        case 'template':return csv((code(draft.paperKey)||'外部')+'-成绩模板',[['考号','姓名','班级','总成绩',...draft.items.map(i=>'t'+i.position)]]);
        case 'modeScores':{
            draft.totalOnly=v==='total';
            draft.mapped=draft.mapped.map((k,i)=>{
                const name=draft.rows[draft.header]?.[i];
                if(draft.totalOnly)return /^m\d+$/.test(k)?'':k;
                return ticketMark(name)?guess(name,i):k;
            });
            return mapPage(false);
        }
        case 'file':$('gbFile').value='';return $('gbFile').click();
        case 'paste':$('gbPasteBox').hidden=false;$('gbPaste').focus();return;
        case 'decode':return decode(new File([$('gbPaste').value],'粘贴成绩.tsv'),0);
        case 'check':return preview();
        case 'commit':return commit();
        default: if(name.startsWith('confirm-'))return change(name.slice(8),v);
    }
}
async function commit(){
    const d=draft;
    if(!d.submission)return;
    const saved=await api('/import',d.submission);
    if(d!==draft||!$('gbReview'))return;
    await open({examId:saved.examId},null,true);
}
root.addEventListener('click',async ev=>{
    const el=ev.target.closest('[data-act]');
    if(!el || el.disabled)return;
    const a=el.dataset.act;
    const lock=['commit','check','saveLink','restore','commitBatch','saveMetadata','saveGrid','fastCheck','fastApply'].includes(a)||a.startsWith('confirm-');
    if(lock)el.disabled=true;
    try{await action(a,el.dataset.val);}
    catch(e){if($('gbProblem'))$('gbProblem').textContent=e.message;else notice(e.message);}
    finally{if(lock)el.disabled=a==='check'&&!draft?.rows.length;}
});
window.Gradebook={open,capture,exportContext,exportBatch};
})();
