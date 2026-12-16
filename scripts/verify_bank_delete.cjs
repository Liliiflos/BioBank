// node scripts/verify_bank_delete.cjs — isolated DOM, network and basket.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = name => fs.readFileSync(require.resolve('../static/' + name), 'utf8');
const html = source('index.html');
const elements = {};
class Element {
    constructor() {
        this.children = [];
        this.classList = {toggle() {}};
    }
    append(...children) { this.children.push(...children); }
    prepend(child) { this.children.unshift(child); }
    replaceChildren() { this.children.length = 0; }
    set textContent(value) { this.children = [String(value)]; }
    get textContent() { return this.children.map(child => child.textContent ?? child).join(' '); }
    setAttribute(name, value) { this[name] = value; }
    querySelector(selector) { assert.equal(selector, '.bank-question-card-header'); return this; }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    toggle(value) { assert(!this.disabled); this.checked = value; return this.onchange(); }
    click() { assert(!this.disabled && !this.hidden); return this.onclick(); }
}
function el(id) {
    assert(html.includes('id="' + id + '"'), id);
    return elements[id] ??= new Element();
}
assert(html.includes('/static/js/bank-delete.js') && html.includes('/static/css/bank-delete.css'));
assert(source('js/bio.js').includes('window.BankDelete.archive('));
assert(source('js/editor.js').includes('window.BankDelete?.bindCard('));
assert(source('js/question-actions.js').includes('return window.BankDelete.single(id)'));

const document = {getElementById:el, createElement:() => new Element(), body:{dataset:{workspace:'bank'}}};
const calls = [], refresh = [], toasts = [];
const window = {
    EditorState:{questionId:4,seqNum:80},
    PaperStore:{cart:[{id:4},{id:7}],bankQuestions:[{id:4},{id:7}],questionsMap:{4:{},7:{}},
        answerCache:{4:'A',7:'B'},answerErrors:{4:'error'},expandedAnswerIds:new Set([4]),answerLoadingIds:new Set([4])},
    checkAndSwitch:callback => callback(),
    refreshRelatedDropdown:() => refresh.push('related'),
    refreshLibraryTransferViews:() => refresh.push('bank'),
    closeBankDetail(){},
    startNewQuestionWithoutPrompt() { this.EditorState.questionId = null; refresh.push('editor'); },
    BioAnalysis:{refreshUsage:() => refresh.push('usage'),compareOriginals:ids => refresh.push([...ids])},
    BioBank:{loadPapers:() => refresh.push('originals')},
    showToast:message => toasts.push(message)
};
const deferred = () => {
    let resolve;
    const promise = new Promise(r => resolve = r);
    return {promise, resolve};
};
const settle = () => new Promise(resolve => setImmediate(resolve));
let archiveIds = [7], failNext = false, waitFor, token = 0, override;
const stored = [
    {id:'archive-1', title:'<2026>', year:2026, question_count:2},
    {id:'archive-2', title:'2025', year:2025, question_count:0},
    {id:'archive-3', title:'2024', year:2024, question_count:1},
];
async function fetch(url, options) {
    const body = options.body && JSON.parse(options.body);
    calls.push({url, body});
    const archives = body?.paper_ids?.map(id => stored.find(p => p.id === id)).map(p => ({...p,count:p.question_count}));
    const ids = override || body?.ids || (body?.paper_id ? archiveIds :
        archives?.flatMap(p => Array(p.count).fill(0)).map((_,i) => i+30) || [1,2,3,4]);
    override = null;
    const record = !body ? {ids} : {
        status:'success', ids, count:ids.length, token:'check' + ++token,
        delete_archive:body.delete_archive ?? false, archives, source_count:archives?.length ?? 1, affected_paper_count:1,
        affected_papers:[{title:'<卷名>',removed:1,remaining:5}], group_count:2, partial_group_count:1
    };
    if (waitFor) { const wait = waitFor; waitFor = null; await wait; }
    if (failNext) {
        failNext = false;
        return {ok:false, json:async()=>({detail:'核对已过期'})};
    }
    return {ok:true,json:async()=>record};
}
const context = vm.createContext({window,document,fetch,URLSearchParams,AbortController,
    paperQuestionCacheAccess:new Map([[4,true],[7,true]]),
    saveCartToStorage:() => refresh.push('basket'),
    refreshPaperCartAfterChange:() => refresh.push('cartView')});
