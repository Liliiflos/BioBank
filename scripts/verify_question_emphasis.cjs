// Run with node scripts/verify_question_emphasis.cjs. Local files and synthetic questions only.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const root = join(__dirname, '..', 'static');
const styles = readFileSync(join(root, 'index.html'), 'utf8')
    .match(/<link rel="stylesheet" href="[^"]+">/g).join('\n');
const fixture = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' + styles +
    '</head><body><div id="contentPreview" class="preview-box"></div><div id="paperCanvasSection"></div></body></html>';

async function verify() {
    const browser = await chromium.launch({headless:true, executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        const page = await browser.newPage();
        await page.route('**/*', route => {
            const {pathname} = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({body:fixture,contentType:'text/html'});
            if (pathname === '/static/uploads/test.png') return route.fulfill({
                contentType:'image/png',
                body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
            });
            if (pathname.startsWith('/static/')) return route.fulfill({path:join(root,pathname.slice(8))});
            return route.abort();
        });
        await page.goto('http://127.0.0.1:9991/');
        for (const path of ['lib/katex/katex.min.js','lib/katex/contrib/auto-render.min.js',
            'lib/dompurify/purify.min.js','js/api.js','js/editor.js','js/paper-figures.js','js/paper.js','js/paper-choices.js']) {
            await page.addScriptTag({url:'/static/'+path});
        }
        const preview = page.locator('#contentPreview');
        const render = text => preview.evaluate((box, text) => {
            renderQuestionPreviewContent(box, text, {includeImages:true});
        }, text);
        const content = '学名示例\n\n**A．** 灰狼*Canis lupus*和家犬*Canis lupus familiaris*。\n\n' +
            '**B．** *Rosa chinensis* Jacq.\n\n**C．** *E. coli*\n\n**D．** *Hox*基因';
        await render(content);
        assert.deepEqual(await preview.locator('.bio-option-letter').allTextContents(), ['A．','B．','C．','D．']);
        await page.evaluate(content => {
            window.PrintProof = {editing:true, detach(){}, mount(){}, toolbar(){return ''}, measuredWidth(){}};
            window.BioPreferences = {getItem(){}, setItem(){}};
            PaperStore.cart = [{id:1,score:2}];
            PaperStore.questionsMap = {1:{id:1,question_type:'mtf',content}};
            renderPaperCanvas();
        },content);
        for (const box of [preview,page.locator('.paper-q-item').first()]) {
            assert.deepEqual(await box.locator('em').allTextContents(),
                ['Canis lupus','Canis lupus familiaris','Rosa chinensis','E. coli','Hox']);
            assert.equal(await box.locator('em').first().evaluate(el => getComputedStyle(el).fontStyle), 'italic');
            assert.doesNotMatch(await box.textContent(), /\*/);
        }
        const spacing = box => box.locator('em').evaluateAll(nodes => nodes.map(el => {
            const style = getComputedStyle(el);
            return [parseFloat(style.marginInlineStart) > 0,parseFloat(style.marginInlineEnd) > 0];
        }));
        assert.deepEqual(await spacing(preview), [[true,true],[true,false],[false,false],[false,false],[false,true]]);
        assert.deepEqual(await spacing(page.locator('.paper-q-item').first()), Array(5).fill([false,false]));
        await render('**解析** 见表\n\n|名称|基因|\n|---|---|\n|*Rosa chinensis*|ATG***A***AA|');
        assert.equal(await preview.locator('table td strong em').textContent(), 'A');
        assert.equal(await preview.locator('table td em').first().textContent(), 'Rosa chinensis');
        assert.equal(await preview.locator('strong').first().textContent(), '解析');
        await render('A*B、*Canis lupus*和*Rosa chinensis*，***G***TGAAA');
        assert.equal(await preview.textContent(), 'A*B、Canis lupus和Rosa chinensis，GTGAAA');
        assert.deepEqual(await preview.locator('em').allTextContents(), ['Canis lupus','Rosa chinensis','G']);
        await render('2*3*4、a*b*c、AB*CD、0.5*、* P < 0.05、\\*literal\\*。\n' +
            '*换行\n保留* 和 *孤立。$a*b*c$、`*code*`、<code>**raw**</code>、![*图*](/static/uploads/test.png)');
        assert.equal(await preview.locator('em, strong').count(), 0);
        assert.match(await preview.textContent(), /2\*3\*4、a\*b\*c、AB\*CD、0\.5\*、.*\*literal\*/);
        assert.equal(await preview.locator('.katex annotation').last().textContent(), 'a*b*c');
        assert.deepEqual(await preview.locator('code').allTextContents(), ['`*code*`','**raw**']);
        const illustration = preview.locator('img');
        await illustration.evaluate(img => img.decode());
        assert.equal(await illustration.getAttribute('alt'), '*图*');
        console.log('OK: MTF options, paper layout, answers, tables and protected text');
    } finally { await browser.close(); }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
