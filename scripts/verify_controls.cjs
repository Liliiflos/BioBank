'use strict';
// node scripts/verify_controls.cjs — render the real UI with local synthetic data.
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.join(__dirname,'..','static');
const origin = 'http://controls.test';
const panels = {
    Dashboard: '.camp-home-actions button', Bank: '.bank-filter-toggle',
    Import: '.camp-import-tabs button', Originals: '#phScope button, #phMore',
    Analysis: '#anExport, #anChoose', Paper: '#paperQuestionStreamTop button, .paper-layout-toolbar button',
    Records: '.records-secondary-action', Results: '.gb-actions .gb-btn',
    Insights: '#insightsView .iv-button:not(.iv-kpi,.iv-link)', Roster: '#rosterView .rp-btn:not(.rp-link)',
    Export: '#otNav button, #otActions button', Stats: '#statsRefreshBtn, #statsView .bio-actions button',
    Settings: '.storage-actions button, .storage-path button, #settingsNightMode, #githubUpdates button'
};
const fixtures = {
    '/api/storage': {path:'D:\\BioBank',imagePath:'images'},
    '/api/updates': {repo:'example/BioBank',program:{},data:{},task:null},
    '/api/stats': {status:'success',total_count:0,visual_count:0,daily_adds:{}},
    '/api/config/metadata': {question_types:[],difficulties:[]}, '/api/categories': [],
    '/api/bio/analysis/subjects': {counts:{}}, '/api/bio/taxonomy': {disciplines:[]},
    '/api/roster/summary': {exams:[],students:[],scores:[]}
};
async function fixture(route) {
    const url = new URL(route.request().url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/') return route.fulfill({path:path.join(root,'index.html')});
    if (p.startsWith('/static/')) return route.fulfill({path:path.join(root,p.slice(8))});
    if (p.startsWith('/api/')) return route.fulfill({json:fixtures[p] || {
        items:[],total:0,questions:[],papers:[],exams:[],years:[],sources:[]
    }});
    return route.fulfill({status:404,body:''});
}

// Measure glyph ranges separately from icon boxes. Two lines count as one label.
function measure(buttons) {
    const mid = box => (box.top + box.bottom)/2;
    const results = [];
    for (const button of buttons) {
        const box = button.getBoundingClientRect(), css = getComputedStyle(button);
        if (!box.height || !box.width || css.visibility === 'hidden') continue;
        const text = document.createTreeWalker(button,NodeFilter.SHOW_TEXT), lines = [];
        while (text.nextNode()) {
            if (!text.currentNode.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(text.currentNode);
            lines.push(...[...range.getClientRects()].filter(r=>r.width && r.height));
        }
        const label = lines.length ? (Math.min(...lines.map(r=>r.top)) + Math.max(...lines.map(r=>r.bottom)))/2 : null;
        const icon = button.querySelector(':scope > i')?.getBoundingClientRect();
        results.push({id:button.id || button.innerText || button.title,
            centered:css.alignItems === 'center', clipped:button.scrollHeight > button.clientHeight + 1,
            offset:Math.max(label === null ? 0 : Math.abs(label-mid(box)), icon?.height ? Math.abs(mid(icon)-mid(box)) : 0)});
    }
    return results;
}

async function check(browser,width,dark) {
    const page = await browser.newPage({viewport:{width,height:930},reducedMotion:'reduce',serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',fixture);
    await page.goto(origin);
    assert.equal(await page.title(),'BioBank');
    assert.equal((await page.locator('.app-nav-brand-copy').textContent()).trim(),'BioBank');
    assert.equal(await page.locator('#campBack').isVisible(),false);
    if (dark) await page.evaluate(()=>document.documentElement.classList.add('dark'));
    const all = [];
    for (const [name,selector] of Object.entries(panels)) {
        await page.evaluate(id=>document.getElementById(id).click(),'appNav'+name);
        await page.waitForSelector(selector);
        await page.evaluate(async()=>{await document.fonts.ready; await new Promise(requestAnimationFrame);});
        const rows = await page.locator(selector).evaluateAll(measure);
        assert.ok(rows.length,name);
        for (const row of rows) assert.ok(row.centered && !row.clipped && row.offset <= 1, name+' '+JSON.stringify(row));
        all.push(...rows);
    }
    if (width < 600) assert.ok((await page.locator('#campBack').boundingBox()).height >= 44);
    assert.deepEqual(errors,[]);
    console.log(width,dark?'dark':'light',all.length,'controls, max offset',Math.max(...all.map(r=>r.offset)),'px');
    await page.close();
}

(async()=>{
    const browser = await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        await check(browser,1500,false);
        await check(browser,390,true);
    } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
