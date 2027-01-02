// Run with node scripts/verify_batch_import.cjs. No live bank or external packages required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = file => fs.readFileSync(require.resolve('../static/' + file), 'utf8');
assert.match(read('index.html'), /<input id="bioImportFile"[^>]*\bmultiple\b/);
assert.doesNotMatch(read('index.html'), /studyUploadInfo[^\n]+50 MiB/);
assert.doesNotMatch(read('js/workspace.js'), /files\.length\s*!==\s*1/);

class Element {
    constructor(name) {
        this.name = name;
        this.hidden = false;
        this.value = '';
        this.style = {setProperty(k,v){this[k]=v;}};
        this.children = [];
        this.dataset = {};
        this.classList = { add(){}, remove(){}, toggle(){} };
    }
    append(...nodes) {
        nodes.forEach(n => n.parentElement = this);
        this.children.push(...nodes);
    }
    replaceChildren(...nodes) { this.children.length = 0; this.append(...nodes); }
    insertBefore(n, next) { this.children.splice(this.children.indexOf(next), 0, n); }
    remove() { this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); }
    querySelector(name) { return this.children.find(n => n.name === name); }
    closest() { return this.parentElement; }
    addEventListener(event, listener) { this['on' + event] = listener; }
    setAttribute(k,v) { this[k] = v; }
    getBoundingClientRect() { return {top:0}; }
    click() { assert(!this.disabled && !this.hidden); this.onclick(); }
}

const elements = {};
const byId = id => elements[id] ??= new Element(id);
let mount, unload;
const document = {
    body: { dataset:{workspace:'import'} },
    addEventListener(event, listener) {
        if (event === 'DOMContentLoaded' && listener.name === 'mountImport') mount = listener;
    },
    createElement: name => new Element(name), getElementById:byId,
};
let refreshes = 0;
const window = {
    BioSources: { normalize: () => ({include:[], exclude:[]}) },
    MathBankTimeouts: {UPLOAD_MS:5000}, MathBankLimits:{bio_package_bytes:512*1048576}, innerHeight:900,
    addEventListener(name,fn){if (name==='pagehide')unload=fn;},
    refreshLibraryTransferViews() { refreshes++; },
};
const input = byId('bioImportFile');
const drop = new Element('label');
const form = byId('bioImportForm');
const preview = byId('bioImportPreview');
const rows = byId('bioImportRows').children;
const confirm = byId('bioCommitBtn');
const all = byId('bioImportAll');
const status = byId('bioImportStatus');
const preventDefault = () => {};
new Element('div').append(form);
drop.append(input);
form.append(drop);
assert.doesNotMatch(read('index.html'),/id="bioPreviewBtn"/);
assert.match(read('css/md-import.css'), /prefers-reduced-motion:no-preference/);
const active=()=>form.dataset.running==='true';
const choose = (...files) => {input.files = files; input.onchange();};
const drag = (...files) => drop.ondrop({preventDefault, dataTransfer:{files}});
const states = () => rows.map(row => row.dataset.state);
const settle = async () => {
    for (let i=0; i < 100 && active(); i++) await new Promise(resolve => setImmediate(resolve));
    assert(!active());
};

