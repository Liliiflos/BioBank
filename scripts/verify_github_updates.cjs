'use strict';
// Run with node scripts/verify_github_updates.cjs. Browser traffic is fulfilled entirely from local fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const executablePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = path.join(__dirname, '..', 'static');
const origin = 'http://update-ui.test';
const requests = [], external = [], errors = [];
const state = {
    repo:'Liliiflos/BioBank',checkedAt:0,auth:'本机 GitHub 凭据',
    program:{current:'3.2.0',latest:'',available:false,bytes:0,notes:''},
    data:{current:'',latest:'',available:false,bytes:0,notes:''}, task:null
};
let failCheck = true, failPrepare = false;

async function routeFixture(route) {
    const request = route.request(), url = new URL(request.url()), src = url.pathname;
    if (url.origin !== origin) {
        external.push(request.url());
        return route.abort();
    }
    if (src === '/') return route.fulfill({path:path.join(root,'index.html')});
    if (/^\/static\/(css|js|lib)\//.test(src)) return route.fulfill({path:path.join(root,src.slice(8))});
    if (src === '/api/storage') return route.fulfill({json:{path:'D:\\BioBank',backupPath:'D:\\Backups',imagePath:'images'}});
    if (src.startsWith('/api/updates')) {
        const method = request.method();
        requests.push({method,src,body:request.postDataJSON(),csrf:request.headers()['x-local-token']});
        if (src === '/api/updates/check') {
            if (failCheck) return route.fulfill({status:403,json:{detail:'请完成 GitHub 授权。'}});
            state.checkedAt = 1800000000;
            state.auth = '已连接 GitHub';
            Object.assign(state.program,{latest:'3.2.1',available:true,bytes:250000000,
                notes:'版本内容 <img src="invalid"> 保留纯文本'});
            Object.assign(state.data,{latest:'2026.12.16',available:true,bytes:1080000000,notes:'题库修订'});
        }
        if (src === '/api/updates/prepare') {
            if (failPrepare) return route.fulfill({status:409,json:{detail:'请先完成目录切换。'}});
            const {kind,version} = request.postDataJSON();
            state.task = {kind,version,status:'downloading',done:25,total:100,message:'下载中'};
        } else if (src === '/api/updates' && state.task?.status === 'downloading') {
            state.task = {...state.task,done:100,status:'ready',message:'校验完成'};
        } else if (src === '/api/updates/cancel') state.task = null;
        return route.fulfill({json:state});
    }
    if (src.startsWith('/api/')) return route.fulfill({json:{items:[], total:0}});
    return route.fulfill({status:404,body:''});
}

async function verify(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { window.__localToken = 'fixture'; });
    await page.goto(origin);
    const card = page.locator('#githubUpdates'), get = id => page.locator('#githubUpdate' + id);
    const update = kind => card.locator('[data-kind="' + kind + '"] button');
    const open = () => page.evaluate(() => window.selectWorkspace('settings','系统设置'));
    const settled = () => page.locator('#githubUpdates[aria-busy="false"]').waitFor({state:'visible'});
    const click = async id => { await get(id).click(); await settled(); };
    const fits = async () => assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const version = await card.getAttribute('data-ui-version');
    await card.evaluate(el => { el.dataset.uiVersion = '3.2.0'; });
    assert.equal(requests.length,0);
    await open();
    await settled();
    assert.equal(requests.length,1);
    assert.equal(requests[0].method,'GET');
    assert.equal(requests[0].src,'/api/updates');
    assert(await update('data').isDisabled());
    assert.match(await card.textContent(),/3\.2\.0/);
    assert.match(await card.textContent(),/本地题库/);
    assert.equal(await card.locator('input,textarea').count(),0);
    await click('Check');
    assert.match(await get('Status').textContent(),/GitHub 授权/);
    failCheck = false;
    await click('Check');
    assert(await update('program').isEnabled() && await update('data').isEnabled());
    assert.equal(await card.locator('.gh-product img').count(),0);
    assert.match(await card.textContent(),/3\.2\.1/);
    await update('data').click();
    const planText = await get('Plan').innerText();
    for (const detail of ['导出全部数据','全量替换','试题','原卷','配图','自定义分类','个人组卷','学生档案','成绩及关联','草稿','试题篮']) {
        assert(planText.includes(detail), detail);
    }
    assert(await get('Check').isDisabled() && await update('program').isDisabled());
    await get('Back').click();
    assert.equal(requests.filter(r => r.src.endsWith('/prepare')).length,0);
    await update('data').click();
    failPrepare = true;
    await click('Confirm');
    assert.match(await get('Status').textContent(),/目录切换/);
    failPrepare = false;
    await update('data').click();
    await click('Confirm');
    assert.deepEqual(requests.at(-1).body,{kind:'data',version:state.data.latest});
    assert.equal(await card.locator('progress').evaluate(el=>el.position),0.25);
    assert(await get('Check').isDisabled() && await update('program').isDisabled());
    await get('Cancel').waitFor();
    assert.equal(requests.at(-1).method,'GET');
    await page.evaluate(() => {window.confirmShutdown = () => {window.shutdownCalls = (window.shutdownCalls || 0)+1;};});
    assert.equal(await page.evaluate(()=>window.shutdownCalls),undefined);
    await get('Shutdown').click();
    assert.equal(await page.evaluate(()=>window.shutdownCalls),1);
    await click('Cancel');
    assert.equal(requests.at(-1).src,'/api/updates/cancel');
    assert.deepEqual(requests.at(-1).body,{});
    assert(await get('Plan').isHidden());
    await page.setViewportSize({width:375,height:720});
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await update('program').click();
    assert(await card.locator('.gh-replace').isHidden());
    await fits();
    await click('Confirm');
    assert.deepEqual(requests.at(-1).body,{kind:'program',version:state.program.latest});
    await get('Cancel').waitFor();
    await fits();
    await page.evaluate(() => window.selectWorkspace('dashboard','工作台'));
    state.task = {...state.task,status:'applied',message:'软件更新完成'};
    state.program.current = state.program.latest;
    state.program.available = false;
    await open();
    await settled();
    assert.match(await get('Status').textContent(),/软件更新完成/);
    assert(await update('program').isDisabled());
    assert.equal(requests.filter(r => r.src.endsWith('/check')).length,2);
    assert(requests.every(r => r.src === '/api/updates' ? r.method === 'GET' : r.method === 'POST' && r.csrf === 'fixture'));
    // Overlay a newer build on a running 3.6.2 service with an old release cache.
    await page.evaluate(() => window.selectWorkspace('dashboard','工作台'));
    await card.evaluate((el, stamp) => { el.dataset.uiVersion = stamp; },version);
    Object.assign(state.program,{current:'3.6.2',latest:'3.3.0',notes:'旧发布说明'});
    await open();
    await settled();
    const program = card.locator('[data-kind="program"]');
    assert.equal(await program.locator('.gh-current').textContent(),version);
    assert.equal(await program.locator('dt').first().textContent(),'已安装版本');
    assert.match(await get('Status').textContent(),/后台正在运行 3\.6\.2/);
    assert.equal(await program.locator('.gh-latest').textContent(),'待检查');
    assert(await program.locator('details').isHidden());
    assert.equal(await update('program').textContent(),'待重启');
    assert(await update('program').isDisabled() && await update('data').isDisabled());
    await fits();
    await page.evaluate(() => window.selectWorkspace('dashboard','工作台'));
    state.program.current = version;
    await open();
    await settled();
    assert.equal(await program.locator('dt').first().textContent(),'当前版本');
    assert.equal(await program.locator('.gh-current').textContent(),version);
    assert.equal(await get('Status').textContent(),'');
    assert(await get('Check').isEnabled() && await update('data').isEnabled());
    assert.deepEqual(external,[]);
    assert.deepEqual(errors,[]);
    console.log('GitHub update UI passed: local status, explicit check, authorization, confirmation, retry, polling, safe shutdown, cancellation, applied state, narrow dark view.');
}

(async () => {
    const browser = await chromium.launch({executablePath,headless:true});
    try {
        const context = await browser.newContext({viewport:{width:1366,height:860}, serviceWorkers:'block'});
        await context.route('**/*',routeFixture);
        await verify(context);
    } finally { await browser.close(); }
})().catch(error => {console.error(error); process.exitCode = 1;});
