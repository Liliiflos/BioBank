'use strict';
// Run against bundled assets with synthetic papers and a fully intercepted API.
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {label,corrected,presets,directory,matches} = require('../static/js/bio-sources.js');
const origin = 'http://paper-picker.test';
const assets = path.join(__dirname,'..','static');

for (const name of ['猿辅导','质心','万邦','宇生社','北斗学友','金石为开','汇智起航','愿程','学大伟业','恒博教育']) assert.equal(label(name+'生物竞赛'),name);
for (const name of ['IBO','USABO','BBO','台湾生物竞赛','臺灣生物奧林匹亞']) assert.equal(label(name),'国际竞赛');
assert.equal(label('巴蜀中学高三'), '学校考试');
assert.equal(label('北斗题库五年优选'), '北斗学友');
assert.equal(label('质心大本植物学'), '质心');
assert.equal(label('自主命题'), '自主命题');
assert.equal(label('2020 年全国中学生生物学联赛试题'), '联赛真题');
assert.equal(label('远程根基计划1'),'愿程');
assert.equal(corrected('远程根基计划1'),'愿程根基计划1');
assert.equal(label('配套习题'), '其他');

const rows = ['联赛题目','远程根基计划1','北斗学友','北斗题库五年优选','台湾地区',
    '联训试卷','新机构 · 花卉','新机构 · 环境','联训试卷'].map((source,i)=>({
    ...(i>4?{source_category:'培训机构',institution:i===8?'小众机构':'新机构'}:{}),
    id:'p'+i, title:source+' · 第'+(i+1)+'卷', source, year:2022+i, question_count:1, expected_count:1,
    paper_kind:i<2?'single':'comprehensive',difficulty_level:i===1?'hard':'easy',difficulty_coefficient:i===1?0.6:0.1,
    difficulty_counts:{hard:i===1?1:0,easy:i===1?0:1},subject_counts:{细胞生物学:1},visual_count:i===1?1:0
}));
const papers = rows.map(p=>({...p,key:'source:'+p.id,kind:'source',count:p.id==='p2'?100:1}));
const source_catalog=rows.map(({source,source_category,institution})=>({source,source_category,institution,count:1}));
const order = ['新机构','北斗学友','小众机构','愿程'];
const choices = [...presets, ...order];
const catalog=directory([...source_catalog,{source:'零卷',source_category:'培训机构',institution:'空机构',count:0}]);
assert.deepEqual(catalog.map(o=>o.name),choices);
assert.deepEqual(catalog.slice(presets.length).map(o=>o.count),[3,2,1,1]);
assert.equal(catalog.find(o=>o.name==='培训机构').count,7);
assert.deepEqual(directory([]).map(o=>o.name),presets);
assert.equal(label({source:'历史引文',source_paper:{source_category:'培训机构',institution:'新机构'}}),'新机构');
assert.equal(label({source:'北斗学友',source_category:'学校考试'}),'学校考试');
assert.equal(label({source:'学校考试',source_category:'培训机构',institution:'新学校教育'}),'新学校教育');
assert.equal(label({source_category:'培训机构',institution:'远程'}),'愿程');
assert.equal(label({source_category:'培训机构',institution:'远程教育'}),'愿程');
assert.equal(label({source_category:'培训机构',institution:'其他远程教育'}),'其他远程教育');
assert.equal(label({source_category:'培训机构',institution:'质心教育'}),'质心');
assert.equal(label({source_category:'培训机构',institution:'北斗'}),'北斗学友');
assert.equal(label({source_category:'学校考试',source_paper:{source_category:'培训机构',institution:'北斗'}}),'学校考试');
assert.equal(directory([{source:'远程根基计划',count:7},{source:'愿程生物',count:4}]).at(-1).count,11);
assert.deepEqual(directory([{source:'旧书',source_category:'培训机构',institution:'机构 A',count:7},
    {source:'新版',source_category:'培训机构',institution:'机构 A',count:4}]).at(-1).count,11);
