/* Multi-exam student insights. This file also runs as a dedicated analysis worker. */
(() => {
'use strict';
const seq = n=>Array.from({length:n},(_,i)=>i);
const sum = v=>v.reduce((a,b)=>a+b,0);
const mean = v=>v.length?sum(v)/v.length:null;
const dot = (x,y)=>x.reduce((s,v,i)=>s+v*y[i],0);
const distance = (x,y)=>Math.sqrt(x.reduce((s,v,i)=>s+(v-y[i])**2,0));
const stats = values=>{
    const v=values.filter(Number.isFinite).sort((a,b)=>a-b), n=v.length;
    if(!n) return {n,mean:null,min:null,max:null,std:null,median:null,q1:null,q3:null};
    const q=t=>{const p=(n-1)*t,i=Math.floor(p);return v[i]+(p-i)*((v[i+1]??v[i])-v[i]);};
    const avg=mean(v);
    return {n,mean:avg,min:v[0],max:v[n-1],std:Math.sqrt(mean(v.map(x=>(x-avg)**2))),median:q(.5),q1:q(.25),q3:q(.75)};
};

// Average-linkage clustering on T scores. Cache pair distances, update by cluster size.
function cluster(X) {
    const n=X.length;
    if(n<=2) return seq(n);
    const D=seq(n).map((_,i)=>Float64Array.from(X.map((row,j)=>j<i?distance(X[i],row):0)));
    const pair=(i,j)=>i>j?D[i][j]:D[j][i];
    const nodes=seq(n).map(i=>({id:i,leaves:[i]}));
    while(nodes.length>1){
        let best=Infinity,ia=0,ib=1;
        for(let i=0;i<nodes.length;i++) for(let j=i+1;j<nodes.length;j++){
            const d=pair(nodes[i].id,nodes[j].id);
            if(d<best){best=d;ia=i;ib=j;}
        }
        const a=nodes[ia],b=nodes[ib], m=a.leaves.length,k=b.leaves.length;
        nodes.splice(ib,1);nodes.splice(ia,1);
        for(const {id} of nodes){
            D[Math.max(id,a.id)][Math.min(id,a.id)]=(m*pair(id,a.id)+k*pair(id,b.id))/(m+k);
        }
        // Minimize the new boundary distance when joining two ordered sets of leaves.
        let joined, gap=Infinity;
        for(const left of [a.leaves,a.leaves.slice().reverse()]) for(const right of [b.leaves,b.leaves.slice().reverse()]){
            const d=distance(X[left.at(-1)],X[right[0]]);
            if(d<gap){gap=d;joined=[...left,...right];}
        }
        nodes.push({id:a.id,leaves:joined});
    }
    return nodes[0].leaves;
}
function pca(X) {
    const n=X.length,m=X[0]?.length||0;
    if(n<2||m<2)return null;
    const cols=seq(m).map(j=>X.map(row=>row[j]));
    const cov=cols.map(a=>cols.map(b=>dot(a,b)/(n-1)));
    const total=sum(cov.map((r,j)=>r[j]));
    if(total<1e-9)return null;
    const eigen=(M,prev)=>{
        // Multiple deterministic initial vectors cover zero columns and tied eigenvalues.
        const start=M.map((r,i)=>r[i]).reduce((best,x,i)=>x>M[best][best]?i:best,0);
        let best={v:seq(m).map(()=>0),lambda:0};
        for(let seed=0;seed<3;seed++){
            let v=seq(m).map(i=>seed?Math.cos((i+1)*(seed+.234)):Number(i===start));
            for(let iter=0;iter<100;iter++){
                let w=M.map(row=>dot(row,v));
                if(prev){const proj=dot(w,prev); w=w.map((x,i)=>x-prev[i]*proj);}
                const norm=Math.sqrt(dot(w,w));
                if(norm<1e-10){v=null;break;}
                w=w.map(x=>x/norm);
                const converged=distance(v,w)<1e-10;
                v=w;if(converged)break;
            }
            if(!v)continue;
            const lambda=dot(v,M.map(row=>dot(row,v)));
            if(lambda>best.lambda+1e-10)best={v,lambda};
        }
        return best;
    };
    const a=eigen(cov),b=eigen(cov,a.v);
    return {scores:X.map(row=>[dot(row,a.v),dot(row,b.v)]),
        loads:seq(m).map(i=>[a.v[i]*Math.sqrt(a.lambda),b.v[i]*Math.sqrt(b.lambda)]),
        explained:[100*a.lambda/total,100*b.lambda/total]};
}
// The deterministic neighborhood embedding from the teacher’s 3.0 dashboard.
function miniUmap(X,base) {
  const n = X.length;
  const normalizeLayout = points => {
    const cx = stats(points.map(p => p[0])).mean;
    const cy = stats(points.map(p => p[1])).mean;
    const scale = Math.max(...points.map(p => Math.hypot(p[0] - cx, p[1] - cy)), 1);
    return points.map((p, i) => [(p[0] - cx) / scale + Math.sin(i * 12.9898) * .002, (p[1] - cy) / scale + Math.cos(i * 78.233) * .002]);
  };
  let pts = normalizeLayout(base.map(p => [Number(p[0]) || 0, Number(p[1]) || 0]));
  const k = Math.min(10, Math.max(1, n - 1));
  const weights = Array.from({ length: n }, () => Array(n).fill(0));
  X.forEach((row, i) => {
    const neighbors = X.map((other, j) => ({ j, d: i === j ? Infinity : distance(row, other) }))
      .filter(item => Number.isFinite(item.d))
      .sort((a, b) => a.d - b.d)
      .slice(0, k);
    const rho = neighbors.find(item => item.d > 0)?.d || 0;
    let lo = .0001, hi = Math.max(1, neighbors[neighbors.length - 1]?.d || 1) * 8;
    const target = Math.log2(k + 1);
    for (let step = 0; step < 36; step++) {
      const sigma = (lo + hi) / 2;
      const sum = neighbors.reduce((acc, item) => acc + Math.exp(-Math.max(0, item.d - rho) / sigma), 0);
      if (sum > target) hi = sigma; else lo = sigma;
    }
    const sigma = Math.max(.0001, (lo + hi) / 2);
    neighbors.forEach(item => { weights[i][item.j] = Math.exp(-Math.max(0, item.d - rho) / sigma); });
  });
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = weights[i][j], b = weights[j][i];
    weights[i][j] = weights[j][i] = a + b - a * b;
  }
  for (let iter = 0; iter < 220; iter++) {
    const delta = Array.from({ length: n }, () => [0, 0]);
    const rate = .075 * (1 - iter / 240) + .012;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const dx = pts[j][0] - pts[i][0], dy = pts[j][1] - pts[i][1];
      const distance = Math.max(.002, Math.hypot(dx, dy));
      const weight = weights[i][j];
      const targetDistance = .16 + (1 - weight) * 1.18;
      const attraction = weight * (distance - targetDistance) * .34;
      const repulsion = (1 - weight) * .018 / (distance * distance + .035);
      const force = Math.max(-.18, Math.min(.18, attraction - repulsion));
      const fx = dx / distance * force * rate, fy = dy / distance * force * rate;
      delta[i][0] += fx; delta[i][1] += fy;
      delta[j][0] -= fx; delta[j][1] -= fy;
    }
    pts = pts.map((p, i) => [p[0] + delta[i][0], p[1] + delta[i][1]]);
    if (iter % 30 === 29) pts = normalizeLayout(pts);
  }
  return normalizeLayout(pts);
}

