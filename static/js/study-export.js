(() => {
'use strict';
const {api,esc:h,fmt,cache,paperCode:code}=Campus;
const dateText=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Hong_Kong'}).format(new Date());
const view=document.getElementById('exportView');
const $=id=>view.querySelector('#'+id);
const icon=n=>'<i aria-hidden="true" class="fa-solid fa-'+n+'"></i>';
const btn=(action,title,kind='',val='')=>`<button type="button" class="ot-btn ${kind}" data-ot="${action}" data-key="${h(val)}">${title}</button>`;
const nice=name=>String(name||'BioBank').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').trim().slice(0,102);
const modules={dashboard:'工作台',results:'成绩分析',roster:'学生档案',insights:'学情分析',analysis:'考点分析',originals:'试卷管理',records:'我的试卷',paper:'选题组卷',bank:'题目管理'};
const formats={xlsx:['Excel','file-excel'],csv:['CSV','file-csv'],html:['离线报告','file-lines'],png:['图片','image'],zip:['组合包','box-archive']};
let model={},ticket=0,busy=false;
const summary=info=>'<span class="ot-meta">'+h(info)+'</span>';
const warn=message=>{if($('otStatus')){$('otStatus').textContent=message;}};
function lock(val){busy=val;view.querySelectorAll(':is(#otNav,#otMain,#otActions) :is(button,input,select)').forEach(b=>{if(val){b.dataset.was=String(+b.disabled);b.disabled=true;}else if(b.dataset.was!=null){b.disabled=!!Number(b.dataset.was);delete b.dataset.was;}});}
function download(name,blob){
    const link=document.createElement('a');
    link.href=URL.createObjectURL(blob);link.download=nice(name.replace(/\.[^.]+$/,''))+(name.match(/\.[^.]+$/)?.[0]||'');
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
}
function csv(rows){
    const cell=v=>{
        const s=String(v??'');
        return '"'+(typeof v==='string'&&/^\s*[=+@-]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
    };
    return new Blob(['\uFEFF'+rows.map(row=>row.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
}
async function binary(path,data){
    const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
    if(!res.ok){
        const err=await res.json().catch(()=>({}));
        throw Error(err.detail||err.message||'导出失败 · '+res.status);
    }
    return res.blob();
}
const toBlob=(canvas)=>new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('图像尺寸超出范围')),'image/png'));
const dataUrl=blob=>new Promise((resolve,reject)=>{const f=new FileReader();f.onload=()=>resolve(f.result);f.onerror=reject;f.readAsDataURL(blob);});
function board(width,height,title,subtitle){
    const canvas=document.createElement('canvas');
    const scale=Math.min(2.5,15000/width,15000/(height+100),Math.sqrt(33000000/(width*(height+100))));
    canvas.width=Math.ceil(width*scale);canvas.height=Math.ceil((height+100)*scale);
    const ctx=canvas.getContext('2d');ctx.scale(scale,scale);
    const dark=document.documentElement.classList.contains('dark');
    const colors=window.VisualTheme.palette();
    ctx.fillStyle=colors.surface;ctx.fillRect(0,0,width,height+100);
    ctx.fillStyle=colors.ink;ctx.font='bold 22px "Microsoft YaHei"';ctx.fillText(title,22,36,width-130);
    ctx.fillStyle=colors.accent;ctx.font='bold 17px Arial';ctx.fillText('BioBank',width-98,36);
    ctx.font='14px "Microsoft YaHei"';ctx.fillText(subtitle,22,62,width-44);
    ctx.translate(0,80);return {canvas,ctx,dark,colors};
}
function heatImage(node,title,subtitle){
    const rows=[...node.rows],columns=rows.reduce((max,r)=>Math.max(max,r.cells.length),1);
    const w=Math.max(650,240+(columns-1)*94), height=rows.length*32+36;
    const {canvas,ctx,dark,colors}=board(w,height,title,subtitle);
    ctx.textBaseline='middle';
    rows.forEach((row,i)=>[...row.cells].forEach((cell,j)=>{
        const x=j?220+(j-1)*94:18, y=i*32+(i?14:0), cw=j?94:202;
        const rich=cell.querySelector('button')||cell;
        const s=getComputedStyle(cell), sub=getComputedStyle(rich);
        const background=[sub.backgroundColor,s.backgroundColor].find(v=>v&&v!=='rgba(0, 0, 0, 0)'&&v!=='transparent');
        ctx.fillStyle=background||(i===0?colors.soft:colors.canvas);
        ctx.fillRect(x,y,cw-1,i?31:45);
        ctx.fillStyle=background?sub.color:(colors.ink);
        ctx.font=(i===0?'bold ':'')+'13px "Microsoft YaHei"';
        const text=[...rich.childNodes].map(c=>c.textContent.trim()).filter(Boolean).join(' ').replace(/\s+/g,' ');
        if(!i&&ctx.measureText(text).width>cw-14){
            const date=text.match(/^(?:\d{4}-)?\d\d-\d\d/);
            const first=date?date[0]:text.slice(0,6);
            ctx.fillText(first,x+7,y+12,cw-14);
            const rest=text.slice(first.length).trim();
            ctx.fillText(rest.length>9?rest.slice(0,8)+'…':rest,x+7,y+32,cw-14);
        }else ctx.fillText(text,x+7,y+(i?16:23),cw-14);
    }));
    return canvas;
}
async function chartImage(chart,ctx){
    const {node,name}=chart;
    const subtitle=(chart.subtitle||ctx.title)+'   ·   '+dateText();
    const holder=document.createElement('div');
    holder.className='ot-stage';holder.setAttribute('aria-hidden','true');
    const parent=ctx.module==='insights'?'insightsView':ctx.module==='results'?'resultsView':'rosterView';
    if (ctx.module==='analysis') holder.classList.add('ot-analysis','analysis-shell');
    const container=node.isConnected?node.parentElement:document.getElementById(parent);
    (container?.getClientRects().length?container:document.body).append(holder);
    const svg=node.tagName.toLowerCase()==='svg', table=node.tagName.toLowerCase()==='table';
    const clone=node.cloneNode(true);
    holder.classList.add(...Array.from(node.parentElement?.classList||[]).filter(c=>/^(rp-|iv-|gb-)/.test(c)));
    holder.append(clone);
    try{
        if(table)return await toBlob(heatImage(clone,name,subtitle));
        if(svg){
            const box=clone.viewBox.baseVal;
            const w=Math.max(720,Math.min(3500,box.width||parseInt(node.getAttribute('width'))||1050));
            clone.style.cssText+=';display:block;width:'+w+'px!important;height:'+(box.height?w*box.height/box.width:440)+'px!important;max-width:none!important;max-height:none!important';
        }
        if(!svg&&node.isConnected&&node.offsetWidth&&ctx.module!=='analysis')clone.style.width=node.offsetWidth+'px';
        // Browsers paint each SVG subtree separately inside the exported foreignObject.
        const shapes='text,tspan,path,polyline,polygon,line,rect,circle,ellipse,stop,g';
        const original=(node.isConnected?node:clone).querySelectorAll(shapes);
        clone.querySelectorAll(shapes).forEach((shape,i)=>{
            const style=getComputedStyle(original[i]);
            for(const key of ['fill','stroke','stroke-width','stroke-dasharray','stroke-linecap','stroke-linejoin','fill-opacity','stroke-opacity','opacity','font-size','font-family','font-weight','text-anchor','dominant-baseline','stop-color','stop-opacity']){
                const value=style.getPropertyValue(key);
                if(value)shape.style.setProperty(key,value);
            }
        });
        const target=clone;
        const width=Math.max(1,target.scrollWidth||target.getBoundingClientRect().width),height=Math.max(1,target.scrollHeight||target.getBoundingClientRect().height);
        const stage=board(Math.max(660,width+44),height,name,subtitle);
        const img=await htmlToImage.toCanvas(target,{pixelRatio:Math.min(2.5,10000/Math.max(width,height)),width,height,skipFonts:true,
          style:{overflow:'visible',maxHeight:'none',maxWidth:'none',animation:'none',transition:'none'}});
        stage.ctx.drawImage(img,22,0,width,height);
        return await toBlob(stage.canvas);
    }finally{holder.remove();}
}
async function offline(ctx,tables,pictures){
    const figs=[],tones=window.VisualTheme.palette(false);
    for(const p of pictures)figs.push('<section><h2>'+h(p.name)+'</h2><label class="zoom"><input type="checkbox"><img alt="'+h(p.name)+'" src="'+await dataUrl(p.blob)+'"></label></section>');
    const items=tables.map(t=>'<section><h2>'+h(t.name)+'</h2><div class="grid"><table>'+t.rows.map((r,i)=>'<tr>'+r.map(v=>i?'<td>'+h(typeof v==='number'&&!Number.isInteger(v)?+v.toFixed(4):v)+'</td>':'<th>'+h(v)+'</th>').join('')+'</tr>').join('')+'</table></div></section>');
    return new Blob([`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(ctx.title)}</title>
<style>body{margin:0;background:#f3f6f8;color:#162e40;font:14px/1.65 'Microsoft YaHei',sans-serif}main{max-width:1350px;margin:30px auto;padding:0 3%}header{border-top:5px solid ${tones.accent};padding:20px 0}h1{font-size:28px;margin:4px 0}header b{color:${tones.accent}}h2{font-size:17px;margin:0 0 14px}section{margin:0 0 16px;background:white;border-radius:13px;border:1px solid #dce4eb;padding:20px}.grid{overflow:auto;max-height:74vh}table{border-collapse:separate;border-spacing:0;width:100%;font-variant-numeric:tabular-nums;font-size:13px}td,th{white-space:nowrap;padding:9px 14px;border-bottom:1px solid #e5ebef;text-align:left}th{background:${tones.soft};color:${tones.accent};position:sticky;top:0}tr:nth-child(2n){background:#f8fafc}tr:hover{background:${tones.soft}}img{max-width:100%;display:block;margin:auto}.zoom{display:block;overflow:auto;max-height:80vh;cursor:zoom-in}.zoom input{position:absolute;opacity:0}.zoom:focus-within{outline:2px solid ${tones.accent}}.zoom input:checked+img{max-width:none;cursor:zoom-out} @media print{.zoom{max-height:none;overflow:visible}.zoom input:checked+img{max-width:100%}@page{size:A4 landscape}main,section{padding:0;margin:0 0 15px}.grid{max-height:none;overflow:visible}img,tr{break-inside:avoid}table{font-size:8px;table-layout:fixed}td,th{word-break:break-all;white-space:normal;padding:3px}h2{break-after:avoid}}</style>
<main><header><b>BioBank　生物竞赛 · ${h(ctx.tab==='person'?'学生个人总结':modules[ctx.module]||'数据报告')}</b><h1>${h(ctx.title)}</h1>${h(ctx.info||'')}　${dateText()}</header>${figs.join('')}${items.join('')}</main></html>`],{type:'text/html;charset=utf-8'});
}
async function saveFiles(files,name,pack=false){
    if(!files.length) throw Error('请选择导出内容');
    if(files.length===1&&!pack)return download(files[0].name,files[0].blob);
    const entries=Object.create(null);
    for(const f of files){
        let key=f.name,k=1;
        while(entries[key])key=(++k)+'_'+f.name;
        entries[key]=new Uint8Array(await f.blob.arrayBuffer());
    }
    const content=fflate.zipSync(entries,{level:0});
    download(name+'.zip',new Blob([content],{type:'application/zip'}));
}

const paperNames={sourcePdf:'PDF 试题与答案',word:'Word 试题与答案',json:'试卷 JSON',markdown:'Markdown 试题与答案、配图',docx:'Word 试题与答案',pdf:'PDF 试题与答案',tex:'LaTeX 试题与答案',mtf:'机读答案'};
const paperPaths={sourcePdf:'export/pdf',word:'export/word',json:'package',markdown:'export/markdown'};
async function paperFiles(keys,types){
    const files=[];
    for(const key of keys){
        const source=key.startsWith('source:');
        let payload;
        for(const type of types){
            if(type!=='mtf'&&source!==Object.hasOwn(paperPaths,type))continue;
            const name=code(key)+'_'+nice(cache.papers.find(p=>p.paperKey===key)?.title)+'_'+paperNames[type];
            warn('正在生成 '+name);
            if(type==='mtf'){
                try{
                    const {blob}=await window.MtfKey.file({paperKey:key});
                    files.push({blob,name:name+'.xlsx'});
                }catch(error){throw Error(name+' · '+error.message);}
            }else if(source){
                const suffix=type==='json'?'':'?include_explanations='+!!model.includeExplanations;
                const blob=await binary('/api/bio/papers/'+encodeURIComponent(key.slice(7))+'/'+paperPaths[type]+suffix);
                files.push({blob,name:name+(type==='json'?'.json':'.zip')});
            }else{
                payload??=await window.savedExportPayload(key.slice(6));
                const target=type==='docx'?'word':type;
                const blob=await binary('/api/paper/export/'+target,
                    {...payload,include_answers:false,include_explanations:!!model.includeExplanations});
                files.push({blob,name:name+'.zip'});
            }
        }
    }
    if(types.length&&keys.length&&!files.length)throw Error('当前试卷与所选格式待匹配');
    return files;
}
async function topics(keys){
    const head=['试卷编号','标题','题序','原题号','分节','题库编号','题型','分值','难度','学科','专题','知识点编号','主考点'];
    const labels=new Map([...systemMetadata.question_types,...systemMetadata.difficulties].map(o=>[o.value,o.label]));
    const rows=[head];
    for(let i=0;i<keys.length;i++){
        if(busy)warn('正在读取题位 '+(i+1)+' / '+keys.length);
        const p=await api('/paper?paperKey='+encodeURIComponent(keys[i]));
        p.items.forEach(t=>rows.push([code(p.paperKey),p.title,t.position,t.originalNumber||t.number,t.section,t.questionId,labels.get(t.questionType)||t.questionType,t.score,labels.get(t.difficulty)||t.difficulty,t.subject,t.module,t.topicId,t.topic]));
    }
    return {name:'卷面与考点',rows};
}
function paperList(keys){
    const index=new Map(cache.papers.map(p=>[p.paperKey,p]));
    return {name:'试卷目录',rows:[['试卷编号','试卷名称','来源','年份','题量','满分','关联成绩次数','最近成绩日期'],...keys.map(k=>{
        const p=index.get(k),u=Campus.usage(k);
        const original=k.startsWith('source:') && window.BioSources?.label;
        return [code(k),original ? BioSources.corrected(p.title) : p.title,original ? BioSources.label(p) : p.source,p.year,p.count,p.totalScore,u.count,u.lastDate];
    })]};
}
function gradeList(ids){
    const keys=new Set(ids);
    return {name:'成绩汇总',rows:[['成绩编号','试卷编号','旧卷号','名称','日期','人数','满分','均分','中位数','最低分','最高分'],...cache.exams.filter(e=>keys.has(e.id)).map(e=>
        [Campus.examCode(e),code(e.paperKey),e.paperType,e.name,e.date,e.count,e.totalScore,e.mean,e.median,e.min,e.max])]};
}
async function peopleContext(){
    const {students,exams,scores}=await api('/api/roster/summary');
    const who=s=>[s.id,s.name,s.studentNo,s.currentGrade||s.grade,s.competitionClass];
    const labels=['学生编号','姓名','学号','年级','竞赛班'];
    const count=new Map();
    for(const row of scores)count.set(row.studentId,(count.get(row.studentId)||0)+1);
    return {title:'学生档案',tab:'students',studentIds:students.map(x=>x.id),tables:[
        {name:'学生名册',rows:[[...labels,'行政班','状态','参考次数','获奖次数'],...students.map(s=>[...who(s),s.administrativeClass,s.isActive?'在读':'退赛',count.get(s.id)||0,s.awards.length])]},
        {name:'获奖记录',rows:[[...labels,'赛事','年份','奖项等级'],...students.flatMap(s=>s.awards.map(a=>[...who(s),a.name,a.year,a.level]))]},
        {name:'年级轨迹',rows:[[...labels,'起始日期','截止日期','年级记录'],...students.flatMap(s=>s.gradeHistory.map(g=>[...who(s),g.startDate,g.endDate,g.grade]))]}]};
}
async function privateTable(ids,base){
    const data=await api('/api/roster/export');
    const wanted=new Set(ids);
    if(base){
        const column=base.rows[0].indexOf('学生编号'),index=new Map(data.students.map(s=>[s.id,s]));
        return {name:base.name,rows:base.rows.map((row,i)=>{
            const s=index.get(row[column]);
            if(i&&!s)throw Error('学生档案已更新，请重新打开名册');
            return [...row,...(i?[s.phone,s.parentPhone,s.idCard,s.address,s.remarks]:['学生电话','家长电话','身份证号','家庭住址','备注'])];
        })};
    }
    return {name:'联系资料',rows:[['学生编号','姓名','学生电话','家长电话','身份证号','家庭住址','备注'],...data.students.filter(s=>wanted.has(s.id)).map(s=>[s.id,s.name,s.phone,s.parentPhone,s.idCard,s.address,s.remarks])]};
}
function unique(items){return [...new Set(items.filter(Boolean))];}
async function context(area,scope,params){
    let ctx={};
    if(area==='dashboard'){
        const view=Campus.homeView();
        ctx={...view,tables:[...view.tables,gradeList(view.examIds)]};
    }else if(area==='roster')ctx=Roster.exportContext(scope);
    else if(area==='results')ctx=Gradebook.exportContext(scope);
    else if(area==='insights')ctx=Insights.exportContext(scope);
    else if(area==='analysis')ctx=BioAnalysis.exportContext();
    else if(area==='people')ctx=await peopleContext();
    else if(area==='grades'){
        const ids=params.examIds||cache.exams.map(e=>e.id);
        ctx={title:'多次成绩',tab:'list',examIds:ids,tables:[gradeList(ids)]};
    }else{
        const keys=params.paperKeys||(area==='originals'?PaperHub.exportKeys(scope):area==='records'?window.savedExportKeys():cache.papers.map(p=>p.paperKey));
        const ok=keys.filter(k=>cache.papers.some(p=>p.paperKey===k));
        ctx={title:ok.length===1?cache.papers.find(p=>p.paperKey===ok[0]).title:'试卷资料',paperKeys:ok,tables:[paperList(ok)]};
    }
    ctx={charts:[],tables:[],...ctx,module:area};
    const exams=new Set(ctx.examIds||[]);
    const keys=ctx.paperKeys||(['results','grades','insights','dashboard'].includes(area)?unique(cache.exams.filter(e=>exams.has(e.id)&&e.paperState==='current').map(e=>e.paperKey)):[]);
    ctx.paperKeys=keys;
    if(ctx.tab==='list'&&exams.size)ctx.tables.push(...await Gradebook.exportBatch([...exams]));
    ctx.info=[ctx.studentIds?ctx.studentIds.length+' 名学生':'',ctx.examIds?ctx.examIds.length+' 份成绩':'',keys.length?keys.length+' 张试卷':''].filter(Boolean).join('　·　');
    if(!ctx.info)ctx.info=modules[area]||'BioBank';
    return ctx;
}
const sections=[['grades','多次成绩','chart-column'],['people','学生与获奖','user-group'],['papers','试卷资料','file-lines'],['bank','题库导出','database'],['backup','教学档案','file-zipper']];
function open(source=document.body.dataset.workspace,params={}){
    if(busy||source==='export')return;
    if(source==='bank'&&params.pane==='import')return Campus.importPage('share');
    if(source==='results'&&document.getElementById('gbMap')||source==='dashboard'&&!Campus.homeView())source='grades';
    if(!modules[source]&&!sections.some(s=>s[0]===source))source='grades';
    Campus.exportPage({source,params,ids:source==='bank'?window.BankDelete?.selectedQuestions?.()||[]:[]});
}
async function render(entry){
    if(model.entry===entry){
        if(model.area==='bank')return window.openBankTransfer([],true);
        return;
    }
    if(busy)return;
    const {source='grades',params={}}=entry;
    model={source,params,entry,picks:{}};
    const links=sections.slice();
    if(!links.some(s=>s[0]===source))links.unshift([source,modules[source],'layer-group']);
    $('otNav').innerHTML=links.map(([a,t,i])=>btn('nav',icon(i)+h(t),'',a)).join('');
    await switchArea(entry.area||source);
}
async function switchArea(area,scope='current',params=model.picks[area]??(area===model.source?model.params:{})){
    const token=++ticket;
    model.area=area;model.scope=scope;model.entry.area=area;
    view.parentElement.scrollTop=0;
    $('bankTransfer').hidden=area!=='bank';
    $('otMain').hidden=area==='bank';
    view.querySelector('footer').hidden=area==='bank';
    view.querySelectorAll('nav button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.key===area)));
    $('otMain').innerHTML='<div class="ot-loading">'+icon('circle-notch fa-spin')+' 正在汇总…</div>';
    $('otActions').replaceChildren();warn('');
    try{
        if(area==='backup')return await overview(token);
        if(area==='bank'){
            const selected=model.entry.ids||[];
            model.entry.ids=[];
            return await window.openBankTransfer(selected);
        }
        if(area==='paper')return shortcuts();
        await Campus.refresh(false,false);
        if(token!==ticket)return;
        const ctx=await context(area,scope,params);
        if(token!==ticket)return;
        model.ctx=ctx;model.types=[];model.skip=new Set();model.fileSelection=false;
        model.format=ctx.tab==='person'||area==='insights'?'html':'xlsx';
        if((area==='originals'||area==='records')&&ctx.paperKeys.length===1)model.format='file';
        draw();
    }catch(e){if(token===ticket){$('otMain').textContent=e.message;warn('数据读取失败');}}
}
function shortcuts(){
    const targets=[['pdf','导出 PDF','file-pdf'],['word','导出 Word','file-word'],['bundle','导出 LaTeX 与 PDF','box-archive'],['coverage','考点分析','chart-column']];
    if(PaperStore.cart?.length)targets.push(['mtf','机读答案','file-excel']);
    $('otMain').innerHTML='<h3>'+h(PaperStore.meta?.title||'当前试题篮')+'</h3>'+check('cart-key','explain','答案附解析','',PaperStore.meta?.include_explanations===true)+'<div class="ot-tiles">'+targets.map(([key,label,i])=>btn('quick',icon(i)+label,'',key)).join('')+'</div>';
}
function check(type,id,title,text,selected=true){
    return `<label class="ot-check"><input type="checkbox" data-box="${type}" value="${h(id)}" ${selected?'checked':''}><span>${h(title)}</span>${text?summary(text):''}</label>`;
}
function draw(){
    const {ctx,area,scope,format}=model;
    const original=ctx.paperKeys.some(k=>k.startsWith('source:')),saved=ctx.paperKeys.some(k=>k.startsWith('saved:'));
    const paperMode=['papers','records','originals','analysis'].includes(area);
    const choose=area==='grades'||area==='papers'||area==='records'&&!model.params.paperKeys;
    const scopes=area==='originals'&&!model.params.paperKeys?[['current','当前或勾选'],['filtered','筛选结果']]:['results','roster','insights'].includes(area)?
        [['current','当前范围'],...(!ctx.studentId&&area!=='insights'?[['filtered','全部筛选结果']]:[]),['all',ctx.studentId?'全部记录':ctx.examId?'本场全部学生':'全部数据']]:[];
    const links=choose?btn('pick',area==='grades'?'选择成绩':'选择试卷'):scopes.length?`<select id="otScope" aria-label="导出范围">${scopes.map(([k,t])=>'<option value="'+k+'" '+(scope===k?'selected':'')+'>'+t+'</option>').join('')}</select>`:'';
    const individuals=area==='roster'&&['students','growth','classes'].includes(ctx.tab)&&ctx.studentIds.length;
    const types=Object.entries({...formats,...(individuals?{individual:['分人报告','user-group']}:{}),...(ctx.paperKeys.length?{file:['试卷文件','file-lines']}: {})}).filter(([k])=>k!=='png'||ctx.charts.length);
    const activeTables=['xlsx','csv','zip','html'].includes(format);
    const activeCharts=['png','html','zip'].includes(format);
    const activeFiles=['file','zip'].includes(format)&&ctx.paperKeys.length;
    const documentKinds=Object.keys(paperNames).filter(k=>k==='mtf'||(Object.hasOwn(paperPaths,k)?original:saved));
    const attr=(kind,i)=>!model.skip.has(kind+':'+i);
    const selectTools = kind=>btn('toggle','全选','plain',kind)+btn('unpick','取消选择','plain',kind);
    let blocks=[];
    if(format==='individual')blocks.push('<div class="ot-block"><div><b>个人总结 · '+ctx.studentIds.length+' 份</b>'+summary('HTML · ZIP')+'</div><div class="ot-cards">'+['成绩与年度摘要','年级轨迹','获奖记录','成长曲线与信号'].map(t=>'<span class="ot-check">'+icon('circle-check')+t+'</span>').join('')+'</div>');
    if(activeTables&&ctx.tables.length)blocks.push(`<div class="ot-block"><div><b>数据表</b>${selectTools('table')}</div>
        <div class="ot-cards">${ctx.tables.map((t,i)=>check('table',i,t.name,Math.max(0,t.rows.length-1)+' 行',attr('table',i))).join('')}
        ${ctx.paperKeys.length?check('addon','topics','卷面与考点',ctx.paperKeys.length+' 卷',model.types.includes('topics')):''}
        ${ctx.studentIds?.length&&['people','roster'].includes(area)?check('addon','private','联系资料与证件号','敏感信息',model.types.includes('private')):''}
        ${paperMode&&ctx.paperKeys.some(k=>Campus.usage(k).count)?check('addon','linked','关联成绩与矩阵','含姓名',model.types.includes('linked')):''}</div></div>`);
    if(activeCharts&&ctx.charts.length)blocks.push('<div class="ot-block"><div><b>图表</b>'+selectTools('chart')+'</div><div class="ot-cards">'+ctx.charts.map((t,i)=>check('chart',i,t.name,'',attr('chart',i))).join('')+'</div></div>');
    if(activeFiles)blocks.push('<div class="ot-block"><div><b>试卷文件</b>'+summary(ctx.paperKeys.length+' 份')+check('key','explain','答案附解析','',!!model.includeExplanations)+selectTools('file')+'</div><div class="ot-cards">'+documentKinds.map(k=>check('file',k,paperNames[k],k==='mtf'?'MTF · Excel':original&&saved?(Object.hasOwn(paperPaths,k)?'原卷':'我的试卷'):'',model.types.includes(k)||(format==='file'&&!model.fileSelection&&['word','docx'].includes(k)))).join('')+'</div></div>');
    $('otMain').innerHTML=`<div class="ot-lead"><div><h3>${h(ctx.title)}</h3>${summary(ctx.info)}</div>${links}</div>
       <div class="ot-options">${types.map(([k,[t,i]])=>btn('format',icon(i)+t,k===format?'active':'',k)).join('')}</div>
       ${blocks.join('')}<div class="ot-file"><span>文件名</span><input id="otName" maxlength="95" value="${h(model.fileName||nice(ctx.title)+'_'+dateText())}"></div>`;
    const options = view.querySelector('.ot-options');
    options.setAttribute('role','group');
    options.setAttribute('aria-label','导出格式');
    for(const button of options.children)button.setAttribute('aria-pressed',String(button.dataset.key===format));
    $('otName').setAttribute('aria-label','文件名');
    if($('otScope'))$('otScope').onchange=()=>switchArea(area,$('otScope').value);
    $('otName').oninput=()=>model.fileName=$('otName').value;
    const exportLabel={xlsx:'导出 Excel',csv:'导出 CSV',html:'导出离线报告',png:'导出图片',zip:'导出组合包',individual:'导出个人总结',file:'导出试卷'};
    $('otActions').innerHTML=btn('cancel','返回')+btn('save',icon('download')+' '+exportLabel[format],'primary');
    totals();
}
function selected(kind){
    return [...view.querySelectorAll('input[data-box="'+kind+'"]:checked')].map(c=>c.value);
}
function totals(){
    for(const button of view.querySelectorAll('[data-ot=toggle]')){
        const key=button.dataset.key;
        const boxes=view.querySelectorAll('[data-box="'+key+'"]');
        const picked=selected(key).length;
        button.textContent=picked && picked===boxes.length?'取消选择':'全选';
        const unpick=view.querySelector('[data-ot=unpick][data-key="'+key+'"]');
        unpick.hidden=!picked||picked===boxes.length;
    }
    if(model.format==='individual'){warn(model.ctx.studentIds.length+' 份独立报告');return;}
    const t=selected('table').length+selected('addon').length,c=selected('chart').length,f=selected('file').length;
    warn([t?t+' 项数据':'',c?c+' 张图':'',f?f+' 种卷面文件':''].filter(Boolean).join(' · ')||'请选择导出内容');
    const save=view.querySelector('[data-ot="save"]');if(save)save.disabled=!t&&!c&&!f;
}

async function save(){
    const {ctx,format}=model;
    const tables=selected('table').map(i=>ctx.tables[i]);
    const charts=selected('chart').map(i=>ctx.charts[i]);
    const addons=selected('addon'), types=selected('file');
    const name=nice($('otName').value)||'BioBank';
    const files=[];
    if(addons.includes('topics'))tables.push(await topics(ctx.paperKeys));
    if(addons.includes('private')){
        const n=tables.findIndex(t=>t.name==='学生名册');
        const info=await privateTable(ctx.studentIds,tables[n]);
        if(n<0)tables.push(info);else tables[n]=info;
    }
    if(format==='individual'){
        for(const id of ctx.studentIds){
            const index=files.length+1;
            warn('生成个人总结 '+index+' / '+ctx.studentIds.length);
            await new Promise(r=>requestAnimationFrame(r));
            const person=Roster.exportContext(model.scope,false,id);
            person.module='roster';
            person.info=person.examIds.length+' 份成绩';
            const images=[];
            for(const chart of person.charts)images.push({name:chart.name,blob:await chartImage(chart,person)});
            files.push({name:String(index).padStart(3,'0')+'_'+nice(person.title)+'.html',blob:await offline(person,person.tables,images)});
        }
        await saveFiles(files,name,true);warn('已生成 '+files.length+' 份个人总结');return;
    }
    if(addons.includes('linked')){
        const ids=cache.exams.filter(e=>e.paperState==='current'&&ctx.paperKeys.includes(e.paperKey)).map(e=>e.id);
        tables.push(gradeList(ids),...await Gradebook.exportBatch(ids));
    }
    if(tables.length&&(format==='zip'||format==='xlsx')){
        warn('正在生成 Excel…');
        files.push({name:name+'.xlsx',blob:await binary('/api/study/workbook',{tables:tables.map(t=>({name:t.name,rows:t.rows}))})});
    }
    if(format==='csv')tables.forEach(t=>files.push({name:(tables.length>1?nice(t.name):name)+'.csv',blob:csv(t.rows)}));
    const pictures=[];
    for(const chart of charts){
        warn('绘制图表 '+(pictures.length+1)+' / '+charts.length);
        await new Promise(r=>requestAnimationFrame(r));
        const blob=await chartImage(chart,ctx);
        pictures.push({name:chart.name,blob});
        if(format!=='html')files.push({name:(charts.length===1&&format==='png'?name:nice(chart.name))+'.png',blob});
    }
    if((tables.length||pictures.length)&&['html','zip'].includes(format)){
        files.push({name:name+'.html',blob:await offline(ctx,tables,pictures)});
    }
    if(types.length){
        const docs=await paperFiles(ctx.paperKeys,types);
        if(format==='file'&&docs.length===1&&model.fileName)docs[0].name=name+docs[0].name.slice(docs[0].name.lastIndexOf('.'));
        files.push(...docs);
    }
    await saveFiles(files,name,format==='zip');
    warn('已生成 · '+files.length+' 个文件');
}
function picker(){
    const isExam=model.area==='grades',ctx=model.ctx;
    const list=isExam?cache.exams:cache.papers.filter(p=>model.area!=='records'||p.paperKey.startsWith('saved:'));
    const values=new Set(isExam?ctx.examIds:ctx.paperKeys);
    let filters;
    const entry=p=>isExam?[p.id,p.date+'　'+p.name,[Campus.examCode(p),code(p.paperKey)||p.paperType,p.count+' 人'].filter(Boolean).join('　')]:[p.paperKey,window.BioSources?.corrected?.(p.title)||p.title,code(p.paperKey)+'　'+(filters?.summary(p)||p.count+' 题')];
    $('otMain').innerHTML='<h3>选择'+(isExam?'成绩':'试卷')+'</h3><div class="ot-filter"><input type="search" id="otFind" placeholder="'+(isExam?'成绩名称、日期或编号':'试卷名称、年份或编号')+'">'+btn('pick-add','全选')+btn('pick-remove','取消全选')+btn('pick-none','清空')+'</div><div id="otPaperFilters"></div><div id="otPicker"></div>';
    $('otActions').innerHTML=btn('back','取消')+btn('use','应用','primary');
    const paint=()=>{
        const q=$('otFind').value.trim().toLowerCase();
        const filtered=filters?filters.filter().map(entry):list.map(entry).filter(x=>x.join(' ').toLowerCase().includes(q));
        $('otPicker').innerHTML=filtered.map(([id,t,n])=>check('pick',id,t,n,values.has(id))).join('');
        warn('已选 '+values.size+' 份');
        view.querySelector('[data-ot="use"]').disabled=values.size===0;
        view.querySelector('[data-ot="pick-add"]').onclick=()=>{filtered.forEach(([k])=>values.add(k));paint();};
        view.querySelector('[data-ot="pick-remove"]').onclick=()=>{filtered.forEach(([k])=>values.delete(k));paint();};
        view.querySelector('[data-ot="pick-none"]').onclick=()=>{values.clear();paint();};
    };
    $('otPicker').onchange=e=>{const el=e.target;if(el.checked)values.add(el.value);else values.delete(el.value);warn('已选 '+values.size+' 份');view.querySelector('[data-ot="use"]').disabled=!values.size;};
    if(!isExam)filters=window.BioSources?.paperFilter?.($('otPaperFilters'),{papers:list,search:$('otFind'),onChange:paint});
    $('otFind').oninput=paint;paint();
    view.querySelector('[data-ot="use"]').onclick=()=>{
        model.fileName='';
        model.picks[model.area]=isExam?{examIds:[...values]}:{paperKeys:[...values]};
        switchArea(model.area);
    };
}
function counts([p,e,s]){return p+' 人 · '+e+' 份成绩 · '+s.toLocaleString()+' 条得分';}
async function overview(token){
    const data=await api('/api/study/overview');
    if(token!==ticket)return;
    model.audit=data;
    $('otMain').innerHTML=`<div class="ot-lead"><div><h3>BioBank 全部数据</h3></div>${btn('package',icon('download')+' 导出全部数据','primary')}</div>
      <div class="ot-lead"><div><h3>教学档案</h3>${summary(counts(data.counts))}</div>${btn('json',icon('download')+' 导出教学档案','primary')}</div>
      <div class="ot-tools">${btn('merge','导入旧版档案')}${btn('replace','替换教学档案')}<input type="file" id="otSource" hidden accept="application/json,.json"></div>
      <div class="ot-block"><div><b>数据体检</b>${btn('audit-file','导出检查表','plain')}</div>
      <div class="ot-audit">${Object.entries(data.checks).map(([label,items])=>'<details><summary>'+h(label)+'<b class="'+(items.length?'needs':'')+'">'+items.length+'</b></summary><div>'+items.map(x=>x.examId?btn('exam',h(x.name),'plain',x.examId):x.studentId?btn('person',h(x.name),'plain',x.studentId):'<span>'+h(x.name)+'</span>').join('')+'</div></details>').join('')}</div></div>`;
    $('otSource').onchange=async e=>{
        const file=e.target.files[0]; if(!file)return;
        try{
            const raw=JSON.parse((await file.text()).replace(/^\ufeff/,''));
            const trial=await api('/api/study/replace',{data:raw});
            if(token!==ticket)return;
            model.replace={data:raw,revision:trial.revision,checksum:trial.checksum,commit:true};
            confirmRestore('替换教学档案',file.name,trial.after,'do-replace');
        }catch(err){warn(err.message);}
    };
    warn('');
}
function confirmRestore(title,label,after,act,key=''){
    $('otMain').innerHTML='<h3>'+title+'</h3><p>'+h(label)+'</p><div class="ot-alert">当前资料　'+counts(model.audit.counts)+'<br>更新之后　'+counts(after)+'<br>确认后将覆盖当前教学档案。</div>';
    $('otActions').innerHTML=btn('audit-back','取消')+btn(act,'确认'+title,'danger',key);
    warn('');
}
async function run(action,key){
    switch(action){
        case 'save':return save();
        case 'json':{
            warn('正在导出教学档案…');
            const data=await api('/api/roster/export');
            download('bio_olympiad_data_'+dateText()+'.json',new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
            warn('教学档案已导出 · '+data.students.length+' 名学生');break;
        }
        case 'audit-file':{
            const entries=Object.entries(model.audit.checks);
            download('数据体检_'+dateText()+'.csv',csv([['项目','记录数','名称','学生编号','成绩编号'],...entries.flatMap(([title,rows])=>rows.length?rows.map(r=>[title,rows.length,r.name,r.studentId,r.examId]):[[title,0]])]));
            break;
        }
        case 'do-replace':{
            await api('/api/study/replace',model.replace);
            window.location.reload();break;
        }
    }
}
view.addEventListener('change',e=>{
    const el=e.target;
    if(el.dataset.box==='cart-key'){
        window.updatePaperMeta('include_explanations',el.checked);
        const option=$('paperIncludeExplanations');
        if(option)option.checked=el.checked;
        return;
    }
    if(el.dataset.box==='key'){model.includeExplanations=el.checked;return;}
    if(!el.dataset.box||el.dataset.box==='pick')return;
    if(el.dataset.box==='file'){
        model.fileSelection=true;
        model.types=model.types.filter(x=>!Object.hasOwn(paperNames,x)).concat(selected('file'));
    }else if(el.dataset.box==='addon')model.types=[...model.types.filter(k=>k!==el.value),...(el.checked?[el.value]:[])];
    else{const k=el.dataset.box+':'+el.value;if(el.checked)model.skip.delete(k);else model.skip.add(k);}
    totals();
});
view.addEventListener('keydown',e=>{
    const button=e.target.closest('[data-ot="format"],[data-ot="nav"]');
    if(!button||busy||e.ctrlKey||e.metaKey||e.altKey)return;
    const choices=[...button.parentElement.querySelectorAll('button:enabled')];
    const i=choices.indexOf(button);
    const index={Home:0,End:choices.length-1,ArrowLeft:i-1,ArrowRight:i+1}[e.key];
    if(!Number.isInteger(index))return;
    e.preventDefault();
    choices[(index+choices.length)%choices.length].focus();
});
view.addEventListener('click',async e=>{
    const b=e.target.closest('[data-ot]');if(!b||busy)return;
    const {ot,key}=b.dataset;
    if(ot==='cancel')return Campus.back();
    if(ot==='nav'){model.fileName='';return switchArea(key);}
    if(ot==='format'){
        model.format=key;draw();
        view.querySelector('[data-ot="format"][aria-pressed="true"]')?.focus({preventScroll:true});
        return;
    }
    if(ot==='toggle'||ot==='unpick'){
        const boxes=[...view.querySelectorAll('[data-box="'+key+'"]')],val=ot==='toggle'&&boxes.some(x=>!x.checked);
        for(const box of boxes){
            box.checked=val;
            const id=key+':'+box.value;
            if(val)model.skip.delete(id);else model.skip.add(id);
        }
        if(key==='file'){
            model.fileSelection=true;
            model.types=model.types.filter(x=>!Object.hasOwn(paperNames,x)).concat(selected('file'));
        }
        totals();
        return;
    }
    if(ot==='pick')return picker();
    if(ot==='back')return draw();
    if(ot==='audit-back')return switchArea('backup');
    if(ot==='replace'){const el=$('otSource');el.value='';el.click();return;}
    if(ot==='merge'||ot==='exam'||ot==='person'){

        if(ot==='merge')return Campus.studentImport('legacy');
        if(ot==='exam')return Campus.results(key);
        return Campus.student(key);
    }
    if(ot==='package')return DataLocation.exportAll(b);
    if(ot==='quick'){
        if(key==='coverage')return BioAnalysis.openPaper('cart');
        if(key==='pdf')return window.exportPaperPdf();
        if(key==='word')return window.exportPaperWord();
        if(key==='bundle')return window.exportPaperBundle();
        if(key==='mtf')return window.exportMtfKey(b);
    }
    if(['save','json','audit-file','do-replace'].includes(ot)){
        lock(true);
        try{await run(ot,key);}catch(error){warn(error.message);}finally{lock(false);}
    }
});
window.ExportCenter={open,render};
})();
