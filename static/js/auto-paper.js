/* Seat allocation by largest remainders; residual paths balance subject and difficulty simultaneously. */
(function () {
    'use strict';
    const difficultyNames = {easy:'简单', medium:'中等', hard:'困难', expert:'极难', unrated:'待评估'};
    const kinds = {single_choice:'单选题', multi_choice:'多选题', mtf:'MTF（逐项判断）', fill_in_blank:'填空题', detailed_answer:'解答题', experimental:'实验题'};
    function allocate(total, weights) {
        if (!Number.isInteger(total) || total < 1) throw Error('请填写正整数题量。');
        const sum = weights.reduce((n, x) => n + x, 0);
        if (!sum || weights.some(x => !Number.isFinite(x) || x < 0)) throw Error('请填写正的配比总数。');
        const exact = weights.map(x => total * x / sum);
        const quotas = exact.map(Math.floor);
        const ranked = exact.map((x,i) => ({i, fraction:x-quotas[i]})).sort((a,b) => b.fraction-a.fraction);
        const extra = total - quotas.reduce((n,x) => n+x, 0);
        for (let i=0; i<extra; i++) quotas[ranked[i].i]++;
        return quotas;
    }
    function shuffle(list) {
        for (let i=list.length - 1; i>0; i--) {
            const j = Math.floor(Math.random() * (i+1));
            [list[i], list[j]] = [list[j], list[i]];
        }
        return list;
    }
    // Each item belongs to exactly one cell; the primary topic fixes the row.
    function draw(pool, count, scopes, levels, all = pool) {
        if (!Number.isInteger(count) || count < 1) throw Error('请填写正整数题量。');
        const rows = allocate(count, scopes.map(x => x.weight));
        const cols = allocate(count, levels.map(x => x.weight));
        const buckets = rows.map(() => cols.map(() => []));
        const blocks = new Map();
        const sizes = new Map();
        for (const q of all) if (q.group) sizes.set(q.group, (sizes.get(q.group) || 0) + 1);
        const seen = new Set();
        for (const q of pool) {
            if (seen.has(q.id)) continue;
            seen.add(q.id);
            const primary = String(q.primary ?? '');
            const i = scopes.findIndex(s => !s.code || primary === s.code || primary.startsWith(s.code + '.'));
            const j = levels.findIndex(s => !s.code || s.code === q.difficulty);
            if (i < 0 || j < 0) continue;
            if (q.group && sizes.get(q.group) > 1) {
                if (!blocks.has(q.group)) blocks.set(q.group, []);
                blocks.get(q.group).push({q, i, j});
            } else buckets[i][j].push(q);
        }
        // A complete block must match every filter, including subject, usage and year.
        const groups = [...blocks].filter(([id, block]) => block.length === sizes.get(id) && block.length <= count)
            .map(([, block]) => block);
        if (!groups.length) return fill(buckets, rows, cols, scopes, levels);

        // Group seats consume both quotas at once. Equal quota vectors are
        // interchangeable for the residual single-question flow.
        const empty = {left:[...rows, ...cols], picked:0};
        const states = new Map([[empty.left.join(','), empty]]);
        const singles = buckets.flat(2).length;
        const grouped = groups.reduce((n, b) => n + b.length, 0);
        const preferred = count * grouped / (singles + grouped);
        const available = [...rows, ...cols].map(() => 0);
        for (const block of groups) for (const {i, j} of block) {
            available[i]++; available[rows.length + j]++;
        }
        // Bound multi-axis search for large collections. A one-dimensional
        // paper has at most 2001 states and uses exact subset-sum selection.
        const maxStates = 4096;
        for (const block of shuffle(groups)) {
            if (states.size >= maxStates) break;
            for (const previous of [...states.values()]) {
                const left = [...previous.left];
                if (block.some(({i, j}) => --left[i] < 0 || --left[rows.length+j] < 0)) continue;
                const key = left.join(',');
                if (states.has(key)) continue;
                states.set(key, {left, previous, block, picked: previous.picked + block.length});
                if (states.size >= maxStates) break;
            }
            if (states.has(empty.left.map(() => 0).join(',')) && !singles) break;
        }
        const options = [...states.values()].sort((a,b) => Math.abs(a.picked-preferred) - Math.abs(b.picked-preferred));
        // Try representative allocations first, then the all-single fallback.
        let best;
        for (const state of [...options.slice(0, 48), empty]) {
            const plan = fill(buckets, state.left.slice(0, rows.length), state.left.slice(rows.length), scopes, levels);
            const used = state.picked + plan.items.length;
            if (best && best.used >= used) continue;
            best = {used, plan, state};
            if (plan.complete) break;
        }
        const {plan, state} = best;
        const selected = [];
        for (let step = state; step.block; step = step.previous) selected.push(step.block);
        selected.sort((a,b) => a[0].i - b[0].i);
        plan.items = [...selected.flatMap(block => block.map(item => item.q)), ...plan.items];
        for (const [index, row] of [...plan.byScope, ...plan.byLevel].entries()) {
            row.actual += empty.left[index] - state.left[index];
            row.target = empty.left[index];
            row.available += available[index];
        }
        return plan;
    }
    function fill(buckets, rows, cols, scopes, levels) {
        const offset = 1+rows.length, sink = offset+cols.length;
        const graph = Array.from({length:sink+1}, () => []);
        function edge(u,v,cap) {
            const a = {v, cap}, b = {v:u, cap:0};
            a.back=b; b.back=a;
            graph[u].push(a); graph[v].push(b);
            return a;
        }
        const starts = rows.map((n,i) => edge(0,i+1,n));
        const ends = cols.map((n,j) => edge(offset+j,sink,n));
        const cells = buckets.map((row,i) => row.map((bucket,j) => edge(i+1,offset+j,bucket.length)));
        graph.forEach(shuffle);
        // Augment along residual paths, including paths that reassign previous seats.
        while (true) {
            const prev = Array(graph.length).fill(null), queue = [0];
            for (const u of queue) {
                if (prev[sink]) break;
                for (const e of graph[u]) if (e.cap > 0 && e.v !== 0 && !prev[e.v]) {
                    prev[e.v] = e; queue.push(e.v);
                }
            }
            if (!prev[sink]) break;
            let amount = Infinity;
            for (let v=sink;v;v=prev[v].back.v) amount = Math.min(amount,prev[v].cap);
            for (let v=sink;v;v=prev[v].back.v) {
                prev[v].cap -= amount; prev[v].back.cap += amount;
            }
        }
        const items=[], byScope=[], byLevel=[];
        buckets.forEach((row,i) => {
            const group = row.flatMap((b,j) => {
                // Sample just the required seats from very large buckets.
                const k = cells[i][j].back.cap;
                for (let n = 0; n < k; n++) {
                    const p = n + Math.floor(Math.random() * (b.length - n));
                    [b[n], b[p]] = [b[p], b[n]];
                }
                return b.slice(0, k);
            });
            items.push(...shuffle(group));
            byScope.push({...scopes[i], target:rows[i], actual:group.length, available:row.reduce((n,b) => n+b.length,0)});
        });
        levels.forEach((level,j) => byLevel.push({...level, target:cols[j], actual:cols[j]-ends[j].cap,
            available:buckets.reduce((n,row) => n+row[j].length,0)}));
        return {items, byScope, byLevel, complete:starts.every(e => e.cap===0)};
    }
    if (typeof document === 'undefined') { module.exports = {allocate,draw}; return; }

    const id = name => document.getElementById('ap-'+name);
    const element = (tag, text, cls) => {
        const e=document.createElement(tag);
        if (text != null) e.textContent=text;
        if (cls) e.className=cls;
        return e;
    };
    let dialog, catalog, pool, limit, plan, activeCart, sourcePicker, requestId = 0;
    const currentCart = () => JSON.stringify(window.PaperStore.cart.map(item => [item.id, item.score]));
    function options(select, entries, value) {
        select.replaceChildren(...entries.map(([key,label]) => new Option(label,key)));
        if (value != null) select.value = value;
    }
    function makeScope(subjectCode) {
        const row=element('div',null,'ap-scope');
        row.innerHTML='<select aria-label="学科"></select><select aria-label="专题"></select><input type="number" aria-label="范围权重" value="1" min="1" max="1000" step="1"><output></output><button type="button" title="删除此范围" aria-label="删除此范围">×</button>';
        const [subject,section] = row.querySelectorAll('select');
        const used=new Set([...id('rules').children].map(row=>row.children[0].value));
        options(subject,catalog.disciplines.map(d=>[d.id,d.title]),subjectCode || catalog.disciplines.find(d=>!used.has(d.id))?.id || catalog.disciplines[0].id);
        const refresh = () => {
            const d=catalog.disciplines.find(d=>d.id===subject.value);
            options(section,[['','全部专题'],...d.sections.filter(s=>!catalog.secondary_only_sections.includes(s.id)).map(s=>[s.id,s.title])]);
        };
        refresh();
        subject.onchange=refresh;
        row.querySelector('button').onclick=()=>{
            row.remove();
            if (!id('rules').children.length) id('custom').checked=false;
            reset();
        };
        id('rules').append(row);
    }
    function reset() {
        plan=null;
        id('report').hidden=true;
        id('accept').disabled=true;
        id('run').textContent='生成选题方案';
        id('message').textContent='';
        id('accept').textContent=id('target').value==='replace' && window.PaperStore.cart.length ? '替换试题篮' : '加入试题篮';
        id('subjects').hidden=!id('custom').checked;
        id('levels').hidden=!id('stratified').checked;
        id('level').disabled=id('stratified').checked;
        if (id('custom').checked && !id('rules').childElementCount) makeScope();
        const total=Number(id('count').value);
        for (const container of [id('rules'),id('levels')]) {
            for (const input of container.querySelectorAll('input')) {
                input.disabled = !!input.closest('[hidden]');
                input.required = !input.disabled;
            }
            const rows=[...container.children];
            const weights=rows.map(row=>Number(row.querySelector('input').value));
            let values=[];
            if (total>0 && total<=limit && Number.isInteger(total) && weights.some(Boolean)
                && weights.every(n=>Number.isInteger(n) && n>=0 && n<=1000)) values=allocate(total,weights);
            rows.forEach((row,i)=>{row.querySelector('output').textContent=values[i]==null?'—':values[i]+' 题';});
        }
    }
    function generate() {
        if (!id('options').reportValidity()) return;
        try {
            const count=Number(id('count').value);
            const append=id('target').value==='append';
            const basket=new Set(window.PaperStore.cart.map(x=>Number(x.id)));
            if (count+(append?basket.size:0)>limit) throw Error('试题篮容量为 '+limit+' 题，当前可选 '+(append?limit-basket.size:limit)+' 题。');
            const scopes = id('custom').checked ? [...id('rules').children].map(row=>{
                const [d,s,w]=row.children;
                return {code:s.value||d.value,label:d.selectedOptions[0].text+(s.value?' · '+s.selectedOptions[0].text:''),weight:Number(w.value)};
            }) : [{code:'',weight:1,label:'全部学科'}];
            for (const [i,r] of scopes.entries()) {
                if (scopes.slice(i+1).some(b=>r.code===b.code || b.code.startsWith(r.code+'.') || r.code.startsWith(b.code+'.')))
                    throw Error(r.label+' 与其他范围重叠，请为同一学科选择不同的专题，或合并权重。');
            }
            const levels = id('stratified').checked ? [...id('levels').children].map(row=>({
                code:row.dataset.level, label:difficultyNames[row.dataset.level], weight:Number(row.querySelector('input').value)
            })).filter(x=>x.weight>0) : [{code:id('level').value,weight:1,label:id('level').selectedOptions[0].text}];
            if (!levels.length) throw Error('请为至少一个难度填写正数权重。');
            const year1=+id('from').value,year2=+id('to').value;
            if (year1 && year2 && year1>year2) throw Error('请选择早于或等于结束年份的起始年份。');
            const source=pool.filter(q=>(!append || !basket.has(q.id)) && (!id('fresh').checked || !q.used) &&
                sourcePicker.matches(q) && (!id('skipZero').checked || q.score!==0) &&
                (!id('type').value || q.question_type===id('type').value) &&
                (!id('visual').value || q.visual===(id('visual').value==='yes')) &&
                (!year1 || q.year && q.year>=year1) && (!year2 || q.year && q.year<=year2));
            plan=draw(source,count,scopes,levels,pool);
            activeCart=currentCart();
            // Shuffle whole passages only and use the same member order as the cart.
            const units = new Map();
            for (const q of plan.items) {
                const key = q.group ? 'g'+q.group : q.id;
                if (!units.has(key)) units.set(key, []);
                units.get(key).push(q);
            }
            const ordered = [...units.values()];
            for (const block of ordered) block.sort((a,b) => a.group_position - b.group_position);
            if (id('order').value==='shuffle') shuffle(ordered);
            else {
                const scope = q => scopes.findIndex(s => !s.code || q.primary === s.code || q.primary?.startsWith(s.code+'.'));
                ordered.sort((a,b) => scope(a[0])-scope(b[0]));
            }
            plan.items = ordered.flat();
            if (id('points').value) plan.items=plan.items.map(q=>({...q,score:Number(id('points').value)}));
            const report=id('report');
            report.replaceChildren();
            const heading=element('h3',plan.complete?'方案已生成 · '+count+' 题':'按当前配比可选 '+plan.items.length+' / '+count+' 题');
            report.append(heading);
            const grid=element('div',null,'ap-quotas');
            const showRow = (labels, cls) => {
                const row=element('div',null,cls);
                for (const text of labels) row.append(element('span',text));
                grid.append(row);
            };
            showRow(['选题条件','候选','目标','选中'],'ap-heading');
            for (const item of [...plan.byScope,...plan.byLevel]) showRow([item.label,item.available,item.target,item.actual],item.target===item.actual?'':'ap-missing');
            report.append(grid);
            if (!plan.complete) report.append(element('p','请调整题量或筛选条件','ap-missing'));
            else {
                const counts={};
                for (const q of plan.items) counts[q.difficulty]=(counts[q.difficulty]||0)+1;
                report.append(element('p',Object.entries(difficultyNames).filter(([k])=>counts[k]).map(([k,v])=>v+' '+counts[k]+' 题').join('　')));
                const list=element('details');
                list.append(element('summary','查看已选试题'));
                for (const q of plan.items) list.append(element('p',['#'+q.seq_num,window.BioSources.label(q),q.year && q.year+' 年',kinds[q.question_type],difficultyNames[q.difficulty]].filter(Boolean).join(' · ')+'　'+q.excerpt));
                report.append(list);
            }
            report.hidden=false;
            id('run').textContent='重新抽取';
            id('accept').disabled=!plan.complete;
            id('message').textContent=plan.complete?'已选 '+count+' 题':'缺 '+(count-plan.items.length)+' 题';
            report.scrollIntoView({block:'nearest'});
        } catch(error) {
            plan=null;
            id('accept').disabled=true;
            id('message').textContent=error.message;
        }
    }
    function mount() {
        dialog=element('dialog');
        dialog.id='autoPaperDialog';
        dialog.setAttribute('aria-labelledby','ap-title');
        dialog.innerHTML=`
        <header><h2 id="ap-title">自动组卷</h2><button type="button" id="ap-reset" class="glass-btn" disabled>重置</button><button type="button" id="ap-close" aria-label="关闭自动组卷">×</button></header>
        <form id="ap-options">
            <div class="ap-setup">
                <label>抽取题数<input type="number" id="ap-count" min="1" step="1" required value="20"></label>
                <label>题型<select id="ap-type"></select></label>
                <label>难度<select id="ap-level"></select></label>
                <label>每题分值<input type="number" min="0" max="1000" step="0.01" id="ap-points" placeholder="沿用原分值"></label>
            </div>
            <div class="ap-section" id="ap-sources"></div>
            <div class="ap-section">
                <label class="ap-check"><input type="checkbox" id="ap-custom">按主考点分配题量</label>
                <div id="ap-subjects" hidden>
                    <div class="ap-scope ap-heading"><span>学科</span><span>专题</span><span>权重</span><span>题数</span></div>
                    <div id="ap-rules"></div>
                    <div class="ap-actions"><button type="button" id="ap-add">＋ 添加范围</button><button type="button" id="ap-all">全科等比</button></div>
                </div>
            </div>
            <div class="ap-section">
                <label class="ap-check"><input type="checkbox" id="ap-stratified">按难度分配题量</label>
                <div id="ap-levels" hidden></div>
            </div>
            <details class="ap-section">
                <summary>年份、题面与使用记录</summary>
                <div class="ap-setup">
                    <label>起始年份<select id="ap-from"></select></label>
                    <label>结束年份<select id="ap-to"></select></label>
                    <label>题面<select id="ap-visual"><option value="">全部题面</option><option value="yes">图表题</option><option value="no">文字与公式题</option></select></label>
                    <label class="ap-check"><input type="checkbox" id="ap-fresh">只选首次使用</label>
                    <label class="ap-check"><input type="checkbox" id="ap-skipZero">跳过原卷零分题</label>
                </div>
            </details>
            <div class="ap-setup ap-end">
                <label>试题顺序<select id="ap-order"><option value="scope">按范围排列</option><option value="shuffle">随机排列</option></select></label>
                <label>试题篮<select id="ap-target"><option value="replace">替换试题篮</option><option value="append">加入试题篮</option></select></label>
            </div>
            <div id="ap-report" hidden></div>
        </form>
        <footer><span role="status" id="ap-message"></span><button class="glass-btn" id="ap-run" type="button">生成选题方案</button><button class="glass-btn-primary" id="ap-accept" type="button" disabled>加入试题篮</button></footer>`;
        document.body.append(dialog);
        options(id('type'),[['','全部题型'],...Object.entries(kinds)]);
        let beforeExperiment = null;
        id('type').onchange = () => {
            if (id('type').value==='experimental') {
                beforeExperiment = id('count').value;
                id('count').value = '1';
            } else if (beforeExperiment !== null) {
                if (id('count').value === '1') id('count').value = beforeExperiment;
                beforeExperiment = null;
            }
        };
        options(id('level'),[['','全部难度'],...Object.entries(difficultyNames)]);
        for (const [index,key] of ['easy','medium','hard','expert'].entries()) {
            const label=element('label',difficultyNames[key]);
            label.dataset.level=key;
            const input=element('input');
            Object.assign(input,{type:'number',min:'0',max:'1000',step:'1',value:String([2,4,3,1][index])});
            input.setAttribute('aria-label',difficultyNames[key]+'权重');
            input.defaultValue=input.value;
            label.append(input,element('output'));
            id('levels').append(label);
        }
        id('close').onclick=()=>dialog.close();
        id('reset').onclick=()=>{
            id('options').reset();
            id('target').value=window.PaperStore.cart.length?'append':'replace';
            sourcePicker.clear({silent:true});
            beforeExperiment=null;
            id('rules').replaceChildren();
            reset();
            id('count').focus();
            id('options').scrollTop=0;
        };
        id('options').oninput=reset;
        id('options').onchange=reset;
        id('options').onsubmit=event=>{event.preventDefault();generate();};
        id('add').onclick=()=>{makeScope();reset();id('rules').lastElementChild.firstElementChild.focus();};
        id('all').onclick=()=>{id('rules').replaceChildren();for (const d of catalog.disciplines) makeScope(d.id);reset();};
        id('run').onclick=generate;
        id('accept').onclick=()=>{
            if (!plan?.complete) return;
            if (activeCart!==currentCart()) {reset();id('message').textContent='试题篮已更改，请重新抽取。';return;}
            if (window.applyAutomaticPaper(plan.items,id('target').value==='replace',limit)) dialog.close();
        };
    }
    async function open() {
        if (!dialog) mount();
        const request=++requestId;
        dialog.showModal();
        id('reset').disabled=id('run').disabled=id('accept').disabled=true;
        id('report').hidden=id('options').hidden=true;
        id('message').textContent='正在读取题库…';
        try {
            const get = async url => {
                const response=await fetch(url,{cache:'no-store'});
                if (!response.ok) throw Error('读取题库出错，请重新打开自动组卷。');
                return response.json();
            };
            const [data,tree]=await Promise.all([get('/api/bio/selection/pool'),
                window.BioBank?.taxonomyData?.() ?? get('/api/bio/taxonomy')]);
            if (request!==requestId || !dialog.open) return;
            catalog=tree;pool=data.items;limit=data.cart_limit;
            const sources=data.source_catalog ?? [...new Set(pool.map(q=>q.source).filter(Boolean))];
            if (sourcePicker) sourcePicker.setSources(sources);
            else sourcePicker=window.BioSources.mount(id('sources'), {sources,onChange:reset});
            id('count').max=String(limit);
            const years=[...new Set(pool.map(q=>q.year).filter(Boolean))].sort((a,b)=>a-b).map(y=>[String(y),y+' 年']);
            const from=id('from').value,to=id('to').value;
            options(id('from'),[['','最早年份'],...years],years.some(([y])=>y===from)?from:'');
            options(id('to'),[['','最近年份'],...years.reverse()],years.some(([y])=>y===to)?to:'');
            id('target').value=window.PaperStore.cart.length?'append':'replace';
            id('options').hidden=false;
            reset();
            id('reset').disabled=id('run').disabled=false;
            id('count').focus();
            id('options').scrollTop=0;
        } catch (error) {
            if (request===requestId && dialog.open) id('message').textContent=error.message;
        }
    }
    window.BioAutoPaper={open};
})();