let uploading = 0;
let peak = 0;
let cacheHits = 0;
let cacheMisses = 0;
let nextToken = 0;
const previews = new Map();
const calls = [];
const saved = new Set();
const file = (id, digest='a') => ({name:id + '.json', id, digest:digest.repeat(64), size:128});
const submitted=[];
let inFlightBytes=0;
async function fetch(url, options) {
    if (url.endsWith('/discard')) {
        JSON.parse(options.body).tokens.forEach(k=>previews.delete(k));
        return {ok:true};
    }
    assert.equal(options.body.get('stage'),'true');
    const write = url === '/api/bio/import';
    const token = options.body.get('preview_token');
    if (token) {
        assert(write && !options.body.has('file'));
        if (!previews.has(token)) {
            cacheMisses++;
            return {ok:false, status:410, json:async()=>({detail:'预览已过期'})};
        }
        cacheHits++;
    }
    const f = token ? previews.get(token) : options.body.get('file');
    if (token) previews.delete(token);
    if (!write) assert.equal(options.body.get('keep_preview'), 'true');
    inFlightBytes+=f.size;
    assert(!uploading || inFlightBytes<=150*1048576);
    if(write) submitted.push([f.id,JSON.parse(options.body.get('positions')||'null')]);
    peak = Math.max(peak, ++uploading);
    assert(uploading <= (write?2:4));
    calls.push([f.id, write]);
    await new Promise(resolve => setImmediate(resolve));
    inFlightBytes-=f.size;
    uploading--;
    const detail = (write ? f.commitError : f.checkError) ||
        (write && options.body.get('expected_digest') !== f.digest && '内容已变化');
    const result = {paper:{id:f.id,title:f.id,source:'联赛题目',year:2026},
        questions:Array.from({length:f.qty||1},(_,i)=>({number:String(i+7),question_type:'mtf',position:i+1,
            material_id:f.groups?.[i], excerpt:'题干 '+(i+1)})), question_count:f.qty||1,
        staged:!f.legacy,existing_positions:f.existing||[]};
    if (write && !detail) {
        result.selected_positions=JSON.parse(options.body.get('positions')||'null') || result.questions.map(q=>q.position);
        result.imported = saved.has(f.id) ? 0 : result.selected_positions.length;
        result.existing = result.selected_positions.length - result.imported;
        result.duplicate_questions = result.imported;
        saved.add(f.id);
    } else if (!write) {
        result.package_digest = f.digest;
        if (!detail && !f.skipCache) {
            result.preview_token = String(++nextToken);
            previews.set(result.preview_token, {...f});
        }
    }
    return {ok:!detail,status:write?409:422,json:async()=>detail?{detail}:result};
}
class Body extends Map {append(name,value) { this.set(name,value); }}
vm.runInNewContext(read('js/bio.js'), {window,document,fetch,FormData:Body,AbortController,setTimeout,clearTimeout,
    getTypeText:()=>'MTF'});
mount();

