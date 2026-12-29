'use strict';
// Run on an isolated, populated copy. node scripts/verify_workspace_scroll.cjs 18978 [--compact]
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536 && port !== 8126);
const executablePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const views = ['dashboard','bank','import','originals','analysis','paper','records','results','insights','roster','export','stats','settings'];
const lists = {
    bank:['#questionsList'], originals:['#bioPapersList','#bioPaperDetail'],
    analysis:['#anRanking','.an-table-scroll'], paper:['#paperQuestionStream','#a4PaperPreviewSheet'],
    results:['.gb-grid'], insights:['.iv-scroll'], roster:['.rp-table']
};

async function enter(page, id) {
    const item = page.locator('#appNavigation [data-app-nav-target=' + id + ']');
    // The roster retains its previous table while loading a fresh snapshot.
    // Wait for the new wrapper before attaching wheel probes to its children.
    const previousRoster = id === 'roster' ? await page.$('#rosterView .rp-wrap') : null;
    if (await item.isVisible()) await item.click();
    else {
        await page.click('#workspaceDropdownBtn');
        await page.click('#ws-btn-' + id);
    }
    await page.waitForSelector('#' + id + 'WorkspaceSection');
    if (previousRoster) {
        await page.waitForFunction(old => !old.isConnected, previousRoster);
        await previousRoster.dispose();
    }
    const ready = {dashboard:'#homeSubjects > :not(.md-subject-axis)',bank:'#questionsList .bank-card-select',
        originals:'#bioPapersList .archive-row',analysis:'#anRanking .an-rank',
        paper:'#paperQuestionStream .paper-resource-card',stats:'#statsCalendarGrid > *',roster:'#rosterView .rp-wrap'};
    if (ready[id]) await page.waitForSelector(ready[id]);
    await page.waitForTimeout(360);
    const overflow = await page.evaluate(id => ['#appContentShell > header','#'+id+'WorkspaceSection'].map(s => {
        const el = document.querySelector(s);
        return el.scrollWidth - el.clientWidth;
    }), id);
    assert(overflow.every(px => px <= 2), id + ' horizontal overflow ' + overflow);
    assert.equal(await item.getAttribute('aria-current'), 'page');
}

async function checkEdges(page, locator) {
    if (!await locator.isVisible()) return 0;
    if (!await locator.evaluate(el => el.scrollHeight - el.clientHeight > 6 &&
        ['auto','scroll'].includes(getComputedStyle(el).overflowY))) return 0;
    for (const sign of [1,-1]) {
        // Start just inside the limit, cross it, then keep sending wheel events.
        const point = await locator.evaluate((node, d) => {
            const panel = node.closest('[id$="WorkspaceSection"]');
            const rect = el => el.getBoundingClientRect();
            if (node !== panel) panel.scrollTop += rect(node).top - rect(panel).top - 60;
            const limit = node.scrollHeight - node.clientHeight;
            node.scrollTop = d > 0 ? Math.max(0,limit-120) : Math.min(limit,120);
            const y = (Math.max(rect(node).top,rect(panel).top) + Math.min(rect(node).bottom,rect(panel).bottom)) / 2;
            const x = rect(node).left + Math.min(node.clientWidth * .45, node === panel ? 6 : 85);
            const read = () => [node.scrollTop,panel.scrollTop,node.scrollHeight];
            const states = [read()];
            const record = () => states.push(read());
            node.addEventListener('scroll', record);
            panel.addEventListener('scroll', record);
            window.finishProbe = () => {
                node.removeEventListener('scroll', record);
                panel.removeEventListener('scroll', record);
                record();
                return {states, edge:d>0 ? node.scrollHeight-node.clientHeight : 0};
            };
            return {x,y};
        }, sign);
        await page.mouse.move(point.x,point.y);
        for (let i = 0; i < 6; i++) await page.mouse.wheel(0, sign * 73);
        await page.waitForTimeout(180);
        const {states, edge} = await page.evaluate(() => window.finishProbe());
        const label = String(locator) + ' direction ' + sign + ' samples ' + JSON.stringify(states);
        assert(Math.abs(states.at(-1)[0] - edge) <= 1, label);
        for (let i = 1; i < states.length; i++) {
            for (const j of [0,1]) assert((states[i][j]-states[i-1][j])*sign >= -1, label);
            assert.equal(states[i][2], states[0][2], label);
        }
    }
    return 1;
}

async function delayedHome(page) {
    let release;
    const pending = new Promise(resolve => {release = resolve;});
    await page.route('**/api/stats?summary=true', async r => {await pending; await r.continue();}, {times:1});
    await page.goto('http://127.0.0.1:' + port, {waitUntil:'domcontentloaded'});
    const home = page.locator('#dashboardWorkspaceSection');
    try {
        await page.waitForFunction(() => {
            const root = document.querySelector('#dashboardWorkspaceSection');
            return root.scrollHeight > root.clientHeight + 60;
        });
        const rect = await home.boundingBox();
        await page.mouse.move(rect.x + 8, rect.y + 130);
        await page.mouse.wheel(0, 55);
        await page.waitForFunction(() => document.querySelector('#dashboardWorkspaceSection').scrollTop > 20);
    } finally { release(); }
    await page.waitForSelector('#homeSubjects > *');
    await page.waitForTimeout(320);
    assert(await home.evaluate(el => el.scrollTop > 20), 'Late dashboard data reset a user scroll');
}

