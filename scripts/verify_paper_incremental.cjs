'use strict';
// node scripts/verify_paper_incremental.cjs <isolated QA port>
// A populated question library is required. Block every write, including preferences.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');
for(const name of ['paper','editor']){
    const filename=path.resolve(__dirname,'..','static','js',name+'.js');
    new vm.Script(fs.readFileSync(filename,'utf8'),{filename});
}

async function verify(port){
    assert(Number.isInteger(port)&&port>=1024&&port<=65535&&port!==8126);
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{
        const page = await browser.newPage({viewport:{width:1540,height:920},reducedMotion:'reduce',serviceWorkers:'block'});
        const errors=[];
        page.on('pageerror', e=>errors.push(e.message));
        await page.route('**/*',route=>route.request().method()==='GET' ?
            route.continue() : route.fulfill({json:{status:'success'}}));
        await page.goto('http://127.0.0.1:'+port+'/');
        await page.click('#appNavPaper');
        await page.waitForSelector('#paperQuestionStream .paper-resource-card');
        await page.evaluate(()=>window.switchPaperStreamTab('all'));
        await page.waitForFunction(()=>document.querySelectorAll('#paperQuestionStream .paper-resource-card').length>=3 &&
            document.querySelector('#paperQuestionStream').getAttribute('aria-busy')==='false' &&
            !window.PaperStore.cartQuestionLoad.loading);
        const result=await page.evaluate(async()=>{
            const store=window.PaperStore;
            const stream=document.getElementById('paperQuestionStream');
            const cards=[...stream.querySelectorAll('.paper-resource-card')];
            const card=cards[2];
            const id=Number(card.dataset.paperQuestionId);
            const stem=card.querySelector('.question-full-render-box');
            const answer=card.querySelector('[role=region]');
            const toggle=card.querySelector('[aria-controls^="paper-q-answer-"]');
            if(!toggle.disabled&&toggle.getAttribute('aria-expanded')==='false'){
                await window.togglePaperQuestionAnswer(id);
            }
            const expanded=!answer.hidden;
            stream.scrollTop=320;
            const start=stream.scrollTop, times=[];
            const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            await frame();
            for(let i=0;i<10;i++){
                const button=card.querySelector('.paper-cart-action');
                const wasSelected=window.isInCart(id);
                const before=store.cart.length;
                button.focus({preventScroll:true});
                const t=performance.now();
                button.click();
                const elapsed=performance.now()-t;
                await frame();
                if(i>=2)times.push(elapsed);
                if(!stem.isConnected||!answer.isConnected||!cards.every(n=>n.isConnected))throw Error('Unchanged cards rebuilt');
                if((!answer.hidden)!==expanded)throw Error('Answer visibility changed');
                if(Math.abs(start-stream.scrollTop)>1)throw Error('Result list scrolled');
                if(document.activeElement!==card.querySelector('.paper-cart-action'))throw Error('Focus lost');
                if(card.dataset.inCart!==String(!wasSelected)||window.isInCart(id)===wasSelected)throw Error('Stale card state');
                const count=before+(wasSelected?-1:1);
                const displayed=Number(stream.querySelector('[data-selected-count]').textContent.replaceAll(',',''));
                if(store.cart.length!==count||displayed!==count||
                    Number(document.getElementById('a4PaperPreviewSheet').dataset.totalCount)!==count)throw Error('Stale totals');
                if(Boolean(card.querySelector('.paper-score-pill'))===wasSelected)throw Error('Stale scoring control');
            }
            const grids=[...document.querySelectorAll('#a4PaperPreviewSheet .choices-grid')];
            if(grids.some(grid=>grid.clientWidth&&![1,2,4].includes(Number(grid.dataset.choiceColumns))))throw Error('Unmeasured options');
            times.sort((a,b)=>a-b);
            const initial=store.cart.length;
            await window.switchPaperStreamTab('selected');
            if(initial){
                stream.querySelector('.paper-cart-action').click();
                await frame();
                if(store.cart.length!==initial-1 ||
                    stream.querySelectorAll('.paper-resource-card').length!==Math.min(15,initial-1))throw Error('Selected page did not update');
            }
            return {initial,expanded,choices:grids.length,medianMs:(times[3]+times[4])/2};
        });
        assert.deepEqual(errors,[]);
        console.log('Incremental cart, retained cards, focus, totals, selected list and choice columns passed.',result);
    }finally{await browser.close()}
}
if(process.argv[2]) verify(Number(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1});