assert.equal(matches({include:['institution:新机构'],exclude:[]},papers[5]),true);
assert.equal(matches({include:['institution:新机构'],exclude:[]},papers[8]),false);
assert.equal(matches({include:['category:培训机构'],exclude:['institution:新机构']},papers[8]),true);
assert.equal(matches({include:['category:培训机构'],exclude:['institution:新机构']},papers[5]),false);

papers.push({title:'我的练习',key:'saved:1',kind:'saved',count:1,year:2025});
const q={id:1,seq_num:34,source:'远程根基计划1',content:'选择正确的选项',difficulty:'hard',bio_difficulty:'hard',question_type:'single_choice',
    answer_markdown:'A',number:'1',score:1,topics:[{id:'A.1.1',role:'primary'}]};
let archiveRequests=0, examCount=3;
let holdVisual;
async function route(r) {
    const u=new URL(r.request().url()), p=u.pathname;
    if (u.origin!==origin) return r.abort();
    if (p==='/') return r.fulfill({path:path.join(assets,'index.html')});
    if (/^\/static\/(css|js|lib)\//.test(p)) return r.fulfill({path:path.join(assets,p.slice(8))});
    const json = data=>r.fulfill({json:data});
    if (p==='/api/bio/analysis/papers') return json({papers});
    if (p==='/api/bio/taxonomy') return json({disciplines:[{id:'A',title:'细胞生物学',sections:[],topics:[{id:'A.1.1',title:'细胞膜'}]}]});
    if (p==='/api/bio/analysis/coverage') return json({papers:Object.fromEntries(papers.map(p=>[p.key,[q]]))});
    if (p==='/api/roster/summary') return json({
        students:Array.from({length:4},(_,i)=>({id:'s'+i,name:'测试'+i,grade:'高一',competitionClass:'A',isActive:true})),
        exams:papers.slice(0,3).map((p,i)=>({id:'e'+i,paperKey:p.key,paperState:'current',name:p.title,date:'2026-01-0'+(i+1),totalScore:100})),
        scores:Array.from({length:12},(_,i)=>({studentId:'s'+(i%4),examId:'e'+Math.floor(i/4),rawScore:60+i}))
    });
    if (p==='/api/results/paper') return json({items:[q]});
    if (p==='/api/results') return json({exams:papers.slice(0,examCount).map((p,i)=>({id:'e'+i,groups:[],paperKey:p.key,paperType:'',paperTitle:p.title,paperState:'current',name:p.title,date:'2026-01-01',count:2,totalScore:100,mean:80})),papers:papers.map(p=>({...p,paperKey:p.key}))});
    if (p==='/api/bio/filter-options') return json({source_catalog,years:rows.map(p=>p.year),sources:rows.map(p=>p.source)});
    if (p==='/api/bio/papers') {
        ++archiveRequests;
        const a=u.searchParams.getAll('bio_source'),b=u.searchParams.getAll('bio_exclude_source');
        const visual=u.searchParams.get('visual');
        if (visual==='true' && holdVisual) await holdVisual;
        const visible=rows.filter(p=>matches({include:a,exclude:b},p));
        const results=visual==null?visible:visible.filter(p=>String(!!p.visual_count)===visual).map(p=>({...p,matching_ids:[1]}));
        return json({source_catalog,papers:results,total:rows.length,
            years:rows.map(p=>p.year),sources:rows.map(p=>p.source),source_counts:Object.fromEntries(rows.map(p=>[p.source,1]))});
    }
    if (p.startsWith('/api/bio/papers/')) return json({paper:rows.find(r=>p.endsWith('/'+r.id)),questions:[q],expected_count:1});
    if (p.startsWith('/api/')) return json({items:[],count:0,total:0});
    return r.fulfill({status:404,body:''});
}
// Exercise the real toolbar and result refresh between two clicks at the exact same coordinates.
async function fixedSourceClicks(browser, errors, width) {
    const page = await browser.newPage({viewport:{width,height:940}});
    page.setDefaultTimeout(6500);
    const snap=async name=>{
        if(process.env.BIOBANK_SOURCE_SHOTS)await page.screenshot({path:process.env.BIOBANK_SOURCE_SHOTS+'/'+width+'-'+name+'.png'});
    };
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route);
    try {
        await page.goto(origin);
        for(const [scope,nav,toggle,panel] of [
            ['bank','#appNavBank','.bank-filter-toggle','#bankFilterFields'],
            ['paper','#appNavPaper','#togglePaperFilterBtn','#paperAdvancedFilters']
        ]){
            await page.locator(nav).evaluate(b=>b.click());
            const box=page.locator(panel);
            if (!await box.isVisible()) await page.locator(toggle).click();
            await box.locator('.facet-tab').nth(1).click();
            await box.locator('.origin-institution').first().waitFor();
            await page.evaluate(()=>document.fonts.ready);
            await page.waitForTimeout(280);
            const register=mode=>page.evaluate(({scope,mode})=>{
                const p=new URLSearchParams();
                BioBank.appendParams(p,scope);
                return p.getAll(mode==='exclude'?'bio_exclude_source':'bio_source');
            },{scope,mode});
            const choices=box.locator('.origin-include');
            const positions=()=>choices.evaluateAll(buttons=>buttons.map(b=>{
                const r=b.getBoundingClientRect();return [r.left,r.top,r.width,r.height];
            }));
            const item=choices.nth(3);
            await item.scrollIntoViewIfNeeded();
            const pos=await positions();
            const [left,top,w,h]=pos[3],x=left+w/2,y=top+h/2;
            await page.mouse.click(x,y);
            await page.waitForTimeout(135);
            assert.equal(await item.getAttribute('data-mode'),'include');
            assert.deepEqual(await register('include'),['category:培训机构']);
            assert.deepEqual(await positions(),pos);
            await page.mouse.click(x,y,{clickCount:2});
            await page.waitForTimeout(200);
            assert.deepEqual(await register('exclude'),['category:培训机构']);
            assert.deepEqual(await register('include'),[]);
            assert.equal(await item.getAttribute('data-mode'),'exclude');
            assert.deepEqual(await positions(),pos);
            await choices.first().click();
            await page.waitForTimeout(180);
            await snap(scope);
            await page.mouse.click(x,y);
            assert.deepEqual(await register('exclude'),[]);
            await item.focus();
            await page.keyboard.press('Shift+Enter');
            assert.deepEqual(await register('exclude'),['category:培训机构']);
            await box.locator('.origin-reset').click();
            assert.deepEqual(await register('exclude'),[]);
            assert.deepEqual(await register('include'),[]);
            assert.equal(await page.locator('#paperFilterConditions,#bankFilterConditions').count(),0);
            await choices.last().dblclick();
            assert.equal(await choices.last().getAttribute('data-mode'),'exclude');
            await box.locator('.question-filter-dismiss').click();
            await page.evaluate(()=>document.documentElement.classList.add('dark'));
        }
        await page.locator('#appNavOriginals').evaluate(b=>b.click());
        await page.locator('#bioPapersSource .ph-source-trigger').click();
        const options=page.locator('#phSourceList [role=option]');
        await options.first().waitFor();
        await options.first().click();
        await options.nth(3).dblclick();
        await page.waitForTimeout(325);
        assert.equal(await options.nth(3).getAttribute('data-mode'),'exclude');
        await snap('archive');
    } catch(err) {await snap('fail'); console.error(errors); throw err;}
    finally {await page.close();}
}

