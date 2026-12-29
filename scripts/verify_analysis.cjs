// Exercise the browser-side views with a minimal in-memory DOM.
'use strict';
const fs = require('node:fs'), assert = require('node:assert/strict'), vm = require('node:vm');
const html = fs.readFileSync(require.resolve('../static/index.html'), 'utf8');
const nodes = {};
class Element {
    constructor(label='',value='') {
        this.children = []; this.dataset = {}; this.value = value; this.label=label;
        this.style = {setProperty(){}}; this.classList={add(){}, toggle(){}};
    }
    set textContent(value) {this.label=value; this.children=[];}
    get textContent() {return this.label + this.children.map(c => c.textContent).join(' ');}
    append(...items) {this.children.push(...items);}
    prepend(item) {this.children.unshift(item);}
    replaceChildren(...items) {this.children=items;}
    add(item) {this.append(item);}
    setAttribute(name,value) {this[name]=value;}
    getAttribute(name) {return this[name];}
    focus() {this.onfocus?.();}
    scrollIntoView() {}
    addEventListener(name,fn) {this['on'+name]=fn;}
    querySelectorAll() {return [];}
    showModal() {this.open=true;}
    remove() {}
}
function el(id) {
    assert(html.includes('id="'+id+'"'), id);
    return nodes[id] ??= new Element();
}
for (const [id,val] of Object.entries({anLevel:'1',anRole:'all',anSort:'amount',anMetric:'count'})) el(id).value=val;
for (const [id,key] of [['anGraphTabs','graph'],['anDimensions','by']]) {
    const controls = html.split('id="'+id+'"')[1].split('</div>')[0];
    for (const hit of controls.matchAll(new RegExp('data-'+key+'="(.*?)"','g'))) {
        const node = new Element();
        node.dataset[key]=hit[1];
        el(id).append(node);
    }
}
const document = {addEventListener(){},getElementById:el,createElement:()=>new Element(),createElementNS:()=>new Element(),body:new Element(),querySelectorAll:()=>[]};
const papers = [2025,2026].map(year=>({year,kind:'source',count:2,key:'source:'+year,title:String(year)}));
const q = {number:'1',id:1,visual:true,group:2,difficulty:'hard',score:2,question_type:'mtf',
    topics:[{id:'A.1.1',role:'primary'},{id:'B.1.1',role:'secondary'},{id:'A.1.2',role:'secondary'}]};
const other = {...q,number:'2',id:2,group:null,difficulty:'easy',score:1,visual:false,topics:[{id:'B.1.1',role:'primary'}]};
const responses = {
    'usage-counts':{counts:{}}, papers:{papers},
    taxonomy:{disciplines:['A','B'].map(id=>({id,title:id,sections:[{id:id+'.1',title:id+' section'}],
        topics:[{id:id+'.1.1',title:id+' 核心',section:id+'.1',aliases:[id+'别名']},{id:id+'.1.2',title:id+' 辅助',section:id+'.1'}]}))},
    coverage:{papers:{'source:2025':[q,other],'source:2026':[other,{...q,score:null}]}}
};
const fetch = async path => ({ok:true,json:async()=>path.startsWith('/api/paper/questions?')
    ? {data:[q,other].map(item=>({...item,content:'题干'+item.id,answer_markdown:'答案'}))}
    : responses[path.split('/').at(-1)]});
