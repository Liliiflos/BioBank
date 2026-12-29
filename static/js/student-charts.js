/* Shared chart geometry for study insights and student records. */
(() => {
'use strict';
const h=Campus.esc;
const fmt=v=>Number.isFinite(v)?String(+v.toFixed(1)):'—';
const range=n=>Array.from({length:n},(_,i)=>i);

// Every exam shares the same horizontal scale. Heights are normalized within
// each row, so a sparse exam retains a readable curve.
function ridge(columns,lo,hi,title,mode){
    const insight=mode==='insights';
    const W=988,H=72*columns.length+68,L=263,R=822;
    const x=v=>L+(v-lo)*(R-L)/(hi-lo);
    const label=(u,y,t,a='middle',cls='')=>`<text x="${u}" y="${y}" text-anchor="${a}" class="${cls}">${h(t)}</text>`;
    const steps=(hi-lo)%4===0?4:5;
    let body=label(12,20,'考试','start')+label(890,20,'均值','end')+label(972,20,'中位数','end');
    for(const i of range(steps+1)){
        const v=lo+(hi-lo)*i/steps,at=x(v);
        body+=`<path class="sc-guide" d="M${at} 31V${H-35}"/>`+
            label(at,20,fmt(v))+label(at,H-10,fmt(v));
    }
    for(const [i,{e,vals,mean,median,std}] of columns.entries()){
        const base=91+i*72, bandwidth=Math.max((hi-lo)/64,1.06*std*Math.pow(vals.length,-.2));
        const samples=range(141).map(j=>{
            const s=lo+(hi-lo)*j/140;
            return vals.reduce((sum,v)=>sum+Math.exp(-.5*((v-s)/bandwidth)**2),0);
        });
        const peak=Math.max(1e-12,...samples);
        const curve=samples.map((s,j)=>`${(L+j*(R-L)/140).toFixed(1)},${(base-43*s/peak).toFixed(1)}`).join(' ');
        const name=String(e.name||''),short=name.length>15?name.slice(0,14)+'…':name;
        const note=e.date+' · '+vals.length+' 人',stat='均值 '+fmt(mean)+' · 中位数 '+fmt(median);
        body+=`<g class="sc-ridge-row" tabindex="${i?-1:0}" role="button" ${insight?'data-iv="exam"':'data-r="result"'} data-id="${h(e.id)}"
            data-viz="${h(name)}" data-note="${h(note)}" data-stat="${stat}" aria-label="${h([name,note,stat].join('，'))}">
            <rect class="sc-row-bg" width="${W}" height="68" y="${base-55}" rx="12" fill="transparent"/>
            ${label(12,base-25,short,'start','sc-name')}${label(12,base-3,note,'start')}
            <path class="sc-guide" d="M${L} ${base}H${R}"/>
            <polygon points="${L},${base} ${curve} ${R},${base}" class="sc-area"/>
            <polyline points="${curve}" class="sc-curve"/>
            <path class="sc-mean" d="M${x(mean)} ${base-46}V${base}"/>
            <circle cx="${x(mean)}" cy="${base}" r="4" class="sc-mean-dot"/>
            ${label(890,base-15,fmt(mean),'end','sc-name')}${label(972,base-15,fmt(median),'end','sc-name')}</g>`;
    }
    return `<svg class="sc-ridge" role="group" aria-label="${h(title)}" ${insight?'data-iv-chart="成绩分布山峦图"':''} width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`;
}

// One Tab stop per chart, arrow keys for the next exam or student.
const pointSelector='.sc-ridge-row,.iv-course-point,.iv-map-point,.gb-student-dot';
function moveTo(el){
    const svg=el.ownerSVGElement;
    const prior=svg.querySelector('[tabindex="0"][role="button"]');
    if(prior!==el){prior?.setAttribute('tabindex','-1');el.setAttribute('tabindex','0');}
}
document.addEventListener('focusin',ev=>{
    if(ev.target.matches(pointSelector))moveTo(ev.target);
});
document.addEventListener('keydown',ev=>{
    const mark=ev.target;
    if(!mark.matches(pointSelector)||ev.altKey||ev.metaKey||ev.ctrlKey)return;
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(ev.key))return;
    ev.preventDefault();
    const graph=mark.ownerSVGElement;
    const course=mark.closest('.iv-course');
    const vertical=ev.key==='ArrowUp'||ev.key==='ArrowDown';
    const step=ev.key==='ArrowLeft'||ev.key==='ArrowUp'?-1:1;
    let next;
    if(course&&vertical){
        const rows=Array.from(graph.querySelectorAll('.iv-course:not(.iv-dim)')).reverse();
        const target=rows[rows.indexOf(course)+step];
        next=target?.querySelector('[data-id="'+CSS.escape(mark.dataset.id)+'"]')||target?.querySelector('.iv-course-point');
    }else{
        const marks=(course||graph).querySelectorAll(pointSelector);
        const index=ev.key==='Home'?0:ev.key==='End'?marks.length-1:Array.prototype.indexOf.call(marks,mark)+step;
        next=marks[index];
    }
    if(!next)return;
    next.focus({preventScroll:true});
    next.scrollIntoView({block:'nearest',inline:'nearest'});
});
// Link every visible series to the same exam, including when the pointer
// is between points. Keep the comparison out of SVGs prepared for export.
let probe=null,touchTip=null;
const examMark=el=>el?.closest?.('.iv-trend [data-iv="exam"]');
function clearProbe(){
    if(!probe)return;
    for(const item of probe.marks)item.classList.remove('sc-inspected');
    probe=null;
    touchTip?.remove();
    touchTip=null;
}
function inspect(mark){
    if(probe?.mark===mark)return probe;
    clearProbe();
    const svg=mark.ownerSVGElement;
    const column=Array.from(svg.querySelectorAll('[data-id="'+CSS.escape(mark.dataset.id)+'"]'));
    const marks=column.filter(el=>!el.closest('.iv-dim'));
    for(const item of marks)item.classList.add('sc-inspected');
    const rows=marks.filter(el=>el.matches('.iv-course-point')).reverse();
    const date=marks.find(el=>el.querySelector('text'))?.dataset.note||
        view.querySelector('.sc-ridge-row[data-id="'+CSS.escape(mark.dataset.id)+'"]')?.dataset.note?.split(' · ')[0]||'';
    probe={mark,marks,rows,date};
    return probe;
}
// Shared tooltip layout and bounds come from VisualTheme. Only the values
// below its title change while the user moves along the time axis.
function decorateTip(tip,mark){
    const panel=tip.querySelector('.sc-readings');
    if(panel&&probe?.mark===mark&&panel===probe.panel)return;
    panel?.remove();
    tip.classList.remove('sc-comparison','sc-beside');
    if(!examMark(mark))return;
    const current=inspect(mark),{rows,date}=current;
    if(!rows.length)return;
    const metric=rows[0].dataset.stat.replace(/\s[\d.%+-]+$/,'');
    const details=document.createElement('div');
    details.className='sc-readings';
    const intro=document.createElement('div');
    intro.textContent=[date,metric].filter(Boolean).join(' · ');
    details.append(intro);
    const limit=Math.max(1,Math.min(10,Math.floor((innerHeight-132)/33)));
    const page=rows.slice(0,limit);
    if(rows.includes(mark)&&!page.includes(mark))page[page.length-1]=mark;
    for(const point of page){
        const line=document.createElement('div');
        line.className='sc-reading'+(point===mark?' sc-focused':'');
        line.style.setProperty('--series',point.querySelector('.iv-node').getAttribute('fill'));
        const name=document.createElement('div'),score=document.createElement('b');
        name.textContent=point.dataset.note;
        score.textContent=point.dataset.stat.slice(metric.length).trim();
        line.append(name,score);
        details.append(line);
    }
    if(rows.length>page.length){
        const remaining=document.createElement('div');
        remaining.textContent='另有 '+(rows.length-page.length)+' 组';
        details.append(remaining);
    }
    current.panel=details;
    tip.classList.add('sc-comparison');
    tip.append(details);
    // Place the comparison beside the cursor column, leaving the markers visible.
    const column=marksCenter(current);
    const w=tip.offsetWidth,height=tip.offsetHeight;
    const x=column.x+24+w<=innerWidth-8?column.x+24:column.x-24-w;
    const y=Math.max(8,Math.min(innerHeight-height-8,column.y-height/2));
    if(x>=8){
        tip.style.setProperty('--probe-x',x+'px');
        tip.style.setProperty('--probe-y',y+'px');
        tip.classList.add('sc-beside');
    }
}
function marksCenter(current){
    const row=current.marks.find(el=>el.querySelector('.iv-ruler'));
    const r=(row?.querySelector('.iv-ruler')||current.mark).getBoundingClientRect();
    const bounds=current.mark.getBoundingClientRect();
    const y=bounds.height<=40?bounds.top+bounds.height/2:r.top+r.height/2;
    return {x:r.left+r.width/2,y};
}
const view=document.getElementById('insightsView');
view?.addEventListener('pointerover',ev=>{
    if(ev.pointerType==='touch')return;
    const mark=examMark(ev.target);
    if(mark)inspect(mark);
});
view?.addEventListener('focusin',ev=>{
    const mark=examMark(ev.target);
    if(mark&&mark.matches(':focus-visible'))inspect(mark);
});
for(const type of ['pointerout','focusout'])view?.addEventListener(type,ev=>{
    if(ev.pointerType==='touch')return;
    if(probe?.mark===examMark(ev.target)&&!examMark(ev.relatedTarget))clearProbe();
});
// A tap shows the comparison. A second tap on that exam retains drill-down.
// Scrolling stays native because inspection begins only on a completed tap.
view?.addEventListener('click',ev=>{
    const mark=examMark(ev.target);
    if(!mark||ev.pointerType!=='touch')return;
    const open=touchTip&&probe?.mark.dataset.id===mark.dataset.id;
    clearProbe();
    if(open)return;
    ev.preventDefault();
    ev.stopPropagation();
    inspect(mark);
    touchTip=document.createElement('div');
    touchTip.id='scTouchTip';
    touchTip.setAttribute('role','status');
    const title=document.createElement('strong');
    title.textContent=mark.dataset.viz;
    touchTip.append(title);
    document.body.append(touchTip);
    decorateTip(touchTip,mark);
    const {width,height}=touchTip.getBoundingClientRect();
    const y=ev.clientY>height+32?ev.clientY-height-20:ev.clientY+24;
    touchTip.style.top=Math.max(8,Math.min(y,innerHeight-height-8))+'px';
    touchTip.style.left=Math.max(8,Math.min(ev.clientX-width/2,innerWidth-width-8))+'px';
},true);
window.addEventListener('pointerdown',ev=>{
    if(!touchTip||!examMark(ev.target))clearProbe();
},true);
document.addEventListener('keydown',ev=>{if(ev.key==='Escape'||touchTip)clearProbe();});
for(const type of ['resize','scroll','blur'])window.addEventListener(type,clearProbe,{capture:true,passive:true});
window.StudentCharts={ridge,decorateTip};
})();
