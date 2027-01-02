/* Substitute a paper question in place, or edit the shared bank record. */
(function () {
    'use strict';

    const topics = item => [item.primary, ...item.secondary].filter(Boolean);
    const reasons = ['同主考点', '考点交集', '同专题', '同学科', '其他学科'];

    function rankCandidates(origin, items, cart, catalog) {
        const ids = new Set(cart.map(item => item.id));
        const tags = new Set(topics(origin));
        const section = catalog.get(origin.primary)?.section;
        const subject = origin.primary.split('.')[0];
        return items.filter(q => q.id !== origin.id && !ids.has(q.id)).map(q => {
            const shared = topics(q).filter(code => tags.has(code));
            const primary = catalog.get(q.primary);
            const rank = origin.primary && q.primary === origin.primary ? 0
                : shared.length ? 1
                : section && primary?.section === section ? 2
                : subject && q.primary.startsWith(subject + '.') ? 3 : 4;
            const sameType = q.question_type === origin.question_type;
            const sameLevel = q.difficulty === origin.difficulty && q.difficulty !== 'unrated';
            const originLabel = typeof window==='undefined' ? q.source : window.BioSources.labelsForSearch(q);
            const text = [q.excerpt, q.year, q.number, originLabel, ...topics(q).map(code => catalog.get(code)?.title)]
                .join(' ').toLowerCase();
            return {q, rank, sameType, sameLevel, shared, text};
        }).sort((a, b) => a.rank - b.rank || b.sameType - a.sameType ||
            b.shared.length - a.shared.length || b.sameLevel - a.sameLevel || a.q.seq_num - b.q.seq_num);
    }

    // Search the entire ranked pool before limiting DOM work to the next batch.
    function filterCandidates(matches, value, scope, kind, level, sourceMatches) {
        const keyword = value.trim().toLowerCase();
        const number = keyword.startsWith('#') ? keyword.slice(1) : null;
        return matches.filter(({q, rank, sameType, sameLevel, text}) =>
            rank <= scope && (!kind || sameType) && (!level || sameLevel) &&
            (!keyword || (number !== null ? String(q.seq_num) === number : text.includes(keyword))) &&
            sourceMatches(q));
    }

    function candidateBatch(filtered, offset) {
        return filtered.slice(offset, offset + 60);
    }

    function node(tag, text, className) {
        const element = document.createElement(tag);
        if (text) element.textContent = text;
        if (className) element.className = className;
        return element;
    }

    async function get(url, signal) {
        const response = await fetch(url, {cache:'no-store', signal});
        if (!response.ok) throw Error(`读取失败（HTTP ${response.status}），请重试。`);
        return response.json();
    }

    function replace(id) {
        const store = window.PaperStore;
        if (!window.isInCart(id) || document.getElementById('paperChoiceDialog')) return;
        const dialog = node('dialog');
        dialog.id = 'paperChoiceDialog';
        dialog.setAttribute('aria-labelledby', 'pcTitle');
        dialog.innerHTML = `
            <header>
                <div><h2 id="pcTitle">换题</h2><p id="pcCurrent"></p></div>
                <button type="button" id="pcClose" aria-label="关闭换题窗口"><i class="fa-solid fa-xmark"></i></button>
            </header>
            <section class="pc-tools">
                <input id="pcFilter" type="search" placeholder="题干、知识点、年份或 #题号" aria-label="搜索候选试题" autofocus>
                <select id="pcScope" aria-label="匹配范围">
                    <option value="4">全部候选</option><option value="0">同主考点</option>
                    <option value="1">有共同考点</option><option value="2">共同考点或同专题</option>
                </select>
                <label><input id="pcKind" type="checkbox">同题型</label>
                <label><input id="pcDifficulty" type="checkbox">同难度</label>
                <div id="pcSources"></div>
            </section>
            <section class="pc-body">
                <div id="pcList" aria-label="换题候选"></div>
                <article id="pcPreview" aria-label="候选题预览"></article>
            </section>
            <footer>
                <p id="pcStatus" role="status">正在匹配题库…</p>
                <button id="pcCancel" type="button">取消</button>
                <button id="pcApply" type="button" disabled>确认换题</button>
            </footer>`;
        const byId = name => dialog.querySelector('#pc' + name);
        const list = byId('List'), preview = byId('Preview'), apply = byId('Apply');
        const status = byId('Status'), filter = byId('Filter'), scope = byId('Scope'), kind = byId('Kind');
        const controller = new AbortController();
        let detailRequest, detail, catalog, matches, origin, selectedRow, sourcePicker;
        const level = byId('Difficulty');
        const title = code => catalog.get(code)?.title || code || '待标注';
        const info = q => [`#${q.seq_num}`, q.year && `${q.year} 年`, q.number && `原题号 ${q.number}`,
            getTypeText(q.question_type), getEstimatedDifficultyText(q.difficulty), q.group && '组题', q.visual && '图表题']
            .filter(Boolean).join(' · ');

        function resetPreview() {
            detailRequest?.abort();
            detail = null;
            apply.disabled = true;
            preview.replaceChildren();
            if (selectedRow) selectedRow.setAttribute('aria-pressed', 'false');
            selectedRow = null;
        }

        async function select(match, button) {
            resetPreview();
            selectedRow = button;
            button.setAttribute('aria-pressed', 'true');
            const {q, shared} = match;
            const request = new AbortController();
            detailRequest = request;
            preview.textContent = '正在读取试题…';
            preview.scrollTop = 0;
            try {
                const question = await get(`/api/questions/${q.id}`, request.signal);
                if (request.signal.aborted) return;
                if (question.id !== q.id || !question.content?.trim()) throw Error('请重新打开换题窗口刷新候选。');
                preview.replaceChildren(node('strong', info(q)), node('p', window.BioSources.label(q), 'pc-source'));
                const tags = node('div', '', 'pc-topics');
                for (const code of topics(q)) {
                    tags.append(window.BioBank.topicBadge(title(code), code === q.primary ? 'primary' : 'secondary', {
                        match: shared.includes(code) ? '与当前试题共有' : ''
                    }));
                }
                preview.append(tags);
                const render = text => {
                    const content = node('div', '', 'preview-box');
                    preview.append(content);
                    window.renderQuestionPreviewContent(content, text, {includeImages:true, imageLayouts:question.image_layouts});
                };
                if (question.bio_group?.material) {
                    preview.append(node('h3', '共用材料'));
                    render(question.bio_group.material);
                    preview.append(node('h3', '小题'));
                }
                render(window.BioBank.withoutGroupMaterial(question));
                detail = question;
                const from = window.paperGroupSize(id), to = window.paperGroupSize(q.id);
                apply.textContent = from + to === 2 ? '确认换题' : '替换 ' + from + ' 题为 ' + to + ' 题';
                apply.disabled = false;
            } catch (error) {
                if (!request.signal.aborted) preview.textContent = error.message;
            }
        }

        let filtered = [];
        function appendBatch() {
            const batch = candidateBatch(filtered, list.childElementCount);
            if (!batch.length) return;
            const fragment = document.createDocumentFragment();
            for (const match of batch) {
                const {q, rank} = match;
                const button = node('button');
                button.type = 'button';
                button.setAttribute('aria-pressed', 'false');
                button.append(node('strong', `${reasons[rank]} · ${title(q.primary)}`),
                    node('small', info(q)), node('span', q.excerpt || '查看图文题干'));
                button.onclick = () => select(match, button);
                fragment.append(button);
            }
            list.append(fragment);
        }
        // Append below existing nodes so the active preview, focus and scroll anchor survive.
        list.addEventListener('scroll', () => {
            if (list.childElementCount < filtered.length &&
                list.scrollTop + list.clientHeight * 2 >= list.scrollHeight) appendBatch();
        }, {passive:true});
        list.addEventListener('focusin', event => {
            if (event.target === list.lastElementChild) appendBatch();
        });
        list.addEventListener('keydown', event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const row = event.target.closest('button');
            if (!row) return;
            event.preventDefault();
            if (event.key === 'ArrowDown' && !row.nextElementSibling) appendBatch();
            const next = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
            next?.focus();
        });

        function refresh() {
            if (!matches) return;
            filtered = filterCandidates(matches, filter.value, Number(scope.value),
                kind.checked, level.checked, sourcePicker.matches);
            resetPreview();
            list.replaceChildren();
            list.scrollTop = 0;
            status.textContent = `${filtered.length} 道候选试题`;
            if (!filtered.length) {
                preview.textContent = matches.length ? '匹配 0 题' : '全部试题已加入试题篮';
                return;
            }
            appendBatch();
            select(filtered[0], list.firstElementChild);
        }

        byId('Close').onclick = byId('Cancel').onclick = () => dialog.close();
        dialog.onclose = () => {
            controller.abort();
            detailRequest?.abort();
            dialog.remove();
        };
        apply.onclick = () => {
            if (!detail) return;
            if (!window.replacePaperCartItem(id, detail)) {
                status.textContent = '试题篮已更新，请重新换题。';
                apply.disabled = true;
                return;
            }
            dialog.close();
            window.showToast(window.paperGroupSize(id) + window.paperGroupSize(detail.id) > 2
                ? '已整组换题，使用新题原分值' : '已换题，沿用原分值', 'success');
        };
        filter.oninput = scope.onchange = kind.onchange = level.onchange = refresh;
        document.body.append(dialog);
        dialog.showModal();
        Promise.all([get('/api/bio/selection/pool', controller.signal), window.BioBank.getTaxonomy()])
            .then(([data, tree]) => {
                if (!dialog.open) return;
                origin = data.items.find(item => item.id === id);
                if (!origin) throw Error('试题已更新，请刷新试题篮。');
                sourcePicker = window.BioSources.mount(byId('Sources'), {
                    sources:data.source_catalog ?? [...new Set(data.items.map(q=>q.source).filter(Boolean))],onChange:refresh
                });
                kind.checked = origin.question_type === 'experimental';
                level.disabled = origin.difficulty === 'unrated';
                catalog = new Map(tree.disciplines.flatMap(d => d.topics.map(t => [t.id, t])));
                byId('Current').textContent = '当前 ' + info(origin);
                if (origin.primary) byId('Current').append(window.BioBank.topicBadge(title(origin.primary), 'primary'));
                matches = rankCandidates(origin, data.items, store.cart, catalog);
                refresh();
            }).catch(error => {
                if (dialog.open) status.textContent = error.message;
            });
    }

    function edit(id) {
        checkAndSwitch(async () => {
            const selected = await selectQuestion({id}, {silent:true});
            if (selected?.id !== id || window.PaperStore.activeWorkspace !== 'paper') return;
            window.selectWorkspace('bank', '题目管理');
            window.clearBankFilters?.({}, '', '', id);
            const modal = document.getElementById('editorSection');
            modal.dataset.fromPaper = String(id);
            document.getElementById('editorTitle').textContent = `编辑试题 #${selected.seq_num ?? id}`;
            updateQuestionSaveButtonState();
            openQuestionEditorModal();
        });
    }

    async function saveEditor() {
        const modal = document.getElementById('editorSection');
        const from = modal.dataset.fromPaper;
        const saved = await saveQuestion();
        if (saved && from && modal.dataset.fromPaper === from && !isEditorModified()) closeQuestionEditorModal();
    }

    function returnAfterEdit(modal) {
        delete modal.dataset.fromPaper;
        document.getElementById('editorTitle').textContent = '编辑试题';
        updateQuestionSaveButtonState();
        if (!window.Campus?.back('paper')) window.selectWorkspace('paper', '选题组卷');
    }

    if (typeof document === 'undefined') { module.exports = {rankCandidates, filterCandidates, candidateBatch}; return; }
    window.PaperChoices = {replace, edit, saveEditor, returnAfterEdit};
})();
