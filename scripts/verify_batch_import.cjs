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
let mount;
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
const check = () => form.onsubmit({preventDefault});
const choose = (...files) => {input.files = files; input.onchange();};
const drag = (...files) => drop.ondrop({preventDefault, dataTransfer:{files}});
const states = () => rows.map(row => row.dataset.state);
const settle = async () => {
    for (let i=0; i < 100 && input.disabled; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(input.disabled, false);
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
async function fetch(url, options) {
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
    if (write || f.size > 24 * 1048576) assert.equal(uploading, 0);
    peak = Math.max(peak, ++uploading);
    assert(peak <= 2);
    calls.push([f.id, write]);
    await new Promise(resolve => setImmediate(resolve));
    if (write || f.size > 24 * 1048576) assert.equal(uploading, 1);
    uploading--;
    const detail = (write ? f.commitError : f.checkError) ||
        (write && options.body.get('expected_digest') !== f.digest && '内容已变化');
    const result = {paper:{id:f.id,title:f.id,source:'联赛题目',year:2026},
        questions:[{number:'1',question_type:'mtf'}], question_count:1};
    if (write && !detail) {
        result.imported = saved.has(f.id) ? 0 : 1;
        result.existing = 1 - result.imported;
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
    assert.equal(byId('bioPreviewBtn').textContent,'预检');
    drag({...a, name:'copy.json'}, c, {name:'wrong.pdf',size:90}, {name:'empty.json',size:0});
    assert.deepEqual(states(),['queued','queued','queued','queued','invalid','invalid']);
    assert(confirm.disabled);
    check();
    drag(file('busy'));
    await settle();
    assert.equal(calls.length,4);
    assert.equal(peak,2);
    assert.equal(confirm.textContent,'确认导入（2 份）');
    assert.deepEqual(states(),['ready','ready','duplicate','error','invalid','invalid']);
    assert.equal(preview.children[0].textContent, 'a');
    rows[1].children[1].click();
    assert.equal(preview.children[0].textContent,'b');
    const toggle = rows[1].children[0];
    toggle.checked = false;
    toggle.onchange();
    assert(all.indeterminate);
    assert.match(status.textContent,/已选 1 份/);
    byId('bioImportUnselect').click();
    assert(confirm.disabled && !all.checked && !all.indeterminate);
    assert(byId('bioImportRemove').hidden);
    all.checked = true; all.onchange();
    confirm.click();
    assert(confirm.disabled);
    await settle();
    assert.equal(refreshes,1);
    assert.equal(cacheHits,2);
    assert.deepEqual(states(),['added','error','duplicate','error','invalid','invalid']);
    assert.match(status.textContent,/疑似重复 1 题/);
    delete c.checkError; delete b.commitError;
    check(); await settle();
    assert.equal(calls.length,8);
    confirm.click(); await settle();
    assert.equal(refreshes,2);
    assert.equal(calls.length,10);
    assert.deepEqual([...saved],['a','b','c']);
    byId('bioImportClear').click();
    assert(preview.hidden && confirm.disabled);
    assert(byId('bioImportClear').disabled);

    // Distinct publications with the same ID stay blocked until one is removed.
    choose(file('x'),file('x','b'));
    check(); await settle();
    assert.deepEqual(states(), ['conflict','conflict']);
    assert(confirm.disabled);
    rows[1].children[3].children[1].click();
    assert.deepEqual(states(), ['ready']);
    confirm.click(); await settle();
    assert(saved.has('x'));

    // Existing papers, changed content after preview, pause/resume and continuing after a failure.
    byId('bioImportClear').click();
    const edited = file('edited');
    choose(file('a'), edited, file('last'));
    check(); byId('bioImportPause').click(); await settle();
    assert.deepEqual(states(), ['ready','ready','queued']);
    check(); await settle();
    edited.digest='e'.repeat(64);
    previews.clear(); // Expired previews use the original file, still bound to the digest.
    confirm.click(); byId('bioImportPause').click(); await settle();
    assert.deepEqual(states(), ['existing','ready','ready']);
    assert.equal(refreshes,3);
    confirm.click(); await settle();
    assert.deepEqual(states(), ['existing','error','added']);
    assert(!saved.has('edited') && saved.has('last'));
    assert.equal(cacheMisses,3);
    assert.equal(refreshes,4);

    // Real picker accepts >50 MiB. Large previews run alone, including the
    // legacy file commit path when the preview cannot fit in the cache.
    byId('bioImportClear').click();
    choose(file('small'), {...file('big'), size:81*1048576}, {...file('uncached'), skipCache:true});
    assert.deepEqual(states(), ['queued','queued','queued']);
    check(); await settle();
    assert.deepEqual(states(), ['ready','ready','ready']);
    const before = cacheHits;
    confirm.click(); await settle();
    assert.deepEqual(states(), ['added','added','added']);
    assert.equal(cacheHits, before + 2);
    assert.equal(refreshes,5);
    choose({...file('over-budget'), size:window.MathBankLimits.bio_package_bytes + 1});
    assert.equal(states().at(-1), 'invalid');
    byId('bioImportClear').click();
    choose(file('first'),file('second'),file('third'));
    check(); await settle();
    const keep = rows[1].children[0];
    keep.checked = false; keep.onchange();
    byId('bioImportRemove').click();
    assert.deepEqual(states(), ['ready']);
    assert.equal(preview.children[0].textContent, 'second');
    assert(!saved.has('first') && !saved.has('third'));
    console.log('Batch picker, large files, bounded previews, cache fallback, conflicts, retries and pause/resume passed.');
})().catch(e => { console.error(e);process.exitCode=1; });

