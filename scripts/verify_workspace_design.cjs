'use strict';
// Run with a populated QA library. Verifies the visible surfaces, not only the style sheet.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = path.resolve(__dirname,'..');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
const html = read('static/index.html');
const names = Array.from(html.slice(html.indexOf('id="appNavigation"'),html.indexOf('id="appContentShell"')).matchAll(/data-app-nav-target="([a-z]+)"/g), m=>m[1]);
assert.equal(names.indexOf('export'),names.indexOf('import')+1);
assert(html.includes('题目管理') && html.includes('试卷管理'));
assert(!/题库管理|原卷库|新增绘图|规范分式|studio-cart|ex-header/.test(html));
const mark=read('static/favicon.svg').match(/ d="([^"]+)"/)[1];
assert(html.includes(mark));
const ico=fs.readFileSync(path.join(root,'static/favicon.ico'));
assert.equal(ico.readUInt16LE(4),7);
assert.deepEqual(Array.from({length:7},(_,i)=>ico[6+16*i]||256),[16,24,32,48,64,128,256]);
const surfaces={
    dashboard:'.home-shell',bank:'.bank-controls',originals:'.bio-workspace-content',
    analysis:'.analysis-shell',paper:'.paper-studio-frame',records:'.records-workspace-shell',
    results:'#resultsView',insights:'#insightsView',roster:'.rp-wrap',import:'.md-import-layout',
    export:'#exportView',stats:'.workspace-context-heading',settings:'#dataLocationView'
};
assert.deepEqual(names,Object.keys(surfaces));
console.log('Navigation, names, vector mark and 7 Windows icon sizes passed.');
async function test(port){
    assert(Number.isInteger(port)&&port>=1024&&port<=65535&&port!==8126);
    const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try{
        const p=await browser.newPage({reducedMotion:'reduce'});
        p.setDefaultTimeout(14000);
        const errors=[];
        p.on('pageerror',e=>errors.push(e.message));
        await p.goto('http://127.0.0.1:'+port+'/');
        await p.waitForSelector('#homeSubjects button');
        await p.evaluate(()=>document.fonts.ready);
        assert.equal(await p.evaluate(()=>!!window.BioMotion),true);
        await p.setViewportSize({width:1440,height:900});
        await p.click('[data-metric=ratio]');
        assert.equal(await p.locator('[data-md-ink]').count(),0);
        await p.emulateMedia({reducedMotion:'no-preference'});
        await p.evaluate(()=>{
            window.startedMotion = new Set();
            document.addEventListener('animationstart',e=>window.startedMotion.add(e.animationName),true);
        });
        await p.click('[data-metric=count]');
        await p.waitForFunction(()=>startedMotion.has('bb-ink') && startedMotion.has('bb-bar'));
        await p.keyboard.press('Control+k');
        await p.waitForSelector('#mdSearch[open]');
        await p.waitForFunction(()=>startedMotion.has('bb-dialog'));
        await p.keyboard.press('Escape');
        await p.waitForSelector('#mdSearch[open]',{state:'detached'});
        await p.evaluate(()=>{
            // Simulate a slow response followed by two fast page switches.
            window.BioMotion.navigate('dashboard',new Promise(resolve=>{window.finishSlow=resolve}));
        });
        await p.waitForSelector('#mdLoadProgress:visible');
        await p.click('#appNavOriginals');
        await p.waitForSelector('#bioPaperDetail .md-topic');
        await p.evaluate(()=>window.finishSlow());
        await p.waitForSelector('#mdLoadProgress',{state:'hidden'});
        await p.waitForTimeout(400);
        assert.equal(await p.locator('[data-md-ink]').count(),0);
        const tags=await p.locator('#bioPaperDetail .md-topic').evaluateAll(nodes=>nodes.map(n=>
            [n.innerText,n.getAttribute('aria-label'),n.dataset.topicRole]));
        assert(tags.length&&tags.every(([text,label,role])=>text&&!/主考点|次考点/.test(text)&&label.includes(text)&&role));
        await p.emulateMedia({reducedMotion:'reduce'});
        console.log('Motion, reduced motion, search dismiss, pending state and topic labels passed.');
        const go=name=>p.evaluate(n=>document.querySelector('[data-app-nav-target="'+n+'"]').click(),name);
        for(const width of [2304,1024,390]){
            await p.setViewportSize({width,height:920});
            const inset=width<600?12:width<1200?16:24;
            for(const [name,css] of Object.entries(surfaces)){
                await go(name);
                const surface=p.locator('#'+name+'WorkspaceSection '+css).first();
                await surface.waitFor();
                await p.waitForTimeout(170);
                const actual=await surface.evaluate(el=>{
                    const bounds=el.closest('[id$=WorkspaceSection]');
                    const box=el.getBoundingClientRect(),style=getComputedStyle(el);
                    const left=box.left-bounds.getBoundingClientRect().left;
                    return [left+parseFloat(style.paddingLeft),bounds.clientWidth-left-box.width+parseFloat(style.paddingRight)].map(Math.round);
                });
                assert(actual.every(x=>Math.abs(x-inset)<=1),name+' '+width+' '+actual);
            }
            console.log(width+'px, 13 content widths, '+inset+'px gutters');
        }
        await p.setViewportSize({width:1600,height:960});
        for(const [name,tab,selector,count] of [['originals','','#phScope',1],['paper','','#paperQuestionStreamTop .md-segments',1],
            ['roster','growth','.rp-views .rp-switch',2],['roster','compare','.rp-views .rp-switch',3]]){
            await go(name);
            if(tab)await p.click('[data-r=tab][data-id='+tab+']');
            await p.waitForSelector(selector+' [aria-pressed=true]');
            const ratios=await p.evaluate(async selector=>{
                function luminance(css){
                    const n=css.match(/[\d.]+/g).map(Number);
                    if(n.length!==3)throw Error('Expected opaque sRGB, got '+css);
                    return .05+n.map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
                        .reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
                }
                const ratio=(a,b)=>Math.max(luminance(a)/luminance(b),luminance(b)/luminance(a));
                const tests=[];
                for(const dark of [true,false]){
                    if(document.documentElement.classList.contains('dark')!==dark)toggleDarkMode();
                    for(const theme of ['ocean','violet','crimson','amber','obsidian','emerald']){
                        changeTheme(theme,false);
                        await new Promise(requestAnimationFrame);
                        for(const row of document.querySelectorAll(selector)){
                            const on=getComputedStyle(row.querySelector('[aria-pressed=true]'));
                            const off=getComputedStyle(row.querySelector('[aria-pressed=false]'));
                            tests.push([ratio(on.color,on.backgroundColor),ratio(off.color,off.backgroundColor),
                                ratio(on.backgroundColor,off.backgroundColor)]);
                        }
                    }
                }
                return tests;
            },selector);
            assert.equal(ratios.length,count*12);
            const min=ratios.reduce((a,b)=>a.map((v,i)=>Math.min(v,b[i])));
            assert(min[0]>=4.5 && min[1]>=4.5 && min[2]>=3, tab+' '+min);
            console.log(tab||name,ratios.length+' contrast checks, minima '+min.map(x=>x.toFixed(2)));
        }
        if(process.argv.includes('--figures')){
            // Use a populated, illustrated paper. This check leaves image settings unchanged.
            await go('paper');
            const trigger=p.locator('#a4PaperPreviewSheet .paper-figure-trigger').first();
            await trigger.waitFor();
            const menu=p.locator('#figureAlignPopoverMenu');
            await trigger.focus();
            await p.keyboard.press('Enter');
            await menu.waitFor();
            assert.equal(await menu.locator('[aria-pressed=true]').count(),2);
            const contrasts=await p.evaluate(async()=>{
                const values=[];
                const lightness=css=>{
                    const rgb=css.match(/[0-9.]+/g).map(Number);
                    if(rgb.length!==3)throw Error('Expected opaque color, got '+css);
                    return .05+rgb.map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4)
                        .reduce((s,x,i)=>s+x*[.2126,.7152,.0722][i],0);
                };
                for(const dark of [true,false]){
                    if(document.documentElement.classList.contains('dark')!==dark)toggleDarkMode();
                    for(const theme of ['ocean','violet','crimson','amber','obsidian','emerald']){
                        changeTheme(theme,false);
                        await new Promise(requestAnimationFrame);
                        const parent=document.querySelector('#figureAlignPopoverMenu');
                        for(const button of [document.querySelector('#a4PaperPreviewSheet .paper-figure-trigger'),...parent.querySelectorAll('button')]){
                            const style=getComputedStyle(button);
                            const bg=style.backgroundColor==='rgba(0, 0, 0, 0)'?getComputedStyle(parent).backgroundColor:style.backgroundColor;
                            const r=lightness(style.color)/lightness(bg);
                            values.push(Math.max(r,1/r));
                        }
                    }
                }
                return values;
            });
            assert.equal(contrasts.length,120);
            assert(Math.min(...contrasts)>=4.5);
            await p.setViewportSize({width:340,height:320});
            await p.waitForTimeout(160);
            const r=await menu.boundingBox();
            assert(r.x>=0&&r.y>=0&&r.x+r.width<=340&&r.y+r.height<=320);
            await p.keyboard.press('Escape');
            await menu.waitFor({state:'detached'});
            await p.setViewportSize({width:1600,height:960});
            await trigger.click();
            await menu.waitFor();
            await p.mouse.click(3,3);
            await menu.waitFor({state:'detached'});
            console.log('Figure controls, keyboard, resize and dismissal, minimum contrast',Math.min(...contrasts).toFixed(2));
        }
        assert.deepEqual(errors,[]);
    }finally{await browser.close()}
}
if(process.argv[2])test(Number(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1});
