/* Global navigation and quick search use the existing destination handlers. */
(() => {
    'use strict';
    const el = id => document.getElementById(id);
    const rail = el('mdRail');
    const compact = matchMedia('(max-width:1120px)');
    const mobile = matchMedia('(max-width:768px)');
    let manual = null;
    function layout() {
        const small = !mobile.matches && (manual ?? compact.matches);
        document.documentElement.classList.toggle('md-collapsed', small);
        rail.setAttribute('aria-expanded', String(!small));
        rail.title = small ? '展开导航' : '收起导航';
        rail.setAttribute('aria-label', rail.title);
    }
    rail.onclick = () => {
        manual = rail.getAttribute('aria-expanded') === 'true';
        layout();
        window.dispatchEvent(new Event('resize'));
    };
    [mobile,compact].forEach(q => q.addEventListener('change', () => {manual=null; layout();}));
    layout();
    const dialog = el('mdSearch'), input = el('mdQuery'), results = el('mdMatches');
    const destinations = Array.from(el('appNavigation').querySelectorAll('[data-app-nav-target]'), node => {
        const label = node.querySelector('span').textContent.trim();
        node.title = label;
        node.setAttribute('aria-label', label);
        return {label, kind:'页面', icon:node.querySelector('i'), run:()=>node.click()};
    });
    const power = document.querySelector('#appNavigation .app-nav-danger');
    power.title = '关闭题库';
    power.setAttribute('aria-label',power.title);
    const shortcuts = [
        ['导入试卷','upload_file',()=>Campus.importPage('paper'),'原卷 zip'],
        ['导入成绩','table_view',()=>Campus.importScores(),'分数 考试 阅卷'],
        ['添加试题','edit_square',()=>startManualQuestion(),'新建 录入'],
        ['试题篮','shopping_basket',()=>Campus.cart(),'组卷'],
        ['图表题','image',()=>BioBank.openVisuals(),'图片'],
        ['切换夜间模式','dark_mode',()=>toggleDarkMode(),'深色 日间 亮色'],
        ['数据存储位置','folder_open',()=>setting('dataLocationView'),'同步 文件夹 路径'],
        ['GitHub 更新','sync',()=>setting('githubUpdates'),'下载 版本 软件 题库']
    ].map(([label,icon,run,terms]) => ({label,icon,run,terms,kind:'操作'}));
    function setting(id) {
        el('appNavSettings').click();
        requestAnimationFrame(()=>el(id).scrollIntoView({block:'start'}));
    }
    let matches=[], cursor=0, pending, version=0, papers, controller;
    const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g,'');
    function select(index, scroll=true) {
        if(!matches.length) return;
        const previous = results.children[cursor];
        previous?.setAttribute('aria-selected','false');
        cursor = (index + matches.length) % matches.length;
        const current = results.children[cursor];
        current.setAttribute('aria-selected','true');
        input.setAttribute('aria-activedescendant', current.id);
        if(scroll) current.scrollIntoView({block:'nearest'});
    }
    function open(index) {
        const match=matches[index];
        if(match) { dialog.close(); match.run(); }
    }
    function draw(items, state='', preserve=false) {
        const active = preserve ? matches[cursor] : null;
        matches = items;
        input.removeAttribute('aria-activedescendant');
        el('mdFindState').textContent = state;
        results.replaceChildren(...items.map(({label,icon,kind},i)=>{
            const row=document.createElement('div');
            row.setAttribute('role','option');
            row.setAttribute('aria-selected','false');
            row.id='md-choice-'+i;
            const glyph=typeof icon==='string'?document.createElement('i'):icon.cloneNode();
            if(typeof icon==='string'){glyph.className='md-icon';glyph.textContent=icon;}
            glyph.setAttribute('aria-hidden','true');
            const name=document.createElement('span'), category=document.createElement('small');
            name.textContent=label;
            category.textContent=kind;
            row.append(glyph,name,category);
            row.onpointermove=()=>{if(cursor!==i)select(i,false);};
            row.onmousedown=event=>event.preventDefault();
            row.onclick=()=>open(i);
            return row;
        }));
        results.scrollTop=0;
        select(Math.max(0,items.indexOf(active)),false);
    }
    function search() {
        const query=normalize(input.value), token=++version;
        clearTimeout(pending);
        controller?.abort();
        const local=[...shortcuts,...destinations].filter(item=>normalize(item.label+(item.terms||'')).includes(query));
        draw(local, query && !local.length?'正在查找…':'');
        if(!query) return;
        pending=setTimeout(async()=>{
            const request=new AbortController();
            controller=request;
            const items=[];
            try {
                const id=query.match(/^#?([1-9]\d{0,8})$/)?.[1];
                if(id){
                    const record=await fetch('/api/questions?q=%23'+id+'&page=1&page_size=20',{signal:request.signal});
                    if(record.ok) {
                        const q=(await record.json()).items.find(x=>String(x.seq_num)===id);
                        if(q)items.push({label:'试题 #'+id,kind:'题目管理',icon:'article',run:()=>BioBank.locateQuestion(q)});
                    }
                }
                if(!papers){
                    const response=await fetch('/api/bio/analysis/papers',{signal:request.signal});
                    if(!response.ok) throw Error();
                    const data=await response.json();
                    if(token!==version)return;
                    papers=data.papers.filter(x=>['source','saved'].includes(x.kind)).map(x=>({
                        ...x, search:normalize(x.title+' '+(Campus.paperCode(x.key)||''))
                    }));
                }
                if(token!==version) return;
                for(const x of papers){
                    if(!x.search.includes(query))continue;
                    items.push({label:x.title,kind:x.kind==='source'?'原卷':'我的试卷',icon:'description',run:()=>Campus.paper(x.key)});
                    if(items.length>=30)break;
                }
                if(items.length || !local.length) draw([...local,...items],items.length?'':'换个关键词试试',true);
            } catch(error) {
                if(token===version && error.name!=='AbortError')draw([...local,...items],'试卷索引读取失败，请重试');
            }
        },180);
    }
    input.oninput=search;
    input.onkeydown=event=>{
        if(event.isComposing)return;
        if(event.key==='ArrowDown'||event.key==='ArrowUp'){
            event.preventDefault();
            select(cursor+(event.key==='ArrowDown'?1:-1));
        } else if(event.key==='Enter'){event.preventDefault();open(cursor);}
    };
    el('mdFind').onclick=()=>{
        if(dialog.open)return;
        input.value='';
        papers=null;
        dialog.showModal();
        search();
        input.focus();
    };
    dialog.addEventListener('close',()=>{version++;clearTimeout(pending);controller?.abort();});
    dialog.addEventListener('click',e=>{
        if(e.target!==dialog)return;
        const r=dialog.getBoundingClientRect();
        if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();
    });
    window.addEventListener('keydown',event=>{
        if(dialog.open){
            event.stopPropagation();
            return;
        }
        if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='k'&&!document.querySelector('dialog[open],[aria-modal=true]:not([hidden],.hidden)')){
            event.preventDefault();el('mdFind').click();
        }
    });
})();
