// Self-contained Edge fixture. Every request is intercepted, including the API.
'use strict';
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const students=Array.from({length:42},(_,i)=>({
    id:'s'+i,name:'学员 '+(i+1),grade:i%2?'高28届':'高29届',competitionClass:['基础班','提高班','集训班'][i%3],
    administrativeClass:'行政 '+(i%5+1)+' 班',isActive:true,awards:[],gradeHistory:[]
}));
const exams=Array.from({length:26},(_,i)=>({id:'e'+i,name:['动物学','遗传学','生物化学','植物学'][i%4]+' · 第 '+(i+1)+' 次训练',
    date:new Date(Date.UTC(2025,8,14+i*9)).toISOString().slice(0,10),totalScore:100,count:students.length,paperKey:'',paperType:''}));
const scores=exams.flatMap((e,i)=>students.map((s,j)=>({examId:e.id,studentId:s.id,
    rawScore:i===25?70:Math.round(54+i*.7+Math.cos(i*.7+j%3)*12+Math.sin(j+.8)*9+(j%3-1)*9)})));
const ranked=scores.slice(0,students.length).sort((a,b)=>b.rawScore-a.rawScore);
const details={exam:{...exams[0],mean:ranked.reduce((n,s)=>n+s.rawScore,0)/ranked.length,
    median:(ranked[20].rawScore+ranked[21].rawScore)/2,max:ranked[0].rawScore,min:ranked.at(-1).rawScore,hasItems:false},items:[],
    scores:ranked.map((s,i)=>({...students.find(p=>p.id===s.studentId),...s,rank:i+1,marks:[],percentile:100-100*(i+.5)/students.length,t:70-i}))};
const mock={'/api/roster/summary':{students,exams,scores},'/api/results':{exams,papers:[]},'/api/results/exam/e0':details,
    '/api/config/metadata':{question_types:[],difficulties:[]},'/api/categories':[],
    '/api/stats':{status:'success',total_count:0,visual_count:0,daily_adds:{}}};

