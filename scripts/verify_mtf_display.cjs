// Run with node scripts/verify_mtf_display.cjs. Synthetic questions in an isolated Edge page.
'use strict';
const assert = require('node:assert/strict');
const {join} = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

async function verify() {
    const browser = await chromium.launch({headless:true, executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.setContent('<meta charset="utf-8"><textarea id="editAnswerMarkdown"></textarea>' +
            '<textarea id="editContent"></textarea><textarea id="editReview"></textarea>' +
            '<input id="editDifficulty"><input id="editSource"><select id="editQType">' +
            '<option value="mtf">MTF</option><option value="single_choice">单选</option></select>' +
            '<div id="answerPreview"></div><div id="paperAnalysisContent"></div><div id="archive"></div>' +
            '<div id="paperQuestionStream"><button id="paper-answer-toggle-1"><i></i><span></span></button>' +
            '<div id="paper-q-answer-1"><div id="paper-q-answer-content-1"></div></div></div>');
        for (const path of ['lib/katex/katex.min.js','lib/katex/contrib/auto-render.min.js',
                'lib/dompurify/purify.min.js','js/api.js','js/editor.js','js/paper.js']) {
            await page.addScriptTag({path:join(__dirname,'..','static',path)});
        }
        const content = '按顺序判断\n\n**A．** 甲\n\n**B．** 乙\n\n**C．** 丙\n\n**D．** 丁';
        const answer = 'A T，B T，C F，D F\n\nA 项成立，C 项依据见第 8 题。';
        await page.evaluate(({content,answer})=>{
            setupRealtimePreviews();
            document.getElementById('editContent').value = content;
            document.getElementById('editAnswerMarkdown').value = answer;
            updateAnswerPreview();
            PaperStore.questionsMap[1] = {id:1,content,question_type:'mtf',answer_markdown:answer,question_references:[]};
            togglePaperQuestionAnswer(1);
        },{content,answer});
        for (const id of ['#answerPreview','#paperAnalysisContent','#paper-q-answer-content-1']) {
            assert.equal(await page.locator(id).textContent(), 'TTFFA 项成立，C 项依据见第 8 题。');
        }
        assert.equal(await page.inputValue('#editAnswerMarkdown'),answer);
        assert.equal(await page.evaluate(()=>PaperStore.answerCache[1]),answer);
        await page.selectOption('#editQType','single_choice');
        assert.match(await page.textContent('#answerPreview'),/^A T，B T，C F，D F/);
        const render = (text,stem='题干',ctx=null) => page.evaluate(({text,stem,ctx})=>{
            const box = document.getElementById('archive');
            renderQuestionPreviewContent(box,text,{answerQuestion:{question_type:'mtf',content:stem},referenceContext:ctx});
            return box.textContent;
        },{text,stem,ctx});
        assert.equal(await render('答案：**Ａ Ｔ，Ｂ Ｔ，Ｃ Ｆ，Ｄ Ｆ**。',content),'TTFF');
        assert.equal(await render('A T, B T, C F, D F, E F'), 'TTFFF');
        assert.equal(await render('A F，B T，C F，D F，E F，F T'), 'FTFFFT');
        assert.equal(await render('T / F'), 'TF');
        assert.equal(await render('TTFF',content),'TTFF');
        for (const raw of ['A T，B F','A T B T B F D F','A T，C F','A T，B F，C F，D T 见说明']) {
            assert.equal(await render(raw,content),raw);
        }
        const start = answer.indexOf('第 8 题');
        const ctx = {field:'answer_markdown',source:answer,references:[{field:'answer_markdown',text:'第 8 题',
            status:'resolved',start,end:start+5,seq_num:8,target_question_id:8}]};
        await render(answer,content,ctx);
        assert.equal(await page.textContent('#archive .mb-question-reference'), '题库 #8');
        assert.match(await page.textContent('#archive'),/^TTFF/);
        assert.deepEqual(errors,[]);
        console.log('MTF display: editor, paper, archive, references, source integrity and answer lengths passed.');
    } finally { await browser.close(); }
}

verify().catch(error=>{console.error(error); process.exitCode=1;});
