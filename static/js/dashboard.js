(function () {
    'use strict';
    const el = id => document.getElementById(id);
    const make = (tag, text) => {
        const item = document.createElement(tag);
        if (text != null) item.textContent = text;
        return item;
    };
    async function get(url) {
        const response = await fetch(url);
        if (!response.ok) throw Error('读取工作台数据失败');
        return response.json();
    }
    function subjects(items, counts) {
        const max = Math.max(1, ...Object.values(counts));
        el('homeSubjects').replaceChildren(...items.map(subject => {
            const count = counts[subject.id] || 0;
            const button = make('button');
            button.type = 'button';
            button.dataset.viz = subject.title;
            button.dataset.stat = count.toLocaleString() + ' 题';
            button.onclick = () => window.BioBank.openDiscipline(subject.id);
            const track = make('span');
            track.style.setProperty('--portion', (100 * count / max) + '%');
            button.append(make('span', subject.title), track, make('strong', count));
            return button;
        }));
    }
    function recent(originals, saved) {
        const items = originals.length ? originals : saved;
        el('homeListTitle').textContent = originals.length ? '近期原卷' : '最近组卷';
        el('homeListAction').onclick = () => !originals.length ? window.openSavedPapersModal() :
            window.selectWorkspace('originals', '原卷库');
        const list = el('homeList');
        list.replaceChildren(...items.slice(-3).reverse().map(item => {
            const line = make('article');
            const open = make('button');
            const key = item.key.slice(item.key.indexOf(':') + 1);
            const year = item.year || '';
            open.append(make('b', year || '—'), make('span', item.title.replace(/^\s*(?:19|20)\d\d\s*年?\s*/, '') || item.title));
            open.title = item.title;
            open.onclick = () => item.kind === 'saved' ? window.resumeSavedPaper(Number(key)) : window.PaperHub.open(key);
            const analysis = make('button', '考点分析');
            analysis.className = 'studio-link';
            analysis.onclick = () => window.BioAnalysis.openPaper(item.key);
            analysis.disabled = !item.count;
            line.append(open, make('small', item.count + ' 题'), analysis);
            return line;
        }));
        if (!items.length) {
            const button = make('button', '导入第一份试卷');
            button.className = 'studio-link';
            button.onclick = () => window.selectWorkspace('import','导入中心');
            list.append(button);
        }
    }
    let revision = 0;
    window.loadDashboardData = async function () {
        const token = ++revision;
        el('homeStatus').replaceChildren();
        try {
            const [stats, index, totals, disciplines] = await Promise.all([
                get('/api/stats?summary=true'), get('/api/bio/analysis/papers?dashboard=true'), get('/api/bio/analysis/subjects'),
                window.BioAnalysis.catalogue()
            ]);
            if (token !== revision) return;
            const originals = index.papers.filter(p => p.kind === 'source');
            const saved = index.papers.filter(p => p.kind === 'saved');
            const topicCount = disciplines.reduce((count, d) => count + d.topics.length, 0);
            el('homeSummary').textContent = `知识目录覆盖 ${disciplines.length} 个学科，共 ${topicCount.toLocaleString()} 个知识点`;
            el('homeTotal').textContent = stats.total_count.toLocaleString();
            el('homeVisual').textContent = stats.visual_count.toLocaleString();
            el('homeOriginal').textContent = index.original_count ?? originals.length;
            el('homeSaved').textContent = index.saved_count ?? saved.length;
            const cart = window.PaperStore?.cart || [];
            const score = cart.reduce((total, item) => total + (Number(item.score) || 0), 0);
            el('homeCartInfo').textContent = cart.length
                ? `${window.PaperStore.meta?.title || '当前试卷'} · 已选 ${cart.length} 题，共 ${Number(score.toFixed(2))} 分`
                : '0 题';
            el('homeCartAction').onclick = () => window.selectWorkspace('paper','选题组卷');
            el('homeCartAction').textContent = cart.length ? '继续组卷 →' : '开始选题 →';
            subjects(disciplines, totals.counts);
            recent(originals, saved);
        } catch (error) {
            const retry = make('button', '重新加载工作台');
            retry.className = 'studio-link';
            retry.onclick = window.loadDashboardData;
            el('homeStatus').replaceChildren(error.message + '  ', retry);
        }
    };
    window.startManualQuestion = function () {
        window.selectWorkspace('bank', '题库管理');
        window.requestAnimationFrame(() => window.openNewQuestionEditor?.());
    };
    window.resumeSavedPaper = async function (id) {
        window.selectWorkspace('paper', '选题组卷');
        await window.loadSavedPaper(id);
    };
})();
