'use strict';
// node scripts/verify_material_ui.cjs <isolated QA port> uses a populated local test library.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname,'..','static');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
const html = read('index.html'), icons = read('css/md-icons.css'), colors = read('css/md-colors.css');
for(const theme of ['emerald','ocean','obsidian','violet','crimson','amber']){
    for(const mode of [':root',':root.dark'])assert(colors.includes(mode+'.theme-'+theme+' {'));
}
for(const name of ['colors','icons','system','shell','home','library','teaching','paper']){
    assert(html.includes('/static/css/md-'+name+'.css'));
    assert(read('css/md-'+name+'.css').length>100);
}
const sources = [html,...fs.readdirSync(path.join(root,'js')).filter(f=>f.endsWith('.js')).map(f=>read('js/'+f))];
for(const text of sources){
    for(const [,key] of text.matchAll(/\bfa-([a-z0-9-]+)\b/g)){
        if(!['brands','solid','regular','spin'].includes(key))assert(icons.includes('i.fa-'+key+'::before'),key);
    }
}
console.log('12 color schemes and static icon mappings passed');
async function browserTest(port){
    assert(Number.isInteger(port) && port>=1024 && port<=65535 && port!==8126);
    const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        const p=await browser.newPage({viewport:{width:1440,height:880},reducedMotion:'reduce'});
        p.setDefaultTimeout(12000);
        const errors=[];
        p.on('pageerror',e=>errors.push(e.message));
        await p.goto('http://127.0.0.1:'+port+'/');
        await p.waitForSelector('#homeSubjects button');
        await p.evaluate(()=>document.fonts.ready);
        assert(await p.evaluate(()=>document.fonts.check('22px "Material Symbols Outlined"')));
        const rail=p.locator('#mdRail');
        await rail.click();
        assert.equal(await rail.getAttribute('aria-expanded'),'false');
        assert((await p.locator('#appNavigation').boundingBox()).width<100);
        await rail.click();
        const values = () => p.locator('#homeSubjects strong').allTextContents();
        const counts = (await values()).map(s=>Number(s.replaceAll(',','')));
        assert(counts.every((n,i)=>i===0||counts[i-1]>=n));
        await p.click('.md-subjects [data-metric=ratio]');
        const total=Number((await p.textContent('#homeTotal')).replaceAll(',',''));
        assert.deepEqual(await values(),counts.map(n=>(100*n/total).toFixed(1)+'%'));
        await p.click('.md-subjects [data-metric=count]');
        await p.click('#mdFind');
        const query=p.locator('#mdQuery');
        await query.press('ArrowDown');
        assert.equal(await query.getAttribute('aria-activedescendant'),'md-choice-1');
        await query.press('Escape');
        assert(await p.locator('#mdFind').evaluate(x=>document.activeElement===x));
        await p.keyboard.press('Control+k');
        await query.fill('数据统计');
        await query.press('Enter');
        await p.waitForSelector('#statsCalendarGrid [data-count]');
        if(await p.isVisible('#mdLatest')){
            await p.click('#mdLatest');
            assert(await p.evaluate(()=>document.activeElement.matches('#statsCalendarGrid [data-viz]')));
        }
        await p.click('.bio-stat-breakdown>div:first-child button');
        await p.waitForSelector('.bank-question-card');
        assert.equal(await p.inputValue('#filterDifficulty'),'easy');
        await p.click('#appNavOriginals');
        const launch=p.locator('[data-archive-locate]').nth(2);
        await launch.scrollIntoViewIfNeeded();
        const id=await launch.getAttribute('data-archive-locate');
        const before=(await launch.boundingBox()).y;
        await launch.click();
        const check=async()=>{
            await p.waitForSelector('#questionsList:not([aria-busy]) .bank-question-card.active[data-id="'+id+'"]');
            await p.waitForSelector('.bank-detail-panel [data-usage-id="'+id+'"]',{state:'attached'});
            assert.equal(await p.inputValue('#filterDifficulty'),'');
            assert.equal(await p.inputValue('#searchInput'),'');
            assert.equal(await p.innerText('#questionResultSummary'),'共 '+total+' 道题');
            assert.equal(await p.isVisible('#bankShowAll'),false);
            const row=p.locator('.bank-question-card.active[data-id="'+id+'"]');
            const box=await row.boundingBox(), list=await p.locator('#questionsList').boundingBox();
            assert(box.y+box.height>list.y && box.y<list.y+list.height,'selected question should be in view');
        };
        await check();
        const code=(await p.locator('.bank-question-card.active').getAttribute('aria-label')).match(/#\d+/)[0];
        assert.match(code,/^#\d+$/);
        await p.click('#campBack');
        await launch.waitFor();
        await p.waitForFunction(({id,y})=>Math.abs(document.querySelector('[data-archive-locate="'+id+'"]')?.getBoundingClientRect().top-y)<2,{id,y:before});
        await p.keyboard.press('Control+k');
        await query.fill(code);
        await p.waitForSelector('#mdMatches [aria-selected=true] span:text-is("试题 '+code+'")');
        await query.press('Enter');
        await check();
        await p.fill('#searchInput',code);
        await p.press('#searchInput','Enter');
        await p.waitForFunction(()=>document.querySelector('#questionResultSummary').textContent==='共 1 道题');
        await p.click('#bankShowAll');
        await p.waitForFunction(n=>document.querySelector('#questionResultSummary').textContent==='共 '+n+' 道题',total);
        await check();
        await p.click('#appNavPaper');
        await p.waitForSelector('#paperQuestionStream[aria-busy=false] .paper-bank-jump');
        const jump=p.locator('.paper-bank-jump').nth(5);
        await jump.scrollIntoViewIfNeeded();
        const target=await jump.getAttribute('data-jump-id');
        const top=await p.locator('#paperQuestionStream').evaluate(el=>el.scrollTop);
        await jump.click();
        await p.waitForSelector('#questionsList:not([aria-busy]) .bank-question-card.active[data-id="'+target+'"]');
        assert.equal(await p.innerText('#questionResultSummary'),'共 '+total+' 道题');
        await p.click('#campBack');
        await jump.waitFor();
        const restored=()=>p.waitForFunction(y=>{
            const stream=document.querySelector('#paperQuestionStream');
            return stream.getAttribute('aria-busy')==='false' && Math.abs(stream.scrollTop-y)<2;
        },top);
        await restored();
        await p.locator('[data-paper-question-id="'+target+'"] button[onclick*="PaperChoices.edit"]').click();
        await p.waitForSelector('#editorSection[data-from-paper="'+target+'"]');
        await p.click('#editorSection .question-editor-close');
        await jump.waitFor();
        await restored();
        await p.click('#appNavDashboard');
        const recent=p.locator('#homeList article button:first-child').first();
        await recent.waitFor();
        const title=await recent.getAttribute('title');
        await p.keyboard.press('Control+k');
        await query.fill(title);
        const result=p.locator('#mdMatches [role=option]').filter({hasText:title}).first();
        await result.click();
        await p.waitForSelector('#bioPaperDetail [data-archive-locate]');
        // A previous detail remains visible while the requested paper loads.
        await p.waitForFunction(expected=>document.getElementById('bioPaperDetail').innerText.includes(expected),title);
        assert((await p.innerText('#bioPaperDetail')).includes(title));
        assert.deepEqual(errors,[]);
        console.log('Rail, statistics, question and paper search, full-list navigation, archive and paper scroll restoration passed');
    } finally {await browser.close();}
}
if (process.argv[2]) browserTest(Number(process.argv[2])).catch(err=>{console.error(err);process.exitCode=1;});
