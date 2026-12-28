'use strict';
// Exercise the real selection controls in Edge. Every HTTP response is local.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=path.join(__dirname,'..','static');
const origin='http://roster.test';
const students=Array.from({length:90},(_,i)=>({
    id:'s'+i,name:'学员'+String(i).padStart(2,'0'),studentNo:'T'+(i+100),grade:'高28届',
    competitionClass:i%2?'甲班':'乙班',administrativeClass:'一班',isActive:i<69,gradeHistory:[],
    awards:[1,2].map(j=>({id:'a'+i+'_'+j,year:2026,name:'生物学竞赛 '+j,level:'一等奖'}))
}));
const exams=Array.from({length:36},(_,i)=>({id:'e'+i,name:'测验'+i,groups:[],grades:[],
    date:new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10),paperKey:'',paperType:'',totalScore:100,count:students.length}));
const scores=exams.flatMap((e,i)=>students.map((s,j)=>({examId:e.id,studentId:s.id,rawScore:50+(i+j)%51})));
const fixtures={
    '/api/roster/summary':{students,exams,scores},'/api/results':{exams,papers:[]},
    '/api/stats':{status:'success',total_count:0,visual_count:0,daily_adds:{}},
    '/api/config/metadata':{question_types:[],difficulties:[]},'/api/categories':[],
    '/api/bio/analysis/subjects':{counts:{}},'/api/bio/taxonomy':{disciplines:[]}
};
async function dispatch(route) {
    const u=new URL(route.request().url()),p=u.pathname;
    if(u.origin!==origin)return route.abort();
    if(p.startsWith('/api/'))return route.fulfill({json:fixtures[p]||{items:[],total:0,papers:[],questions:[]}});
    if(p==='/'||p.startsWith('/static/'))return route.fulfill({path:path.join(root,p==='/'?'index.html':p.slice(8))});
    return route.fulfill({status:404,body:''});
}
const rect=target=>target.evaluate(el=>{
    const table=el.closest('.rp-table,.iv-checks,.rp-exams');
    const section=el.closest('section[id$="WorkspaceSection"]');
    const r=el.getBoundingClientRect();
    return [Math.round(r.x), Math.round(r.y), table.scrollTop, table.scrollLeft, section.scrollTop];
});
async function center(target) {
    await target.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}));
}
async function toggle(target,keyboard=false){
    const before=await rect(target);
    const checked=await target.isChecked();
    const node=await target.elementHandle();
    if(keyboard)await target.press('Space');
    else await target.click();
    assert.equal(await target.isChecked(),!checked);
    assert.ok(await node.evaluate(el=>el.isConnected && document.activeElement===el),'checkbox was replaced or lost focus');
    assert.deepEqual(await rect(target),before,'selection moved the active row or a scroll container');
    await node.dispose();
}
async function test(browser,width){
    const page=await browser.newPage({viewport:{width,height:844},reducedMotion:'reduce'});
    const errors=[];
    const pick=page.locator('#rosterView .rp-contents tbody [data-check]');
    const all=page.locator('#rosterView [data-check-all]');
    const awards=page.locator('#rosterView tbody [data-awards]');
    const action=key=>page.locator('#rosterView [data-r="'+key+'"]');
    const count=()=>page.evaluate(()=>Roster.capture().checked.length);
    const awardCount=()=>page.evaluate(()=>Roster.capture().awards.length);
    page.setDefaultTimeout(6000);
    page.on('pageerror',err=>errors.push(err.message));
    await page.route('**/*',dispatch);
    await page.goto(origin);
    await page.evaluate(()=>window.selectWorkspace('roster','学生档案'));
    await pick.first().waitFor();
    await page.waitForTimeout(280);
    const target=pick.nth(19);
    await center(target);
    assert.ok((await rect(target))[2]>300);
    await toggle(target);
    await toggle(target,true);
    await toggle(target);
    await toggle(pick.nth(20));
    assert.equal(await count(),2);
    assert.ok(await all.evaluate(el=>el.indeterminate));
    await toggle(all);
    assert.equal(await count(),90);
    await toggle(all);
    assert.equal(await count(),0);
    await toggle(target);
    await page.click('[data-r=page][data-id="1"]');
    assert.equal(await count(),1);
    assert.equal(await page.locator('[data-check]:checked').count(),0);
    await center(target);
    await toggle(target);
    await toggle(pick.nth(20));
    const saved=await page.evaluate(()=>Roster.capture());
    const before=await rect(target);
    const ids=await page.evaluate(()=>Roster.exportContext('selected',true).studentIds);
    assert.equal(ids.length,3);
    assert.equal(saved.controls.page,1);
    await action('compare-picked').click();
    await action('compare-clear').waitFor();
    assert.deepEqual(await page.evaluate(()=>Roster.exportContext('current',true).studentIds),ids);
    await page.evaluate(()=>Campus.back());
    await pick.first().waitFor();
    await page.waitForTimeout(300);
    const restored=await page.evaluate(()=>Roster.capture());
    assert.deepEqual(restored.checked,saved.checked);
    assert.equal(restored.controls.page,saved.controls.page);
    assert.deepEqual(restored.scroll,saved.scroll);
    const after=await rect(target);
    assert.deepEqual(after.slice(2,4),before.slice(2,4));
    if(width>1000)assert.deepEqual(after,before);
    await action('clear').click();
    assert.equal(await count(),0);
    assert.equal((await rect(target))[2],before[2]);
    await page.selectOption('#rosterView [data-filter=status]','active');
    await toggle(all);
    assert.equal(await count(),69);
    await page.fill('#rosterView [data-search]','学员05');
    assert.equal(await count(),0);
    assert.equal(await pick.count(),1);
    await action('reset').click();
    await page.click('[data-r=tab][data-id=awards]');
    const one=awards.nth(19);
    await center(one);
    await toggle(one);
    await toggle(awards.nth(20));
    assert.equal(await awardCount(),2);
    const every=page.locator('#rosterView thead [data-awards]');
    await toggle(every);
    assert.equal(await awardCount(),180);
    await toggle(every);
    await toggle(one);
    await page.click('[data-r=award-mode][data-id=people]');
    assert.equal(await page.locator('#rosterView tbody [data-awards]:indeterminate').count(),1);
    await center(one);
    await toggle(one);
    assert.equal(await awardCount(),3);
    await action('clear-awards').click();
    assert.equal(await awardCount(),0);
    assert.equal(await page.locator('#rosterView .rp-selected').count(),0);
    await page.click('[data-r=tab][data-id=growth]');
    await action('exams').click();
    const exam=page.locator('dialog .rp-exams input').nth(22);
    await center(exam);
    await toggle(exam);
    assert.equal(await page.locator('dialog .rp-exams :checked').count(),35);
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.selectWorkspace('insights','学情分析'));
    await page.click('[data-iv=pick]');
    const student=page.locator('[data-list=students] input').nth(50);
    await center(student);
    await toggle(student);
    await toggle(student,true);
    const examPick=page.locator('[data-list=exams] input').nth(17);
    await center(examPick);
    await toggle(examPick);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(width+'px: roster, batch selection, compare and back, filters, awards, exam picker and insights passed');
}
(async()=>{
    const browser=await chromium.launch({headless:true,executablePath:process.env.EDGE_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
    try { for(const width of [1390,390])await test(browser,width); }
    finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
