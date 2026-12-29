(() => {
    'use strict';
    const root = () => document.getElementById('rosterView');
    const state = { tab:'students', id:'', query:'', gradeSet:new Set(), gradeBasis:'current', group:'', status:'', awardYear:'', event:'', level:'',
        signal:'', start:'', end:'', metric:'rate', sort:'name', desc:false, page:0, checked:new Set(), size:30,
        awardMode:'events',awardSort:'year',awardDesc:true,awardChecks:new Set(),examSet:null,compareView:'trend',
        lines:new Set(['rate','peerRate','avgRate']),fit:true,trendMode:'',admin:'',comparedPaper:'',heatText:'value',heatSort:'',
        people:[], exams:[], series:new Map(), info:{}, heatPage:0, heatCount:12 };
    let generation = 0, dialog, timer;
    const h = value => String(value ?? '').replace(/[&<>"']/g, x => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
    const date = () => new Date(Date.now()+28800000).toISOString().slice(0,10);
    const num = (x, digits=1) => Number.isFinite(x) ? Number(x.toFixed(digits)).toLocaleString('zh-CN',{maximumFractionDigits:digits}) : '—';
    const pct = x => Number.isFinite(x) ? num(x)+'%' : '—';
    const mean = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : null;
    const std = xs => { const avg=mean(xs); return Math.sqrt(mean(xs.map(x=>(x-avg)**2))); };
    const unique = xs => [...new Set(xs.filter(x=> x!==null && x!==undefined && x!==''))].sort((a,b)=>String(a).localeCompare(String(b),'zh-CN',{numeric:true}));
    const icon = name => name ? '<i aria-hidden="true" class="fa-solid fa-'+name+'"></i>' : '';
    const button = (label, op, id='', variant='', ico='', more='') =>
        '<button type="button" data-r="'+op+'" data-id="'+h(id)+'" class="rp-btn '+variant+'" '+more+'>'+icon(ico)+label+'</button>';
    const field = (key,label,value='',type='text',extra='') => '<label>'+h(label)+'<input name="'+key+'" type="'+type+'" value="'+h(value)+'" '+extra+'></label>';
    const options = (values,selected) => values.map(item=>{
        const [val,label]=Array.isArray(item)?item:[item,item];
        return '<option value="'+h(val)+'" '+(String(selected)===String(val)?'selected':'')+'>'+h(label)+'</option>';
    }).join('');
    const filter = (key,title,values) => '<select aria-label="'+title+'" data-filter="'+key+'">'+options([['',title],...values],state[key])+'</select>';
    const choiceNames = {
        'grade-basis':'届别依据', 'award-mode':'获奖统计', metric:'分析指标', 'heat-text':'单元格内容',
        'trend-mode':'趋势布局', tab:'学生档案视图', 'import-kind':'导入内容', mode:'对比范围', 'compare-view':'对比图表'
    };
    const choose = (list, key, value) => {
        const classes = key === 'tab' ? 'rp-switch' : 'rp-switch md-segments';
        return '<div role="group" aria-label="'+h(choiceNames[key]||'显示方式')+'" class="'+classes+'">'+
            list.map(([v,t])=>button(t,key,v,v===value?'is-picked':'','','aria-pressed="'+(v===value)+'"')).join('')+'</div>';
    };
    const empty = (label='暂无记录') => '<div class="rp-empty">'+icon('folder-open')+h(label)+'</div>';
    const current=s=>s.activeGrade||s.grade;
    const gradeNames = () => unique(state.people.map(current));
    const groups = () => unique(state.people.map(s=>s.competitionClass));
    const fmtStudent = s=>button(h(s.name),'student',s.id,'rp-link');
    const fmtExam = x=>button(h(x.name),'result',x.id,'rp-link');
    const fmtPaper = x=>{
        if(!x.paperKey)return h(x.paperType||'—');
        const code=h(window.Campus.paperCode(x.paperKey));
        return x.paperState==='current'?button(code,'paper',x.paperKey,'rp-link'):code+' · 历史版';
    };
    const meters = (label,value,ico,style='') => '<div class="rp-kpi '+style+'">'+icon(ico)+'<span>'+h(label)+'</span><b>'+h(value)+'</b></div>';
    const metrics = [['rate','得分率'],['t','T 值'],['percentile','百分等级']];
    const numeric = (x,metric) => metric==='rate' ? pct(x) : num(x);
    const metricName = k=>metrics.find(([v])=>k===v)?.[1] || '';
    const inDates = x => (!state.start||x.date>=state.start) && (!state.end||x.date<=state.end);
    const range=x=>inDates(x)&&(!state.examSet||state.examSet.has(x.id));
    const dateFilter = () => '<div class="rp-date-range">'+['start','end'].map((k,i)=>'<input aria-label="'+(i?'结束日期':'起始日期')+'" type="date" data-filter="'+k+'" value="'+h(state[k])+'">').join('<span>至</span>')+'</div>';
    const find = id=>state.people.find(s=>s.id===id);
    const history = id=>(state.series.get(id)||[]).filter(range);
    const examsOf = s=>history(s.id).at(-1);
    const normalize = s=>String(s||'').replace(/\s/g,'').toLowerCase();
    const labelGrade=value=>value==='_'?'届别待填':value;
    const gradeMatch=value=>!state.gradeSet.size||state.gradeSet.has(value||'_');
    const gradeView=s=>state.gradeBasis==='profile'?s.grade:current(s);
    function gradeButton(){
        const selected=[...state.gradeSet].map(labelGrade);
        const base=state.tab==='awards'?'获奖届别':state.gradeBasis==='profile'?'录入届别':'全部届别';
        const name=selected.length?(selected.length>2?selected.length+' 个届别':selected.join('、')):base;
        return button(h(name),'grade-filter','',selected.length?'rp-chosen':'','graduation-cap','title="'+h(selected.join('、')||base)+'"');
    }
    function gradePicker(){
        const awards=state.tab==='awards', draft=new Set(state.gradeSet);
        let basis=state.gradeBasis;
        const content='<div class="rp-grade-tabs"></div><div class="rp-grade-grid"></div><div class="rp-grade-count"></div>';
        const node=modal(awards?'获奖届别':'选择届别',content,async()=>{
            state.gradeSet=draft;
            if(!awards)state.gradeBasis=basis;
            resetPage();render();
        },'应用');
        const labels=[['高','高中'],['初','初中'],['小','小学'],['','其他']];
        function draw(){
            const values=awards?awardsOf(state.people).map(a=>a.grade):state.people.map(s=>basis==='profile'?s.grade:current(s));
            const valid=unique(values.map(v=>v||'_')).reverse();
            const section=([prefix,title])=>{
                const group=valid.filter(g=>prefix?g.startsWith(prefix):!['高','初','小'].includes(g.charAt(0)));
                if(!group.length)return '';
                return '<section><div class="rp-heading"><h4>'+title+'</h4>'+
                    button(group.every(g=>draft.has(g))?'取消全选':'全选','grade-all',JSON.stringify(group),'rp-plain')+
                    '</div><div class="rp-grade-options">'+group.map(g=>'<label class="rp-inline">'+
                        '<input type="checkbox" value="'+h(g)+'" '+(draft.has(g)?'checked':'')+'>'+h(labelGrade(g))+'</label>').join('')+'</div></section>';
            };
            node.querySelector('.rp-grade-tabs').innerHTML=(awards?'':choose([['current','当前届别'],['profile','录入届别']],'grade-basis',basis))+button('清空','grade-reset','','rp-plain','rotate-left');
            node.querySelector('.rp-grade-grid').innerHTML=labels.map(section).join('')||empty();
            node.querySelector('.rp-grade-count').textContent=draft.size?'已选 '+draft.size+' 个届别':'全部届别';
        }
        node.addEventListener('click',e=>{
            const btn=e.target.closest('[data-r]');if(!btn)return;
            const {r,id}=btn.dataset;
            if(r==='grade-all'){
                const group=JSON.parse(id),checked=group.every(g=>draft.has(g));
                group.forEach(g=>checked?draft.delete(g):draft.add(g));
            }else if(r==='grade-reset')draft.clear();
            else if(r==='grade-basis'&&id!==basis){basis=id;draft.clear();}
            else return;
            draw();
        });
        node.addEventListener('change',e=>{
            const input=e.target;if(input.type!=='checkbox')return;
            const key=input.value;
            if(input.checked)draft.add(key);else draft.delete(key);
            const toggle=input.closest('section').querySelector('[data-r=grade-all]');
            toggle.textContent=JSON.parse(toggle.dataset.id).every(g=>draft.has(g))?'取消全选':'全选';
            node.querySelector('.rp-grade-count').textContent=draft.size?'已选 '+draft.size+' 个届别':'全部届别';
        });
        draw();
    }
    const hasText=(xs)=>!state.query||normalize(state.query).split(/[,，]+/).every(term=>normalize(xs.join(' ')).includes(term));
    const baseFields=s=>[s.name,s.grade,current(s),s.studentNo,s.competitionClass,s.administrativeClass,...s.gradeHistory.map(a=>a.grade)];
    const lists = () => state.people.filter(s=>
        (state.tab==='awards'||gradeMatch(gradeView(s))) &&
        (!state.admin||s.administrativeClass===state.admin) &&
        (!state.group||s.competitionClass===state.group||(state.group==='_'&&!s.competitionClass)) &&
        (!state.status||s.isActive===(state.status==='active')) &&
        (state.tab==='awards'||!state.query||hasText([...baseFields(s),...s.awards.flatMap(a=>[a.name,a.level,a.year]),...Object.values(contacts.get(s.id)||{})])) &&
        (!state.signal||signals(history(s.id)).includes(state.signal)));
    const awardsOf = people=>people.flatMap(s=>s.awards.map(a=>({...a,student:s,key:JSON.stringify([s.id,a.id]),grade:gradeAt(s,a.year?a.year+'-12-31':date())})));
    const awardRows = (people=lists()) => awardsOf(people).filter(a=>gradeMatch(a.grade)&&hasText([...baseFields(a.student),a.grade,a.name,a.year,a.level])&&(!state.awardYear||String(a.year)===state.awardYear)&&(!state.event||a.name===state.event)&&(!state.level||a.level===state.level));
    function gradeAt(s,day) {
        const manual = s.gradeHistory.filter(g=>(!g.startDate||g.startDate<=day)&&(!g.endDate||g.endDate>=day))
            .sort((a,b)=>b.startDate.localeCompare(a.startDate))[0];
        if(manual) return manual.grade;
        const parts = s.grade.match(/^([高初小])\s*(\d{2}|\d{4})\s*届$/);
        if (!parts||!day) return s.grade;
        const y=Number(parts[2])+(parts[2].length===2?2000:0)+({高:0,初:3,小:6}[parts[1]]);
        const [prefix,year]=day<(y-6)+'-09-01'?['小',y-6]:day<(y-3)+'-09-01'?['初',y-3]:['高',y];
        return prefix+String(year).slice(-2)+'届';
    }
    // T values and percentiles use the complete exam group, including tied scores.
    function buildIndex(data) {
        state.people=data.students;
        const today=date();state.people.forEach(s=>{s.activeGrade=s.currentGrade||gradeAt(s,today);});
        state.exams=data.exams.sort((a,b)=>a.date.localeCompare(b.date));
        state.series=new Map(data.students.map(s=>[s.id,[]]));
        const rowsByExam=new Map(data.exams.map(e=>[e.id,[]]));
        const index=new Map(data.students.map(student=>[student.id,student]));
        for (const row of data.scores) rowsByExam.get(row.examId)?.push(row);
        for(const exam of state.exams) {
            const rows=rowsByExam.get(exam.id).sort((a,b)=>b.rawScore-a.rawScore);
            if(!rows.length) continue;
            const values=rows.map(x=>x.rawScore), avg=mean(values), dev=std(values);
            const cohorts=new Map(), grades=new Map();
            for(const r of rows){
                const person=index.get(r.studentId);
                if(!person)continue;
                r.effectiveGrade=r.grade||gradeAt(person,exam.date);
                r.effectiveClass=r.competitionClass||person.competitionClass;
                r.cohort=JSON.stringify([r.effectiveGrade,r.effectiveClass]);
                if(!cohorts.has(r.cohort))cohorts.set(r.cohort,[]);
                cohorts.get(r.cohort).push(r.rawScore);
                if(!grades.has(r.effectiveGrade))grades.set(r.effectiveGrade,[]);
                grades.get(r.effectiveGrade).push(r.rawScore);
            }
            const gradeMeans=new Map([...grades].map(([k,v])=>[k,mean(v)*100/exam.totalScore]));
            const cohortMeans=new Map([...cohorts].map(([k,v])=>[k,mean(v)*100/exam.totalScore]));
            let start=0;
            while(start<rows.length) {
                let end=start+1;
                while(end<rows.length && rows[end].rawScore===rows[start].rawScore) end++;
                for(let j=start;j<end;j++) {
                    const {studentId,rawScore,cohort,effectiveGrade,effectiveClass,gradeSource}=rows[j];
                    state.series.get(studentId)?.push({...exam,rawScore,rank:start+1,count:rows.length,mean:avg,
                        rate:100*rawScore/exam.totalScore,avgRate:100*avg/exam.totalScore,
                        peerRate:effectiveClass?cohortMeans.get(cohort):gradeMeans.get(effectiveGrade),
                        gradeRate:gradeMeans.get(effectiveGrade),effectiveGrade,effectiveClass,gradeSource,
                        t:dev?50+10*(rawScore-avg)/dev:50,percentile:100*(1-(start+end)/(2*rows.length))});
                }
                start=end;
            }
        }
        for(const id of state.checked) if(!state.series.has(id)) state.checked.delete(id);
    }
    function signals(rows) {
        if (rows.length<3) return [];
        const k=Math.min(3,Math.floor(rows.length/2)), out=[];
        const delta=key=>mean(rows.slice(-k).map(r=>r[key]))-mean(rows.slice(-2*k,-k).map(r=>r[key]));
        if(delta('t')>=6 || delta('percentile')>=12) out.push('近期上升');
        if(delta('t')<=-6 || delta('percentile')<=-12) out.push('近期回落');
        if(std(rows.slice(-6).map(r=>r.t))>=9) out.push('波动偏大');
        return out;
    }
    const tags = xs=>xs.map(v=>'<span class="rp-pill '+(v==='近期上升'?'rp-ok':v==='近期回落'?'rp-warn':'')+'">'+h(v)+'</span>').join(' ');
    async function api(path,data) {
        const response=await fetch('/api/'+path, data instanceof FormData?{method:'POST',body:data}:data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{cache:'no-store'});
        const out=await response.json();
        if(!response.ok) throw Error(typeof out.detail==='string'?out.detail:out.message||'资料读取失败');
        return out;
    }
    function notify(message) {
        const area=root().querySelector('.rp-note');
        if(!area) return;
        area.textContent=message;area.hidden=false;clearTimeout(timer);
        timer=setTimeout(()=>{area.hidden=true},4200);
    }
    const table=(heads,rows,bodyClass='')=>rows.length?'<div class="rp-table '+bodyClass+'"><table><thead><tr>'+heads.map(col=>'<th>'+col+'</th>').join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table></div>':empty();
    const row=(cells,attrs='')=>'<tr '+attrs+'>'+cells.map(x=>'<td>'+x+'</td>').join('')+'</tr>';
    function page(rows) {
        state.page=Math.min(state.page,Math.max(0,Math.ceil(rows.length/state.size)-1));
        return rows.slice(state.page*state.size,(state.page+1)*state.size);
    }
    function pager(total) {
        return '<footer><span>共 '+total+' 条</span>'+button('上一页','page',state.page-1,'','chevron-left',state.page===0?'disabled':'')+
            '<b>'+(state.page+1)+' / '+Math.max(1,Math.ceil(total/state.size))+'</b>'+
            button('下一页','page',state.page+1,'','chevron-right',(state.page+1)*state.size>=total?'disabled':'')+'</footer>';
    }
    function sort(col,name){
        return button(h(name),'sort',col,'rp-sort',state.sort===col?(state.desc?'sort-down':'sort-up'):'sort');
    }
    function sorted(people,getRows=s=>history(s.id)) {
        const field=s=>{
            const data=getRows(s),latest=data.at(-1);
            return ({grade:current(s),enrolled:s.grade,count:data.length,awards:s.awards.length,rate:latest?.rate??-1,t:latest?.t??-1,date:latest?.date??''}[state.sort]??s[state.sort]??contacts.get(s.id)?.[state.sort]??'');
        };
        const keys=new Map(people.map(s=>[s.id,field(s)]));
        const collator=new Intl.Collator('zh-CN',{numeric:true});
        return [...people].sort((a,b)=>{
            const x=keys.get(a.id),y=keys.get(b.id);
            const order=typeof x==='number'&&typeof y==='number'?x-y:collator.compare(x,y);
            return order*(state.desc?-1:1);
        });
    }
    function filters() {
        const all=awardsOf(state.people);
        return '<div class="rp-filters"><label class="rp-search">'+icon('magnifying-glass')+'<input type="search" aria-label="搜索学生" placeholder="姓名、学号、班级或奖项" data-search value="'+h(state.query)+'"></label>'+
            gradeButton()+filter('group','全部竞赛班',[...groups(),['_','待分班']])+
            filter('admin','全部行政班',unique(state.people.map(s=>s.administrativeClass)))+filter('status','全部状态',[['active','在读'],['inactive','退赛']])+
            (state.tab==='awards'? filter('awardYear','获奖年份',unique(all.map(a=>a.year)).reverse())+
            filter('event','赛事',unique(all.map(a=>a.name)))+filter('level','奖项等级',unique(all.map(a=>a.level))) :
            filter('signal','成绩变化',['近期上升','近期回落','波动偏大']))+
            (['growth','compare'].includes(state.tab)?dateFilter()+examButton():state.tab==='students'?button('显示字段','columns','','rp-plain','table-columns'):'')+button('重置','reset','','rp-plain','rotate-left')+'</div>';
    }
    const sensitive=[['phone','学生电话'],['parentPhone','家长电话'],['idCard','身份证号'],['address','家庭住址'],['remarks','备注']];
    const defaultCols=[['studentNo','学号'],['grade','当前届别'],['competitionClass','竞赛班'],['administrativeClass','行政班'],['isActive','状态'],['count','考试'],['rate','最近得分率'],['awards','获奖']];
    const allCols=[...defaultCols,['enrolled','原始届别'],['stagePath','年级轨迹'],['signal','成长信号'],['t','最近 T 值'],['awardList','获奖记录'],...sensitive];
    const awardText=s=>s.awards.map(a=>[a.year,a.name,a.level].filter(Boolean).join(' ')).join('、');
    const trajectoryText=(s,data)=>[...new Set([...timeline(s,data).map(r=>r[2]),s.grade,current(s)].filter(Boolean))].join(' → ');
    let visibleCols=new Set(defaultCols.map(([k])=>k)),contacts=new Map();
    function columnsDialog(){
        const body='<div class="rp-column-choice">'+allCols.map(([k,title])=>'<label class="rp-inline"><input type="checkbox" name="'+k+'" '+(visibleCols.has(k)?'checked':'')+'>'+title+'</label>').join('')+'</div>'+button('恢复默认','default-cols','','rp-plain','rotate-left');
        modal('名册显示字段',body,async data=>{
            const next=new Set(Object.keys(data)),columns=sensitive.map(([k])=>k).filter(k=>next.has(k));
            const rows=columns.length?(await api('roster/columns',{columns})).students:[];
            contacts=new Map(rows.map(s=>[s.id,s]));visibleCols=next;
            state.page=0;state.sort='name';state.desc=false;state.checked.clear();render();
        },'应用');
    }
    async function showContact(key){
        const person=await api('roster/students/'+encodeURIComponent(key));
        const box=root().querySelector('.rp-contact');
        if(box&&state.id===key)box.innerHTML='<dl>'+sensitive.map(([field,title])=>'<div><dt>'+title+'</dt><dd>'+h(person[field]||'—')+'</dd></div>').join('')+'</dl>'+button('收起','hide-contact','','rp-plain');
    }
    function studentCell(s,k){
        const recordings=history(s.id),latest=recordings.at(-1);
        if(k==='isActive')return '<span class="rp-pill '+(s.isActive?'rp-ok':'')+'">'+(s.isActive?'在读':'退赛')+'</span>';
        if(k==='count')return recordings.length;
        if(k==='rate')return latest?'<span title="'+h(latest.name)+'">'+pct(latest.rate)+'</span>':'—';
        if(k==='t')return num(latest?.t);
        if(k==='signal')return tags(signals(recordings));
        if(k==='awards')return s.awards.length?button(s.awards.length,'awards-of',s.id,'rp-link'):'—';
        if(k==='awardList')return '<div class="rp-wrapped">'+h(awardText(s)||'—')+'</div>';
        if(k==='stagePath')return h(trajectoryText(s,recordings)||'—');
        if(k==='grade')return h(current(s)||'—');
        if(k==='enrolled')return h(s.grade||'—');
        return '<div class="rp-wrapped">'+h(s[k]||contacts.get(s.id)?.[k]||'—')+'</div>';
    }
    function rosterTable(people,stats) {
        const selected=state.checked, students=sorted(people);
        if(selected.size) {
            const available=new Set(people.map(s=>s.id));
            for(const key of selected)if(!available.has(key))selected.delete(key);
        }
        const actions='<div class="rp-actions rp-student-actions"><b role="status" data-selected-count></b>'+
            button('成长对比','compare-picked','','rp-main','chart-line')+button('学情分析','insights')+button('修改届别与班组','group')+button('设为在读','activate')+button('设为退赛','deactivate')+
            button('删除','delete','','rp-danger')+button('取消全选','clear')+'</div>';
        const bar='<div class="rp-selection-strip">'+stats+actions+'</div>';
        const check='<input aria-label="全选筛选结果" type="checkbox" data-check-all="'+students.length+'">';
        const columns=allCols.filter(([k])=>visibleCols.has(k));
        const rows=page(students).map(s=>row(['<input aria-label="选中'+h(s.name)+'" type="checkbox" title="按住 Shift 连选" data-check="'+h(s.id)+'" '+(selected.has(s.id)?'checked':'')+'>',
            fmtStudent(s),...columns.map(([k])=>studentCell(s,k)),button('编辑','edit',s.id,'rp-plain','pen')], 'class="'+(selected.has(s.id)?'rp-selected':'')+'"'));
        return bar+table([check,sort('name','姓名'),...columns.map(([k,label])=>['awardList','stagePath','signal'].includes(k)?label:sort(k,label)),''],rows)+pager(students.length);
    }
    function awardTable() {
        const items=awardRows(), byLevel=new Map(), grouped=new Map(), picks=state.awardChecks;
        if(picks.size) {
            const available=new Set(items.map(a=>a.key));
            for(const key of picks)if(!available.has(key))picks.delete(key);
        }
        for(const a of items){
            byLevel.set(a.level,(byLevel.get(a.level)||0)+1);
            if(!grouped.has(a.student.id))grouped.set(a.student.id,[]);
            grouped.get(a.student.id).push(a);
        }
        const levels=[...byLevel.entries()].sort((a,b)=>b[1]-a[1]);
        const cards=levels.map(([level,n])=>button(h(level||'其他')+' <b>'+n+'</b>','award-level',level,'rp-medal','medal')).join('');
        const groups=state.awardMode==='people'?[...grouped.values()]:items.map(a=>[a]);
        const tools=choose([['events','逐条记录'],['people','按学生汇总']],'award-mode',state.awardMode)+
            '<div class="rp-award-actions">'+button('<span data-selected-count></span>','delete-awards','','rp-danger','trash')+button('取消全选','clear-awards')+'</div>';
        const field=group=>{
            const a=group[0];
            return ({student:a.student.name,grade:a.grade,group:a.student.competitionClass,year:Math.max(...group.map(v=>v.year||0)),event:a.name,level:a.level,count:group.length})[state.awardSort];
        };
        groups.forEach(g=>g.sort((a,b)=>b.year-a.year||a.name.localeCompare(b.name,'zh-CN')));
        const cmp=new Intl.Collator('zh-CN',{numeric:true});
        groups.sort((a,b)=>cmp.compare(field(a),field(b))*(state.awardDesc?-1:1));
        const sortHead=(k,name)=>button(name,'award-sort',k,'rp-sort',state.awardSort===k?(state.awardDesc?'sort-down':'sort-up'):'sort');
        const pick=(entries,label)=>'<input type="checkbox" aria-label="'+h(label)+'" data-awards="'+h(JSON.stringify(entries.map(a=>a.key)))+'" '+(entries.every(a=>picks.has(a.key))?'checked':'')+'>';
        const rows=page(groups).map(g=>{
            const a=g[0];
            return row([pick(g,'选中'+a.student.name),fmtStudent(a.student),h(a.grade||'—'),h(a.student.competitionClass||'—'),
                ...(state.awardMode==='people'?[g.length,g.map(v=>'<div class="rp-prize">'+h([v.year,v.name,v.level].filter(Boolean).join(' · '))+'</div>').join('')]:
                    [a.year||'—',h(a.name),h(a.level)]),
                button('编辑','edit',a.student.id,'rp-plain','pen')]);
        });
        return '<div class="rp-medals">'+cards+'</div><div class="rp-actions">'+tools+'</div>'+table(
            [pick(items,'全选获奖记录'),sortHead('student','学生'),sortHead('grade','获奖届别'),sortHead('group','竞赛班'),
            ...(state.awardMode==='people'?[sortHead('count','获奖数'),sortHead('year','获奖记录')]:[sortHead('year','年份'),sortHead('event','赛事'),sortHead('level','奖项等级')]),''],rows)+pager(groups.length);
    }
    function deleteAwards(){
        const items=[...state.awardChecks].map(x=>JSON.parse(x));
        const versions=Object.fromEntries(items.map(([id])=>[id,find(id)?.version]));
        modal('删除 '+items.length+' 条获奖记录','<p>'+h(unique(items.map(([id])=>find(id)?.name)).slice(0,10).join('、'))+'</p>',async()=>{
            await api('roster/awards/delete',{items,versions});resetPage();await open();notify('已删除 '+items.length+' 条获奖记录');
        },'确认删除');
    }
    function heatLayout(people,getRows){
        const records=sorted(people.filter(s=>getRows(s).length),getRows);
        const ids=new Set(records.flatMap(s=>getRows(s).map(r=>r.id)));
        const exams=state.exams.filter(e=>ids.has(e.id)).reverse();
        if(state.heatSort){
            const keys=new Map(records.map(s=>{
                const data=getRows(s).map(r=>r[state.metric]);
                return [s.id,state.heatSort==='mean'?mean(data):state.heatSort==='last'?data.at(-1):std(data)];
            }));
            records.sort((a,b)=>keys.get(b.id)-keys.get(a.id));
        }
        return {records,exams};
    }
    function growthTable(people) {
        const {records,exams:all}=heatLayout(people,s=>history(s.id));
        state.heatPage=Math.min(state.heatPage,Math.max(0,Math.ceil(all.length/state.heatCount)-1));
        const shown=all.slice(state.heatPage*state.heatCount,(state.heatPage+1)*state.heatCount);
        const metric=state.metric;
        const tools='<div class="rp-actions rp-views">'+choose(metrics,'metric',metric)+
            choose([['value','数值'],['grade','原分'],['blank','色块']],'heat-text',state.heatText)+
            filter('heatSort','名册顺序',[['mean','平均值 ↓'],['last','最近成绩 ↓'],['std','波动 ↓']])+
            '<div class="rp-spacer"></div><span class="rp-exam-count">'+all.length+' 份成绩</span>'+
            button('较新','heat',state.heatPage-1,'','chevron-left',state.heatPage?'':'disabled')+
            button('较早','heat',state.heatPage+1,'','chevron-right',(state.heatPage+1)*state.heatCount>=all.length?'disabled':'')+'</div>';
        const heads=[sort('name','姓名'),sort('count','考试'),'变化',...shown.map(e=>button(h(e.date.slice(2)),'result',e.id,'rp-link','','data-viz="'+h(e.name)+'" data-note="'+h(e.date)+'"'))];
        const rows=page(records).map(s=>{
            const data=history(s.id), map=new Map(data.map(r=>[r.id,r]));
            return row([fmtStudent(s),data.length,tags(signals(data)),...shown.map(e=>{
                const v=map.get(e.id)?.[metric];
                if(!Number.isFinite(v))return '<span class="rp-dim">—</span>';
                const rate=Math.max(0,Math.min(1,(metric==='t'?(v-25)*2:v)/100));
                return '<button type="button" data-r="result" data-student="'+h(s.id)+'" data-id="'+h(e.id)+'" aria-label="'+h(s.name+' · '+e.name+' · '+metricName(metric)+' '+num(v))+'" data-viz="'+h(s.name)+'" data-note="'+h(e.name)+'" data-stat="'+h(state.heatText==='grade'?'原始分 '+num(map.get(e.id).rawScore,4):metricName(metric)+' '+numeric(v,metric))+'" class="rp-tile" style="'+VisualTheme.heatStyle(rate)+'">'+(state.heatText==='blank'?'':state.heatText==='grade'?num(map.get(e.id).rawScore,4):num(v))+'</button>';
            })]);
        });
        return tools+table(heads,rows,'rp-matrix')+pager(records.length);
    }
    function groupTable(people) {
        const grouped=new Map();
        for(const p of people) {
            const key=JSON.stringify([current(p),p.competitionClass]);
            if(!grouped.has(key))grouped.set(key,[]);
            grouped.get(key).push(p);
        }
        const groups=[...grouped.values()].sort((a,b)=>b.length-a.length);
        const items=groups.map(group=>{
            const latest = group.map(s=>examsOf(s)).filter(Boolean).sort((a,b)=>b.date.localeCompare(a.date))[0];
            const taken = latest?group.map(s=>history(s.id).find(e=>e.id===latest.id)).filter(Boolean):[];
            const active=group.filter(s=>s.isActive).length, s=group[0];
            return row([button(h((current(s)||'待定届别')+' · '+(s.competitionClass||'待分班')),'group-list',s.id,'rp-link'),active,group.length,awardsOf(group).length,
                latest?fmtExam(latest):'—',taken.length,pct(mean(taken.map(r=>r.rate))),button('成长矩阵','group-growth',s.id,'rp-plain','chart-line')]);
        });
        return table(['届别与竞赛班','在读','总人数','获奖','最近考试','参考人数','平均得分率',''],items);
    }
    const examButton=()=>button('考试范围'+(state.examSet?' · '+state.examSet.size:''),'exams','','','list-check');
    function examPicker() {
        const pool=state.id?(state.series.get(state.id)||[]):state.exams;
        const all=[...pool].reverse().filter(e=>inDates(e)&&(state.id||state.tab!=='compare'||!state.comparedPaper||paperRef(e)===state.comparedPaper));
        const chosen=new Set(all.filter(e=>!state.examSet||state.examSet.has(e.id)).map(e=>e.id));
        const content='<div class="rp-filters"><label class="rp-search">'+icon('magnifying-glass')+
            '<input type="search" name="examQuery" placeholder="考试、日期或试卷编号"></label>'+
            ['近 5 场','全选','取消全选','清空'].map((label,n)=>button(label,'pick',n)).join('')+
            '</div><div class="rp-pick-count"></div><div class="rp-exams"></div>';
        const node=modal('考试范围',content,async()=>{
            if(!chosen.size)throw Error('请选择考试');
            state.examSet=chosen.size===all.length?null:chosen;
            resetPage();render();
        },'应用');
        const search=node.querySelector('[name=examQuery]'),box=node.querySelector('.rp-exams');
        let shown=[];
        const summary=()=>node.querySelector('.rp-pick-count').textContent=chosen.size+' 场已选 · '+shown.length+' 场匹配';
        function draw(){
            const tokens=search.value.trim().toLowerCase().split(/[\s,，]+/).filter(Boolean);
            shown=all.filter(e=>tokens.every(q=>normalize([e.name,e.date,e.paperType,codeOf(e)].join(' ')).includes(q)));
            box.innerHTML=shown.map(e=>'<label><input type="checkbox" value="'+h(e.id)+'" '+(chosen.has(e.id)?'checked':'')+'><time>'+h(e.date)+'</time><b>'+h(e.name)+'</b><span>'+h(codeOf(e))+'</span></label>').join('')||empty();
            summary();
        }
        search.addEventListener('input',draw);
        box.addEventListener('change',e=>{const t=e.target;if(t.checked)chosen.add(t.value);else chosen.delete(t.value);summary();});
        node.addEventListener('click',e=>{
            const btn=e.target.closest('[data-r=pick]');if(!btn)return;
            const k=Number(btn.dataset.id);
            if(k===0||k===3)chosen.clear();
            if(k!==3)for(const item of k===0?shown.slice(0,5):shown)k===2?chosen.delete(item.id):chosen.add(item.id);
            for(const input of box.querySelectorAll('input'))input.checked=chosen.has(input.value);
            summary();
        });
        draw();
    }
    const trendLines=[['rate','个人得分率','var(--camp-accent)'],['peerRate','同班均值','var(--viz-1)'],['gradeRate','同届均值','var(--viz-2)'],['avgRate','全场均值','var(--camp-muted)'],['percentile','百分等级','var(--viz-5)'],['t','T 值','var(--viz-3)']];
    function trendReadout(info){
        const {date,name,rank,count,values}=info;
        return '<div class="rp-trend-exam"><time>'+h(date)+'</time><b title="'+h(name)+'">'+h(name)+'</b>'+
            (rank?window.Campus.rankBadge(info,count):'')+'</div><div class="rp-series">'+
            values.map(([label,value,color])=>'<span style="--color:'+color+'">'+h(label)+' <strong>'+h(value)+'</strong></span>').join('')+'</div>';
    }
    function spark(rows,active=null,title='个人成长'){
        if(!rows.length)return empty('暂无成绩');
        const series=active||trendLines.filter(([key])=>state.lines.has(key));
        const n=rows.length, split=series.length>1&&(state.trendMode?state.trendMode==='split':n>20||series.length>3);
        const tracks=split?series.length:1, height=split?80:196, gap=26, top=15;
        const left=split?134:48, W=state.fit?780:Math.max(780,left+40+48*(n-1)), H=top+(height+gap)*tracks+13;
        const right=W-39, dx=n===1?right-left:(right-left)/(n-1);
        const x=i=>n===1?(left+right)/2:left+i*dx;
        const vals=rows.flatMap(r=>series.map(([k])=>r[k])).filter(Number.isFinite);
        const lo=25*Math.floor(Math.min(0,...vals)/25),hi=25*Math.ceil(Math.max(100,...vals)/25);
        const y=(value,j=0)=>top+(split?j:0)*(height+gap)+height*(hi-value)/(hi-lo);
        const ticks=split?[lo,(hi+lo)/2,hi]:[lo,lo+(hi-lo)/4,(hi+lo)/2,hi-(hi-lo)/4,hi];
        // Shared exam positions and scale keep all rows aligned, including missing scores.
        let grid='',scale='<rect width="'+(left-6)+'" height="'+(H-25)+'" fill="var(--camp-surface)"/>';
        for(let j=0;j<tracks;j++)for(const v of ticks){
            scale+='<text x="'+(left-9)+'" y="'+(y(v,j)+5)+'" text-anchor="end">'+num(v,2)+'</text>';
            grid+='<path d="M'+left+' '+y(v,j)+' H'+right+'" class="rp-grid" '+(v>lo&&v<hi?'stroke-dasharray="4 4"':'')+'/>';
        }
        const intervals=Math.floor((n-1)/Math.ceil(88/dx));
        const dates=Array.from({length:intervals+1},(_,j)=>{
            const i=intervals?Math.round(j*(n-1)/intervals):0;
            return '<text x="'+x(i)+'" y="'+(H-10)+'" text-anchor="middle">'+h(rows[i].date.slice(2))+'</text>';
        }).join('');
        const dot=(i,j,v,color,r)=>'<circle style="fill:'+color+'" cx="'+x(i)+'" cy="'+y(v,j)+'" r="'+r+'"/>';
        const traces=series.map(([key,name,color],j)=>{
            let path='',dots='',area='';
            rows.forEach((row,i)=>{
                if(!Number.isFinite(row[key]))return;
                const start=!Number.isFinite(rows[i-1]?.[key]),end=!Number.isFinite(rows[i+1]?.[key]);
                const point=x(i)+' '+y(row[key],j);
                path+=(start?'M':'L')+point;
                if(split)area+=(start?'M'+x(i)+' '+y(lo,j):'')+'L'+point+(end?'V'+y(lo,j)+'Z':'');
                if(dx>=28||start||end)dots+=dot(i,j,row[key],color,dx>=28?3.6:3);
            });
            if(split){
                const lines=name.split(' · ').slice(0,2),center=y(hi,j)+height/2;
                scale+='<rect x="1" y="'+(center-9*lines.length)+'" width="4" height="'+(18*lines.length)+'" rx="2" fill="'+color+'"/>'+
                    '<text class="rp-trace-name">'+lines.map((label,k)=>'<tspan x="12" y="'+(center+5+18*k-9*(lines.length-1))+'">'+
                        h(label.length>5?label.slice(0,4)+'…':label)+'</tspan>').join('')+'</text>';
            }
            const primary=split||j===0;
            return (area?'<path d="'+area+'" fill="'+color+'" fill-opacity=".08"/>':'')+
                '<path class="rp-trace" d="'+path+'" stroke="'+color+'" stroke-width="'+(primary?2.3:1.7)+'" stroke-opacity="'+(primary?1:.82)+'" '+
                (key==='avgRate'&&!split?'stroke-dasharray="6 4"':'')+' fill="none" stroke-linejoin="round" stroke-linecap="round"/>'+dots;
        }).reverse().join('');
        // One hit area per exam supports dense histories and opens the original result.
        let latest;
        const hits=rows.map((r,i)=>{
            const values=series.map(([key,label,color])=>[label,numeric(r[key],active?state.metric:key.toLowerCase().endsWith('rate')?'rate':key),color]);
            const info={date:r.date,name:r.name,values};
            if(!active)Object.assign(info,{rank:r.rank,count:r.count,percentile:r.percentile});
            latest=info;
            const aria=[r.date,r.name,...values.map(([name,v])=>name+' '+v)].join('，');
            const start=i===0?left-6:x(i)-dx/2,end=i===n-1?right+6:x(i)+dx/2;
            const points=series.map(([key,,color],j)=>Number.isFinite(r[key])?dot(i,j,r[key],color,4.8):'').join('');
            return '<g class="rp-exam-hit" data-r="result" data-id="'+h(r.id)+'" data-info="'+h(JSON.stringify(info))+
                '" role="button" tabindex="'+(i===n-1?0:-1)+'" aria-label="'+h(aria)+'">'+
                '<rect x="'+start+'" y="0" width="'+(end-start)+'" height="'+(H-24)+'" fill="transparent"/>'+
                '<g opacity="0" pointer-events="none"><path stroke="var(--camp-muted)" stroke-dasharray="3 3" d="M'+x(i)+' 3V'+(H-27)+'"/>'+points+'</g></g>';
        }).join('');
        const options=(series.length>1?choose([['split','分行'],['overlay','叠加']],'trend-mode',split?'split':'overlay'):'')+
            button(state.fit?'宽屏查看':'适配页面','fit','','rp-plain',state.fit?'expand':'compress');
        return '<div class="rp-trend"><div class="rp-trend-top"><div class="rp-trend-readout">'+trendReadout(latest)+'</div>'+
            '<div class="rp-actions">'+options+'</div></div><div class="rp-chart rp-trend-plot"><svg viewBox="0 0 '+W+' '+H+
            '" style="min-width:'+(state.fit?640:W)+'px" role="group" aria-label="'+h(title)+'，左右方向键切换考试，回车查看详情">'+
            grid+dates+traces+'<g>'+hits+'</g><g class="rp-trend-scale">'+scale+'</g></svg></div></div>';
    }
    function pinTrendAxis(event){
        const box=event.target;
        if(!box.matches('.rp-trend-plot'))return;
        const svg=box.querySelector('svg');
        // A horizontal scroll moves the curves, while labels and tick marks stay in view.
        if(svg.clientWidth)box.style.setProperty('--rp-shift',box.scrollLeft*svg.viewBox.baseVal.width/svg.clientWidth+'px');
    }
    function readTrend(event){
        const hit=event.target.closest('.rp-exam-hit');
        if(!hit)return;
        const chart=hit.closest('.rp-trend');
        if(hit.classList.contains('is-current'))return;
        chart.querySelector('.is-current')?.classList.remove('is-current');
        chart.querySelector('[tabindex="0"]').setAttribute('tabindex','-1');
        hit.classList.add('is-current');
        hit.setAttribute('tabindex','0');
        chart.querySelector('.rp-trend-readout').innerHTML=trendReadout(JSON.parse(hit.dataset.info));
    }
    function trendKey(event){
        const hit=event.target.closest('.rp-exam-hit');
        if(!hit)return;
        const step={ArrowLeft:hit.previousElementSibling,ArrowRight:hit.nextElementSibling,
            Home:hit.parentNode.firstElementChild,End:hit.parentNode.lastElementChild}[event.key];
        if(step?.matches('.rp-exam-hit')){
            event.preventDefault();
            step.focus({preventScroll:true});step.scrollIntoView({block:'nearest',inline:'center'});
        }
    }
    function trajectory(person,data) {
        const cols=changes(data), number=v=>v>0?'+'+num(v):num(v);
        const summary=cols.length?'<div class="rp-highlight">'+tags([cols[0]])+'<span>近 '+cols[1]+' 场</span><b>T 均值 '+number(cols[2])+'</b><b>百分等级 '+number(cols[3])+'</b><span>T 标准差 '+num(cols[4])+'</span></div>':'';
        const years=yearsOf(data);
        const stages=timeline(person,data);
        return '<div class="rp-highlight">'+
            (data.length?'<span>平均得分率 <b>'+pct(mean(data.map(r=>r.rate)))+'</b></span><span>平均 T <b>'+num(mean(data.map(r=>r.t)))+'</b></span><span>平均百分等级 <b>'+num(mean(data.map(r=>r.percentile)))+'</b></span><span>平均名次 <b>'+num(mean(data.map(r=>r.rank)))+'</b></span>':'')+
            '</div>'+summary+'<details class="rp-fold"><summary>年度摘要与年级轨迹</summary>'+
            table(annualHead,years.map(r=>row(r.map((x,i)=>i?num(x):h(x)))))+
            table(['开始','截至','届别','依据'],stages.map(r=>row(r.map(x=>h(x||'—')))))+'</details>';
    }
    function trendControls(){
        return '<div class="rp-line-switch">'+trendLines.map(([k,name,color])=>button('<i style="background:'+color+'"></i>'+name,'line',k,state.lines.has(k)?'rp-on':'','','aria-pressed="'+state.lines.has(k)+'"')).join('')+'</div>';
    }
    function details() {
        const s=find(state.id);
        if(!s) return empty('该学生档案已移除');
        const data=history(s.id), latest=data.at(-1);
        const info=h([current(s),s.competitionClass,s.administrativeClass,s.studentNo].filter(Boolean).join(' · '));
        const topics=state.start||state.end||state.examSet?[]:state.info.topics||[];
        const awards=[...s.awards].sort((a,b)=>b.year-a.year);
        return '<div class="rp-person"><div class="rp-heading">'+button('学生名册','back','','rp-plain','arrow-left')+
            '<div class="rp-spacer"></div>'+button('学情分析','insights','','','chart-line')+button('导出个人总结','export','','','file-export')+button('编辑档案','edit',s.id,'rp-main','pen')+'</div>'+
            '<div class="rp-identity"><div class="rp-avatar">'+h(s.name.slice(0,1))+'</div><div><h2>'+h(s.name)+' '+tags([s.isActive?'在读':'退赛',...signals(data)])+
            '</h2><div class="rp-dim">'+info+'</div></div><div class="rp-spacer"></div>'+dateFilter()+examButton()+
            button('重置','all-dates','','rp-plain')+'</div><div class="rp-kpis">'+
            meters('考试次数',data.length,'file-lines')+meters('最近得分率',pct(latest?.rate),'chart-line')+
            meters('最近名次',latest?(latest.rank+' / '+latest.count):'—','ranking-star')+meters('累计获奖',awards.length,'medal')+'</div>'+
            '<div class="rp-columns"><section class="rp-box"><div class="rp-heading"><h3>个人成长</h3></div>'+
            trendControls()+spark(data)+trajectory(s,data)+'</section>'+
            '<section class="rp-box"><div class="rp-heading"><h3>获奖记录</h3>'+button('新增获奖记录','edit-award',s.id,'rp-plain','plus')+'</div>'+
            (awards.length?'<div class="rp-award-list">'+awards.map(a=>'<div>'+icon('medal')+'<b>'+h(a.year||'—')+'</b><span>'+h(a.name)+' · '+h(a.level)+'</span></div>').join('')+'</div>':empty('暂无获奖记录'))+'<div class="rp-contact">'+button('联系方式与备注','contact',s.id,'rp-plain','address-card')+'</div></section></div>'+
            (topics.length?'<section class="rp-box"><div class="rp-heading"><h3>历次小题分 · 主考点</h3></div>'+
                table(['学科','专题','主考点','题数','得分 / 满分','得分率'],[...topics].sort((a,b)=>a.rate-b.rate).map(t=>
                    row([h(t.subject),h(t.module),h(t.topic),t.count,num(t.earned,3)+' / '+num(t.possible,3),pct(t.rate)])),'rp-topics')+'</section>':'')+
            '<section class="rp-box"><div class="rp-heading"><h3>考试记录</h3></div>'+
            table(['日期','考试','试卷编号','届别','得分 / 满分','得分率','名次','T 值','百分等级'],
                [...data].reverse().map(r=>row([h(r.date),fmtExam(r),fmtPaper(r),'<span title="'+h(gradeOrigin(r.gradeSource))+'">'+h(r.effectiveGrade||'—')+'</span>',num(r.rawScore,4)+' / '+num(r.totalScore,4),
                    pct(r.rate),window.Campus.rankBadge(r,r.count),num(r.t),num(r.percentile)])))+'</section></div>';
    }
    function listContents() {
        let people=lists().filter(s=>state.tab!=='compare'||!compareIds.size||compareIds.has(s.id));
        if(state.tab==='awards'){const ids=new Set(awardRows(people).map(a=>a.student.id));people=people.filter(s=>ids.has(s.id));}
        const active=people.filter(x=>x.isActive);
        const stats='<div class="rp-kpis">'+meters('学生档案',people.length,'address-book')+meters('在读人数',active.length,'user-graduate')+
            meters('有成绩',people.filter(x=>history(x.id).length).length,'chart-simple')+meters('获奖记录',state.tab==='awards'?awardRows().length:awardsOf(people).length,'medal')+'</div>';
        if(state.tab==='students')return rosterTable(people,stats);
        return stats+(state.tab==='growth'?growthTable(people):state.tab==='compare'?comparison(people):state.tab==='awards'?awardTable():groupTable(people));
    }
    function syncSelection() {
        // Retain the actual rows, scroll containers and focused inputs on every toggle.
        const box=root().querySelector('.rp-contents');
        if(!box)return;
        const students=box.querySelector('.rp-selection-strip');
        const awards=box.querySelector('.rp-award-actions');
        if(students) {
            const count=state.checked.size;
            students.classList.toggle('has-selection',count>0);
            students.querySelector('[data-selected-count]').textContent='已选 '+count+' 人';
            const all=box.querySelector('[data-check-all]');
            if(all) {
                const total=Number(all.dataset.checkAll);
                all.checked=count===total;
                all.indeterminate=count>0 && count<total;
            }
            for(const item of box.querySelectorAll('[data-check]')) {
                item.checked=state.checked.has(item.dataset.check);
                item.closest('tr').classList.toggle('rp-selected',item.checked);
            }
        } else if(awards) {
            const count=state.awardChecks.size;
            awards.classList.toggle('has-selection',count>0);
            awards.querySelector('[data-selected-count]').textContent='删除 · '+count;
            for(const item of box.querySelectorAll('[data-awards]')) {
                const keys=JSON.parse(item.dataset.awards);
                const n=keys.filter(key=>state.awardChecks.has(key)).length;
                item.checked=n===keys.length;
                item.indeterminate=n>0 && !item.checked;
                if(item.closest('tbody'))item.closest('tr').classList.toggle('rp-selected',n>0);
            }
        }
    }
    function render(part=false) {
        if (part&&root().querySelector('.rp-contents')) {
            root().querySelector('.rp-contents').innerHTML=listContents();
            syncSelection();
            const plot=root().querySelector('.rp-trend-plot');
            if(plot)plot.scrollLeft=plot.scrollWidth;
            return;
        }
        root().innerHTML='<div class="rp-wrap"><div class="rp-note" role="status" hidden></div>'+(state.id?details():
            '<div class="rp-heading">'+choose([['students','学生名册'],['classes','班级概况'],['growth','成长矩阵'],['compare','跨卷对比'],['awards','获奖记录']],'tab',state.tab)+
            '<div class="rp-spacer"></div>'+(['growth','compare','classes'].includes(state.tab)?button('学情分析','insights','','','chart-line'):button(state.tab==='awards'?'导入获奖记录':'导入学生','import','','','file-import'))+button('导出','export','','','file-export')+
            (state.tab==='awards'?button('新增获奖记录','add-award','','rp-main','plus'):state.tab==='students'?button('新增学生','new','','rp-main','user-plus'):'')+'</div>'+
            '<section class="rp-box rp-main-list">'+filters()+'<div class="rp-contents">'+listContents()+'</div></section>')+'</div>';
        syncSelection();
        const graph=root().querySelector('.rp-chart');
        if(graph) graph.scrollLeft=graph.scrollWidth;
    }
    const persisted=['tab','query','gradeBasis','group','status','awardYear','event','level','signal','start','end','metric','sort','desc','page','heatPage','comparedPaper','admin','awardMode','awardSort','awardDesc','compareView','heatSort','heatText','fit','trendMode'];
    function capture() {
        const controls=Object.fromEntries(persisted.map(k=>[k,state[k]]));
        const scroll=[...root().querySelectorAll('.rp-table,.rp-chart')].map(el=>[el.scrollTop,el.scrollLeft]);
        return {controls,scroll,grades:[...state.gradeSet],mode:compareMode,compare:[...compareIds],checked:[...state.checked],awards:[...state.awardChecks],lines:[...state.lines],examSet:state.examSet?[...state.examSet]:null};
    }
    let origin;
    async function open(id='', view=null, compareStudents=null) {
        const token=++generation;
        if(dialog?.open)dialog.close();
        if(state.id!==(id||'')){state.checked.clear();state.awardChecks.clear();state.examSet=null;state.start=state.end='';}
        state.id=id||'';
        contacts.clear();for(const [k] of sensitive)visibleCols.delete(k);
        if(!view && compareStudents?.length) {
            compareIds=new Set(compareStudents);
            state.tab='compare';state.compareView='trend';compareMode='people';
            resetPage();
        }
        if(view?.controls){
            for(const k of persisted)state[k]=view.controls[k];
            state.gradeSet=new Set(view.grades||[]);compareMode=view.mode;
            compareIds=new Set(view.compare);
            state.checked=new Set(view.checked);state.awardChecks=new Set(view.awards||[]);
            if(view.lines?.length)state.lines=new Set(view.lines);
            state.examSet=view.examSet?new Set(view.examSet):null;
        }
        if(!root().dataset.rosterInit) {
            root().dataset.rosterInit='1';
            root().addEventListener('click',handleClick);
            root().addEventListener('scroll',pinTrendAxis,true);
            root().addEventListener('pointerover',readTrend);
            root().addEventListener('focusin',readTrend);
            root().addEventListener('keydown',trendKey);
            root().addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&e.target.matches('g[data-r]')){e.preventDefault();handleClick(e);}});
            root().addEventListener('change',handleChange);
            root().addEventListener('input',e=>{
                if(e.target.hasAttribute('data-search')){state.query=e.target.value;resetPage();render(true);}
            });
        }
        if(!state.people.length)root().innerHTML=empty('读取中…');
        try {
            const [summary,info]=await Promise.all([api('roster/summary'),id?api('results/student/'+encodeURIComponent(id)):{}]);
            if(token!==generation)return;
            buildIndex(summary);state.info=info;render();
            if(view?.scroll)root().querySelectorAll('.rp-table,.rp-chart').forEach((el,i)=>{
                const saved=view.scroll[i];
                if(saved){el.scrollTop=saved[0];el.scrollLeft=saved[1];}
            });
        }catch(error){
            if(token===generation) root().innerHTML=empty(error.message)+button('返回名册','back','','rp-plain');
        }
    }
    function resetPage() {state.page=0;state.heatPage=0;state.checked.clear();state.awardChecks.clear();}
    function reset() {
        compareIds.clear();state.comparedPaper='';
        state.sort='name';state.desc=false;state.awardSort='year';state.awardDesc=true;
        state.examSet=null;state.heatSort='';state.gradeSet.clear();state.gradeBasis='current';for(const key of ['admin','group','query','status','signal','start','end','awardYear','event','level'])state[key]='';
        resetPage();
    }
    function handleChange(e){
        const t=e.target;
        if(t.dataset.filter) {
            const key=t.dataset.filter;state[key]=t.value;
            if(['start','end','comparedPaper'].includes(key))state.examSet=null;
            if(state.start&&state.end&&state.start>state.end)[state.start,state.end]=[state.end,state.start];
            resetPage();render();
        }else if(t.dataset.awards){
            for(const key of JSON.parse(t.dataset.awards)){
                if(t.checked)state.awardChecks.add(key);else state.awardChecks.delete(key);
            }
            syncSelection();
        }else if(t.dataset.check) {
            if(t.checked)state.checked.add(t.dataset.check);else state.checked.delete(t.dataset.check);
            syncSelection();
        }else if(t.hasAttribute('data-check-all')) {
            root().querySelector('[data-range-start]')?.removeAttribute('data-range-start');
            state.checked=t.checked?new Set(lists().map(s=>s.id)):new Set();syncSelection();
        }
    }
    function modal(title,body,onSubmit,submit='保存') {
        dialog?.close();
        const node=document.createElement('dialog');
        node.className='rp-dialog';
        node.setAttribute('aria-label',title);
        node.innerHTML='<form><div class="rp-heading"><h3>'+h(title)+'</h3>'+button('关闭','dismiss','','rp-plain','xmark')+'</div>'+
            '<div class="rp-content">'+body+'</div><div class="rp-error" role="alert"></div>'+
            (onSubmit?'<footer>'+button('取消','dismiss')+'<button type="submit" class="rp-btn rp-main">'+h(submit)+'</button></footer>':'')+'</form>';
        dialog=node;
        root().append(node);
        node.addEventListener('close',()=>node.remove(),{once:true});
        node.querySelector('form').addEventListener('submit',async e=>{
            e.preventDefault();
            if(!onSubmit)return;
            const btn=node.querySelector('button[type=submit]');
            btn.disabled=true;
            try {
                const result=await onSubmit(Object.fromEntries(new FormData(e.target)),node);
                if(result!==false)node.close();
            }catch(err){node.querySelector('.rp-error').textContent=err.message;}
            finally{btn.disabled=false;}
        });
        node.showModal();
        return node;
    }
    const arrayItem=(kind,r={})=>'<div class="rp-entry" data-kind="'+kind+'" data-uid="'+h(r.id||'')+'">'+
        (kind==='awards'?field('year','年份',r.year??date().slice(0,4),'number','min="1000" max="9999"')+
         field('event','赛事',r.name,'text','list="rp-events"')+field('level','奖项等级',r.level,'text','list="rp-levels"'):
         field('startDate','起始日期',r.startDate,'date')+field('endDate','结束日期',r.endDate,'date')+field('pastGrade','届别',r.grade))+
        button('删除','remove-entry','','rp-danger')+'</div>';
    const datalist=(name,values)=>'<datalist id="rp-'+name+'">'+values.map(s=>'<option value="'+h(s)+'"></option>').join('')+'</datalist>';
    function helpers(){
        const all=awardsOf(state.people);
        return datalist('grades',gradeNames())+datalist('classes',groups())+
            datalist('events',unique(all.map(a=>a.name)))+datalist('levels',unique(all.map(a=>a.level)));
    }
    const groupFields=s=>field('grade','届别',s.grade,'text','list="rp-grades"')+
        field('competitionClass','竞赛班',s.competitionClass,'text','list="rp-classes"')+
        field('administrativeClass','行政班',s.administrativeClass);
    function extractEntries(node,kind) {
        return [...node.querySelectorAll('[data-kind="'+kind+'"]')].map(line=>{
            const get=k=>line.querySelector('[name="'+k+'"]').value.trim();
            return kind==='awards'?{id:line.dataset.uid,name:get('event'),year:get('year'),level:get('level')}:
                {id:line.dataset.uid,grade:get('pastGrade'),startDate:get('startDate'),endDate:get('endDate')};
        });
    }
    async function edit(id,award=false) {
        const s=id?await api('roster/students/'+encodeURIComponent(id)):{grade:state.gradeSet.size===1&&!state.gradeSet.has('_')?[...state.gradeSet][0]:'',competitionClass:state.group==='_'?'':state.group,isActive:true,awards:[],gradeHistory:[]};
        const list=(k,title)=>'<div class="rp-heading"><h4>'+title+'</h4>'+button('新增','entry',k,'rp-plain','plus')+'</div><div id="rp-'+k+'">'+
            s[k].map(item=>arrayItem(k,item)).join('')+'</div>';
        if(award)s.awards.push({});
        const node=modal(id?'编辑档案':'新增学生','<div class="rp-fields">'+field('name','姓名',s.name,'text','required maxlength="100"')+
            field('studentNo','学号',s.studentNo)+'<label>状态<select name="status">'+options([['yes','在读'],['no','退赛']],s.isActive?'yes':'no')+
            '</select></label>'+groupFields(s)+'</div><details><summary>联系方式与备注</summary><div class="rp-fields">'+
            field('phone','学生电话',s.phone)+field('parentPhone','家长电话',s.parentPhone)+field('idCard','身份证号',s.idCard)+
            field('address','家庭住址',s.address)+field('remarks','备注',s.remarks)+'</div></details>'+
            list('gradeHistory','年级变更')+list('awards','获奖记录')+helpers(),async(form,node)=>{
            const data={id:s.id,version:s.version,isActive:form.status==='yes',
                awards:extractEntries(node,'awards'),gradeHistory:extractEntries(node,'gradeHistory')};
            for(const k of ['name','studentNo','grade','administrativeClass','competitionClass','phone','idCard','parentPhone','address','remarks'])data[k]=form[k];
            const saved=await api('roster/students',data);
            if(!id){reset();state.tab='students';await open(saved.id);}
            else await open(state.id);
            notify('学生档案已保存');
        });
        if(award)node.querySelector('#rp-awards .rp-entry:last-child [name="event"]').focus();
    }
    async function saveBatch(op) {
        const ids=[...state.checked], versions=Object.fromEntries(ids.map(id=>[id,find(id)?.version]));
        if(!ids.length)return;
        const title={activate:'设为在读',deactivate:'设为退赛',delete:'删除学生',group:'批量调整'}[op];
        const linked=ids.filter(id=>state.series.get(id)?.length);
        if(op==='delete'&&linked.length) {
            modal('已关联成绩','<p>'+linked.length+' 名学生关联历史成绩</p>'+button('设为退赛','deactivate','','rp-main'));return;
        }
        const content=op==='group'?'<div class="rp-fields">'+groupFields({})+'</div>'+helpers()+
            '<label class="rp-inline"><input type="checkbox" name="clearGroup">移出竞赛班</label>':'';
        modal(title+' · '+ids.length+' 人','<p>'+h(ids.slice(0,10).map(id=>find(id).name).join('、'))+(ids.length>10?'…':'')+'</p>'+content,async form=>{
            const changes=op==='group'?Object.fromEntries(Object.entries(form).filter(([k,v])=>k!=='clearGroup'&&v.trim())):{isActive:op==='activate'};
            if(form.clearGroup)changes.competitionClass='';
            if(!Object.keys(changes).length)throw Error('请选择变更内容');
            await api('roster/batch',{ids,versions,changes,action:op==='delete'?'delete':'update'});
            state.checked.clear();await open();notify(title+'已完成');
        },op==='delete'?'确认删除':'确认');
    }
    function importDialog(kind=state.tab==='awards'?'awards':'students'){
        const file=kind==='legacy';
        const header=file?'':kind==='awards'?'姓名\t赛事\t年份\t奖项等级':'姓名\t年级\t竞赛班\t行政班\t学生电话\t家长电话\t身份证号\t家庭住址\t备注\t学号';
        const title={students:'导入学生',awards:'导入获奖记录',legacy:'导入旧版档案'}[kind];
        const body=choose([['students','学生名册'],['awards','获奖记录'],['legacy','旧版档案']],'import-kind',kind)+
            '<div class="rp-file"><input type="file" accept="'+(file?'.json':'.xlsx,.xls,.csv,.tsv,.txt')+'" name="file"><div class="rp-sheets"></div></div>'+
            (file?'':'<label>粘贴表格<textarea name="data" rows="7" placeholder="'+h(header)+'"></textarea></label>')+
            '<div class="rp-preview" aria-live="polite"></div>';
        let checked=null,revision=0;
        const node=modal(title,body,async(form,node)=>{
            const preview=node.querySelector('.rp-preview'),job=revision;
            const stale=()=>job!==revision||!node.open;
            // Submit the exact worksheet that passed the last preview.
            const commit=checked!==null;
            let text=String(form.data||'');
            if(!commit&&form.file?.size){
                if(file)text=await form.file.text();
                else{
                    const source=new FormData();
                    source.set('file',form.file);
                    const selected=form.sheet||'0';
                    const result=await api('results/decode-sheet?page='+encodeURIComponent(selected),source);
                    if(stale())return false;
                    text=result.rows.map(row=>row.map(cell=>'"'+String(cell).replaceAll('"','""')+'"').join('\t')).join('\n');
                    node.querySelector('.rp-sheets').innerHTML=result.sheets.length>1?
                        '<label>工作表<select name="sheet">'+options(result.sheets.map((name,i)=>[i,name]),selected)+'</select></label>':'';
                }
            }
            if(stale())return false;
            if(!commit&&!text.trim())throw Error(file?'请选择 JSON 文件':'请选择文件或粘贴表格');
            const payload={kind,data:checked??(file?JSON.parse(text.replace(/^\uFEFF/,'')):text),commit};
            const controls=[...node.querySelectorAll('input,select,textarea,button[type=button]')];
            if(commit)controls.forEach(t=>t.disabled=true);
            let report;
            try{report=await api('roster/import',payload);}
            finally{if(commit)controls.forEach(t=>t.disabled=false);}
            if(stale())return false;
            node.querySelector('.rp-error').textContent='';
            const stats=['新增 '+report.added,'更新 '+report.changed,'相同 '+report.same];
            if(file)stats.push('考试 '+report.exams,'成绩 '+report.scores);
            if(report.errors?.length){
                preview.innerHTML='<p>待核对 '+report.errors.length+' 行</p>'+report.errors.slice(0,10).map(x=>'<p>'+h(x)+'</p>').join('');
                return false;
            }
            if(!payload.commit){
                preview.innerHTML='<p>'+h(stats.join('　'))+'</p>';
                node.querySelector('[type=submit]').textContent='确认导入';
                checked=payload.data;
                return false;
            }
            reset();state.tab=kind==='awards'?'awards':'students';await open();
            if(file) window.Campus.refresh?.(true).catch(()=>{});
            notify(stats.join(' · '));
        },'预检');
        node.addEventListener('input',event=>{
            const source=event.target.name;
            if(source==='file'||source==='data'){
                node.querySelector('.rp-sheets').replaceChildren();
                if(source==='file'&&!file)node.querySelector('[name=data]').value='';
                if(source==='data')node.querySelector('[name=file]').value='';
            }
            revision++;
            checked=null;
            node.querySelector('[type=submit]').textContent='预检';
            node.querySelector('.rp-preview').textContent='';
            node.querySelector('.rp-error').textContent='';
        });
    }
    const quantile=(xs,q)=>{
        if(!xs.length)return null;
        const a=[...xs].sort((x,y)=>x-y), k=(a.length-1)*q, i=Math.floor(k);
        return a[i]+(a[Math.ceil(k)]-a[i])*(k-i);
    };
    const codeOf=e=>e.paperKey?window.Campus.paperCode(e.paperKey):e.paperType||'';
    function yearsOf(data){
        return unique(data.map(e=>e.date.slice(0,4))).map(year=>{
            const rows=data.filter(e=>e.date.startsWith(year)), ts=rows.map(e=>e.t);
            return [year,rows.length,Math.max(...ts),quantile(ts,.5),Math.min(...ts),mean(rows.map(e=>e.rate)),mean(rows.map(e=>e.percentile)),mean(rows.map(e=>e.rank))];
        });
    }
    function changes(data){
        if(data.length<3)return [];
        const k=Math.min(3,Math.floor(data.length/2)), prior=data.slice(-2*k,-k), recent=data.slice(-k);
        const delta=key=>mean(recent.map(e=>e[key]))-mean(prior.map(e=>e[key]));
        return [signals(data).join('、')||'平稳',k,delta('t'),delta('percentile'),std(data.slice(-6).map(e=>e.t))];
    }
    function timeline(s,rows) {
        const records=[...s.gradeHistory].sort((a,b)=>a.startDate.localeCompare(b.startDate))
            .map(g=>[g.startDate,g.endDate,g.grade,'档案']);
        const history=[];
        for(const r of rows){
            const prior=history.at(-1),source=gradeOrigin(r.gradeSource);
            if(prior&&prior[2]===r.effectiveGrade&&prior[3]===source)prior[1]=r.date;
            else history.push([r.date,r.date,r.effectiveGrade,source]);
        }
        return records.concat(history);
    }
    const annualHead=['年份','考试数','最高 T','中位 T','最低 T','平均得分率 (%)','平均百分等级','平均名次'];
    const signalHead=['成绩变化','每段场次','T 均值变化','百分等级变化','最近六场 T 标准差'];
    const sectionNames={students:'学生名册',classes:'班级概况',growth:'成长矩阵',awards:'获奖记录',compare:'跨卷对比',person:'个人成长'};
    const gradeOrigin=source=>({record:'当场名册',history:'年级变更',inferred:'届别推算',profile:'录入届别',empty:'待补'})[source]||'档案';
    const recordHead=['日期','考试','试卷编号','成绩编号','届别','届别依据','竞赛班','得分','满分','得分率 (%)','班均 (%)','同届均分率 (%)','全场均分率 (%)','名次','人数','T 值','百分等级'];
    const recordData=e=>[e.date,e.name,codeOf(e),Campus.examCode(e),e.effectiveGrade,gradeOrigin(e.gradeSource),e.effectiveClass,e.rawScore,e.totalScore,e.rate,e.peerRate,e.gradeRate,e.avgRate,e.rank,e.count,e.t,e.percentile];
    // Build chart nodes for the selected data, independently of the paged on-screen table.
    function chartNode(html,selector) {
        const holder=document.createElement('div');
        holder.innerHTML=html;
        return holder.querySelector(selector);
    }
    function heatNode(people,rows,exams,metric,style) {
        const box=document.createElement('div');box.className='rp-table rp-matrix';
        const table=document.createElement('table');box.append(table);
        const header=table.createTHead().insertRow();
        header.insertCell().textContent='学生 · '+metricName(metric);
        for (const exam of exams)header.insertCell().textContent=exam.date.slice(2)+' '+exam.name;
        const body=table.createTBody();
        for (const person of people){
            const items=new Map(rows(person).map(e=>[e.id,e])), line=body.insertRow();
            line.insertCell().textContent=[person.name,current(person),person.competitionClass].filter(Boolean).join(' · ');
            for (const exam of exams) {
                const cell=line.insertCell(),data=items.get(exam.id),v=data?.[metric];
                if(!Number.isFinite(v)){cell.textContent='—';continue;}
                const rate=Math.max(0,Math.min(1,(metric==='t'?(v-25)*2:v)/100));
                cell.style.cssText=VisualTheme.heatStyle(rate);
                cell.textContent=style==='blank'?'':style==='grade'?num(data.rawScore,4):num(v);
            }
        }
        return table;
    }
    function exportContext(scope='current',idsOnly=false,personId=state.id) {
        const all=scope==='all',tab=personId?'person':state.tab;
        const chosen=scope==='selected'||scope==='current';
        const selected=chosen&&state.checked.size&&tab==='students';
        let people=personId?state.people.filter(s=>s.id===personId):all?state.people:lists();
        if(selected)people=people.filter(s=>state.checked.has(s.id));
        if(!all&&tab==='compare'&&compareIds.size)people=people.filter(s=>compareIds.has(s.id));
        const person=personId?find(personId):null;
        const byStudent=new Map(people.map(s=>[s.id,(state.series.get(s.id)||[]).filter(x=>all||(
            range(x)&&(tab!=='compare'||!state.comparedPaper||paperRef(x)===state.comparedPaper)))]));
        const rows=s=>byStudent.get(s.id)||[];
        if(['compare','growth'].includes(tab))people=people.filter(s=>rows(s).length);
        let awards=tab==='awards'&&!all?awardRows(people):awardsOf(people);
        if(tab==='awards'){
            if(chosen&&state.awardChecks.size)awards=awards.filter(a=>state.awardChecks.has(a.key));
            const included=new Set(awards.map(a=>a.student.id));
            people=people.filter(s=>included.has(s.id));
        }
        const layout=tab==='growth'?heatLayout(people,rows):null;
        people=layout?layout.records:sorted(people,rows);
        const ids=new Set(people.flatMap(s=>rows(s).map(e=>e.id)));
        const exams=layout?layout.exams:state.exams.filter(e=>ids.has(e.id));
        if(idsOnly)return {studentIds:people.map(s=>s.id),examIds:exams.map(e=>e.id)};
        const tables=[],charts=[];
        const put=(name,head,items)=>tables.push({name,rows:[head,...items]});
        const chart=(name,selector)=>{const node=root()?.querySelector(selector);if(node)charts.push({name,node});};
        const rosterRows=people.map(s=>[s.name,s.studentNo,current(s),s.competitionClass,s.administrativeClass,s.isActive?'在读':'退赛',rows(s).length,s.awards.length,s.id,trajectoryText(s,rows(s)),awardText(s)]);
        const addRoster=()=>put('学生名册',['姓名','学号','届别','竞赛班','行政班','状态','考试次数','获奖次数','学生编号','年级轨迹','获奖'],rosterRows);
        const addAwards=()=>put('获奖记录',['姓名','学号','赛事','年份','奖项等级','获奖届别','竞赛班','获奖编号'],awards.map(a=>[a.student.name,a.student.studentNo,a.name,a.year,a.level,a.grade,a.student.competitionClass,a.id]));
        const addMatrix=metric=>put('成长矩阵 · '+metricName(metric),['姓名','学号','届别','竞赛班',...exams.map(e=>[e.date,e.name,Campus.examCode(e),codeOf(e)].filter(Boolean).join(' '))],
            people.map(s=>{
                const index=new Map(rows(s).map(r=>[r.id,r[metric]]));
                return [s.name,s.studentNo,current(s),s.competitionClass,...exams.map(e=>index.get(e.id)??null)];
            }));
        const addSignals=()=>put('成长信号',['姓名','学号',...signalHead],people.filter(s=>rows(s).length>=3).map(s=>[s.name,s.studentNo,...changes(rows(s))]));
        if(person) {
            const data=rows(person);
            put('个人成绩',recordHead,data.map(recordData));
            put('年度摘要',annualHead,yearsOf(data));
            put('年级轨迹',['起始日期','截至日期','届别','依据'],timeline(person,data));
            addSignals();addAwards();addRoster();
            if(personId===state.id&&(all||(!state.start&&!state.end&&!state.examSet))&&state.info.topics?.length){
                put('个人主考点',['学科','专题','主考点','题数','得分','满分','得分率 (%)'],state.info.topics.map(t=>[t.subject,t.module,t.topic,t.count,t.earned,t.possible,t.rate]));
            }
            if(data.length)charts.push({name:'个人成长',node:chartNode(spark(data), 'svg'),subtitle:person.name+' · '+trendLines.filter(([key])=>state.lines.has(key)).map(([,title])=>title).join('、')});
        }else if(tab==='awards'){
            addAwards();addRoster();
        }else if(tab==='students'){
            addRoster();addAwards();addSignals();
        }else if(tab==='classes'){
            const groups=new Map();
            for(const s of people){
                const key=JSON.stringify([current(s),s.competitionClass]);
                if(!groups.has(key))groups.set(key,[]);
                groups.get(key).push(s);
            }
            put('班级概况',['届别','竞赛班','在读','总人数','获奖','最近考试','日期','参考人数','平均得分率 (%)'],[...groups.values()].map(group=>{
                const latest=group.flatMap(rows).sort((a,b)=>b.date.localeCompare(a.date))[0];
                const recent=latest?group.flatMap(rows).filter(e=>e.id===latest.id):[];
                return [current(group[0]),group[0].competitionClass,group.filter(s=>s.isActive).length,group.length,awardsOf(group).length,latest?.name||'',latest?.date||'',recent.length,mean(recent.map(e=>e.rate))];
            }));
            addRoster();
        }else{
            if(tab==='compare'){
                const events=comparisonEvents(people,rows);
                put('跨卷统计 · '+metricName(state.metric),['日期','考试','成绩编号','试卷编号','人数','均值','中位数','最低值','最高值','标准差'],
                    events.map(e=>{
                        const vals=[...e.buckets.values()].flatMap(g=>g.map(x=>x.value));
                        return [e.exam.date,e.exam.name,Campus.examCode(e.exam),codeOf(e.exam),vals.length,mean(vals),quantile(vals,.5),Math.min(...vals),Math.max(...vals),std(vals)];
                    }));
                put('跨卷分组 · '+metricName(state.metric),['日期','考试','成绩编号','试卷编号','分组','人数','均值','中位数','最低值','最高值','标准差'],
                    events.flatMap(e=>[...e.buckets.entries()].map(([k,arr])=>{
                        const v=arr.map(z=>z.value);
                        return [e.exam.date,e.exam.name,Campus.examCode(e.exam),codeOf(e.exam),compareMode==='people'?find(k).name:k,v.length,mean(v),quantile(v,.5),Math.min(...v),Math.max(...v),std(v)];
                    })));
                if(events.length){
                    if(!all&&state.compareView==='trend')chart('分组趋势','.rp-chart:not(.rp-density) svg');
                    charts.push({name:'跨卷统计趋势',node:chartNode(summaryChart(events),'svg'),subtitle:metricName(state.metric)+' · 最高、中位、均值、最低'});
                    charts.push({name:'山峦图',node:chartNode(density(events,state.metric),'svg'),subtitle:metricName(state.metric)+' · '+events.length+' 场'});
                }
            }
            addMatrix(state.metric);for(const [key] of metrics)if(key!==state.metric)addMatrix(key);
            put('成绩明细',['姓名','学号',...recordHead],people.flatMap(s=>rows(s).map(e=>[s.name,s.studentNo,...recordData(e)])));
            addSignals();
            if(tab==='growth'&&people.length&&exams.length) {
                const metric=state.metric,style=state.heatText;
                let node;
                charts.push({name:'成长热图',subtitle:metricName(metric)+' · '+people.length+' 人 · '+exams.length+' 场',
                    get node(){return node ||= heatNode(people,rows,exams,metric,style);}});
            }
        }
        return {title:person?person.name+' · 个人成长':sectionNames[tab],studentId:personId,studentIds:people.map(s=>s.id),examIds:exams.map(e=>e.id),tab,tables,charts};
    }
    async function handleClick(e) {
        const box=e.target.closest('[data-check]');
        if(box){
            const list=box.closest('tbody');
            const last=list.querySelector('[data-range-start]');
            if(e.shiftKey&&last){
                const inputs=[...list.querySelectorAll('[data-check]')];
                const [a,b]=[inputs.indexOf(last),inputs.indexOf(box)].sort((x,y)=>x-y);
                for(const item of inputs.slice(a,b+1))state.checked[box.checked?'add':'delete'](item.dataset.check);
            }
            last?.removeAttribute('data-range-start');
            box.setAttribute('data-range-start','');
            return;
        }
        const t=e.target.closest('[data-r]');
        if(!t)return;
        const {r,id}=t.dataset;
        try {
            switch(r) {
              case 'student': origin=capture();dialog?.close();return window.Campus.student(id);
              case 'result': dialog?.close();return t.dataset.student||state.id?window.Campus.mark(id,t.dataset.student||state.id):window.Campus.results(id);
              case 'paper': dialog?.close();return window.Campus.paper(id);
              case 'back': if(origin){const prior=origin;origin=null;return open('',prior);}return window.Campus.student('');
              case 'grade-filter':gradePicker();break;
              case 'tab':if((state.tab==='awards')!==(id==='awards'))state.gradeSet.clear();state.tab=id;state.examSet=null;compareIds.clear();state.comparedPaper='';resetPage();state.start=state.end='';state.event=state.awardYear=state.level='';if(id==='awards')state.signal='';render();
                root().querySelector('[data-r=tab].is-picked')?.focus({preventScroll:true});break;
              case 'compare-view':state.compareView=id;state.page=0;render(true);break;
              case 'heat-text':state.heatText=id;render(true);break;
              case 'mode':compareMode=id;state.page=0;render();break;
              case 'compare-picked':return window.Campus.compareStudents([...state.checked]);
              case 'compare-clear':compareIds.clear();resetPage();render();break;
              case 'metric':state.metric=id;render();break;
              case 'sort':if(state.heatSort){state.heatSort='';}state.desc=state.sort===id?!state.desc:!['name','grade','competitionClass','studentNo','administrativeClass','enrolled','phone','parentPhone','idCard','address','remarks'].includes(id);state.sort=id;state.page=0;render(true);break;
              case 'page': {
                  const left=root().querySelector('.rp-table')?.scrollLeft||0;
                  state.page=Number(id);render(true);
                  const table=root().querySelector('.rp-table');
                  if(table) {
                      table.scrollLeft=left;
                      const pane=root().closest('#rosterWorkspaceSection');
                      if(pane && table.getBoundingClientRect().top<pane.getBoundingClientRect().top) {
                          pane.scrollTop+=table.getBoundingClientRect().top-pane.getBoundingClientRect().top;
                      }
                  }
                  break;
              }
              case 'heat':state.heatPage=Number(id);render(true);break;
              case 'contact':await showContact(id);break;
              case 'hide-contact':root().querySelector('.rp-contact').innerHTML=button('联系方式与备注','contact',state.id,'rp-plain','address-card');break;
              case 'columns':columnsDialog();break;
              case 'default-cols':dialog.querySelectorAll('.rp-column-choice input').forEach(t=>t.checked=defaultCols.some(([k])=>k===t.name));break;
              case 'award-mode':state.awardMode=id;state.awardSort='year';state.awardDesc=true;state.page=0;render(true);break;
              case 'award-sort':state.awardDesc=state.awardSort===id?!state.awardDesc:id==='year'||id==='count';state.awardSort=id;state.page=0;render(true);break;
              case 'clear-awards':state.awardChecks.clear();syncSelection();root().querySelector('thead [data-awards]')?.focus({preventScroll:true});break;
              case 'delete-awards':deleteAwards();break;
              case 'awards-of':{const s=find(id);reset();state.query=s.studentNo||s.name;state.tab='awards';render();break;}
              case 'award-level':state.level=state.level===id?'':id;resetPage();render();break;
              case 'reset':reset();render();break;
              case 'clear':root().querySelector('[data-range-start]')?.removeAttribute('data-range-start');state.checked.clear();syncSelection();root().querySelector('[data-check-all]')?.focus({preventScroll:true});break;
              case 'group-list':case 'group-growth':{
                  const s=find(id);state.tab=r==='group-list'?'students':'growth';state.gradeBasis='current';state.gradeSet=new Set([current(s)||'_']);state.group=s.competitionClass||'_';resetPage();render();break;
              }
              case 'all-dates':state.start=state.end='';state.examSet=null;render();break;
              case 'exams':examPicker();break;
              case 'fit':state.fit=!state.fit;render();break;
              case 'trend-mode':state.trendMode=id;render();break;
              case 'line':if(state.lines.has(id)){if(state.lines.size>1)state.lines.delete(id);}else state.lines.add(id);render();break;
              case 'edit':case 'edit-award':case 'new':await edit(id,r==='edit-award');break;
              case 'add-award':{
                  modal('新增获奖记录','<label>学生<select name="sid" required>'+options([['','选择学生'],...sorted(lists()).map(s=>[s.id,[s.name,s.grade,s.competitionClass,s.studentNo].filter(Boolean).join(' · ')])],'')+'</select></label>',
                      async form=>{await edit(form.sid,true);},'下一步');break;
              }
              case 'entry':{
                  const box=dialog.querySelector('#rp-'+id);
                  box.insertAdjacentHTML('beforeend',arrayItem(id));box.lastElementChild.querySelector('input').focus();break;
              }
              case 'remove-entry':t.closest('.rp-entry').remove();break;
              case 'activate':case 'deactivate':case 'delete':case 'group':await saveBatch(r);break;
              case 'dismiss':dialog.close();break;
              case 'import':importDialog();break;
              case 'import-kind':importDialog(id);break;
              case 'export':window.ExportCenter.open('roster');break;
              case 'insights': {
                  const context=exportContext('current',true);
                  if(!context.examIds.length||!context.studentIds.length){notify('当前范围内的成绩为 0 条');break;}
                  return window.Campus.insights({studentIds:context.studentIds,examIds:context.examIds});
              }
            }
        }catch(error){if(dialog?.open)dialog.querySelector('.rp-error').textContent=error.message;else notify(error.message);}
    }
    let compareIds=new Set(), compareMode='grades';
    const paperRef=r=>r.paperKey?JSON.stringify([r.paperKey,r.paperRevision||r.id]):(r.paperType?'alias:'+r.paperType:'');
    function comparisonEvents(people,getRows){
        const metric=state.metric,mode=compareMode;
        const events=new Map();
        for (const student of people) {
            for(const r of getRows(student)) {
                if(!events.has(r.id))events.set(r.id,{exam:r,buckets:new Map()});
                const key=mode==='people'?student.id:mode==='groups'?[r.effectiveGrade||'届别待填',r.effectiveClass||'待分班'].join(' · '):r.effectiveGrade||'届别待填';
                const map=events.get(r.id).buckets;
                if(!map.has(key))map.set(key,[]);
                map.get(key).push({student,value:r[metric]});
            }
        }
        const ordered=[...events.values()].sort((a,b)=>a.exam.date.localeCompare(b.exam.date));
        return ordered;
    }
    function density(events,metric){
        if(!events.length)return '';
        const data=events.map(e=>{
            const values=[...e.buckets.values()].flatMap(g=>g.map(x=>x.value));
            return {exam:e.exam,v:values,mean:mean(values),dev:std(values)};
        });
        const low=Math.min(0,...data.map(e=>Math.min(...e.v))),high=Math.max(100,...data.map(e=>Math.max(...e.v)));
        const width=960,height=63*data.length+58,x=v=>273+(v-low)*520/(high-low);
        const guides=[0,25,50,75,100].map(v=>'<path class="rp-grid" d="M'+x(v)+' 29V'+(height-23)+'"/><text text-anchor="middle" x="'+x(v)+'" y="17">'+v+'</text>').join('');
        const lines=data.map(({exam,v,mean:avg,dev},i)=>{
            const base=61+i*63, bandwidth=Math.max(2,1.06*dev*Math.pow(v.length,-0.2));
            const seq=Array.from({length:101},(_,j)=>{
                const point=low+j*(high-low)/100;
                return [x(point),v.reduce((sum,value)=>sum+Math.exp(-0.5*((point-value)/bandwidth)**2),0)/v.length/bandwidth];
            });
            const scale=Math.max(...seq.map(p=>p[1]));
            const pts=seq.map(([pos,y])=>pos.toFixed(2)+','+(base-32*y/scale).toFixed(2)).join(' ');
            const label=exam.name.length>16?exam.name.slice(0,15)+'…':exam.name;
            return '<g tabindex="0" role="button" data-r="result" data-id="'+h(exam.id)+'" data-viz="'+h(exam.name)+'" data-note="'+h(exam.date+' · '+v.length+' 人')+'" data-stat="均值 '+num(avg)+' · 中位数 '+num(quantile(v,.5))+'">'+
                '<text x="7" y="'+(base-15)+'">'+h(label)+'</text><text x="7" y="'+(base+3)+'">'+h(exam.date)+' · '+v.length+' 人</text>'+
                '<polygon points="'+x(low)+','+base+' '+pts+' '+x(high)+','+base+'"/><path d="M'+x(avg)+' '+(base-35)+'V'+base+'" class="rp-mean"/>'+
                '<text x="812" y="'+(base-10)+'">均值 '+num(avg)+'</text><text x="812" y="'+(base+6)+'">中位 '+num(quantile(v,.5))+'</text></g>';
        }).join('');
        return '<div class="rp-chart rp-density"><svg role="img" aria-label="'+metricName(metric)+'分布" viewBox="0 0 '+width+' '+height+'">'+guides+lines+'</svg></div>';
    }
    function summaryChart(events){
        const specs=[['max','最高','var(--viz-3)'],['median','中位','var(--viz-2)'],['mean','均值','var(--camp-accent)'],['min','最低','var(--viz-1)']];
        const rows=events.map(e=>{
            const vals=[...e.buckets.values()].flatMap(g=>g.map(x=>x.value));
            return {...e.exam,mean:mean(vals),median:quantile(vals,.5),max:Math.max(...vals),min:Math.min(...vals)};
        });
        return spark(rows,specs,'跨届统计趋势');
    }
    function summaries(events){
        return summaryChart([...events].reverse())+table(['日期','考试','试卷编号','人数','均值','中位数','标准差','最低','最高'],events.map(e=>{
            const vs=[...e.buckets.values()].flatMap(g=>g.map(x=>x.value));
            return row([h(e.exam.date),fmtExam(e.exam),fmtPaper(e.exam),vs.length,num(mean(vs)),num(quantile(vs,.5)),num(std(vs)),num(Math.min(...vs)),num(Math.max(...vs))]);
        }));
    }
    function comparison(people) {
        const metric=state.metric, mode=compareMode;
        const codes=new Map(), linked=state.exams.filter(range).filter(paperRef);
        for (const exam of linked) {
            const key=paperRef(exam), rec=codes.get(key)||{label:exam.paperKey?window.Campus.paperCode(exam.paperKey)+(exam.paperState==='current'?'':' · 历史版'):'旧卷号 '+exam.paperType,n:0};
            rec.n++;codes.set(key,rec);
        }
        const controls='<div class="rp-actions rp-views">'+choose([['grades','跨届'],['groups','同届分班'],['people','个人']],'mode',mode)+
            choose(metrics,'metric',metric)+choose([['trend','分组趋势'],['density','山峦图'],['summary','统计量']],'compare-view',state.compareView)+filter('comparedPaper','全部试卷',[...codes].map(([k,r])=>[k,r.label+' · '+r.n+' 次']))+
            (compareIds.size?button('全体学生','compare-clear'):'')+'</div>';
        const ordered=comparisonEvents(people,s=>history(s.id).filter(e=>!state.comparedPaper||paperRef(e)===state.comparedPaper));
        const names=unique(ordered.flatMap(e=>[...e.buckets.keys()]));
        if(!names.length)return controls+empty('当前范围内的成绩为 0 条');
        if(state.compareView==='density')return controls+density(ordered,metric);
        if(state.compareView==='summary')return controls+summaries([...ordered].reverse());
        const label=key=>mode==='people'?find(key).name:key;
        const average=(event,key)=>mean((event.buckets.get(key)||[]).map(x=>x.value));
        const cell=(event,key)=>{
            const vals=(event.buckets.get(key)||[]).map(x=>x.value);
            if(!vals.length)return '—';
            const value=mean(vals);
            return button(numeric(value,metric)+(mode==='people'?'':' · '+vals.length+'人'),'result',event.exam.id,'rp-link');
        };
        const heads=['日期','考试','试卷编号',...names.map(key=>mode==='people'?fmtStudent(find(key)):h(key))];
        const palette=Array.from({length:10},(_,i)=>'var(--viz-'+i+')');
        const specs=names.map((key,i)=>['group'+i,label(key),palette[i]]);
        const graph=names.length<=palette.length?spark(ordered.map(e=>({
            ...e.exam,...Object.fromEntries(names.map((key,i)=>['group'+i,average(e,key)]))
        })),specs,'分组趋势 · '+metricName(metric)):summaryChart(ordered);
        const rows=page([...ordered].reverse()).map(e=>row([h(e.exam.date),fmtExam(e.exam),fmtPaper(e.exam),...names.map(key=>cell(e,key))]));
        return controls+graph+table(heads,rows)+pager(ordered.length);
    }
    window.Roster={open,importDialog,capture,exportContext,currentId:()=>state.id};
})();

