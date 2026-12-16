/* Shared source tags for question, archive and paper filters. */
(function () {
    'use strict';

    const presets = Object.freeze(['联赛题目', '自主命题']);
    const unique = values => [...new Set((values || []).map(text => String(text ?? '').trim()).filter(Boolean))];
    function normalize(value = {}) {
        const exclude = unique(value.exclude);
        return {include:unique(value.include).filter(name=>!exclude.includes(name)), exclude};
    }
    function matches(value, source) {
        const name = String(source ?? '').trim();
        return !value.exclude.includes(name) && (!value.include.length || value.include.includes(name));
    }
    function appendParams(params, value) {
        for (const [name, list] of [['bio_source',value.include],['bio_exclude_source',value.exclude]]) {
            params.delete(name);
            for (const source of list) params.append(name, source);
        }
    }

    function mount(host, {sources = [], value = {}, onChange} = {}) {
        let selection = normalize(value);
        const current = () => ({include:[...selection.include],exclude:[...selection.exclude]});
        const root = document.createElement('div');
        root.className = 'bio-origin-filter';
        root.setAttribute('role','group');
        root.setAttribute('aria-label','来源标签');
        root.innerHTML = `<div class="origin-heading">
            <strong>来源</strong>
            <span class="origin-summary" role="status"></span>
            <button type="button" class="origin-reset">清空来源</button>
        </div>
        <input type="search" class="origin-search" placeholder="查找来源标签" aria-label="查找来源标签" autocomplete="off" hidden>
        <div class="origin-options"></div>
        <span class="origin-empty" hidden>试试其他来源关键词</span>`;
        host.replaceChildren(root);
        const summary = root.querySelector('.origin-summary');
        const reset = root.querySelector('.origin-reset');
        const search = root.querySelector('.origin-search');
        const list = root.querySelector('.origin-options');
        const empty = root.querySelector('.origin-empty');
        const controls = new Map();

        function update() {
            const {include, exclude} = selection;
            for (const [name, row] of controls) {
                row.include.setAttribute('aria-pressed',String(include.includes(name)));
                row.exclude.setAttribute('aria-pressed',String(exclude.includes(name)));
            }
            const count = include.length + exclude.length;
            summary.textContent = count ? `已选 ${include.length} · 排除 ${exclude.length}` : '全部来源';
            reset.disabled = count === 0 && !search.value;
        }
        function toggle(name, mode) {
            const remove = selection[mode].includes(name);
            selection.include = selection.include.filter(item => item !== name);
            selection.exclude = selection.exclude.filter(item => item !== name);
            if (!remove) selection[mode].push(name);
            update();
            onChange?.(current());
        }
        function filter() {
            const term = search.value.trim().toLowerCase();
            let visible = 0;
            for (const [name, row] of controls) {
                row.tag.hidden = !name.toLowerCase().includes(term);
                if (!row.tag.hidden) visible++;
            }
            empty.hidden = visible > 0;
            list.scrollTop = 0;
            update();
        }
        function setSources(items) {
            const names = unique([...presets, ...items, ...selection.include, ...selection.exclude]);
            const fragment = document.createDocumentFragment();
            controls.clear();
            for (const name of names) {
                const tag = document.createElement('div');
                tag.className = 'origin-tag';
                function action(mode, label) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'origin-' + mode;
                    button.textContent = label;
                    const tooltip = `${mode === 'include' ? '选中' : '排除'}来源 ${name}`;
                    button.setAttribute('aria-label',tooltip);
                    button.title = tooltip;
                    button.onclick = () => toggle(name, mode);
                    tag.append(button);
                    return button;
                }
                controls.set(name,{tag,include:action('include',name),exclude:action('exclude','排除')});
                fragment.append(tag);
            }
            list.replaceChildren(fragment);
            search.hidden = names.length <= 6;
            if (search.hidden) search.value = '';
            filter();
        }
        function clear({silent = false} = {}) {
            selection = normalize();
            search.value = '';
            filter();
            if (!silent) onChange?.(current());
        }
        reset.onclick = () => clear();
        search.oninput = filter;
        search.onkeydown = event => {
            if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
        };
        setSources(sources);
        return {clear, setSources, value:current, matches:name => matches(selection,name),
            appendParams:params => appendParams(params,selection)};
    }

    function mountArchive(host, {onChange} = {}) {
        host.innerHTML = `<span>来源</span>
            <button type="button" class="ph-source-trigger" aria-expanded="false" aria-haspopup="listbox" aria-controls="phSourceList" popovertarget="phSourcePanel">
                <span></span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
            </button>
            <div class="ph-source-panel" id="phSourcePanel" popover="auto">
                <div class="ph-source-head">
                    <input type="search" class="ph-source-search" aria-label="查找原卷来源" placeholder="查找来源" autocomplete="off">
                    <button type="button">清空</button>
                </div>
                <div id="phSourceHelp">单击选中，双击排除，再次单击复原</div>
                <div id="phSourceList" role="listbox" aria-multiselectable="true" aria-label="原卷来源" aria-describedby="phSourceHelp"></div>
                <p hidden>匹配 0 个来源</p>
            </div>`;
        const trigger = host.querySelector('.ph-source-trigger');
        const summary = trigger.firstElementChild;
        // A long source can be a full citation. Keep the filter row aligned
        // and show the complete selection across the form when it overflows.
        const citation = document.createElement('div');
        citation.className = 'ph-source-citation';
        citation.hidden = true;
        host.closest('#bioPapersForm')?.append(citation);
        function fitCitation() {
            citation.hidden = !citation.textContent || !summary.clientWidth || summary.scrollWidth <= summary.clientWidth + 1;
        }
        if (typeof ResizeObserver === 'function') new ResizeObserver(fitCitation).observe(summary);
        const popup = host.querySelector('.ph-source-panel');
        const search = popup.querySelector('input');
        const reset = popup.querySelector('button');
        const empty = popup.querySelector('p');
        const list = popup.querySelector('[role=listbox]');
        const controls = new Map();
        let selection = normalize();
        const current = () => normalize(selection);

        function update() {
            const {include, exclude} = selection;
            for (const [name, item] of controls) {
                const state = exclude.includes(name) ? 'exclude' : include.includes(name) ? 'include' : '';
                item.dataset.mode = state;
                item.setAttribute('aria-selected', String(!!state));
                item.setAttribute('aria-label', (state === 'exclude' ? '已排除 ' : state ? '已选 ' : '') + name);
            }
            const count = include.length + exclude.length;
            summary.textContent = count === 0 ? '全部来源' : count === 1 ? (include[0] || exclude[0]) :
                [include.length && '选中 ' + include.length, exclude.length && '排除 ' + exclude.length].filter(Boolean).join(' · ');
            trigger.dataset.mode = count === 1 && exclude.length ? 'exclude' : count ? 'include' : '';
            trigger.setAttribute('aria-label', '来源 · ' + (count === 1 && exclude.length ? '已排除 ' : '') + summary.textContent);
            trigger.title = count === 1 ? summary.textContent : '';
            citation.textContent = count === 1 ? (include.length ? '已选来源 · ' : '排除来源 · ') + summary.textContent : '';
            fitCitation();
            reset.disabled = !count && !search.value;
        }
        function filter() {
            const term = search.value.trim().normalize('NFKC').toLowerCase();
            let visible = 0;
            for (const [name, item] of controls) {
                item.hidden = !name.normalize('NFKC').toLowerCase().includes(term);
                if (!item.hidden) visible++;
            }
            empty.hidden = !!visible;
            list.scrollTop = 0;
            update();
        }
        function restore(next) {
            selection = normalize(next);
            for (const key of ['include','exclude']) {
                selection[key] = selection[key].filter(name => controls.has(name));
            }
            search.value = '';
            filter();
        }
        function clear({silent=false} = {}) {
            restore({});
            if (!silent) onChange?.();
        }
        function change(name, mode) {
            const remove = selection.include.includes(name) || selection.exclude.includes(name);
            for (const key of ['include','exclude']) selection[key] = selection[key].filter(v=>v!==name);
            if (mode==='exclude' || !remove) selection[mode].push(name);
            update();
            onChange?.();
        }
        function setSources(names, counts) {
            controls.clear();
            list.replaceChildren();
            for (const name of unique(names)) {
                if (counts && !Object.hasOwn(counts, name)) continue;
                const item = document.createElement('button');
                item.type = 'button';
                item.setAttribute('role','option');
                const text = document.createElement('span');
                text.textContent = name;
                item.append(text);
                if (counts) {
                    const n = document.createElement('b');
                    n.textContent = String(counts[name]);
                    item.append(n);
                }
                item.onclick = event => {
                    if (event.detail !== 2) change(name, event.shiftKey ? 'exclude' : 'include');
                };
                item.ondblclick = () => change(name, 'exclude');
                controls.set(name, item);
                list.append(item);
            }
            restore(selection);
        }
        function place() {
            const box = trigger.getBoundingClientRect();
            const width = Math.min(window.innerWidth - 24, Math.max(box.width, 385));
            const above = box.top > innerHeight / 2 && innerHeight-box.bottom < 330;
            popup.style.width = width+'px';
            popup.style.left = Math.max(12,Math.min(box.left, innerWidth - width - 12))+'px';
            popup.style.top = above?'auto':box.bottom+6+'px';
            popup.style.bottom = above?innerHeight-box.top+6+'px':'auto';
            popup.style.maxHeight = Math.max(110,Math.min(380,(above?box.top:innerHeight-box.bottom)-18))+'px';
        }
        const native = typeof popup.showPopover === 'function';
        function close() {
            if (native) {
                if (popup.matches(':popover-open')) popup.hidePopover();
            } else if (!popup.hidden) toggle(false);
        }
        function dismiss(event) {
            if (!host.contains(event.target)) close();
        }
        function onScroll(event) {
            // Refreshing the list or the reader can trigger a sibling scroll
            // between two clicks. Only the trigger's ancestors move the picker.
            if (event.target.contains?.(trigger)) close();
        }
        function toggle(open) {
            trigger.setAttribute('aria-expanded', String(open));
            if (!native) popup.hidden = !open;
            if (open) {
                place();
                search.focus({preventScroll:true});
                window.addEventListener('resize', place);
                document.addEventListener('scroll', onScroll, true);
                if (!native) document.addEventListener('pointerdown', dismiss, true);
            } else {
                window.removeEventListener('resize', place);
                document.removeEventListener('scroll', onScroll, true);
                if (!native) document.removeEventListener('pointerdown', dismiss, true);
                search.value='';
                filter();
            }
        }
        if (native) {
            popup.onbeforetoggle = event => { if (event.newState === 'open') place(); };
            popup.ontoggle = event => toggle(event.newState === 'open');
        } else {
            popup.hidden = true;
            popup.removeAttribute('popover');
            trigger.onclick = () => toggle(popup.hidden);
        }
        popup.onkeydown = event => {
            if (event.isComposing) return;
            if (event.key==='Escape') {
                event.preventDefault();
                close();
                trigger.focus({preventScroll:true});
            }
            const entries = [...controls.values()].filter(b=>!b.hidden);
            if (event.key==='Enter' && event.target===search) {
                event.preventDefault();
                if (entries.length) change(entries[0].firstElementChild.textContent, event.shiftKey ? 'exclude' : 'include');
            }
            if (event.shiftKey && (event.key === 'Enter' || event.key === ' ') && entries.includes(event.target)) {
                event.preventDefault();
                change(event.target.firstElementChild.textContent, 'exclude');
            }
            if (event.key==='ArrowDown' || event.key==='ArrowUp') {
                event.preventDefault();
                const i = entries.indexOf(event.target);
                const next = event.key==='ArrowDown' ? i+1 : i-1;
                (entries[next] || search).focus();
            }
        };
        search.oninput = filter;
        reset.onclick = () => clear();
        update();
        return {clear, restore, close, setSources, value:current, appendParams:params=>appendParams(params,selection)};
    }

    const api = {presets, normalize, matches, appendParams, mount, mountArchive};
    if (typeof document === 'undefined') { module.exports = api; return; }
    window.BioSources = api;
})();
