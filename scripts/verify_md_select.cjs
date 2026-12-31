'use strict';
// node scripts/verify_md_select.cjs [screenshot directory]. Local UI, intercepted test data.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const root=path.join(__dirname,'..','static');
const origin='http://biobank-select.test';
const fixtures={
    '/api/storage':{path:'D:\\BioBank',imagePath:'images'},
    '/api/updates':{repo:'example/BioBank',program:{},data:{},task:null},
    '/api/stats':{status:'success',total_count:0,visual_count:0,daily_adds:{}},
    '/api/config/metadata':{question_types:[],difficulties:[]},'/api/categories':[],
    '/api/bio/analysis/subjects':{counts:{}},'/api/bio/taxonomy':{disciplines:[]},
    '/api/roster/summary':{exams:[],students:[],scores:[]}
};
async function fixture(route){
    const url=new URL(route.request().url()),p=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(p==='/')return route.fulfill({path:path.join(root,'index.html')});
    if(p.startsWith('/static/'))return route.fulfill({path:path.join(root,p.slice(8))});
    if(p.startsWith('/api/'))return route.fulfill({json:fixtures[p]||
        {items:[],total:0,questions:[],papers:[],exams:[],years:[],sources:[]}});
    return route.fulfill({status:404});
}
async function test(browser,dark){
    const page=await browser.newPage({viewport:{width:dark?920:1280,height:800},
        reducedMotion:dark?'reduce':'no-preference',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',fixture);
    await page.goto(origin);
    await page.evaluate(()=>document.fonts.ready);
    const shot=async name=>{
        if(!process.argv[2])return;
        const file=path.join(process.argv[2],(dark?'dark':'light')+'-'+name+'.png');
        fs.mkdirSync(path.dirname(file),{recursive:true});
        await page.screenshot({path:file,animations:'disabled'});
    };
    if(dark)await page.evaluate(()=>document.documentElement.classList.add('dark'));
    await page.evaluate(()=>document.querySelector('#appNavBank').click());
    await page.locator('.bank-filter-toggle').first().click();
    const field=page.locator('#filterType');
    await field.click();
    await page.waitForSelector('#filterType:open');
    assert.equal(await field.evaluate(el=>getComputedStyle(el,'::picker(select)').appearance),'base-select');
    assert.equal(await field.evaluate(el=>getComputedStyle(el,'::picker(select)').animationName),
        dark?'none':'bb-picker-in');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(230);
    assert.equal(await page.evaluate(()=>document.activeElement.value),'multi_choice');
    await shot('focus');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#filterType:open',{state:'detached'});
    assert(await page.isVisible('#bankFilterFields'));
    assert.equal(await field.inputValue(),'');
    await field.click();
    await page.waitForTimeout(230);
    const row=await field.locator('option[value="mtf"]').boundingBox();
    await page.mouse.click(row.x+20,row.y+16);
    assert.equal(await field.inputValue(),'mtf');
    await page.evaluate(()=>document.querySelector('#appNavOriginals').click());
    await page.click('#phMore');
    await page.click('#phPaperKind');
    await page.waitForSelector('#phPaperKind:open');
    await page.waitForTimeout(230);
    await shot('kind');
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{
        const modal=document.createElement('dialog');
        modal.style='padding:24px;width:min(460px,98vw)';
        modal.innerHTML='<div id="dense" style="max-height:300px;overflow:auto"><table style="width:100%"><tbody></tbody></table></div>';
        document.body.append(modal);
        const tbody=modal.querySelector('tbody');
        for(let i=0;i<30;i++){
            const row=tbody.insertRow();
            row.insertCell().textContent='第 '+(i+1)+' 题';
            const s=document.createElement('select');
            s.id='s'+i;s.style='width:160px';s.setAttribute('aria-label','题号'+i);
            s.append(new Option('请选择试题',''));
            s.append(new Option('第二次生物学模拟练习卷（全班共用）及详细答案（2026 年秋季考试纠错练习 13 套）','large'));
            for(let j=1;j<130;j++)s.append(new Option('题序 '+j+' · 原题 '+j,String(j)));
            s.value=String(i+1);row.insertCell().append(s);row.insertCell().textContent='满分 2 分';
        }
        modal.showModal();
        document.getElementById('dense').scrollTop=320;
        window.pickerLog=[];
        for(const k of ['input','change'])modal.addEventListener(k,e=>pickerLog.push([e.type,e.target.value]));
    });
    const dynamic=page.locator('#s12');
    await dynamic.click();
    await page.waitForTimeout(220);
    await shot('table');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(()=>[pickerLog,document.getElementById('dense').scrollTop,document.activeElement.id]),
        [[['input','129'],['change','129']],320,'s12']);
    await page.setViewportSize({width:390,height:768});
    await dynamic.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(240);
    const bounds=await dynamic.locator('option[value=large]').boundingBox();
    assert(bounds.height>44 && bounds.x>=0 && bounds.x+bounds.width<=390);
    await shot('long');
    await page.keyboard.press('Escape');
    assert(await dynamic.isVisible());
    await page.emulateMedia({forcedColors:'active'});
    assert.notEqual(await dynamic.evaluate(el=>getComputedStyle(el).appearance),'base-select');
    assert.deepEqual(errors,[]);
    console.log(dark?'Dark':'Light','picker navigation, event order, nested dismissal, scrolling, narrow menu and forced colors passed');
    await page.close();
}
(async()=>{
    const b=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{await test(b,false);await test(b,true)}finally{await b.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
