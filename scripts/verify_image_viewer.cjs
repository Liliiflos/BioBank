'use strict';
// node scripts/verify_image_viewer.cjs — isolated browser, local static files and synthetic JSON only.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const executablePath = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = path.join(__dirname, '..', 'static');
const origin = 'http://viewer.test';
const png = '/static/test_uploads/model.png';
const markdown = '观察示意图\n\n![图1](' + png + ')';
const question = {id:1, content:markdown, question_type:'single_choice', answer_markdown:markdown,
    difficulty:2, score:1, figure_align:'right', bio_topics:[]};
const paper = {id:'demo', title:'样卷', question_count:1, year:2026, source:'测试'};
const group = {id:'g1', source_paper_id:paper.id, material:'共用材料\n\n' + markdown};

async function isolate(route) {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const src = url.pathname;
    if (src === '/') return route.fulfill({path:path.join(root,'index.html')});
    if (src === png) return route.fulfill({path:path.join(root, 'favicon.png')});
    if (/^\/static\/(css|js|lib)\//.test(src)) return route.fulfill({path:path.join(root, src.slice(8))});
    if (src === '/api/questions') return route.fulfill({json:{
        items:[question,{...question,id:2,figure_align:'center'}], total:2, page:1, total_pages:1}});
    if (src === '/api/questions/1') return route.fulfill({json:question});
    if (src === '/api/bio/papers') return route.fulfill({json:{total:1,papers:[paper],years:[paper.year],sources:[paper.source]}});
    if (src === '/api/bio/papers/demo') return route.fulfill({json:{paper, questions:[{...question,bio_group:group}]}});
    if (src === '/api/bio/papers/demo/groups/g1') return route.fulfill({json:{group,questions:[question]}});
    if (src.startsWith('/api/')) return route.fulfill({json:{items:[], total:0}});
    return route.fulfill({status:404,body:''});
}

async function check(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => {errors.push(err.message); console.error(err);});
    await page.goto(origin);
    await page.evaluate(async text => {
        // Use real question renderers and the actual editor, selection and paper controls.
        for (const node of document.body.children) {
            if (node.id !== 'imageLightbox' && !node.matches('dialog')) node.style.display = 'none';
        }
        const scene = document.body.appendChild(document.createElement('section'));
        scene.id = 'scene';
        scene.style.cssText = 'overflow:auto;width:100%;height:100vh;display:block';
        for (const id of ['paperContent','paperAnalysisContent','contentPreview','paperQuestionStream','paperCanvasSection']) {
            scene.append(document.getElementById(id));
        }
        const set = (id, value) => {
            const field = document.getElementById(id);
            field.value = value;
            field.dispatchEvent(new Event('input', {bubbles:true}));
        };
        set('editContent', text + '\n\n图注\n\n' + text);
        set('editAnswerMarkdown', text);
        await window.renderPaperWorkspace();
        window.PaperStore.cart = [{id:1,score:1}];
        window.renderPaperCanvas();
    }, markdown);
    const viewer = page.locator('#imageLightbox');
    const img = viewer.locator('img');
    const first = page.locator('#paperContent img').first();
    const opened = async () => {
        await img.waitFor({state:'visible'});
        assert.equal(await img.getAttribute('src'), png);
        assert.equal(await viewer.evaluate(el => el.matches(':modal')), true);
        assert.equal(context.pages().length,1);
    };
    const closed = async () => {
        await viewer.waitFor({state:'hidden'});
        assert.equal(await img.getAttribute('src'),null);
    };
    await page.locator('#paperContent img').nth(1).waitFor({state:'visible'});
    assert.equal(await page.locator('#paperContent img').count(),2);
    await first.click();
    await opened();
    const initial = await img.boundingBox();
    assert(initial.width > 400 && initial.height > 400);
    await img.click();
    assert((await img.boundingBox()).width > initial.width * 1.9);
    const before = await viewer.locator('.iv-stage').evaluate(node => node.scrollTop);
    await page.mouse.down();
    await page.mouse.move(530,200,{steps:6});
    await page.mouse.up();
    assert.notEqual(await viewer.locator('.iv-stage').evaluate(node => node.scrollTop),before);
    await viewer.locator('[data-zoom=fit]').click();
    assert.equal((await img.boundingBox()).width,initial.width);
    await page.mouse.click(5,5);
    await closed();
    assert(await first.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    await opened();
    const [tab] = await Promise.all([context.waitForEvent('page',{timeout:5000}),img.click({button:'right'})]);
    await tab.waitForLoadState();
    assert.equal(tab.url(),origin + png);
    assert(await tab.evaluate(() => window.opener === null));
    await tab.close();
    await page.keyboard.press('Escape');
    await closed();

    for (const image of [page.locator('#paperContent img').last(), page.locator('#paperAnalysisContent img').first(),
        page.locator('#paperQuestionStream img[data-figure-align=right]'),
        page.locator('#paperQuestionStream img[data-figure-align=center]')]) {
        await image.click();
        await opened();
        await viewer.locator('[data-close]').click();
        await closed();
    }
    for (const image of [page.locator('#contentPreview img').first(),page.locator('#contentPreview img').last(),
        page.locator('#paperCanvasSection img.paper-adjustable-image').first()]) {
        await image.click();
        await page.locator('[data-image-view]:visible').click();
        await opened();
        await page.keyboard.press('Escape');
        await closed();
        await image.click({modifiers:['Control']});
        await opened();
        await page.mouse.click(6,6);
        await closed();
    }

    await page.evaluate(async () => {
        document.body.dataset.workspace = 'originals';
        document.getElementById('scene').prepend(document.getElementById('bioPaperDetail'));
        await window.BioBank.loadPapers();
    });
    await page.locator('#bioPaperDetail .bio-original-answer summary').click();
    for (const selector of ['.ph-material img','article > .preview-box img','.bio-original-answer img']) {
        await page.locator('#bioPaperDetail ' + selector).click();
        await opened();
        await page.mouse.click(6,6);
        await closed();
    }
    await page.locator('#bioPaperDetail .ph-material button').click();
    await page.locator('#bioGroupDialog img').first().click();
    await opened();
    await page.keyboard.press('Escape');
    await closed();
    assert(await page.locator('#bioGroupDialog').isVisible());
    await page.keyboard.press('Escape');
    await page.locator('#bioGroupDialog').waitFor({state:'hidden'});
    await page.evaluate(() => {
        window.MathBankModal.open(document.getElementById('scene'), {onEscape:() => {window.parentClosed = true;}});
        document.documentElement.classList.add('dark');
    });
    await page.setViewportSize({width:340,height:660});
    await first.click();
    await opened();
    const fits = () => viewer.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
        el.querySelector('.iv-stage').scrollHeight <= el.querySelector('.iv-stage').clientHeight);
    assert(await fits());
    await page.setViewportSize({width:660,height:340});
    await page.waitForFunction(() => document.querySelector('#lightboxImg').height < 300);
    assert(await fits());
    await page.emulateMedia({media:'print'});
    assert(await viewer.isHidden());
    await page.emulateMedia({media:'screen'});
    await page.keyboard.press('Escape');
    await closed();
    assert.equal(await page.evaluate(() => !!window.parentClosed),false);
    assert.equal(await page.evaluate(() => window.MathBankSafe.sanitizeRichHtml(
        '<img src="https://example.test/file.png"><img src="/static/uploads/file.svg">')), '');
    assert.deepEqual(errors,[]);
    console.log('Image viewer passed: detail, explanation, archive, paper stream, editor, layout, native and nested dialogs, popup, dark narrow view, print and image validation.');
}

(async () => {
    const browser = await chromium.launch({executablePath,headless:true});
    try {
        const context = await browser.newContext({viewport:{width:1366,height:768}, serviceWorkers:'block'});
        await context.route('**/*',isolate);
        await check(context);
    } finally {await browser.close();}
})().catch(err => {console.error(err); process.exitCode = 1;});