const paper = source('js/paper.js');
vm.runInContext(paper.slice(paper.indexOf('window.removeDeletedPaperQuestions ='), paper.indexOf('window.removeFromCart =')), context);
vm.runInContext(source('js/bank-delete.js'), context);
const api = window.BankDelete;
function load(ids, extras) {
    const items = ids.map(id => ({id,seq_num:id * 20}));
    const params = new URLSearchParams('q=TEST&search_rule=A&search_rule=B&page_size=2&' + extras);
    api.loaded(params,items,4);
    return items.map(item => {
        const card = new Element();
        api.bindCard(card,item);
        return card.children[0].children[0];
    });
}

(async () => {
    const bar = el('bankSelectionBar'), count = el('bankSelectedCount');
    const all = el('bankSelectResults'), page = el('bankSelectPage');
    const cancel = el('bankDeleteCancel'), confirm = el('bankDeleteConfirm');
    const summary = el('bankDeleteSummary'), dialog = el('bankDeleteDialog');
    const [a] = load([1,2], 'page=1');
    assert(bar.hidden);
    a.toggle(true);
    assert(!bar.hidden && page.indeterminate);
    page.toggle(true);
    assert(page.checked && !page.indeterminate);
    const [b] = load([3,4], 'page=2&sort=desc');
    assert(!page.checked);
    b.toggle(true);
    assert.match(count.textContent,/已选 3 题/);
    page.toggle(false);
    assert.match(count.textContent,/已选 2 题/);
    await all.click();
    const params = new URL(calls.at(-1).url, 'http://localhost').searchParams;
    assert.deepEqual(params.getAll('search_rule'),['A','B']);
    assert.equal(params.get('for_delete'),'true');
    assert(!params.has('page') && !params.has('page_size'));
    assert(page.checked && all.hidden);
    b.toggle(false);
    el('bankDeleteSelected').click();
    await settle();
    assert.deepEqual(calls.at(-1).body,{ids:[1,2,4]});
    assert.match(summary.textContent,/<卷名>.*移除 1 题.*剩余 5 题/);
    assert.match(summary.textContent,/保留其余小题和共用材料/);
    assert.match(summary.textContent,/试题篮将同步移除 1 道题/);
    cancel.click();
    assert(!dialog.open && calls.every(call => !call.url.endsWith('/confirm')));
    el('bankClearSelected').click();
    assert(bar.hidden && !page.indeterminate);
    page.toggle(true);
    const stale = deferred();
    waitFor = stale.promise;
    const pending = all.click();
    api.suspend();
    const [c] = load([5,6],'page=1&difficulty=2');
    stale.resolve();
    await pending;
    assert(bar.hidden && !c.checked);
    api.tab('drafts');
    assert(el('bankPageSelection').hidden);
    api.tab('bank');
    load([3,4], 'page=2');
    api.detail(4);
    el('deleteQuestionFromPreviewBtn').click();
    await settle();
    assert.match(summary.textContent,/#80/);
    assert(el('bankDeleteArchiveOption').hidden);
    const first = token;
    failNext = true;
    await confirm.click();
    assert(dialog.open && confirm.disabled && !refresh.length);
    await el('bankDeleteRetry').click();
    assert(token > first);
    const fresh = token;
    const saving = deferred();
    waitFor = saving.promise;
    const saved = confirm.click();
    await confirm.onclick();
    dialog.oncancel({preventDefault(){}});
    assert(dialog.open && cancel.disabled);
    saving.resolve();
    await saved;
    assert.deepEqual(calls.at(-1).body,{ids:[4],token:'check' + fresh});
    assert.equal(calls.filter(call => call.url.endsWith('/confirm')).length,2);
    assert(!dialog.open);
    assert.deepEqual(refresh,['basket','cartView','editor','related','bank','usage']);
    assert.deepEqual(window.PaperStore.cart,[{id:7}]);
    assert.deepEqual(window.PaperStore.bankQuestions,[{id:7}]);
    assert.deepEqual(window.PaperStore.answerCache,{7:'B'});
    assert(!window.PaperStore.expandedAnswerIds.has(4) && !context.paperQuestionCacheAccess.has(4));
    api.detail(null);
    assert(el('deleteQuestionFromPreviewBtn').hidden);
    override = [1,2];
    api.single(1);
    await settle();
    assert(confirm.disabled);
    cancel.click();

    document.body.dataset.workspace = 'originals';
    const slowArchive = deferred();
    waitFor = slowArchive.promise;
    api.archive('paper-a','测试卷');
    const archive = el('bankDeleteArchive');
    assert(archive.checked && !el('bankDeleteArchiveOption').hidden && confirm.disabled);
    await archive.toggle(false);
    const checked = token;
    slowArchive.resolve();
    await settle();
    assert.match(summary.textContent,/保留 1 份原卷档案/);
    await confirm.click();
    assert.deepEqual(calls.at(-1).body,{paper_id:'paper-a',delete_archive:false,token:'check' + checked});
    assert.equal(refresh.at(-1),'originals');
    archiveIds = [];
    api.archive('paper-a','测试卷');
    await settle();
    assert.equal(confirm.textContent,'删除原卷档案');
    assert(el('bankDeleteArchiveOption').hidden);
    await confirm.click();
    assert.equal(calls.at(-1).body.delete_archive,true);
    assert.equal(refresh.filter(name => name === 'originals').length,2);
    const rows = (papers = stored, params = '') =>
        api.archiveRows(papers, new URLSearchParams(params), () => new Element()).map(row => row.children[0].children[0]);
    const select = el('archiveSelectAll'), del = el('archiveDeleteSelected');
    const analysis = el('archiveAnalyzeSelected'), status = el('archiveSelectedCount');
    const [one, two] = rows();
    assert(el('archiveSelectionBar').hidden && !select.checked);
    two.toggle(true);
    assert(select.indeterminate && analysis.disabled && !del.disabled);
    one.toggle(true);
    assert.match(status.textContent, /已选 2 份 · 在库 2 题/);
    analysis.click();
    assert.deepEqual(refresh.at(-1), ['archive-1']);
    api.suspendArchives();
    assert(select.disabled && del.disabled && analysis.disabled);
    assert(rows([...stored].reverse(),'sort=year_asc')[2].checked);
    rows([stored[0]], 'year=2026');
    assert(!select.checked && el('archiveSelectionBar').hidden);
    rows();
    select.toggle(true);
    assert.match(status.textContent, /已选 3 份 · 在库 3 题/);
    el('archiveClearSelected').click();
    assert(!select.checked && del.disabled);
    select.toggle(true);
    del.click();
    await settle();
    assert.deepEqual(calls.at(-1).body, {paper_ids:stored.map(p => p.id), delete_archive:true});
    assert.match(confirm.textContent, /删除 3 份档案及 3 题/);
    assert.match(summary.textContent, /<2026>.*2 题.*2025.*0 题/);
    await archive.toggle(false);
    assert.match(summary.textContent, /保留 3 份原卷档案/);
    cancel.click();
    assert(select.checked);
    override = [42];
    del.click();
    await settle();
    assert(confirm.disabled);
    await el('bankDeleteRetry').click();
    await confirm.click();
    assert.deepEqual(calls.at(-1).body, {paper_ids:stored.map(p => p.id), delete_archive:true,token:'check' + (token-1)});
    assert(el('archiveSelectionBar').hidden && !select.checked);
    rows([stored[1]],'year=2025');
    select.toggle(true);
    del.click();
    await settle();
    assert(el('bankDeleteArchiveOption').hidden && !confirm.disabled);
    await confirm.click();
    assert.deepEqual(calls.at(-1).body.paper_ids,['archive-2']);
    console.log('Bank deletion checks passed: exact selection, pagination, stale requests, preview, confirmation, basket and archives.');
})().catch(error => { console.error(error); process.exitCode = 1; });
