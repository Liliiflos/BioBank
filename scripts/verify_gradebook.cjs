// Run with node scripts/verify_gradebook.cjs. Playwright-core is an optional development dependency.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core'), cp=require('node:child_process'),assert=require('node:assert/strict');
const app=cp.spawn('python/python.exe',['-B','-m','scripts.verify_gradebook'],{windowsHide:true});
(async()=>{
  const url=await new Promise((ok,fail)=>{
    const timer=setTimeout(()=>fail(Error('Server start timeout')),15000);
    app.once('exit',()=>{clearTimeout(timer);fail(Error('Server exited'))});
    app.stderr.on('data',data=>{
      const address=String(data).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if(address){clearTimeout(timer);ok(address)}
      if(String(data).includes('Traceback')) console.log(String(data));
    });
  });
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    const p=await browser.newPage({viewport:{width:1440,height:920}});
    p.setDefaultTimeout(4000);
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('response',r=>{if(r.status()>=400&&!r.url().includes('favicon'))errors.push(r.status()+' '+r.url())});
    const btn=name=>p.locator('[data-act="'+name+'"]:visible').first();
    const click=name=>btn(name).click();
    const wait=async selector=>p.locator(selector).first().waitFor();
    await p.goto(url);
    await wait('[data-act=detail]');
    assert.equal(await p.locator('#gbList tbody tr').count(),2);
    await p.locator('[data-pick=batch]').first().check();
    assert.equal(await p.evaluate(()=>Gradebook.exportContext().examIds.length),1);
    assert.equal(await p.evaluate(()=>Gradebook.exportContext('all').examIds.length),2);
    const batch=await p.evaluate(()=>Gradebook.exportBatch(['e1','e2']));
    assert.equal(batch.length,5);assert.equal(batch[0].rows.length,25);
    await click('cancelSelection');await click('detail');
    await wait('#gbHistogram');
    await click('export');
    assert.deepEqual(await p.evaluate(()=>[ctx.charts.length,ctx.studentIds.length]),[3,12]);
    const r=await p.locator('#gbHistogram').boundingBox();
    await p.mouse.move(r.x+r.width*.15,r.y+40);await p.mouse.down();await p.mouse.move(r.x+r.width*.56,r.y+40,{steps:7});await p.mouse.up();
    const count=await p.locator('#gbRanks tbody tr').count();
    assert.ok(count>0&&count<12);
    await click('clearRange');
    await p.locator('#gbGroup').selectOption('甲1班');
    assert.equal(await p.locator('#gbRanks tbody tr').count(),6);
    await click('clearRank');await click('quick');
    await p.fill('#gbFast','姓名\t总分\n学员12\t2.2');
    await click('fastCheck');await click('fastApply');
    await wait('#gbRanks tbody tr:nth-child(13)');
    await click('editGrid');await wait('#gbGridContent input[data-idx]');
    await p.locator('#gbGridContent input[data-idx]').first().fill('3.2');
    await click('saveGrid');await p.locator('#gbDialog').waitFor({state:'hidden'});
    await click('editMeta');await p.fill('#gbMetaName0','修订记录');
    await click('saveMetadata');await p.getByRole('heading',{name:'修订记录'}).waitFor();
    await p.locator('[data-val=compare]').click();await wait('#gbDiff tbody tr');
    const charts=await p.evaluate(()=>Gradebook.exportContext().tables.map(t=>t.name));
    assert.ok(charts.includes('同卷小题对比'));
    const csv=await p.evaluate(()=>Gradebook.exportContext('all').tables[0].rows
        .map(row=>row.map(cell=>'"'+String(cell??'').replaceAll('"','""')+'"').join(',')).join('\n'));
    await p.evaluate(()=>Gradebook.open({mode:'import'}));
    await p.locator('#gbFile').setInputFiles({name:'detail.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
    await wait('#gbMap table');
    await click('check');
    await click('reuse');
    await click('check');
    await wait('#gbReview table');
    assert.equal(await p.locator('#gbReview .gb-warning').count(),0);
    assert.equal(await p.locator('#gbReview tbody tr').count(),13);
    await click('commit');
    await wait('#gbHistogram');
    await p.evaluate(()=>document.documentElement.classList.add('dark'));
    await p.setViewportSize({width:414,height:840});await p.locator('[data-val=rank]').click();
    await wait('#gbHistogram');
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await p.setViewportSize({width:1440,height:920});
    await p.evaluate(()=>Gradebook.open({mode:'import'}));
    const scanner=async header=>{
        await p.locator('#gbFile').setInputFiles({name:'sheet.tsv',mimeType:'text/tab-separated-values',
            buffer:Buffer.from('机读表\n考号\t姓名\t班级\t总成绩\t'+header+'\n000\t学员00\t\t2.2345000000000006\t2\t0.2345\t0')});
        await wait('#gbMachine');
    };
    await scanner('T02\tt1\tＴ３');
    assert.equal(await p.locator('#gbMap tbody tr').nth(3).locator('td').last().innerText(),'2.2345');
    await click('check');
    assert.match(await p.locator('#gbError').innerText(),/选择试卷/);
    await p.selectOption('#gbPaper','source:abc');
    await p.waitForFunction(()=>document.getElementById('gbCol4')?.value==='m2');
    assert.deepEqual(await p.locator('#gbMap [data-column]').evaluateAll(els=>els.map(e=>e.value)),
        ['examNo','name','classHint','rawScore','m2','m1','m3']);
    await click('modeScores');
    assert.equal(await p.inputValue('#gbCol4'),'');
    await click('modeScores');
    await click('check');await wait('#gbReview table');
    assert.equal(await p.locator('#gbReview .gb-warning').count(),0);
    assert.match(await p.locator('#gbReview tbody').innerText(),/2\.2345/);
    await p.locator('#gbFile').setInputFiles({name:'precision.csv',mimeType:'text/csv',
        buffer:Buffer.from('成绩表\n考号,姓名,总成绩,t1,t2,t3\n\n000,学员00,2.23456,0.2345,2,0')});
    await p.waitForFunction(()=>document.getElementById('gbMap').innerText.includes('precision.csv'));
    await click('check');await wait('#gbReview .gb-warning');
    assert.match(await p.locator('#gbReview .gb-warning').first().innerText(),/第 4 行.*四位小数/);
    assert.equal(await p.locator('[data-act=commit]').isVisible(),false);
    await scanner('t1\tt01\tt3');
    await p.waitForFunction(()=>document.getElementById('gbMachine').innerText.includes('重复'));
    await click('check');assert.equal(await p.locator('[data-act=commit]').isVisible(),false);
    await scanner('t1\tt2\tt4');
    await p.waitForFunction(()=>document.getElementById('gbMachine').innerText.includes('t4'));
    await click('check');assert.equal(await p.locator('[data-act=commit]').isVisible(),false);
    assert.deepEqual(errors,[]);
    console.log('Gradebook UI passed');
  } finally {await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1}).finally(()=>app.kill());

