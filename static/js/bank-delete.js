(() => {
    'use strict';
    const byId = id => document.getElementById(id);
    const pageCheck = byId('bankSelectPage'), selectionBar = byId('bankSelectionBar');
    const all = byId('bankSelectResults'), clear = byId('bankClearSelected'), remove = byId('bankDeleteSelected');
    const detailButton = byId('deleteQuestionFromPreviewBtn');
    const selected = new Set(), cards = new Map();
    let bank = true, ready = false, total = 0, filter = '', fetching = null;

    // Keep an explicit set of IDs even after selecting every result. Changing a
    // page or its sort retains this exact set. A new query starts a new set.
    function mark(id, {card, input}) {
        input.checked = selected.has(id);
        input.disabled = !ready || !!fetching;
        card.classList.toggle('bank-checked', input.checked);
    }

    function syncSelection() {
        const locked = !ready || !!fetching;
        let count = 0;
        cards.forEach((entry, id) => {
            if (entry.card) mark(id, entry);
            if (selected.has(id)) count++;
        });
        byId('bankPageSelection').hidden = !bank;
        if (density) density.hidden = !bank;
        pageCheck.disabled = locked || !cards.size;
        pageCheck.checked = !!cards.size && count === cards.size;
        pageCheck.indeterminate = !!count && count < cards.size;
        selectionBar.hidden = !bank || !selected.size;
        byId('bankSelectedCount').textContent = `已选 ${selected.size} 题` +
            (selected.size > count ? ` · 本页 ${count} 题` : '');
        all.textContent = fetching ? '正在选择…' : `全选结果（${total} 题）`;
        all.hidden = selected.size >= total;
        all.disabled = locked;
        remove.disabled = locked || !selected.size;
    }

    // The range anchor belongs to this page and this ordering only.
    let rangeAnchor = null;
    function suspend() {
        rangeAnchor = null;
        fetching?.abort();
        fetching = null;
        ready = false;
        syncSelection();
    }

    function loaded(params, items, count) {
        suspend();
        const criteria = new URLSearchParams(params);
        for (const key of ['page', 'page_size', 'sort']) criteria.delete(key);
        const next = criteria.toString();
        if (next !== filter || !count) selected.clear();
        cards.clear();
        filter = next;
        total = count;
        ready = bank;
        for (const item of items) cards.set(Number(item.id), {seq: item.seq_num, card: null});
        // The editor creates each card just after loading the response.
        syncSelection();
    }

    function bindCard(card, item) {
        const id = Number(item.id);
        const label = document.createElement('label');
        label.className = 'bank-card-select';
        label.onclick = event => event.stopPropagation();
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('aria-label', `选择试题 #${item.seq_num}`);
        input.title = '按住 Shift 连选本页试题';
        let extend = false;
        input.onclick = event => { extend = event.shiftKey; };
        input.onchange = () => {
            const ids = [...cards.keys()];
            const from = extend && cards.has(rangeAnchor) ? ids.indexOf(rangeAnchor) : ids.indexOf(id);
            const to = ids.indexOf(id);
            for (const key of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) {
                if (input.checked) selected.add(key);
                else selected.delete(key);
            }
            if (!extend || rangeAnchor === null) rangeAnchor = id;
            extend = false;
            syncSelection();
        };
        label.append(input);
        card.querySelector('.bank-question-card-header').prepend(label);
        cards.set(id, {card, input, seq: item.seq_num});
        mark(id, cards.get(id));
    }

    const density = byId('bankCompact');
    const list = byId('questionsList');
    if (density) density.onclick = () => {
        const edge = list.getBoundingClientRect().top;
        const anchor = [...list.children].find(el => el.getBoundingClientRect().bottom > edge);
        const previous = anchor?.getBoundingClientRect().top;
        const compact = list.classList.toggle('bank-compact');
        density.setAttribute('aria-pressed', String(compact));
        density.title = compact ? '切换至完整列表' : '切换至精简列表';
        density.firstElementChild.className = compact ? 'fa-solid fa-list' : 'fa-solid fa-file-lines';
        if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - previous;
        if (!compact) window.adaptChoicesGridLayout?.(list);
    };

    pageCheck.onchange = () => {
        rangeAnchor = null;
        for (const id of cards.keys()) {
            if (pageCheck.checked) selected.add(id);
            else selected.delete(id);
        }
        syncSelection();
    };
    clear.onclick = () => {
        rangeAnchor = null;
        fetching?.abort();
        fetching = null;
        selected.clear();
        syncSelection();
    };

    async function request(url, payload, signal) {
        const options = payload ? {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(payload), signal} : {signal};
        const response = await fetch(url, options);
        const data = await response.json();
        if (!response.ok || (payload && data.status !== 'success')) {
            throw new Error(data.detail || data.message || `请求异常（${response.status}）`);
        }
        return data;
    }

    all.onclick = async () => {
        if (!ready || fetching) return;
        const query = new URLSearchParams(filter);
        query.set('for_delete', 'true');
        const current = fetching = new AbortController();
        syncSelection();
        try {
            const {ids} = await request('/api/questions?' + query, null, current.signal);
            if (current !== fetching) return;
            const found = new Set(ids);
            if (!Array.isArray(ids) || found.size !== total ||
                    ids.some(id => !Number.isSafeInteger(id) || id < 1) ||
                    [...cards.keys()].some(id => !found.has(id))) {
                window.showToast('题库内容已变化，请在刷新后重新选择。', 'info');
                selected.clear();
                window.loadQuestions();
                return;
            }
            selected.clear();
            for (const id of ids) selected.add(id);
        } catch (error) {
            if (current === fetching) window.showToast(error.message, 'error');
        } finally {
            if (current === fetching) {
                fetching = null;
                syncSelection();
            }
        }
    };

    // The archive service returns all matches. Lock the actual ID set from this
    // result, independent of the detail panel and of later imports.
    const archiveRowsById = new Map(), checkedPapers = new Set();
    const archiveRowsByEntry = new WeakMap();
    const archiveAll = byId('archiveSelectAll'), archiveBar = byId('archiveSelectionBar');
    const archiveRemove = byId('archiveDeleteSelected'), archiveAnalyze = byId('archiveAnalyzeSelected');
    let archiveFilter = null, archivesReady = false;

    function syncArchives() {
        let questions = 0;
        const disabled = !archivesReady;
        for (const [id, {row, input, count}] of archiveRowsById) {
            const checked = checkedPapers.has(id);
            if (input.checked !== checked) input.checked = checked;
            if (input.disabled !== disabled) input.disabled = disabled;
            row.classList.toggle('archive-checked', checked);
            if (checked) questions += count;
        }
        const size = checkedPapers.size;
        archiveAll.disabled = !archivesReady || !archiveRowsById.size;
        archiveAll.checked = !!size && size === archiveRowsById.size;
        archiveAll.indeterminate = !!size && !archiveAll.checked;
        archiveBar.hidden = !size || !archivesReady;
        archiveRemove.disabled = !size || !archivesReady;
        archiveAnalyze.disabled = !questions || !archivesReady;
        byId('archiveSelectedCount').textContent = `已选 ${size} 份 · 在库 ${questions} 题`;
    }

    function suspendArchives() {
        archivesReady = false;
        syncArchives();
    }

    function archiveRows(papers, params, render) {
        const criteria = new URLSearchParams(params);
        criteria.delete('sort');
        const next = criteria.toString();
        if (next !== archiveFilter) checkedPapers.clear();
        archiveFilter = next;
        archiveRowsById.clear();
        const rows = papers.map(paper => {
            const entry = render(paper);
            const cached = archiveRowsByEntry.get(entry);
            if (cached) {
                archiveRowsById.set(paper.id,cached);
                return cached.row;
            }
            const row = document.createElement('div');
            row.className = 'archive-row';
            const label = document.createElement('label');
            label.className = 'archive-check';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.setAttribute('aria-label', `选择原卷 ${paper.title}`);
            input.onchange = () => {
                if (!archivesReady || archiveRowsById.get(paper.id)?.input !== input) return;
                if (input.checked) checkedPapers.add(paper.id);
                else checkedPapers.delete(paper.id);
                syncArchives();
            };
            label.append(input);
            row.append(label, entry);
            const record = {row, input, count:paper.question_count};
            archiveRowsById.set(paper.id, record);
            archiveRowsByEntry.set(entry,record);
            return row;
        });
        for (const id of checkedPapers) if (!archiveRowsById.has(id)) checkedPapers.delete(id);
        archivesReady = true;
        syncArchives();
        return rows;
    }

    archiveAll.onchange = () => {
        if (!archivesReady) return;
        checkedPapers.clear();
        if (archiveAll.checked) for (const id of archiveRowsById.keys()) checkedPapers.add(id);
        syncArchives();
    };
    byId('archiveClearSelected').onclick = () => { checkedPapers.clear(); syncArchives(); };
    archiveAnalyze.onclick = () => {
        const ids = [...checkedPapers].filter(id => archiveRowsById.get(id)?.count);
        if (archivesReady && ids.length) window.BioAnalysis.compareOriginals(ids);
    };
    archiveRemove.onclick = () => {
        if (archivesReady && checkedPapers.size) open({paper_ids:[...checkedPapers]});
    };

    // Each change to the archive option requires a fresh impact report and token.
    const dialog = byId('bankDeleteDialog'), summary = byId('bankDeleteSummary');
    const archive = byId('bankDeleteArchive'), cancel = byId('bankDeleteCancel');
    const confirm = byId('bankDeleteConfirm'), retry = byId('bankDeleteRetry');
    let target = null, pending = null, approved = null, committing = false;

    function line(text, parent = summary, element = 'p') {
        const node = document.createElement(element);
        node.textContent = text;
        parent.append(node);
        return node;
    }

    function impact(data) {
        const ids = new Set(data.ids);
        const basketCount = window.PaperStore.cart.filter(q => ids.has(Number(q.id))).length;
        const title = data.archive_title || target.title;
        summary.replaceChildren();
        if (title) line(title, summary, 'strong');
        const emptyArchive = data.delete_archive && data.count === 0;
        const archives = data.archives || [];
        byId('bankDeleteArchiveOption').hidden = !(target.paper_id || target.paper_ids) || emptyArchive;
        if (archives.length > 1) {
            const details = line('', summary, 'details');
            details.open = archives.length <= 5;
            line(`已选 ${archives.length} 份原卷 · 在库 ${data.count} 题`, details, 'summary');
            const list = line('', details, 'ul');
            for (const paper of archives) {
                const row = line('', list, 'li');
                line(paper.title, row, 'span');
                line(`${paper.year ? paper.year + ' 年 · ' : ''}${paper.count} 题`, row, 'span');
            }
        }
        if (emptyArchive) line(`删除 ${archives.length || 1} 份原卷档案及导入快照。`);
        else line(`从题库删除 ${data.count} 道题。` + (basketCount ? `试题篮将同步移除 ${basketCount} 道题。` : ''));
        if (data.delete_archive) {
            if (!emptyArchive) line('原卷档案与导入快照将一并删除。');
        } else if (target.paper_id || target.paper_ids || data.source_count) {
            line(`保留 ${data.source_count || 1} 份原卷档案及快照，仍可下载原卷。`);
        }
        if (data.group_count) {
            const complete = data.group_count - data.partial_group_count;
            if (complete) line(`整组删除 ${complete} 个题组及其共用材料。`);
            if (data.partial_group_count) line(`${data.partial_group_count} 个题组仅删除所选小题，保留其余小题和共用材料。`);
        }
        if (data.affected_paper_count) {
            line(`${data.affected_paper_count} 份已组试卷将移除相关试题并重算总分。`, summary, 'strong');
            const list = line('', summary, 'ul');
            for (const paper of data.affected_papers) {
                const row = line('', list, 'li');
                line(paper.title || `试卷 #${paper.id}`, row, 'span');
                line(`移除 ${paper.removed} 题 · 剩余 ${paper.remaining} 题`, row, 'span');
            }
        } else line('涉及已组试卷 0 份。');
        line(emptyArchive ? '确认后将永久删除所选原卷档案。' : '确认后将永久删除所选试题。', summary, 'strong');
    }

    function reportError(error) {
        approved = null;
        confirm.disabled = true;
        confirm.textContent = '确认删除';
        summary.textContent = error.message;
        retry.hidden = false;
    }

    async function preview() {
        pending?.abort();
        const current = pending = new AbortController();
        const body = target.ids ? {ids: target.ids} : {
            ...(target.paper_ids ? {paper_ids:target.paper_ids} : {paper_id:target.paper_id}),
            delete_archive:archive.checked,
        };
        approved = null;
        confirm.disabled = true;
        confirm.textContent = '确认删除';
        retry.hidden = true;
        summary.textContent = '正在核对试题、题组和已组试卷…';
        try {
            const data = await request('/api/questions/delete/preview', body, current.signal);
            if (current !== pending) return;
            const actual = new Set(data.ids);
            const papers = new Set(data.archives?.map(p => p.id));
            if (!data.token || !Array.isArray(data.ids) || actual.size !== data.count ||
                    !!body.delete_archive !== data.delete_archive ||
                    (body.paper_ids && (papers.size !== body.paper_ids.length ||
                        body.paper_ids.some(id => !papers.has(id)) ||
                        data.archives.reduce((n, p) => n + p.count, 0) !== data.count)) ||
                    (body.ids && (actual.size !== body.ids.length || body.ids.some(id => !actual.has(id))))) {
                throw new Error('题库内容已变化，请重新核对选择范围。');
            }
            impact(data);
            confirm.textContent = data.delete_archive ?
                (data.count ? `删除档案及 ${data.count} 题` : '删除原卷档案') : `确认删除 ${data.count} 题`;
            if (data.delete_archive && papers.size > 1) {
                confirm.textContent = `删除 ${papers.size} 份档案` + (data.count ? `及 ${data.count} 题` : '');
            }
            approved = {...body, token: data.token};
            confirm.disabled = !data.count && !data.delete_archive;
        } catch (error) {
            if (current === pending) reportError(error);
        } finally {
            if (current === pending) pending = null;
        }
    }

    function open(next) {
        if (dialog.open || committing || window.blockEditorSessionChangeWhileSaving?.()) return;
        window.checkAndSwitch(() => {
            if (dialog.open || committing) return;
            target = next;
            byId('bankDeleteTitle').textContent = next.paper_ids?.length > 1 ? '确认批量删除原卷' :
                next.paper_id || next.paper_ids ? '核对整卷删除范围' :
                next.ids.length === 1 ? '确认删除试题' : '确认批量删除';
            byId('bankDeleteArchiveOption').hidden = !!next.ids;
            archive.checked = !next.ids;
            dialog.showModal();
            cancel.focus();
            preview();
        });
    }

    function close() {
        if (committing) return;
        pending?.abort();
        pending = target = approved = null;
        dialog.close();
    }

    function refresh(data) {
        const ids = data.ids;
        for (const id of ids) selected.delete(id);
        syncSelection();
        window.removeDeletedPaperQuestions(ids);
        const {questionId, draftId} = window.EditorState;
        if (ids.includes(Number(questionId))) {
            window.startNewQuestionWithoutPrompt();
            window.closeBankDetail();
        } else if (ids.length && questionId && !draftId && !window.isEditorModified()) {
            // Deletions can renumber the remaining questions and update their links.
            window.selectQuestion({id: questionId}, {silent: true});
        }
        window.refreshRelatedDropdown(undefined, {refreshAfterDelete: true});
        window.refreshLibraryTransferViews();
        window.BioAnalysis.refreshUsage();
        if (document.body.dataset.workspace === 'originals') window.BioBank.loadPapers();
    }

    confirm.onclick = async () => {
        if (!approved || committing || confirm.disabled || !dialog.open) return;
        committing = true;
        cancel.disabled = archive.disabled = confirm.disabled = true;
        confirm.textContent = '正在删除…';
        let data;
        try {
            data = await request('/api/questions/delete/confirm', approved);
        } catch (error) {
            reportError(error);
            return;
        } finally {
            committing = false;
            cancel.disabled = archive.disabled = false;
        }
        if (approved.paper_ids || approved.paper_id) {
            for (const id of approved.paper_ids || [approved.paper_id]) checkedPapers.delete(id);
            suspendArchives();
        }
        close();
        try {
            refresh(data);
            window.showToast(data.message || `已删除 ${data.count} 题`);
        } catch (error) {
            console.error('刷新删除后的题库视图时出错', error);
            window.showToast('已完成删除，请刷新页面同步最新题库。', 'info');
        }
    };
    archive.onchange = retry.onclick = preview;
    cancel.onclick = close;
    dialog.onkeydown = event => event.stopPropagation();
    dialog.oncancel = event => {
        event.preventDefault();
        close();
    };

    function single(id) {
        id = Number(id);
        const seq = cards.get(id)?.seq ?? (id === Number(window.EditorState.questionId) ? window.EditorState.seqNum : null);
        open({ids: [id], title: seq ? `试题 #${seq}` : ''});
    }

    remove.onclick = () => {
        if (ready && !fetching && selected.size) {
            if (selected.size === 1) single([...selected][0]);
            else open({ids: [...selected]});
        }
    };
    window.BankDelete = {
        single, suspend, loaded, bindCard, suspendArchives, archiveRows,
        selectedQuestions:()=>ready&&!fetching?[...selected]:[],
        archive: (paper_id, title) => open({paper_id, title}),
        detail(id) {
            detailButton.hidden = !id;
            detailButton.onclick = id ? () => single(id) : null;
        },
        tab(tab) {
            bank = tab === 'bank';
            suspend();
        }
    };
})();
