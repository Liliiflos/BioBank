// Run with node scripts/verify_paper_choices.cjs. All storage and network access stays in memory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {rankCandidates,filterCandidates,candidateBatch} = require('../static/js/paper-choices.js');
const sources = require('../static/js/bio-sources.js');
const source = name => fs.readFileSync(require.resolve('../static/js/' + name + '.js'), 'utf8');

function checkRanking() {
    const entry = (id, primary, secondary = [], question_type = 'mtf') =>
        ({id, seq_num:id, primary, secondary, question_type, difficulty:'medium'});
    const current = entry(1, '1.1.1', ['2.1.1']);
    const items = [
        current, entry(2, '1.1.1', [], 'multi_choice'), entry(3, '1.1.1'), entry(4, '1.1.1'),
        entry(5, '1.1.2'), entry(6, '1.2.1'), entry(7, '10.1.1'), entry(8, '2.1.1'),
        entry(9, '3.1.1', ['1.1.1']), entry(10, '3.1.2', ['1.1.1', '2.1.1']),
        entry(11, '3.1.2', ['2.1.1'])
    ];
    const catalog = new Map(items.map(({primary}) => [primary, {section:primary.split('.').slice(0,2).join('.')}]));
    const result = rankCandidates(current, items, [current, items[2]], catalog);
    assert.deepEqual(result.map(m => m.q.id), [4,2,10,8,9,11,5,6,7]);
    assert.deepEqual(result.map(m => m.rank), [0,0,1,1,1,1,2,3,4]);
}

function checkBatches() {
    const all = Array.from({length:131}, (_,i)=>({
        q:{seq_num:i+1}, sameType:i%2===0, sameLevel:i%3===0, rank:i%5,
        text:i===130?'细胞':'遗传'
    }));
    const query = v => filterCandidates(all,v,4,false,false,()=>true);
    const full = query('');
    assert.equal(full.length,131);
    assert.equal(candidateBatch(full,0).length,60);
    assert.deepEqual([0,60,120,131].flatMap(n=>candidateBatch(full,n)), all);
    assert.deepEqual(query(' #131 '),[all[130]]);
    assert.deepEqual(query('细胞'),[all[130]]);
    assert.deepEqual(query('#132'),[]);
    assert.deepEqual(filterCandidates(all,'',0,true,true,q=>q.seq_num>100),[all[120]]);
}

