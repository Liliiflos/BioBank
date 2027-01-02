(() => {
    'use strict';

    const roles = {
        primary: '主考点',
        secondary: '次考点',
    };
    const taxonomyFilters = ['discipline', 'bio_section', 'topic'];
    const maxSecondaryTopics = 3;
    const filterNames = {
        discipline: '学科', bio_section: '专题', topic: '知识点', topic_role: '考点范围',
        has_visual: '图表', duplicate_level: '查重', paper_year: '年份', paper_id: '原卷',
        topic_state: '归类状态', original_number: '原题号', bio_usage: '组卷记录',
        bio_year_from: '起始年份', bio_year_to: '结束年份',
    };
    const filterKeys = Object.keys(filterNames);
    const duplicateKinds = {exact: '正文一致', probable: '高度相似', possible_variant: '可能为变式'};
    const dimensionNames = {concept: '学科知识', reasoning: '推理与论证', representation: '数据与表征', transfer: '情境迁移'};
    const filters = {bank: {}, paper: {}};
    const {BioSources} = window;
    const sourceFilters = {bank: BioSources.normalize(), paper: BioSources.normalize()};
    let archiveSources;
    let refreshSourcePresets = () => {};
    let editorTopics = [];
    let editorOrigin = null;
    let editorCatalog;
    let refreshEditorTopicPicker = () => {};
    let focusEditorTopicPicker = () => {};
    let taxonomyRequest, taxonomyResource;
    let secondarySections = new Set();
    const secondaryOnly = id => Boolean(id) && secondarySections.has(id.split('.').slice(0, 2).join('.'));
    let papersLoad = 0;
    let paperLoad = 0;
    let archiveListRequest;
    let archiveDetailRequest;
    let archiveSearchTimer;
    let archiveChoiceSignature;
    let archiveResultIds = [];
    let loadedArchivePaperId = null;
    let activeArchivePaperId = null;
    let duplicateRequest;
    let groupRequest;

    const byId = id => document.getElementById(id);
    const yearLabel = year => year == null ? "年份待考" : year + " 年";
    const node = (tag, label, className) => {
        const element = document.createElement(tag);
        if (label) element.textContent = label;
        if (className) element.className = className;
        return element;
    };
    const button = (label, action, primary = false) => {
        const element = node('button', label, primary ? 'glass-btn-primary' : 'glass-btn');
        element.type = 'button';
        element.addEventListener('click', action);
        return element;
    };

    async function getJson(url, options) {
        const response = await fetch(url, options);
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const error = new Error(typeof data?.detail === 'string' ? data.detail : `请求失败（${response.status}）`);
            error.status = response.status;
            throw error;
        }
        return data;
    }

    // Read-only charts use the same data as the stricter editor catalogue.
    function taxonomyData() {
        if (!taxonomyResource) {
            taxonomyResource = getJson('/api/bio/taxonomy', {cache:'no-store'})
                .catch(error=>{ taxonomyResource=null; throw error; });
        }
        return taxonomyResource;
    }

    function getTaxonomy() {
        if (!taxonomyRequest) {
            taxonomyRequest = taxonomyData()
                .then(catalog => {
                    if (Number.isInteger(catalog?.version) && catalog.version < 5) {
                        const error = new Error(`当前服务使用第 ${catalog.version} 版知识点目录。通过「关闭题库」和「启动题库系统.bat」重启后可加载考查范围修订版。`);
                        error.restartRequired = true;
                        throw error;
                    }
                    if (!Number.isInteger(catalog?.version) || !Array.isArray(catalog.disciplines) ||
                        catalog.disciplines.some(branch => !Array.isArray(branch.sections) ||
                            !Array.isArray(branch.topics))) {
                        throw new Error('请重新读取知识点目录。');
                    }
                    secondarySections = new Set(catalog.secondary_only_sections);
                    return catalog;
                })
                .catch(error => {
                    taxonomyRequest = taxonomyResource = null;
                    throw error;
                });
        }
        return taxonomyRequest;
    }

    function setOptions(select, first, options, value) {
        select.replaceChildren(new Option(first, ''), ...options.map(([id, title]) => new Option(title, id)));
        select.value = value || '';
        if (select.selectedIndex < 0) select.selectedIndex = 0;
    }

    function setOptionGroups(select, placeholder, groups, value) {
        const contents = groups.filter(group => group.items.length).map(({label, items}) => {
            const options = items.map(([id, title]) => new Option(title, id));
            if (!label) return options;
            const group = node('optgroup');
            group.label = label;
            group.append(...options);
            return [group];
        });
        select.replaceChildren(new Option(placeholder, ''), ...contents.flat());
        select.value = value || '';
        if (select.selectedIndex < 0) select.selectedIndex = 0;
    }

    function selectControl(labelText) {
        const label = node('label', labelText);
        const control = node('select', '', 'glass-select');
        label.append(control);
        return [label, control];
    }

    function taxonomyPicker(initial, onChange, {topicPlaceholder = '全部知识点', onReady} = {}) {
        const [disciplineLabel, discipline] = selectControl('学科');
        const [sectionLabel, section] = selectControl('专题');
        const [topicLabel, topic] = selectControl('知识点');
        const lookupLabel = node('label', '搜索知识点');
        const lookup = node('input', '', 'glass-input');
        lookup.type = 'search';
        lookup.placeholder = '名称、编号或考查范围';
        lookup.maxLength = 100;
        lookup.disabled = true;
        lookupLabel.append(lookup);
        const details = node('p', '', 'bio-taxonomy-source');
        details.setAttribute('aria-live', 'polite');
        details.hidden = true;
        const status = node('div', '', 'bio-taxonomy-source');
        status.setAttribute('role', 'status');
        status.hidden = true;
        const controls = [discipline, section, topic];
        function showLoading() {
            status.replaceChildren();
            status.hidden = true;
            controls.forEach(control => {
                setOptions(control, '正在加载知识点目录', []);
                control.disabled = true;
            });
            lookup.disabled = true;
        }

        function showLoadError(error) {
            const heading = error.restartRequired ? '题库服务待重启' : '知识点目录待读取';
            const message = error.restartRequired ? error.message : error.status === 404
                ? '知识点目录接口返回 404。请双击项目目录中的「启动题库系统.bat」，打开启动器显示的题库地址。'
                : error instanceof TypeError
                    ? '连接题库服务时出错。请确认本地题库已启动，再重试。'
                    : error.status ? `知识点目录接口返回 ${error.status}。请重试，或重新启动本地题库。` : error.message;
            controls.forEach(control => setOptions(control, heading, []));
            status.replaceChildren(node('p', message), error.restartRequired
                ? button('启动后刷新网页', () => window.location.reload())
                : button('重试加载知识点目录', load));
            status.hidden = false;
            return new Map();
        }

        function load() {
            showLoading();
            return getTaxonomy().then(populate).catch(showLoadError);
        }

        function populate(catalog) {
            const disciplines = catalog.disciplines;
            const disciplineIndex = new Map(disciplines.map(branch => [branch.id, branch]));
            const sections = new Map(disciplines.flatMap(branch => branch.sections.map(item => [item.id, item])));
            const topics = new Map(disciplines.flatMap(branch => branch.topics.map(item => [item.id, item])));
            const sectionMembers = new Map([...sections.keys()].map(id => [id, []]));
            for (const item of topics.values()) sectionMembers.get(item.section)?.push(item);
            const numberedTitle = item => `${item.id} · ${item.title}`;
            const scopedDisciplines = () => disciplines.filter(branch => !discipline.value || branch.id === discipline.value);
            const words = value => String(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
            const topicTerms = new Map([...topics].map(([id, item]) => [id,
                [item.title, item.scope, item.requirement, ...(item.aliases || [])].filter(Boolean).map(words),
            ]));

            function updateDetails() {
                const selectedTopic = topics.get(topic.value);
                const selectedSection = sections.get(selectedTopic?.section || section.value);
                const selectedDiscipline = disciplineIndex.get(selectedTopic?.discipline || selectedSection?.id.split('.')[0] || discipline.value);
                const path = [selectedDiscipline, selectedSection, selectedTopic]
                    .filter(Boolean).map(item => item.title).join(' › ');
                details.replaceChildren();
                if (path) details.append(node('strong', path + (secondaryOnly(selectedSection?.id) ? ' · 仅作次考点' : '')));
                if (selectedTopic) {
                    details.append(node('span', '考查范围　' + selectedTopic.scope),
                        node('span', '作答要求　' + selectedTopic.requirement));
                }
                details.hidden = !path;
            }

            function updateSections(value) {
                setOptionGroups(section, '全部专题', scopedDisciplines().map(branch => ({
                    label: discipline.value ? '' : branch.title,
                    items: branch.sections.map(item => [item.id, numberedTitle(item)]),
                })), value);
            }

            function updateTopics(value) {
                const input = lookup.value.trim().normalize('NFKC');
                const code = /^\d+(?:\.\d+)*\.?$/.test(input) ? input.replace(/\.$/, '') : '';
                const query = words(lookup.value);
                const matches = candidate => {
                    if (!query) return true;
                    if (code) return candidate.id === code || candidate.id.startsWith(`${code}.`);
                    return topicTerms.get(candidate.id).some(term => term.includes(query));
                };
                const groups = scopedDisciplines().flatMap(branch => branch.sections
                    .filter(item => !section.value || item.id === section.value).map(item => ({
                        label: section.value ? '' : numberedTitle(item),
                        items: sectionMembers.get(item.id).filter(matches).map(candidate => [candidate.id, numberedTitle(candidate)]),
                    })));
                const firstOption = query && !groups.some(group => group.items.length) ? '匹配 0 项' : topicPlaceholder;
                setOptionGroups(topic, firstOption, groups, value);
            }

            function notify() {
                updateDetails();
                onChange(Object.fromEntries(controls.map((control, index) => {
                    const selected = control.selectedOptions[0];
                    return [taxonomyFilters[index], control.value ? {
                        value: control.value, label: selected.textContent,
                    } : undefined];
                })));
            }

            setOptions(discipline, '全部学科', disciplines.map(branch => [branch.id, branch.title]), initial.discipline?.value);
            updateSections(initial.bio_section?.value);
            updateTopics(initial.topic?.value);
            updateDetails();
            controls.forEach(control => { control.disabled = false; });
            lookup.disabled = false;
            discipline.addEventListener('change', () => {
                lookup.value = '';
                updateSections('');
                updateTopics('');
                notify();
            });
            section.addEventListener('change', () => {
                lookup.value = '';
                updateTopics('');
                notify();
            });
            topic.addEventListener('change', notify);
            lookup.addEventListener('input', () => {
                const previous = topic.value;
                updateTopics(previous);
                if (previous !== topic.value) notify();
                const hits = topic.options.length - 1;
                if (lookup.value.trim()) topic.options[0].textContent = hits ? `匹配知识点（${hits} 项）` : '匹配 0 项';
            });
            lookup.addEventListener('keydown', event => {
                if (event.key !== 'Enter' || event.isComposing) return;
                event.preventDefault();
                if (topic.options.length === 2) { topic.selectedIndex = 1; notify(); }
                else topic.focus();
            });
            onReady?.(topics);
            return topics;
        }
        load();
        return {fields: [status, disciplineLabel, sectionLabel, lookupLabel, topicLabel], details, topic,
            focus: () => (lookup.disabled ? status.querySelector('button') : lookup)?.focus()};
    }

    async function chooseOriginal(current, select) {
        const dialog = node('dialog', '', 'bb-original-picker');
        dialog.setAttribute('aria-label','按原卷选题');
        const header = node('header');
        const search = node('input');
        search.type = 'search';
        search.placeholder = '卷名、卷号、来源或年份';
        search.setAttribute('aria-label','搜索原卷');
        const filterHost = node('div'), list = node('div','正在读取原卷…','bb-original-list');
        header.append(node('strong','按原卷选题'), search,
            button('全部原卷',()=>{ select('',''); dialog.close(); }),
            button('关闭',()=>dialog.close()));
        dialog.append(header, filterHost, list);
        (byId('appContentShell') || document.body).append(dialog);
        dialog.onclose = ()=>dialog.remove();
        dialog.showModal();
        search.focus();
        try {
            const index = await getJson('/api/bio/analysis/papers');
            if (!dialog.open) return;
            const papers = index.papers.filter(p=>p.kind==='source');
            const picker = BioSources.paperFilter(filterHost,{papers,search,onChange:paint,state:{sort:'year_desc'}});
            const choices = new Map();
            function paint() {
                const rows = [];
                for (const p of picker.filter()) {
                    let choose = choices.get(p);
                    const id = p.key.slice(7);
                    if (!choose) {
                        const title = BioSources.corrected(p.title);
                        choose = button('',()=>{ select(id,title); dialog.close(); });
                        choose.setAttribute('aria-pressed', String(id===current));
                        choose.disabled = !p.count;
                        choose.append(node('strong',title),node('span'));
                        choices.set(p,choose);
                    }
                    const info = codeOf(id)+' · '+picker.summary(p);
                    if (choose.lastChild.textContent !== info) choose.lastChild.textContent = info;
                    rows.push(choose);
                }
                if (!rows.length) rows.push(node('p','匹配原卷 0 份'));
                replaceListRows(list,rows);
            }
            search.oninput=paint;
            paint();
        } catch(error) { list.textContent=error.message; }
    }

    function mountFilters(scope, host, onChange) {
        if (!host) return;
        const panel = host.closest('.question-filter-popover');
        const state = filters[scope];
        const bank = scope === 'bank';
        const typed = byId(bank ? 'filterType' : 'paperFilterType').closest('label');
        const graded = byId(bank ? 'filterDifficulty' : 'paperFilterDifficulty').closest('label');
        const keywords = panel.querySelector('.bank-keyword-filters');
        const setFilter = (key, value, label = value) => {
            if (value) state[key] = {value, label};
            else delete state[key];
        };
        function option(label, key, all, choices) {
            const [field, input] = selectControl(label);
            input.dataset.facet = key;
            setOptions(input, all, choices, state[key]?.value);
            input.onchange = () => {
                setFilter(key, input.value, input.selectedOptions[0].textContent);
                onChange();
            };
            return field;
        }
        const basic = node('div', '', 'facet-group');
        basic.append(typed, graded,
            option('题面', 'has_visual', '全部题面', [['true', '图表题'], ['false', '文字与公式题']]),
            option('组卷记录', 'bio_usage', '全部记录', [['unused', '首次使用'], ['used', '已使用']]),
            option('查重', 'duplicate_level', '全部试题', [['any', '全部疑似重复'], ...Object.entries(duplicateKinds), ['clear', '零候选']]));
        if (bank) basic.append(option('知识点状态', 'topic_state', '全部状态', [['pending', '待复核'], ['classified', '已归类']]));
        const knowledge = node('div', '', 'facet-group facet-knowledge');
        const roleField = option('考点范围', 'topic_role', '主次考点合计', Object.entries(roles));
        const role = roleField.querySelector('select');
        function updateRole() {
            const secondary = secondaryOnly(state.topic?.value || state.bio_section?.value);
            const active = taxonomyFilters.some(key => state[key]);
            role.disabled = !active || secondary;
            role.querySelector('option[value="primary"]').disabled = secondary;
            if (!active || secondary) delete state.topic_role;
            role.value = secondary ? 'secondary' : state.topic_role?.value || '';
        }
        const picker = taxonomyPicker(state, selection => {
            for (const [key, opt] of Object.entries(selection)) setFilter(key, opt?.value, opt?.label);
            updateRole();
            onChange();
        }, {onReady: updateRole});
        updateRole();
        knowledge.append(...picker.fields, roleField, picker.details);
        const provenance = node('div', '', 'facet-group facet-provenance');
        const sourceField = node('div', '', 'facet-origins');
        const sourcePicker = BioSources.mount(sourceField, {
            value: sourceFilters[scope],
            onChange(value) {
                sourceFilters[scope] = value;
                onChange();
            },
        });
        const numberField = node('label', '原题号');
        const number = node('input', '', 'glass-input');
        number.type = 'search';
        number.placeholder = '如 30 或 2（1）';
        number.maxLength = 100;
        number.value = state.original_number?.value || '';
        let latestNumber = number.value;
        const applyNumber = () => {
            const current = number.value.trim();
            if (latestNumber === current || !number.isConnected) return;
            latestNumber = current;
            setFilter('original_number', current);
            onChange();
        };
        number.addEventListener('change', applyNumber);
        number.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); applyNumber(); }
        });
        numberField.append(number);
        const [fromLabel, from] = selectControl('起始年份');
        const [toLabel, to] = selectControl('结束年份');
        const [singleLabel, single] = selectControl('指定年份');
        from.dataset.facet = 'bio_year_from';
        to.dataset.facet = 'bio_year_to';
        single.dataset.facet = 'paper_year';
        const yearFields = node('div', '', 'facet-year-fields');
        const mode = node('div', '', 'facet-modes');
        let range = Boolean(state.bio_year_from || state.bio_year_to);
        const chooseMode = next => {
            if (range === next) return;
            range = next;
            single.value = from.value = to.value = '';
            applyYears();
        };
        const singleBtn = button('单年', () => chooseMode(false));
        const rangeBtn = button('年份区间', () => chooseMode(true));
        const resetYear = button('全部年份', () => {
            single.value = from.value = to.value = '';
            applyYears();
        });
        mode.append(singleBtn, rangeBtn, resetYear);
        yearFields.append(mode, singleLabel, fromLabel, toLabel);
        function refreshYears() {
            singleLabel.hidden = range;
            fromLabel.hidden = toLabel.hidden = !range;
            singleBtn.setAttribute('aria-pressed', String(!range));
            rangeBtn.setAttribute('aria-pressed', String(range));
            resetYear.disabled = !state.paper_year && !state.bio_year_from && !state.bio_year_to;
        }
        function applyYears() {
            if (range && from.value && to.value && Number(from.value) > Number(to.value)) {
                [from.value, to.value] = [to.value, from.value];
            }
            setFilter('paper_year', range ? '' : single.value);
            setFilter('bio_year_from', range ? from.value : '');
            setFilter('bio_year_to', range ? to.value : '');
            refreshYears();
            onChange();
        }
        for (const input of [single, from, to]) input.onchange = applyYears;
        const message = node('p', '', 'facet-error');
        message.hidden = true;
        refreshYears();
        const paperButton = button('',()=>chooseOriginal(state.paper_id?.value,(id,title)=>{
            setFilter('paper_id',id,title);
            paperButton.textContent = title ? '原卷 · '+title : '按原卷选题';
            onChange();
        }));
        paperButton.classList.add('bb-choose-original');
        paperButton.textContent = state.paper_id ? '原卷 · '+state.paper_id.label : '按原卷选题';
        provenance.append(sourceField, numberField, yearFields, paperButton, message);
        const groups = [basic, provenance, knowledge, keywords];
        const tabs = node('nav', '', 'facet-tabs');
        tabs.setAttribute('aria-label', '筛选类别');
        const names = ['试题特征', '来源与年份', '考点目录', '组合检索'];
        let optionsPromise;
        async function loadOptions() {
            if (optionsPromise) return optionsPromise;
            message.hidden = true;
            optionsPromise = getJson('/api/bio/filter-options').then(data => {
                if (!provenance.isConnected) return;
                const years = data.years.map(y => [String(y), y + ' 年']);
                setOptions(single, '全部年份', years, state.paper_year?.value);
                setOptions(from, '最早年份', years, state.bio_year_from?.value);
                setOptions(to, '最近年份', years, state.bio_year_to?.value);
                sourcePicker.setSources(data.source_catalog ?? data.sources);
            }).catch(error => {
                message.hidden = false;
                message.replaceChildren(node('span', error.message), button('重试', loadOptions));
            }).finally(() => { optionsPromise = null; });
            return optionsPromise;
        }
        function switchGroup(index) {
            panel.dataset.facetTab = String(index);
            groups.forEach((group, i) => {
                group.hidden = i !== index;
                tabs.children[i].setAttribute('aria-pressed', String(i === index));
            });
            if (index === 1) loadOptions();
        }
        for (let index = 0; index < groups.length; index++) {
            const tab = button(names[index], () => switchGroup(index));
            tab.className = 'facet-tab';
            tabs.append(tab);
        }
        const header = panel.querySelector('.question-filter-popover-heading');
        header.querySelector('.facet-tabs')?.remove();
        header.prepend(tabs);
        host.replaceChildren(basic, provenance, knowledge);
        switchGroup(Number(panel.dataset.facetTab || 0));
        panel.refreshFacets = () => { if (panel.dataset.facetTab === '1') loadOptions(); };
    }

    function appendParams(params, scope) {
        const selection = filters[scope];
        BioSources.appendParams(params, sourceFilters[scope]);
        for (const key of filterKeys) {
            if (selection[key]) params.set(key, selection[key].value);
        }
    }

    function filterChips(scope, remount) {
        const chips = filterKeys.filter(key => filters[scope][key]).map(key => ({
            text: `${filterNames[key]} · ${filters[scope][key].label}`,
            clear: () => {
                delete filters[scope][key];
                const level = taxonomyFilters.indexOf(key);
                if (level >= 0) {
                    for (const child of taxonomyFilters.slice(level + 1)) delete filters[scope][child];
                }
                if (!taxonomyFilters.some(item => filters[scope][item])) delete filters[scope].topic_role;
                remount();
            }
        }));
        for (const mode of ['include', 'exclude']) {
            for (const name of sourceFilters[scope][mode]) {
                chips.push({
                    text: `${mode === 'include' ? '选中来源' : '排除来源'} · ${BioSources.displayName(name)}`,
                    clear() {
                        sourceFilters[scope][mode] = sourceFilters[scope][mode].filter(value => value !== name);
                        remount();
                    },
                });
            }
        }
        return chips;
    }

    function clearFilters(scope, initial = {}) {
        const names = value => Array.isArray(value) ? value : [value];
        sourceFilters[scope] = BioSources.normalize({
            include: names(initial.bio_source?.value || initial.source?.value),
            exclude: names(initial.bio_exclude_source?.value),
        });
        for (const key of filterKeys) {
            if (initial[key]?.value) filters[scope][key] = initial[key];
            else delete filters[scope][key];
        }
    }

    function openBank(initial) {
        byId('searchInput').value = '';
        selectWorkspace('bank', '题目管理');
        window.clearBankFilters(initial);
        if (activeSidebarTab !== 'bank') switchSidebarTab('bank');
    }

    async function openDiscipline(id) {
        try {
            const catalog = await getTaxonomy();
            const branch = catalog.disciplines.find(item => String(item.id) === String(id));
            if (branch) openBank({
                discipline: {value: branch.id, label: branch.title},
                topic_role: {value: 'primary', label: roles.primary},
            });
        } catch (error) {
            showToast(error.message, 'error');
        }
    }

    function openVisuals() {
        openBank({has_visual: {value: 'true', label: '图表题'}});
    }

    // Static topic names carry their role in the shape and accessibility tree.
    function topicBadge(name, role, {match = '', detail = ''} = {}) {
        const badge = node('b', name, 'md-topic');
        badge.dataset.topicRole = role;
        badge.setAttribute('role', 'note');
        const label = [roles[role], name, match].filter(Boolean).join(' · ');
        badge.setAttribute('aria-label', label);
        badge.title = detail ? label + '\n' + detail : label;
        if (match) badge.classList.add('md-topic-match');
        return badge;
    }

    function topicName(topic) {
        return editorCatalog?.get(topic.id)?.title || topic.title || topic.id;
    }

    function topicLabel(topic) {
        return `${roles[topic.role]} · ${topicName(topic)}`;
    }

    function questionIdentity(question) {
        const number = question.seq_num ?? question.id;
        const original = question.original_number ? `原题号 ${question.original_number}` : '';
        return [number ? `#${number}` : '', question.source || question.source_paper?.source,
            yearLabel(question.source_year ?? question.source_paper?.year), original].filter(Boolean).join(' · ');
    }

    function questionComparison(question, heading) {
        const section = node('section', '', 'bio-duplicate-item');
        const title = node('h3', heading);
        const identity = node('p', questionIdentity(question), 'bio-duplicate-meta');
        const excerpt = node('div', '', 'preview-box');
        section.append(title, identity, excerpt);
        return {section, excerpt};
    }

    function openCandidate(id) {
        byId('bioDuplicateDialog').close();
        locateQuestion({id});
    }

    // Preserve option labels from each source while pairing the same choice across papers.
    function comparisonParts(value) {
        const source = String(value || '').trim();
        const intact = {stem:source, options:[]};
        const environment = /\\begin\{choices\}([\s\S]*?)\\end\{choices\}\s*$/.exec(source);
        if (environment && !source.slice(0,environment.index).includes('\\begin{choices}')) {
            const [intro,...parts] = environment[1].split(/\\item(?![a-zA-Z])\s*/);
            if (intro.trim() || parts.length < 2 || parts.length > 26 || parts.some(text => !text.trim())) return intact;
            return {stem:source.slice(0,environment.index).trim(), options:parts.map(text => text.trim())};
        }
        const labels = [...source.matchAll(/^[ \t]*(?:\*\*)?([A-Z])[.．、)）](?:\*\*)?[ \t]*/gm)];
        const first = labels.map(m => m[1]).lastIndexOf('A');
        if (first === -1) return intact;
        const parts = labels.slice(first);
        if (parts.length < 2 || parts.some((m,i) => m[1] !== String.fromCharCode(65+i))) return intact;
        const options = parts.map((m,i) => source.slice(m.index+m[0].length, parts[i+1]?.index ?? source.length).trim());
        return options.every(Boolean) ? {stem:source.slice(0,parts[0].index).trim(), options} : intact;
    }

    function optionPermutation(left, right) {
        if (!left.length || left.length !== right.length) return null;
        const key = s => s.normalize('NFC').replace(/\s+/g, ' ').trim();
        const positions = new Map(right.map((item,i) => [key(item),i]));
        const order = left.map(item => positions.get(key(item)));
        if (positions.size !== right.length || order.includes(undefined) || new Set(order).size !== left.length) return null;
        return order.some((to,i) => to !== i) ? order : null;
    }

    // Highlight changed spans in the sanitized text. Keep equations, links and figures intact.
    function markPair(a,b) {
        function extract(element) {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            const runs = [], chars = [];
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                if (n.parentElement.closest('.katex,math,code,pre,svg,button,a')) continue;
                const letters = Array.from(n.data);
                runs.push({n, letters, start:chars.length});
                for (const c of letters) chars.push(c);
            }
            return {runs, chars};
        }
        const left = extract(a), right = extract(b);
        const x = left.chars, y = right.chars;
        let i = 0, j = 0, endX = x.length, endY = y.length;
        while (i < endX && j < endY && x[i] === y[j]) { i++; j++; }
        while (i < endX && j < endY && x[endX-1] === y[endY-1]) { endX--; endY--; }
        if (i === endX && j === endY) return;
        const leftFlags = new Uint8Array(x.length), rightFlags = new Uint8Array(y.length);
        leftFlags.fill(1, i, endX);
        rightFlags.fill(1, j, endY);
        const height = endX-i+1, width = endY-j+1;
        if (height * width <= 750000) {
            const lcs = new Uint16Array(height * width);
            for (let r=endX-1; r>=i; r--) for (let c=endY-1; c>=j; c--) {
                const k=(r-i)*width+c-j;
                lcs[k] = x[r] === y[c] ? 1+lcs[k+width+1] : Math.max(lcs[k+width],lcs[k+1]);
            }
            const start = i;
            while (i < endX && j < endY) {
                const k=(i-start)*width+j-start;
                if (x[i] === y[j]) {leftFlags[i++]=0; rightFlags[j++]=0;}
                else if (lcs[k+width] >= lcs[k+1]) i++;
                else j++;
            }
        }
        for (const [side,flags] of [[left,leftFlags],[right,rightFlags]]) {
            for (const {n,letters,start} of side.runs) {
                if (!flags.subarray(start,start+letters.length).includes(1)) continue;
                const fragment = document.createDocumentFragment();
                for (let from=0; from<letters.length;) {
                    let to = from+1;
                    while (to < letters.length && flags[start+from] === flags[start+to]) to++;
                    const part = letters.slice(from,to).join('');
                    fragment.append(flags[start+from] && part.trim() ? node('mark',part) : document.createTextNode(part));
                    from = to;
                }
                n.replaceWith(fragment);
            }
        }
    }

    function renderComparison(host, current, candidate, align) {
        const left = comparisonParts(current.content), right = comparisonParts(candidate.content);
        const order = optionPermutation(left.options, right.options);
        const letter = index => String.fromCharCode(index + 65);
        const signals = new Set(candidate.signals || []);
        const head = node('div','','bio-compare-evidence');
        host.replaceChildren(head);
        const category = duplicateKinds[candidate.classification] || '候选题';
        const score = Number.isFinite(candidate.similarity) ? ' · 相似度 ' + +(candidate.similarity * 100).toFixed(1) + '%' : '';
        head.append(node('strong',category + score));
        if (order) {
            const changes = order.map((to,i) => to === i ? '' : letter(i) + '→' + letter(to)).filter(Boolean);
            head.append(node('span','选项换序  ' + changes.join('  '),'is-change'));
            signals.delete('选项顺序有变化');
        }
        if (candidate.needs_visual_review) signals.add('请核对原始配图');
        for (const signal of signals) {
            head.append(node('span',signal,/差异|变化|换序|复核|核对|重排|变更/.test(signal) ? 'is-change' : ''));
        }
        if (order) {
            const toggle = button(align ? '按原顺序查看' : '按内容对齐', () => {
                renderComparison(host, current, candidate, !align);
                host.querySelector('.bio-compare-evidence button').focus();
            });
            head.append(toggle);
        }
        const grid = node('div','','bio-compare-grid');
        host.append(grid);
        for (const [q, label] of [[current,'当前试题'],[candidate,'候选试题']]) {
            const panel = node('header');
            panel.append(node('h3',label),node('div',questionIdentity(q)));
            if (q.source_paper?.title) panel.title = q.source_paper.title;
            grid.append(panel);
        }
        function pair(a, b, i, j) {
            const moved = order && i != null && order[i] !== i;
            const cells = [];
            for (const [content, index, question] of [[a,i,current],[b,j,candidate]]) {
                const wrapper = node('section','',moved ? 'is-moved' : '');
                const body = node('div','','preview-box');
                if (index != null && content != null) wrapper.append(node('span',letter(index),'bio-compare-letter'));
                wrapper.append(body);
                grid.append(wrapper);
                if (content == null) body.textContent = '—';
                else window.renderQuestionPreviewContent(body, content, {includeImages:true, imageLayouts:question.image_layouts});
                cells.push(body);
            }
            if (a !== b && !moved && a != null && b != null) markPair(...cells);
        }
        if (left.stem || right.stem) pair(left.stem, right.stem);
        for (let i=0; i<Math.max(left.options.length,right.options.length); i++) {
            const j = align && order ? order[i] : i;
            pair(left.options[i],right.options[j],i,j);
        }
    }

    async function openDuplicates(question) {
        const questionId = Number(question.id);
        if (!Number.isSafeInteger(questionId) || questionId <= 0) return;
        duplicateRequest?.abort();
        const request = new AbortController();
        duplicateRequest = request;
        const dialog = byId('bioDuplicateDialog');
        const status = byId('bioDuplicateStatus');
        const results = byId('bioDuplicateResults');
        results.replaceChildren();
        status.textContent = '正在读取查重结果…';
        if (!dialog.open) dialog.showModal();
        try {
            const data = await getJson(`/api/bio/questions/${questionId}/duplicates`, {signal: request.signal});
            if (duplicateRequest !== request || !dialog.open) return;
            status.textContent = data.count ? '' : '当前查重结果为 0 条。';
            if (!data.items.length) return;
            const current = {...question, ...data.current};
            const toolbar = node('div','','bio-compare-tools');
            const picker = node('select');
            picker.setAttribute('aria-label','选择候选题');
            const comparison = node('div','','bio-compare');
            data.items.forEach((candidate,i) => {
                picker.add(new Option((i+1) + ' / ' + data.count + '  ·  ' + questionIdentity(candidate), String(i)));
            });
            const prev = button('上一题', () => show(picker.selectedIndex-1));
            const next = button('下一题', () => show(picker.selectedIndex+1));
            const open = button('打开候选试题', () => openCandidate(data.items[picker.selectedIndex].id), true);
            toolbar.append(prev,picker,next,open);
            results.append(toolbar,comparison);
            function show(i) {
                if (!data.items[i]) return;
                picker.selectedIndex = i;
                prev.disabled = i === 0;
                next.disabled = i === data.items.length-1;
                renderComparison(comparison, current, data.items[i], true);
            }
            picker.onchange = () => show(picker.selectedIndex);
            if (data.count > data.items.length) status.textContent = '显示前 ' + data.items.length + ' 道候选题';
            show(0);
        } catch (error) {
            if (error.name !== 'AbortError' && duplicateRequest === request) status.textContent = error.message;
        }
    }

    async function openGroup(group) {
        groupRequest?.abort();
        const request = new AbortController();
        groupRequest = request;
        const dialog = byId('bioGroupDialog');
        const title = byId('bioGroupTitle');
        const status = byId('bioGroupStatus');
        const results = byId('bioGroupResults');
        title.textContent = group.title || '材料题组';
        status.textContent = '正在读取组题…';
        results.replaceChildren();
        if (!dialog.open) dialog.showModal();
        try {
            const paperId = encodeURIComponent(group.source_paper_id);
            const groupId = encodeURIComponent(group.id);
            const data = await getJson(`/api/bio/papers/${paperId}/groups/${groupId}`, {signal: request.signal});
            if (groupRequest !== request || !dialog.open) return;
            title.textContent = data.group.title || title.textContent;
            const questions = data.questions || [];
            status.textContent = `题组原有 ${data.expected_count ?? questions.length} 道小题 · 题库收录 ${questions.length} 道`;
            const actions = node('div', '', 'bio-actions');
            const add = button('全部加入试题篮', () => {
                if (!window.addQuestionsToCart(questions)) return;
                for (const control of document.querySelectorAll('[data-archive-add]')) {
                    if (!isInCart(control.dataset.archiveAdd)) continue;
                    control.disabled = true;
                    control.textContent = '已加入试题篮';
                }
                add.disabled = true;
                add.textContent = '已加入试题篮';
            }, true);
            add.disabled = !questions.length || questions.every(question => isInCart(question.id));
            if (questions.length && add.disabled) add.textContent = '已加入试题篮';
            actions.append(add);
            results.append(actions);
            const material = data.group.material?.trim();
            if (material) {
                const section = node('section', '', 'bio-duplicate-item');
                const body = node('div', '', 'preview-box');
                section.append(node('h3', '共用材料'), body);
                results.append(section);
                window.renderQuestionPreviewContent(body, material, {includeImages: true});
            }
            for (const question of questions) {
                const {section, excerpt} = questionComparison(question, getTypeText(question.question_type));
                results.append(section);
                const content = window.BioBank.withoutGroupMaterial(question, material);
                window.renderQuestionPreviewContent(excerpt, content, {includeImages: true, imageLayouts: question.image_layouts});
            }
        } catch (error) {
            if (error.name !== 'AbortError' && groupRequest === request) status.textContent = error.message;
        }
    }

    function withoutGroupMaterial(question, suppliedMaterial) {
        const content = (question.content || '').trimStart();
        const material = (suppliedMaterial || question.bio_group?.material || '').trim();
        if (!material || !content.startsWith(material)) return content;
        const tail = content.slice(material.length);
        return /^\s*\n/.test(tail) ? tail.trimStart() : content;
    }

    function difficultyText(estimate) {
        const score = Number.isFinite(estimate.score) ? ` · 量表 ${estimate.score}/12` : '';
        return `难度 · ${getEstimatedDifficultyText(estimate.level)}${score}`;
    }

    function editorAssessment() {
        const host = byId('bioDifficultyDetail');
        const target = host?.querySelector('[data-target]');
        if (!target) return null;
        const dimensions = {};
        for (const key of Object.keys(dimensionNames)) {
            const row = host.querySelector('[data-axis="'+key+'"]');
            const level = row.querySelector('select').value;
            dimensions[key] = {level: level === '' ? null : Number(level), evidence: row.querySelector('textarea').value.trim()};
        }
        if (Object.values(dimensions).every(d=>d.level===null && !d.evidence) && !target.dataset.assessed) return null;
        return {version:1, target:target.value.trim(), dimensions};
    }

    function validateAssessment(rating) {
        if (!rating) return true;
        const host = byId('bioDifficultyDetail');
        const fail = (control, message) => {
            window.switchQuestionEditorPanel('classification');
            host.querySelector('details').open = true;
            control.focus();
            window.showToast(message, 'error');
            return false;
        };
        if (!rating.target) return fail(host.querySelector('[data-target]'), '请填写参照人群。');
        const seen = new Set();
        for (const [key, d] of Object.entries(rating.dimensions)) {
            const row = host.querySelector('[data-axis="'+key+'"]');
            if (d.level === null) return fail(row.querySelector('select'), '请选择'+dimensionNames[key]+'等级。');
            if (d.evidence.length < 4 || new Set(d.evidence).size < 3 || seen.has(d.evidence))
                return fail(row.querySelector('textarea'), '请用 4–600 字单独说明'+dimensionNames[key]+'的判定依据。');
            seen.add(d.evidence);
        }
        return true;
    }

    let anchors;
    function renderDifficultyDetail(host, question) {
        const estimate = question?.difficulty_estimate;
        const details = node('details', '', 'bio-difficulty-detail');
        details.open = host.querySelector('details')?.open === true;
        const summary = node('summary');
        details.append(summary);
        const target = node('input', '', 'glass-input');
        target.value = estimate?.target ?? '全国中学生生物学联赛备赛者';
        target.maxLength = 100;
        target.dataset.target = '';
        if (estimate) target.dataset.assessed = '1';
        const targetLabel = node('label','参照人群');
        targetLabel.append(target);
        details.append(targetLabel);
        for (const [key,label] of Object.entries(dimensionNames)) {
            const axis = node('div');
            axis.dataset.axis = key;
            const select = node('select','','glass-select');
            select.setAttribute('aria-label', label+'等级');
            select.append(new Option('请选择',''),...[0,1,2,3].map(i=>new Option(i+' 分',i)));
            select.value = String(estimate?.dimensions?.[key]?.level ?? '');
            const evidence = node('textarea','','glass-input');
            evidence.value = estimate?.dimensions?.[key]?.evidence || '';
            evidence.rows = 2;
            evidence.maxLength = 600;
            evidence.placeholder = '填写本题对应的判断步骤或证据';
            evidence.setAttribute('aria-label', label+'依据');
            axis.append(node('strong',label),select,evidence);
            details.append(axis);
        }
        host.hidden = false;
        host.replaceChildren(details);
        const refresh = () => {
            for (const axis of host.querySelectorAll('[data-axis]')) {
                const level = axis.querySelector('select').value;
                axis.querySelector('select').title = anchors?.dimensions?.[axis.dataset.axis]?.anchors?.[level] || '';
            }
            const rating = editorAssessment();
            const scores = rating && Object.values(rating.dimensions).map(d=>d.level);
            let level = 'unrated';
            if (scores && scores.every(Number.isInteger)) {
                const score = scores.reduce((a,b)=>a+b,0);
                level = score >= 9 ? 'expert' : (score >= 6 || scores.includes(3)) ? 'hard' : score >= 3 ? 'medium' : 'easy';
                summary.textContent = difficultyText({score,level}) + ' · 复核依据';
            } else summary.textContent = '难度 · 填写四维评分';
            byId('editDifficulty').value = level;
        };
        refresh();
        details.oninput = () => {refresh(); window.renderEditorPaperMeta?.(); window.refreshEditorFeedback?.();};
        const loadAnchors = () => {
            if (anchors || !details.open) return;
            getJson('/api/bio/difficulty-rubric').then(data=>{
                anchors = data;
                if (details.isConnected) refresh();
            }).catch(()=>{});
        };
        details.ontoggle = loadAnchors;
        loadAnchors();
    }

    function appendQuestionBadges(host, question) {
        if (question) {
            const citation = question.source || question.source_paper?.source || '手工录入';
            const source = BioSources.label?.(question) || citation;
            const year = Object.hasOwn(question, 'source_year') ? question.source_year : question.source_paper?.year;
            const sourceBadge = node('span', source, 'bio-badge bio-source-badge');
            sourceBadge.classList.toggle('bio-league-source', source === '联赛真题');
            sourceBadge.classList.toggle('bio-author-source', source === '自主命题');
            sourceBadge.title = BioSources.corrected?.(question.source_paper?.title || citation) || `来源 · ${source}`;
            sourceBadge.setAttribute('aria-label', `来源 · ${source}`);
            const yearBadge = node('span', year ? `${year} 年` : '年份待补', 'bio-badge bio-year-badge');
            const numberBadge = node('span', `原题号 ${question.original_number || '待补'}`, 'bio-badge bio-number-badge');
            host.append(sourceBadge, yearBadge, numberBadge);
        }
        if (question?.has_visual) host.append(node('span', '图表题', 'bio-badge bio-visual-badge'));
        if (question?.bio_group) {
            const group = question.bio_group;
            const open = button('查看本组', event => {
                event.stopPropagation();
                openGroup(group);
            });
            open.classList.add('bio-group-badge');
            if (group.title) open.title = group.title;
            host.append(open);
        }
        if (question?.possible_duplicate_count > 0) {
            const review = button(`疑似重复 ${question.possible_duplicate_count}`, event => {
                event.stopPropagation();
                openDuplicates(question);
            });
            review.classList.add('bio-duplicate-badge');
            host.append(review);
        } else if (question?.duplicate_review_pending) {
            host.append(node('span', '查重待完成', 'bio-badge'));
        }
        const topics = question?.bio_topics || [];
        for (const topic of topics) {
            if (isCurrentEditorTopic(topic)) host.append(topicBadge(topicName(topic), topic.role));
        }
        if (question?.bio_topic_status === 'pending') {
            host.append(node('span', '知识点待复核', 'bio-badge bio-topic-review-badge'));
        }
        if (Number.isSafeInteger(question?.id) && question.id > 0) window.BioAnalysis?.appendUsage(host, question);
    }

    function isCurrentEditorTopic(topic) {
        return !topic.needs_review && Object.hasOwn(roles, topic.role) &&
            !(topic.role === 'primary' && secondaryOnly(topic.id)) &&
            (editorCatalog ? editorCatalog.has(topic.id) : /^\d+(?:\.\d+){2}$/.test(topic.id));
    }

    function editorValue() {
        return editorTopics.filter(isCurrentEditorTopic).map(({id, role}) => ({id, role}));
    }

    function editorDraftValue() {
        return editorTopics.map(topic => ({...topic}));
    }

    function validateEditorTopics(topics = editorValue()) {
        const primary = topics.filter(topic => topic.role === 'primary').length;
        const secondary = topics.filter(topic => topic.role === 'secondary').length;
        if (primary !== 1) return '请选择一个主考点。';
        if (secondary > maxSecondaryTopics) return `请保留至多 ${maxSecondaryTopics} 个次考点。`;
        if (new Set(topics.map(topic => topic.id)).size !== topics.length) return '请为每个知识点保留一个角色。';
        return '';
    }

    function hydrateEditor(record = {}) {
        editorOrigin = record;
        if (byId('editSource')) byId('editSource').value = record.source || record.source_paper?.source || '';
        refreshSourcePresets();
        const year = Object.hasOwn(record, 'source_year') ? record.source_year : record.source_paper?.year;
        if (byId('editSourceYear')) byId('editSourceYear').value = year ?? '';
        if (byId('editOriginalNumber')) byId('editOriginalNumber').value = record.original_number || '';
        editorTopics = Array.isArray(record.bio_topics) ? record.bio_topics.map(t => ({...t})) : [];
        renderDifficultyDetail(byId('bioDifficultyDetail'), record);
        window.renderEditorPaperMeta?.();
        renderEditorTopicChips();
        refreshEditorTopicPicker();
    }

    function renderEditorTopicChips() {
        const list = byId('bioEditorTags');
        if (!list) return;
        const current = editorTopics.filter(isCurrentEditorTopic);
        list.replaceChildren(...current.map(topic => {
            const remove = button(`${topicLabel(topic)} ×`, () => {
                editorTopics = editorTopics.filter(t => t !== topic);
                editorTopicChanged();
            });
            remove.setAttribute('aria-label', `移除 ${topicLabel(topic)}`);
            return remove;
        }));
        const constraint = byId('bioEditorTopicCounts');
        const primaryCount = current.filter(topic => topic.role === 'primary').length;
        constraint.textContent = `主考点 ${primaryCount}/1 · 次考点 ${current.length - primaryCount}/${maxSecondaryTopics}`;
        const historical = byId('bioEditorHistoricalTopics');
        const labels = editorTopics.filter(topic => !isCurrentEditorTopic(topic)).map(topic => topic.title || topic.id);
        historical.hidden = labels.length === 0;
        historical.textContent = labels.length ? `旧目录记录 · ${labels.join('、')}` : '';
    }

    function editorTopicChanged() {
        renderEditorTopicChips();
        refreshEditorTopicPicker();
        window.renderEditorPaperMeta?.();
        window.refreshEditorFeedback?.();
    }

    function editorCitation() {
        return {
            source_year: byId('editSourceYear')?.value.trim() || '',
            original_number: byId('editOriginalNumber')?.value.trim() || '',
        };
    }

    function savedCitation() {
        if (editorOrigin?.saved_citation) return editorOrigin.saved_citation;
        return {
            source: (editorOrigin?.source || '').trim(),
            source_year: String(editorOrigin?.source_year ?? ''),
            original_number: (editorOrigin?.original_number || '').trim(),
        };
    }

    function citationIssues(existing) {
        const saved = savedCitation();
        const current = editorCitation();
        const source = byId('editSource')?.value.trim() || '';
        if (existing && source === saved.source && current.source_year === saved.source_year
                && current.original_number === saved.original_number) return [];
        const hasValue = value => /[\p{L}\p{N}]/u.test(value)
            && !['待补', '待补充', '待定', '未知', '未分类', '手工录入', '来源待补', '原题号待补'].includes(value);
        const name = source.normalize('NFKC').replace(/(?<!\d)(?:19|20|21)\d{2}(?!\d)\s*(?:年度?)?/g, '').trim();
        return [
            ['editSource', '来源', hasValue(name), '请填写来源，例如联赛真题或学校考试。'],
            ['editSourceYear', '年份', /^[1-9]\d{3}$/.test(current.source_year), '请填写四位年份。'],
            ['editOriginalNumber', '原题号', hasValue(current.original_number), '请填写原题号，例如 30 或 2（1）。'],
        ].filter(([, , valid]) => !valid);
    }

    function validateEditorCitation(existing) {
        const invalid = citationIssues(existing)[0];
        if (!invalid) return true;
        window.switchQuestionEditorPanel('classification');
        const field = byId(invalid[0]);
        field.setCustomValidity(invalid[3]);
        field.focus();
        field.reportValidity();
        field.setCustomValidity('');
        return false;
    }

    function mountSourceFields() {
        const source = byId('editSource');
        const row = source.parentElement.parentElement;
        row.classList.add('bio-source-fields');
        const choices = node('datalist');
        choices.id = 'bioSourceChoices';
        let institutions = new Set();
        const refreshChoices = rows => {
            const items = BioSources.directory(rows);
            institutions = new Set(items.filter(item=>item.key.startsWith('institution:')).map(item=>item.name));
            choices.replaceChildren(...items.map(({name})=>new Option(name,name)));
        };
        refreshChoices([]);
        source.addEventListener('focus', async () => {
            try {
                const data = await getJson('/api/bio/filter-options');
                refreshChoices(data.source_catalog ?? data.sources);
                refreshSourcePresets();
            } catch { /* Keep the last source suggestions while the request is retried on focus. */ }
        });
        source.after(choices);
        source.placeholder = '选择或自填来源';
        source.required = true;
        source.setAttribute('list', choices.id);
        const presets = node('div', '', 'bio-origin-presets');
        const buttons = BioSources.presets.map(value => {
            const preset = button(value, () => {
                source.value = value;
                source.dispatchEvent(new Event('input', {bubbles:true}));
                source.dispatchEvent(new Event('change', {bubbles:true}));
            });
            preset.className = 'bio-origin-preset';
            presets.append(preset);
            return preset;
        });
        presets.setAttribute('role', 'group');
        presets.setAttribute('aria-label', '常用来源');
        refreshSourcePresets = () => {
            const name = source.value.trim();
            const original = editorOrigin?.source === name ? editorOrigin : name;
            const selected = name && (institutions.has(name) ? '培训机构' : BioSources.category(BioSources.label(original)));
            for (const preset of buttons) {
                preset.setAttribute('aria-pressed', String(selected === preset.textContent));
            }
        };
        refreshSourcePresets();
        source.addEventListener('input', refreshSourcePresets);
        for (const [id, title, placeholder] of [
            ['editSourceYear', '年份', '例如 2026'],
            ['editOriginalNumber', '原题号', '例如 30'],
        ]) {
            const field = node('div');
            const label = node('label', title, 'block text-[11px] font-medium text-slate-500 mb-1');
            label.htmlFor = id;
            const input = node('input', '', source.className);
            input.id = id;
            input.required = true;
            input.placeholder = placeholder;
            input.maxLength = id === 'editSourceYear' ? 4 : 100;
            if (id === 'editSourceYear') {
                input.inputMode = 'numeric';
                input.pattern = '[1-9][0-9]{3}';
                input.title = '请填写四位年份';
            }
            input.addEventListener('input', () => {
                window.renderEditorPaperMeta?.();
                window.refreshEditorFeedback?.();
            });
            field.append(label, input);
            row.append(field);
        }
        row.append(presets);
        source.addEventListener('change', () => {
            const match = source.value.match(/(?:^|\D)((?:19|20|21)\d{2})(?!\d)/);
            if (match && !byId('editSourceYear').value) {
                byId('editSourceYear').value = match[1];
                window.renderEditorPaperMeta?.();
                window.refreshEditorFeedback?.();
            }
        });
    }

    function mountEditor() {
        const host = byId('bioTopicEditor');
        const heading = node('h4', '知识点', 'font-semibold');
        const constraint = node('p', '', 'bio-duplicate-meta');
        constraint.id = 'bioEditorTopicCounts';
        constraint.setAttribute('aria-live', 'polite');
        const historical = node('p', '', 'bio-duplicate-meta');
        historical.id = 'bioEditorHistoricalTopics';
        const list = node('div', '', 'bio-actions');
        list.id = 'bioEditorTags';
        const controls = node('div', '', 'bio-filter-fields');
        const picker = taxonomyPicker({}, () => refreshEditorTopicPicker(), {
            topicPlaceholder: '选择知识点',
            onReady: index => {
                editorCatalog = index;
                renderEditorTopicChips();
                refreshEditorTopicPicker();
            },
        });
        const topic = picker.topic;
        const [roleLabel, role] = selectControl('考点范围');
        role.replaceChildren(...Object.entries(roles).map(([id, title]) => new Option(title, id)));
        const add = button('添加主考点', () => {
            if (add.disabled || (role.value === 'primary' && secondaryOnly(topic.value))) return;
            const entry = {id: topic.value, title: editorCatalog.get(topic.value).title, role: role.value};
            editorTopics = editorTopics.filter(existing => existing.id !== entry.id &&
                (entry.role !== 'primary' || existing.role !== 'primary' || !isCurrentEditorTopic(existing)));
            editorTopics.push(entry);
            editorTopicChanged();
        });
        refreshEditorTopicPicker = () => {
            const current = editorValue();
            const only = secondaryOnly(topic.value);
            const wasRestricted = role.options[0].disabled;
            role.options[0].disabled = only;
            if (only) role.value = 'secondary';
            else if (wasRestricted && !current.some(t => t.role === 'primary')) role.value = 'primary';
            const chosen = current.find(item => item.id === topic.value);
            const hasPrimary = current.some(item => item.role === 'primary');
            const secondaryCount = current.filter(item => item.role === 'secondary').length;
            add.textContent = role.value === 'secondary' ? '添加次考点' : hasPrimary ? '替换主考点' : '添加主考点';
            add.disabled = !editorCatalog?.has(topic.value) || !Object.hasOwn(roles, role.value) ||
                (role.value === 'secondary' ? Boolean(chosen) || secondaryCount >= maxSecondaryTopics : chosen?.role === 'primary');
        };
        focusEditorTopicPicker = picker.focus;
        role.addEventListener('change', refreshEditorTopicPicker);
        controls.append(...picker.fields, roleLabel, add, picker.details);
        host.replaceChildren(heading, constraint, list, historical, controls);
        renderEditorTopicChips();
        refreshEditorTopicPicker();
    }

    function mountShareDrop() {
        const drop = byId('libraryImportDrop');
        const input = byId('libraryImportFile');
        if (!drop || !input) return;
        drop.addEventListener('dragover', event => {
            event.preventDefault();
            drop.classList.toggle('is-over', !input.disabled);
        });
        drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
        drop.addEventListener('drop', event => {
            event.preventDefault();
            drop.classList.remove('is-over');
            if (input.disabled || !event.dataTransfer.files.length) return;
            input.files = event.dataTransfer.files;
            input.dispatchEvent(new Event('change', {bubbles:true}));
        });
    }
    document.addEventListener('DOMContentLoaded', mountShareDrop, {once:true});

    function mountImport() {
        const get = name => byId('bioImport' + name);
        const form = get('Form'), input = get('File'), drop = input.closest('label');
        const list = get('Rows'), detail = get('Preview'), status = get('Status');
        const all = get('All'), clear = get('Clear'), unselect = get('Unselect'), removeChecked = get('Remove');
        const pause = get('Pause'), confirm = byId('bioCommitBtn'), retry = get('Retry');
        const indicator = get('Indicator'), progress = get('Progress');
        const search = get('Search'), filter = get('Filter');
        const names = {queued:'排队中', checking:'读取中', invalid:'检查文件', error:'待重试',
            ready:'可加入', saving:'写入中', duplicate:'批内重复', conflict:'版本冲突',
            added:'已加入', existing:'已收录'};
        const entries = [];
        const saved = e => e.phase === 'added' || e.phase === 'existing';
        const issue = e => ['error','invalid','conflict'].includes(e.state);
        const eligible = e => e.state === 'ready';
        const chosen = e => eligible(e) && e.picked.size;
        let selected, rendered, job, lastRun, totalBytes = 0;
        const sizeText = bytes => bytes >= 1073741824 ? (bytes / 1073741824).toFixed(2) + ' GiB' :
            bytes >= 1048576 ? (bytes / 1048576).toFixed(2) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB';

        function discard(items) {
            const tokens = items.map(e=>e.token).filter(Boolean);
            if (tokens.length) fetch('/api/bio/import/discard', {method:'POST', keepalive:true,
                headers:{'Content-Type':'application/json'}, body:JSON.stringify({tokens})}).catch(()=>{});
            for (const e of items) e.token = null;
        }
        window.addEventListener?.('pagehide', () => discard(entries));

        // Identity is the server digest, independent of file name and network completion order.
        function classify() {
            const byId = new Map(), seen = new Map();
            for (const e of entries) {
                e.state = e.phase;
                if (!e.data || e.phase === 'error') continue;
                if (!byId.has(e.identity)) byId.set(e.identity, new Set());
                byId.get(e.identity).add(e.digest);
                const key=e.identity+'|'+e.digest;
                if (!seen.has(key) || saved(e)) seen.set(key, e);
            }
            for (const e of entries) {
                if (!e.data || e.phase === 'error') continue;
                e.editions = byId.get(e.identity).size > 1;
                if (e.phase !== 'ready') continue;
                if (seen.get(e.identity+'|'+e.digest) !== e) e.state = 'duplicate';
                else if (e.editions && !e.data.staged) e.state = 'conflict';
            }
        }
        function choose(e, yes) {
            e.version++;
            e.picked.clear();
            if (yes) e.data.questions.forEach((_,i) => {
                if (!e.archived.has(i+1)) e.picked.add(i+1);
            });
        }
        function describe(e) {
            if (e.error) return e.error;
            if (!e.data) return sizeText(e.file.size);
            const facts = [e.file.name];
            if (e.state === 'conflict') facts.push('同一试卷 ID 有多个版本，请保留一份');
            if (e.editions && e.data.staged) facts.push('同卷异版，分别保留');
            if (e.archived.size && !saved(e)) facts.push('已收录 ' + e.archived.size + ' 题');
            if (e.duplicates) facts.push('疑似重复 ' + e.duplicates + ' 题');
            return facts.join(' · ');
        }
        function matches(e, query, kind) {
            if (query && !e.search.includes(query)) return false;
            if (!kind) return true;
            if (kind === 'issue') return issue(e);
            if (kind === 'selected') return Boolean(chosen(e));
            if (kind === 'archived') return saved(e);
            return e.state === kind;
        }
        function showDetail(e) {
            selected = e;
            sync();
            if (detail.getBoundingClientRect().top > window.innerHeight * .75) detail.scrollIntoView({block:'start'});
        }
        // The short text may end in the middle of a Markdown table or an
        // emphasis marker. Keep the source untouched and render only plain text.
        function excerpt(raw) {
            const text=String(raw).replace(/(?:^|\s)#{1,6}\s+/g,' ')
                .replace(/\|[^\|]{0,70}\|.{0,70}?\|\s*:?-{2,}.*/,' 〔表格〕')
                .replace(/\*\*|__|`/g,'').replace(/\*([A-Za-z][^*]{0,90})\*/g,'$1')
                .replace(/(^|\s)\*([A-Za-z])/g,'$1$2').trim();
            return text+(raw.length>=180?'…':'');
        }
        function renderDetail(locked) {
            if (!selected) selected = entries.find(e=>e.data && !e.ui.row.hidden);
            const e = selected;
            if (!e?.data) {
                if (rendered) detail.replaceChildren();
                rendered = null;
                detail.hidden = true;
                form.parentElement.classList.remove('has-preview');
                return;
            }
            const disabled = locked || !eligible(e) || !e.data.staged;
            if (rendered?.data !== e.data || rendered.state !== e.state || rendered.archived !== e.archived.size) {
                detail.hidden = false;
                form.parentElement.classList.add('has-preview');
                const {paper, questions, group_count:groups} = e.data;
                const source = paper.source_category ? BioSources.label(paper) : '';
                const facts = [source, source!==paper.source && paper.source, yearLabel(paper.year),
                    questions.length+' 题', groups && groups+' 个题组'].filter(Boolean);
                const head=node('div','','bio-detail-head');
                const back=button('返回列表',()=>form.scrollIntoView({block:'start'}));
                back.className='md-text bio-back';
                head.append(node('h2',paper.title),back);
                const tools=node('div','','bio-pick-tools');
                const count=node('strong');
                tools.append(count);
                const pickAll=button('全选本卷',()=>{ choose(e,true); sync(); });
                const pickNone=button('取消选择',()=>{ choose(e,false); sync(); });
                pickAll.className=pickNone.className='md-text';
                if (eligible(e) && e.data.staged) tools.append(pickAll,pickNone);
                if (e.archived.size && e.archiveId) {
                    const open=button('查看原卷',()=>openArchive(e.archiveId));
                    open.className='md-tonal';
                    tools.append(open);
                }
                const index=node('ol','','bio-question-index'), boxes=[];
                questions.forEach((q,i)=>{
                    const position=i+1, present=e.archived.has(position);
                    const item=node('li'), label=node('label'), box=node('input');
                    box.type='checkbox';
                    box.setAttribute('aria-label','第 '+q.number+' 题');
                    box.onchange=()=>{
                        questions.forEach((other, j) => {
                            if (e.archived.has(j+1)) return;
                            if (i !== j && (!q.material_id || other.material_id !== q.material_id)) return;
                            if (box.checked) e.picked.add(j+1);
                            else e.picked.delete(j+1);
                        });
                        sync(e);
                    };
                    const meta=[q.section,'第 '+q.number+' 题',getTypeText(q.question_type),
                        q.difficulty_estimate && getEstimatedDifficultyText(q.difficulty_estimate.level),
                        q.has_visual && '图表题',q.group_title].filter(Boolean);
                    const body=node('span');
                    body.append(node('b',meta.join(' · ')));
                    if (q.excerpt) body.append(node('span',excerpt(q.excerpt)));
                    if (present && !saved(e)) body.append(node('small','已收录'));
                    label.append(box,body);
                    if(saved(e))box.hidden=true;
                    item.append(label);
                    index.append(item);
                    boxes.push(box);
                });
                detail.replaceChildren(head,node('p',facts.join(' · ')),tools,index);
                rendered={data:e.data,state:e.state,archived:e.archived.size,count,boxes,pickAll,pickNone};
            }
            if (rendered.version === e.version && rendered.disabled === disabled) return;
            rendered.version=e.version;
            rendered.disabled=disabled;
            const size=e.picked.size, available=e.data.questions.length-e.archived.size;
            rendered.pickAll.disabled=disabled || size===available;
            rendered.pickNone.disabled=disabled || !size;
            rendered.count.textContent=eligible(e) ? (e.data.staged?'已选 '+size+' / '+available+' 题':'当前服务支持整卷导入') : names[e.state];
            rendered.boxes.forEach((box,i)=>{
                box.disabled=disabled || e.archived.has(i+1);
                box.checked=e.archived.has(i+1) || (e.picked.has(i+1) && !['duplicate','conflict'].includes(e.state));
            });
        }
        function paintRow(e,locked) {
            const {row,box,show,title,subtitle,tag,remove,again}=e.ui;
            const key=[e.state,e.picked.size,e.archived.size,e.editions,e===selected,locked,!!job,e.error].join('|');
            if(e.lastPaint===key)return;
            e.lastPaint=key;
            row.dataset.state=e.state;
            box.hidden=saved(e);
            row.classList.toggle('is-current',e===selected);
            box.disabled=locked || !eligible(e);
            box.checked=!!chosen(e) && e.picked.size===e.data.question_count-e.archived.size;
            box.indeterminate=!!chosen(e) && !box.checked;
            show.disabled=!e.data;
            show.setAttribute('aria-pressed',String(e===selected));
            remove.disabled=!!job;
            again.hidden=e.phase!=='error';
            again.disabled=!!job;
            title.textContent=e.data?.paper.title || e.file.name;
            subtitle.textContent=describe(e);
            tag.textContent=eligible(e) ? e.picked.size+' / '+(e.data.question_count-e.archived.size)+' 题' : saved(e) ? names[e.state]+' '+e.archived.size+' 题' : names[e.state];
        }
        function meter(task) {
            indicator.hidden=!task;
            if(!task)return;
            const {done,batch,commit,paused}=task;
            const total=batch.length, ratio=done/total;
            const phase=done===total ? (commit?'写入完成':'读取完成') : paused?'已暂停':commit?'正在写入':'正在读取';
            indicator.dataset.mode=done===total?'done':paused?'paused':'running';
            get('Stage').textContent=phase;
            get('Done').textContent=done+' / '+total+' 份';
            get('Percent').textContent=Math.floor(100*ratio)+'%';
            progress.style.setProperty('--loaded',ratio*100+'%');
            progress.setAttribute('aria-valuenow',done);
            progress.setAttribute('aria-valuemax',total);
            progress.setAttribute('aria-valuetext',phase+' '+done+' / '+total+' 份');
        }
        function sync(changed) {
            if(changed)changed.version++;
            classify();
            const visible=!!entries.length, locked=!!job?.commit;
            const ready = entries.filter(eligible), checked=ready.filter(chosen);
            const total=checked.reduce((n,e)=>n+e.picked.size,0);
            const errors=entries.filter(e=>e.phase==='error').length, queued=entries.filter(e=>e.phase==='queued').length;
            const paused=job?.paused && !job.pending;
            form.dataset.running=job&&!paused?'true':'false';
            input.disabled=locked;
            clear.hidden=!visible;
            clear.disabled=!visible || !!job;
            confirm.hidden=!!job || !ready.length;
            confirm.disabled=!!job || !checked.length;
            confirm.textContent=total?'加入题库（'+total+' 题）':'加入题库';
            get('Queue').hidden=!visible;
            form.classList.toggle('has-files',visible);
            byId('studyUploadTitle').textContent=visible?'继续添加试卷':'选择或拖入 JSON 试卷文件';
            const info=byId('studyUploadInfo');
            info.hidden=!visible;
            info.textContent=visible?sizeText(totalBytes):'';
            get('Find').hidden=entries.length<5 && !search.value && !filter.value;

            unselect.disabled=locked;
            removeChecked.disabled=!!job;
            pause.hidden=!job;
            pause.disabled=!!job?.paused && !paused;
            pause.textContent=paused?(locked?'继续写入':'继续读取'):job?.paused?'正在暂停':'暂停';
            get('Stop').hidden=!paused;
            retry.hidden=!!job || !(errors+queued);
            retry.textContent=(queued?'继续读取':'重试')+'（'+(errors+queued)+'）';
            const query=search.value.trim().toLowerCase();
            let shown=0;
            for(const e of entries){
                const visible=matches(e,query,filter.value);
                if(e.ui.row.hidden===visible)e.ui.row.hidden=!visible;
                if(visible)shown++;
            }
            get('Count').textContent=(query || filter.value ? shown+' / ':'共 ')+entries.length+' 份文件';
            get('Empty').hidden=!!shown;
            const scope=ready.filter(e=>!e.ui.row.hidden);
            all.disabled=locked || !scope.length;
            all.checked=scope.length>0 && scope.every(e=>e.picked.size===e.data.question_count-e.archived.size);
            all.indeterminate=scope.some(chosen) && !all.checked;
            unselect.hidden=removeChecked.hidden=!scope.some(chosen);
            removeChecked.textContent='移出所选（'+scope.filter(chosen).length+'）';
            if(selected?.ui.row.hidden)selected=null;
            renderDetail(locked);
            for(const e of entries)paintRow(e,locked);
            meter(job || lastRun);
            const report=[];
            const sum=key=>entries.reduce((n,e)=>n+(e[key]||0),0);
            const count=pred=>entries.filter(pred).length;
            if(locked)report.push('本批 '+job.batch.length+' 份，共 '+job.questionCount+' 题');
            else if(ready.length)report.push('已选 '+checked.length+' 份，共 '+total+' 题');
            if(sum('imported'))report.push('新增 '+sum('imported')+' 题');
            const existing=count(e=>e.phase==='existing'), duplicates=count(e=>e.state==='duplicate'), issues=count(issue);
            if(existing)report.push('已收录 '+existing+' 份');
            if(duplicates)report.push('批内重复 '+duplicates+' 份');
            if(!job && queued)report.push(queued+' 份待读取');
            if(issues)report.push(issues+' 份待处理');
            if(sum('duplicates'))report.push('疑似重复 '+sum('duplicates')+' 题');
            status.textContent=report.join(' · ');
        }
        function removeRows(items) {
            if(job)return;
            const set=new Set(items);
            if(set.has(selected))selected=null;
            discard(items);
            for(let i=entries.length-1;i>=0;i--){
                const e=entries[i];
                if(set.has(e)){
                    totalBytes-=e.file.size;
                    e.ui.row.remove();
                    entries.splice(i,1);
                }
            }
            if(!entries.length){search.value='';filter.value='';}
            lastRun=null;
            sync();
        }
        function addFile(file) {
            const budget=window.MathBankLimits?.bio_package_bytes;
            const error=!/\.json$/i.test(file.name)?'请选择 JSON 试卷文件。':
                budget && file.size>budget?'本机单份试卷的处理上限为 '+sizeText(budget)+'。':
                !file.size?'文件为空，请重新选择。':'';
            const e={file,phase:error?'invalid':'queued',error,search:file.name.toLowerCase(),
                picked:new Set(),archived:new Set(),version:0,imported:0,duplicates:0};
            const row=node('li'), box=node('input');
            box.type='checkbox';
            box.setAttribute('aria-label','选择 '+file.name);
            box.onchange=()=>{choose(e,box.checked);sync(e);};
            const show=button('',()=>showDetail(e));
            show.className='bio-import-name';
            show.title='浏览题目 · '+file.name;
            show.setAttribute('aria-controls',detail.id);
            const title=node('strong'), subtitle=node('small');
            show.append(title,subtitle);
            const tag=node('span','','bio-import-tag');
            const remove=button('',()=>removeRows([e]));
            remove.append(icon('xmark'));
            remove.className='bio-import-link';
            remove.title='移除 '+file.name;
            remove.setAttribute('aria-label',remove.title);
            const again=button('重试',()=>run(false,[e]));
            again.className='bio-import-link';
            again.setAttribute('aria-label','重试 '+file.name);
            const tools=node('div','','bio-import-tools');
            tools.append(again,remove);
            row.append(box,show,tag,tools);
            e.ui={row,box,show,title,subtitle,tag,remove,again};
            entries.push(e);
            totalBytes+=file.size;
            list.append(row);
            return e;
        }

        async function processFile(e,commit) {
            const timeoutMs=window.MathBankTimeouts.UPLOAD_MS+Math.min(1800000,Math.ceil(e.file.size/1048576)*3000);
            const controller=new AbortController();
            const timeout=setTimeout(()=>controller.abort(),timeoutMs);
            const positions=commit?[...e.picked].sort((a,b)=>a-b):[];
            const submit=token=>{
                const body=new FormData();
                if(token)body.append('preview_token',token);
                else body.append('file',e.file);
                body.append('stage','true');
                if(commit) {
                    body.append('expected_digest',e.digest);
                    if(positions.length!==e.data.question_count)body.append('positions',JSON.stringify(positions));
                } else {
                    body.append('keep_preview','true');
                }
                return getJson(commit?'/api/bio/import':'/api/bio/import/preview',
                    {method:'POST',body,signal:controller.signal});
            };
            try {
                const token=commit && e.token;
                let result;
                try {result=await submit(token);}
                catch(error){
                    if(!token || error.status!==410)throw error;
                    result=await submit();
                }
                if(!result?.paper?.id || !Array.isArray(result.questions) ||
                   (commit ? !Number.isInteger(result.imported) : !/^[a-f0-9]{64}$/.test(result.package_digest))) {
                    throw new Error('请刷新页面，核对题库服务版本。');
                }
                if(commit){
                    e.token=null;
                    e.archiveId=result.paper.id;
                    e.imported+=result.imported;
                    e.duplicates+=result.duplicate_questions||0;
                    for(const position of result.selected_positions || positions) {
                        e.archived.add(position);
                        e.picked.delete(position);
                    }
                }else{
                    const same=e.digest===result.package_digest;
                    e.identity=result.original_id || result.paper.id;
                    e.token=result.preview_token;
                    e.digest=result.package_digest;
                    e.data=result;
                    e.search=(e.file.name+' '+result.paper.title).toLowerCase();
                    e.archived=new Set(result.existing_positions||[]);
                    if(e.archived.size)e.archiveId=result.paper.id;
                    if(same)e.archived.forEach(i=>e.picked.delete(i));
                    else choose(e,e.defaultSelection!==false);
                }
                e.phase=e.archived.size<e.data.question_count?'ready':e.imported?'added':'existing';
                if(saved(e) && e.token)discard([e]);
            } catch(error) {
                e.phase='error';
                e.error=error.name==='AbortError'?'处理超时，请重试。':
                    error instanceof TypeError?'请检查本机连接和源文件，再重试。':error.message;
            } finally {
                clearTimeout(timeout);
                e.version++;
            }
        }
        let paintTimer;
        // Limit the number of DOM passes on batches of small files. Keep the
        // actual request queue independent of animation frames and tab visibility.
        function refreshSoon() {
            if(!paintTimer)paintTimer=setTimeout(()=>{paintTimer=null;sync();},70);
        }
        function dispatch() {
            const task=job;
            const maxActive=task.commit?2:4;
            while(!task.paused && task.pending<maxActive && task.next<task.batch.length){
                const e=task.batch[task.next];
                const size=e.file.size;
                if(task.pending && task.bytes+size>150*1048576)break;
                task.next++;
                task.bytes+=size;
                task.pending++;
                e.phase=task.commit?'saving':'checking';
                e.error='';
                processFile(e,task.commit).then(()=>{
                    task.bytes-=size;
                    task.pending--;
                    task.done++;
                    dispatch();
                });
            }
            if(task.done===task.batch.length){
                task.paused=false;
                lastRun={...task,batch:{length:task.done}};
                job=null;
                clearTimeout(paintTimer);
                paintTimer=null;
                sync();
                if(task.commit && task.batch.some(e=>e.imported)){
                    window.refreshLibraryTransferViews();
                    if(document.body.dataset.workspace==='originals')loadPapers();
                }
            }else if(task.paused && !task.pending)sync();
            else refreshSoon();
        }
        function run(commit,batch) {
            if(job || !batch.length)return;
            if(!commit)discard(batch.filter(e=>e.token));
            const questionCount=commit ? batch.reduce((n,e)=>n+e.picked.size,0) : 0;
            job={commit,batch,questionCount,paused:false,done:0,next:0,pending:0,bytes:0};
            dispatch();
            sync();
        }
        function append(files) {
            if(job?.commit || !files.length)return;
            const batch=Array.from(files,addFile).filter(e=>e.phase==='queued');
            input.value='';
            search.value='';
            filter.value='';
            if(job) {
                job.batch.push(...batch);
                dispatch();
                sync();
            }else if(batch.length)run(false,batch);
            else sync();
        }
        input.addEventListener('change',()=>append(input.files));
        drop.addEventListener('dragover',event=>{
            event.preventDefault();
            if(!input.disabled)drop.classList.add('is-over');
        });
        drop.addEventListener('dragleave',()=>drop.classList.remove('is-over'));
        drop.addEventListener('drop',event=>{
            event.preventDefault();
            drop.classList.remove('is-over');
            append(event.dataTransfer.files);
        });
        all.onchange=()=>{
            for(const e of entries){
                if(e.ui.row.hidden)continue;
                if(eligible(e))choose(e,all.checked);
                if(e.phase==='queued' || e.phase==='checking')e.defaultSelection=all.checked;
            }
            sync();
        };
        unselect.onclick=()=>{all.checked=false;all.onchange();};
        removeChecked.onclick=()=>removeRows(entries.filter(e=>chosen(e) && !e.ui.row.hidden));
        clear.onclick=()=>removeRows([...entries]);
        search.oninput=filter.onchange=()=>sync();
        pause.onclick=()=>{
            if(!job)return;
            job.paused=!job.paused;
            if(!job.paused)dispatch();
            sync();
        };
        get('Stop').onclick=()=>{
            if(!job?.paused || job.pending)return;
            const task=job;
            job=lastRun=null;
            sync();
            if(task.commit && task.batch.some(e=>e.imported)){
                window.refreshLibraryTransferViews();
                if(document.body.dataset.workspace==='originals')loadPapers();
            }
        };
        retry.onclick=()=>run(false,entries.filter(e=>e.phase==='error' || e.phase==='queued'));
        form.addEventListener('submit',event=>event.preventDefault());
        confirm.addEventListener('click',()=>run(true,entries.filter(chosen)));
        sync();
    }

    const archiveKey = id => 'source:' + id;
    function replaceListRows(list, rows) {
        if (list.childElementCount !== rows.length || rows.some((row,i)=>list.children[i] !== row)) {
            list.replaceChildren(...rows);
        }
    }
    const codeOf = id => window.Campus?.paperCode?.(archiveKey(id)) || id;
    const usageOf = id => window.Campus?.usage?.(archiveKey(id)) || {count: 0, lastDate: ''};
    const favoriteKey = 'biobank.archive.favorites';
    let favoritePapers;
    window.addEventListener?.('biobank-preference', ({detail}) => {
        if (detail === favoriteKey) {
            favoritePapers = null;
            if (document.body.dataset.workspace !== 'originals') return;
            if (activeScope === 'star') loadPapers({refreshDetail:false});
            else refreshStars();
        }
    });
    let activeScope = '';
    let archiveTopics = {};
    let archiveMatches = new Map();
    let multiYears = new Set();
    let yearMode = 'single';
    let openRequested = '';
    let archiveReader;
    let lastListFilter = '';
    const scopeLabels = [['', '全部原卷'], ['star', '收藏'], ['used', '已有成绩'], ['fresh', '零记录']];
    let pendingRestore = null;

    function favoriteSet() {
        if (!favoritePapers) {
            try { favoritePapers = new Set(JSON.parse(BioPreferences.getItem(favoriteKey) || '[]')); }
            catch { favoritePapers = new Set(); }
        }
        return favoritePapers;
    }

    function setFavorite(ids, favorite) {
        const choices = favoriteSet();
        for (const id of ids) {
            if (favorite) choices.add(id);
            else choices.delete(id);
        }
        try { BioPreferences.setItem(favoriteKey, JSON.stringify([...choices])); }
        catch { showToast('本次收藏已保存在当前页面', 'info'); }
        if (activeScope === 'star' && !favorite) return loadPapers({refreshDetail:false});
        refreshStars();
    }

    function refreshStars() {
        for (const control of document.querySelectorAll('#originalsWorkspaceSection [data-ph-star]')) {
            const starred = favoriteSet().has(control.dataset.phStar);
            if (control.getAttribute('aria-pressed') === String(starred)) continue;
            const title = starred ? '取消收藏' : '收藏原卷';
            control.setAttribute('aria-pressed', String(starred));
            control.setAttribute('aria-label', title);
            control.title = title;
            control.firstElementChild.className = (starred ? 'fa-solid' : 'fa-regular') + ' fa-star';
        }
    }

    function icon(name) {
        const el = node('i', '', 'fa-solid fa-' + name);
        el.setAttribute('aria-hidden', 'true');
        return el;
    }

    function starButton(id) {
        const star = button('', () => setFavorite([id], !favoriteSet().has(id)));
        star.className = 'ph-star';
        star.dataset.phStar = id;
        star.append(icon('star'));
        return star;
    }

    function setScope(scope) {
        activeScope = scope;
        for (const b of byId('phScope').children) b.setAttribute('aria-pressed', String(b.dataset.scope === scope));
    }

    function renderMultiYears() {
        const host = byId('phYears');
        const years = [...byId('bioPapersYear').options].map(o => o.value).filter(Boolean);
        multiYears = new Set([...multiYears].filter(y => years.includes(y)));
        host.replaceChildren(...years.map(year => {
            const b = button(year === 'unknown' ? '年份待补' : year, () => {
                if (multiYears.has(year)) multiYears.delete(year);
                else multiYears.add(year);
                b.setAttribute('aria-pressed', String(multiYears.has(year)));
                loadPapers({refreshDetail:false});
            });
            b.setAttribute('aria-pressed', String(multiYears.has(year)));
            return b;
        }));
    }

    function chooseYears(mode) {
        const year = byId('bioPapersYear');
        if (mode === 'many' && yearMode !== 'many') {
            multiYears.clear();
            const from = byId('bioPapersFrom').value;
            const to = byId('bioPapersTo').value;
            if (yearMode === 'single' && year.value) multiYears.add(year.value);
            if (yearMode === 'range' && (from || to)) {
                for (const {value} of year.options) {
                    if (+value && (!from || +value >= +from) && (!to || +value <= +to)) multiYears.add(value);
                }
            }
            renderMultiYears();
        }
        const previous = yearMode;
        yearMode = mode;
        setPeriod(mode === 'range');
        if (previous === 'many' && mode === 'single') year.value = multiYears.size === 1 ? [...multiYears][0] : '';
        byId('phYears').hidden = mode !== 'many';
        byId('phMulti').setAttribute('aria-pressed', String(mode === 'many'));
        byId('bioPapersPeriod').setAttribute('aria-pressed', String(mode === 'range'));
        byId('bioPapersPeriod').textContent = mode === 'range' ? '单年' : '区间';
        byId('phMulti').textContent = mode === 'many' ? '单年' : '多选';
        year.hidden = mode !== 'single';
        byId('phYearsSummary').hidden = mode !== 'many';
    }

    function addArchiveControls(reload, schedule) {
        const form = byId('bioPapersForm');
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || event.defaultPrevented || document.body.dataset.workspace !== 'originals') return;
            if (document.querySelector('[aria-modal=true]:not([aria-hidden=true]):not(.hidden), dialog[open]')) return;
            const focus = byId('phFocus');
            if (focus?.getAttribute('aria-pressed') === 'true') focus.click();
        });
        const head = node('div', '', 'ph-head');
        const scope = node('div', '', 'ph-tabs');
        scope.id = 'phScope';
        scope.setAttribute('role', 'group');
        scope.setAttribute('aria-label', '试卷范围');
        for (const [id, label] of scopeLabels) {
            const b = button(label, () => { setScope(id); reload(); });
            b.dataset.scope = id;
            scope.append(b);
        }
        const more = button('更多筛选', () => {
            advanced.hidden = !advanced.hidden;
            more.setAttribute('aria-expanded', String(!advanced.hidden));
        });
        more.id = 'phMore';
        more.setAttribute('aria-controls', 'phFilters');
        more.setAttribute('aria-expanded', 'false');
        more.prepend(icon('sliders'));
        form.querySelector('.archive-filter-actions').prepend(more);
        const intake = button('导入试卷', () => window.Campus.importPage('paper'));
        intake.prepend(icon('file-import'));
        const years = node('div', '', 'ph-years');
        years.id = 'phYears';
        years.hidden = true;
        const controls = form.querySelector('.archive-filter-actions');
        controls.append(intake);
        head.append(scope, controls);
        form.prepend(head);
        setScope('');
        const multi = button('多选', () => {
            chooseYears(yearMode === 'many' ? 'single' : 'many');
            reload();
        });
        multi.id = 'phMulti';
        multi.setAttribute('aria-controls', 'phYears');
        const mode = node('div', '', 'ph-mode');
        form.querySelector('.archive-period-bar').append(mode);
        mode.append(multi, byId('bioPapersPeriod'));
        byId('bioPapersPeriod').textContent = '区间';
        const summary = node('div', '', 'ph-year-summary');
        summary.id = 'phYearsSummary';
        summary.hidden = true;
        form.querySelector('.archive-years').append(summary);
        byId('bioPapersTitle').placeholder = '卷名、卷号、来源或年份';
        form.querySelector('label[for=bioPapersTitle]').textContent = '搜索原卷';
        byId('bioPapersSort').append(new Option('最近成绩日期', 'recent'), new Option('成绩次数最多', 'used'));
        form.append(years);

        const advanced = node('div', '', 'ph-filters');
        advanced.id = 'phFilters';
        advanced.hidden = true;
        const pick = (label, id, base, choices) => {
            const [field, select] = selectControl(label);
            select.id = id;
            if (choices) setOptions(select, base, choices);
            else select.replaceChildren(...[...byId(base).options].map(opt => new Option(opt.textContent, opt.value)));
            select.onchange = reload;
            advanced.append(field);
        };
        const range = (title, id, lo, hi, min=0, max=99999) => {
            const group = node('div', '', 'ph-range');
            const pair = node('div');
            for (const [kind, placeholder] of [['Min', lo], ['Max', hi]]) {
                const field = node('input');
                field.id = id + kind;
                field.type = 'number';
                field.min = min;
                field.max = max;
                field.step = id === 'phCoefficient' ? '0.001' : '1';
                field.placeholder = placeholder;
                field.setAttribute('aria-label', title + placeholder);
                field.oninput = schedule;
                if (pair.childNodes.length) pair.append(node('span', '至'));
                pair.append(field);
            }
            group.append(node('span', title), pair);
            advanced.append(group);
        };
        range('试卷题量', 'phCount', '最少', '最多', 1);
        range('整卷难度系数', 'phCoefficient', '0.000', '1.000', 0, 1);
        pick('题型', 'phType', 'filterType');
        pick('试题难度', 'phDifficulty', 'filterDifficulty');
        pick('题面', 'phVisual', '全部题面', [['true','图表题'], ['false','文字与公式题']]);
        const picker = taxonomyPicker({}, state => {
            archiveTopics = state;
            reload();
        });
        const taxonomy = node('div', '', 'ph-topics');
        taxonomy.id = 'phTopics';
        taxonomy.append(...picker.fields);
        advanced.append(taxonomy);
        pick('考点范围', 'phRole', '主次考点合计', Object.entries(roles));
        range('图表题占比（%）', 'phRatio', '最低', '最高', 0, 100);
        range('匹配题数', 'phHits', '最少', '最多');
        const chips = node('div', '', 'ph-active-filters');
        chips.id = 'phActiveFilters';
        chips.setAttribute('role','group');
        chips.setAttribute('aria-label','已选筛选条件');
        form.append(advanced, chips);
        const batch = button('收藏所选', () => {
            const ids = [...byId('bioPapersList').querySelectorAll('.archive-checked [data-paper-id]')].map(el => el.dataset.paperId);
            setFavorite(ids, true);
        });
        batch.prepend(icon('star'));
        byId('archiveDeleteSelected').before(batch);
    }

    function syncArchiveChips() {
        const fields = [...byId('phFilters').querySelectorAll('input[type=number], select')].filter(el => el.value);
        const chips = byId('phActiveFilters');
        const limits = {phCount:'题量',phCoefficient:'难度系数',phRatio:'图表占比',phHits:'匹配题数'};
        chips.replaceChildren(...fields.map((field, index) => {
            const base = field.id.replace(/(Min|Max)$/, '');
            const label = field.tagName === 'SELECT' ? field.selectedOptions[0].textContent :
                limits[base] + (field.id.endsWith('Min') ? ' ≥ ' : ' ≤ ') + field.value + (base === 'phRatio' ? '%' : '');
            const chip = button('', () => {
                field.value = '';
                field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', {bubbles:true}));
                syncArchiveChips();
                (chips.children[index] || chips.lastElementChild || byId('phMore')).focus({preventScroll:true});
            });
            chip.setAttribute('aria-label', '移除筛选 ' + label);
            chip.append(node('span', label), icon('xmark'));
            return chip;
        }));
        byId('phMore').replaceChildren(icon('sliders'), fields.length ? '更多筛选 · ' + fields.length : '更多筛选');
    }

    function archiveCriteria(params) {
        const filter = new URLSearchParams(params);
        const search = byId('bioPapersTitle').value.trim();
        if (search) filter.set('keyword', search);
        if (activeScope) filter.set('scope', activeScope);
        if (yearMode === 'many') {
            for (const y of multiYears) filter.append('years', y);
            byId('phYearsSummary').textContent = multiYears.size ? '已选 ' + multiYears.size + ' 年' : '全部年份';
        }
        for (const input of byId('phFilters').querySelectorAll('input[type=number]')) {
            if (input.value) filter.set(input.id, input.value);
        }
        syncArchiveChips();
        return filter;
    }

    const archiveSearchIndex = new WeakMap();
    function filterArchive(papers, criteria) {
        const terms = (criteria.get('keyword') || '').split(/\s+/).map(BioSources.searchTerm).filter(Boolean);
        const sources = {include:criteria.getAll('bio_source'),exclude:criteria.getAll('bio_exclude_source')};
        const year = criteria.get('year'), unknown = criteria.has('unknown_year');
        const from = criteria.get('year_from'), to = criteria.get('year_to');
        const kind = criteria.get('paper_kind'), level = criteria.get('paper_level');
        const low = Number(criteria.get('coefficient_min') ?? 0), high = Number(criteria.get('coefficient_max') ?? 1);
        if (!(0 <= low && low <= high && high <= 1)) throw Error('难度系数范围为 0 至 1，起点应小于等于终点。');
        if (from && to && +from > +to) throw Error('请选择早于或等于结束年份的起始年份。');
        const matchRange = (id, value) => {
            const min = criteria.get(id+'Min'), max = criteria.get(id+'Max');
            if (!min && !max) return true;
            return value != null && (!min || value >= +min) && (!max || value <= +max);
        };
        const result = papers.filter(p => {
            if (unknown && p.year != null || year && String(p.year) !== year) return false;
            if ((from || to) && (p.year == null || from && p.year < +from || to && p.year > +to)) return false;
            if (kind && p.paper_kind !== kind || level && p.difficulty_level !== level) return false;
            if (!matchRange('phCoefficient',p.difficulty_coefficient) || !BioSources.matches(sources,p)) return false;
            if (yearMode === 'many' && multiYears.size && !multiYears.has(String(p.year ?? 'unknown'))) return false;
            if (activeScope === 'star' && !favoriteSet().has(p.id)) return false;
            if (activeScope === 'used' && !usageOf(p.id).count) return false;
            if (activeScope === 'fresh' && usageOf(p.id).count) return false;
            if (terms.length) {
                let target = archiveSearchIndex.get(p);
                if (!target) {
                    target = [p.title, BioSources.corrected(p.title), BioSources.labelsForSearch(p), p.id, codeOf(p.id), p.year??''].join(' ').normalize('NFKC').toLowerCase().replace(/\s/g,'');
                    archiveSearchIndex.set(p,target);
                }
                if (!terms.every(t=>target.includes(t))) return false;
            }
            return matchRange('phCount', p.expected_count)
                && matchRange('phHits', p.matching_ids?.length ?? p.question_count)
                && matchRange('phRatio', p.question_count ? 100*p.visual_count/p.question_count : null);
        });
        const sort = byId('bioPapersSort').value;
        // The API's default order supplies the tie-breaks for every stable sort.
        if (sort === 'year_asc') result.sort((a,b)=>(a.year ?? Infinity)-(b.year ?? Infinity));
        if (sort === 'count_desc') result.sort((a,b)=>b.expected_count-a.expected_count);
        if (sort === 'difficulty_asc' || sort === 'difficulty_desc') {
            const direction = sort === 'difficulty_asc' ? 1 : -1;
            result.sort((a,b)=>Number(a.difficulty_coefficient == null)-Number(b.difficulty_coefficient == null)
                || direction*(a.difficulty_coefficient-b.difficulty_coefficient));
        }
        if (sort === 'title_asc') {
            // SQLite NOCASE folds ASCII letters only.
            const titles = new Map(result.map(p=>[p,p.title.replace(/[A-Z]/g,letter=>letter.toLowerCase())]));
            result.sort((a,b)=>titles.get(a) < titles.get(b) ? -1 : titles.get(a) > titles.get(b) ? 1 : 0);
        }
        if (sort === 'recent') result.sort((a,b)=>String(usageOf(b.id).lastDate || '').localeCompare(usageOf(a.id).lastDate || ''));
        if (sort === 'used') result.sort((a,b)=>usageOf(b.id).count-usageOf(a.id).count);
        return result;
    }

    function markArchiveSelection(entry, selected) {
        if (entry.getAttribute('aria-pressed') === String(selected)) return;
        entry.setAttribute('aria-pressed', String(selected));
        if (selected) entry.setAttribute('aria-current', 'true');
        else entry.removeAttribute('aria-current');
    }

    function limitYears() {
        const from = byId('bioPapersFrom');
        const to = byId('bioPapersTo');
        for (const option of from.options) {
            option.disabled = Boolean(to.value && option.value && Number(option.value) > Number(to.value));
        }
        for (const option of to.options) {
            option.disabled = Boolean(from.value && option.value && Number(option.value) < Number(from.value));
        }
    }

    function setPeriod(interval) {
        const mode = byId('bioPapersPeriod');
        const year = byId('bioPapersYear');
        const from = byId('bioPapersFrom');
        const to = byId('bioPapersTo');
        mode.setAttribute('aria-expanded', String(interval));
        mode.textContent = interval ? '选择单年' : '选择区间';
        byId('bioPapersForm').classList.toggle('archive-interval', interval);
        year.hidden = interval;
        byId('bioPapersInterval').hidden = !interval;
        if (interval) {
            from.value = year.value === 'unknown' ? '' : year.value;
            to.value = '';
        } else {
            year.value = from.value && from.value === to.value ? from.value : '';
        }
        limitYears();
    }

    function resetArchiveFilters() {
        clearTimeout(archiveSearchTimer);
        byId('bioPapersForm').reset();
        archiveSources.clear({silent: true});
        setScope('');
        archiveTopics = {};
        const picker = taxonomyPicker({}, state => {
            archiveTopics = state;
            loadPapers({refreshDetail:false});
        });
        byId('phTopics').replaceChildren(...picker.fields);
        multiYears.clear();
        chooseYears('single');
        byId('bioPapersYear').value = '';
    }

    function refreshArchiveOptions(data) {
        const {years, sources, has_unknown_year: unknown} = data;
        const signature = JSON.stringify([years, sources, data.source_counts, data.source_catalog, unknown]);
        if (signature === archiveChoiceSignature) return;
        archiveChoiceSignature = signature;
        const options = years.map(year => [String(year), year + ' 年']);
        const refresh = (id, first, items) => {
            const select = byId(id);
            setOptions(select, first, items, select.value);
        };
        archiveSources.setSources(data.source_catalog ?? sources, data.source_catalog ? null : data.source_counts);
        refresh('bioPapersYear', '全部年份', unknown ? [...options, ['unknown', '年份待补']] : options);
        refresh('bioPapersFrom', '最早年份', [...options].reverse());
        refresh('bioPapersTo', '最晚年份', options);
        renderMultiYears();
        limitYears();
    }

    function archiveParams() {
        const params = new URLSearchParams();
        const year = byId('bioPapersYear');
        if (yearMode === 'range') {
            const from = byId('bioPapersFrom').value;
            const to = byId('bioPapersTo').value;
            if (from) params.set('year_from', from);
            if (to) params.set('year_to', to);
        } else if (yearMode === 'single' && year.value === 'unknown') params.set('unknown_year', 'true');
        else if (yearMode === 'single' && year.value) params.set('year', year.value);
        archiveSources.appendParams(params);
        params.set('metrics','true');
        for (const [key, id] of [['paper_kind','phPaperKind'],['paper_level','phPaperLevel'],
            ['coefficient_min','phCoefficientMin'], ['coefficient_max','phCoefficientMax'],
            ['item_type','phType'],['item_difficulty','phDifficulty'],['visual','phVisual'],['topic_role','phRole']]) {
            const value = byId(id).value;
            if (value) params.set(key, value);
        }
        const path = archiveTopics.topic || archiveTopics.bio_section || archiveTopics.discipline;
        if (path) params.set('topic_path', path.value);
        const sort = byId('bioPapersSort').value;
        if (sort && !['year_desc','used','recent'].includes(sort)) params.set('sort', sort);
        return params;
    }

    function mountArchiveFilters() {
        const reload = () => loadPapers({refreshDetail: false});
        addArchiveControls(reload, schedule);
        byId('bioPapersForm').addEventListener('submit', event => {
            event.preventDefault();
            reload();
        });
        for (const id of ['bioPapersYear', 'bioPapersFrom', 'bioPapersTo', 'bioPapersSort', 'phPaperKind', 'phPaperLevel']) {
            byId(id).addEventListener('change', () => {
                limitYears();
                reload();
            });
        }
        byId('bioPapersPeriod').addEventListener('click', () => {
            chooseYears(yearMode === 'range' ? 'single' : 'range');
            reload();
        });
        const search = byId('bioPapersTitle');
        function schedule(event) {
            clearTimeout(archiveSearchTimer);
            ++papersLoad;
            byId('bioAnalyzeFilteredPapers').disabled = true;
            window.BankDelete.suspendArchives();
            if (!event?.isComposing) archiveSearchTimer = setTimeout(reload, event?.target ? 55 : 250);
        }
        // Let both clicks settle before making a single filtered request.
        archiveSources = BioSources.mountArchive(byId('bioPapersSource'), {onChange:schedule});
        search.addEventListener('input', schedule);
        search.addEventListener('compositionend', schedule);
        byId('bioPapersReset').addEventListener('click', () => {
            resetArchiveFilters();
            reload();
        });
        byId('bioAnalyzeFilteredPapers').addEventListener('click', () => {
            if (archiveResultIds.length) window.BioAnalysis.compareOriginals([...archiveResultIds]);
        });
    }

    const archiveCards = new WeakMap();
    function renderArchiveEntry(paper, selected) {
        const usage = usageOf(paper.id);
        const cached = archiveCards.get(paper);
        if (cached && cached.count === usage.count && cached.date === usage.lastDate) {
            markArchiveSelection(cached.entry, paper.id === selected.id);
            return cached.entry;
        }
        const entry = button('', () => {
            if (loadedArchivePaperId !== paper.id) loadPaper(paper.id);
            const view = byId('originalsWorkspaceSection');
            if (view.clientWidth < 730 || byId('bioPaperDetail').getBoundingClientRect().top < view.getBoundingClientRect().top) {
                byId('bioPaperDetail').scrollIntoView({block:'start'});
            }
        });
        entry.className = 'bio-paper-result';
        entry.dataset.paperId = paper.id;
        markArchiveSelection(entry, paper.id === selected.id);
        const size = paper.expected_count ?? paper.question_count;
        const top = node('span', '', 'ph-card-top');
        top.append(node('span', codeOf(paper.id), 'ph-code'), node('span', yearLabel(paper.year)));
        const info = node('span', '', 'ph-card-meta');
        const count = size === paper.question_count ? size + ' 题' : '在库 ' + paper.question_count + ' / ' + size + ' 题';
        info.append(node('span', kindLabel(paper),'ph-kind'), node('span', BioSources.label(paper)), node('span', count),
            node('span', difficultyLabel(paper)));
        if (paper.matching_ids) info.append(node('span', '匹配 ' + paper.matching_ids.length + ' 题', 'ph-highlight'));
        if (usage.count) info.append(node('span', '成绩 ' + usage.count + ' 次', 'ph-highlight'));
        entry.append(top, node('strong', BioSources.corrected(paper.title)), info);
        if (usage.count && usage.lastDate) entry.append(node('span', '最近成绩 ' + usage.lastDate, 'ph-card-date'));
        archiveCards.set(paper, {entry,count:usage.count,date:usage.lastDate});
        return entry;
    }

    // Retain the full index and at most one question-level result for this visit.
    // Each result stays in the API's order, even while the user sorts or narrows it.
    let archiveIndex, archiveItemQuery, archiveNeedsDetail = false;
    function invalidateArchive() {
        ++papersLoad;
        clearTimeout(archiveSearchTimer);
        archiveSearchTimer = null;
        archiveIndex = archiveItemQuery = null;
        archiveListRequest?.controller.abort();
        archiveListRequest = null;
        if (archiveDetailRequest) {
            ++paperLoad;
            archiveDetailRequest.abort();
            archiveDetailRequest = null;
        }
        archiveNeedsDetail = true;
    }
    window.addEventListener?.('mathbank-question-mutated', () => {
        if (document.body.dataset.workspace === 'originals') loadPapers();
        else invalidateArchive();
    });

    async function loadPapers({refreshDetail = true} = {}) {
        const restoring = pendingRestore;
        if (refreshDetail) byId('originalsWorkspaceSection').classList.remove('ph-focus');
        if (refreshDetail) invalidateArchive();
        refreshDetail ||= archiveNeedsDetail || !!restoring || !!openRequested;
        clearTimeout(archiveSearchTimer);
        archiveSearchTimer = null;
        const generation = ++papersLoad;
        const detailAtStart = paperLoad;
        const list = byId('bioPapersList');
        const topAtRequest = list.scrollTop;
        const status = byId('bioPapersStatus');
        const analyze = byId('bioAnalyzeFilteredPapers');
        const params = archiveParams();
        const criteria = archiveCriteria(params);
        const query = new URLSearchParams({metrics:'true'});
        for (const key of ['item_type','item_difficulty','visual','topic_role','topic_path']) {
            if (params.has(key)) query.set(key,params.get(key));
        }
        const key = query.toString();
        if (archiveListRequest && archiveListRequest.key !== key) {
            archiveListRequest.controller.abort();
            archiveListRequest = null;
        }
        try {
            const all = key === 'metrics=true';
            let source = all ? archiveIndex : archiveItemQuery?.key === key ? archiveItemQuery.data : null;
            if (!source) {
                analyze.disabled = true;
                window.BankDelete.suspendArchives();
                archiveResultIds = [];
                status.textContent = '正在搜索原卷…';
                if (!archiveListRequest) {
                    const controller = new AbortController();
                    const pending = Promise.all([
                        getJson(`/api/bio/papers?${query}`, {signal: controller.signal}),
                        refreshDetail ? window.Campus?.refresh?.(false,false)?.catch(()=>{}) : null
                    ]);
                    archiveListRequest = {key,controller,pending};
                }
                [source] = await archiveListRequest.pending;
                if (generation !== papersLoad) return;
                archiveListRequest = null;
                if (all) archiveIndex = source;
                else archiveItemQuery = {key,data:source};
                refreshArchiveOptions(source);
                // Year or source choices may have changed after a deletion.
                if (archiveParams().toString() !== params.toString()) return loadPapers({refreshDetail:false});
            }
            const data = {...source,papers:filterArchive(source.papers,criteria)};
            const requested = openRequested;
            openRequested = '';
            pendingRestore = null;
            archiveNeedsDetail = false;
            archiveMatches = new Map(data.papers.map(p=>[p.id,p]));
            const selected = requested && !restoring ? archiveMatches.get(requested)
                : archiveMatches.get(requested || activeArchivePaperId) || data.papers[0];
            if (!selected) {
                activeArchivePaperId = null;
                loadedArchivePaperId = null;
                ++paperLoad;
                archiveDetailRequest?.abort();
                archiveDetailRequest = null;
                const detail = byId('bioPaperDetail');
                detail.hidden = true;
                detail.replaceChildren();
                archiveReader = null;
                if (requested) {
                    detail.hidden = false;
                    detail.append(node('p', codeOf(requested) + ' · 原卷档案待恢复'));
                }
            }
            const previousTop = list.scrollTop;
            const rows = window.BankDelete.archiveRows(data.papers, criteria, paper => renderArchiveEntry(paper, selected || {}));
            rows.forEach((row,index)=>{
                if (!row.lastElementChild.hasAttribute('data-ph-star')) row.append(starButton(data.papers[index].id));
            });
            replaceListRows(list,rows);
            refreshStars();
            if (!rows.length) {
                const empty = node('div','','ph-empty');
                empty.append(icon('folder-open'), node('strong', data.total ? '匹配原卷 0 份' : '待导入原卷'),
                    button(data.total ? '重置' : '导入试卷', () => data.total ? byId('bioPapersReset').click() : window.Campus.importPage('paper')));
                list.append(empty);
            }
            const filterChanged = lastListFilter !== criteria.toString();
            lastListFilter = criteria.toString();
            // Score badges arrive separately. Preserve browsing during that
            // refresh, even when the selected paper is far outside the viewport.
            if (Math.abs(previousTop - topAtRequest) > 1 || (!requested && !restoring && !filterChanged)) {
                list.scrollTop = previousTop;
            } else if (restoring) {
                list.scrollTop = restoring.listTop;
            } else {
                const current = list.querySelector('[aria-current="true"]');
                list.scrollTop = current && (requested || current.offsetTop + current.offsetHeight > list.clientHeight)
                    ? current.offsetTop - 8 : 0;
            }
            const total = data.papers.reduce((sum, paper) => sum + paper.question_count, 0);
            const from = params.get('year_from');
            const to = params.get('year_to');
            const period = from && to ? ` · ${from} 至 ${to} 年（含首尾）`
                : from ? ` · ${from} 年起` : to ? ` · 截至 ${to} 年` : '';
            status.textContent = `原卷 ${data.papers.length} / ${data.total} 份 · 在库 ${total} 题${period}`;
            archiveResultIds = data.papers.map(paper => paper.id);
            analyze.disabled = total === 0;
            analyze.lastElementChild.textContent = archiveResultIds.length > 1
                ? `多卷分析 · ${archiveResultIds.length}` : archiveResultIds.length ? '单卷分析' : '分析筛选结果';
            // Opening a specific paper from the dashboard starts detail and list
            // requests together. Keep that selection even if its response wins.
            if (selected && (activeArchivePaperId !== selected.id
                    || (detailAtStart === paperLoad && (refreshDetail || loadedArchivePaperId !== selected.id)))) {
                await loadPaper(selected.id, restoring?.reader);
            } else if (selected && archiveReader?.id === selected.id) {
                archiveReader.refresh();
            }
        } catch (error) {
            if (generation !== papersLoad) return;
            archiveListRequest = null;
            analyze.disabled = true;
            window.BankDelete.suspendArchives();
            archiveResultIds = [];
            if (error.name !== 'AbortError') status.textContent = error.message;
        }
    }

    // Both panes use the stable ID. The list API finds the target page in its live sort order.
    let lastLocation = 0;
    async function locateQuestion(q, source) {
        const request = ++lastLocation;
        const workspace = document.body.dataset.workspace;
        const id = Number(q.id);
        try {
            if (!Number.isSafeInteger(id) || id < 1) return;
            const current = () => request === lastLocation && workspace === document.body.dataset.workspace &&
                (!source || source.isConnected);
            if (!current()) return;
            let proceed = false;
            await window.checkAndSwitch(() => { proceed = true; });
            if (!current() || !proceed) return;
            if (workspace === 'bank') window.closeBankFilterPopover?.(false);
            else selectWorkspace('bank', '题目管理');
            const [selected] = await Promise.all([
                window.selectQuestion({id}, {silent:true}),
                window.clearBankFilters({}, '', '', id),
            ]);
            if (selected?.id === id && request === lastLocation && document.body.dataset.workspace === 'bank') {
                window.showBankDetail?.();
            }
            return selected;
        } catch (error) {
            if (request === lastLocation) showToast(error.message, 'error');
        }
    }

    function renderOriginalQuestion(host, q, {grouped = false} = {}) {
        const item = node('article', '', 'bio-original-question');
        const metadata = [getTypeText(q.question_type)];
        if (Number.isFinite(q.score)) metadata.push(`${q.score} 分`);
        const heading = node('div', '', 'ph-question-heading');
        heading.append(node('h3', metadata.filter(Boolean).join(' · ')));
        if (q.id) {
            const locate = button('在题目管理中查看', async () => {
                locate.disabled = true;
                try {
                    await locateQuestion(q, locate);
                } finally {
                    locate.disabled = false;
                }
            });
            locate.prepend(icon('database'));
            locate.dataset.archiveLocate = q.id;
            heading.append(locate);
        }
        item.append(heading);
        const badges = node('div', '', 'bio-actions');
        const level = q.bio_difficulty || q.difficulty_estimate?.level || q.difficulty;
        const difficulty = node('span', paperLevels[level] || '待评估', 'bio-badge bb-question-level');
        difficulty.dataset.level = level || 'unrated';
        badges.append(difficulty);
        if (q.seq_num) badges.append(node('span', '#'+q.seq_num, 'bio-badge'));
        appendQuestionBadges(badges, {...q, bio_group: grouped ? null : q.bio_group});
        if (badges.childElementCount) item.append(badges);
        const body = node('div', '', 'preview-box');
        item.append(body);
        host.append(item);
        window.renderQuestionPreviewContent(body, grouped ? withoutGroupMaterial(q) : q.content,
            {includeImages: true, imageLayouts: q.image_layouts});
        if (q.answer_markdown) {
            const answer = node('details', '', 'bio-original-answer');
            const answerBody = node('div', '', 'preview-box');
            const caption = node('summary', '查看答案');
            answer.append(caption, answerBody);
            item.append(answer);
            answer.addEventListener('toggle', () => {
                caption.textContent = answer.open ? '收起答案' : '查看答案';
                if (!answer.open || answerBody.childNodes.length) return;
                window.renderQuestionPreviewContent(answerBody, q.answer_markdown,
                    {includeImages: true, imageLayouts: q.image_layouts, answerQuestion: q});
            });
        }
        if (q.id) {
            const size = window.paperGroupSize?.(q.id) ?? 1;
            const add = button(isInCart(q.id) ? '已加入试题篮' : size > 1 ? '整组加入 · ' + size + ' 题' : '加入试题篮', () => {
                if (!window.addQuestionsToCart([{id: q.id, score: q.score, question_type:q.question_type}])) return;
                add.disabled = true;
                add.textContent = '已加入试题篮';
            });
            add.dataset.archiveAdd = q.id;
            add.disabled = isInCart(q.id);
            const actions = node('div', '', 'bio-actions');
            actions.append(add);
            item.append(actions);
        }
    }

    let requestedQuestion = null;

    function openArchive(id = '', questionId = null) {
        pendingRestore = null;
        const target = String(id || '').replace(/^source:/, '');
        openRequested = target;
        requestedQuestion = target && questionId != null ? {paper:target, id:String(questionId)} : null;
        if (target && !archiveMatches.has(target)) resetArchiveFilters();
        if (target) byId('originalsWorkspaceSection').scrollTop = 0;
        if (document.body.dataset.workspace !== 'originals') return selectWorkspace('originals', '试卷管理');
        return loadPapers();
    }

    const paperKinds = {single:'单科卷', module:'模块卷', comprehensive:'综合卷', unknown:'学科待补'};
    const paperLevels = {easy:'简单', medium:'中等', hard:'困难', expert:'极难'};
    const kindLabel = p => paperKinds[p.paper_kind] || '';
    const difficultyLabel = (p, verbose = false) => p.difficulty_coefficient == null ? '难度待评估' :
        paperLevels[p.difficulty_level] + ' · ' + (verbose ? '难度系数 ' : '') + p.difficulty_coefficient.toFixed(3);

    function showStructure(details, info) {
        details.hidden = !info?.paper_kind;
        if (details.hidden) return;
        const summary = node('summary');
        const tags = Object.entries(info.subject_counts);
        summary.append(node('span',kindLabel(info),'ph-kind'));
        if (tags.length) summary.append(node('span', info.paper_kind === 'single' ?
            tags[0][0] : info.module_subjects?.join(' · ') || info.substantial_subjects + ' 门主要学科'));
        summary.append(node('span', difficultyLabel(info, true)), icon('angle-down'));
        const box = node('div','','ph-structure-body');
        const distribution = (title, entries, known, remainder, base = info.question_count) => {
            const list = node('section');
            list.append(node('h3', title + ' · ' + known + ' / ' + info.question_count + ' 题'));
            if (known<base) entries.push([remainder,base-known]);
            for(const [name,count] of entries){
                const line = node('div');
                const bar = node('span','','ph-bar');
                const rate = base ? count/base*100 : 0;
                bar.style.setProperty('--share',rate+'%');
                line.dataset.viz = name;
                line.dataset.stat = count + ' 题 · ' + rate.toFixed(1) + '%';
                line.append(node('span',name),bar,node('b',count+' 题'),node('b',rate.toFixed(1)+'%'));
                list.append(line);
            }
            box.append(list);
        };
        distribution('主次考点合计',Object.entries(info.subject_coverage || info.subject_counts),info.subject_count,'',info.subject_count);
        distribution('主考点',tags,info.subject_count,'',info.subject_count);
        distribution('试题难度',Object.entries(paperLevels).map(([k,v])=>[v,info.difficulty_counts[k]]),info.rated_count,'待评估');
        if (tags.length && info.subject_concentration != null) {
            box.children[1].querySelector('h3').textContent += ' · ' + tags[0][0] + '加权 ' + (100 * info.subject_concentration).toFixed(1) + '%';
        }
        details.replaceChildren(summary,box);
    }

    async function downloadOriginal(link) {
        if (link.getAttribute('aria-busy') === 'true') return;
        link.setAttribute('aria-busy', 'true');
        const glyph = link.querySelector('i');
        const iconClass = glyph.className;
        glyph.className = 'fa-solid fa-spinner fa-spin';
        try {
            const response = await fetch(link.href);
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                throw new Error(typeof data?.detail === 'string' ? data.detail : '请重新导出原卷（' + response.status + '）');
            }
            const type = 'application/zip';
            const blob = await response.blob();
            if (!blob.size || !blob.type.startsWith(type)) throw new Error('请检查本机排版组件后重新导出。');
            const save = document.createElement('a');
            const filename = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i);
            save.download = filename ? decodeURIComponent(filename[1]) : '试题与答案.zip';
            save.href = URL.createObjectURL(blob);
            save.click();
            setTimeout(() => URL.revokeObjectURL(save.href), 30000);
        } catch (error) {
            showToast(error.message, 'error');
        } finally {
            link.removeAttribute('aria-busy');
            glyph.className = iconClass;
        }
    }

    function createReader(detail, paper, questions, expected, saved) {
        const id = paper.id;
        const key = archiveKey(id);
        const header = node('header', '', 'ph-reader-header');
        const label = node('div', '', 'ph-label');
        label.append(node('span', codeOf(id), 'ph-code'), node('span', BioSources.label(paper)), node('span', yearLabel(paper.year)));
        const counts = node('div', '', 'ph-card-meta');
        const caption = node('div', '', 'ph-caption');
        caption.append(node('h2', BioSources.corrected(paper.title)), starButton(id));
        const actions = node('div', '', 'bio-actions ph-actions');
        const entry = button('导入成绩', () => window.Campus.importScores(key), true);
        entry.prepend(icon('file-import'));
        const results = button('成绩分析', () => window.Campus.results('',key));
        const knowledge = button('考点分析', () => window.BioAnalysis.openPaper(key));
        knowledge.prepend(icon('chart-pie'));
        const exportBtn=button('导出',()=>window.ExportCenter.open('originals',{paperKeys:[key]}));
        exportBtn.prepend(icon('download'));
        actions.append(entry, results, knowledge, exportBtn);
        if (questions.length && questions.every(q => q.question_type === 'mtf')) {
            const keyButton = button('机读答案', () => window.MtfKey.download({paperKey:key}, keyButton));
            keyButton.title = '导出机读答案';
            keyButton.prepend(icon('file-excel'));
            actions.append(keyButton);
        }
        const menu = node('details', '', 'ph-menu');
        const summary = node('summary', '更多');
        summary.append(icon('angle-down'));
        const links = node('div', '', 'ph-links');
        menu.append(summary, links);
        const option = node('label', '答案附解析', 'ph-key-option');
        const explain = document.createElement('input');
        explain.type = 'checkbox';
        option.prepend(explain);
        links.append(option);
        for (const [name, endpoint] of [
            ['PDF 试题与答案', 'export/pdf'], ['Word 试题与答案', 'export/word'],
            ['Markdown 试题与答案、配图', 'export/markdown'],
            ['试卷 JSON', 'package'],
        ]) {
            const item = node('a', name);
            item.href = '/api/bio/papers/' + encodeURIComponent(id) + '/' + endpoint;
            item.download = '';
            item.prepend(icon('download'));
            if (endpoint.startsWith('export/')) {
                const base = item.href;
                explain.addEventListener('change', () => {
                    item.href = base + '?include_explanations=' + explain.checked;
                });
                item.onclick = event => {
                    event.preventDefault();
                    event.stopPropagation();
                    downloadOriginal(item);
                };
            }
            links.append(item);
        }
        if (questions.length) {
            const bank = button('题库记录', () => openBank({paper_id:{value:id, label:paper.title}}));
            bank.prepend(icon('book-open'));
            const cart = button('全部加入试题篮', () => {
                const items = questions.map(({id, score, question_type}) => ({id, score, question_type}));
                if (window.addQuestionsToCart(items)) selectWorkspace('paper', '选题组卷');
            });
            cart.prepend(icon('plus'));
            links.append(bank, cart);
        }
        const remove = button(questions.length ? '删除整卷' : '删除原卷档案',
            () => window.BankDelete.archive(id, paper.title));
        remove.classList.add('bank-remove');
        remove.prepend(icon('trash-can'));
        links.append(remove);
        links.onclick = event => {
            if (event.target.closest('a,button')) menu.open = false;
        };
        actions.append(menu);
        const overview = node('details','','ph-structure');
        header.append(label, caption, counts, overview, actions);
        detail.replaceChildren(header);
        refreshStars();
        if (paper.instructions) {
            const intro = node('details', '', 'ph-intro');
            const host = node('div','','preview-box');
            intro.append(node('summary','卷首说明'), host);
            detail.append(intro);
            intro.ontoggle = () => {
                if (intro.open && !host.childNodes.length) window.renderQuestionPreviewContent(host, paper.instructions, {includeImages:true});
            };
        }
        const toolbar = node('div', '', 'ph-toolbar');
        const toggle = button('', () => { matchesOnly = !matchesOnly; render(0); });
        const previous = button('', () => render(page - 1, true));
        const next = button('', () => render(page + 1, true));
        previous.setAttribute('aria-label', '上一页');
        next.setAttribute('aria-label', '下一页');
        previous.append(icon('angle-left'));
        next.append(icon('angle-right'));
        const pages = node('span');
        const jump = node('select', '', 'glass-select');
        jump.setAttribute('aria-label','定位原题号');
        const whole = button('整卷浏览', () => { continuous = !continuous; render(0, true); });
        const workspace = byId('originalsWorkspaceSection');
        let listTop = saved?.listTop || 0;
        const focus = button('', () => {
            const marker = [...host.querySelectorAll('[data-ph-question]')].find(row =>
                row.getBoundingClientRect().bottom > toolbar.getBoundingClientRect().bottom);
            const compact = getComputedStyle(detail).overflowY === 'visible';
            const scroller = compact ? workspace : detail;
            const previousTop = marker?.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
            const reading = scroller.scrollTop > 0;
            const list = byId('bioPapersList');
            if (!workspace.classList.contains('ph-focus')) listTop = list.scrollTop;
            const enabled = workspace.classList.toggle('ph-focus');
            refreshFocus();
            if (!enabled) list.scrollTop = listTop;
            if (marker && reading) {
                scroller.scrollTop += marker.getBoundingClientRect().top - scroller.getBoundingClientRect().top - previousTop;
            }
            if (!compact && enabled) workspace.scrollTop = 0;
            else if (!reading) focus.scrollIntoView({block:'nearest'});
        });
        function refreshFocus() {
            const enabled = workspace.classList.contains('ph-focus');
            focus.replaceChildren(icon(enabled ? 'compress' : 'expand'));
            focus.title = enabled ? '返回双栏' : '专注阅读';
            focus.setAttribute('aria-label', focus.title);
            focus.setAttribute('aria-pressed', String(enabled));
        }
        focus.id = 'phFocus';
        workspace.classList.toggle('ph-focus', Boolean(saved?.focus && questions.length));
        refreshFocus();
        toolbar.append(toggle, jump, whole, previous, pages, next, focus);
        const host = node('div', '', 'bio-original-questions');
        detail.append(toolbar, host);
        let page = 0, matchesOnly = false, continuous = false, matches = null, initialized = false;
        let displayedInfo, displayedCount, displayedDate;
        const nextTarget = requestedQuestion?.paper === id ? requestedQuestion.id : null;
        if (nextTarget) requestedQuestion = null;

        function render(index, scroll = false, target = null) {
            if (!questions.length) {
                toolbar.hidden = true;
                host.replaceChildren(node('p','在库试题 0 题'));
                return;
            }
            const related = new Set();
            if (matches) {
                for (const q of questions) if (matches.has(q.id) && q.bio_group?.id) related.add(q.bio_group.id);
            }
            const rows = matchesOnly && matches
                ? questions.filter(q => matches.has(q.id) || related.has(q.bio_group?.id)) : questions;
            const sections = [];
            const byQuestion = new Map();
            setOptions(jump, '原题号定位', rows.map(q => [String(q.id),
                [q.original_section, '第 ' + (q.original_number || q.original_order) + ' 题'].filter(Boolean).join(' · ')]));
            for (const q of rows) {
                const tail = sections.at(-1);
                const group = q.bio_group?.id;
                if (!tail || (!continuous && tail.length >= 12 && (!group || group !== tail.at(-1).bio_group?.id))) sections.push([]);
                sections.at(-1).push(q);
                byQuestion.set(String(q.id), sections.length - 1);
            }
            page = byQuestion.get(target) ?? Math.max(0, Math.min(index, sections.length-1));
            toggle.hidden = !matches;
            toggle.textContent = matchesOnly ? '显示全卷' :
                (related.size ? '匹配题及同组题' : '只看匹配 ' + (matches?.size || 0) + ' 题');
            toggle.setAttribute('aria-pressed', String(matchesOnly));
            previous.disabled = page === 0;
            next.disabled = page === sections.length-1;
            previous.hidden = next.hidden = pages.hidden = sections.length <= 1;
            pages.textContent = (page+1) + ' / ' + sections.length;
            whole.hidden = rows.length <= 12;
            whole.textContent = continuous ? '分页浏览' : '整卷浏览';
            let activeGroupId = null;
            host.replaceChildren();
            for (const question of sections[page] || []) {
                const group = question.bio_group;
                if (group?.id && group.id !== activeGroupId) {
                    const headline = node('section', '', 'bio-original-question ph-material');
                    const material = node('div', '', 'preview-box');
                    headline.append(node('h3', group.title || '共用材料'), material, button('查看本组', () => openGroup(group)));
                    host.append(headline);
                    if (group.material) window.renderQuestionPreviewContent(material, group.material, {includeImages: true});
                }
                activeGroupId = group?.id || null;
                renderOriginalQuestion(host, question, {grouped:Boolean(group?.id)});
                const row = host.lastElementChild;
                row.dataset.phQuestion = String(question.id);
                row.classList.toggle('ph-match', Boolean(matches?.has(question.id)));
            }
            window.prepareQuestionPageImages?.(host);
            const focusRow = value => {
                const row = [...host.querySelectorAll('[data-ph-question]')].find(el=>el.dataset.phQuestion === value);
                if (!row) return;
                row.scrollIntoView({block:'start'});
                row.classList.remove('ph-pulse');
                requestAnimationFrame(() => row.classList.add('ph-pulse'));
            };
            jump.onchange = () => {
                if (!jump.value) return;
                if (byQuestion.get(jump.value) === page) focusRow(jump.value);
                else render(page, false, jump.value);
            };
            if (target && byQuestion.has(target)) {
                jump.value = target;
                focusRow(target);
            } else if (scroll) toolbar.scrollIntoView({block:'start'});
        }

        function refresh() {
            const usage = usageOf(id);
            const info = archiveMatches.get(id);
            if (initialized && displayedInfo === info && displayedCount === usage.count && displayedDate === usage.lastDate) return;
            displayedInfo = info;
            displayedCount = usage.count;
            displayedDate = usage.lastDate;
            results.replaceChildren(icon('chart-column'), '成绩分析' + (usage.count ? ' · ' + usage.count : ''));
            label.firstElementChild.textContent = codeOf(id);
            counts.replaceChildren(node('span', '原卷 ' + expected + ' 题'));
            if (expected !== questions.length) counts.append(node('span','在库 ' + questions.length + ' 题'));
            if (info?.total_score != null) counts.append(node('span', info.total_score + ' 分'));
            if (info?.visual_count != null && info.question_count) {
                const ratio = +(100 * info.visual_count / info.question_count).toFixed(1);
                counts.append(node('span','图表题 ' + info.visual_count + ' 道 · ' + ratio + '%'));
            }
            if (usage.count && usage.lastDate) counts.append(node('span','最近成绩 ' + usage.lastDate,'ph-highlight'));
            showStructure(overview, info);
            const keys = info?.matching_ids;
            if (!initialized || !!keys !== !!matches || (keys && (keys.length !== matches.size || keys.some(n=>!matches.has(n))))) {
                matches = keys ? new Set(keys) : null;
                const prior = !initialized && saved?.id === id && !nextTarget ? saved : null;
                matchesOnly = Boolean(prior?.matchesOnly && matches);
                if (prior) continuous = prior.continuous;
                render(prior?.page || 0, false, initialized ? null : nextTarget);
                if (prior) {
                    menu.open = prior.menu;
                    overview.open = !!prior.structure;
                    const intro = detail.querySelector('.ph-intro');
                    if (intro) intro.open = prior.intro;
                    for (const q of host.querySelectorAll('[data-ph-question]')) {
                        const answer = q.querySelector('.bio-original-answer');
                        if (answer && prior.answers.includes(q.dataset.phQuestion)) answer.open = true;
                    }
                    const restoreTop = () => {
                        if (detail.contains(header)) detail.scrollTop = prior.top;
                    };
                    restoreTop();
                    requestAnimationFrame(restoreTop);
                }
                initialized = true;
            }
        }
        refresh();
        const capture = () => ({
            id, page, continuous, matchesOnly, focus:workspace.classList.contains('ph-focus'), listTop,
            top:detail.scrollTop, menu:menu.open, structure:overview.open,
            intro:Boolean(detail.querySelector('.ph-intro')?.open),
            answers:[...host.querySelectorAll('.bio-original-answer[open]')].map(el=>el.closest('[data-ph-question]').dataset.phQuestion),
        });
        return {id,refresh,capture};
    }

    window.PaperHub = {
        open: openArchive,
        exportKeys: (scope='current') => {
            const checked=[...byId('bioPapersList').querySelectorAll('.archive-checked [data-paper-id]')].map(el=>el.dataset.paperId);
            const ids=scope==='filtered'?archiveResultIds:scope==='paper'?[activeArchivePaperId]:checked.length?checked:[activeArchivePaperId];
            return ids.filter(Boolean).map(archiveKey);
        },
        capture: () => {
            archiveSources.close();
            return {
            id:activeArchivePaperId || '', reader:archiveReader?.capture(), listTop:byId('bioPapersList').scrollTop,
            yearMode, years:[...multiYears], scope:activeScope, topics:archiveTopics, source:archiveSources.value(),
            advanced:!byId('phFilters').hidden,
            controls:[...byId('bioPapersForm').querySelectorAll('select[id],input[id]')].map(el=>[el.id,el.value]),
            };
        },
        restore: view => {
            if (!view) return;
            pendingRestore = view;
            openRequested = view.id;
            requestedQuestion = null;
            setScope(view.scope);
            chooseYears(view.yearMode);
            multiYears = new Set(view.years);
            renderMultiYears();
            for (const [id,value] of view.controls) byId(id).value = value;
            limitYears();
            const reload = () => loadPapers({refreshDetail:false});
            archiveSources.restore(view.source);
            archiveTopics = view.topics;
            const picker = taxonomyPicker(archiveTopics, state => { archiveTopics = state; reload(); });
            byId('phTopics').replaceChildren(...picker.fields);
            byId('phFilters').hidden = !view.advanced;
            byId('phMore').setAttribute('aria-expanded', String(view.advanced));
        },
        refreshUsage: () => {
            if (archiveListRequest || archiveSearchTimer) return;
            if (document.body.dataset.workspace === 'originals') return loadPapers({refreshDetail:false});
        },
    };


    async function loadPaper(id, saved) {
        if (document.body.dataset.workspace !== 'originals') return;
        if (archiveDetailRequest && activeArchivePaperId === id) return;
        archiveDetailRequest?.abort();
        const request = new AbortController();
        archiveDetailRequest = request;
        const generation = ++paperLoad;
        activeArchivePaperId = id;
        loadedArchivePaperId = null;
        const current = byId('bioPapersList').querySelector('button[data-paper-id][aria-current=true]');
        const next = archiveCards.get(archiveMatches.get(id))?.entry;
        if (current && current !== next) markArchiveSelection(current,false);
        if (next) markArchiveSelection(next,true);
        const detail = byId('bioPaperDetail');
        detail.hidden = false;
        archiveReader = null;
        detail.scrollTop = 0;
        detail.replaceChildren(node('p', '正在读取原卷…'));
        try {
            const {paper, questions, expected_count} = await getJson(`/api/bio/papers/${encodeURIComponent(id)}`, {signal: request.signal});
            if (generation !== paperLoad) return;
            archiveReader = createReader(detail, paper, questions.filter(q => q.id), expected_count ?? questions.length, saved);
            loadedArchivePaperId = id;
        } catch (error) {
            if (generation === paperLoad && error.name !== 'AbortError') detail.replaceChildren(node('p', error.message));
        } finally {
            if (archiveDetailRequest === request) archiveDetailRequest = null;
        }
    }

    window.BioBank = {
        getTaxonomy, taxonomyData, mountFilters, appendParams, filterChips, clearFilters, hydrateEditor, editorValue,
        matchesSource: (scope, name) => BioSources.matches(sourceFilters[scope], name),
        editorDraftValue, editorAssessment, validateAssessment, validateEditorTopics, focusEditorTopicPicker: () => focusEditorTopicPicker(),
        appendQuestionBadges, topicBadge, editorCitation, validateEditorCitation, citationIssues, savedCitation,
        currentEditorOrigin: () => ({...editorOrigin, bio_topics: editorTopics, ...editorCitation(),
            source: byId('editSource')?.value.trim() || '手工录入'}),
        loadPaper:openArchive, loadPapers, locateQuestion, openDiscipline, openVisuals, withoutGroupMaterial,
    };

    document.addEventListener('DOMContentLoaded', mountImport, {once: true});
    document.addEventListener('DOMContentLoaded', () => {
        byId('bioDuplicateDialog').addEventListener('close', event => {
            if (!event.currentTarget.open) duplicateRequest?.abort();
        });
        byId('bioGroupDialog').addEventListener('close', event => {
            if (!event.currentTarget.open) groupRequest?.abort();
        });
        mountArchiveFilters();
        mountSourceFields();
        mountFilters('bank', byId('bankBioFilters'), window.refreshBankBioFilters);
        mountEditor();
    }, {once: true});
})();