async function verifyArchiveRefresh(page) {
    const [before,after] = await page.evaluate(async () => {
        const list = document.getElementById('bioPapersList');
        list.scrollTop = list.scrollHeight - list.clientHeight - 50;
        const top = list.scrollTop;
        await window.PaperHub.refreshUsage();
        return [top, list.scrollTop];
    });
    assert(Math.abs(before-after)<=1, 'Score badges moved the original paper list: ' + [before,after]);
}

async function verifyStatsRefresh(page, section) {
    await page.waitForSelector('#statsRefreshBtn:enabled');
    const [before,during,after] = await section.evaluate(async root => {
        const initial = root.scrollHeight;
        const request = window.refreshStatsWorkspace();
        const loading = root.scrollHeight;
        await request;
        return [initial,loading,root.scrollHeight];
    });
    assert.equal(during,before,'Loading message shifted the statistics page');
    assert.equal(after,before,'Statistics refreshed with a different page height');
}

(async () => {
    const browser = await chromium.launch({headless:true, executablePath});
    try {
        const page = await browser.newPage({viewport:{width:1366,height:620}, deviceScaleFactor:1.25});
        page.setDefaultTimeout(25000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await delayedHome(page);
        if(process.argv.includes('--proof')){
            await page.setViewportSize({width:1500,height:870});
            await enter(page,'paper');
            // Short multiple-choice questions can fit twelve to a single sheet.
            // Create a multi-page draft in browser memory, hydrate through the
            // real API and leave the library's saved basket untouched.
            const draftSize = await page.evaluate(async () => {
                const response = await fetch('/api/questions?page=1&page_size=60&sort=desc');
                if (!response.ok) throw Error('Fixture read failed: ' + response.status);
                const {items} = await response.json();
                const store = window.PaperStore;
                store.cart = items.map(({id}) => ({id,score:2}));
                store.streamPagination.selected.page = 1;
                await window.switchPaperStreamTab('selected');
                window.renderPaperCanvas();
                return store.cart.length;
            });
            await page.waitForSelector('.print-switch button[data-view=print]');
            const position=()=>page.evaluate(()=>{
                const sheet=document.getElementById('a4PaperPreviewSheet');
                return [sheet.scrollTop, sheet.querySelector('.print-switch').getBoundingClientRect().top,
                    document.getElementById('paperQuestionStream').scrollTop,
                    document.getElementById('paperWorkspaceSection').scrollTop];
            });
            await page.waitForTimeout(1100);
            for(const y of [0,930,280,1350]){
                await page.evaluate(y=>{
                    document.getElementById('a4PaperPreviewSheet').scrollTop=y;
                    document.getElementById('paperQuestionStream').scrollTop=500;
                },y);
                await page.waitForTimeout(170);
                const before=await position();
                assert(Math.abs(before[0]-y)<1, 'Draft of '+draftSize+' questions scrolled to '+before[0]+' of '+y+' px');
                const compare=async step=>{
                    const now=await position();
                    assert(before.every((v,i)=>Math.abs(v-now[i])<=1),step+' '+before+' -> '+now);
                };
                await page.click('.print-switch button[data-view=print]');
                await compare('waiting');
                await page.waitForSelector('.proof-page[src]',{state:'attached',timeout:85000});
                await page.waitForTimeout(280);
                await compare('rendered');
                await page.click('.print-switch button[data-view=edit]');
                await page.waitForTimeout(200);
                await compare('edit');
                console.log('Preview round trip at '+y+' px passed with '+draftSize+' questions.');
            }
            console.log('Same toolbar, viewport, question list and sheet positions on four paper round trips.');
        }
        await page.setViewportSize({width:820,height:580});
        await page.click('#themeDropdownBtn');
        await page.waitForTimeout(280);
        const palette = await page.locator('#themeDropdownMenu').boundingBox();
        assert(palette.x>=0 && palette.x+palette.width<=820);
        await page.keyboard.press('Escape');
        let checked = 0;
        const screens = process.argv.includes('--compact')
            ? [[1024,570,true],[340,736,false]] : [[1366,768,false],[390,844,true]];
        for (const [width,height,dark] of screens) {
            await page.setViewportSize({width,height});
            if (await page.evaluate(() => document.documentElement.classList.contains('dark')) !== dark) {
                await page.click('#darkModeBtn');
            }
            assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), dark);
            for (const id of views) {
                await enter(page,id);
                const section = page.locator('#'+id+'WorkspaceSection');
                const candidates = lists[id] || [];
                if (id === 'originals') await verifyArchiveRefresh(page);
                if (id === 'stats') await verifyStatsRefresh(page,section);
                if (['dashboard','stats'].includes(id)) {
                    assert.equal(await section.evaluate(el=>getComputedStyle(el).overscrollBehaviorY),'none');
                    checked += await checkEdges(page,section);
                }
                for (const selector of candidates) checked += await checkEdges(page,section.locator(selector).first());
            }
            console.log(width + 'px, ' + (dark ? 'dark' : 'light') + ', 13 workspaces passed');
        }
        assert(checked >= 10);
        assert.deepEqual(errors, []);
        console.log('Late data, wheel direction and both ends of ' + checked + ' scrollable panes passed.');
    } finally { await browser.close(); }
})().catch(e => {console.error(e);process.exitCode = 1;});
