// node scripts/verify_share_batch.cjs
// Exercise the settings ZIP queue against a deterministic task server. No user data or network.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, '../static', file), 'utf8');
assert.match(read('index.html'), /<input id="libraryImportFile"[^>]*\bmultiple\b/);
const source = read('js/api.js');
function part(start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, start);
    return source.slice(a, b);
}
const code = part("let libraryTransferBusy = '';", 'function invalidateLibraryExportPreview()')
    + part('function setLibraryTransferStatus(', 'async function exportLibraryTransfer()')
    + part('async function startNextLibraryImport(', "document.addEventListener('DOMContentLoaded', () => restoreLibraryTransferTask())")
    + "\nlibraryTransferPane = 'import'; globalThis.state = () => ({task:libraryTransferTask, batch:libraryImportBatch});";
const storage = new Map(), jobs = new Map(), uploads = [], decisions = [];
const activeId = crypto.randomUUID();
let offline = true, canWrite = true, canLock = true;
const response = (status, data) => ({status, ok:status >= 200 && status < 300, json: async () => data});
const snapshot = (task_id, status, data) => ({operation:'import', task_id, status, ...data});
async function fetch(url, {method = 'GET', body}) {
    const [, id, action] = /^\/api\/library-transfer\/tasks\/([^/]+)(?:\/(confirm-import))?$/.exec(url);
    if (id === 'import') {
        const key = body.get('client_request_id'), name = body.get('file').name;
        uploads.push(name);
        jobs.set(key, name);
        if (name === 'broken.zip') return response(422, {detail:'bad zip'});
        if (name.startsWith('duplicate')) return response(409, {code:'repeat_import', staged_task_id:key});
        if (name === 'active.zip') {
            jobs.set(activeId, name);
            return response(409, {code:'active_import', active_task_id:activeId});
        }
        if (name === 'offline.zip') throw new Error('ack lost');
        return response(202, snapshot(key, 'queued'));
    }
    const file = jobs.get(id);
    if (action) {
        decisions.push([file, method]);
        return method === 'DELETE' ? response(204) : response(202, snapshot(id, 'queued'));
    }
    if (file === 'offline.zip' && offline) return response(200, snapshot(id, 'unknown', {operation:'unknown'}));
    if (file === 'failed.zip') return response(200, snapshot(id, 'failed', {error:{message:'backup failed'}}));
    return response(200, snapshot(id, 'completed', {result:{
        imported_count:3, image_count:1, backup_path:'backup/' + file, backup_warnings:[{message:'warning-' + file}]
    }}));
}
function page() {
    const nodes = new Map();
    const node = () => ({
        dataset:{}, style:{}, children:[], classList:{toggle(){}, add(){}, remove(){}},
        append(...items){this.children.push(...items)}, replaceChildren(...items){this.children = items},
        setAttribute(){}, removeAttribute(){}
    });
    const el = id => {
        if (!nodes.has(id)) nodes.set(id, node());
        return nodes.get(id);
    };
    const ctx = {
        document:{getElementById:el, querySelector:el, createElement:node, addEventListener(){}},
        navigator:{locks:{request:async (name, options, callback) => callback(canLock ? {} : null)}},
        BioPreferences:{getItem:key => storage.get(key), setItem(key, value) {
            if (!canWrite) throw new Error('storage full');
            storage.set(key, value);
        }},
        FormData:class extends Map {append(k,v){this.set(k,v)}},
        setTimeout, clearTimeout, AbortController, fetch, crypto,
        MathBankLimits:{library_archive_bytes:2 * 1024 ** 3}, MathBankTimeouts:{QUERY_MS:5000,UPLOAD_MS:5000}, refreshLibraryTransferViews(){ctx.refreshed++},
        refreshed:0, el, select(names) {
            el('libraryImportFile').files = names.map(name => ({
                name, size:name === 'empty.zip' ? 0 : name === 'oversized.zip' ? 2 * 1024 ** 3 + 1 : name === 'first.ZIP' ? 1024 ** 3 : 15, lastModified:1
            }));
            ctx.onLibraryImportFileChange();
        }
    };
    vm.runInNewContext(code, ctx);
    return ctx;
}
async function wait(check) {
    for (let i = 0; i < 300; ++i) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Timed out: ' + check);
}
async function main() {
    const p = page();
    const files = ['first.ZIP','broken.zip','failed.zip','duplicate1.zip','duplicate2.zip','active.zip','offline.zip','last.zip'];
    p.select(['empty.zip', ...files, 'oversized.zip', 'wrong.json']);
    const {batch} = p.state();
    assert.equal(batch.waiting, 8);
    p.importLibraryTransfer();
    p.importLibraryTransfer(); // Double click.
    await wait(() => p.state().task?.status === 'awaiting_confirmation');
    assert.deepEqual(uploads, files.slice(0,4));
    assert.equal(p.el('libraryImportRepeatCancel').disabled, false);
    assert.equal(p.el('libraryImportFile').disabled, true);
    assert.match(p.el('libraryImportRepeatName').textContent, /duplicate1\.zip/);
    await p.decideLibraryImportConfirmation(false);
    await wait(() => p.state().task?.status === 'awaiting_confirmation');
    assert.deepEqual(uploads, files.slice(0,5));
    assert.equal(batch.skipped, 1);
    assert.equal(p.el('libraryImportRepeatConfirm').checked, false);
    await p.decideLibraryImportConfirmation(true);
    await wait(() => p.state().task?.status === 'unknown');
    assert.deepEqual(decisions, [['duplicate1.zip','DELETE'], ['duplicate2.zip','POST']]);
    assert.deepEqual(uploads, files.slice(0,7));
    assert.equal(batch.rows[6].taskId, activeId);
    assert.equal(batch.waiting, 1);
    assert.equal(batch.running, true);
    const reload = page();
    reload.restoreLibraryTransferTask();
    await wait(() => reload.state().task?.snapshot?.status === 'unknown');
    assert.equal(reload.state().batch, null);
    assert.equal(reload.state().task.task_id, p.state().task.task_id);
    offline = false;
    p.reconnectLibraryTransfer();
    await wait(() => !batch.running);
    assert.deepEqual(uploads, files);
    assert.deepEqual([batch.completed,batch.imported,batch.skipped,batch.failed,batch.waiting], [5,15,1,5,0]);
    assert.ok(batch.rows.every(row => !row.file));
    assert.equal(p.refreshed, 5);
    const notes = batch.rows[1].node.children[1].children.map(c => c.textContent).join(' ');
    assert.match(notes, /backup\/first\.ZIP/);
    assert.match(notes, /warning-first\.ZIP/);
    assert.equal(p.el('libraryImportFile').disabled, false);
    assert.equal(p.el('libraryImportBtn').disabled, true);
    p.select(['retry.zip']);
    canLock = false;
    await p.importLibraryTransfer();
    assert.equal(p.state().batch.waiting, 1);
    canLock = true;
    canWrite = false;
    await p.importLibraryTransfer();
    assert.equal(p.state().batch.failed, 1);
    assert.equal(p.state().batch.running, false);
    assert.deepEqual(uploads, files);
    canWrite = true;
    p.select(['retry.zip']);
    await p.importLibraryTransfer();
    await wait(() => !p.state().batch.running);
    assert.equal(p.state().batch.imported, 3);
    assert.deepEqual(uploads, [...files, 'retry.zip']);
    console.log('ZIP batch OK: 11 files, 5 completed, 15 added, 1 skipped, 5 invalid/failed; receipt recovery and lock checks passed.');
}
main().catch(error => {console.error(error); process.exitCode = 1});

