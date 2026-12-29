'use strict';
// Run against an isolated QA library with papers and synthetic teaching records.
// node scripts/verify_workspace_flow.cjs 18978
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port < 65536 && port !== 8126);
const executablePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
(async () => {
    const browser = await chromium.launch({headless:true, executablePath});
    try {
        const page = await browser.newPage({viewport:{width:1380, height:776}, reducedMotion:'reduce', acceptDownloads:true});
        page.setDefaultTimeout(12000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const mouse = await page.context().newCDPSession(page);
        const click = selector => page.locator(selector).first().click();
        const side = async (button, target) => {
            const index = await page.evaluate(() => history.state.index) + (button === 'back' ? -1 : 1);
            for (const type of ['mousePressed','mouseReleased']) {
                await mouse.send('Input.dispatchMouseEvent', {type,button,x:510,y:312,clickCount:1});
            }
            await page.waitForSelector(target);
            // A physical click can send mouseup and auxclick as well as popstate.
            await page.waitForTimeout(130);
            assert.equal(await page.evaluate(() => history.state.index), index);
            assert(await page.locator(target).first().isVisible());
        };
        await page.goto('http://127.0.0.1:' + port);
        assert.equal(await page.getByText('关于题库',{exact:true}).count(), 0);
        await click('#appNavAnalysis');
        const list = page.locator('#anRanking');
        await page.waitForSelector('#anRanking .an-rank');
        await list.evaluate(el => { el.scrollTop = el.scrollHeight - el.clientHeight - 36; });
        const rect = await list.boundingBox();
        await page.mouse.move(rect.x+90,rect.y+168);
        await page.mouse.wheel(0,150);
        await page.waitForFunction(() => Math.abs(document.getElementById('analysisWorkspaceSection').scrollTop - 114) <= 1);
        const positions = () => list.evaluate(el => [el.scrollTop, el.closest('.bio-workspace').scrollTop]);
        const old = await positions();
        await click('#appNavStats');
        await side('back','#anRanking .an-rank');
        assert.deepEqual(await positions(), old);
        await side('forward','#statsWorkspaceSection');
        await click('#appNavBank');
        await page.locator('.bank-card-select input').first().check();
        const ids = await page.evaluate(() => BankDelete.selectedQuestions());
        assert.equal(ids.length, 1);
        await click('#bankSelectionBar [onclick*="ExportCenter"]');
        const row = '#libraryExportList input[data-question-id="'+ids[0]+'"]';
        await page.waitForSelector(row);
        assert(await page.isChecked(row));
        assert.equal(await page.locator('#exportWorkspaceSection #bankTransfer').count(),1);
        assert.equal(await page.locator('dialog[open],[aria-modal=true]:visible').count(),0);
        await click('#bankTransfer .mb-transfer-pane-header button');
        await page.waitForSelector('#shareImportGrid #libraryImportBtn');
        assert.equal(await page.locator('#paperImportGrid').isVisible(),false);
        await click('.camp-import-tabs [aria-controls=paperImportGrid]');
        await side('back','#shareImportGrid #libraryImportFile');
        await side('back',row);
        assert(await page.isChecked(row));
        await side('forward','#shareImportGrid #libraryImportFile');
        await click('#campBack');
        await page.waitForSelector(row);
        await click('#libraryExportResultsViewBtn');
        await page.waitForSelector('#libraryExportList article:nth-child(10)');
        assert(await page.locator('#libraryExportList').evaluate(el => el.clientHeight >= el.scrollHeight - 1));
        await click('#libraryExportNextBtn');
        await page.waitForFunction(() => document.getElementById('libraryExportPageLabel').textContent.startsWith('2 /'));
        await click('#libraryExportSelectedViewBtn');
        await page.waitForSelector(row);
        const [zip] = await Promise.all([page.waitForEvent('download',{timeout:40000}), click('#libraryExportBtn')]);
        assert.match(zip.suggestedFilename(), /\.zip$/i);
        assert.equal(fs.readFileSync(await zip.path()).subarray(0,2).toString(),'PK');
        await zip.delete();
        for (const width of [390, 340]) {
            await page.setViewportSize({width,height:844});
            assert(await page.evaluate(() => ['#exportWorkspaceSection','#appContentShell > header','#bankTransfer'].every(selector => {
                const el = document.querySelector(selector);
                return el.scrollWidth <= el.clientWidth + 2;
            })));
        }
        // Compact navigation shares all desktop entry points, including their actions.
        const labels = await page.evaluate(()=>[
            Array.from(document.querySelectorAll('#appNavigation [data-app-nav-target]'),e=>[e.dataset.appNavTarget,e.querySelector('span').textContent]),
            Array.from(document.querySelectorAll('#workspaceDropdownMenu button'),e=>[e.id.slice(7),e.querySelector('span').textContent])
        ]);
        assert.equal(labels[0].length,13);
        assert.deepEqual(labels[0],labels[1]);
        await click('#workspaceDropdownBtn');
        await page.keyboard.press('Home');
        assert.equal(await page.evaluate(()=>document.activeElement.id),'ws-btn-dashboard');
        await click('#ws-btn-settings');
        await page.waitForSelector('#storagePath:enabled');
        assert.equal(await page.locator('#storageApply').isEnabled(),false);
        assert.equal(await page.locator('.storage-help,.storage-guide,#imageViewerHint,#homeSummary,#anHelp,.question-editor-step small').count(),0);
        await page.fill('#storagePath','   ');
        assert(await page.isDisabled('#storageApply'));
        await page.fill('#storagePath','D:/example');
        assert(await page.isEnabled('#storageApply'));
        await page.fill('#storagePath','');
        await page.setViewportSize({width:1380,height:776});
        await click('#appNavRecords');
        await page.waitForSelector('#savedPaperResultCount:not(:empty)');
        await page.fill('#savedPaperSearch','test-history-filter');
        await page.selectOption('#savedPaperSort','oldest');
        await click('#appNavStats');
        await side('back','#recordsWorkspaceSection');
        assert.equal(await page.inputValue('#savedPaperSearch'),'test-history-filter');
        await click('#savedPaperReset');
        assert.equal(await page.inputValue('#savedPaperSearch'),'');
        assert.equal(await page.inputValue('#savedPaperSort'),'newest');
        await click('#appNavDashboard');
        await click('.camp-home-actions button');
        await page.waitForSelector('#paperImportGrid');
        assert.equal(await page.locator('#headerUtilityActions .studio-cart,#headerUtilityActions .ex-header').count(),0);
        await page.keyboard.press('Control+k');
        await page.fill('#mdQuery','试题篮');
        await page.keyboard.press('Enter');
        await page.waitForSelector('#paperQuestionStreamTop [aria-pressed=true]');
        const hasItems = await page.evaluate(()=>Boolean(PaperStore.cart.length));
        const isSelected = await page.locator('#paperQuestionStreamTop [aria-pressed=true]').innerText();
        assert.equal(isSelected.includes('已选试题'),hasItems);
        assert.deepEqual(errors,[]);
        console.log('Wheel handoff, mouse side keys, page history, import and export centers, selection, ZIP download and mobile layout passed.');
    } finally {
        await browser.close();
    }
})().catch(e => {console.error(e);process.exitCode=1;});