(async()=>{
    const executablePath=process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    const browser=await chromium.launch({executablePath,headless:true});
    const errors=[];
    try {
        for(const width of [1440,390]) await fixedSourceClicks(browser, errors, width);
        const page=await browser.newPage({viewport:{width:1350,height:960}});
        page.setDefaultTimeout(5000);
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route);
        await page.goto(origin);
        await page.evaluate(async ()=>{
            await window.BioAnalysis.show();
            document.getElementById('anPicker').hidden=false;
            for (const node of document.body.children) node.style.display='none';
            const shell=document.body.appendChild(document.createElement('div'));
            document.getElementById('appContentShell')?.removeAttribute('id');
            shell.id='appContentShell';
            shell.style.cssText='height:100vh;overflow:auto;display:block;padding:18px';
            shell.append(document.getElementById('anPicker'));
        });
        const box=page.locator('#anPaperFilters');
        const field=name=>box.locator('[data-filter="'+name+'"]');
        const count=()=>page.locator('#anAvailable label').count();
        const sources=box.locator('[role=option]');
        assert.equal(await sources.count(),choices.length);
        assert.equal(await count(),papers.length);
        await box.locator('.ph-source-trigger').click();
        assert.deepEqual(await sources.locator('span').allTextContents(),choices);
        assert.deepEqual(await box.locator('.ph-institution b').allTextContents(),['3','2','1','1']);
        const newest=box.locator('[data-choice="institution:新机构"]');
        const find=box.locator('.ph-source-search');
        await find.fill('联训');
        assert.equal(await box.locator('.ph-institution:visible').count(),2);
        await find.fill('新机构');
        await find.press('Enter');
        assert.equal(await count(),3);
        await newest.click();
        await find.fill('远程');
        assert.equal(await box.locator('.ph-institution:visible').count(),1);
        await find.fill('');
        await box.locator('[data-choice="category:培训机构"]').click();
        assert.equal(await count(),7);
        await newest.dblclick();
        assert.equal(await count(),4);
        await newest.click();
        assert.equal(await count(),7);
        await box.locator('.ph-source-head button').click();
        const willing=sources.filter({hasText:'愿程'});
        await willing.click();
        assert.equal(await count(),1);
        assert.match(await page.locator('#anAvailable').textContent(),/愿程.*困难/);
        await willing.dblclick();
        assert.equal(await count(),rows.length-1);
        await willing.click();
        assert.equal(await count(),papers.length);
        await page.keyboard.press('Escape');
        await field('paper_kind').selectOption('single');
        assert.equal(await count(),2);
        await field('difficulty_level').selectOption('hard');
        assert.equal(await count(),1);
        await box.locator('details summary').click();
        await field('from').selectOption('2024');
        assert.equal(await count(),0);
        await field('from').selectOption('2023');
        await field('subject').selectOption('细胞生物学');
        await field('visualMin').fill('65');
        assert.equal(await count(),1);
        await page.locator('#anOriginals').click();
        assert.equal(await page.locator('#anAvailable input:checked').count(),1);
        await box.locator('.bb-status button').click();
        assert.equal(await count(),papers.length);
        assert.equal(await page.locator('#anAvailable input:checked').count(),1);
        await page.locator('#anSearch').fill('愿程');
        assert.equal(await count(),1);
        await page.evaluate(async ()=>{
            await Gradebook.open();
            document.getElementById('appContentShell').replaceChildren(document.getElementById('resultsView'));
        });
        await page.locator('#gbLinkedPapers > details > summary').click();
        await page.locator('#gbLinkedPapers [data-filter=year]').selectOption('2023');
        assert.match(await page.locator('#gbCount').textContent(),/1 份成绩/);
        await page.evaluate(()=>Gradebook.open({mode:'import'}));
        assert.deepEqual(await page.locator('#gbPaperFilters .ph-institution span').allTextContents(),order);
        await page.locator('#gbPaperFilters [data-filter=year]').selectOption('2024');
        assert.equal(await page.locator('#gbPaper option').count(),2);
        await page.locator('#gbPaper').selectOption('source:p2');
        await page.locator('#gbPaperFilters [data-filter=year]').selectOption('2023');
        assert.equal(await page.locator('#gbPaper').inputValue(),'source:p2');
        await page.evaluate(async ()=>{
            document.getElementById('appContentShell').replaceChildren(document.getElementById('insightsView'));
            await Insights.open();
        });
        await page.locator('[data-iv=pick]').first().click();
        await page.locator('#ivLinkedPapers > details > summary').click();
        await page.locator('#ivLinkedPapers [data-filter=year]').selectOption('2023');
        assert.equal(await page.locator('[data-check=exams]').count(),1);
        await page.keyboard.press('Escape');
        await page.evaluate(async ()=>{
            await ExportCenter.render({source:'papers'});
            document.getElementById('appContentShell').replaceChildren(document.getElementById('exportView'));
        });
        await page.locator('[data-ot=pick]').click();
        assert.deepEqual(await page.locator('#otPaperFilters .ph-institution span').allTextContents(),order);
        await page.locator('#otPaperFilters [data-filter=year]').selectOption('2023');
        assert.equal(await page.locator('#otPicker input').count(),1);
        assert.match(await page.locator('#otPicker').textContent(),/愿程/);
        await page.evaluate(async ()=>{
            document.body.dataset.workspace='originals';
            document.getElementById('appContentShell').replaceChildren(document.getElementById('bioPapersForm'),document.getElementById('bioPapersList'),document.getElementById('bioPaperDetail'));
            await BioBank.loadPapers();
        });
        await page.locator('#bioPaperDetail .bb-question-level').first().waitFor({state:'visible'});
        assert.equal(await page.locator('#bioPaperDetail .bb-question-level').first().textContent(),'困难');
        const details = page.locator('#bioPaperDetail');
        assert.equal(await page.locator('.origin-help,.ph-source-help,.ph-structure-body p').count(),0);
        const menu=details.locator('.ph-menu');
        await menu.locator('summary').click();
        await menu.locator('.ph-key-option input').check();
        const files=menu.locator('a[href*="/export/"]');
        assert.equal(await files.count(),3);
        assert.ok(await files.first().isVisible());
        assert.ok(await files.evaluateAll(links=>links.every(a=>a.href.endsWith('?include_explanations=true'))));
        await menu.locator('summary').click();
        const answer=details.locator('.bio-original-answer summary').first();
        assert.equal(await answer.textContent(),'查看答案');
        await answer.evaluate(el=>el.click());
        await page.waitForFunction(()=>document.querySelector('#bioPaperDetail .bio-original-answer summary').textContent==='收起答案');
        await answer.evaluate(el=>el.click());
        await page.waitForFunction(()=>document.querySelector('#bioPaperDetail .bio-original-answer summary').textContent==='查看答案');
        const navigation=await page.evaluate(()=>{
            const result=[];
            const original=[window.Campus.importPage,window.addQuestionsToCart,window.selectWorkspace];
            try {
                window.Campus.importPage=tab=>result.push(tab);
                window.addQuestionsToCart=items=>{result.push(items[0].question_type); return false;};
                window.selectWorkspace=page=>result.push(page);
                const byText=(host,label)=>[...document.querySelectorAll(host+' button')].find(b=>b.textContent===label);
                byText('#bioPapersForm','导入试卷').click();
                byText('#bioPaperDetail .ph-links','全部加入试题篮').click();
            } finally {
                [window.Campus.importPage,window.addQuestionsToCart,window.selectWorkspace]=original;
            }
            return result;
        });
        assert.deepEqual(navigation,['paper','single_choice']);
        const loaded=archiveRequests;
        const ids=()=>page.evaluate(()=>PaperHub.exportKeys('filtered').map(key=>key.slice(7)));
        const setFilter=(id,value,event='change')=>page.evaluate(([id,value,event])=>{
            const input=document.getElementById(id);
            input.value=value;
            input.dispatchEvent(new Event(event));
        },[id,value,event]);
        const waitCount=n=>page.waitForFunction(expected=>document.querySelectorAll('#bioPapersList .archive-row').length===expected,n);
        const list=page.locator('#bioPapersList');
        const archived=await list.locator('.archive-row').first().elementHandle();
        await list.locator('input').first().check();
        await setFilter('bioPapersSort','difficulty_desc');
        assert.equal((await ids())[0],'p1');
        assert.ok(await archived.evaluate(el=>el.isConnected && el.querySelector('input').checked));
        await setFilter('bioPapersTitle','愿程','input');
        await waitCount(1);
        assert.deepEqual(await ids(),['p1']);
        await setFilter('bioPapersTitle','','input');
        await waitCount(rows.length);
        assert.ok(await archived.evaluate(el=>el.isConnected && !el.querySelector('input').checked));
        await setFilter('phCoefficientMin','0.55','input');
        await waitCount(1);
        await setFilter('phCoefficientMin','','input');
        await waitCount(rows.length);
        await setFilter('bioPapersYear','2024');
        assert.deepEqual(await ids(),['p2']);
        await setFilter('bioPapersYear','');
        await setFilter('phPaperKind','single');
        assert.deepEqual(await ids(),['p1','p0']);
        await setFilter('phPaperKind','');
        await page.evaluate(()=>document.querySelector('#phScope [data-scope=used]').click());
        assert.deepEqual(await ids(),['p1','p0','p2']);
        examCount=4;
        await page.evaluate(()=>Campus.refresh(true));
        assert.deepEqual(await ids(),['p1','p0','p2','p3']);
        assert.match(await list.locator('[data-paper-id=p3]').textContent(),/成绩 1 次/);
        await page.evaluate(()=>document.querySelector('#bioPapersList [data-ph-star="p1"]').click());
        await page.evaluate(()=>document.querySelector('#phScope [data-scope=star]').click());
        assert.deepEqual(await ids(),['p1']);
        await page.evaluate(()=>document.getElementById('bioPapersReset').click());
        await waitCount(rows.length);
        assert.equal(archiveRequests,loaded);
        // A keyword change while an item filter is loading shares that request.
        let release;
        holdVisual=new Promise(resolve=>{release=resolve;});
        const waiting=page.waitForRequest(req=>req.url().includes('visual=true'));
        await setFilter('phVisual','true');
        await waiting;
        await setFilter('bioPapersTitle','愿程','input');
        await page.waitForTimeout(100);
        release();
        await waitCount(1);
        assert.deepEqual(await ids(),['p1']);
        assert.equal(archiveRequests,loaded+1);
        await page.evaluate(()=>document.getElementById('bioPapersReset').click());
        await waitCount(rows.length);
        assert.equal(archiveRequests,loaded+1);
        rows[0].title='更新后的原卷';
        await page.evaluate(()=>window.dispatchEvent(new Event('mathbank-question-mutated')));
        await list.getByText('更新后的原卷').waitFor();
        assert.equal(archiveRequests,loaded+2);
        // Switching question-level filters while an earlier request waits must publish only the last selection.
        holdVisual=new Promise(resolve=>{release=resolve;});
        const started=page.waitForRequest(req=>req.url().includes('visual=true'));
        await setFilter('phVisual','true');
        await started;
        await setFilter('phVisual','false');
        await waitCount(rows.length-1);
        release();
        await page.waitForTimeout(50);
        assert.ok(!(await ids()).includes('p1'));
        assert.equal(archiveRequests,loaded+4);
        await page.evaluate(()=>document.getElementById('bioPapersReset').click());
        await waitCount(rows.length);
        const restored=await page.evaluate(async ()=>{
            const list=document.getElementById('bioPapersList');
            list.style.cssText='height:155px;overflow:auto';
            list.scrollTop=106;
            const view=PaperHub.capture();
            list.scrollTop=0;
            PaperHub.restore(view);
            await BioBank.loadPapers();
            return [view.listTop,list.scrollTop,view.id,PaperHub.capture().id];
        });
        assert.ok(restored[0]>0);
        assert.equal(restored[0],restored[1]);
        assert.equal(restored[2],restored[3]);
        await page.locator('#bioPapersSource .ph-source-trigger').click();
        const original = page.locator('#phSourceList');
        assert.deepEqual(await original.locator('.ph-institution span').allTextContents(),order);
        await original.locator('[data-choice="institution:新机构"]').click();
        await page.waitForFunction(()=>document.querySelectorAll('#bioPapersList .bio-paper-result').length===3);
        await original.locator('[data-choice="institution:新机构"]').click();
        await original.locator('[role=option]').filter({hasText:'北斗学友'}).click();
        await page.waitForFunction(()=>document.querySelectorAll('#bioPapersList .bio-paper-result').length===2);
        assert.equal(archiveRequests,loaded+5);
        await page.keyboard.press('Escape');
        await page.evaluate(()=>{
            const bankHost = document.getElementById('bankBioFilters');
            window.BioBank.mountFilters('bank',bankHost,()=>{});
            document.getElementById('appContentShell').append(bankHost.closest('.question-filter-popover'));
            bankHost.closest('.question-filter-popover').querySelectorAll('.facet-tab')[1].click();
        });
        await page.waitForFunction(()=>document.querySelectorAll('#bankBioFilters .origin-institution').length===4);
        assert.deepEqual(await page.locator('#bankBioFilters .origin-institution .origin-paper-count').allTextContents(),['3 卷','2 卷','1 卷','1 卷']);
        assert.equal(await page.evaluate(()=>{
            document.querySelector('#bankBioFilters .origin-institution button').click();
            const choice = new URLSearchParams();
            BioBank.appendParams(choice,'bank');
            document.querySelector('#bankBioFilters .origin-reset').click();
            document.querySelector('#bankBioFilters .bb-choose-original').click();
            return choice.get('bio_source');
        }),'institution:新机构');
        const dialog=page.locator('.bb-original-picker');
        await dialog.locator('.ph-institution').first().waitFor({state:'attached'});
        assert.deepEqual(await dialog.locator('.ph-institution span').allTextContents(), order);
        await dialog.locator('header input').fill('愿程');
        await dialog.locator('.bb-original-list button').first().click();
        const id=await page.evaluate(()=>{
            const params=new URLSearchParams();
            BioBank.appendParams(params,'bank');
            return params.get('paper_id');
        });
        assert.equal(id,'p1');
        const refreshTest=await page.evaluate(()=>{
            const host=document.createElement('div');
            const item=(name,count)=>({source:name,source_category:'培训机构',institution:name,count});
            const picker=BioSources.mount(host,{sources:[item('甲',2),item('乙',5)]});
            host.querySelector('.origin-institution button').click();
            picker.setSources([item('甲',6),item('乙',5),item('丙',1)]);
            const selected=picker.value().include;
            const labels=[...host.querySelectorAll('.origin-institution button')].map(b=>b.firstChild.textContent);
            picker.setSources([item('甲',2),item('丙',1)]);
            return [selected,labels,picker.value().include];
        });
        assert.deepEqual(refreshTest,[['institution:乙'],['甲','乙','丙'],[]]);
        const state=await page.evaluate(async papers=>{
            const host=document.createElement('div');
            document.body.append(host);
            const search=document.createElement('input');
            try {
                // Restoring a subject and immediately resetting must not restore
                // that subject again when the asynchronous catalogue arrives.
                let calls=0;
                const picker=await new Promise((resolve,reject)=>{
                    const timer=setTimeout(()=>reject(Error('metrics timeout')),4000);
                    const picker=BioSources.paperFilter(host,{papers,search,state:{subject:'细胞生物学'},onChange:()=>{
                        if (++calls===2) {clearTimeout(timer);resolve(picker);}
                    }});
                    host.querySelector('.bb-status button').click();
                });
                return [picker.snapshot().subject,picker.filter().length];
            } finally {host.remove();}
        },papers);
        assert.deepEqual(state,['',papers.length]);
        assert.deepEqual(errors,[]);
        console.log('Archive, analysis, grade links, export and bank picker filters passed.');
    } catch(e) { console.error(errors); throw e; }
    finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
