// Browser regression tests with in-memory exam data and intercepted requests only.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const students=Array.from({length:12},(_,i)=>({id:'s'+i,name:'学员'+(i+1),grade:i<8?'高28届':'高29届',
    competitionClass:i%2?'甲班':'乙班',awards:[],gradeHistory:[],isActive:true}));
const exams=Array.from({length:80},(_,i)=>({id:'e'+i,name:'生物联赛模拟测验 '+(i+1),paperKey:'',paperType:'',
    date:new Date(Date.UTC(2025,8,21+i*5)).toISOString().slice(0,10),count:students.length,totalScore:100}));
const scores=exams.flatMap((e,i)=>students.map((s,j)=>({examId:e.id,studentId:s.id,
    rawScore:i===0?[96,96,87,85,83,81,77,72,66,60,48,33][j]:Math.round(63+21*Math.sin(i*2.19)+16*Math.cos(i*j+.7))})));
const details={exam:{...exams[0],mean:74,median:79,max:96,min:33,hasItems:false},items:[],
    scores:scores.slice(0,12).map((s,i)=>({...students[i],...s,rank:i===1?1:i+1,
        percentile:100*(1-(i<2?1:i+.5)/12),marks:[],t:70-i*3}))};
const mock={'/api/roster/summary':{students,exams,scores},'/api/results':{exams,papers:[]},
    '/api/results/exam/e0':details,'/api/config/metadata':{question_types:[],difficulties:[]},
    '/api/categories':[],'/api/stats':{status:'success',total_count:0,visual_count:0,daily_adds:{}}};
(async()=>{
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{
        const page=await browser.newPage({viewport:{width:1512,height:1100},reducedMotion:'reduce'});
        page.setDefaultTimeout(4000);
        const errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        await page.route('**/*',route=>{
            const p=new URL(route.request().url()).pathname;
            if(p.startsWith('/api/'))return route.fulfill({json:mock[p]||{}});
            const file=path.join(__dirname,'..','static',p==='/'?'index.html':p.replace(/^\/static\//,''));
            return fs.existsSync(file)?route.fulfill({path:file}):route.abort();
        });
        await page.goto('http://biobank.test/');
        const screenshot=async(name,selector)=>{if(process.env.CHECK_SHOTS)await page.locator(selector).first().screenshot({path:path.join(process.env.CHECK_SHOTS,name+'.png')})};
        await page.evaluate(()=>Campus.student('s0'));
        await page.waitForSelector('.rp-exam-hit');
        assert.equal(await page.locator('.rp-exam-hit').count(),80);
        assert.equal(await page.locator('.rp-trace-name').count(),3);
        assert.equal(await page.locator('.rp-person .rp-table .camp-rank').count(),80);
        const hit=page.locator('.rp-exam-hit[data-id=e32]');
        await hit.locator('rect').hover();
        assert.match(await page.locator('.rp-trend-exam').innerText(),/模拟测验 33/);
        await screenshot('overview','.rp-columns .rp-box');
        await hit.focus();await page.keyboard.press('ArrowRight');
        assert.match(await page.locator('.rp-trend-exam').innerText(),/模拟测验 34/);
        await page.keyboard.press('Home');
        assert.match(await page.locator('.rp-trend-exam').innerText(),/模拟测验 1\s/);
        await page.keyboard.press('End');
        assert.match(await page.locator('.rp-trend-exam').innerText(),/模拟测验 80/);
        for(const key of ['gradeRate','t','percentile'])await page.click('[data-r=line][data-id='+key+']');
        assert.equal(await page.locator('.rp-trace').count(),6);
        assert.equal(await page.evaluate(()=>Roster.exportContext().charts[0].node.querySelectorAll('.rp-trace').length),6);
        await screenshot('dense','.rp-columns .rp-box');
        await page.click('[data-r=trend-mode][data-id=overlay]');
        assert.equal(await page.locator('.rp-trace-name').count(),0);
        await screenshot('overlay','.rp-columns .rp-box');
        await page.click('[data-r=fit]');
        assert.ok(await page.locator('.rp-trend-plot').evaluate(el=>el.scrollWidth>el.clientWidth*2));
        await page.waitForFunction(()=>Math.abs(document.querySelector('.rp-trend-plot').getBoundingClientRect().left-
            document.querySelector('.rp-trend-scale').getBoundingClientRect().left)<1);
        assert.ok(await page.locator('.rp-trend-plot svg>text').evaluateAll(texts=>texts.every((node,i)=>
            !i||node.getBoundingClientRect().left>texts[i-1].getBoundingClientRect().right)));
        await screenshot('wide','.rp-trend');
        await page.click('[data-r=fit]');
        await page.setViewportSize({width:390,height:850});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await screenshot('mobile','.rp-columns .rp-box');
        await page.setViewportSize({width:1512,height:1100});
        await page.locator('.rp-exam-hit[data-id=e0] rect').click();
        await page.waitForSelector('#gbDialog .camp-rank');
        await screenshot('dialog','#gbDialog');
        await page.click('#gbDialog [data-act=close]');
        await screenshot('rank-header','.gb-rank-actions');
        const ranks=page.locator('#gbRanks .camp-rank');
        assert.equal(await ranks.count(),12);
        const fills=await ranks.evaluateAll(cells=>cells.map(cell=>getComputedStyle(cell).backgroundColor));
        assert.equal(fills[0],fills[1]);
        assert.ok(new Set(fills).size>8);
        assert.equal(await page.locator('#gbRanks .gb-bar>*').count(),0);
        await screenshot('ranks','#gbRanks');
        await page.selectOption('#gbGroup','甲班');
        assert.equal(await ranks.count(),6);
        assert.equal(await ranks.first().evaluate(el=>getComputedStyle(el).backgroundColor),fills[1]);
        await page.evaluate(()=>{changeTheme('ocean',false);toggleDarkMode()});
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        await screenshot('dark','#gbRanks');
        assert.notEqual(await ranks.first().evaluate(el=>getComputedStyle(el).backgroundColor),fills[1]);
        await page.evaluate(()=>Campus.student(''));
        await page.click('[data-r=tab][data-id=compare]');
        await page.waitForSelector('.rp-exam-hit');
        assert.equal(await page.locator('.rp-exam-hit').count(),80);
        assert.equal(await page.locator('.rp-trend .camp-rank').count(),0);
        await page.click('[data-r=compare-view][data-id=summary]');
        assert.equal(await page.locator('.rp-trace').count(),4);
        assert.equal(await page.locator('.rp-trend .camp-rank').count(),0);
        await screenshot('summary','.rp-trend');
        await page.evaluate(()=>Campus.student('s0'));
        await page.waitForSelector('.rp-person .rp-trend');
        await page.fill('.rp-identity [data-filter=end]',exams[0].date);
        await page.locator('.rp-identity [data-filter=end]').blur();
        assert.equal(await page.locator('.rp-exam-hit').count(),1);
        assert.equal(await page.locator('.rp-trend-plot [d*="NaN"]').count(),0);
        assert.deepEqual(errors,[]);
        console.log('Verified growth, keyboard, trend export, overlays, detailed ranking, ties, filters, themes and cross-exam comparison.');
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
