// Test against a disposable local server running the full app with synthetic records.
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const server = spawn('python/python.exe', ['-B','-X','utf8','-m','scripts.verify_collections','--serve'], {windowsHide:true});
const logs = [];
server.stdout.on('data',chunk=>logs.push(String(chunk)));
(async()=>{
    const url = await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Server startup timeout')),30000);
        server.once('exit',()=>{clearTimeout(timer);reject(Error('Server exited'));});
        server.stderr.on('data',chunk=>{
            logs.push(String(chunk));
            const address = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
            if(address){clearTimeout(timer);resolve(address);}
        });
    });
    const browser = await chromium.launch({channel:'msedge', headless:true});
    const page = await browser.newPage({viewport:{width:1450,height:900}});
    const errors = [];
    const shot = async name=>{
        if(process.env.BIOBANK_COLLECTION_SHOTS){
            await page.waitForTimeout(420);
            await page.screenshot({path:process.env.BIOBANK_COLLECTION_SHOTS+'/'+name+'.png'});
        }
    };
    try{
        const click = selector=>page.locator(selector).first().click();
        const wait = selector=>page.locator(selector).first().waitFor();
        const count = selector=>page.locator(selector).count();
        const confirm = async n=>{
            await wait('.collection-dialog[open]');
            assert.equal(await count('.collection-dialog li'),n);
            await click('.collection-dialog [value=delete]');
        };
        page.on('pageerror',e=>errors.push(String(e)));
        page.on('response',r=>{if(r.status()>=400 && r.url().includes('/api/'))errors.push(r.status()+' '+r.url());});
        page.setDefaultTimeout(8000);
        await page.goto(url);
        await click('#appNavRecords');
        await wait('#savedSelection [data-pick-all]');
        await click('#savedPapersListContainer [data-pick-paper]');
        await shot('saved');
        await page.setViewportSize({width:365,height:802});
        await shot('saved-narrow');
        assert.ok(await page.evaluate(()=>document.querySelector('#savedPaperSort').getBoundingClientRect().bottom<=
            document.querySelector('#savedPapersListContainer').getBoundingClientRect().top));
        await page.setViewportSize({width:1450,height:900});
        assert.equal(await page.locator('#savedSelection [data-pick-all]').evaluate(e=>e.indeterminate),true);
        await click('#savedSelection [data-pick-none]');
        assert.equal(await count('#savedPapersListContainer [data-pick-paper]:checked'),0);
        await click('#savedSelection [data-pick-all]');
        await page.fill('#savedPaperSearch','动物学');
        assert.equal(await count('#savedPapersListContainer [data-pick-paper]:checked'),0);
        await click('#savedSelection [data-pick-all]');
        await click('#savedSelection [data-pick-remove]');
        await page.keyboard.press('Escape');
        await click('#savedSelection [data-pick-remove]');
        await confirm(2);
        await wait('#savedPapersListContainer .records-empty-state');
        await page.fill('#savedPaperSearch','');
        assert.equal(await count('#savedPapersListContainer [data-pick-paper]'),1);
        await click('#savedPapersListContainer .saved-paper-delete-action');
        await confirm(1);
        await wait('#savedPapersListContainer .records-empty-state');
        await click('[data-ret-tab=groups]');
        await wait('#retGroupCards [data-review-open]');
        await click('#retSelection [data-pick-all]');
        await shot('groups');
        await click('[data-ret-tab=saved]');
        await click('[data-ret-tab=groups]');
        assert.equal(await count('#retGroupCards [data-pick-paper]:checked'),0);
        await page.evaluate(()=>{changeTheme('obsidian',false);if(!document.documentElement.classList.contains('dark'))document.querySelector('#darkModeBtn').click();});
        await click('#retGroupCards [data-pick-paper]');
        await shot('groups-dark');
        assert.equal(await page.locator('#retGroupSearch').evaluate(e=>{
            const color=getComputedStyle(e).backgroundColor.match(/\d+/g);
            return Math.max(...color)-Math.min(...color)<=6;
        }),true);
        await page.setViewportSize({width:365,height:802});
        await shot('groups-narrow');
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.setViewportSize({width:1450,height:900});
        await page.selectOption('#retGroupStatus','done');
        await click('[data-review-open]');
        await wait('#retPapers [data-pick-paper]');
        const lastCode = await page.locator('#retPapers tr:last-child td:nth-child(3)').innerText();
        await click('#retPapers [data-pick-paper="0"]');
        await click('#retPapers [data-pick-paper="1"]');
        await page.evaluate(()=>{
            window.ReviewLayout.open=async data=>{window.checkedIds=data.studentIds;return null;};
        });
        await click('#retBatch .ret-overview [data-ret=word]');
        assert.deepEqual(await page.evaluate(()=>window.checkedIds),['0','1']);
        await shot('personal');
        await click('#retPaperActions [data-pick-remove]');
        await wait('.collection-dialog[open]');
        assert.match(await page.locator('#collectionDeleteScope').innerText(), /2 份复测成绩/);
        await shot('confirm');
        await confirm(2);
        await page.waitForFunction(()=>document.querySelectorAll('#retPapers [data-pick-paper]').length===1);
        assert.equal(await page.locator('#retPapers tr:last-child td:nth-child(3)').innerText(),lastCode);
        await click('#retPapers [data-ret=remove]');
        await confirm(1);
        await wait('#retGroupCards .gb-blank');
        await page.selectOption('#retGroupStatus','');
        await click('#retGroupCards [data-review-delete]');
        await wait('.collection-dialog');
        await click('.collection-dialog [value=cancel]');
        await click('#retSelection [data-pick-all]');
        await click('#retSelection [data-pick-remove]');
        await confirm(2);
        await wait('#retGroupCards .gb-blank');
        const result=await page.evaluate(async()=>[(await Campus.api('/reviews')).groups.length,
            (await Campus.api('')).exams.map(e=>e.count)]);
        assert.deepEqual(result,[0,[3]]);
        assert.deepEqual(errors,[]);
        console.log('Collections UI passed: filters, scope, cancel, saved and retest deletion, score retention.');
    }catch(e){
        await shot('error');
        console.error(errors);
        throw e;
    }finally{await browser.close();}
})().catch(e=>{console.error(e,logs.slice(-3));process.exitCode=1;}).finally(()=>server.stdin.end('\n'));