async function checkCartAndEditor() {
    const modal = {dataset:{}}, title = {};
    const document = {
        body:{dataset:{workspace:'bank'}}, addEventListener(){}, querySelectorAll(){return [];},
        getElementById:id=>({editorSection:modal,editorTitle:title})[id] || null
    };
    const window = {document, addEventListener(){}, selectWorkspace:id=>document.body.dataset.workspace=id};
    let writes = 0, params, opened = false, closed = false, dirty = false, saved = true;
    const localStorage = {setItem(){writes++;},getItem(){},removeItem(){}};
    const items = Array.from({length:277}, (_,i)=>({id:277-i,score:i===1?0:1.5,question_type:'mtf'}));
    const fetch = async url => {
        params = new URL(url,'http://localhost/').searchParams;
        return {ok:true,json:async()=>({cart_limit:2000,items})};
    };
    const context = vm.createContext({
        window,document,BioPreferences:localStorage,fetch,URL,URLSearchParams,console,Intl,Map,Set,
        bindQuestionFilterPopover(){},updateQuestionSaveButtonState(){},async saveQuestion(){return saved;},
        isEditorModified(){return dirty;},checkAndSwitch:cb=>cb(),async selectQuestion({id}){return {id};},
        openQuestionEditorModal(){opened=true;},
        closeQuestionEditorModal(){closed=true;window.PaperChoices.returnAfterEdit(modal);}
    });
    vm.runInContext(source('paper'),context);
    vm.runInContext(source('paper-choices'),context);
    const store = window.PaperStore;
    const old = {id:5,score:10,image_layouts:{test:5}};
    const button = {disabled:false,setAttribute(){},removeAttribute(){}};
    const query = new URLSearchParams('page=8&page_size=15&sort=asc&search_rule=1&search_rule=2&bio_year_from=2022');
    const active = {include:['联赛题目','自主命题'], exclude:['学校 A', '其他+B']};
    sources.appendParams(query,active);
    store.cart.push(old);
    const add = ()=>window.addFilteredQuestionsToCart(button,query,277,()=>true);
    await Promise.all([add(),add()]);
    await add();
    assert.deepEqual(params.getAll('search_rule'),['1','2']);
    assert.deepEqual(params.getAll('bio_source'),active.include);
    assert.deepEqual(params.getAll('bio_exclude_source'),active.exclude);
    assert(!params.has('page') && !params.has('page_size'));
    assert.equal(params.get('bio_year_from'),'2022');
    assert.equal(params.get('sort'),'asc');
    assert.equal(writes,1);
    assert.equal(store.cart.length,277);
    assert.equal(store.cart[0],old);
    assert.equal(store.cart[2].score,0);
    assert.equal(store.cart[276].id,1);
    assert.equal(window.addQuestionsToCart([{id:278}],277),false);

    const grouped = id=>({id,question_type:'mtf',content:String(id),answer_markdown:'T',
        bio_group:{id:'A',source_paper_id:'2022',material:'A',position:id}});
    store.cart = [{id:2,score:1.5},old,{id:8,score:3}];
    store.questionsMap[2] = grouped(2);
    store.questionsMap[8] = {id:8,question_type:'mtf',content:'8'};
    assert.equal(window.replacePaperCartItem(5,grouped(2)),false);
    assert.equal(window.replacePaperCartItem(5,grouped(1)),true);
    assert.equal(store.cart[1].score,10);
    assert.equal(store.cart[1].image_layouts,undefined);
    assert.deepEqual(Array.from(store.cart,q=>q.id),[2,1,8]);
    assert.deepEqual(Array.from(window.paperItemsInPrintOrder(),q=>q.id),[1,2,8]);
    assert.equal(store.answerCache[1],'T');
    assert.equal(window.replacePaperCartItem(5,grouped(3)),false);

    window.ImageLayoutTools = {key:path=>path,split:s=>({matches:[...String(s).matchAll(/!\[.*?\]\(([^)]+)\)/g)]})};
    store.cart[1].image_layouts = {'keep.png':{width:0.5},'stale.png':{width:0.9}};
    window.syncEditedPaperQuestion({...grouped(1),content:'![](keep.png)',answer_markdown:'F'});
    assert.equal(store.cart[1].image_layouts['stale.png'],undefined);
    assert.equal(store.cart[1].image_layouts['keep.png'].width,0.5);
    assert.equal(store.answerCache[1],'F');
    window.selectWorkspace('paper');
    window.PaperChoices.edit(1);
    await new Promise(setImmediate);
    assert(opened);
    assert.equal(modal.dataset.fromPaper,'1');
    saved=false;
    await window.PaperChoices.saveEditor();
    assert(!closed);
    saved=true;
    dirty=true;
    await window.PaperChoices.saveEditor();
    assert(!closed);
    dirty=false;
    await window.PaperChoices.saveEditor();
    assert(closed && !modal.dataset.fromPaper);
    assert.equal(store.activeWorkspace,'paper');
}
function checkSourceFilters() {
    const active = sources.normalize({include:['联赛题目','自主命题','校内题', '校内题'],exclude:['自主命题', '例题']});
    assert.deepEqual(active.include,['联赛题目','校内题']);
    assert(sources.matches(active,'联赛题目'));
    assert(sources.matches(active,'校内题'));
    assert(!sources.matches(active,'自主命题'));
    assert(!sources.matches(active,'联赛'));
    assert(sources.matches(sources.normalize({exclude:['自主命题']}),'校内题'));
    const window = {BioSources:sources};
    const document = {addEventListener(){}};
    vm.runInNewContext(source('bio'),{window,document});
    const bio = window.BioBank;
    bio.clearFilters('bank',{bio_source:{value:active.include},bio_exclude_source:{value:active.exclude}});
    const params = new URLSearchParams('page=3&year_from=2020');
    bio.appendParams(params,'bank');
    assert.deepEqual(params.getAll('bio_source'),active.include);
    assert.deepEqual(params.getAll('bio_exclude_source'),active.exclude);
    assert.equal(bio.filterChips('bank').length,4);
    assert.equal(bio.filterChips('paper').length,0);
    bio.filterChips('bank',()=>{})[0].clear();
    bio.appendParams(params,'bank');
    assert.deepEqual(params.getAll('bio_source'),['校内题']);
    assert.deepEqual(params.getAll('bio_exclude_source'),active.exclude);
    bio.clearFilters('bank');
    bio.appendParams(params,'bank');
    assert.equal(params.toString(),'page=3&year_from=2020');
    assert(bio.matchesSource('bank','自主命题'));
}
checkSourceFilters();
checkRanking();
checkBatches();
checkCartAndEditor().then(()=>console.log('Paper choices and bulk basket passed.'));