(async () => {
    // Same filename + size with different content, a duplicate with a different name, local rejection,
    // preview failure, write failure, retry and delayed confirmation of just the selected files.
    const a = file('a'), b = {...file('b'), name:a.name}, c = file('c');
    c.checkError = 'JSON 格式错误';
    b.commitError = '版本冲突';
    choose(a, b);
    assert(active() && !input.disabled);
    drag({...a, name:'copy.json'}, c, {name:'wrong.pdf',size:90}, {name:'empty.json',size:0});
    assert(confirm.disabled);
    await settle();
    assert.equal(calls.length,4);
    assert.equal(peak,4);
    assert.equal(byId('bioImportProgress')['aria-valuenow'],4);
    assert.equal(byId('bioImportProgress').style['--loaded'],'100%');
    assert.equal(saved.size,0);
    assert.equal(confirm.textContent,'加入题库（2 题）');
    assert.deepEqual(states(),['ready','ready','duplicate','error','invalid','invalid']);
    const title=()=>preview.children[0].children[0].textContent;
    assert.equal(title(),'a');
    rows[1].children[1].click();
    assert.equal(title(),'b');
    const toggle = rows[1].children[0];
    toggle.checked = false;
    toggle.onchange();
    assert(all.indeterminate);
    assert.match(status.textContent,/已选 1 份/);
    byId('bioImportUnselect').click();
    assert(confirm.disabled && !all.checked && !all.indeterminate);
    assert(byId('bioImportRemove').hidden);
    all.checked=true; all.onchange();
    confirm.click();
    assert(confirm.disabled);
    drag(file('busy'));
    await settle();
    assert.equal(refreshes,1);
    assert.equal(cacheHits,2);
    assert.deepEqual(states(),['added','error','duplicate','error','invalid','invalid']);
    assert.match(status.textContent,/疑似重复 1 题/);
    delete c.checkError; delete b.commitError;
    byId('bioImportRetry').click(); await settle();
    assert.equal(calls.length,8);
    confirm.click(); await settle();
    assert.equal(refreshes,2);
    assert.equal(calls.length,10);
    assert.deepEqual([...saved],['a','b','c']);
    const clear=()=>byId('bioImportClear').click();
    clear();
    assert(preview.hidden && confirm.disabled);
    assert(byId('bioImportClear').disabled);
    assert(!previews.size);

    // The older API protects conflicting IDs; staged editions keep both.
    choose({...file('x'),legacy:true},{...file('x','b'),legacy:true});
    await settle();
    assert.deepEqual(states(), ['conflict','conflict']);
    assert(confirm.disabled);
    rows[1].children[3].children[1].click();
    assert.deepEqual(states(), ['ready']);
    assert(preview.children[3].children[0].children[0].children[0].disabled);
    confirm.click(); await settle();
    assert(saved.has('x'));
    clear();
    choose(file('x'),file('x','b'));
    await settle();
    assert.deepEqual(states(),['ready','ready']);
    assert(!confirm.disabled);
    clear();

    // Cached file changes are detected during a retry. Both stages can pause.
    const edited=file('edited');
    choose(file('a'), edited, file('last'), file('tail'), file('extra'));
    const pause=byId('bioImportPause');
    pause.click();await settle();
    assert.deepEqual(states(), ['ready','ready','ready','ready','queued']);
    assert.equal(byId('bioImportProgress')['aria-valuenow'],4);
    pause.click();await settle();
    edited.digest='e'.repeat(64);
    previews.clear();
    confirm.click();pause.click();await settle();
    assert.deepEqual(states(), ['existing','error','ready','ready','ready']);
    pause.click();await settle();
    assert.deepEqual(states(), ['existing','error','added','added','added']);
    assert(!saved.has('edited') && saved.has('last'));
    assert.equal(cacheMisses,5);

    clear();
    choose(file('small'), {...file('big'), size:81*1048576}, {...file('uncached'),size:96*1048576,skipCache:true});
    await settle();
    assert.deepEqual(states(), ['ready','ready','ready']);
    const before=cacheHits;
    confirm.click();await settle();
    assert.deepEqual(states(), ['added','added','added']);
    assert.equal(cacheHits,before+2);
    choose({...file('over-budget'), size:window.MathBankLimits.bio_package_bytes + 1});
    assert.equal(states().at(-1),'invalid');
    clear();
    choose(file('first'),file('second'),file('third'));
    await settle();
    const keep=rows[1].children[0];
    keep.checked=false;keep.onchange();
    byId('bioImportRemove').click();
    assert.deepEqual(states(), ['ready']);
    assert.equal(title(),'second');
    assert(!saved.has('first') && !saved.has('third'));

    clear();
    choose({...file('partial'),qty:4,existing:[2]}, {...file('included'),existing:[1]});
    await settle();
    const box=i=>preview.children[3].children[i].children[0].children[0];
    assert.deepEqual(states(),['ready','existing']);
    assert.equal(confirm.textContent,'加入题库（3 题）');
    assert(box(1).disabled && box(1).checked);
    box(2).checked=false;box(2).onchange();
    assert(all.indeterminate && rows[0].children[0].indeterminate);
    assert.equal(confirm.textContent,'加入题库（2 题）');
    confirm.click();await settle();
    assert.deepEqual(submitted.at(-1),['partial',[1,4]]);
    assert(box(0).disabled && box(3).disabled && !box(2).disabled && !box(2).checked);
    assert(confirm.disabled);
    box(2).checked=true;box(2).onchange();
    confirm.click();await settle();
    assert.deepEqual(submitted.at(-1),['partial',[3]]);
    assert.deepEqual(states(),['added','existing']);

    clear();
    choose({...file('shared'),qty:5,groups:['a','a','b','b',null]});
    await settle();
    box(1).checked=false; box(1).onchange();
    assert(!box(0).checked && !box(1).checked && box(2).checked);
    box(2).checked=false; box(2).onchange();
    box(0).checked=true; box(0).onchange();
    assert(box(1).checked && !box(2).checked && !box(3).checked && box(4).checked);
    confirm.click();await settle();
    assert.deepEqual(submitted.at(-1),['shared',[1,2,5]]);
    clear();
    choose(...Array.from({length:591},(_,i)=>file('test-'+i)));
    for(let i=0;i<300&&active();i++)await new Promise(r=>setImmediate(r));
    assert(!active() && rows.length===591);
    assert.equal(confirm.textContent,'加入题库（591 题）');
    byId('bioImportSearch').value='test-590';
    byId('bioImportSearch').oninput();
    assert(rows[0].hidden && !rows[590].hidden);
    byId('bioImportUnselect').click();
    assert.equal(confirm.textContent,'加入题库（590 题）');
    assert.equal(previews.size,591);
    unload();
    assert(!previews.size);
    console.log('Automatic queue, 591 files, digest and cache fallback, bounded parallelism, retry, partial positions, archived items, filters, pause and cleanup passed.');
})().catch(e => {console.error(e);process.exitCode=1;});
