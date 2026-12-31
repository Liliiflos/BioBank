/* Right-hand print view. Only the rendered file supplies pages, count and breakpoints. */
(() => {
    'use strict';
    const byId = id => document.getElementById(id);
    const current = () => byId('a4PaperPreviewSheet');
    let editing = true, requested = 0, timer, pending, busy = false;
    let lastPage = 0, editTarget, observer, loadForPrint, lastWarm = 0, lastProof;
    let editScroll = 0, printScroll = 0, resume = null;
    window.addEventListener('beforeprint', () => loadForPrint?.());
    // Give Word a head start during question selection and while loading a saved paper.
    function warm() {
        if (Date.now() - lastWarm < 30000) return;
        lastWarm = Date.now();
        fetch('/api/paper/preview/warmup', {method:'POST'}).catch(() => { lastWarm = 0; });
    }
    let cartTimer, preparingCart = false;
    function prepareCart(payload) {
        clearTimeout(cartTimer);
        if (!payload || preparingCart) return;
        cartTimer = setTimeout(async () => {
            if (busy || document.hidden) return;
            preparingCart = true;
            try {
                const draft = await payload();
                if (draft && !busy) await requestProof(draft);
            } catch {
                // The visible preview handles errors after rechecking the live basket.
            } finally {
                preparingCart = false;
            }
        }, 1400);
    }

    function requestProof(payload) {
        return fetch('/api/paper/preview', {
            method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)
        });
    }
    function draftKey(payload) {
        // The print request contains IDs and layout, while the question text
        // and shared material can change independently under those same IDs.
        const questions = window.PaperStore?.questionsMap;
        return JSON.stringify([payload, payload.questions.map(({id}) => {
            const q = questions?.[id];
            return [q?.question_type, q?.content, q?.bio_group?.id, q?.bio_group?.material,
                payload.include_answers && q?.answer_markdown];
        })]);
    }
    const measurements = new Map();
    function imageKey(item) {
        return JSON.stringify([item.figure_align, item.figure_size, item.image_layouts]);
    }
    function measuredWidth(item, key) {
        if (!item) return;
        const saved = measurements.get(Number(item.id));
        if (saved && saved.key === imageKey(item)) return saved.widths?.[key];
    }
    function detach() {
        requested++;
        clearTimeout(timer);
        pending = null;
        loadForPrint = null;
        observer?.disconnect();
        observer = null;
    }

    // Keep the selected view and print page across redraws of the same paper.
    // A newly opened workspace or an empty basket starts a fresh editing session.
    function resetView(keepLayout = false) {
        editing = true;
        lastPage = 0;
        editScroll = printScroll = 0;
        resume = null;
        editTarget = null;
        if (!keepLayout) {
            lastProof = null;
            measurements.clear();
        }
    }

    function enterWorkspace() {
        detach();
        // Mount can reuse matching draft geometry immediately while refreshing it.
        resetView(true);
        prepareCart(null);
        warm();
    }

    function toolbar(options = '') {
        return `<div class="print-switch">
            <div role="group" aria-label="卷面显示方式">
                <button type="button" data-view="edit" aria-pressed="${editing}"><i class="fa-solid fa-pen-ruler"></i>调整排版</button>
                <button type="button" data-view="print" aria-pressed="${!editing}"><i class="fa-solid fa-file-pdf"></i>打印预览</button>
            </div>
            ${options}
            ${editing ? '' :
            `<div class="print-paging" hidden>
                <button type="button" data-prev aria-label="上一页"><i class="fa-solid fa-chevron-left"></i></button>
                <label><select aria-label="跳至指定页"></select><span></span></label>
                <button type="button" data-next aria-label="下一页"><i class="fa-solid fa-chevron-right"></i></button>
            </div>`}
        </div>`;
    }

    function status(host, text, retry) {
        host.removeAttribute('aria-busy');
        const msg = document.createElement('div');
        msg.className = 'proof-state';
        msg.setAttribute('role', 'status');
        const icon = document.createElement('i');
        icon.className = retry ? 'fa-solid fa-circle-exclamation' : 'fa-solid fa-spinner fa-spin';
        msg.append(icon, document.createTextNode(text));
        if (retry) {
            const button = document.createElement('button');
            button.textContent = '重新预览';
            button.type = 'button';
            button.onclick = retry;
            msg.append(button);
        }
        host.replaceChildren(msg);
    }

    function show(sheet, host, data, refresh) {
        const bar = sheet.querySelector('.print-paging');
        const badge = document.querySelector('.paper-live-badge');
        const engine = {msword:'Microsoft Word',libreoffice:'LibreOffice Writer',xelatex:'XeLaTeX'}[data.engine];
        if (badge) badge.textContent = (engine || 'PDF') + ' · ' + data.page_count + ' 页';
        const pages = [], select = bar.querySelector('select');
        const prev = bar.querySelector('[data-prev]'), next = bar.querySelector('[data-next]');
        host.removeAttribute('aria-busy');
        host.dataset.sha256 = data.sha256;
        host.dataset.pageCount = data.page_count;
        bar.hidden = false;
        bar.querySelector('label span').textContent = ' / ' + data.page_count + ' 页';
        host.replaceChildren();
        select.replaceChildren();
        const visible = new Map();
        // Reserve page boxes from PDF dimensions. Request only visible pages,
        // then prefetch their neighbours once the active page has loaded.
        const base = '/api/paper/preview/' + encodeURIComponent(data.id) + '/';
        function load(index, foreground, fullSize = false) {
            const page = pages[index];
            if (!page) return;
            const compact = !fullSize && host.clientWidth * (window.devicePixelRatio || 1) < 940;
            if (page.hasAttribute('src') && (compact || page.dataset.full)) return;
            page.fetchPriority = foreground ? 'high' : 'low';
            if (!compact) page.dataset.full = '1';
            page.src = base + (index + 1) + '.png' + (compact ? '?compact=true' : '');
        }
        function nearby(index) {
            load(index + 1, false);
            load(index - 1, false);
        }
        function selectPage(n, scroll = false) {
            lastPage = Math.max(0, Math.min(pages.length - 1, n));
            load(lastPage, true);
            if (pages[lastPage].naturalWidth) nearby(lastPage);
            select.value = String(lastPage);
            prev.disabled = lastPage === 0;
            next.disabled = lastPage === pages.length - 1;
            if (scroll) {
                const delta = pages[lastPage].getBoundingClientRect().top - sheet.getBoundingClientRect().top;
                sheet.scrollTop += delta - bar.parentElement.offsetHeight - 10;
            }
        }
        const watch = new IntersectionObserver(entries => {
            if (watch !== observer) return;
            for (const e of entries) {
                if (e.isIntersecting) {
                    visible.set(+e.target.dataset.page, e.intersectionRect.height);
                    load(+e.target.dataset.page, true);
                }
                else visible.delete(+e.target.dataset.page);
            }
            if (visible.size) selectPage([...visible].sort((a,b) => b[1] - a[1])[0][0]);
        }, {root:sheet, threshold:Array.from({length:21}, (_, i) => i/20)});
        observer = watch;
        let prior = null;
        for (const [index, [width, height]] of data.pages.entries()) {
            select.add(new Option(String(index+1), String(index)));
            const page = document.createElement('img');
            page.className = 'proof-page';
            page.dataset.page = index;
            page.alt = '试卷第 ' + (index+1) + ' 页';
            page.style.aspectRatio = width + ' / ' + height;
            page.decoding = 'async';
            page.onload = () => {
                if (watch === observer && index === lastPage) nearby(index);
            };
            const anchors = data.starts?.[index] || [];
            const carried = prior;
            prior = anchors.at(-1)?.[0] || prior;
            page.onclick = event => {
                const rect = page.getBoundingClientRect();
                const y = (event.clientY - rect.top) / rect.height;
                editTarget = anchors.filter(pair => pair[1] <= y + .01).at(-1)?.[0] || carried;
                lastPage = index;
                change(true);
            };
            page.onerror = () => {
                if (watch !== observer || !page.isConnected) return;
                watch.disconnect();
                status(host, '页面预览已过期，请重新生成。', refresh);
                bar.hidden = true;
            };
            pages.push(page);
            host.append(page);
            watch.observe(page);
        }
        prev.onclick = () => selectPage(lastPage - 1, true);
        loadForPrint = () => pages.forEach((_, i) => load(i, true, true));
        next.onclick = () => selectPage(lastPage + 1, true);
        select.onchange = () => selectPage(Number(select.value), true);
        const position = resume;
        resume = null;
        if (position && !editing) {
            const moved = Math.abs(sheet.scrollTop-position.loading)>1;
            const scroll = sheet.scrollTop;
            host.style.minHeight='';
            selectPage(lastPage);
            sheet.scrollTop = moved ? scroll : position.top;
        } else {
            selectPage(lastPage, lastPage > 0);
        }
    }

    // Word finishes an in-flight print before taking the newest draft. Intermediate keystrokes coalesce.
    async function drain() {
        if (busy || !pending) return;
        busy = true;
        const job = pending;
        pending = null;
        const {sheet, host, token, refresh} = job;
        const active = () => token === requested && sheet === current() && editing === !host;
        try {
            const payload = job.payload();
            const draft = draftKey(payload);
            const res = await requestProof(payload);
            const result = await res.json();
            if (!active()) return;
            if (!res.ok || !result.pages?.length) throw new Error(result.message || '请检查试题排版与配图。');
            measurements.clear();
            for (const item of payload.questions) {
                measurements.set(Number(item.id), {key:imageKey(item), widths:result.image_widths?.[item.id]});
            }
            lastProof = {draft, data:result};
            if (host) show(sheet, host, result, refresh);
            else window.applyPaperProofLayout?.(sheet, result);
        } catch (e) {
            if (host && active()) {
                const badge = document.querySelector('.paper-live-badge');
                if (badge) badge.textContent = '待重新预览';
                status(host, e.message || '请检查本机排版服务。', refresh);
            }
        } finally {
            busy = false;
            if (pending) drain();
        }
    }

    function change(value) {
        if (value === editing) return;
        const sheet = current();
        // The switch is sticky within the sheet, below the action row. Preserve
        // that row's exact visible fraction even while waiting for Word.
        const top = sheet?.scrollTop || 0;
        if (value) {
            warm();
            if (Math.abs(top - printScroll) > 1) {
                editScroll = top;
                if (!editTarget && lastPage > 0) {
                    const page=sheet.querySelector('.proof-page[data-page="'+lastPage+'"]');
                    const rect=page?.getBoundingClientRect();
                    if (rect?.height) {
                        const inset = sheet.querySelector('.print-switch')?.offsetHeight || 60;
                        const y=(sheet.getBoundingClientRect().top+inset-rect.top)/rect.height;
                        const pairs=lastProof?.data.starts?.[lastPage] || [];
                        editTarget=pairs.filter(pair=>pair[1]<=y+.03).at(-1)?.[0] || pairs[0]?.[0];
                    }
                }
            }
            printScroll=top;
            resume=null;
        } else {
            if (Math.abs(top-editScroll)>1) printScroll=top;
            editScroll=top;
            resume={top:printScroll,loading:printScroll};
        }
        editing = value;
        window.renderPaperCanvas();
        const next=current();
        if (next && sheet!==next) {
            if (value) next.scrollTop=editScroll;
            const btn=next.querySelector('.print-switch [aria-pressed=true]');
            btn?.focus?.({preventScroll:true});
        }
    }

    function mount(sheet, payload) {
        const badge = document.querySelector('.paper-live-badge');
        if (badge) badge.textContent = !payload ? '卷面预览' : editing ? '调整排版' : '正在分页';
        if (!payload) {
            if (!window.PaperStore?.cart?.length) resetView();
            return;
        }
        if (lastProof && lastProof.draft !== draftKey(payload())) {
            lastProof = null;
            measurements.clear();
        }
        sheet.querySelectorAll('.print-switch [data-view]').forEach(btn => {
            btn.onclick = () => change(btn.dataset.view === 'edit');
        });
        if (editing) {
            const number = editTarget;
            editTarget = null;
            // Reuse Word's page count and geometry while switching between the
            // two views. Editing continues to refresh the proof in the background.
            if (lastProof) {
                window.applyPaperProofLayout?.(sheet, lastProof.data);
            }
            // Use pauses during editing to prepare the actual PDF. The visible
            // view rechecks the current library and never trusts a stale draft.
            const prepare = () => {
                if (!editing || sheet !== current()) return;
                detach();
                const token = requested;
                timer = setTimeout(() => {
                    if (token !== requested || !sheet.getClientRects().length) return;
                    pending = {sheet, payload, token, host:null};
                    drain();
                }, 900);
            };
            window.scheduleActiveA4Repagination = prepare;
            prepare();
            if (number) requestAnimationFrame(() => {
                const card = sheet.querySelector('[data-print-number="' + number + '"]');
                if (card && sheet===current() && editing) {
                    const inset = sheet.querySelector('.print-switch')?.offsetHeight || 60;
                    sheet.scrollTop += card.getBoundingClientRect().top - sheet.getBoundingClientRect().top - inset;
                    editScroll=sheet.scrollTop;
                }
            });
            return;
        }
        const host = sheet.querySelector('.proof-pages');
        const refresh = (delay = 320) => {
            if (sheet !== current() || editing) return;
            detach();
            const previous = host.querySelector('.proof-page[src]');
            if (badge) badge.textContent = previous ? '正在更新 · 上次预览' : '正在分页';
            sheet.querySelector('.print-paging').hidden = true;
            delete host.dataset.sha256;
            delete host.dataset.pageCount;
            if (previous) host.setAttribute('aria-busy', 'true');
            else status(host, '正在按导出格式排版…');
            const token = requested;
            timer = setTimeout(() => {
                pending = {sheet, host, payload, token, refresh: () => refresh(0)};
                drain();
            }, delay);
        };
        window.scheduleActiveA4Repagination = refresh;
        refresh(0);
        if (resume && sheet.clientHeight) {
            host.style.minHeight=(sheet.clientHeight+resume.top)+'px';
            sheet.scrollTop=resume.top;
            resume.loading=sheet.scrollTop;
        }
    }
    window.PrintProof = {enterWorkspace, warm, prepareCart, mount, detach, toolbar, measuredWidth, get editing() { return editing; }};
})();
