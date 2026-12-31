'use strict';
// Run node scripts/verify_paper_actions.cjs. Use generated questions, a simulated
// print service and intercepted actions. Keep all reads and writes in the browser.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const root = path.join(__dirname,'..','static');
const origin='http://paper.test';
const fixtures={
    '/api/stats':{status:'success',total_count:0,visual_count:0,daily_adds:{}},
    '/api/config/metadata':{question_types:[],difficulties:[]},'/api/categories':[],
    '/api/bio/analysis/subjects':{counts:{}},'/api/bio/taxonomy':{disciplines:[]},
    '/api/roster/summary':{exams:[],students:[],scores:[]},
    '/api/paper/preview':{id:'xyz',page_count:21,pages:Array(21).fill([595,842]),engine:'msword'}
};
async function fixture(route) {
    const url = new URL(route.request().url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/') return route.fulfill({path:path.join(root,'index.html')});
    if (p.startsWith('/static/')) return route.fulfill({path:path.join(root,p.slice(8))});
    if (p.startsWith('/api/paper/preview/xyz/'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="595" height="842"><text x="100" y="150">'+p+'</text></svg>'});
    if (p.startsWith('/api/')) return route.fulfill({json:fixtures[p] || {
        status:'success',items:[],total:0,questions:[],papers:[],exams:[],years:[],sources:[]
    }});
    return route.fulfill({status:404,body:''});
}
async function run(test) {
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{
        const page=await browser.newPage({viewport:{width:1500,height:920},reducedMotion:'reduce',serviceWorkers:'block'});
        page.setDefaultTimeout(5500);
        await page.route('**/*',fixture);
        const errors=[];
        page.on('pageerror',e=>{console.log(e.message); errors.push(e.message)});
        await page.goto(origin);
        await page.click('#appNavPaper');
        await page.waitForSelector('#paperQuestionStreamTop');
        await page.evaluate(async()=>{
            await document.fonts.ready;
            const store=window.PaperStore;
            const items = Array.from({length:32},(_,i)=>({id:i+1,seq_num:i+10,question_type:'mtf',
                difficulty_estimate:{level:['easy','medium','hard','expert'][i%4]},content:'生物学试题 '+(i+1)+'\nA. 甲\nB. 乙\nC. 丙\nD. 丁'}));
            store.cart=items.map(item=>({id:item.id,score:item.id===1?1.5:2}));
            for (const q of items)store.questionsMap[q.id]=q;
            BioPreferences.setItem('mathbank_paper_export_preflights',JSON.stringify([{id:'a'.repeat(32),recorded_at:new Date().toISOString(),status:'passed'}]));
            renderPaperCanvas();
            await switchPaperStreamTab('selected');
            await document.fonts.ready;
        });
        await page.waitForSelector('.print-switch button');
        await test(page);
        assert.deepEqual(errors,[]);
    } finally {await browser.close();}
}
run(async page=>{
    const marked=()=>page.locator('[data-paper-mark]:checked').count();
    const count=()=>page.evaluate(()=>PaperStore.cart.length);
    const position=()=>page.evaluate(()=>{
        const sheet = document.getElementById('a4PaperPreviewSheet');
        const bar=sheet.querySelector('.print-switch').getBoundingClientRect();
        return [sheet.scrollTop,bar.top,bar.height,document.getElementById('paperQuestionStream').scrollTop];
    });
    const menu=page.locator('#paperExportOptions');
    const remove=page.locator('#paperRemoveDialog');
    const edit='.print-switch [data-view=edit]',print='.print-switch [data-view=print]';
    await page.evaluate(()=>{window.changeTheme('obsidian',false);});
    assert.equal(await page.locator('.paper-preview-heading').count(),0);
    await page.click('#paperExportToggle');
    await page.setViewportSize({width:390,height:820});
    await page.waitForFunction(()=>!document.querySelector('#paperExportOptions[open]'));
    await page.click('[data-paper-pane=preview]');
    for(const width of [1600,1366,1024,390,340]){
        await page.setViewportSize({width,height:820});
        await page.evaluate(()=>{
            if(innerWidth<961) setPaperMobilePane('preview');
            document.getElementById('a4PaperPreviewSheet').scrollTop=0;
        });
        await page.waitForTimeout(50);
        if(width===1024) await page.evaluate(()=>toggleDarkMode());
        for (const selector of [print,edit]) {
            const pos=await position();
            await page.click(selector);
            if(selector===print)await page.waitForSelector('.print-paging button');
            assert.deepEqual(await position(),pos,'Paper position at width '+width);
            assert.equal(await page.evaluate(()=>{
                const host=document.getElementById('a4PaperPreviewSheet');
                return host.scrollWidth-host.clientWidth;
            }),0,'Horizontal overflow at '+width);
        }
        await page.click('#paperExportToggle');
        await menu.waitFor();
        const box=await menu.boundingBox();
        assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=width && box.y+box.height<=820);
        await page.keyboard.press('Escape');
        await menu.waitFor({state:'hidden'});
        assert.equal(await page.evaluate(()=>document.activeElement.id),'paperExportToggle');
    }
    await page.setViewportSize({width:1460,height:830});
    await page.waitForTimeout(100);
    await page.evaluate(()=>{
        document.getElementById('a4PaperPreviewSheet').scrollTop=600;
        document.getElementById('paperQuestionStream').scrollTop=300;
    });
    const pos=await position();
    await page.click(print);
    await page.waitForSelector('.print-paging button');
    assert.deepEqual(await position(),pos);
    await page.click(edit);
    assert.deepEqual(await position(),pos);
    await page.evaluate(()=>{document.getElementById('a4PaperPreviewSheet').scrollTop=0;});
    await page.check('#paperIncludeExplanations');
    await page.evaluate(()=>{PaperStore.questionsMap[1].question_type='experimental';renderPaperCanvas();});
    await page.fill('.paper-global-solution-input','5.5');
    await page.click(print);
    await page.waitForSelector('.print-paging button');
    await page.click(edit);
    assert.equal(await page.locator('[data-solution-space-input="1"]').inputValue(),'5.5');
    await page.evaluate(()=>{PaperStore.questionsMap[1].question_type='mtf';});
    assert.ok(await page.evaluate(()=>PaperStore.cart.every(i=>i.solution_space==='5.5')&&PaperStore.meta.include_explanations));
    await page.evaluate(()=>{
        PaperStore.meta.paper_type='exam_19'; renderPaperCanvas();
        window.exportCalls=[];
        for (const method of ['exportPaperWord','exportPaperPdf','exportPaperBundle','exportMtfKey']) {
            window[method]=(...args)=>exportCalls.push([method,...args.map(a=>a instanceof HTMLElement?a.tagName:a)]);
        }
    });
    await page.click('#paperExportToggle');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(()=>document.activeElement.innerText.trim()),'导出 PDF');
    await page.click('#paperExportPreflightStatus summary');
    assert.match(await page.locator('#paperExportPreflightStatus button').innerText(),/通过/);
    await page.mouse.click(1,1);
    await menu.waitFor({state:'hidden'});
    for(const item of ['导出 Word','导出 PDF','导出 LaTeX','机读答案','答题卡','预览试题 PDF','预览答案 PDF']) {
        await page.click('#paperExportToggle');
        await menu.getByRole('button',{name:item,exact:true}).click();
        await menu.waitFor({state:'hidden'});
    }
    assert.deepEqual(await page.evaluate(()=>exportCalls),[
        ['exportPaperWord'],['exportPaperPdf','paper'],['exportPaperBundle'],
        ['exportMtfKey','BUTTON'],['exportPaperPdf','sheet'],['exportPaperPdf','paper',true],['exportPaperPdf','answers',true]
    ]);
    await page.click('[data-remove-page]');
    assert.equal(await marked(),15);
    await page.evaluate(()=>changePaperStreamPage('selected',3));
    assert.equal(await marked(),0);
    await page.click('[data-remove-all]');
    assert.equal(await marked(),2);
    assert.equal(await page.locator('[data-remove-apply]').innerText(),'移除 32 题');
    await page.click('[data-remove-cancel]');
    assert.equal(await marked(),0);
    await page.check('[data-paper-mark="32"]');
    await page.evaluate(()=>changePaperStreamPage('selected',1));
    await page.check('[data-paper-mark="1"]');
    assert.equal(await page.locator('[data-remove-apply]').innerText(),'移除 2 题');
    await page.click('[data-remove-apply]');
    await remove.getByText('取消',{exact:true}).click();
    await remove.waitFor({state:'detached'});
    assert.equal(await count(),32);
    assert.equal(await marked(),1);
    await page.click('[data-remove-apply]');
    // Simulate another edit during confirmation. The new draft must survive.
    await page.evaluate(()=>{PaperStore.cart[2].score=4;});
    await remove.getByText('确认移除',{exact:true}).click();
    await remove.waitFor({state:'detached'});
    assert.equal(await count(),32);
    await page.click('[data-remove-apply]');
    await remove.getByText('确认移除',{exact:true}).click();
    await remove.waitFor({state:'detached'});
    assert.equal(await count(),30);
    assert.equal(await marked(),0);
    assert.ok(await page.evaluate(()=>{
        const saved=JSON.parse(BioPreferences.getItem('mathbank_paper_cart'));
        return saved.length===30 && saved.every((item,i)=>item.id===i+2) && saved[1].score===4 &&
            saved.every(item=>item.solution_space==='5.5') && !!PaperStore.questionsMap[1] && !!PaperStore.questionsMap[32];
    }));
    await page.click('.paper-clear-action');
    await page.keyboard.press('Escape');
    await remove.waitFor({state:'detached'});
    assert.equal(await count(),30);
    await page.click('.paper-clear-action');
    await remove.getByText('确认移除',{exact:true}).click();
    await remove.waitFor({state:'detached'});
    assert.equal(await count(),0);
    assert.ok(await page.locator('.paper-layout-toolbar .md-btn').isDisabled());
    assert.equal(await page.evaluate(()=>BioPreferences.getItem('mathbank_paper_cart')),null);
    console.log('Paper preview, seven export commands, settings, cross-page selection, cancellation and removal passed.');
}).catch(e=>{console.error(e);process.exitCode=1});
