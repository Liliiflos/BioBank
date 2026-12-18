'use strict';
// Run against bundled assets with synthetic papers and a fully intercepted API.
const path = require('node:path');
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {label,corrected,choices,institutions} = require('../static/js/bio-sources.js');
const origin = 'http://paper-picker.test';
const assets = path.join(__dirname,'..','static');

for (const name of institutions) assert.equal(label(name+'生物竞赛'),name);
for (const name of ['IBO','USABO','BBO','台湾生物竞赛','臺灣生物奧林匹亞']) assert.equal(label(name),'国际竞赛');
assert.equal(label('巴蜀中学高三'), '学校考试');
assert.equal(label('北斗题库五年优选'), '北斗学友');
assert.equal(label('质心大本植物学'), '质心');
assert.equal(label('自主命题'), '自主命题');
assert.equal(label('2020 年全国中学生生物学联赛试题'), '联赛真题');
assert.equal(label('远程根基计划1'),'愿程');
assert.equal(corrected('远程根基计划1'),'愿程根基计划1');
assert.equal(label('配套习题'), '其他');

const rows = ['联赛题目','远程根基计划1','北斗学友','北斗题库五年优选','台湾地区'].map((source,i)=>({
    id:'p'+i, title:source+' · 第'+(i+1)+'卷', source, year:2022+i, question_count:1, expected_count:1,
    paper_kind:i<2?'single':'comprehensive',difficulty_level:i===1?'hard':'easy',difficulty_coefficient:i===1?0.6:0.1,
    difficulty_counts:{hard:i===1?1:0,easy:i===1?0:1},subject_counts:{细胞生物学:1},visual_count:i===1?1:0
}));
const papers = rows.map(p=>({title:p.title,year:p.year,source:p.source,key:'source:'+p.id,kind:'source',count:1}));
papers.push({title:'我的练习',key:'saved:1',kind:'saved',count:1,year:2025});
const q={id:1,seq_num:34,source:'远程根基计划1',content:'选择正确的选项',difficulty:'hard',bio_difficulty:'hard',question_type:'single_choice',
    number:'1',score:1,topics:[{id:'A.1.1',role:'primary'}]};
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
    if (p==='/api/results') return json({exams:papers.slice(0,3).map((p,i)=>({id:'e'+i,groups:[],paperKey:p.key,paperType:'',paperTitle:p.title,paperState:'current',name:p.title,date:'2026-01-01',count:2,totalScore:100,mean:80})),papers:papers.map(p=>({...p,paperKey:p.key}))});
    if (p==='/api/bio/filter-options') return json({years:rows.map(p=>p.year),sources:rows.map(p=>p.source)});
    if (p==='/api/bio/papers') {
        const a=u.searchParams.getAll('bio_source'),b=u.searchParams.getAll('bio_exclude_source');
        return json({papers:rows.filter(p=>(!a.length||a.includes(p.source))&&!b.includes(p.source)),total:rows.length,
            years:rows.map(p=>p.year),sources:rows.map(p=>p.source),source_counts:Object.fromEntries(rows.map(p=>[p.source,1]))});
    }
    if (p.startsWith('/api/bio/papers/')) return json({paper:rows.find(r=>p.endsWith('/'+r.id)),questions:[q],expected_count:1});
    if (p.startsWith('/api/')) return json({items:[],count:0,total:0});
    return r.fulfill({status:404,body:''});
}
(async()=>{
    const executablePath=process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    const browser=await chromium.launch({executablePath,headless:true});
    const errors=[];
    try {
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
        assert.equal(await count(),6);
        await box.locator('.ph-source-trigger').click();
        const willing=sources.filter({hasText:'愿程'});
        await willing.click();
        assert.equal(await count(),1);
        assert.match(await page.locator('#anAvailable').textContent(),/愿程.*困难/);
        await willing.dblclick();
        assert.equal(await count(),4);
        await willing.click();
        assert.equal(await count(),6);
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
        assert.equal(await count(),6);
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
        await page.locator('#bioPapersSource .ph-source-trigger').click();
        await page.locator('#phSourceList [role=option]').filter({hasText:'北斗学友'}).click();
        await page.waitForFunction(()=>document.querySelectorAll('#bioPapersList .bio-paper-result').length===2);
        await page.keyboard.press('Escape');
        await page.evaluate(()=>{
            const bankHost = document.getElementById('bankBioFilters');
            window.BioBank.mountFilters('bank',bankHost,()=>{});
            bankHost.querySelector('.bb-choose-original').click();
        });
        const dialog=page.locator('.bb-original-picker');
        await dialog.locator('header input').fill('愿程');
        await dialog.locator('.bb-original-list button').first().click();
        const id=await page.evaluate(()=>{
            const params=new URLSearchParams();
            BioBank.appendParams(params,'bank');
            return params.get('paper_id');
        });
        assert.equal(id,'p1');
        assert.deepEqual(errors,[]);
        console.log('Archive, analysis, grade links, export and bank picker filters passed.');
    } catch(e) { console.error(errors); throw e; }
    finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
