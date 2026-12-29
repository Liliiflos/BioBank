(function () {
    'use strict';
    const el = id => document.getElementById(id);
    const make = (tag, text) => {
        const item = document.createElement(tag);
        if (text != null) item.textContent = text;
        return item;
    };
    // Pinnae taper along a quadratic rachis. CSS supplies the current tonal palette.
    function botanicalMark() {
        const svg=el('mdFronds');
        const put=(parent,tag,attrs)=>{
            const n=document.createElementNS(svg.namespaceURI,tag);
            for(const [key,value] of Object.entries(attrs))n.setAttribute(key,value);
            parent.append(n);
            return n;
        };
        put(svg,'circle',{cx:264,cy:175,r:138,fill:'currentColor',opacity:.065});
        put(svg,'circle',{cx:264,cy:175,r:119,stroke:'currentColor','stroke-width':.8,fill:'none',opacity:.19});
        const num=x=>Number(x.toFixed(1));
        function frond([x0,y0],[x1,y1],[x2,y2],span,n,opacity) {
            const group=put(svg,'g',{opacity,fill:'currentColor'});
            put(group,'path',{d:'M'+x0+' '+y0+' Q'+x1+' '+y1+' '+x2+' '+y2,fill:'none',
                stroke:'currentColor','stroke-width':2.4,'stroke-linecap':'round'});
            for(let i=0;i<n;i++) for(const side of [-1,1]) {
                const t=(i+(side===1?.45:0))/n*.83+.13,u=1-t;
                const x=u*u*x0+2*u*t*x1+t*t*x2, y=u*u*y0+2*u*t*y1+t*t*y2;
                const angle=Math.atan2(u*(y1-y0)+t*(y2-y1),u*(x1-x0)+t*(x2-x1))*180/Math.PI;
                const size=span*(1-Math.pow(t,2.5))*(.9+Math.sin(i*5+side)*.07);
                const leaf=put(group,'g',{transform:'translate('+num(x)+' '+num(y)+') rotate('+num(angle)+') scale('+num(size/60)+' '+num(side*size/60)+')'});
                put(leaf,'path',{d:'M-1 0 C5 13 3 22 15 31 C25 39 42 43 55 54 C49 36 40 18 26 12 Q18 8 -1 0Z'});
                put(leaf,'path',{d:'M1 1 Q29 22 49 47 M16 14 L16 25 M24 22 L24 31 M32 30 L32 36 M16 14 L25 16 M24 22 L33 24 M32 30 L40 32',
                    fill:'none',stroke:'var(--md-leaf-vein)','stroke-width':1.25,opacity:.85});
            }
            put(group,'path',{d:'M'+x2+' '+y2+'q-3 -9 2 -18q7 11 -2 18',transform:'rotate('+
                num(Math.atan2(y2-y1,x2-x1)*180/Math.PI+90)+' '+x2+' '+y2+')'});
        }
        frond([295,315],[280,180],[371,91],50,12,.30);
        frond([297,320],[202,219],[67,196],49,13,.43);
        frond([289,318],[171,173],[280,30],66,15,.84);
    }
    botanicalMark();
    async function get(url) {
        const response = await fetch(url);
        if (!response.ok) throw Error('读取工作台数据失败');
        return response.json();
    }
    function subjects(items, counts, total) {
        const peak = Math.max(1,...Object.values(counts));
        const panel=el('homeSubjects').closest('section');
        panel.classList.toggle('md-empty-library', total===0);
        panel.querySelector('h2').textContent = total===0 ? '添加试题' : '主考学科分布';
        if(total===0) {
            const choices=[
                ['upload_file','导入试卷',()=>window.Campus.importPage('paper')],
                ['edit_square','新建试题',()=>window.startManualQuestion()],
                ['cloud_download','从 GitHub 获取题库',()=>{
                    window.selectWorkspace('settings','系统设置');
                    requestAnimationFrame(()=>el('githubUpdates').scrollIntoView({block:'start'}));
                }]
            ];
            el('homeSubjects').replaceChildren(...choices.map(([icon,label,run])=>{
                const button=make('button'), glyph=make('i',icon), arrow=make('i','chevron_right');
                button.type='button';
                for(const i of [glyph,arrow]){i.className='md-icon';i.setAttribute('aria-hidden','true');}
                button.append(glyph,label,arrow);
                button.onclick=run;
                return button;
            }));
            return;
        }
        const bySize = [...items].sort((a,b) => (counts[b.id]||0)-(counts[a.id]||0));
        const modes = document.querySelectorAll('.md-subjects [data-metric]');
        function plot(mode) {
            for(const b of modes) b.setAttribute('aria-pressed', String(mode===b.dataset.metric));
            const maxValue = mode==='count' ? peak : peak*100/total;
            const step = Math.pow(10,Math.floor(Math.log10(maxValue)));
            const top = Math.ceil(maxValue / step * 2) * step / 2;
            const max = mode==='count' ? top : top*total/100;
            const axis = make('div');
            axis.className='md-subject-axis';
            axis.setAttribute('aria-hidden','true');
            const ticks=make('div');
            for(const n of [0,0.5,1]) ticks.append(make('span', (n*top).toLocaleString('zh-Hans',{maximumFractionDigits:2})+(mode==='ratio'?'%':'')));
            axis.append(ticks);
            el('homeSubjects').replaceChildren(axis,...bySize.map(subject => {
                const count = counts[subject.id] || 0;
                const number = count.toLocaleString('zh-Hans');
                const percent = total ? (100*count/total).toFixed(1)+'%' : '—';
                const button = make('button');
                button.type = 'button';
                button.dataset.viz = subject.title;
                button.dataset.stat = number + ' 题 · ' + percent;
                button.setAttribute('aria-label', subject.title + '，' + button.dataset.stat + '，查看试题');
                button.onclick = () => window.BioBank.openDiscipline(subject.id);
                const track = make('span');
                track.style.setProperty('--portion', (100 * count / max) + '%');
                track.style.setProperty('--emphasis', (62+38*count/max) + '%');
                button.append(make('span', subject.title), track, make('strong', mode==='count'?number:percent));
                return button;
            }));
        }
        for(const b of modes) b.onclick=()=>plot(b.dataset.metric);
        plot([...modes].find(x=>x.getAttribute('aria-pressed')==='true')?.dataset.metric||'count');
    }
    function recent(originals, saved) {
        const items = originals.length ? originals : saved;
        el('homeListTitle').textContent = originals.length ? '近期原卷' : '我的试卷';
        el('homeListAction').onclick = () => !originals.length ? window.openSavedPapersModal() :
            window.selectWorkspace('originals', '试卷管理');
        const list = el('homeList');
        list.replaceChildren(...items.slice(-3).reverse().map(item => {
            const line = make('article');
            const open = make('button');
            const key = item.key.slice(item.key.indexOf(':') + 1);
            const year = item.year || '';
            const glyph=make('i','description');
            glyph.className='md-icon';
            glyph.setAttribute('aria-hidden','true');
            const title=make('span');
            title.append(make('span', item.title.replace(/^\s*(?:19|20)\d\d\s*年?\s*/, '') || item.title));
            title.append(make('small',[year?year+' 年':'', item.count+' 题'].filter(Boolean).join(' · ')));
            open.append(glyph, title);
            open.title = item.title;
            open.onclick = () => item.kind === 'saved' ? window.resumeSavedPaper(Number(key)) : window.PaperHub.open(key);
            const analysis = make('button');
            analysis.title='考点分析';
            analysis.setAttribute('aria-label', '考点分析 · '+item.title);
            analysis.innerHTML='<i class="md-icon" aria-hidden="true">bar_chart</i>';
            analysis.className = 'studio-link';
            analysis.onclick = () => window.BioAnalysis.openPaper(item.key);
            analysis.disabled = !item.count;
            line.append(open,analysis);
            return line;
        }));
        if (!items.length) {
            const button = make('button', '开始组卷');
            button.type='button';
            button.className = 'md-tonal';
            button.onclick = () => window.Campus.cart();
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
            el('homeTotal').textContent = stats.total_count.toLocaleString();
            el('homeVisual').textContent = stats.visual_count.toLocaleString();
            el('homeOriginal').textContent = index.original_count ?? originals.length;
            el('homeSaved').textContent = index.saved_count ?? saved.length;
            const cart = window.PaperStore?.cart || [];
            const score = cart.reduce((total, item) => total + (Number(item.score) || 0), 0);
            const info = el('homeCartInfo');
            info.textContent = cart.length ? '已选 '+cart.length+' 题 · '+Number(score.toFixed(2))+' 分' : '';
            info.title = window.PaperStore?.meta?.title || '';
            const action = el('homeCartAction');
            action.onclick = () => window.Campus.cart();
            const glyph=make('i',cart.length?'edit_document':'add');
            glyph.className='md-icon';
            glyph.setAttribute('aria-hidden','true');
            action.replaceChildren(glyph,cart.length?'继续组卷':'选题组卷');
            if(!stats.total_count && !cart.length){
                glyph.textContent='folder_open';
                action.replaceChildren(glyph,'打开已有题库');
                action.onclick=()=>{
                    window.selectWorkspace('settings','系统设置');
                    requestAnimationFrame(()=>el('storagePath')?.focus());
                };
            }
            subjects(disciplines, totals.counts, stats.total_count);
            recent(originals, saved);
        } catch (error) {
            const retry = make('button', '重试');
            retry.className = 'studio-link';
            retry.onclick = window.loadDashboardData;
            el('homeStatus').replaceChildren(error.message + '  ', retry);
        }
    };
    window.startManualQuestion = function () {
        window.selectWorkspace('bank', '题目管理');
        window.requestAnimationFrame(() => window.openNewQuestionEditor?.());
    };
    window.resumeSavedPaper = async function (id) {
        await window.loadSavedPaper(id);
    };
})();
