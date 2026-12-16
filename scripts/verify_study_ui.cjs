// Local smoke test for a running QA copy with students and scores.
// node scripts/verify_study_ui.cjs 18742
'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const port=Number(process.argv[2]);
assert(Number.isInteger(port)&&port>0&&port<=65535&&port!==8126,'请指定后台测试副本的端口');
const url='http://127.0.0.1:'+port+'/';
const edge=process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
(async()=>{
    const browser=await chromium.launch({headless:true,executablePath:edge});
    const page=await browser.newPage({acceptDownloads:true,viewport:{width:1440,height:970}});
    const errors=[];
    page.setDefaultTimeout(18000);
    page.on('pageerror',e=>errors.push(e.name));
    await page.route('**/*',route=>{
        const req=route.request(),path=new URL(req.url()).pathname;
        if(req.method()==='POST'&&/^\/api\/(study|results|roster)(\/|$)/.test(path)
            && !['/api/study/workbook','/api/results/export'].includes(path)){
            errors.push('unexpected write');return route.abort();
        }
        return route.continue();
    });
    const click=selector=>page.locator(selector).first().click();
    const exportScope=area=>page.evaluate(a=>ExportCenter.open(a),area);
    const out=(a,key='')=>click('#exportView [data-ot="'+a+'"]'+(key?'[data-key="'+key+'"]':''));
    const save=async suffix=>{
        const [f]=await Promise.all([page.waitForEvent('download',{timeout:60000}),out('save')]);
        assert(f.suggestedFilename().endsWith(suffix));
        const data=fs.readFileSync(await f.path());
        if(suffix==='.html'){
            const html=data.toString('utf8');
            assert(html.includes('data:image/png;base64,')&&html.includes('<table>'));
            assert(!/<script\b/i.test(html));
        }else assert.equal(data.subarray(0,2).toString(),'PK');
        await f.delete();
    };
    try{
        await page.goto(url);
        await page.waitForSelector('#campHeat table');
        await click('#cgTrend');
        await page.waitForSelector('.iv-trend');
        assert.equal(await page.evaluate(()=>Insights.capture().metric),'rate');
        await click('#campBack');
        await click('#appNavResults');
        await click('#gbList [data-pick=batch]');
        await click('#gbBatch [data-act=export]');
        await page.waitForSelector('#otName');
        assert.equal(await page.locator('#otMain [data-box=table]').count(),6);
        assert.equal(await page.locator('#otMain [data-box=table]').first().evaluate(n=>n.parentElement.lastElementChild.textContent),'1 行');
        await save('.xlsx');
        await page.goBack();
        await click('#appNavInsights');
        await click('#insightsView [data-student][data-iv=exam]');
        await click('#gbDialog [data-act=student]');
        await page.waitForSelector('#rosterView [data-r=export]');
        await exportScope('roster');
        await page.waitForSelector('#otName');
        assert.equal(await page.locator('#otMain [value=private]').isChecked(),false);
        await save('.html');
        await page.goBack();
        await click('#campBack');
        await page.waitForSelector('#resultsView [data-act=supplement]');
        await click('#campBack');
        await page.waitForSelector('#insightsView [data-iv=export]:enabled');
        await exportScope('insights');
        await page.waitForSelector('#otName');
        await page.setViewportSize({width:390,height:844});
        await page.waitForFunction(()=>document.querySelector('#exportView nav').clientHeight<90);
        assert(await page.evaluate(()=>{
            const main=document.querySelector('#otMain'),footer=document.querySelector('#exportView footer');
            return main.scrollWidth<=main.clientWidth+1 && footer.clientWidth<=window.innerWidth;
        }));
        await out('nav','backup');
        await page.waitForSelector('.ot-audit');
        await page.goBack();
        assert.deepEqual(errors,[]);
        console.log('Teaching navigation, scoped export, privacy, offline report and mobile layout OK');
    }finally{await browser.close();}
})().catch(e=>{console.error(e.message.slice(0,300));process.exitCode=1;});
