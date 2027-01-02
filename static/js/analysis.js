(function analysis(){
    'use strict';
    const el = id => document.getElementById(id);
    const make = (tag, text, cls) => {
        const item = document.createElement(tag);
        if (cls) item.className = cls;
        if (text != null) item.textContent = text;
        return item;
    };
    function action(text, listener, cls = 'studio-link') {
        const button = make('button', text, cls);
        button.type = 'button';
        button.addEventListener('click', listener);
        return button;
    }
    async function read(url, options) {
        const response = await fetch(url, options);
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || '读取失败，请重试');
        return data;
    }

    const levelNames = ['全部', '学科', '专题', '知识点'];
    const fmt = value => Number(value.toFixed(2)).toLocaleString('zh-CN');
    const percentage = value => value === null ? '—' : `${value.toFixed(1)}%`;
    const compareCodes = new Intl.Collator('zh-CN', {numeric: true});
    const names = new Map();
    const descriptions = new Map();
    const topicSearch = new Map();
    const words = text => String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    let catalogueRequest;
    function catalogue() {
        if (!catalogueRequest) {
            const source = window.BioBank?.taxonomyData?.() ?? read('/api/bio/taxonomy');
            catalogueRequest = source.then(data => {
                for (const subject of data.disciplines) {
                    for (const node of [subject, ...subject.sections, ...subject.topics]) {
                        names.set(node.id, node.title);
                        if (node.scope) descriptions.set(node.id, node.scope + ' ' + node.requirement);
                    }
                    for (const topic of subject.topics) {
                        topicSearch.set(topic.id, [subject.title, names.get(topic.section), topic.title,
                            ...(topic.aliases || []), topic.scope, topic.requirement].filter(Boolean).map(words));
                    }
                    el('anDiscipline').add(new Option(subject.title, subject.id));
                }
                return data.disciplines;
            }).catch(error => { catalogueRequest = null; throw error; });
        }
        return catalogueRequest;
    }

    let papers = [], picker = null, matching = [];
    let selected = null;
    let requestedKey;
    let chooseOriginals = false;
    let generation = 0;
    let coverage = {};
    let csvRows = [];
    let focus = null, returnView = null;
    let graph = 'trend';
    let dimension = 'papers';
    function label(paper) {
        if (paper.kind === 'cart') return '当前试题篮';
        if (/^(source|saved):/.test(paper.key)) return paper.title+' · '+window.Campus.paperCode(paper.key);
        return paper.title;
    }
    function shortLabel(paper) {
        if (paper.kind === 'source' && paper.year && selected.filter(p => p.year === paper.year).length === 1) {
            return `${paper.year} 年原卷`;
        }
        return label(paper);
    }
    function openPaper(key) {
        chooseOriginals = false;
        requestedKey = key;
        window.selectWorkspace('analysis', '考点分析');
    }
    async function show() {
        const revision = ++generation;
        clearTimeout(searchTimer);
        bodyRequest?.abort();
        if (chooseOriginals || requestedKey) { resetQuestions(); questionMode = false; }
        el('anStatus').textContent = '正在读取试卷…';
        el('anReport').hidden = true;
        el('anExport').disabled = true;
        try {
            const [data] = await Promise.all([read('/api/bio/analysis/papers'), catalogue(), window.Campus.refresh(false,false).catch(()=>{})]);
            if (revision !== generation) return;
            papers = data.papers;
            for (const p of papers) if (p.kind==='source' && window.BioSources?.corrected) p.title=BioSources.corrected(p.title);
            const cart = window.PaperStore?.cart || [];
            if (cart.length) papers.push({key: 'cart', kind: 'cart', title: '当前试题篮', count: cart.length});
            if (chooseOriginals) {
                const wanted = new Set(chooseOriginals);
                selected = papers.filter(p => wanted.has(p.key) && p.count);
                if (selected.length > 30) {
                    selected = selected.slice(-30);
                    showToast('已选中筛选结果中最近的 30 份试卷。', 'info');
                }
                requestedKey = null;
                el('anKeyword').value = '';
                el('anDiscipline').value = '';
            } else if (requestedKey) {
                selected = papers.filter(paper => paper.key === requestedKey && paper.count);
                requestedKey = null;
                el('anKeyword').value = '';
                el('anDiscipline').value = '';
            } else if (selected) {
                selected = papers.filter(paper => paper.count && selected.some(entry => entry.key === paper.key));
            } else {
                selected = papers.filter(paper => paper.kind === 'source' && paper.count).slice(-5);
                if (!selected.length) selected = papers.filter(paper => paper.count).slice(-1);
            }
            el('anSearch').value = returnView?.search||'';
            el('anSearch').placeholder = '卷名、卷号、来源或年份';
            if (window.BioSources?.paperFilter) {
                let filters = el('anPaperFilters');
                if (!filters) {
                    filters = make('div');
                    filters.id = 'anPaperFilters';
                    el('anAvailable').before(filters);
                }
                picker = BioSources.paperFilter(filters, {papers, search:el('anSearch'), onChange:renderChoices, state:returnView?.filters});
            }
            togglePicker(returnView?.picker??!selected.length);
            chooseOriginals = false;
            renderChoices();
            await loadCoverage();
        } catch (error) {
            if (revision === generation) el('anStatus').textContent = error.message;
        }
    }
    function togglePicker(open) {
        el('anPicker').hidden = !open;
        el('anChoose').setAttribute('aria-expanded', String(open));
        el('anChoose').textContent = open ? '收起选卷' : '选择试卷';
    }
    const choiceRows = new WeakMap();
    const groupHeadings = [['source','原卷'],['saved','我的试卷'],['cart','当前试题篮']]
        .map(([type,title])=>[type,make('h3',title)]);
    function choiceRow(paper) {
        if (!choiceRows.has(paper)) {
            const item = make('label');
            const check = make('input');
            check.type = 'checkbox';
            check.disabled = !paper.count;
            check.onchange = () => {
                if (check.checked && selected.length >= 30) {
                    check.checked = false;
                    return showToast('每次可选择 30 份试卷', 'info');
                }
                selected = papers.filter(p => p === paper ? check.checked : selected.includes(p));
                loadCoverage();
            };
            const name = make('span', label(paper));
            name.title = name.textContent;
            const meta = make('small');
            item.append(check, name, meta);
            choiceRows.set(paper,{item,check,meta});
        }
        const {item,check,meta} = choiceRows.get(paper);
        check.checked = selected.includes(paper);
        const summary = picker?.summary(paper) || `${paper.count} 题`;
        if (meta.textContent !== summary) meta.textContent = summary;
        return item;
    }
    function renderChoices() {
        const query = el('anSearch').value.trim().toLowerCase();
        const list = el('anAvailable');
        const rows = [];
        const visible = picker?.filter() || papers.filter(paper =>
                `${label(paper)} ${paper.year || ''}`.toLowerCase().includes(query));
        matching = visible.filter(p=>p.count);
        el('anOriginals').textContent = matching.length>30 ?
            (picker?.snapshot().sort ? '选中前 30 份' : '选中最近 30 份') : '全选结果（'+matching.length+'）';
        el('anOriginals').disabled = !matching.length;
        for (const [type, heading] of groupHeadings) {
            const inGroup = visible.filter(paper=>paper.kind===type);
            if (!inGroup.length) continue;
            rows.push(heading);
            for (const paper of inGroup) rows.push(choiceRow(paper));
        }
        if (!rows.length) rows.push(make('p', '当前条件下有 0 份试卷'));
        if (list.childElementCount !== rows.length || rows.some((row,i)=>row !== list.children[i])) {
            list.replaceChildren(...rows);
        }
    }
    const expandSelection = el('anExpandSelection');
    function setExpanded(open) {
        const list = el('anSelected');
        const canFold = selected.length > 3;
        expandSelection.hidden = !canFold;
        expandSelection.setAttribute('aria-expanded', String(canFold && open));
        expandSelection.textContent = open ? '收起' : '展开全部';
        list.dataset.expanded = String(canFold && open);
        if (!open) list.scrollTop = 0;
    }
    expandSelection.onclick = () => setExpanded(el('anSelected').dataset.expanded !== 'true');
    async function loadCoverage() {
        const revision = ++generation;
        window.Campus?.analysisLinks(selected.map(p=>p.key));
        if (searchTimer) clearTimeout(searchTimer);
        bodyRequest?.abort();
        if (!returnView) questionFilter.page = 0;
        el('anClear').hidden = el('anClear').disabled = !selected.length;
        el('anSelectedCount').textContent = `已选 ${selected.length} 份`;
        el('anSelected').replaceChildren(...selected.map((paper,index) => {
            const chip = action('', () => {
                selected = selected.filter(p => p !== paper);
                renderChoices();
                loadCoverage();
            }, 'an-chip');
            const prefix = selected.length > 1 ? `卷${index+1} · ` : '';
            chip.append(make('span',prefix+label(paper)),make('span','×'));
            chip.title = `移除 ${label(paper)}`;
            chip.setAttribute('aria-label',chip.title);
            return chip;
        }));
        setExpanded(el('anSelected').dataset.expanded === 'true');
        // Retain the report's geometry until the replacement is ready.
        // Collapsing it midway through a pick clamps the entire page's scroll.
        el('anReport').setAttribute('aria-busy', selected.length ? 'true' : 'false');
        el('anExport').disabled = true;
        if (!selected.length) {
            el('anReport').hidden = true;
            returnView=null;
            togglePicker(true);
            el('anStatus').textContent = '';
            return;
        }
        focus = returnView?.focus||null;
        returnView=null;
        el('anStatus').textContent = '统计中…';
        const parameters = {paper: [], cart: []};
        const scores = new Map();
        for (const paper of selected) {
            if (paper.kind === 'cart') {
                for (const item of window.paperItemsInPrintOrder?.() || window.PaperStore.cart) {
                    parameters.cart.push(item.id);
                    scores.set(Number(item.id), Number(item.score));
                }
            } else parameters.paper.push(paper.key);
        }
        try {
            const data = await read('/api/bio/analysis/coverage', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(parameters)
            });
            if (revision !== generation) return;
            coverage = data.papers;
            for (const row of coverage.cart || []) row.score = scores.get(row.id);
            el('anStatus').textContent = '';
            el('anReport').setAttribute('aria-busy','false');
            el('anReport').hidden = false;
            buildQuestionIndex();
            render();
        } catch (error) {
            if (revision === generation) {
                el('anReport').hidden = true;
                el('anReport').setAttribute('aria-busy','false');
                el('anStatus').textContent = error.message;
            }
        }
    }
    function aggregate(paper, depth, role, metric, discipline) {
        const rows = coverage[paper.key] || [];
        const values = new Map();
        let points = 0;
        let scored = 0;
        for (const original of rows) {
            const row = {...original, paper};
            const amount = metric === 'score' ? row.score ?? 0 : 1;
            if (Number.isFinite(row.score)) {
                scored++;
                points += row.score;
            }
            // A single subquestion contributes at most once to each parent node.
            const codes = new Set(row.topics.filter(topic => role === 'all' || topic.role === role)
                .map(topic => topic.id.split('.').slice(0, depth).join('.')));
            if (role === 'primary' && !codes.size) codes.add('pending');
            for (const code of codes) {
                if (discipline && code.split('.')[0] !== discipline) continue;
                if (!values.has(code)) values.set(code, {amount: 0, questions: []});
                const entry = values.get(code);
                entry.amount += amount;
                entry.questions.push(row);
            }
        }
        return {paper, values, rows, points, scored, total: metric === 'score' ? points : rows.length};
    }
    function render() {
        if (el('anReport').hidden || !selected?.length) return;
        el('anStatistics').hidden = questionMode;
        el('anQuestionPanel').hidden = !questionMode;
        el('anStatsTab').setAttribute('aria-pressed', String(!questionMode));
        el('anQuestionsTab').setAttribute('aria-pressed', String(questionMode));
        el('anExport').replaceChildren(make('i','','fa-solid fa-download'),make('span',questionMode?'导出筛题清单':'导出分析'));
        if (questionMode) return renderQuestions();
        const depth = Number(el('anLevel').value);
        const metric = el('anMetric').value;
        const role = el('anRole').value;
        const unit = metric === 'score' ? '分' : '题';
        const query = el('anKeyword').value.trim().normalize('NFKC').toLowerCase();
        const sets = selected.map(paper => aggregate(paper, depth, role, metric, el('anDiscipline').value));
        const multi = sets.length > 1;
        const nodes = new Set(sets.flatMap(set => [...set.values.keys()]));
        const rows = [];
        for (const code of nodes) {
            const title = names.get(code) || '待复核';
            const parents = code.split('.').slice(0, -1).map((_, i) => names.get(code.split('.').slice(0, i + 1).join('.')));
            if (query && ![code, title, descriptions.get(code), ...parents].join(' ').normalize('NFKC').toLowerCase().includes(query)) continue;
            const cells = sets.map(set => {
                const entry = set.values.get(code) || {amount: 0, questions: []};
                const missing = metric === 'score' && entry.questions.length && !entry.questions.some(q => Number.isFinite(q.score));
                return {...entry, share: set.total > 0 && !missing ? entry.amount / set.total * 100 : null};
            });
            const delta = cells[0].share === null || cells.at(-1).share === null ? null : cells.at(-1).share - cells[0].share;
            rows.push({code, title, cells, delta, sum: cells.reduce((sum, cell) => sum + cell.amount, 0)});
        }
        if (!multi && ['delta', 'decline'].includes(el('anSort').value)) el('anSort').value = 'amount';
        const sort = el('anSort').value;
        rows.sort((a, b) => {
            if (sort === 'amount') return b.sum - a.sum || compareCodes.compare(a.code, b.code);
            if (multi && (sort === 'delta' || sort === 'decline')) {
                if (a.delta === null || b.delta === null) return Number(a.delta === null) - Number(b.delta === null);
                return (b.delta - a.delta) * (sort === 'delta' ? 1 : -1);
            }
            return compareCodes.compare(a.code, b.code);
        });
        el('anSort').querySelectorAll('option').forEach(option => {
            option.disabled = !multi && ['delta', 'decline'].includes(option.value);
        });
        el('anTotals').replaceChildren(...sets.map(({paper, rows, values, points, scored}) => {
            const card = make('article');
            card.append(make('span', label(paper)), make('strong', `${rows.length} 题 · ${fmt(points)} 分`),
                make('small', `${values.size - Number(values.has('pending'))} 个${levelNames[depth]}${rows.length === scored ? '' : ` · ${rows.length - scored} 题待定分`}`));
            return card;
        }));
        const model = {sets, rows, depth, metric, unit, multi};
        renderCharts(model);
        const split = dimension !== 'papers';
        const columns = split ? breakdown(dimension, rows.flatMap(r => r.cells.flatMap(c => c.questions))) : [];
        el('anTableTitle').textContent = levelNames[depth] + (split ? '交叉统计' : multi ? '分布与变化' : '分布');
        const header = make('tr');
        header.append(make('th', levelNames[depth]));
        if (split) {
            header.append(make('th', '合计'), ...columns.map(col => make('th', col.title)));
        } else for (const set of sets) {
            const cell = make('th', shortLabel(set.paper));
            cell.dataset.viz = set.paper.title;
            header.append(cell);
        }
        if (multi && !split) header.append(make('th', '出现卷数'), make('th', '占比趋势'), make('th', '首末变化（百分点）'));
        const head = make('thead');
        head.append(header);
        const body = make('tbody');
        const titles = split ? columns.map(col => col.title) : sets.map(set => label(set.paper));
        csvRows = [['目录编号', levelNames[depth], '合计（' + unit + '）', ...titles.flatMap(title => [
            title + '（' + unit + '）', title + '占比', title + '题号']), ...(multi && !split ? ['出现卷数', '首末变化（百分点）'] : [])]];
        const commonPeak = Math.max(0.01,...rows.map(row => Math.max(0,...row.cells.map(c => c.share||0))));
        for (const row of rows) {
            const tr = make('tr');
            const th = make('th');
            th.scope = 'row';
            const code = make('small', row.code === 'pending' ? '' : row.code);
            if (descriptions.has(row.code)) code.title = descriptions.get(row.code);
            const item = action(row.title, () => {focus = row.code; renderCharts(model); el('anGraphs').scrollIntoView({block:'nearest'});}, 'an-row-title');
            item.dataset.viz = row.title;
            item.dataset.stat = fmt(row.sum)+' '+unit;
            th.append(item, code);
            tr.append(th);
            const questions = row.cells.flatMap(c => c.questions);
            const occurrences = row.cells.filter(cell => cell.questions.length).length;
            if (split) tr.append(make('td', fmt(row.sum) + ' ' + unit));
            const cells = split ? splitCells(questions, columns, metric, row.code) : row.cells;
            cells.forEach((cell, position) => {
                const td = make('td');
                const bar = action('', () => showQuestions(split ? null : sets[position].paper,
                    row.title + (split ? ' · ' + columns[position].title : ''), cell.questions), 'an-bar');
                bar.disabled = !cell.questions.length;
                bar.dataset.viz = row.title;
                bar.dataset.note = split ? titles[position] : sets[position].paper.title;
                const amount = cell.questions.length && metric === 'score' && !cell.questions.some(q => Number.isFinite(q.score))
                    ? '待定分' : fmt(cell.amount) + ' ' + unit;
                bar.dataset.stat = cell.share == null ? amount : amount + ' · ' + percentage(cell.share);
                if (cell.share > 0) td.style.setProperty('--an-heat', Math.min(30, 4 + Math.sqrt(cell.share) * 2.6) + '%');
                bar.style.setProperty('--coverage', `${cell.share || 0}%`);
                bar.append(make('strong', amount), make('span', percentage(cell.share)));
                td.append(bar);
                tr.append(td);
            });
            if (multi && !split) {
                tr.append(make('td', occurrences + ' / ' + sets.length));
                const trend = make('td');
                const points = make('div', null, 'an-spark');
                const peak = commonPeak;
                for (const [index, cell] of row.cells.entries()) {
                    const point = make('span');
                    point.dataset.viz = shortLabel(sets[index].paper);
                    point.dataset.stat = percentage(cell.share);
                    point.style.height = (cell.share / peak * 100) + '%';
                    point.classList.toggle('an-pending', cell.share===null);
                    points.append(point);
                }
                trend.append(points);
                tr.append(trend);
                const diff = row.delta;
                tr.append(make('td', diff === null ? '—' : `${diff > 0 ? '+' : ''}${diff.toFixed(1)}`,
                    diff > 0 ? 'an-up' : diff < 0 ? 'an-down' : ''));
            }
            body.append(tr);
            csvRows.push([row.code, row.title, row.sum, ...cells.flatMap(cell => [
                cell.amount, percentage(cell.share), cell.questions.map(q => (split ? shortLabel(q.paper) + ' #' : '') + q.number).join('、')]),
                ...(multi && !split ? [occurrences, row.delta === null ? '' : row.delta.toFixed(1)] : [])]);
        }
        if (!rows.length) {
            const tr = make('tr');
            const td = make('td', '当前范围内有 0 个匹配项');
            td.colSpan = header.childElementCount;
            tr.append(td);
            body.append(tr);
        }
        el('anTable').replaceChildren(head, body);
        el('anExport').disabled = !rows.length;
    }

    const difficulties = {easy:'简单', medium:'中等', hard:'困难', expert:'极难', unrated:'待评估'};
    const types = {single_choice:'单选题', multi_choice:'多选题', mtf:'MTF', fill_in_blank:'填空题',
        detailed_answer:'解答题', experimental:'实验题'};

    // Use the selected papers' coverage index for all filters. Only the current
    // page needs full question bodies, which may include large figures.
    const pageSize = 8;
    const cleanFilter = () => ({role:'all', subject:'', section:'', query:'', codes:[], page:0});
    let questionMode = false, questionFilter = cleanFilter();
    let occurrences = [], questionMatches = [], bodyRequest, searchTimer;
    function resetQuestions() {
        questionFilter = cleanFilter();
        if (searchTimer) clearTimeout(searchTimer);
        bodyRequest?.abort();
    }
    function buildQuestionIndex() {
        occurrences = selected.flatMap(paper => (coverage[paper.key] || []).map(q => ({...q, paper})));
    }
    function filterChoices(id, placeholder, codes, current='') {
        const field = el(id);
        if (current && !codes.has(current)) codes.set(current,0);
        const entries = [...codes].sort(([a],[b]) => compareCodes.compare(a,b));
        field.replaceChildren(new Option(placeholder, ''), ...entries.map(([code,count]) =>
            new Option(code+' · '+(names.get(code) || code)+'（'+count+'）', code)));
        field.disabled = !entries.length;
        field.value = codes.has(current) ? current : '';
        return field.value;
    }
    function renderQuestions() {
        clearTimeout(searchTimer);
        const f = questionFilter;
        el('anQRole').value = f.role;
        el('anQSearch').value = f.query;
        const query = words(f.query);
        const numeric = /^\d+(?:\.\d+)*\.?$/.test(query) && query.replace(/\.$/,'');
        const topics = q => q.topics.filter(t => f.role === 'all' || t.role === f.role);
        const counts = (depth, prefix='') => {
            const tally = new Map();
            for (const q of occurrences) {
                const codes = new Set(topics(q).map(t => t.id.split('.').slice(0, depth).join('.')));
                for (const code of codes) {
                    if (prefix && !code.startsWith(prefix+'.')) continue;
                    tally.set(code, (tally.get(code) || 0) + 1);
                }
            }
            return tally;
        };
        f.subject = filterChoices('anQSubject','全部学科', counts(1), f.subject);
        f.section = filterChoices('anQSection','全部专题', counts(2, f.subject), f.section);
        const all = counts(3, f.section || f.subject);
        const found = new Map([...all].filter(([code]) => !query || (numeric ?
            code === numeric || code.startsWith(numeric+'.') :
            topicSearch.get(code)?.some(term => term.includes(query)))));
        const included = f.codes.length ? new Set(f.codes) : found;
        const restricted = !!(f.subject || f.section || f.codes.length || query);
        el('anQSearch').placeholder = f.codes.length ? '搜索更多知识点' : '名称、编号或别名';
        filterChoices('anQTopic', found.size ? (f.codes.length ? '添加知识点' : '全部匹配')+'（'+found.size+' 项）' : '匹配 0 项', found);
        const tagList = el('anQTags');
        tagList.replaceChildren(...f.codes.map(code => action((names.get(code)||code)+'（'+(all.get(code)||0)+'） ×', () => {
            f.codes = f.codes.filter(c => c !== code);
            f.page = 0;
            renderQuestions();
        },'an-chip')));
        questionMatches = [];
        for (const q of occurrences) {
            const hits = topics(q).filter(t => included.has(t.id));
            if (hits.length || (!restricted && f.role === 'all')) questionMatches.push({...q, hits});
        }
        const count = questionMatches.length;
        const distinct = new Set(questionMatches.map(q => q.id)).size;
        el('anQCount').textContent = '匹配 '+count+' / '+occurrences.length+' 题'+(distinct===count?'':' · 去重后 '+distinct+' 题');
        el('anExport').disabled = !count;
        csvRows = [['试卷编号','试卷','题号','题型','分值','难度','主考点','次考点'],...questionMatches.map(q=>[
            q.paper.kind==='cart'?'':window.Campus.paperCode(q.paper.key),q.paper.title,q.number,types[q.question_type] || '',q.score ?? '',
            difficulties[q.difficulty] || '',...['primary','secondary'].map(role =>
                q.topics.filter(t=>t.role===role).map(t=>names.get(t.id)||t.id).join('、'))])];
        showQuestionPage();
    }
    function updateCartButtons() {
        const basket = new Set((window.PaperStore?.cart || []).map(q=>Number(q.id)));
        const needed = new Set(questionMatches.flatMap(q=>window.paperMemberIds?.(q.id) ?? [q.id]).filter(id=>!basket.has(id)));
        el('anQAdd').disabled = !needed.size;
        el('anQAdd').textContent = needed.size ? '全部加入试题篮（'+needed.size+'）' : questionMatches.length ? '已加入试题篮' : '全部加入试题篮';
        for (const button of el('anQList').querySelectorAll('[data-add-id]')) {
            button.disabled = basket.has(Number(button.dataset.addId));
            const size = window.paperGroupSize?.(button.dataset.addId) ?? 1;
            button.textContent = button.disabled ? '已加入试题篮' : size > 1 ? '整组加入 · ' + size + ' 题' : '加入试题篮';
        }
    }
    function addMatches(questions) {
        const items = new Map();
        for (const {id, score, question_type} of questions) if (!items.has(id)) items.set(id, {id,score,question_type});
        if (window.addQuestionsToCart([...items.values()])) updateCartButtons();
    }
    function questionCard(row, body) {
        const card = make('article', null, 'studio-panel');
        const head = make('div', null, 'an-q-head');
        head.append(make('strong', label(row.paper)+' · 第 '+row.number+' 题'));
        head.append(action('查看试题', () => window.Campus.question(row.id)));
        const add = action('加入试题篮', () => addMatches([row]), 'an-chip');
        add.dataset.addId = row.id;
        head.append(add);
        const tags = make('div', null, 'an-q-labels');
        for (const text of [types[row.question_type],difficulties[row.difficulty],row.score!=null ? row.score+' 分' : '']) {
            if (text) tags.append(make('span',text));
        }
        const filtered = questionFilter.role !== 'all' || questionFilter.subject || questionFilter.section ||
            questionFilter.codes.length || questionFilter.query.trim();
        for (const topic of row.topics) {
            tags.append(window.BioBank.topicBadge(names.get(topic.id) || topic.id, topic.role, {
                match: filtered && row.hits.includes(topic) ? '匹配当前筛选' : '',
                detail: [topic.id, descriptions.get(topic.id)].filter(Boolean).join(' · ')
            }));
        }
        card.append(head,tags);
        if (!body) {
            card.append(make('p','请刷新试卷，查看最新试题。'));
            return card;
        }
        const options = {includeImages:true, imageLayouts:body.image_layouts};
        const box = make('div',null,'preview-box');
        card.append(box);
        window.renderQuestionPreviewContent(box,body.content,options);
        if (body.answer_markdown) {
            const answer = make('details',null,'bio-original-answer');
            const analysis = make('div',null,'preview-box');
            const caption = make('summary','查看答案');
            answer.append(caption,analysis);
            answer.ontoggle = () => {
                caption.textContent = answer.open ? '收起答案' : '查看答案';
                if (answer.open && !analysis.childNodes.length)
                    window.renderQuestionPreviewContent(analysis,body.answer_markdown,
                        {...options,answerQuestion:{question_type:row.question_type,content:body.content}});
            };
            card.append(answer);
        }
        return card;
    }
    async function showQuestionPage() {
        bodyRequest?.abort();
        const controller = bodyRequest = new AbortController();
        const revision = generation;
        const pages = Math.ceil(questionMatches.length/pageSize);
        const f = questionFilter;
        f.page = Math.max(0, Math.min(f.page,pages-1));
        const start = f.page * pageSize;
        const page = questionMatches.slice(start,start+pageSize);
        const list = el('anQList');
        const change = offset => {
            f.page += offset;
            showQuestionPage();
            el('anQuestionPanel').scrollIntoView({block:'start'});
        };
        for (const id of ['anQPage','anQBottom']) {
            const pager = el(id);
            pager.replaceChildren();
            if (pages<2) continue;
            const prev = action('上一页',()=>change(-1)), next = action('下一页',()=>change(1));
            prev.disabled = !f.page;
            next.disabled = f.page+1 >= pages;
            pager.append(prev,make('span',(f.page+1)+' / '+pages),next);
        }
        list.replaceChildren(make('p',page.length?'正在读取试题…':'匹配 0 题','studio-panel'));
        updateCartButtons();
        if (!page.length) return;
        try {
            const ids = [...new Set(page.map(q=>q.id))].join(',');
            const result = await read('/api/paper/questions?ids='+ids,{signal:controller.signal});
            if (controller.signal.aborted || revision !== generation) return;
            const details = new Map(result.data.map(q=>[q.id,q]));
            list.replaceChildren(...page.map(q=>questionCard(q,details.get(q.id))));
            updateCartButtons();
        } catch (error) {
            if (controller.signal.aborted || revision !== generation) return;
            list.replaceChildren(make('p',error.message),action('重新读取',showQuestionPage));
        }
    }
    el('anQAdd').onclick = () => addMatches(questionMatches);
    el('anQClear').onclick = () => { resetQuestions(); renderQuestions(); };
    for (const [id,key] of [['anQRole','role'],['anQSubject','subject'],['anQSection','section']]) {
        el(id).onchange = () => {
            clearTimeout(searchTimer);
            const f = questionFilter;
            f[key] = el(id).value;
            if (key === 'subject') f.section = '';
            if (key !== 'role') { f.codes = []; f.query = ''; }
            f.page = 0;
            renderQuestions();
        };
    }
    el('anQSearch').oninput = () => {
        questionFilter.query = el('anQSearch').value;
        questionFilter.page = 0;
        clearTimeout(searchTimer);
        bodyRequest?.abort();
        el('anQAdd').disabled = el('anExport').disabled = true;
        el('anQTopic').disabled = true;
        // Keep the panel and pagination tied to this filter while the latest
        // search is still pending. Old rows can otherwise add unrelated items.
        for (const id of ['anQList','anQPage','anQBottom','anQCount']) el(id).replaceChildren();
        searchTimer = setTimeout(renderQuestions,150);
    };
    el('anQTopic').onchange = () => {
        const code = el('anQTopic').value;
        if (!code) return;
        clearTimeout(searchTimer);
        const f = questionFilter;
        if (!f.codes.includes(code)) f.codes.push(code);
        f.query = '';
        f.page = 0;
        renderQuestions();
    };
    for (const [id,mode] of [['anStatsTab',false],['anQuestionsTab',true]]) {
        el(id).onclick = () => {
            clearTimeout(searchTimer);
            bodyRequest?.abort();
            questionMode = mode;
            render();
        };
    }
    const subjects = q => new Set(q.topics.map(t => t.id.split('.')[0]));
    const features = [
        {title:'图表题', test:q => q.visual === true},
        {title:'组题小题', test:q => q.group != null},
        {title:'跨学科题', test:q => subjects(q).size > 1}
    ];
    function breakdown(by, questions) {
        if (by === 'features') return features;
        if (by === 'cross') {
            const other = new Set();
            for (const q of questions) {
                const codes = subjects(q);
                if (codes.size > 1) for (const code of codes) other.add(code);
            }
            return [features[2], ...Array.from(other).sort(compareCodes.compare).map(code => ({
                title: names.get(code), test: (q, current) => current.split('.')[0] !== code && subjects(q).has(code)
            }))];
        }
        const diff = by === 'difficulty';
        const field = diff ? 'difficulty' : 'question_type';
        const labels = diff ? difficulties : types;
        const values = new Set(questions.map(q => q[field]));
        return [...new Set([...Object.keys(labels), ...values])].filter(key => values.has(key)).map(key => ({
            title: Object.hasOwn(labels, key) ? labels[key] : key || '其他',
            test: q => q[field] === key, color: Object.keys(labels).indexOf(key)
        }));
    }
    function amountOf(questions, metric) {
        return metric === 'score' ? questions.reduce((sum, q) => sum + (q.score ?? 0), 0) : questions.length;
    }
    function splitCells(questions, columns, metric, code) {
        const total = amountOf(questions, metric);
        return columns.map(column => {
            const filtered = questions.filter(q => column.test(q, code));
            const amount = amountOf(filtered, metric);
            const missing = metric === 'score' && filtered.length && !filtered.some(q => Number.isFinite(q.score));
            return {questions:filtered, amount, share:total > 0 && !missing ? amount * 100 / total : null};
        });
    }
    function renderCharts(model) {
        const {sets, rows, multi, unit, depth, metric} = model;
        // Each row refers to a single paper occurrence. One question may have several selected topics.
        const questions = [...new Set(rows.flatMap(row => row.cells.flatMap(cell => cell.questions)))];
        const total = sets.reduce((n, set) => n + set.total, 0);
        const scored = questions.filter(q => Number.isFinite(q.score));
        const kpis = el('anKpis');
        kpis.replaceChildren();
        const count = sets.reduce((n, set) => n + set.rows.length, 0);
        const cards = [
            ['匹配题数', questions, questions.length + ' / ' + count, 'fa-file-lines'],
            ['已标总分', scored, fmt(amountOf(scored,'score')) + ' 分', 'fa-list-check'],
            ...features.map((f,i) => [f.title, questions.filter(f.test), null, ['fa-chart-column','fa-layer-group','fa-diagram-project'][i]])
        ];
        for (const [title, subset, value, icon] of cards) {
            const card = action('', () => showQuestions(null, title, subset), 'an-kpi');
            const heading = make('span', title);
            heading.prepend(make('i', '', 'fa-solid ' + icon));
            card.append(heading, make('strong', value ?? subset.length + ' 题'));
            if (!value && questions.length) {
                card.append(make('span', percentage(subset.length * 100 / questions.length)));
                const track = make('span', '', 'an-share-track');
                track.style.setProperty('--share', subset.length * 100 / questions.length + '%');
                card.append(track);
            }
            card.disabled = !subset.length;
            kpis.append(card);
        }
        for (const button of el('anDimensions').children) button.setAttribute('aria-pressed', String(button.dataset.by === dimension));
        const rank = el('anRanking');
        const rankScroll = rank.scrollTop;
        rank.replaceChildren();
        el('anRankingTitle').textContent = levelNames[depth] + '占比 · ' + rows.filter(r => r.code !== 'pending').length + ' 项';
        const picker = el('anFocus');
        picker.replaceChildren(new Option('全部匹配题', ''));
        for (const row of rows) picker.add(new Option(row.title, row.code));
        const target = rows.find(row => row.code === focus) || (focus !== '' && multi ? rows[0] : null);
        focus = picker.value = target?.code || '';
        picker.disabled = !rows.length;
        const main = el('anFocusGraph');
        function changeFocus(code) {
            focus = picker.value = code;
            for (const button of rank.children) button.setAttribute('aria-pressed', String(button.dataset.code === code));
            draw();
        }
        picker.onchange = () => {
            changeFocus(picker.value);
            const match = [...rank.children].find(item => item.dataset.code === focus);
            if (match) rank.scrollTop = match.offsetTop - rank.offsetTop;
        };
        const peak = Math.max(...rows.map(r => r.sum), 1);
        // In a ranking, the longest bar is the largest visible value. Its
        // adjacent percentage always uses the total of every selected paper.
        for (const row of rows) {
            const entry = action('', () => changeFocus(row.code === focus ? '' : row.code), 'an-rank');
            entry.dataset.code = row.code;
            entry.setAttribute('aria-pressed', String(row.code === focus));
            const marker = make('span');
            marker.style.setProperty('--size', 100 * row.sum / peak + '%');
            const missing = metric === 'score' && !row.cells.some(cell => cell.questions.some(q => Number.isFinite(q.score)));
            const value = missing ? '待定分' : fmt(row.sum) + ' ' + unit;
            entry.dataset.viz = row.title;
            entry.dataset.stat = missing?value:value+' · '+percentage(total>0?row.sum*100/total:null);
            entry.setAttribute('aria-label',row.title+'，'+entry.dataset.stat);
            entry.append(make('strong', row.title), marker, make('span', value), make('b', percentage(total > 0 && !missing ? row.sum * 100 / total : null)));
            rank.append(entry);
        }
        rank.scrollTop = focus && rankScroll ? rankScroll : 0;
        if (!rows.length) rank.append(make('div', '当前范围内有 0 个匹配项', 'an-empty'));
        function draw() {
            const current = rows.find(r => r.code === focus);
            const view = graph === 'trend' && !multi ? 'difficulty' : graph;
            const title = current?.title || '全部匹配题';
            const items = current ? current.cells.flatMap(c => c.questions) : questions;
            el('anFocusTitle').textContent = title;
            el('anFocusTitle').title = title;
            const filterButton = el('anFocusQuestions');
            filterButton.hidden = !current || current.code === 'pending';
            filterButton.textContent = '筛题 · ' + items.length;
            filterButton.setAttribute('aria-label', '筛选' + title + ' · ' + items.length + ' 题');
            filterButton.onclick = () => {
                if (filterButton.hidden || el('anReport').getAttribute('aria-busy') === 'true') return;
                const code = current.code.split('.');
                resetQuestions();
                questionFilter.role = el('anRole').value;
                questionFilter.subject = code[0];
                if (depth >= 2) questionFilter.section = code.slice(0,2).join('.');
                if (depth === 3) questionFilter.codes = [current.code];
                questionMode = true;
                render();
                el('anQuestionsTab').focus({preventScroll:true});
                el('anModes').scrollIntoView({block:'nearest'});
            };
            for (const button of el('anGraphTabs').children) {
                button.hidden = !multi && button.dataset.graph === 'trend';
                button.setAttribute('aria-pressed', String(button.dataset.graph === view));
                button.onclick = () => { graph = button.dataset.graph; draw(); };
            }
            main.replaceChildren();
            if (!items.length) main.append(make('div', '匹配 0 题', 'an-empty'));
            else if (view === 'trend') drawTrend(main, sets, title, items, metric, unit);
            else drawRing(main, title, items, metric, unit, view);
        }
        draw();
    }
    function drawRing(main, title, items, metric, unit, view) {
        const total = amountOf(items, metric);
        if (!total) {
            main.append(make('div', '分值待定', 'an-empty'));
            return;
        }
        const columns = breakdown(view, items);
        const cells = splitCells(items, columns, metric);
        const legend = make('div', null, 'an-legend');
        const heading = make('div',null,'an-key-heading');
        heading.append(make('span',view==='difficulty'?'难度':'题型'),make('span',metric==='score'?'分值':'题数'),make('span','占比'));
        const ring = action('', event => {
            const i = event.target.dataset.sector;
            if (i != null) return showQuestions(null, title + ' · ' + columns[i].title, cells[i].questions);
            showQuestions(null, title, items);
        }, 'an-ring');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox','0 0 100 100');
        svg.setAttribute('aria-hidden','true');
        ring.setAttribute('aria-label', title + '，' + fmt(total) + ' ' + unit);
        const center = make('strong'), caption = make('span');
        const sectors = [];
        let highlighted = null;
        function highlight(index = null) {
            if (highlighted === index && ring.dataset.viz) return;
            highlighted = index;
            const key = index == null ? null : legend.children[index];
            center.textContent = key && key.dataset.stat === '待定分' ? '—' : fmt(key ? cells[index].amount : total);
            center.classList.toggle('an-long',center.textContent.length>5);
            caption.textContent = key ? columns[index].title : metric === 'score' ? '已标分值' : '题数';
            ring.dataset.viz = key?.dataset.viz || title;
            ring.dataset.stat = key?.dataset.stat || fmt(total)+' '+unit;
            sectors.forEach((arc,i) => {
                arc.dataset.emphasis = key ? String(i === index) : '';
                legend.children[i].dataset.emphasis = String(i === index);
            });
        }
        let start = 0;
        cells.forEach((cell, i) => {
            const col = columns[i];
            const color = 'var(--an-color-' + (col.color < 0 ? i % 6 : col.color) + ')';
            const label = action('', () => showQuestions(null, title + ' · ' + col.title, cell.questions), 'an-key');
            label.style.setProperty('--mark', color);
            const missing = metric === 'score' && !cell.questions.some(q => Number.isFinite(q.score));
            label.dataset.viz = col.title;
            label.dataset.stat = missing?'待定分':fmt(cell.amount)+' '+unit+' · '+percentage(cell.share);
            label.setAttribute('aria-label', col.title+'，'+label.dataset.stat);
            label.append(make('span', col.title), make('strong', missing ? '待定分' : fmt(cell.amount) + ' ' + unit),
                         make('b', percentage(missing ? null : cell.share)));
            legend.append(label);
            const arc = document.createElementNS('http://www.w3.org/2000/svg','circle');
            for (const [name, value] of Object.entries({
                cx:50, cy:50, r:42, pathLength:100, fill:'none', stroke:color,
                'stroke-dasharray':Math.max(0,cell.share - Math.min(cell.share * .15, cell.share < 100 ? .65 : 0)) + ' 100',
                'stroke-dashoffset':-start, transform:'rotate(-90 50 50)'
            })) arc.setAttribute(name,String(value));
            start += cell.share;
            arc.dataset.sector = String(i);
            arc.onpointerenter = label.onpointerenter = label.onfocus = () => highlight(i);
            arc.onpointerleave = label.onpointerleave = label.onblur = () => highlight();
            sectors.push(arc);
            if (cell.share) svg.append(arc);
        });
        ring.append(svg, center, caption);
        highlight();
        const content = make('div', null, 'an-donut');
        const keys = make('div', null, 'an-keys');
        keys.append(heading,legend);
        content.append(ring, keys);
        main.append(content);
    }
    function drawTrend(main, sets, title, questions, metric, unit) {
        const cells = sets.map(({paper,total}) => {
            const items = questions.filter(q => q.paper === paper);
            const value = amountOf(items, metric);
            const missing = metric === 'score' && items.length && !items.some(q => Number.isFinite(q.score));
            return {paper, items, value, share: total > 0 && !missing ? 100 * value / total : null};
        });
        const first = cells[0].share, last = cells.at(-1).share;
        const delta = first == null || last == null ? null : Number((last-first).toFixed(1));
        const peak = Math.max(...cells.map(c => c.share || 0));
        const limit = [1,2,4,8,12,16,20,30,40,60,80,100].find(x => x>=peak) || 100;
        const heading = make('div', null, 'an-change');
        const present = cells.filter(c => c.items.length).length;
        const covered = make('span');
        covered.append(make('span','出现于 '),make('b',present+' / '+cells.length),make('span',' 份试卷'));
        const change = delta === null ? '—' : (delta>0?'+':'')+delta.toFixed(1)+' 个百分点';
        const difference = make('span');
        difference.append(make('span','首末变化 '),make('b',change));
        heading.append(covered,difference);
        const scroll = make('div', null, 'an-plot-scroll');
        const plot = make('div', null, 'an-plot');
        const axis = make('div', null, 'an-scale');
        axis.setAttribute('aria-hidden','true');
        for(let i=0;i<=4;i++) {
            const label = make('span',String(limit*(4-i)/4)+'%');
            label.style.top = (i*25)+'%';
            axis.append(label);
        }
        const dense = cells.length > 6;
        const useYears = cells.every(({paper}) => paper.kind === 'source' && paper.year) &&
            new Set(cells.map(({paper}) => String(paper.year))).size === cells.length;
        const intervals = Math.min(cells.length-1, Math.max(4, Math.round(cells.length / 3)));
        const ticks = new Set(Array.from({length:intervals+1}, (_, i) => Math.round(i * (cells.length - 1) / intervals)));
        if (dense) plot.classList.add('an-compact-plot');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 100 100');
        svg.setAttribute('preserveAspectRatio','none');
        svg.setAttribute('aria-hidden', 'true');
        for (const y of [0, 25, 50, 75]) {
            const guide = document.createElementNS(svg.namespaceURI,'line');
            guide.setAttribute('x1','0'); guide.setAttribute('x2','100');
            guide.setAttribute('y1',y); guide.setAttribute('y2',y);
            guide.setAttribute('vector-effect','non-scaling-stroke');
            svg.append(guide);
        }
        plot.style.setProperty('--series-length', String(cells.length));
        plot.setAttribute('role','group');
        plot.setAttribute('aria-label', title + '逐卷占比');
        const points = [];
        let path = '', start = true;
        cells.forEach(({paper,items,value,share},i) => {
            const x = 100 * (i + .5) / cells.length, y = share == null ? 100 : 100 - 100 * share / limit;
            const stat = share == null ? '待定' : fmt(value) + ' ' + unit + ' · ' + percentage(share);
            const column = action('', () => items.length && showQuestions(paper, title, items), 'an-point');
            column.dataset.viz = paper.title;
            column.dataset.stat = stat;
            column.setAttribute('aria-label',paper.title+' · '+stat);
            column.tabIndex = i === 0 ? 0 : -1;
            column.onfocus = () => points.forEach(node => node.tabIndex = node === column ? 0 : -1);
            column.onkeydown = event => {
                const next = {ArrowLeft:i-1, ArrowRight:i+1, Home:0, End:cells.length-1}[event.key];
                if (!Number.isInteger(next)) return;
                event.preventDefault();
                points[next]?.focus();
            };
            points.push(column);
            column.style.setProperty('--y', y + '%');
            if (share !== null) {
                path += (start ? 'M' : 'L') + x + ' ' + y;
                start = false;
            } else start = true;
            const text = useYears ? String(paper.year) : `卷${i+1}`;
            if (!dense || ticks.has(i)) column.append(make('span',text));
            if (!dense && share!==null) {
                const number = make('strong', percentage(share));
                number.setAttribute('aria-hidden','true');
                column.append(number);
                // Put a valley's value below the dot. Near zero, move it away
                // from the incoming or outgoing slope instead.
                const left = cells[i-1]?.share ?? share, right = cells[i+1]?.share ?? share;
                if (Math.max(left,right)-share > limit*.20) {
                    if(y<82) column.classList.add('an-below');
                    else if(left<=share && i>0) column.classList.add('an-from-left');
                    else if(right<=share && i<cells.length-1) column.classList.add('an-from-right');
                }
            }
            column.dataset.note = text;
            if (!items.length) column.setAttribute('aria-disabled','true');
            if (share === null) column.classList.add('an-gap');
            plot.append(column);

        });
        const line = document.createElementNS(svg.namespaceURI, 'path');
        line.setAttribute('vector-effect','non-scaling-stroke');
        line.setAttribute('d',path);
        svg.append(line);
        plot.append(svg);
        const frame = make('div',null,'an-trend-frame');
        scroll.append(plot);
        frame.append(axis,scroll);
        main.append(heading,frame);
    }

    function panel(title, description) {
        const dialog = make('dialog', null, 'study-dialog');
        const head = make('header');
        const close = action('关闭', () => dialog.close());
        head.append(make('h2', title), close);
        dialog.setAttribute('aria-label', title);
        dialog.append(head, make('p', description));
        dialog.addEventListener('close', () => dialog.remove(), {once: true});
        document.body.append(dialog);
        dialog.showModal();
        return dialog;
    }
    function showQuestions(paper, topic, questions) {
        const dialog = panel(topic, (paper ? label(paper) + ' · ' : '') + questions.length + ' 题');
        let offset = 0;
        const more = action('继续显示', append);
        function append() {
          more.remove();
          for (const question of questions.slice(offset, offset + 60)) {
            const row = make('article');
            const tags = make('span', null, 'md-topic-line');
            tags.append([difficulties[question.difficulty], types[question.question_type], question.visual ? '图表题' : ''].filter(Boolean).join(' · '));
            for (const t of question.topics) tags.append(window.BioBank.topicBadge(names.get(t.id) || t.id, t.role));
            row.append(make('strong', (paper ? '' : shortLabel(question.paper) + ' · ') + `第 ${question.number} 题`),
                tags);
            row.append(action('查看试题', () => {
                dialog.close();
                window.Campus.question(question.id);
            }));
            dialog.append(row);
          }
          offset += 60;
          if (offset < questions.length) dialog.append(more);
        }
        append();
    }
    const usageButtons = new Map();
    let usageLoaded = false;
    let usageRevision = 0;
    async function usage(id) {
        const result = await read(`/api/bio/questions/${id}/usage`);
        usageButtons.set(id, result.papers.length);
        document.querySelectorAll(`[data-usage-id="${id}"]`).forEach(button => {
            button.textContent = `组卷记录 ${result.papers.length}`;
        });
        return result.papers;
    }
    function appendUsage(host, question) {
        const id = Number(question?.id);
        if (!Number.isSafeInteger(id) || id < 1) return;
        const count = usageButtons.get(id) ?? (usageLoaded ? 0 : question.usage_count ?? 0);
        const button = action(`组卷记录 ${count}`, async event => {
            event.stopPropagation();
            try {
                const papers = await usage(id);
                const dialog = panel('组卷记录', papers.length ? `已用于 ${papers.length} 份试卷` : '暂无组卷记录');
                for (const paper of papers) {
                    const record = make('article');
                    const date = paper.created_at ? new Date(paper.created_at).toLocaleDateString('zh-CN') : '';
                    record.append(make('strong', paper.title), make('span', `${date} · 第 ${paper.position} 题 · ${paper.score} 分`),
                        action('考点分析', () => { dialog.close(); openPaper(`saved:${paper.id}`); }),
                        action('载入试卷', () => { dialog.close(); window.resumeSavedPaper(paper.id); }));
                    dialog.append(record);
                }
            } catch (error) { showToast(error.message, 'error'); }
        }, 'bio-usage');
        button.dataset.usageId = id;
        const scoreButton = action('小题分', async event => {
            event.stopPropagation();
            try {
                const {records} = await read('/api/results/question/' + id);
                const dialog = panel('小题分', '题库 #' + id + ' · ' + records.length + ' 份关联成绩');
                for (const r of records) {
                    const record = make('article');
                    const text = r.count ? r.count+' 人 · 均分 '+Campus.fmt(r.mean)+' / '+Campus.fmt(r.score)+(r.rate==null?'':' · 得分率 '+Campus.fmt(r.rate)+'%') : '仅总分';
                    record.append(make('strong',r.name), make('span',r.date+' · 第 '+r.position+' 题 · '+text),
                        action('成绩分析',()=>{dialog.close(); Campus.resultItem(r.id,r.count?r.position:null);}));
                    dialog.append(record);
                }
            } catch(error) {showToast(error.message, 'error');}
        }, 'bio-usage');
        host.append(button,scoreButton);
    }
    async function refreshUsage() {
        const revision = ++usageRevision;
        try {
            const data = await read('/api/bio/analysis/usage-counts');
            if (revision !== usageRevision) return;
            usageButtons.clear();
            for (const [id, count] of Object.entries(data.counts)) usageButtons.set(Number(id), count);
            usageLoaded = true;
            document.querySelectorAll('[data-usage-id]').forEach(button => {
                button.textContent = `组卷记录 ${usageButtons.get(Number(button.dataset.usageId)) ?? 0}`;
            });
        } catch (error) { console.warn(error); }
    }
    refreshUsage();
    el('anChoose').onclick = () => togglePicker(el('anPicker').hidden);
    el('anDone').onclick = () => togglePicker(false);
    el('anSearch').oninput = renderChoices;
    el('anOriginals').onclick = () => {
        const chosen = picker?.snapshot().sort ? matching.slice(0,30) :
            [...matching].sort((a,b)=>(b.year||0)-(a.year||0)).slice(0,30);
        selected = papers.filter(p=>chosen.includes(p));
        renderChoices();
        loadCoverage();
    };
    el('anClear').onclick = () => { selected = []; renderChoices(); loadCoverage(); };
    for (const id of ['anLevel', 'anRole', 'anMetric', 'anDiscipline', 'anSort']) el(id).onchange = () => {
        if (id !== 'anMetric') focus = null;
        render();
    };
    for (const button of el('anDimensions').children) button.onclick = () => {dimension = button.dataset.by; render();};
    el('anKeyword').oninput = render;
    el('anExport').onclick = () => ExportCenter.open('analysis');
    const viewFields=['anKeyword','anLevel','anMetric','anRole','anSort','anDiscipline'];
    function capture() {
        return {selected,focus,graph,dimension,questionMode,questionFilter:{...questionFilter,codes:[...questionFilter.codes]},
            picker:!el('anPicker').hidden,filters:picker?.snapshot(),search:el('anSearch').value,values:viewFields.map(k=>el(k).value)};
    }
    function restore(view){
        returnView=view;selected=view.selected; focus=view.focus; graph=view.graph; dimension=view.dimension;
        questionMode=!!view.questionMode;
        questionFilter=view.questionFilter?{...view.questionFilter,codes:[...view.questionFilter.codes]}:cleanFilter();
        chooseOriginals=false;requestedKey=null;
        viewFields.forEach((k,i)=>el(k).value=view.values[i]);
    }
    function exportContext() {
        const rows = selected || [];
        if(!rows.length||el('anExport').disabled)throw Error('请先选定试卷并完成考点统计');
        if (questionMode) return {title:'考点分析 · 筛题清单',paperKeys:rows.map(p=>p.key).filter(k=>k!=='cart'),
            tables:[{name:'筛题清单',rows:csvRows}],charts:[]};
        const charts = [['anRanking','anRankingTitle'],['anFocusGraph','anFocusTitle']].map(([k,t])=>({
            node:el(k),name:el(t).textContent,subtitle:rows.length+' 份试卷'
        })).filter(item=>item.node?.children.length);
        return {title:'考点分析 · '+el('anTableTitle').textContent,paperKeys:rows.map(p=>p.key).filter(k=>k!=='cart'),
            tables:[{name:el('anTableTitle').textContent,rows:csvRows},
                    {name:'试卷索引',rows:[['试卷编号','试卷','年份','题数'],...rows.map(p=>[
                        p.kind==='cart'?'':Campus.paperCode(p.key),p.title,p.year||'',p.count])]}],
            charts};
    }
    async function onExport(payload) {
        const response = await fetch('/api/paper/save', {
            method: 'POST',
            headers: {'Content-Type':'application/json'},
            body: JSON.stringify({...payload, record_mode:'export'})
        });
        const result = await response.json();
        if (!response.ok || result.status !== 'success') throw Error(result.message || '请补存本卷。');
        await refreshUsage();
        if (!result.reused) window.showToast?.('已保存至“我的试卷”。', 'success');
    }
    function compareOriginals(ids) {
        comparePapers((ids||[]).map(id=>'source:'+id));
    }
    function comparePapers(keys) {
        requestedKey = null;
        chooseOriginals = keys;
        window.selectWorkspace('analysis', '考点分析');
    }
    window.BioAnalysis = {capture, restore, exportContext, compareOriginals, comparePapers, show, openPaper, appendUsage, refreshUsage, catalogue, onExport};
})();
