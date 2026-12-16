// Run with node scripts/verify_print_preview.cjs. Simulate an illustrated 21-page paper.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
class Box {
    constructor(tag) {
        this.tag = tag;
        this.style = {};
        this.dataset = {};
        this.nodes = [];
        this.selectors = {};
        this.clientWidth = 485;
        this.parentElement = {offsetHeight:32};
        this.scrollTop = 0;
    }
    append(...nodes) { this.nodes.push(...nodes); }
    replaceChildren(...nodes) { this.nodes = nodes; }
    querySelector(name) {
        if (name === '.proof-page[src]') return this.nodes.find(el => el.src);
        return this.selectors[name] ??= new Box(name);
    }
    querySelectorAll() { return [edit, print]; }
    setAttribute(key, value) { this[key] = value; }
    removeAttribute(key) { delete this[key]; }
    hasAttribute(key) { return key in this; }
    getClientRects() { return [{}]; }
    getBoundingClientRect() { return {top:0}; }
    add(item) { this.append(item); }
}
const sheet = new Box('sheet'), host = sheet.querySelector('.proof-pages');
const edit = sheet.querySelector('[data-view=edit]'), print = sheet.querySelector('[data-view=print]');
edit.dataset.view = 'edit';
print.dataset.view = 'print';
const bar = sheet.querySelector('.print-paging'), select = bar.querySelector('select');
const requests = [], schedule = new Map(), editLayouts = [];
let count = 0, current = 'first', respond;
function tick(delay) {
    assert.equal(schedule.size, 1);
    const [[id, job]] = schedule;
    assert.equal(job.delay, delay);
    schedule.delete(id);
    job.run();
}
const ctx = {
    document:{getElementById:()=>sheet, querySelector:()=>null, createElement:tag=>new Box(tag), createTextNode:s=>s},
    setTimeout(run, delay) { schedule.set(++count, {run,delay}); return count; },
    clearTimeout(id) { schedule.delete(id); },
    requestAnimationFrame: run => run(),
    addEventListener() {},
    Option: class {},
    IntersectionObserver: class {observe(){} disconnect(){}},
    applyPaperProofLayout(target, layout) {
        assert.equal(target, sheet);
        assert.equal(layout.choice_columns[19], 2);
        assert.deepEqual(layout.table_widths[19], [[.25,.75]]);
        editLayouts.push(layout.id);
    },
    renderPaperCanvas() { ctx.PrintProof.detach(); ctx.PrintProof.mount(sheet, () => ({title:current, questions:[]})); },
    async fetch(url, {body}) {
        if (url.endsWith('/warmup')) return;
        const id = JSON.parse(body).title;
        requests.push(id);
        return new Promise(resolve => {
            respond = () => resolve({ok:true, json:async () => ({id, sha256:id, page_count:21,
                choice_columns:{19:2}, table_widths:{19:[[.25,.75]]},
                pages:Array(21).fill([595,842]), engine:'msword'})});
        });
    }
};
ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(require.resolve('../static/js/print-proof.js'), 'utf8'),ctx);
const flush = async () => { respond(); await new Promise(r=>setImmediate(r)); };
const loaded = () => host.nodes.flatMap((p,i)=>p.src ? [i+1] : []);
function checkView(editing) {
    assert.equal(ctx.PrintProof.editing, editing);
    const buttons = [...ctx.PrintProof.toolbar().matchAll(/data-view="(\w+)" aria-pressed="(\w+)"/g)];
    assert.deepEqual(buttons.map(m => m.slice(1)), [['edit', String(editing)], ['print', String(!editing)]]);
}
(async () => {
    checkView(true);
    ctx.PrintProof.enterWorkspace();
    ctx.renderPaperCanvas();
    checkView(true);
    print.onclick();
    checkView(false);
    tick(0);
    await flush();
    assert.equal(host.nodes.length, 21);
    assert.deepEqual(loaded(), [1]);
    assert.match(host.nodes[0].src, /1\.png\?compact=true$/);
    host.nodes[0].onload();
    assert.deepEqual(loaded(), [1,2]);
    select.value = '16';
    select.onchange();
    host.nodes[16].onload();
    assert.deepEqual(loaded(), [1,2,16,17,18]);
    current = 'typing';
    ctx.scheduleActiveA4Repagination();
    current = 'changed';
    ctx.scheduleActiveA4Repagination();
    assert.equal(host['aria-busy'], 'true');
    tick(320);
    current = 'corrected';
    ctx.scheduleActiveA4Repagination();
    tick(320);
    await flush();
    assert.equal(host.dataset.sha256, undefined);
    ctx.devicePixelRatio = 2;
    await flush();
    assert.equal(host.dataset.sha256, 'corrected');
    assert.match(host.nodes[16].src, /17\.png$/);
    edit.onclick();
    assert.deepEqual(editLayouts, ['corrected']);
    current = 'image resized';
    ctx.renderPaperCanvas();
    assert.deepEqual(editLayouts, ['corrected']);
    tick(900);
    await flush();
    assert.deepEqual(editLayouts, ['corrected','image resized']);
    assert.equal(host.dataset.sha256, 'corrected');
    print.onclick();
    tick(0);
    await flush();
    assert.equal(select.value, '16');
    assert.equal(host.dataset.sha256, 'image resized');
    assert.deepEqual(requests, ['first','changed','corrected','image resized','image resized']);
    ctx.PrintProof.prepareCart(() => ({title:'discarded'}));
    ctx.PrintProof.prepareCart(null);
    assert.equal(schedule.size, 0);
    ctx.PrintProof.prepareCart(async () => ({title:'restored'}));
    tick(1400);
    await new Promise(r => setImmediate(r));
    assert.equal(requests.at(-1), 'restored');
    await flush();
    assert.equal(host.dataset.sha256, 'image resized');
    assert.deepEqual(editLayouts, ['corrected','image resized']);
    // Reloading an item temporarily hides the canvas but keeps the chosen view.
    ctx.PaperStore = {cart:[{id:19}]};
    ctx.PrintProof.detach();
    ctx.PrintProof.mount(sheet, null);
    ctx.renderPaperCanvas();
    checkView(false);
    tick(0);
    await flush();
    assert.equal(select.value, '16');
    // Reopening the workspace starts in layout mode and resets print navigation.
    ctx.PrintProof.enterWorkspace();
    ctx.renderPaperCanvas();
    checkView(true);
    tick(900);
    await flush();
    assert.equal(editLayouts.at(-1), 'image resized');
    print.onclick();
    tick(0);
    await flush();
    checkView(false);
    assert.equal(select.value, '0');
    // Clearing and then refilling the basket also defaults to layout mode.
    ctx.PrintProof.detach();
    ctx.PaperStore.cart = [];
    ctx.PrintProof.mount(sheet, null);
    checkView(true);
    ctx.PaperStore.cart.push({id:20});
    current = 'refilled';
    ctx.renderPaperCanvas();
    checkView(true);
    tick(900);
    await flush();
    assert.equal(editLayouts.at(-1), 'refilled');
    console.log('Default layout view, workspace reentry, preview scheduling, page priority, stale response protection, basket restore and edit round-trip passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
