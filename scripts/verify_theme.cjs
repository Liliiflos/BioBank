// Test every color offered by the theme picker against the dark study surface.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const asset = path => readFileSync(join(__dirname, '..', 'static', path), 'utf8');
const themes = [...asset('index.html').matchAll(/onclick="selectTheme\('([\w-]+)'\)"/g)].map(m => m[1]).filter(t => t !== 'custom');
const css = asset('css/app.css');
const studio = asset('css/studio.css');
const dark = studio.match(/:root\.dark\s*\{([^}]+)\}/)[1];
const panel = dark.match(/--study-panel:\s*#([a-f0-9]{6})/i)[1].match(/../g).map(v => parseInt(v,16));
const fraction = Number(dark.match(/--study-mark\)\s*([\d.]+)%/)[1])/100;

function luminance(rgb) {
    const channels = rgb.map(c => c / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function contrast(a,b) {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x,y) + .05) / (Math.min(x,y) + .05);
}

assert.ok(themes.length >= 6);
for (const [,body] of (css + studio).matchAll(/(?:^|\n)(?::root)?\.dark\s*\{([^}]+)\}/g)) {
    assert.doesNotMatch(body, /--brand-(?:200|500|600|700)-rgb\s*:/);
}
const fills = new Set(), marks = new Set();
for (const theme of themes) {
    const rule = css.split(':root.dark.theme-' + theme + ' {')[1]?.split('}')[0];
    assert.ok(rule, theme);
    const colors = Object.fromEntries([...rule.matchAll(/--brand-(\d+)-rgb:\s*([\d, ]+);/g)]
        .map(m => [m[1],m[2].split(',').map(Number)]));
    const mark = colors[500], white = [255,255,255];
    const gentle = panel.map((v,i) => v * (1 - fraction) + mark[i] * fraction);
    const fillRatio = Math.min(contrast(colors[600], white), contrast(colors[700], white));
    const labelRatio = contrast(colors[200], gentle);
    assert.ok(fillRatio >= 4.5 && labelRatio >= 4.5 && contrast(mark, panel) >= 3, theme);
    fills.add(String(colors[600]));
    marks.add(String(mark));
    console.log(theme, 'button', fillRatio.toFixed(2), 'selected text', labelRatio.toFixed(2));
}
assert.equal(fills.size, themes.length);
assert.equal(marks.size, themes.length);

