// Run with node scripts/verify_math_fonts.cjs. All requests use local fixtures.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const root = join(__dirname, '..', 'static');
const styles = readFileSync(join(root, 'index.html'), 'utf8')
    .match(/<link rel="stylesheet" href="[^"]+">/g).join('\n');
const fixture = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' + styles +
    '</head><body><div id="paperQuestionStream"><div class="card-formula-render"></div></div>' +
    '<div id="contentPreview"></div><div id="paperContent"></div><div id="paperCanvasSection"></div></body></html>';
const source = '24℃ 和 CO₂、H⁺，$\\mathrm{Ca}^{2+}$、$\\mathrm{H}_2\\mathrm{O}$，' +
    '$1.5\\times10^{-6}$，$\\alpha=0.05$，$\\sqrt{x^2+y^2}$，$\\left(\\dfrac{1}{x+1}\\right)$。';

async function verify() {
    const browser = await chromium.launch({headless:true, executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        const page = await browser.newPage({viewport:{width:1150, height:900}});
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('DOM.enable');
        await cdp.send('CSS.enable');
        await page.route('**/*', route => {
            const {pathname} = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({body:fixture,contentType:'text/html'});
            if (pathname.startsWith('/static/')) return route.fulfill({path:join(root,pathname.slice(8))});
            return route.abort();
        });
        await page.goto('http://127.0.0.1:9991/');
        for (const path of ['lib/katex/katex.min.js','lib/katex/contrib/auto-render.min.js',
            'lib/marked/marked.min.js','lib/dompurify/purify.min.js','js/api.js','js/editor.js',
            'js/paper-figures.js','js/paper.js','js/paper-choices.js']) await page.addScriptTag({url:'/static/'+path});
        await page.evaluate(content => {
            window.PrintProof = {editing:true, detach(){}, mount(){}, toolbar(){return ''}, measuredWidth(){}};
            window.BioPreferences = {getItem(){}, setItem(){}};
            PaperStore.cart = [{id:1,score:5}];
            PaperStore.questionsMap = {1:{id:1,question_type:'single_choice',content}};
            for (const selector of ['.card-formula-render','#contentPreview','#paperContent']) {
                renderQuestionPreviewContent(document.querySelector(selector),content);
            }
        },source);
        const noto = 'Noto Sans Math', cambria = 'Cambria Math';
        for (const chosen of [null, noto, cambria]) {
            await page.evaluate(async font => {
                if (font) PaperStore.meta.layout.math_font = font;
                renderPaperCanvas();
                document.body.offsetWidth;
                await document.fonts.ready;
            },chosen);
            assert.equal(await page.locator('.katex-error').count(),0);
            const {root:doc} = await cdp.send('DOM.getDocument');
            for (const area of ['.card-formula-render','#contentPreview','#paperContent','.paper-q-item']) {
                const expected = area === '.paper-q-item' ? chosen || cambria : noto;
                const sample = await page.locator(area).first().evaluate(box => {
                    const nodes = [...box.querySelectorAll('.katex-html span')].filter(el => !el.childElementCount);
                    const text = ['∘','C','Ca','2','+','H','2','×','−','6','α','=','x','(',')'];
                    let start = 0;
                    const positions = text.map((symbol,index) => {
                        const offset = nodes.findIndex((el,i) => i >= start && el.textContent === symbol);
                        if (offset < 0) throw Error('Expected visible glyph ' + symbol);
                        const el = nodes[offset], rect = el.getBoundingClientRect();
                        el.dataset.glyph = index;
                        start = offset + 1;
                        return rect.top + rect.height / 2;
                    });
                    return {positions,source:box.textContent,radical:!!box.querySelector('.sqrt svg'),
                        formulaSize:getComputedStyle(box.querySelector('.katex')).fontSize,baseSize:getComputedStyle(box).fontSize};
                });
                assert.ok(sample.source.includes('CO₂、H⁺') && sample.radical);
                assert.equal(sample.formulaSize,sample.baseSize);
                const [degree,c,ca,sup,charge,h,sub] = sample.positions;
                assert.ok(degree < c && sup < ca && charge < ca && sub > h, area);
                // CDP reports the font used to draw each glyph, including system fallbacks.
                for (let i = 0; i < sample.positions.length; ++i) {
                    const selector = area + ' [data-glyph="' + i + '"]';
                    const {nodeId} = await cdp.send('DOM.querySelector',{nodeId:doc.nodeId,selector});
                    const {fonts} = await cdp.send('CSS.getPlatformFontsForNode',{nodeId});
                    assert.equal(fonts.length,1,selector);
                    if (i >= sample.positions.length - 2) assert.match(fonts[0].familyName,/^KaTeX_Size/);
                    else assert.equal(fonts[0].familyName,expected,selector);
                }
            }
            console.log('Bank and left list:',noto,'| Paper:',chosen || 'default Cambria Math');
        }
    } finally { await browser.close(); }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
