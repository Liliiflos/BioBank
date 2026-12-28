/* Synchronous reads at first paint, ordered patch writes to this library only. */
(() => {
    'use strict';
    const boot = window.__bioPreferences || {values:{}};
    const values = new Map(Object.entries(boot.values));
    let pending = new Map(), inFlight, retry, lastError = '';
    let initial = !!boot.migrate;
    const favorites = 'biobank.archive.favorites';
    const theme = 'theme-color';
    const channel = window.BroadcastChannel && window.__serverInstanceId
        ? new BroadcastChannel('biobank:' + window.__serverInstanceId) : null;

    function upgrade() {
        // Older builds used a different favorites key on every launch.
        const stars = new Set();
        try {
            const keys = [theme,'dark-mode','mathbank_local_drafts','mathbank_paper_meta',
                'mathbank_paper_cart','mathbank_paper_export_preflights',
                'mathbank.libraryTransferTask.v1','mathbank.libraryTransferReceipts.v1'];
            for (const key of keys) {
                const value = localStorage.getItem(key);
                if (value === null) continue;
                if (key === theme) {
                    if (!['emerald','ocean','obsidian','amber','crimson','violet'].includes(value)) continue;
                } else if (key === 'dark-mode') {
                    if (!['true','false'].includes(value)) continue;
                } else {
                    try {
                        const obj = JSON.parse(value);
                        const array = !['mathbank_paper_meta','mathbank.libraryTransferTask.v1'].includes(key);
                        if (!obj || typeof obj !== 'object' || Array.isArray(obj) !== array) continue;
                    } catch { continue; }
                }
                values.set(key, value);
            }
            for (let i=0; i<localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key?.startsWith(favorites + '.')) continue;
                try {
                    const list = JSON.parse(localStorage.getItem(key));
                    if (Array.isArray(list)) list.forEach(id => stars.add(id));
                } catch { /* Skip corrupt legacy entries. */ }
            }
        } catch { /* A new browser can start with server defaults. */ }
        if (stars.size) values.set(favorites, JSON.stringify([...stars]));
        pending = new Map(values);
    }

    function report(message) {
        if (lastError === message) return;
        lastError = message;
        if (message) {
            if (window.showToast) window.showToast(message, 'error');
            else document.addEventListener('DOMContentLoaded', () => window.showToast?.(message, 'error'), {once:true});
        }
    }

    async function drain() {
        if (boot.error) throw new Error(boot.error);
        while (pending.size || initial) {
            const batch = pending;
            pending = new Map();
            const changes = Object.fromEntries(batch);
            const body = JSON.stringify({instance:window.__serverInstanceId, changes, initial});
            try {
                const response = await fetch('/api/storage/preferences', {
                    method:'PATCH', headers:{'Content-Type':'application/json','X-Local-Token':window.__localToken},
                    body, keepalive:new Blob([body]).size < 60000
                });
                if (!response.ok) {
                    const data = await response.json().catch(() => ({}));
                    throw new Error(data.detail || '请检查数据目录的写入权限');
                }
                initial = false;
                channel?.postMessage(changes);
                report('');
            } catch (e) {
                pending = new Map([...batch, ...pending]);
                report('设置待保存，请检查题库连接。' + e.message);
                clearTimeout(retry);
                retry = setTimeout(save, 5000);
                throw e;
            }
        }
    }

    function flush() {
        if (!inFlight) {
            clearTimeout(retry);
            inFlight = drain().finally(() => { inFlight = null; });
        }
        return inFlight;
    }
    function save() { flush().catch(() => {}); }
    function put(key, value) {
        if (value === null ? !values.has(key) : values.get(key) === value) return;
        if (value === null) values.delete(key); else values.set(key, value);
        pending.set(key, value);
        save();
    }

    window.BioPreferences = {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => put(key, String(value)),
        removeItem: key => put(key, null),
        receive(data) {
            for (const key of new Set([...values.keys(),...Object.keys(data)])) {
                if(pending.has(key) || inFlight || values.get(key)===data[key])continue;
                if(data[key]==null)values.delete(key);else values.set(key,data[key]);
                if(key==='theme-color')window.changeTheme?.(data[key],false);
                if(key==='dark-mode'){
                    const dark=data[key]==='true';
                    document.documentElement.classList.toggle('dark',dark);
                    document.body.classList.toggle('dark',dark);
                    window.updateDarkModeIcon?.(dark);
                }
                window.dispatchEvent(new CustomEvent('biobank-preference',{detail:key}));
            }
        },
        flush
    };
    if (channel) channel.onmessage = ({data}) => {
        for (const [key,value] of Object.entries(data)) {
            if (pending.has(key)) continue;
            if (value === null) values.delete(key); else values.set(key,value);
            window.dispatchEvent(new CustomEvent('biobank-preference', {detail:key}));
        }
    };
    if (boot.error) report(boot.error);
    if (initial) { upgrade(); save(); }
    window.addEventListener('pagehide', save);
    window.addEventListener('online', save);
})();