// Optional integration checks use intercepted requests and generated scores only.
// node scripts/verify_theme.cjs --browser
async function checkBrowser() {
    const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
    const browser = await chromium.launch({headless:true, executablePath: process.env.EDGE_PATH ||
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try {
        const page = await browser.newPage({viewport:{width:1480,height:940}, reducedMotion:'reduce'});
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const students = ['甲','乙','丙'].map((name,i)=>({name,id:'s'+i,competitionClass:'竞赛班',currentGrade:'2027',grade:'2027',awards:[],gradeHistory:[]}));
        const exams = [1,2,3].map(i=>({id:'e'+i,date:'2026-12-0'+i,name:'模拟测验 '+i,count:3,totalScore:100}));
        const scores = exams.flatMap((e,i)=>students.map((s,j)=>({examId:e.id,studentId:s.id,rawScore:10+40*i+5*(1-j)})));
        const items = ['easy','medium','hard','expert'].map((difficulty,i)=>({id:i+1,number:i+1,difficulty,
            question_type:'single_choice',score:5,topics:[{id:'1.1.1',role:'primary'}]}));
        const date = new Date().toLocaleDateString('sv-SE');
        const mocks = {
            '/api/results':{exams,papers:[]},'/api/roster/summary':{students,exams,scores},
            '/api/results/exam/e1':{exam:{...exams[0],hasItems:true,mean:10},
                scores:scores.slice(0,3).map((s,i)=>({...s,name:students[i].name,marks:[]})),
                items:items.map((v,i)=>({...v,position:v.id,rate:[20,50,75,90][i]}))},
            '/api/config/metadata':{question_types:[],difficulties:[]},'/api/categories':[],
            '/api/stats':{status:'success',total_count:4,visual_count:1,daily_adds:{[date]:4}},
            '/api/bio/analysis/papers':{papers:[{key:'source:1',kind:'source',title:'生物学模拟卷',count:4}]},
            '/api/bio/analysis/subjects':{counts:{1:4}},'/api/bio/analysis/coverage':{papers:{'source:1':items}},
            '/api/bio/taxonomy':{disciplines:[{id:'1',title:'细胞生物学',sections:[],topics:[],scope:'内容',requirement:'理解'}]}
        };
        await page.route('**/*', route=>{
            const {pathname:p} = new URL(route.request().url());
            if(p.startsWith('/api/'))return route.fulfill({json:mocks[p]||{}});
            const file = p==='/'?'index.html':p.replace(/^\/static\//,'');
            return route.fulfill({path:join(__dirname,'..','static',file)});
        });
        await page.goto('http://biobank.test/');
        await page.waitForSelector('#campHeat td button');
        await page.waitForFunction(()=>document.querySelector('link[rel=icon]').href.startsWith('data:image/png'));
        const num = value => value.startsWith('#') ?
            (value.length===4?[...value.slice(1)].map(c=>c+c):value.slice(1).match(/../g)).map(x=>parseInt(x,16)) :
            value.match(/\d+/g).map(Number);
        for(const dark of [false,true]){
            const logos=new Set(), heatmaps=[new Set(),new Set(),new Set()],icons=new Set();
            for(const theme of themes){
                const colors=await page.evaluate(async ({theme,dark})=>{
                    if(dark!==document.documentElement.classList.contains('dark'))toggleDarkMode();
                    changeTheme(theme,false);
                    await new Promise(requestAnimationFrame);
                    const css=getComputedStyle(document.documentElement);
                    return {logo:getComputedStyle(document.querySelector('.app-nav-logo')).backgroundColor,
                        icon:document.querySelector('link[rel=icon]').href,
                        cells:Array.from(document.querySelectorAll('#campHeat td button'),b=>getComputedStyle(b.parentNode).backgroundColor),
                        heat:Array.from({length:41},(_,i)=>[css.getPropertyValue('--heat-'+i),css.getPropertyValue('--heat-ink-'+i)])};
                },{theme,dark});
                logos.add(colors.logo);
                icons.add(colors.icon);
                colors.cells.forEach((color,i)=>heatmaps[i].add(color));
                for(const [bg,ink] of colors.heat)assert.ok(contrast(num(bg),num(ink))>=4.5,theme+' '+bg+' '+ink);
            }
            for(const set of [logos,icons,...heatmaps])assert.equal(set.size,themes.length);
            console.log(dark?'dark':'light', 'logo, favicon, low/mid/high scores and 41 foreground contrasts OK');
        }
        const seeds=['#000000','#ffffff','#888888','#ffff00','#00ffff','#0000ff','#ff0000','#00ff00','#ff00ff','#ff6e0b','#325943','#efccbb'];
        let minimum=Infinity;
        for(const dark of [true,false]){
            for(const seed of seeds){
                const data=await page.evaluate(async ({seed,dark})=>{
                    if(document.documentElement.classList.contains('dark')!==dark)toggleDarkMode();
                    changeTheme(seed,false);
                    await new Promise(requestAnimationFrame);
                    const css=getComputedStyle(document.documentElement);
                    const role=k=>css.getPropertyValue('--md-sys-color-'+k).trim();
                    return {key:BioColor.current, pairs:[
                        ['primary','on-primary'],['primary-container','on-primary-container'],
                        ['secondary-container','on-secondary-container'],['surface-container-high','on-surface'],
                        ['surface-container','on-surface-variant'],['inverse-surface','inverse-on-surface']
                    ].map(pair=>pair.map(role)).concat(Array.from({length:41},
                        (_,i)=>[css.getPropertyValue('--heat-'+i),css.getPropertyValue('--heat-ink-'+i)]))};
                },{seed,dark});
                assert.equal(data.key,seed);
                for(const [bg,fg] of data.pairs){
                    const value=contrast(num(bg),num(fg));
                    assert(value>=4.5,[seed,dark,bg,fg,value].join(' '));
                    minimum=Math.min(minimum,value);
                }
            }
        }
        await page.click('#themeDropdownBtn');
        await page.click('#paletteCustom');
        await page.fill('#paletteHex','invalid');
        assert(await page.isDisabled('#paletteApply'));
        await page.fill('#paletteHex','AA1177');
        await page.waitForFunction(()=>BioColor.current==='#aa1177');
        await page.keyboard.press('Escape');
        assert.equal(await page.evaluate(()=>BioColor.current),seeds.at(-1));
        await page.click('#themeDropdownBtn');
        await page.click('#paletteCustom');
        await page.fill('#paletteHex','#204050');
        await page.click('#paletteApply');
        assert.equal(await page.evaluate(()=>BioPreferences.getItem('theme-color')),'#204050');
        await page.evaluate(()=>changeTheme('emerald',false));
        assert(await page.evaluate(()=>!BioColor.scheme && !document.documentElement.classList.contains('theme-custom')));
        console.log(seeds.length*2+' custom palettes, minimum contrast '+minimum.toFixed(2)+', invalid HEX, preview, cancel, apply and preset restoration passed');
        const tip = page.locator('#chartDetail');
        async function hover(selector, expected){
            const target = page.locator(selector).first();
            await target.scrollIntoViewIfNeeded();
            await page.evaluate(()=>new Promise(requestAnimationFrame));
            await target.hover();
            await tip.waitFor({state:'visible'});
            assert.match(await tip.innerText(), expected);
            assert.ok(await tip.evaluate(el=>{
                const r=el.getBoundingClientRect();
                return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
                    parseFloat(getComputedStyle(el.querySelector('b')).fontSize)>=17;
            }));
        }
        await hover('#campHeat td button',/得分率 10.0%/);
        await page.keyboard.press('Escape');
        await tip.waitFor({state:'hidden'});
        await page.click('#appNavInsights');
        await hover('.iv-matrix td [data-viz]',/T 值/);
        await page.click('[data-iv=tab][data-id=compare]');
        await hover('.iv-trend g[data-note^="全部学生"] circle', /平均 T 值/);
        await page.click('#appNavRoster');
        await page.click('[data-r=tab][data-id=growth]');
        await hover('.rp-tile', /得分率/);
        await page.evaluate(()=>Campus.results('e1'));
        await hover('#gbHistogram [data-bin="1"]', /2 人/);
        await hover('.gb-plot[data-chart="概率密度"]', /标准差/);
        await hover('.gb-plot [data-dot]', /分/);
        await page.click('.gb-tabs [data-val=items]');
        await hover('.gb-heat .heat-high',/得分率 90%/);
        await hover('#gbRows .gb-bar',/得分率 20%/);
        const swatches = await page.locator('.gb-heat button').evaluateAll(nodes=>nodes.map(b=>getComputedStyle(b).backgroundColor));
        assert.equal(new Set(swatches).size,4);
        await page.click('#appNavStats');
        await hover('#statsCalendarGrid [data-viz]',/录入 4 题/);
        await page.click('#appNavAnalysis');
        await page.selectOption('#anMetric','score');
        await hover('#anTable .an-bar',/20 分 · 100.0%/);
        await hover('#anTable .an-row-title',/细胞生物学/);
        await page.waitForTimeout(550);
        assert.equal(await page.locator('.global-tooltip.is-visible').count(),0);
        await page.locator('.an-ring').scrollIntoViewIfNeeded();
        const r=await page.locator('.an-ring').boundingBox();
        for(const [x,expected] of [[.8,'简单'],[.2,'极难']]){
            await page.mouse.move(r.x+r.width*x,r.y+r.height*.2);
            await page.waitForFunction(name=>document.querySelector('#chartDetail:not([hidden]) strong')?.textContent===name,expected);
        }
        await page.evaluate(items=>{
            const store=window.PaperStore;
            store.cart=items.map(q=>({id:q.id,score:q.score}));
            for(const q of items)store.questionsMap[q.id]={...q,content:'测试题目',difficulty_estimate:{level:q.difficulty}};
            renderPaperCanvas();
            document.getElementById('analysisWorkspaceSection').classList.add('hidden');
            document.getElementById('paperWorkspaceSection').classList.remove('hidden');
        },items);
        await hover('.paper-difficulty-meter .level-easy', /1 题 · 25.0%/);
        const segments=await page.locator('.paper-difficulty-meter [data-viz]').evaluateAll(nodes=>nodes.map(b=>getComputedStyle(b).backgroundColor));
        assert.equal(new Set(segments).size,4);
        await page.setViewportSize({width:375,height:620});
        await page.evaluate(()=>{
            const button=document.createElement('button');
            button.dataset.viz='细胞生物学'.repeat(18);
            button.dataset.stat='24 题';
            button.id='tipEdge';
            button.style.cssText='position:fixed;top:0;right:0;width:20px;height:20px;z-index:999';
            document.body.append(button);
        });
        await hover('#tipEdge', /24 题/);
        await page.mouse.wheel(0,90);
        await tip.waitFor({state:'hidden'});
        assert.deepEqual(errors,[]);
        console.log('Chart detail checks passed');
    }finally{await browser.close();}
}
if(process.argv.includes('--browser'))checkBrowser().catch(e=>{console.error(e);process.exitCode=1;});