const window={Campus:{refresh:async()=>{}, paperCode:key=>key, analysisLinks(){}}};
window.BioSources = {normalize:require('../static/js/bio-sources.js').normalize};
vm.runInNewContext(fs.readFileSync(require.resolve('../static/js/bio.js'),'utf8'),{window,document,fetch});
window.renderQuestionPreviewContent=(box,text)=>{box.textContent=text};
window.PaperStore={cart:[]};
window.addQuestionsToCart=items=>{window.PaperStore.cart.push(...items);return true;};
vm.runInNewContext(fs.readFileSync(require.resolve('../static/js/analysis.js'),'utf8'),{window,document,fetch,Option:Element,console,AbortController,clearTimeout,setTimeout});
(async()=>{
    await window.BioAnalysis.show();
    assert.equal(el('anStatus').textContent,'');
    assert.match(el('anKpis').textContent,/4 \/ 4/);
    assert.match(el('anFocusGraph').textContent,/首末/);
    assert.equal(el('anRanking').children.length,2);
    el('anRanking').children[1].onclick();
    assert.equal(el('anFocusTitle').textContent,'A');
    const [firstPoint,nextPoint] = el('anFocusGraph').children[1].children[1].children[0].children;
    assert.equal(el('anFocusGraph').children[1].children[0].children.length,5);
    firstPoint.onkeydown({key:'ArrowRight',preventDefault(){}});
    assert.equal(nextPoint.tabIndex,0);
    assert.equal(firstPoint.tabIndex,-1);
    el('anFocusQuestions').onclick();
    assert.equal(el('anQSubject').value,'A');
    assert.equal(el('anQRole').value,'all');
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    el('anQClear').onclick();
    el('anStatsTab').onclick();
    el('anGraphTabs').children[1].onclick();
    assert.match(el('anFocusGraph').textContent,/困难.*100\.0%/);
    const [ring,keys] = el('anFocusGraph').children[0].children;
    const [heading,legend] = keys.children;
    assert.match(heading.textContent,/难度.*题数.*占比/);
    const arc = ring.children[0].children[0];
    arc.onpointerenter();
    assert.equal(ring.dataset.viz, '困难');
    assert.equal(legend.children[Number(arc.dataset.sector)].dataset.emphasis,'true');
    ring.onclick({target:arc});
    assert.match(document.body.children.at(-1)['aria-label'],/A · 困难/);
    arc.onpointerleave();
    assert.equal(ring.dataset.viz,'A');
    el('anGraphTabs').children[2].onclick();
    assert.match(el('anFocusGraph').textContent,/MTF/);
    for(const [i,label] of ['出现卷数','困难','MTF','图表题','跨学科题'].entries()){
        el('anDimensions').children[i].onclick();
        assert(el('anTable').textContent.includes(label),label);
    }
    el('anKpis').children[2].onclick();
    assert(document.body.children.at(-1).open);
    el('anDimensions').children[0].onclick();
    el('anMetric').value='score'; el('anMetric').onchange();
    assert.match(el('anTable').textContent,/待定分/);
    el('anGraphTabs').children[0].onclick();
    el('anQuestionsTab').onclick();
    assert.match(el('anQCount').textContent,/4 \/ 4 题.*去重后 2 题/);
    const select=(key,value)=>{el(key).value=value;el(key).onchange()};
    select('anQSubject','B');
    select('anQSection','B.1');
    select('anQTopic','B.1.1');
    select('anQRole','secondary');
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    assert.match(el('anQList').textContent,/题干1/);
    const badges = el('anQList').children[0].children[1].children.filter(n=>n.dataset.topicRole);
    assert.deepEqual(badges.map(n=>n.dataset.topicRole),['primary','secondary','secondary']);
    assert.deepEqual(badges.map(n=>n.textContent),['A 核心','B 核心','A 辅助']);
    assert.match(badges[0].getAttribute('aria-label'), /主考点/);
    assert.match(badges[1].title, /次考点.*匹配当前筛选/);
    assert.doesNotMatch(el('anQList').textContent,/题干2/);
    assert.equal(window.BioAnalysis.exportContext().tables[0].rows.length,3);
    el('anQAdd').onclick();
    assert.deepEqual(window.PaperStore.cart.map(q=>q.id),[1]);
    assert.equal(el('anQAdd').disabled,true);
    assert.equal(el('anQAdd').textContent,'已加入试题篮');
    select('anQRole','primary');
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    el('anQClear').onclick();
    select('anQTopic','A.1.1');
    select('anQTopic','A.1.2');
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    select('anQTopic','B.1.1');
    assert.match(el('anQCount').textContent,/4 \/ 4 题/);
    el('anQClear').onclick();
    await new Promise(resolve=>setImmediate(resolve));
    assert(el('anQList').children.length);
    el('anQSearch').value='a别名'; el('anQSearch').oninput();
    // A search in progress must not offer rows or actions for the last filter.
    assert.equal(el('anQList').children.length,0);
    assert(el('anQAdd').disabled && el('anExport').disabled && el('anQTopic').disabled);
    await new Promise(resolve=>setTimeout(resolve,190));
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    const previous=window.BioAnalysis.capture();
    el('anStatsTab').onclick();
    window.BioAnalysis.restore(previous);
    await window.BioAnalysis.show();
    assert.equal(el('anQSearch').value,'a别名');
    assert.match(el('anQCount').textContent,/2 \/ 4 题/);
    el('anQClear').onclick();
    el('anStatsTab').onclick();
    window.selectWorkspace=()=>{};
    window.BioAnalysis.openPaper('source:2025');
    await window.BioAnalysis.show();
    el('anQuestionsTab').onclick();
    select('anQTopic','A.1.1');
    assert.match(el('anQCount').textContent,/1 \/ 2 题/);
    select('anQRole','secondary');
    assert.match(el('anQCount').textContent,/0 \/ 2 题/);
    assert(el('anExport').disabled);
    el('anStatsTab').onclick();
    assert(el('anGraphTabs').children[0].hidden);
    assert.match(el('anFocusGraph').textContent,/简单/);
    el('anKeyword').value='zz'; el('anKeyword').oninput();
    assert(el('anExport').disabled);
    console.log('Analysis charts, cross tabs, drill-down, deduplicated scope, missing scores and single-paper view passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
