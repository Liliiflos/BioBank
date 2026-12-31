/* Shared source tags for question, archive and paper filters. */
(function () {
    'use strict';

    const presets = Object.freeze(['联赛真题','自主命题','学校考试','培训机构','国际竞赛','其他']);
    // Only older papers rely on title aliases. The catalog always comes from
    // the current papers; structured records control both the label and scope.
    const historicalNames = ['猿辅导','质心','万邦','宇生社','北斗学友','金石为开','汇智起航','愿程','学大伟业','恒博教育'];
    const corrected = text => String(text ?? '').replace(/远程(?=根基计划|教育|生物|竞赛|培训|$)/g,'愿程');
    const searchTerm = text => corrected(text).normalize('NFKC').toLowerCase().replace(/\s/g,'');
    const institutionKey = name => 'institution:'+name;
    const categoryKey = name => 'category:'+name;
    const isInstitution = key => key.startsWith('institution:');
    const displayName = key => key.replace(/^(?:institution|category):/,'');
    function legacyLabel(source) {
        const name = String(source ?? '').normalize('NFKC').replace(/\s/g,'');
        if (presets.includes(name)) return name;
        if (/北斗/.test(name)) return '北斗学友';
        if (/愿程|远程/.test(name)) return '愿程';
        if (/恒博/.test(name)) return '恒博教育';
        const brand = historicalNames.find(key => name.includes(key));
        if (brand) return brand;
        if (/IBO|USABO|BBO|iGEM|UKBiology|国际竞赛|国际生物|国际中学生生物|美国生物|英国生物|[台臺][湾灣]|香港|澳门|澳門|新加坡|加拿大生物|澳大利亚生物|澳洲生物/i.test(name)) return '国际竞赛';
        if (/自主命题|原创|自命题|自编/.test(name)) return '自主命题';
        if (/培训机构|培训班|辅导机构/.test(name)) return '培训机构';
        if (/^(?:全国)?(?:中学生|高中生|高中)?(?:生物学?|生物学科)?联赛(?:题目|真题|试题|试卷|题)?(?:[AB]卷?)?$|CHSBO/i.test(name.replace(/(?:19|20)\d{2}年?|[·_()【】\[\]—-]/g,''))) return '联赛真题';
        if (/中学|学校|校内|校本|联盟校|附中|高中|高[一二三0-9届]|初[一二三0-9]|一轮复习|学堂班|月考|期中|期末|联考|校考/.test(name)) return '学校考试';
        return '其他';
    }
    const citation = record => typeof record==='string' ? record : record?.source || record?.source_paper?.source || '';
    function canonicalInstitution(raw) {
        const name=String(raw).normalize('NFKC').trim().replace(/\s+/g,' ');
        if (/^[愿远]程(?:教育|根基计划|生物|竞赛|培训)?$/.test(name)) return '愿程';
        if (name==='北斗') return '北斗学友';
        if (name==='质心教育') return '质心';
        if (name==='恒博') return '恒博教育';
        return name;
    }
    function label(record) {
        const info = record?.source_category ? record : record?.source_paper;
        if (presets.includes(info?.source_category)) {
            if (info.source_category==='培训机构' && info.institution) {
                return canonicalInstitution(info.institution) || '培训机构';
            }
            return info.source_category;
        }
        return legacyLabel(citation(record));
    }
    const category = name => presets.includes(name) ? name : '培训机构';
    const sourceKey = name => presets.includes(name) ? categoryKey(name) : institutionKey(name);
    function matches(value, record) {
        if (!value.exclude.length && !value.include.length) return true;
        const specific = label(record), group = category(specific);
        const accepts = key => isInstitution(key) || key.startsWith('category:')
            ? key===categoryKey(group) || key===sourceKey(specific)
            : key===citation(record) || key===specific || key===group;
        return !value.exclude.some(accepts) && (!value.include.length || value.include.some(accepts));
    }
    // Count distinct papers, never question rows, per organization. Catalog
    // records from the server carry counts, while local paper pickers use one
    // record per paper, even when multiple exams refer to the same paper.
    function directory(rows=[], counts) {
        const options = new Map();
        function add(name, count, source) {
            const key = sourceKey(name);
            if (!options.has(key)) options.set(key,{key,name,count:0,terms:[searchTerm(name)]});
            const item = options.get(key);
            item.count += count;
            if (source) item.terms.push(searchTerm(source));
        }
        for (const group of presets) add(group,0);
        for (const row of rows) {
            const source = citation(row);
            const count = Number(counts ? counts[source] : (row?.count ?? 1));
            if (!Number.isSafeInteger(count) || count <= 0) continue;
            const name = label(row);
            add(name,count,source);
            if (category(name)!==name) add('培训机构',count);
        }
        const choices = [...options.values()];
        const brands = choices.slice(presets.length).sort((a,b) => b.count-a.count ||
            a.name.localeCompare(b.name,'zh-CN',{numeric:true}) || (a.name<b.name ? -1 : a.name>b.name ? 1 : 0));
        return [...choices.slice(0,presets.length), ...brands];
    }
    function choicesForPapers(papers) {
        const originals = new Map();
        for (const p of papers) {
            if (paperType(p)==='source') originals.set(paperKey(p), {source:p.source,
                source_category:p.source_category,institution:p.institution,count:1});
        }
        return [...originals.values()];
    }
    function labelsForSearch(record) {
        const name=label(record);
        return [citation(record),name,category(name)].join(' ');
    }
    function selectedAfterClick(selection, name, mode) {
        const remove = selection.include.includes(name) || selection.exclude.includes(name);
        const next = normalize(selection);
        for (const key of ['include','exclude']) next[key] = next[key].filter(item=>item!==name);
        if (mode === 'exclude' || !remove) {
            if (isInstitution(name) && mode === 'include') {
                for (const key of ['include','exclude']) next[key] = next[key].filter(item=>item!==categoryKey('培训机构'));
            }
            if (name===categoryKey('培训机构')) next.include = next.include.filter(item=>!isInstitution(item));
            next[mode].push(name);
        }
        return next;
    }
    function sourceAction(button,name,current,change) {
        let before;
        button.setAttribute('aria-keyshortcuts','Shift+Enter Shift+Space');
        button.onkeydown = event => {
            if (event.shiftKey && ['Enter', ' '].includes(event.key)) {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) change(name, 'exclude', current());
            }
        };
        button.onclick = event => {
            if (event.detail===2) return;
            before = current();
            change(name,event.shiftKey ? 'exclude' : 'include',before);
        };
        // The first click may narrow a selected institution group. Exclude
        // from its previous scope when the click becomes a double click.
        button.ondblclick = () => change(name,'exclude',before);
    }
    const unique = values => [...new Set((values || []).map(text => String(text ?? '').trim()).filter(Boolean))];
    function normalize(value = {}) {
        const exclude = unique(value.exclude);
        return {include:unique(value.include).filter(name=>!exclude.includes(name)), exclude};
    }
    function appendParams(params, value) {
        for (const [name, list] of [['bio_source',value.include],['bio_exclude_source',value.exclude]]) {
            params.delete(name);
            for (const source of unique(list)) params.append(name, source);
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
            <button type="button" class="origin-reset">清空</button>
        </div>
        <input type="search" class="origin-search" placeholder="搜索来源" aria-label="搜索来源" autocomplete="off" hidden>
        <div class="origin-options"></div>
        <span class="origin-empty" hidden>匹配 0 个来源</span>`;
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
                const mode = exclude.includes(name) ? 'exclude' : include.includes(name) ? 'include' : '';
                row.include.setAttribute('aria-pressed', String(!!mode));
                row.include.dataset.mode = mode;
                row.include.setAttribute('aria-label', (mode === 'exclude' ? '已排除 ' : mode ? '已选 ' : '来源 ') + displayName(name));
            }
            const count = include.length + exclude.length;
            summary.textContent = count ? `已选 ${include.length} · 排除 ${exclude.length}` : '全部来源';
            reset.disabled = count === 0 && !search.value;
        }
        function toggle(name, mode, previous=selection) {
            selection = selectedAfterClick(previous, name, mode);
            update();
            onChange?.(current());
        }
        function filter() {
            const term = searchTerm(search.value);
            let visible = 0;
            for (const [name, row] of controls) {
                row.tag.hidden = !row.terms.some(t=>t.includes(term));
                if (!row.tag.hidden) visible++;
            }
            empty.hidden = visible > 0;
            list.scrollTop = 0;
            update();
        }
        let catalog;
        function setSources(items, initial=false) {
            const options = directory(items);
            const signature = JSON.stringify(options);
            if (!initial && catalog === signature) return;
            catalog = signature;
            const fragment = document.createDocumentFragment();
            controls.clear();
            for (const {key,name,terms,count} of options) {
                const tag = document.createElement('div');
                tag.className = 'origin-tag';
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'origin-include';
                const label = document.createElement('span');
                label.textContent = name;
                button.append(label);
                button.dataset.choice = key;
                button.title = name + (isInstitution(key) ? ' · ' + count + ' 份原卷' : '') +
                    ' · 单击选中，双击排除，再次单击复原';
                if (isInstitution(key)) {
                    const total = document.createElement('span');
                    total.className = 'origin-paper-count';
                    total.textContent = count+' 卷';
                    button.append(total);
                    tag.classList.add('origin-institution');
                }
                sourceAction(button,key,current,toggle);
                tag.append(button);
                controls.set(key,{tag,include:button,terms});
                fragment.append(tag);
            }
            list.replaceChildren(fragment);
            search.hidden = options.length <= presets.length;
            if (search.hidden) search.value = '';
            const prior = selection.include.length + selection.exclude.length;
            if (!initial) {
                for (const mode of ['include','exclude']) {
                    selection[mode]=selection[mode].filter(key=>!isInstitution(key) || controls.has(key));
                }
            }
            filter();
            if (selection.include.length + selection.exclude.length !== prior) onChange?.(current());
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
        setSources(sources,true);
        return {clear, setSources, value:current, matches:name => matches(selection,name),
            appendParams:params => appendParams(params,selection)};
    }

    let pickerId = 0;
    function mountArchive(host, {onChange} = {}) {
        const suffix = host.id === 'bioPapersSource' ? '' : '-' + (++pickerId);
        host.classList.add('bb-source');
        host.innerHTML = `<span>来源</span>
            <button type="button" class="ph-source-trigger" aria-expanded="false" aria-haspopup="listbox" aria-controls="phSourceList${suffix}" popovertarget="phSourcePanel${suffix}">
                <span></span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
            </button>
            <div class="ph-source-panel" id="phSourcePanel${suffix}" popover="auto">
                <div class="ph-source-head">
                    <input type="search" class="ph-source-search" aria-label="搜索来源" placeholder="搜索来源" autocomplete="off">
                    <button type="button">清空</button>
                </div>
                <div class="ph-source-list" id="phSourceList${suffix}" role="listbox" aria-multiselectable="true" aria-label="原卷来源"></div>
                <p hidden>匹配 0 个来源</p>
            </div>`;
        const trigger = host.querySelector('.ph-source-trigger');
        const summary = trigger.firstElementChild;
        const popup = host.querySelector('.ph-source-panel');
        const search = popup.querySelector('input');
        const reset = popup.querySelector('button');
        const empty = popup.querySelector('p');
        const list = popup.querySelector('[role=listbox]');
        const controls = new Map(), searchTerms = new Map();
        let selection = normalize();
        const current = () => normalize(selection);

        function update() {
            const {include, exclude} = selection;
            for (const [name, item] of controls) {
                const state = exclude.includes(name) ? 'exclude' : include.includes(name) ? 'include' : '';
                item.dataset.mode = state;
                item.setAttribute('aria-selected', String(!!state));
                item.setAttribute('aria-label', (state === 'exclude' ? '已排除 ' : state ? '已选 ' : '') + displayName(name));
            }
            const count = include.length + exclude.length;
            summary.textContent = count === 0 ? '全部来源' : count === 1 ? displayName(include[0] || exclude[0]) :
                [include.length && '选中 ' + include.length, exclude.length && '排除 ' + exclude.length].filter(Boolean).join(' · ');
            trigger.dataset.mode = !include.length && exclude.length ? 'exclude' : count ? 'include' : '';
            trigger.setAttribute('aria-label', '来源 · ' + (count === 1 && exclude.length ? '已排除 ' : '') + summary.textContent);
            trigger.title = [...include.map(name => '已选 ' + displayName(name)),
                             ...exclude.map(name => '已排除 ' + displayName(name))].join(' · ');
            reset.disabled = !count && !search.value;
        }
        function filter() {
            const term = searchTerm(search.value);
            let visible = 0;
            for (const [name, item] of controls) {
                item.hidden = !searchTerms.get(name).some(t=>t.includes(term));
                if (!item.hidden) visible++;
            }
            empty.hidden = !!visible;
            list.scrollTop = 0;
            update();
        }
        function restore(next) {
            selection = normalize(next);
            for (const key of ['include','exclude']) {
                selection[key] = unique(selection[key].map(item => {
                    if (controls.has(item)) return item;
                    if (item.startsWith('category:') || isInstitution(item)) return '';
                    return sourceKey(label(item));
                })).filter(name => controls.has(name));
            }
            search.value = '';
            filter();
        }
        function clear({silent=false} = {}) {
            restore({});
            if (!silent) onChange?.();
        }
        function change(name, mode, previous=selection) {
            selection = selectedAfterClick(previous, name, mode);
            update();
            onChange?.();
        }
        let catalog;
        function setSources(rows, counts) {
            const options = directory(rows, counts);
            const signature = JSON.stringify(options);
            if (signature === catalog) return;
            catalog = signature;
            controls.clear();
            searchTerms.clear();
            const fragment = document.createDocumentFragment();
            for (const {key,name,terms,count} of options) {
                const item = document.createElement('button');
                item.type = 'button';
                item.setAttribute('role','option');
                item.dataset.choice = key;
                if (isInstitution(key)) item.className = 'ph-institution';
                const text = document.createElement('span');
                text.textContent = name;
                const n = document.createElement('b');
                n.textContent = String(count);
                item.title = name+' · '+count+' 份原卷 · 单击选中，双击排除，再次单击复原';
                item.append(text,n);
                sourceAction(item,key,current,change);
                searchTerms.set(key,terms);
                controls.set(key, item);
                fragment.append(item);
            }
            list.replaceChildren(fragment);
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
                if (entries.length) change(entries[0].dataset.choice, event.shiftKey ? 'exclude' : 'include');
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

    const paperKinds = {single:'单科卷', module:'模块卷', comprehensive:'综合卷', unknown:'学科待补'};
    const levels = {easy:'简单', medium:'中等', hard:'困难', expert:'极难', unrated:'待评估'};
    const paperKey = p => p.key || p.paperKey || 'source:' + p.id;
    const paperType = p => paperKey(p).split(':')[0];
    const cleanTerm = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s/g,'');
    const byTitle = new Intl.Collator('zh-CN', {numeric:true});
    let metricsRequest;
    function paperMetrics() {
        if (!metricsRequest) {
            metricsRequest = fetch('/api/bio/papers?metrics=true').then(async result => {
                if (!result.ok) throw Error('原卷统计读取失败');
                const {papers} = await result.json();
                return new Map(papers.map(p=>['source:'+p.id,p]));
            }).finally(()=>{ metricsRequest = null; });
        }
        return metricsRequest;
    }
    // One picker for analysis, grade links and exports. The owner's selected
    // keys stay separate from the visible rows while the user refines a query.
    function paperFilter(host, {papers, search, onChange, aliases=()=>'', state={}, exam=false}) {
        const root = document.createElement('section');
        root.className = 'bb-paper-filters';
        root.setAttribute('aria-label','试卷筛选');
        root.innerHTML = '<div class="bb-fields"></div><details><summary>更多筛选</summary><div class="bb-fields"></div></details>' +
            '<div class="bb-status"><span role="status"></span><button type="button">重置</button></div>';
        host.replaceChildren(root);
        const [basic, more] = root.querySelectorAll('.bb-fields');
        const details = root.querySelector('details'), status = root.querySelector('[role=status]');
        details.open = !!state.open;
        const fields = {}, advanced = [], metricsFields = [];
        let metrics = new Map(), loading = false, failed = false;
        // Subject options arrive asynchronously. Preserve the restored value
        // only until the first reset, even if the response is still pending.
        let pendingSubject = state.subject || '';
        const value = key => fields[key]?.value || '';
        function field(area, key, title, first, items, needsMetrics=false) {
            const wrap = document.createElement('label');
            wrap.textContent = title;
            const select = document.createElement('select');
            fields[key] = select;
            select.dataset.filter = key;
            select.setAttribute('aria-label',title);
            select.append(new Option(first,''), ...Object.entries(items).map(([k,v])=>new Option(v,k)));
            select.value = state[key] || '';
            select.onchange = onChange;
            wrap.append(select);
            area.append(wrap);
            if (area===more) advanced.push(key);
            if (needsMetrics) metricsFields.push(select);
            return select;
        }
        function range(key,title,low,high,max,step=1) {
            const wrap = document.createElement('div');
            wrap.className = 'bb-range';
            wrap.textContent = title;
            const row = document.createElement('div');
            for (const [suffix,placeholder] of [['Min',low],['Max',high]]) {
                const input = document.createElement('input');
                const name = key + suffix;
                fields[name] = input;
                advanced.push(name);
                Object.assign(input,{type:'number',min:0,max,step,placeholder,value:state[name]||''});
                input.setAttribute('aria-label',title+(suffix==='Min'?'下限':'上限'));
                input.dataset.filter = name;
                input.oninput = onChange;
                if (suffix==='Max') row.append('至');
                row.append(input);
                if (key!=='count') metricsFields.push(input);
            }
            wrap.append(row);
            more.append(wrap);
        }
        const types = {source:'原卷', saved:'我的试卷', cart:'当前试题篮'};
        const present = new Set(papers.map(paperType));
        if (present.size>1) field(basic,'kind','试卷范围','全部试卷',Object.fromEntries([...present].map(k=>[k,types[k]])));
        let source;
        if (present.has('source')) {
            const box = document.createElement('div');
            basic.append(box);
            source = mountArchive(box,{onChange});
            source.setSources(choicesForPapers(papers));
            source.restore(state.sources);
        }
        const years = unique(papers.map(p=>p.year)).sort((a,b)=>b-a);
        function year(area, key, title, placeholder) {
            const element = field(area,key,title,placeholder,{});
            for (const y of years) element.append(new Option(y+' 年',y));
            if (key==='year' && papers.some(p=>!p.year)) element.append(new Option('年份待补','unknown'));
            element.value = state[key] || '';
            element.onchange = () => {
                if (element.value) {
                    if (key==='year') fields.from.value = fields.to.value = '';
                    else {
                        fields.year.value = '';
                        if (value('from') && value('to') && +value('from')>+value('to')) {
                            [fields.from.value,fields.to.value] = [value('to'),value('from')];
                        }
                    }
                }
                onChange();
            };
        }
        year(basic,'year','年份','全部年份');
        year(more,'from','起始年份','最早年份');
        year(more,'to','结束年份','最晚年份');
        const sorting = {year_desc:'年份从新到旧',year_asc:'年份从旧到新',count_desc:'题量从多到少',title_asc:'按卷名排序',
            recent:'最近成绩日期',used:'成绩次数最多'};
        if (source) {
            field(basic,'paper_kind','整卷分类','全部分类',paperKinds,true);
            field(basic,'difficulty_level','整卷难度','全部难度',levels,true);
            Object.assign(sorting,{difficulty_asc:'难度从低到高',difficulty_desc:'难度从高到低'});
            field(more,'subject','主考学科','全部学科',{},true);
            field(more,'itemLevel','试题难度','全部难度',{easy:'简单',medium:'中等',hard:'困难',expert:'极难'},true);
            range('coefficient','整卷难度系数','0.000','1.000',1,0.001);
            range('visual','图表题占比（%）','0','100',100,0.1);
        }
        if (!exam) field(basic,'sort','排序','默认顺序',sorting);
        field(more,'usage','使用情况','全部试卷',{...(source ? {star:'收藏'} : {}),used:'已有成绩',fresh:'零记录'});
        range('count','题量','最少','最多',99999);
        function snapshot() {
            return {open:details.open,sources:source?.value(),...Object.fromEntries(Object.keys(fields).map(key=>[key,value(key)]))};
        }
        const searchIndex = new WeakMap();
        function searchable(p, key, kind) {
            if (!searchIndex.has(p)) {
                const origin = kind==='source' ? labelsForSearch(p) : '';
                const code = kind==='cart' ? '' : window.Campus?.paperCode?.(key);
                searchIndex.set(p,cleanTerm([p.title,corrected(p.title),key,code,p.year,origin].join(' ')));
            }
            return searchIndex.get(p) + cleanTerm(aliases(p));
        }
        function usage(p) { return window.Campus?.usage?.(paperKey(p)) || {}; }
        const count = p => p.count ?? p.question_count ?? 0;
        function filter() {
            const terms = search.value.split(/\s+/).map(searchTerm).filter(Boolean);
            const conditions = snapshot();
            const selection = conditions.sources;
            const value = key => conditions[key] || '';
            function inRange(key,n) {
                const low = value(key+'Min'), high = value(key+'Max');
                return (!low && !high) || (n!=null && (!low || n>=+low) && (!high || n<=+high));
            }
            const hasSource = selection && (selection.include.length || selection.exclude.length);
            let favorites = new Set();
            if (value('usage')==='star') {
                try { favorites = new Set(JSON.parse(window.BioPreferences.getItem('biobank.archive.favorites') || '[]')); } catch {}
            }
            const visible = papers.filter(p=>{
                const key = paperKey(p), kind = paperType(p);
                if (value('kind') && value('kind')!==kind) return false;
                if (hasSource && (kind!=='source' || !matches(selection,p))) return false;
                if (value('year') && value('year')!==String(p.year||'unknown')) return false;
                if (value('from') && !(p.year>=+value('from'))) return false;
                if (value('to') && !(p.year && p.year<=+value('to'))) return false;
                if (value('usage')==='star' && (kind!=='source' || !favorites.has(key.slice(7)))) return false;
                if (value('usage')==='used' && !usage(p).count) return false;
                if (value('usage')==='fresh' && usage(p).count) return false;
                if (!inRange('count',count(p))) return false;
                const info = metrics.get(key);
                if (value('paper_kind') && info?.paper_kind!==value('paper_kind')) return false;
                if (value('difficulty_level') && info?.difficulty_level!==value('difficulty_level')) return false;
                if (value('subject') && !info?.subject_counts?.[value('subject')]) return false;
                if (value('itemLevel') && !info?.difficulty_counts?.[value('itemLevel')]) return false;
                if (!inRange('coefficient',info?.difficulty_coefficient)) return false;
                if (!inRange('visual',info?.question_count ? 100*info.visual_count/info.question_count : null)) return false;
                if (terms.length) {
                    const haystack = searchable(p,key,kind);
                    if (!terms.every(term=>haystack.includes(term))) return false;
                }
                return true;
            });
            const byDifficulty = (a,b,direction) => {
                const first = metrics.get(paperKey(a))?.difficulty_coefficient;
                const second = metrics.get(paperKey(b))?.difficulty_coefficient;
                return first==null || second==null ? Number(first==null)-Number(second==null) : direction*(first-second);
            };
            const compare = {
                year_desc:(a,b)=>(b.year||0)-(a.year||0), year_asc:(a,b)=>(a.year||Infinity)-(b.year||Infinity),
                count_desc:(a,b)=>count(b)-count(a), title_asc:(a,b)=>byTitle.compare(a.title,b.title),
                recent:(a,b)=>String(usage(b).lastDate||'').localeCompare(usage(a).lastDate||''),
                used:(a,b)=>(usage(b).count||0)-(usage(a).count||0),
                difficulty_asc:(a,b)=>byDifficulty(a,b,1), difficulty_desc:(a,b)=>byDifficulty(a,b,-1)
            }[value('sort')];
            if (compare) visible.sort(compare);
            status.textContent = '匹配 '+visible.length+' / '+papers.length+' 份' + (loading?' · 正在读取原卷统计':failed?' · 原卷统计读取失败':'');
            const n = advanced.filter(key=>value(key)).length;
            details.querySelector('summary').textContent = '更多筛选'+(n?' · '+n:'');
            return visible;
        }
        function summary(p) {
            const info = metrics.get(paperKey(p));
            const level = levels[info?.difficulty_level];
            return [paperType(p)==='source' && label(p), p.year && p.year+' 年', count(p)+' 题',
                paperKinds[info?.paper_kind],level,info?.difficulty_coefficient?.toFixed(3)].filter(Boolean).join(' · ');
        }
        root.querySelector('.bb-status button').onclick = () => {
            for (const input of Object.values(fields)) input.value = '';
            pendingSubject = '';
            search.value = '';
            source?.clear({silent:true});
            onChange();
        };
        if (source) {
            loading = true;
            for (const item of metricsFields) item.disabled = true;
            paperMetrics().then(data=>{
                metrics = data;
                const subjects = unique([...metrics.values()].flatMap(p=>Object.keys(p.subject_counts || {})));
                for (const topic of subjects.sort((a,b)=>a.localeCompare(b,'zh-CN'))) fields.subject.append(new Option(topic,topic));
                if (subjects.includes(pendingSubject)) fields.subject.value = pendingSubject;
                for (const item of metricsFields) item.disabled = false;
            }).catch(()=>{ failed = true; }).finally(()=>{
                loading = false;
                if (root.isConnected) onChange();
            });
        }
        return {filter, summary, snapshot};
    }

    function examFilter(host, exams, onChange, state={}) {
        const linked = new Set(exams.filter(e=>e.paperState==='current' && e.paperKey).map(e=>e.paperKey));
        if (!host || !linked.size) { if (host) host.hidden=true; return; }
        host.hidden=false;
        host.classList.add('bb-exam-filters');
        host.innerHTML='<details><summary>按关联试卷筛选</summary><input type="search" placeholder="卷名、卷号、来源或年份" aria-label="搜索试卷"><div></div></details>';
        const fold = host.querySelector('details'), title = host.querySelector('summary'), search = host.querySelector('input');
        const box = host.querySelector('div');
        search.value = state.query || '';
        let loading = false, picker;
        function update() {
            const shown = picker.filter(), settings = picker.snapshot();
            const {open,sort,sources,...criteria} = settings;
            const active = search.value.trim() || sources?.include.length || sources?.exclude.length || Object.values(criteria).some(Boolean);
            title.textContent = '按关联试卷筛选'+(active?' · '+shown.length+' 份':'');
            onChange(active ? shown.map(paperKey) : null,{...settings,query:search.value,expanded:fold.open});
        }
        async function show() {
            if (!fold.open || picker || loading) return;
            loading = true;
            try {
                const campus = window.Campus;
                const cached = campus.cache.papers;
                const all = cached.length ? cached : (await campus.refresh()).papers;
                if (!fold.isConnected) return;
                const papers = all.filter(p=>linked.has(paperKey(p)));
                picker = paperFilter(box,{papers,search,onChange:update,state,exam:true});
                search.oninput=update;
                update();
            } catch(error) { box.textContent=error.message; }
            finally { loading=false; }
        }
        fold.ontoggle=show;
        fold.open=!!state.expanded;
    }
    const api = {examFilter, paperFilter, presets, directory, label, corrected, category, displayName, searchTerm, labelsForSearch, normalize, matches, appendParams, mount, mountArchive};
    if (typeof document === 'undefined') { module.exports = api; return; }
    window.BioSources = api;
})();
