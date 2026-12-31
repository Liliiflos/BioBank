// A disposable synthetic backend. Intercept all shutdown requests, including retries.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const server=spawn('python/python.exe',['-B','-X','utf8','-m','scripts.verify_collections','--serve'],{windowsHide:true});
const logs=[];
server.stdout.on('data',chunk=>logs.push(String(chunk)));
(async()=>{
    const url=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Server startup timeout')),30000);
        server.once('exit',()=>{clearTimeout(timer);reject(Error('Server exited'));});
        server.stderr.on('data',chunk=>{
            logs.push(String(chunk));
            const address=String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
            if(address){clearTimeout(timer);resolve(address);}
        });
    });
    const browser=await chromium.launch({channel:'msedge',headless:true});
    const page=await browser.newPage({viewport:{width:1280,height:840}});
    const shot=async name=>{
        if(process.env.BIOBANK_SHUTDOWN_SHOTS){
            await page.waitForTimeout(450);
            await page.screenshot({path:process.env.BIOBANK_SHUTDOWN_SHOTS+'/'+name+'.png'});
        }
    };
    const calls=[], errors=[];
    const power=page.locator('#appNavigation .app-nav-danger');
    const dialog=page.locator('#mdShutdown');
    const wait=state=>page.locator('#mdShutdown[data-state='+state+']').waitFor();
    const button=name=>dialog.getByRole('button',{name,exact:true});
    let approval=200, probes=[], background=0, instance;
    try{
        await page.route('**/*',async route=>{
            const req=route.request(), target=new URL(req.url());
            if(target.origin!==url)return route.abort();
            if(target.pathname==='/api/shutdown'){
                calls.push(req);
                return approval===0 ? route.abort() : route.fulfill({status:approval,json:{
                    status:calls.length>1?'already_stopping':'success'
                }});
            }
            if(target.pathname==='/healthz' && probes.length){
                const probe=probes.shift();
                if(probe==='deadline') await page.evaluate(()=>{
                    const now=Date.now.bind(Date);
                    Date.now=()=>now()+160000;
                });
                return !probe ? route.abort('connectionrefused') : route.fulfill({
                    json:{server_instance_id:probe==='changed'?'other':instance}
                });
            }
            if(['/api/storage/live','/api/heartbeat','/api/storage/status'].includes(target.pathname))background++;
            return route.continue();
        });
        page.on('pageerror',error=>errors.push(String(error)));
        page.on('dialog',async d=>{errors.push('native '+d.type());await d.dismiss()});
        page.setDefaultTimeout(10000);
        await page.goto(url);
        instance=await page.evaluate(()=>window.__serverInstanceId);
        assert.ok(instance);
        await power.click();
        await wait('confirm');
        assert.equal(await button('取消').evaluate(n=>n===document.activeElement),true);
        await shot('confirm');
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'detached'});
        assert.equal(await power.evaluate(n=>n===document.activeElement),true);
        await power.click();
        await page.mouse.click(8,8);
        await dialog.waitFor({state:'detached'});
        assert.equal(calls.length,0);

        await page.evaluate(()=>{
            changeTheme('#6555ac',false);
            if(!document.documentElement.classList.contains('dark'))document.querySelector('#darkModeBtn').click();
            window.savedFlush=BioPreferences.flush;
            BioPreferences.flush=()=>Promise.reject(new Error('Synthetic write error'));
            confirmShutdown();confirmShutdown();
        });
        assert.equal(await dialog.count(),1);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await wait('pending');
        await shot('pending');
        assert.equal(calls.length,0);
        await page.evaluate(()=>BioPreferences.flush=window.savedFlush);
        approval=0;
        await button('重试保存').click();
        await wait('error');
        await shot('error');
        approval=200;
        probes=[false,'active',false,false];
        await button('重试').click();
        await wait('stopping');
        await page.keyboard.press('Escape');
        await wait('stopping');
        await shot('waiting');
        await wait('done');
        assert.equal(probes.length,0);
        assert.equal(calls.length,2);
        assert.equal(await page.title(),'BioBank 已关闭');
        await page.keyboard.press('Escape');
        await wait('done');
        await shot('complete');
        assert.equal(await dialog.locator('h2').evaluate(h=>getComputedStyle(h).boxShadow),'none');
        const paused=background;
        await page.waitForTimeout(1900);
        assert.equal(background,paused);

        await page.reload();
        approval=409;
        await power.click();
        await button('关闭题库').click();
        await wait('changed');
        await shot('changed');
        await Promise.all([page.waitForEvent('load'),button('刷新页面').click()]);
        approval=200;
        probes=['deadline'];
        await power.click();
        await button('关闭题库').click();
        await wait('timeout');
        await shot('timeout');
        probes=['changed'];
        await button('继续检查').click();
        await wait('changed');
        await page.reload();
        await page.emulateMedia({reducedMotion:'reduce'});
        await page.setViewportSize({width:365,height:780});
        await page.evaluate(()=>{
            changeTheme('ocean',false);
            if(document.documentElement.classList.contains('dark'))document.querySelector('#darkModeBtn').click();
            BioPreferences.flush=()=>Promise.reject(new Error('Synthetic write error'));
            confirmShutdown();
        });
        await wait('confirm');
        await shot('compact');
        await button('关闭题库').click();
        await wait('pending');
        assert.ok(await dialog.evaluate(n=>n.scrollWidth<=n.clientWidth+1));
        probes=[false,false];
        await button('继续关闭').click();
        await wait('done');
        assert.equal(await dialog.evaluate(n=>n.getAnimations({subtree:true}).length),0);
        await shot('compact-complete');
        for(const req of calls){
            assert.equal(req.method(),'POST');
            assert.equal(req.headers()['x-mathbank-launch-id'],instance);
            assert.ok(req.headers()['x-local-token']);
        }
        assert.deepEqual(errors,[]);
        console.log('Shutdown UI passed: keyboard, save retry, offline, instance guard, timeout, complete, reduced motion.');
    }catch(error){await shot('failure');throw error;}
    finally{await browser.close();}
})().catch(error=>{console.error(error,logs.slice(-4));process.exitCode=1;}).finally(()=>server.stdin.end('\n'));