(async()=>{
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{
        const page=await browser.newPage({viewport:{width:1550,height:1080},reducedMotion:'no-preference',hasTouch:true});
        page.setDefaultTimeout(6000);
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route=>{
            const p=new URL(route.request().url()).pathname;
            if(p.startsWith('/api/'))return route.fulfill({json:mock[p]||{}});
            const file=path.join(__dirname,'..','static',p==='/'?'index.html':p.replace(/^\/static\//,''));
            return fs.existsSync(file)?route.fulfill({path:file}):route.abort();
        });
        await page.goto('http://biobank.test/');
        const shot=async(name,sel)=>{
            if(process.env.CHECK_SHOTS)await page.locator(sel).first().screenshot({path:path.join(process.env.CHECK_SHOTS,name+'.png'),animations:'disabled'});
        };
        const clean=async()=>assert.ok(await page.evaluate(()=>![...document.querySelectorAll('svg:has([data-viz])')].some(el=>/NaN|Infinity/.test(el.innerHTML))));
        const press=key=>page.keyboard.press(key);
        await page.evaluate(()=>{changeTheme('ocean',false);return Campus.results('e0');});
        const hist=page.locator('#gbHistogram');
        await hist.waitFor();
        assert.equal(await hist.locator('.gb-frequency').evaluateAll(els=>els.reduce((s,e)=>s+Number(e.textContent),0)),students.length);
        await shot('distribution','#gbBands');
        await page.locator('#gbRanks [data-pick=student]').first().check();
        assert.equal(await page.locator('#gbBatch [data-act=cancelSelection]').innerText(),'取消选择');
        await page.click('#gbBatch [data-act=cancelSelection]');
        const query=page.locator('.gb-query');
        await query.focus();await press('End');
        assert.equal(await query.getAttribute('aria-valuetext'),'100 分及以下 · 42 人');
        await press('Home');assert.equal(await query.getAttribute('aria-valuetext'),'0 分及以下 · 0 人');
        const first=page.locator('.gb-student-dot').first();
        await first.focus();await press('End');
        assert.equal(await page.evaluate(()=>document.activeElement.dataset.stat),ranked[0].rawScore+' 分');
        await page.selectOption('#gbBins','20');
        assert.equal(await hist.locator('[data-bin]').count(),20);
        await hist.locator('[data-bin]').nth(10).focus();await press('Enter');
        assert.equal(await page.locator('#gbRanks tr:has([data-pick=student])').count(),ranked.filter(r=>r.rawScore>=50&&r.rawScore<55).length);
        await press('Escape');
        assert.equal(await page.locator('#gbRanks tr:has([data-pick=student])').count(),students.length);
        await clean();
        await page.evaluate(()=>Campus.insights({tab:'compare',metric:'rate'}));
        await page.waitForSelector('.iv-trend .iv-course');
        assert.equal(await page.locator('.iv-course').count(),4);
        assert.equal(await page.locator('.iv-trend .iv-course-point[tabindex="0"]').count(),1);
        const graph='.iv-card:has(.iv-trend)';
        await shot('groups',graph);
        const column='.iv-course[data-series="0"] .iv-course-point[data-id=e21]';
        const readout=page.locator('#chartDetail.sc-comparison');
        await page.locator(column).hover();
        await readout.waitFor();
        assert.equal(await readout.locator('.sc-reading').count(),4);
        assert.equal(await page.locator('.iv-course-point.sc-inspected[data-id=e21]').count(),4);
        assert.equal(await page.locator('g.sc-inspected .iv-ruler').count(),1);
        const mean=scores.filter(row=>row.examId==='e21').reduce((sum,r)=>sum+r.rawScore,0)/students.length;
        assert.equal(await readout.locator('.sc-reading b').first().innerText(),Number(mean.toFixed(1))+'%');
        await shot('linked',graph);
        await press('Escape');
        assert.equal(await page.locator('.sc-inspected').count(),0);
        await page.click('[data-course="1"]');
        assert.equal(await page.locator('.iv-course.iv-dim').count(),3);
        await shot('isolated',graph);
        await page.locator('.iv-course[data-series="1"] .iv-course-point[data-id=e21]').hover();
        await page.waitForFunction(()=>document.querySelectorAll('#chartDetail.sc-comparison:not([hidden]) .sc-reading').length===1);
        await press('Escape');
        await page.click('[data-course="1"]');
        assert.equal(await page.locator('.iv-course.iv-dim').count(),0);
        await page.locator('.iv-course-point[tabindex="0"]').focus();
        await press('ArrowRight');await press('ArrowDown');
        assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'e17');
        assert.equal(await page.evaluate(()=>document.activeElement.closest('.iv-course').dataset.series),'1');
        await page.waitForFunction(()=>document.querySelectorAll('#chartDetail.sc-comparison:not([hidden]) .sc-reading').length===4);
        await page.click('[data-iv=facet][data-id=split]');
        assert.equal(await page.locator('.iv-trend .sc-name').count(),4);
        await page.evaluate(()=>{changeTheme('obsidian',false);toggleDarkMode();});
        await page.waitForSelector('html.dark.theme-obsidian');
        await shot('split',graph);
        await page.locator('.iv-course[data-series="1"] .iv-course-point[data-id=e21]').tap();
        assert.equal(await page.locator('#scTouchTip .sc-reading').count(),4);
        await shot('linked-touch',graph);
        await press('Escape');
        assert.equal(await page.locator('#scTouchTip').count(),0);
        await shot('ridges','.iv-card:has(.iv-ridge)');
        await page.locator('.iv-ridge .sc-ridge-row').first().focus();
        await press('ArrowDown');assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'e17');
        assert.equal(await page.evaluate(()=>Insights.exportContext().charts.length),5);
        await page.selectOption('[data-iv-select=metric]','rank');
        await clean();
        await page.click('[data-iv=tab][data-id=map]');
        await page.locator('.iv-map-point').first().focus();
        await press('ArrowRight');assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'s1');
        await shot('scatter','.iv-pair');
        await page.click('[data-iv=tab][data-id=heat]');
        await shot('heat','.iv-card:has(.iv-heat)');
        await page.evaluate(()=>Campus.student(''));
        await page.locator('#rosterView [data-check]').first().check();
        assert.equal(await page.locator('#rosterView [data-r=clear]').innerText(),'取消选择');
        await page.click('#rosterView [data-r=clear]');
        await page.click('[data-r=tab][data-id=compare]');
        await page.click('[data-r=compare-view][data-id=density]');
        assert.equal(await page.locator('.rp-density .sc-ridge-row').count(),exams.length);
        await page.locator('.rp-density .sc-ridge-row').first().focus();
        await press('End');assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'e25');
        await clean();
        await page.setViewportSize({width:390,height:850});
        await page.emulateMedia({reducedMotion:'reduce'});
        await page.evaluate(()=>Campus.results('e0'));
        await page.waitForSelector('#gbBands');
        await shot('distribution-mobile','#gbBands');
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.equal(await page.locator('.gb-probability').evaluate(el=>getComputedStyle(el).animationName),'none');
        await page.evaluate(()=>Campus.insights({tab:'compare',examIds:['e25']}));
        await page.waitForSelector('.iv-trend');
        assert.equal(await page.locator('.iv-course-point').count(),4);
        const single=page.locator('.iv-course[data-series="0"] .iv-course-point').first();
        await single.tap();
        const touch=page.locator('#scTouchTip');
        await touch.waitFor();
        assert.ok(await touch.evaluate(el=>{
            const r=el.getBoundingClientRect();
            return r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight;
        }));
        await page.evaluate(()=>{window.openedExam='';window.previousResults=Campus.results;Campus.results=id=>{window.openedExam=id};});
        await single.tap();
        assert.equal(await page.evaluate(()=>window.openedExam),'e25');
        await page.evaluate(()=>{Campus.results=window.previousResults;});
        await press('Escape');
        await clean();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        if(process.env.CHECK_SHOTS){
            await page.setViewportSize({width:1550,height:1080});
            await page.evaluate(()=>Campus.insights({tab:'compare',metric:'rate'}));
            await page.waitForSelector('.iv-course');
            await page.evaluate(()=>ExportCenter.open('insights'));
            await page.click('#exportView [data-ot=format][data-key=html]');
            const [report]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.click('#exportView [data-ot=save]')]);
            const output=fs.readFileSync(await report.path(),'utf8');
            const images=[...output.matchAll(/data:image\/png;base64,([^"]+)/g)];
            assert.equal(images.length,5);
            for(const [i,match] of images.entries()){
                const image=Buffer.from(match[1],'base64');
                assert.ok(image.length>5000);
                fs.writeFileSync(path.join(process.env.CHECK_SHOTS,'export-'+i+'.png'),image);
            }
            await report.delete();
        }
        assert.deepEqual(errors,[]);
        console.log('Student charts OK · distributions, filtering, ties, keyboard, group focus, split and overlay, export, dark and mobile.');
    }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