function model(matrix){
    const filled=matrix.map(r=>{const avg=mean(r.filter(Number.isFinite));return r.map(v=>v??avg??50);});
    const order=cluster(filled);
    const columns=seq(filled[0]?.length||0).map(j=>stats(filled.map(r=>r[j])));
    const X=filled.map(row=>row.map((x,j)=>(x-columns[j].mean)/(columns[j].std||1)));
    if(X.length<2||columns.filter(c=>c.std>1e-9).length<2)return {order,pca:null,umap:[]};
    const fit=pca(X);
    return {order,pca:fit,umap:fit?miniUmap(X,fit.scores):[]};
}
if(typeof document==='undefined'){
    self.onmessage=e=>self.postMessage(model(e.data));
    return;
}
const root=()=>document.getElementById('insightsView');
const $=q=>root().querySelector(q);
const H=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=(n,d=1)=>Number.isFinite(n)?String(+n.toFixed(d)):'—';
const signed=x=>(x>0?'+':'')+fmt(x);
const zh=(a,b)=>String(a??'').localeCompare(String(b??''),'zh-CN',{numeric:true});
const uniq=arr=>[...new Set(arr.filter(Boolean))].sort(zh);
const nameOf=e=>e.paperKey?Campus.paperCode(e.paperKey):e.paperType||'';
const metricNames={t:'T 值',rate:'得分率（%）',percentile:'百分等级',raw:'原始分',rank:'名次'};
const sortNames={cluster:'聚类排序',mean:'平均 T 值',group:'届别与班组',name:'姓名',coverage:'成绩场次'};
const tabNames={heat:'成绩热图',compare:'分布与趋势',map:'PCA 与 UMAP',signal:'近期信号'};
const colors=Array.from({length:10},(_,i)=>'var(--viz-'+i+')');
const signedLabels={up:'近期上升',down:'近期回落',watch:'波动偏大'};
let data,state,current,selection,generation=0,worker;
const button=(act,label,value='',cls='',attrs='')=>`<button type="button" class="iv-button ${cls}" data-iv="${act}" data-id="${H(value)}" ${attrs}>${label}</button>`;
const icon=n=>`<i aria-hidden="true" class="fa-solid fa-${n}"></i>`;
const select=(key,choices,value,label)=>`<select aria-label="${H(label)}" data-iv-select="${key}">${Object.entries(choices).map(([id,title])=>`<option value="${H(id)}" ${value===id?'selected':''}>${H(title)}</option>`).join('')}</select>`;
const chips=(action,dict,active)=>`<div class="iv-chips${action==='facet'?' md-segments':''}" role="group" aria-label="${action==='facet'?'趋势布局':'学情分析视图'}">${Object.entries(dict).map(([id,t])=>button(action,H(t),id,'',`aria-pressed="${active===id}"`)).join('')}</div>`;
const examLink=e=>button('exam',H(e.name),e.id,'iv-link');
const studentLink=s=>button('student',H(s.name),s.id,'iv-link');
const paperLink=e=>e.paperKey&&e.paperState==='current'?button('paper',H(nameOf(e)),e.paperKey,'iv-link'):H(nameOf(e)||'—');
const empty=t=>`<div class="iv-empty">${icon('chart-line')}${H(t)}</div>`;
const card=(title,body,tools='')=>`<section class="iv-card"><div class="iv-head"><h3>${title}</h3>${tools}</div>${body}</section>`;
const scroll=(content,cls='')=>`<div class="iv-scroll ${cls}">${content}</div>`;
const table=(headers,body,cls='')=>`<table class="${cls}"><thead><tr>${headers.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${body.map(row=>`<tr>${row.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const shift=(day,days)=>{if(!day)return '';const d=new Date(day+'T12:00:00Z');d.setUTCDate(d.getUTCDate()-days);return d.toISOString().slice(0,10);};
// Use the same Beijing calendar day regardless of the workstation's time zone.
const today=()=>new Date(Date.now()+8*3600*1000).toISOString().slice(0,10);
const anchorNames={today:'近 31 天 · 北京时间',latest:'近 31 天 · 末次考试',custom:'自选时间段'};
const sourceNames={record:'成绩快照',history:'档案历史',inferred:'学年推算',profile:'原档案',empty:'待补'};
function signalWindow(ctx){
    const o=ctx.options;
    const anchor=o.signalAnchor==='latest'&&ctx.latest?ctx.latest:today();
    const end=o.signalAnchor==='custom'&&o.signalEnd?o.signalEnd:anchor;
    const start=o.signalAnchor==='custom'&&o.signalStart?o.signalStart:shift(end,30);
    return start<=end?{start,end}:{start:end,end:start};
}
const tokens=x=>String(x||'').normalize('NFKC').toLowerCase().trim().split(/[,，、;；\s]+/).filter(Boolean);
const match=(list,terms)=>{const text=list.join(' ').normalize('NFKC').toLowerCase();return terms.every(t=>text.includes(t));};
function indexData(payload){
    const students=payload.students.map(s=>({...s,initialGrade:s.grade,grade:s.currentGrade||s.grade||''}))
        .sort((a,b)=>zh(a.name,b.name)||zh(a.id,b.id));
    const exams=payload.exams.slice().sort((a,b)=>a.date.localeCompare(b.date));
    const people=new Map(students.map(s=>[s.id,s]));
    const series=new Map(students.map(s=>[s.id,[]]));
    const grouped=new Map(exams.map(e=>[e.id,[]]));
    for(const r of payload.scores) if(Number.isFinite(r.rawScore)&&people.has(r.studentId))grouped.get(r.examId)?.push(r);
    for(const e of exams){
        const rows=grouped.get(e.id).sort((a,b)=>b.rawScore-a.rawScore);
        e.byStudent=new Map();
        const stat=stats(rows.map(r=>r.rawScore));
        for(let i=0,j;i<rows.length;i=j) {
            j=i+1;while(j<rows.length&&rows[i].rawScore===rows[j].rawScore)j++;
            for(const row of rows.slice(i,j)){
                const raw=row.rawScore, s=people.get(row.studentId);
                const mark={raw,rank:i+1,t:stat.std?50+10*(raw-stat.mean)/stat.std:50,
                    rate:e.totalScore>0?100*raw/e.totalScore:null,percentile:100*(1-(i+j)/(2*rows.length)),
                    exam:e,grade:row.grade??s.initialGrade,gradeSource:row.gradeSource,
                    group:row.competitionClass||s.competitionClass};
                e.byStudent.set(row.studentId,mark);series.get(row.studentId).push(mark);
            }
        }
        e.groups=uniq([...e.byStudent.values()].map(r=>r.group));
        e.grades=uniq([...e.byStudent.values()].map(r=>r.grade));
    }
    return {students,people,series,exams:exams.filter(e=>e.byStudent.size)};
}
function initial(args={}){
    let ids=args.examIds?.length?[...args.examIds]:null;
    const selected=args.studentIds?.length?[...args.studentIds]:null;
    if(!ids){
        const group=selected?data.exams.filter(e=>selected.some(id=>e.byStudent.has(id))):data.exams;
        ids=group.slice(-10).map(e=>e.id);
    }
    return {examIds:ids,studentIds:selected,metric:args.metric||'t',sort:'cluster',tab:args.tab||'heat',labels:false,
        group:'competitionClass',showNames:true,signalType:'all',signalOrder:'priority',signalStart:'',signalEnd:'',
        signalActive:true,signalAnchor:'today',minCount:1,seriesBy:'competitionClass'};
}
function subset(options){
    const wanted=new Set(options.examIds), selected=options.studentIds?new Set(options.studentIds):null;
    let exams=data.exams.filter(e=>wanted.has(e.id));
    const students=data.students.filter(s=>(!selected||selected.has(s.id))&&exams.reduce((n,e)=>n+e.byStudent.has(s.id),0)>=options.minCount);
    exams=exams.filter(e=>students.some(s=>e.byStudent.has(s.id)));
    const grid=students.map(s=>exams.map(e=>e.byStudent.get(s.id)));
    const matrix=grid.map(row=>row.map(r=>r?.t??null));
    const means=matrix.map(r=>stats(r)), n=sum(means.map(s=>s.n));
    const latest=exams.at(-1)?.date||'';
    return {students,exams,grid,matrix,means,n,latest,options};
}
function signals(ctx){
    const o=ctx.options;
    const {start:first,end:last}=signalWindow(ctx),rows=[];
    for(const s of ctx.students){
        if(o.signalActive&&!s.isActive)continue;
        const marks=data.series.get(s.id).filter(r=>r.exam.date<=last);
        if(marks.length<3||marks.at(-1).exam.date<first)continue;
        const k=Math.min(3,Math.floor(marks.length/2));
        const delta=f=>mean(marks.slice(-k).map(x=>x[f]))-mean(marks.slice(-k*2,-k).map(x=>x[f]));
        const dt=delta('t'),dp=delta('percentile'),sd=stats(marks.slice(-6).map(x=>x.t)).std;
        const tags=[];
        if(dt>=6||dp>=12)tags.push('up');
        if(dt<=-6||dp<=-12)tags.push('down');
        if(sd>=9)tags.push('watch');
        if(tags.length)rows.push({s,tags,dt,dp,sd,k,latest:marks.at(-1),recent:marks.slice(-6),priority:tags.includes('down')?4:tags.includes('up')?3:2});
    }
    const score=r=>o.signalOrder==='up'?r.dt:o.signalOrder==='down'?-r.dt:o.signalOrder==='vol'?r.sd:r.priority;
    return rows.sort((a,b)=>score(b)-score(a)||Math.abs(b.dt)-Math.abs(a.dt)||zh(a.s.name,b.s.name));
}
function orderOf(ctx){
    const {students,means,fit,options:o}=ctx;
    if(o.sort==='cluster')return fit?.order||seq(students.length);
    const label=s=>[s.grade,s.competitionClass,s.name].join('|');
    return seq(students.length).sort((i,j)=>o.sort==='mean'?means[j].mean-means[i].mean:o.sort==='coverage'?means[j].n-means[i].n:
        o.sort==='group'?zh(label(students[i]),label(students[j])):zh(students[i].name,students[j].name));
}
function markLabel(key,v){
    return key==='rate'?'得分率 '+fmt(v)+'%':key==='rank'?'第 '+v+' 名':metricNames[key]+' '+fmt(v,key==='raw'?2:1);
}
function heatColor(m,key){
    if(!m||!Number.isFinite(m[key]))return '';
    const q=key==='t'?(m.t-25)/50:key==='rank'||key==='percentile'?m.percentile/100:m.rate/100;
    return VisualTheme.heatStyle(q);
}
const labelOf=(e,i)=>String(i+1).padStart(2,'0')+' · '+e.name;
function heatmap(ctx){
    const {students,exams,grid,means,options:o}=ctx;
    const header=exams.map((e,i)=>button('exam',`<span>${H(e.date.slice(5))}</span><b>${H(o.showNames?labelOf(e,i):String(i+1).padStart(2,'0'))}</b>`,e.id,'iv-heat-head',`data-viz="${H(e.name)}" data-note="${H(e.date)}"`));
    const rows=orderOf(ctx).map(i=>{
        const s=students[i];
        return `<tr><th>${studentLink(s)}<span>${H(s.competitionClass||s.grade||'')}</span></th><td>${means[i].n}</td><td>${fmt(means[i].mean)}</td>${grid[i].map((r,j)=>{
            if(!r)return '<td class="iv-gap">·</td>';
            const t=[s.name,exams[j].name,exams[j].date,'考试时届别 '+(r.grade||'待补'),sourceNames[r.gradeSource],
                '原始分 '+fmt(r.raw,2),'名次 '+r.rank,'得分率 '+fmt(r.rate)+'%','T 值 '+fmt(r.t),'百分等级 '+fmt(r.percentile)].filter(Boolean).join(' · ');
            return `<td style="${heatColor(r,o.metric)}"><button type="button" data-iv="exam" data-id="${H(exams[j].id)}" data-student="${H(s.id)}" data-viz="${H(s.name)}" data-note="${H(exams[j].name)}" data-stat="${H(markLabel(o.metric,r[o.metric]))}" aria-label="${H(t)}">${fmt(r[o.metric],o.metric==='raw'?2:1)}</button></td>`;
        }).join('')}</tr>`;
    }).join('');
    const tone=o.metric==='rank'?'百分等级':o.metric==='raw'?'得分率':metricNames[o.metric];
    return card('考试明细',`<div class="iv-legend"><span>${tone}</span>低<i aria-hidden="true"><b></b><b></b><b></b><b></b><b></b></i>高<span class="iv-gap">·</span>空缺</div>`+
        scroll(`<table data-iv-chart="成绩热图" class="iv-matrix ${o.showNames?'':'iv-compact'}"><thead><tr><th>学生</th><th>场次</th><th>平均 T</th>${header.map(t=>'<th>'+t+'</th>').join('')}</tr></thead><tbody>${rows}</tbody></table>`,'iv-heat'),
        `<div class="iv-tools">${select('sort',sortNames,o.sort,'热图排序')}${button('names',o.showNames?'精简列名':'显示考试名')}</div>`);
}
const svg=(title,w,h,body)=>`<svg data-iv-chart="${H(title)}" role="group" aria-label="${H(title)}" xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="font-family:Inter,Microsoft YaHei,sans-serif;font-size:13px">${body}</svg>`;
const txt=(x,y,t,anchor='middle',extra='')=>`<text fill="currentColor" x="${x}" y="${y}" text-anchor="${anchor}" ${extra}>${H(t)}</text>`;
const line=(x,y,a,b,extra='')=>`<line x1="${x}" y1="${y}" x2="${a}" y2="${b}" stroke="currentColor" opacity=".15" ${extra}/>`;
const link=(action,id,title,content,stat='',note='',cls='',tabindex=0)=>`<g class="${cls}" role="button" tabindex="${tabindex}" data-viz="${H(title)}" data-stat="${H(stat)}" data-note="${H(note)}" aria-label="${H([title,note,stat].filter(Boolean).join(' · '))}" data-iv="${action}" data-id="${H(id)}">${content}</g>`;
const shorten=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s;
function comparisons(ctx){
    const {grid,exams,options:o}=ctx;
    const metric=o.metric;
    const columns=exams.map((e,j)=>{
        const vals=grid.map(r=>r[j]?.[metric]).filter(Number.isFinite);
        return {e,vals,...stats(vals)};
    });
    const series=new Map([['全部学生',[]]]);
    for(let j=0;j<exams.length;j++){
        const groups=new Map();
        grid.forEach((row,i)=>{
            const m=row[j],s=ctx.students[i];if(!m||!Number.isFinite(m[metric]))return;
            const key=o.seriesBy==='grade'?m.grade:o.seriesBy==='administrativeClass'?s.administrativeClass:m.group;
            const group=key||'待补班组';
            if(!groups.has(group))groups.set(group,[]);
            groups.get(group).push(m[metric]);
        });
        series.get('全部学生')[j]={avg:columns[j].mean,n:columns[j].n};
        for(const [key,vals] of groups){
            const label=key==='全部学生'?'班组 · '+key:key;
            if(!series.has(label))series.set(label,[]);
            series.get(label)[j]={avg:mean(vals),n:vals.length};
        }
    }
    const groups=[...series].map(([label,values],i)=>({label,values,color:colors[i%colors.length],n:sum(values.filter(Boolean).map(p=>p.n))}));
    const lo=metric==='t'?Math.min(20,...columns.map(c=>Math.floor(c.min/10)*10)):0;
    const hi=metric==='t'?Math.max(80,...columns.map(c=>Math.ceil(c.max/10)*10)):metric==='raw'?Math.max(1,...exams.map(e=>e.totalScore),...columns.map(c=>c.max)):
        metric==='rank'?Math.max(1,...exams.map(e=>e.byStudent.size)):100;
    return {columns,groups,lo,hi};
}
function ridge(ctx,compare){
    return StudentCharts.ridge(compare.columns,compare.lo,compare.hi,'成绩分布山峦图 · '+metricNames[ctx.options.metric],'insights');
}
function trend(ctx,compare,screen=false){
    const {lo,hi,groups,columns}=compare,metric=ctx.options.metric;
    const split=groups.length>1&&(ctx.options.facet??(groups.length>4||columns.length>20));
    const rows=split?groups.length:1,plotHeight=split?86:210;
    const left=split?182:74,top=22,gap=28,w=Math.max(948,left+32+columns.length*10),right=w-44;
    const h=top+rows*(plotHeight+gap)+6,dx=(right-left)/Math.max(1,columns.length-1);
    const x=i=>columns.length===1?(right+left)/2:left+dx*i;
    const y=(v,k)=>top+(split?k:0)*(plotHeight+gap)+plotHeight*(metric==='rank'?v-lo:hi-v)/(hi-lo);
    const ticks=split?2:4;
    let body='';
    const traces=[];
    for(let j=0;j<rows;j++)for(let i=0;i<=ticks;i++){
        const v=lo+i*(hi-lo)/ticks,Y=y(v,j);
        body+=line(left,Y,right,Y,'class="iv-guide"')+txt(left-12,Y+5,fmt(v),'end');
    }
    const sameYear=columns[0].e.date.slice(0,4)===columns.at(-1).e.date.slice(0,4);
    const every=Math.ceil((sameYear?62:84)/dx);
    const indices=seq(1+Math.floor((columns.length-1)/every));
    for(const i of indices){
        const j=Math.round(i*(columns.length-1)/Math.max(1,indices.length-1));
        const e=columns[j].e;
        body+=link('exam',e.id,e.name,txt(x(j),h-8,e.date.slice(sameYear?5:2)),'',e.date,'',-1);
    }
    // One ruler per exam lets dense series share a wide pointer target.
    const rulers=screen?columns.map(({e,mean,n},j)=>{
        const X=x(j),a=j?X-dx/2:left-6,b=j===columns.length-1?right+6:X+dx/2;
        const stats=groups.slice(1,5).flatMap(g=>g.values[j]?[g.label+' '+fmt(g.values[j].avg)]:[]);
        return `<g data-iv="exam" data-id="${H(e.id)}" data-viz="${H(e.name)}" data-note="${H(stats.join(' · '))}" data-stat="均值 ${fmt(mean)}${metric==='rate'?'%':''} · ${n} 人">
            <rect x="${a}" y="9" width="${b-a}" height="${h-32}" fill="transparent"/>
            <path d="M${X} 10V${h-27}" class="iv-ruler" stroke-dasharray="3 4"/></g>`;
    }).join(''):'';
    for(const [k,{label,color,values}] of groups.entries()){
        let trace='',dots='';
        const pattern=split?'':['','7 5','2 4','10 4 2 4'][k%4];
        if(split)body+=txt(4,y((hi+lo)/2,k)+4,shorten(label,8),'start','class="sc-name"');
        for(const [j,p] of values.entries()){
            if(!p)continue;
            const X=+x(j).toFixed(2),Y=+y(p.avg,k).toFixed(2),e=columns[j].e;
            trace+=(values[j-1]?'L':'M')+X+' '+Y;
            const radius=dx>=34||!values[j-1]||!values[j+1]?4:0;
            const detail=metric==='rate'?'平均得分率 '+fmt(p.avg)+'%':'平均 '+metricNames[metric]+' '+fmt(p.avg);
            dots+=link('exam',e.id,e.name,`<circle cx="${X}" cy="${Y}" class="iv-node" r="${radius}" fill="${color}"/><circle cx="${X}" cy="${Y}" r="8" fill="transparent" class="iv-target"/>`,
                detail,label+' · '+p.n+' 人','iv-course-point',k||j?-1:0);
        }
        traces.push(`<g class="iv-course" data-series="${k}"><path class="iv-course-line" d="${trace}" fill="none" stroke="${color}" stroke-width="${split||!k?2.8:2.2}" stroke-dasharray="${pattern||'none'}"/>${dots}</g>`);
    }
    const legends=groups.map((g,k)=>{
        const dash=['','7 5','2 4','10 4 2 4'][k%4]||'none';
        const mark=`<path d="M1 8H29" stroke="${g.color}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${dash}"/>`;
        return screen?`<button type="button" data-course="${k}" aria-pressed="false" aria-label="突出显示${H(g.label)}"><svg width="30" height="16" aria-hidden="true">${mark}</svg>${H(g.label)}</button>`:
            `<g transform="translate(${20+(k%5)*185} ${h+8+Math.floor(k/5)*26})">${mark}${txt(36,13,shorten(g.label,10),'start','class="sc-name"')}</g>`;
    }).join('');
    const caption=!screen&&!split?legends:'';
    const chart=svg('群组趋势',w,h+(caption?Math.ceil(groups.length/5)*26+12:0),body+rulers+traces.reverse().join('')+caption);
    if(!screen)return chart;
    return (split?'':`<div class="iv-course-key" role="group" aria-label="突出显示曲线">${legends}</div>`)+scroll(chart,'iv-trend');
}
function focusCourse(key){
    const card=key.closest('.iv-card'),was=key.getAttribute('aria-pressed')==='true';
    card.querySelectorAll('[data-course]').forEach(el=>el.setAttribute('aria-pressed',String(el===key&&!was)));
    const plot=card.querySelector('.iv-trend svg');
    for(const path of plot.querySelectorAll('.iv-course')){
        const active=was||path.dataset.series===key.dataset.course;
        path.classList.toggle('iv-dim',!active);
        if(!active)path.setAttribute('aria-hidden','true');else path.removeAttribute('aria-hidden');
    }
    plot.querySelector('[tabindex="0"]')?.setAttribute('tabindex','-1');
    const activeLine=Array.from(plot.querySelectorAll('.iv-course:not(.iv-dim)')).at(-1);
    activeLine?.querySelector('.iv-course-point')?.setAttribute('tabindex','0');
}
const summaryHeaders=['序号','考试','日期','试卷编号','满分','人数','均值','中位数','标准差','四分位数 Q1','四分位数 Q3','最低值','最高值'];
function summaryRows(cmp,links=false){
    return cmp.columns.map(({e,n,mean,median,std,q1,q3,min,max},j)=>[
        j+1,links?examLink(e):e.name,e.date,links?paperLink(e):nameOf(e),e.totalScore,n,...[mean,median,std,q1,q3,min,max].map(n=>links?fmt(n,2):n)]);
}
function compareView(ctx){
    const cmp=comparisons(ctx),name=metricNames[ctx.options.metric];
    const split=ctx.options.facet??(cmp.groups.length>4||cmp.columns.length>20);
    const mode=cmp.groups.length>1?chips('facet',{split:'分行',overlay:'叠加'},split?'split':'overlay'):'';
    return card('群组趋势 · '+name,trend(ctx,cmp,true),'<div class="iv-tools">'+mode+select('seriesBy',{competitionClass:'竞赛班',grade:'考试时届别',administrativeClass:'行政班'},ctx.options.seriesBy,'比较分组')+'</div>')+
        card('成绩分布山峦图 · '+name,scroll(ridge(ctx,cmp),'iv-ridge'))+
        card('考试统计摘要 · '+name,scroll(table(summaryHeaders,summaryRows(cmp,true))));
}
function scatter(ctx,mode){
    const {fit,exams,students,means,options:o}=ctx, p=mode==='pca';
    if(!fit)return empty('计算中…');
    const points=p?fit.pca?.scores:fit.umap;
    if(!points?.length)return empty('分析条件 · 至少 2 名学生和 2 场成绩有变化的考试');
    const w=640,h=428,L=58,R=616,T=22,B=380;
    const groups=uniq(students.map(s=>s[o.group]||'待补'));
    const c=groups.map((name,i)=>({name,color:colors[i%colors.length]}));
    const width=148,per=4;
    const range=i=>Math.max(.01,...points.map(row=>Math.abs(row[i])))*1.17;
    const a=range(0),b=range(1);
    const x=v=>L+(v/a+1)*(R-L)/2,y=v=>B-(v/b+1)*(B-T)/2;
    let body='';
    for(const t of [-.8,-.4,0,.4,.8]){
        body+=line(x(a*t),T,x(a*t),B)+line(L,y(b*t),R,y(b*t));
        body+=txt(x(a*t),B+18,fmt(a*t,2))+txt(L-8,y(b*t)+4,fmt(b*t,2),'end');
    }
    body+=txt((L+R)/2,B+39,p?'PC1 · '+fmt(fit.pca.explained[0])+'%':'UMAP 1')+txt(14,(T+B)/2,p?'PC2 · '+fmt(fit.pca.explained[1])+'%':'UMAP 2','middle',`transform="rotate(-90 14 ${(T+B)/2})"`);
    // Place labels around both score points and loading endpoints.
    const used=points.map(([u,v])=>[x(u)-6,y(v)-6,12,12]);
    function place(X,Y,text,limit=75){
        const width=Math.min(90,String(text).length*12+5);
        for(let r=7;r<=limit;r+=9){
            for(const angle of [0,Math.PI,-.8,.8,-2.34,2.34,-1.57,1.57]){
                const cx=X+Math.cos(angle)*(r+width/2),cy=Y+Math.sin(angle)*(r+7);
                const left=cx-width/2,top=cy-8;
                if(left<L||left+width>R+18||top<T-8||top+16>B)continue;
                if(used.some(([u,v,w,h])=>left<u+w&&left+width>u&&top<v+h&&top+16>v))continue;
                used.push([left,top,width,16]);
                const leader=r>14?line(X,Y,cx,cy):'';
                return leader+txt(cx,cy+4,text,'middle','font-weight="600"');
            }
        }
        return '';
    }
    if(p){
        const candidates=fit.pca.loads.map(([v,z],i)=>({v,z,i})).sort((u,r)=>Math.hypot(r.v,r.z)-Math.hypot(u.v,u.z)).slice(0,18);
        for(const {v,z,i} of candidates){
            const X=x(a*v*.78),Y=y(b*z*.78),angle=Math.atan2(Y-y(0),X-x(0))*180/Math.PI;
            if(Math.hypot(X-x(0),Y-y(0))<6)continue;
            const col='var(--viz-1)';
            let item=`<line stroke="${col}" stroke-width="1.5" x1="${x(0)}" y1="${y(0)}" x2="${X}" y2="${Y}"/><path d="M0,0 l-8,-4 v8 Z" fill="${col}" transform="translate(${X} ${Y}) rotate(${angle})"/>`;
            item+=place(X,Y,i+1);
            body+=link('exam',exams[i].id,labelOf(exams[i],i),item);
        }
    }
    for(const [i,[u,v]] of points.entries()){
        const s=students[i],X=x(u),Y=y(v),group=s[o.group]||'待补',col=c[groups.indexOf(group)].color;
        let point=`<circle cx="${X}" cy="${Y}" fill="${col}" fill-opacity=".8" stroke="var(--camp-surface)" r="5.2"/>`;
        if(o.labels)point+=place(X,Y,shorten(s.name,5),34);
        body+=link('student',s.id,s.name,point,'平均 T '+fmt(means[i].mean),group+' · '+means[i].n+' 场','iv-map-point',i?-1:0);
    }
    for(const [i,g] of c.entries()){
        const X=44+i%per*width,Y=h+16+Math.floor(i/per)*23;
        body+=`<circle cx="${X}" cy="${Y}" r="5" fill="${g.color}"/>`+txt(X+11,Y+4,shorten(g.name,10),'start');
    }
    return svg(p?'PCA 双标图':'近似 UMAP',w,h+Math.ceil(groups.length/per)*23+9,body);
}
function mapView(ctx){
    return `<div class="iv-map-tools"><div class="iv-tools">${select('group',{competitionClass:'竞赛班着色',grade:'当前届别着色',administrativeClass:'行政班着色'},ctx.options.group,'散点分组')}${button('labels',ctx.options.labels?'隐藏姓名':'显示姓名')}</div></div>
      <div class="iv-pair">${card('PCA 双标图',scatter(ctx,'pca'),ctx.exams.length>18?'<span>载荷前 18 场</span>':'')}${card('近似 UMAP',scatter(ctx,'umap'))}</div>`+
      (ctx.fit?.pca?card('考试载荷',scroll(table(['序号','考试','日期','试卷编号','PC1','PC2'],ctx.exams.map((e,i)=>[i+1,examLink(e),e.date,paperLink(e),...ctx.fit.pca.loads[i].map(x=>fmt(x,3))])))):'');
}
function spark(rows){
    const x=i=>8+27*i,y=r=>Math.max(3,Math.min(39,21-(r.t-50)*.65));
    return `<svg width="152" height="42" viewBox="0 0 152 42" class="iv-spark" style="color:var(--viz-0)">${line(0,21,152,21)}<polyline stroke="currentColor" fill="none" stroke-width="2" points="${rows.map((r,i)=>x(i)+','+y(r)).join(' ')}"/>${rows.map((r,i)=>link('exam',r.exam.id,r.exam.name,`<circle cx="${x(i)}" cy="${y(r)}" r="4" fill="currentColor"/>`,'T 值 '+fmt(r.t))).join('')}</svg>`;
}
function filteredSignals(ctx){
    return signals(ctx).filter(r=>ctx.options.signalType==='all'||r.tags.includes(ctx.options.signalType));
}
function signalView(ctx){
    const o=ctx.options,{start,end}=signalWindow(ctx);
    const rows=filteredSignals(ctx);
    const tools=`<div class="iv-tools iv-signal-tools">${select('signalAnchor',anchorNames,o.signalAnchor,'信号时间范围')}
        <div class="iv-dates"><input type="date" data-iv-select="signalStart" value="${H(start)}" aria-label="信号起始日期">至<input type="date" data-iv-select="signalEnd" value="${H(end)}" aria-label="信号截止日期"></div>
        ${button('active',o.signalActive?'在读学生':'全部状态')}${select('signalType',{all:'全部信号',...signedLabels},o.signalType,'信号类型')}${select('signalOrder',{priority:'优先级',up:'升幅',down:'降幅',vol:'波动'},o.signalOrder,'信号排序')}</div>`;
    return card('近期信号 · '+rows.length+' 人',rows.length?scroll(table(['学生','班组','信号','近 6 场 T 值','比较场数','T 值变化','百分等级变化','T 值标准差','最近考试'],
        rows.map(r=>[studentLink(r.s),H(r.s.competitionClass||r.s.grade),r.tags.map(t=>`<span class="iv-badge iv-${t}">${signedLabels[t]}</span>`).join(' '),
            spark(r.recent),r.k+' 对 '+r.k,signed(r.dt),signed(r.dp),fmt(r.sd),examLink(r.latest.exam)]))):empty('近期信号 0 条'),tools);
}
function capture(){
    if(!state)return null;
    const positions=[...root().querySelectorAll('.iv-scroll')].map(t=>[t.scrollLeft,t.scrollTop]);
    return {...state,positions};
}
function kpi(label,value,iconName,act,id){
    return button(act,icon(iconName)+`<span>${label}</span><b>${value}</b>`,id,'iv-kpi');
}
function refresh(ctx=current){
    if(!ctx||ctx!==current)return;
    const o=ctx.options, host=root();
    const title=ctx.exams.length?ctx.exams[0].date+' — '+ctx.latest:'学情分析';
    const alerts=filteredSignals(ctx);
    const choices=[['','全部场次'],[2,'至少 2 场'],[3,'至少 3 场'],[5,'至少 5 场'],[10,'至少 10 场']].map(([v,t])=>[String(v||1),v?t:'至少 1 场']);
    const linked=uniq(ctx.exams.filter(e=>e.paperState==='current').map(e=>e.paperKey));
    const buttons=`<div class="iv-tools">${linked.length?button('topics','考点分析 · '+linked.length+' 卷'):''}${button('pick',icon('sliders')+' 选择成绩与学生','','iv-main')}${button('export',icon('arrow-up-from-bracket')+' 导出','','',ctx.fit?'':'disabled')}</div>`;
    const context=`<div class="iv-head iv-top"><div><h2>${H(title)}</h2></div>${buttons}</div>`;
    const kpis=`<div class="iv-kpis">${kpi('考试',ctx.exams.length+' 场','file-lines','pick','exams')}${kpi('学生',ctx.students.length+' 人','user-group','pick','students')}${kpi('成绩',ctx.n.toLocaleString()+' 条','chart-column','tab','compare')}${kpi('近期信号',alerts.length+' 人','wave-square','tab','signal')}</div>`;
    const toolbar=`<div class="iv-head iv-tabs">${chips('tab',tabNames,o.tab)}<div class="iv-tools">${['heat','compare'].includes(o.tab)?select('metric',metricNames,o.metric,'分析指标'):''}${select('minCount',Object.fromEntries(choices),String(o.minCount),'个人成绩场次')}</div></div>`;
    const focused=host.contains(document.activeElement)?document.activeElement:null, selectKey=focused?.dataset.ivSelect;
    const trigger=focused?.dataset.iv;
    const previous=host.querySelector('.iv-heat');
    const positions=previous&&[previous.scrollTop,previous.scrollLeft];
    const point=focused?.closest('.iv-heat')&&focused.dataset.student?focused.dataset:null;
    host.innerHTML=context+kpis+toolbar+`<div class="iv-content">${ctx.n?({heat:heatmap,compare:compareView,map:mapView,signal:signalView})[o.tab](ctx):empty('所选范围内有效成绩 0 条')}</div>`;
    const heat=host.querySelector('.iv-heat');
    if(heat){
        if(positions){[heat.scrollTop,heat.scrollLeft]=positions;}
        const cells=[...heat.querySelectorAll('td button')];
        const first=(point&&cells.find(n=>n.dataset.student===point.student&&n.dataset.id===point.id))||cells[0];
        cells.forEach(el=>el.tabIndex=el===first?0:-1);
        if(point)first?.focus({preventScroll:true});
    }
    if(selectKey)host.querySelector('[data-iv-select="'+selectKey+'"]')?.focus({preventScroll:true});
    if(trigger==='facet')host.querySelector('[data-iv=facet][aria-pressed=true]')?.focus({preventScroll:true});
    if(trigger==='tab')host.querySelector('.iv-tabs [aria-pressed=true]')?.focus({preventScroll:true});
    if(['active','names','labels'].includes(trigger))host.querySelector('[data-iv="'+trigger+'"]')?.focus({preventScroll:true});
}
function heatFocus(event){
    const cell=event.target.closest('.iv-matrix td button');
    if(!cell)return;
    const table=cell.closest('table');
    const row=cell.closest('tr').cells[0], lastRow=table.querySelector('tbody th.iv-current');
    if(lastRow!==row){lastRow?.classList.remove('iv-current');row.classList.add('iv-current');}
    const old=table.querySelector('thead th.iv-current');
    const col=table.tHead.rows[0].cells[cell.parentElement.cellIndex];
    if(old!==col){old?.classList.remove('iv-current');col.classList.add('iv-current');}
    if(event.type==='focusin'){
        const last=table.querySelector('td button[tabindex="0"]');
        if(last)last.tabIndex=-1;
        cell.tabIndex=0;
    }
}
function releaseHeat(event){
    const heat=event.target.closest('.iv-matrix');
    if(!heat||event.relatedTarget?.closest?.('.iv-matrix td button'))return;
    heat.querySelectorAll('th.iv-current').forEach(el=>el.classList.remove('iv-current'));
    if(event.type==='pointerout'&&heat.contains(document.activeElement))heatFocus({target:document.activeElement});
}
function heatKey(event){
    const cell=event.target.closest('.iv-matrix td button');
    if(!cell||event.altKey||event.ctrlKey||event.metaKey)return;
    const step={ArrowLeft:[0,-1],ArrowRight:[0,1],ArrowUp:[-1,0],ArrowDown:[1,0]}[event.key];
    if(!step)return;
    event.preventDefault();
    const [dy,dx]=step, row=cell.closest('tr'), rows=row.parentElement.rows;
    let y=row.sectionRowIndex+dy,x=cell.parentElement.cellIndex+dx;
    while(x>=3&&rows[y]?.cells[x]){
        const next=rows[y].cells[x].querySelector('button');
        if(next){next.focus({preventScroll:true});next.scrollIntoView({block:'nearest',inline:'nearest'});break;}
        y+=dy;x+=dx;
    }
}
function recalculate(positions=[]){
    const ctx=current=subset(state),saved=generation;
    if(worker){worker.terminate();worker=null;}
    const finalize=fit=>{
        if(ctx!==current||saved!==generation)return;
        ctx.fit=fit;
        if(selection?.dialog?.open){selection.refresh=true;return;}
        refresh(ctx);
        if(positions.length)root().querySelectorAll('.iv-scroll').forEach((t,i)=>{if(positions[i]){t.scrollLeft=positions[i][0];t.scrollTop=positions[i][1];}});
    };
    if(ctx.students.length>50&&typeof Worker!=='undefined'){
        try{
            const task=worker=new Worker('/static/js/insights.js');
            task.onmessage=e=>{if(worker!==task)return;task.terminate();worker=null;finalize(e.data);};
            task.onerror=()=>{if(worker!==task)return;task.terminate();worker=null;finalize(model(ctx.matrix));};
            task.postMessage(ctx.matrix);
            refresh(ctx);return;
        }catch{}
    }
    finalize(model(ctx.matrix));
}
function choose(){
    const dialog=document.createElement('dialog');
    dialog.id='iv-dialog';
    const requestedExams=new Set(state.examIds),requestedStudents=state.studentIds&&new Set(state.studentIds);
    const exams=new Set(data.exams.filter(e=>requestedExams.has(e.id)).map(e=>e.id));
    const students=new Set(data.students.filter(s=>!requestedStudents||requestedStudents.has(s.id)).map(s=>s.id));
    selection={dialog,exams,students};
    const option=(list,title,key)=>select(key,Object.fromEntries([['',title],...uniq(list).map(v=>[v,v])]),'',title);
    const tools=kind=>`<div class="iv-tools">${button('only','仅选筛选结果',kind)}${button('include','全选',kind)}${button('exclude','取消全选',kind)}${button('clear','清空',kind)}</div>`;
    const quick=[['5','近 5 场'],['10','近 10 场'],['20','近 20 场'],['month','近 31 天'],['quarter','近一季']];
    const years=uniq(data.exams.map(e=>e.date.slice(0,4)));
    const controls=`<section><div class="iv-head"><h3>考试</h3>${tools('exams')}</div>
        <input type="search" data-key="searchExam" placeholder="考试名称、编号或竞赛班" aria-label="搜索考试">
        <div class="iv-tools">${option(years,'全部年份','year')}${option(data.exams.map(nameOf),'全部试卷','paper')}</div>
        <div class="iv-tools"><input type="date" data-key="start" aria-label="考试起始日期">至<input type="date" data-key="end" aria-label="考试结束日期"></div>
        <div class="iv-tools">${quick.map(([id,t])=>button('quick',t,id)).join('')}</div>
        <div id="ivLinkedPapers"></div>
        <div class="iv-checks" data-list="exams"></div></section>
        <section><div class="iv-head"><h3>学生</h3>${tools('students')}</div>
        <input type="search" data-key="searchStudent" placeholder="姓名、学号、届别或班级" aria-label="搜索学生">
        <div class="iv-tools">${option(data.students.map(s=>s.grade),'全部届别','grade')}${option(data.students.map(s=>s.competitionClass),'全部竞赛班','group')}</div>
        <div class="iv-tools">${option(data.students.map(s=>s.administrativeClass),'全部行政班','class')}${select('status',{'':'全部状态',active:'在读',inactive:'退赛'},'','学生状态')}</div>
        <label class="iv-check"><input type="checkbox" data-key="only">只看已选学生</label>
        <div class="iv-checks" data-list="students"></div></section>`;
    dialog.innerHTML=`<div class="iv-head"><h2>选择成绩与学生</h2>${button('close',icon('xmark'),'','','aria-label="关闭"')}</div><div class="iv-picker">${controls}</div><div class="iv-head"><strong id="ivPicked"></strong><div class="iv-tools">${button('close','取消')}${button('apply','应用','','iv-main')}</div></div>`;
    root().append(dialog);
    const f=k=>dialog.querySelector('[data-key="'+k+'"],[data-iv-select="'+k+'"]');
    const value=k=>f(k).value;
    const list=(key,rows,describe,changed)=>{
        const pane=dialog.querySelector('[data-list="'+key+'"]');
        const previous=selection[key+'Rows'];
        selection[key+'Rows']=rows;
        const selected=selection[key];
        const count=rows.reduce((n,row)=>n+selected.has(row.id),0);
        const action=name=>dialog.querySelector('[data-iv="'+name+'"][data-id="'+key+'"]');
        action('only').disabled=!rows.length;
        action('include').disabled=count===rows.length;
        action('exclude').disabled=!count;
        action('clear').disabled=!selected.size;
        // Keep focused inputs in place while toggling. The student summaries
        // also depend on the set of exams, so regenerate those on exam changes.
        if((key==='exams'||changed==='students') && previous?.length===rows.length
            && rows.every((row,i)=>row.id===previous[i].id)){
            for(const input of pane.querySelectorAll('[data-check]'))input.checked=selected.has(input.value);
            return;
        }
        const pos=pane.scrollTop;
        pane.innerHTML=rows.map(r=>`<label><input type="checkbox" data-check="${key}" value="${H(r.id)}" ${selection[key].has(r.id)?'checked':''}><span>${describe(r)}</span></label>`).join('')||empty('匹配 0 条');
        pane.scrollTop=pos;
    };
    let linked;
    const update=(changed)=>{
        const eWords=tokens(value('searchExam')),sWords=tokens(value('searchStudent'));
        const examRows=data.exams.filter(e=>(!linked || (e.paperState==='current' && linked.has(e.paperKey))) &&
            (!value('year')||e.date.startsWith(value('year')))&&(!value('paper')||nameOf(e)===value('paper'))&&
            (!value('start')||e.date>=value('start'))&&(!value('end')||e.date<=value('end'))&&match([e.name,e.date,nameOf(e),e.paperType,Campus.examCode(e),...e.groups,...e.grades],eWords)).reverse();
        const eligible=new Map();
        for(const e of data.exams)if(exams.has(e.id))for(const id of e.byStudent.keys())eligible.set(id,(eligible.get(id)||0)+1);
        if(!students.size)f('only').checked=false;
        const studentRows=data.students.filter(s=>eligible.has(s.id)&&(!f('only').checked||students.has(s.id))&&
            (!value('grade')||s.grade===value('grade'))&&(!value('group')||s.competitionClass===value('group'))&&(!value('class')||s.administrativeClass===value('class'))&&
            (!value('status')||(value('status')==='active')===!!s.isActive)&&match([s.name,s.studentNo,s.grade,s.competitionClass,s.administrativeClass],sWords));
        list('exams',examRows,e=>`<b>${H(e.name)}</b><span>${H(e.date)} · ${H(nameOf(e))} · ${e.byStudent.size} 人</span>`);
        list('students',studentRows,s=>`<b>${H(s.name)}</b><span>${H([s.grade,s.competitionClass,s.studentNo].filter(Boolean).join(' · '))} · ${eligible.get(s.id)} 场</span>`,changed);
        const n=[...eligible.keys()].filter(id=>students.has(id)).length;
        dialog.querySelector('#ivPicked').textContent=exams.size+' 场 · '+n+' 人';
        dialog.querySelector('[data-iv=apply]').disabled=!exams.size||!n;
    };
    window.BioSources?.examFilter?.(dialog.querySelector('#ivLinkedPapers'),data.exams,keys=>{
        linked=keys && new Set(keys);
        update();
    });
    dialog.oninput=e=>{if(!e.target.dataset.check && !e.target.closest('#ivLinkedPapers'))update();};
    dialog.onchange=e=>{
        if(e.target.closest('#ivLinkedPapers'))return;
        const {check}=e.target.dataset;
        if(check){
            const key=e.target.value;
            if(e.target.checked)selection[check].add(key);else selection[check].delete(key);
        }
        update(check);
    };
    dialog.onclick=e=>{
        e.stopPropagation();
        const btn=e.target.closest('[data-iv]');if(!btn)return;
        const {iv:action,id}=btn.dataset;
        if(action==='close'){dialog.close();return;}
        if(action==='apply'){
            state.examIds=[...exams];state.studentIds=students.size===data.students.length?null:[...students];
            state.minCount=1;
            dialog.close();recalculate();return;
        }
        if(action==='quick'){
            const candidates=selection.examsRows;
            const last=today();
            const chosen=+id?candidates.slice(0,+id):candidates.filter(e=>e.date<=last&&e.date>=shift(last,id==='month'?30:92));
            if(chosen.length){exams.clear();chosen.forEach(e=>exams.add(e.id));}
        }else if(action==='only'){
            selection[id].clear();selection[id+'Rows'].forEach(row=>selection[id].add(row.id));
        }else if(action==='clear')selection[id].clear();
        else for(const row of selection[id+'Rows'])selection[id][action==='include'?'add':'delete'](row.id);
        update();
    };
    dialog.onclose=()=>{
        const redraw=selection?.dialog===dialog&&selection.refresh&&dialog.isConnected;
        dialog.remove();
        if(selection?.dialog===dialog)selection=null;
        if(redraw)refresh();
    };
    update();dialog.showModal();
}
function eventClick(e){
    const key=e.target.closest('[data-course]');
    if(key)return focusCourse(key);
    const btn=e.target.closest('[data-iv]');if(!btn)return;
    const {iv,id}=btn.dataset;
    if(iv==='student')return Campus.student(id);
    if(iv==='exam')return btn.dataset.student?Campus.mark(id,btn.dataset.student):Campus.results(id);
    if(iv==='paper')return Campus.paper(id);
    if(iv==='export')return window.ExportCenter.open('insights');
    if(iv==='topics')return BioAnalysis.comparePapers(uniq(current.exams.filter(e=>e.paperState==='current').map(e=>e.paperKey)));
    if(iv==='pick')return choose();
    if(iv==='retry')return open();
    if(iv==='facet')state.facet=id==='split';
    if(iv==='tab')state.tab=id;
    if(iv==='active')state.signalActive=!state.signalActive;
    if(iv==='names')state.showNames=!state.showNames;
    if(iv==='labels')state.labels=!state.labels;
    refresh();
}
async function open(args={},view=null){
    const host=root(),g=++generation;
    if(worker){worker.terminate();worker=null;}
    selection?.dialog?.close();
    state=null; current=null;
    host.innerHTML=empty('正在整理成绩…');
    host.onclick=eventClick;
    host.onpointerover=heatFocus;
    host.addEventListener('focusin',heatFocus);
    host.addEventListener('focusout',releaseHeat);
    host.onpointerout=releaseHeat;
    host.onkeydown=e=>{heatKey(e);if(e.target.matches('g[data-iv]')&&['Enter',' '].includes(e.key)){e.preventDefault();eventClick(e);}};
    host.onchange=e=>{
        if(e.target.closest('dialog'))return;
        const key=e.target.dataset.ivSelect;
        if(!key||!state)return;
        if(key==='signalStart'||key==='signalEnd'||(key==='signalAnchor'&&e.target.value==='custom')){
            const {start,end}=signalWindow(current);
            state.signalStart=start;
            state.signalEnd=end;
            state.signalAnchor='custom';
        }
        state[key]=key==='minCount'?+e.target.value:e.target.value;
        if(key==='seriesBy')delete state.facet;
        if(key==='minCount')recalculate();else refresh();
    };
    try{
        const payload=await Campus.api('/api/roster/summary');
        if(g!==generation)return;
        data=indexData(payload);
        state={...initial(args||{}),...(view||{})};
        recalculate(view?.positions);
    }catch(error){
        if(g===generation)host.innerHTML=empty(error.message)+button('retry','重新加载');
    }
}
function exportContext(scope='current'){
    if(!data||!current)return {title:'学情分析',examIds:[],studentIds:[],tables:[],charts:[]};
    const ctx=scope==='all'?subset({...state,examIds:data.exams.map(e=>e.id),studentIds:null,minCount:1}):current;
    if(!ctx.fit)ctx.fit=model(ctx.matrix);
    const {students,exams,fit,options:o}=ctx,cmp=comparisons(ctx),metric=metricNames[o.metric];
    const tables=[],charts=[],order=orderOf(ctx),windowDates=signalWindow(ctx);
    const add=(name,rows)=>tables.push({name,rows});
    const metadata=['学生编号','学号','姓名','当前届别','竞赛班'];
    const who=s=>[s.id,s.studentNo,s.name,s.grade,s.competitionClass];
    add('考试统计 · '+metric,[[...summaryHeaders,'成绩编号'],...summaryRows(cmp).map((row,j)=>[...row,Campus.examCode(exams[j])])]);
    for(const [key,title] of Object.entries(metricNames)){
        add('成绩矩阵 · '+title,[[...metadata,'有效场次','平均 T 值',...exams.map((e,j)=>labelOf(e,j)+' · '+e.date+' · '+Campus.examCode(e))],
            ...order.map(i=>[...who(students[i]),ctx.means[i].n,ctx.means[i].mean,...ctx.grid[i].map(r=>r?.[key]??null)])]);
    }
    add('群组趋势 · '+metric,[['群组','考试','日期','成绩编号','人数','均值'],...cmp.groups.flatMap(g=>g.values.flatMap((p,j)=>p?[[g.label,exams[j].name,exams[j].date,Campus.examCode(exams[j]),p.n,p.avg]]:[]))]);
    add('近期信号',[[...metadata,'信号','比较场数','T 值变化','百分等级变化','T 标准差','最近考试','日期','起始日期','截止日期'],...filteredSignals(ctx).map(r=>[...who(r.s),r.tags.map(t=>signedLabels[t]).join('、'),r.k,r.dt,r.dp,r.sd,r.latest.exam.name,r.latest.exam.date,windowDates.start,windowDates.end])]);
    add('考试届别',[[...metadata,'考试','日期','成绩编号','考试时届别','届别依据','考试班组'],
        ...order.flatMap(i=>ctx.grid[i].flatMap((r,j)=>r?[[...who(students[i]),exams[j].name,exams[j].date,Campus.examCode(exams[j]),r.grade,sourceNames[r.gradeSource]||'',r.group]]:[]))]);
    if(fit.pca){
        add('主成分解释率',[['主成分','解释率（%）'],['PC1',fit.pca.explained[0]],['PC2',fit.pca.explained[1]]]);
        add('考试载荷',[['考试','日期','成绩编号','PC1','PC2'],...fit.pca.loads.map((r,j)=>[exams[j].name,exams[j].date,Campus.examCode(exams[j]),...r])]);
        add('学生投影',[[...metadata,'PC1','PC2','UMAP1','UMAP2'],...order.map(i=>[...who(students[i]),...fit.pca.scores[i],...fit.umap[i]])]);
    }
    const subtitle=`${exams.length} 场 · ${students.length} 人 · ${metric}`;
    if(ctx.n){
        const host=document.createElement('div');
        host.innerHTML=heatmap(ctx)+trend(ctx,cmp)+ridge(ctx,cmp)+scatter(ctx,'pca')+scatter(ctx,'umap');
        for(const node of host.querySelectorAll('[data-iv-chart]')){
            const name=node.dataset.ivChart, caption=/PCA|UMAP/.test(name)?'考试内标准化 T 值 · 个人均值填补空格':subtitle;
            charts.push({name,node,caption,subtitle:caption});
        }
    }
    return {title:'学情分析 · '+subtitle,examIds:exams.map(e=>e.id),studentIds:order.map(i=>students[i].id),tables,charts};
}
window.Insights={open,capture,exportContext};
})();
