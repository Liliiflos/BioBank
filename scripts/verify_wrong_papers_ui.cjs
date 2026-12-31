// End-to-end retest export using the disposable synthetic collection server.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const server=spawn('python/python.exe',['-B','-X','utf8','-m','scripts.verify_collections','--serve'],{windowsHide:true});
const logs=[];
server.stdout.on('data',chunk=>logs.push(String(chunk)));
(async()=>{
    const url=await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error('Server startup timeout')),30000);
        server.once('exit',()=>{clearTimeout(timeout);reject(Error('Server exited'));});
        server.stderr.on('data',chunk=>{
            logs.push(String(chunk));
            const address=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
            if(address){clearTimeout(timeout);resolve(address);}
        });
    });
    const browser=await chromium.launch({channel:'msedge',headless:true});
    const page=await browser.newPage({viewport:{width:1450,height:900}});
    const errors=[];
    const shot=async name=>{
        if(process.env.BIOBANK_REVIEW_SHOTS) await page.screenshot({path:process.env.BIOBANK_REVIEW_SHOTS+'/'+name+'.png'});
    };
    try{
        page.on('pageerror',error=>errors.push(String(error)));
        page.on('response',res=>{
            if(res.status()>=400 && res.url().includes('/api/')) errors.push(res.status()+' '+res.url());
        });
        page.setDefaultTimeout(30000);
        const first=selector=>page.locator(selector).first();
        const dlg='.review-layout[open] ';
        const input=name=>first(dlg+'[name='+name+']');
        const ready=async edition=>{
            await first(dlg+'.rl-pages[data-edition='+edition+'] img').waitFor();
            await page.waitForFunction(()=>document.querySelector('.review-layout .rl-page')?.naturalWidth>0);
        };
        const download=async()=>{
            const pending=page.waitForEvent('download');
            await first(dlg+'[data-review-confirm]').click();
            const file=await pending;
            assert.equal(await file.failure(), null);
            return file.suggestedFilename();
        };
        await page.goto(url);
        await first('#appNavRecords').click();
        await first('[data-ret-tab=groups]').click();
        await first('[data-review-open]').click();
        const word=first('#retPapers [data-ret=word]');
        const code=await first('#retPapers tbody tr td:nth-child(3)').innerText();
        assert.match(code,/^R[A-F0-9]{14}$/);
        await word.click();
        assert.equal(await input('show_paper_code').isChecked(),false);
        assert.equal(await input('include_key').isChecked(),true);
        assert.ok(!(await input('sample').innerText()).includes(code));
        await input('include_explanations').uncheck();
        assert.equal(await input('include_key').isChecked(),true);
        await input('edition').selectOption('answers');
        await ready('answers');
        await shot('answers');
        const hidden=await download();
        assert.ok(hidden.includes('学员0') && !hidden.includes(code),hidden);
        await word.click();
        await input('show_paper_code').check();
        assert.ok((await input('sample').innerText()).includes(code));
        await input('include_explanations').check();
        await input('include_key').uncheck();
        assert.equal(await input('include_explanations').isChecked(),true);
        await ready('student');
        await shot('visible');
        const visible=await download();
        assert.ok(visible.includes(code),visible);
        await first('#retBatch .ret-overview [data-ret=pdf]').click();
        assert.equal(await input('show_paper_code').isChecked(),false);
        assert.equal(await input('sample').locator('option').count(),3);
        await first(dlg+'[data-reset]').click();
        await page.setViewportSize({width:390,height:840});
        await page.waitForFunction(() => {
            const box=document.querySelector('.review-layout[open]');
            return window.innerWidth===390 && box && box.clientWidth<=390 && box.scrollWidth<=box.clientWidth+1;
        },null,{timeout:3000});
        await shot('compact');
        assert.ok(await first('.review-layout').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        await page.setViewportSize({width:1450,height:900});
        const batchFile=await download();
        assert.match(batchFile,/^错题卷-[0-9a-f]{8}-pdf\.zip$/);
        assert.deepEqual(errors,[]);
        console.log('Retest layout passed: previews, independent toggles, privacy reset, downloads, compact view.');
    }catch(error){
        await shot('error');
        console.error(errors);
        throw error;
    }finally{await browser.close();}
})().catch(error=>{console.error(error,logs.slice(-4));process.exitCode=1;}).finally(()=>server.stdin.end('\n'));
