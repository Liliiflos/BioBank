/* A sample and the final files share the same saved student/question mapping. */
(() => {
'use strict';
const key='biobank.review_layout';
function preset(type='quiz'){
    const layout=PaperLayoutDefaults.defaults(type);
    if(type==='quiz'){
        layout.summary_text='本卷共 {count} 题，满分 {score} 分。';
        layout.notice_text='请按试题顺序从 t1 开始依次填涂。{rule}';
    }
    return {paper_type:type,layout,show_secret:false,show_notice:true,solution_space:0,
            include_explanations:true,include_key:true,show_paper_code:false,subtitle:''};
}
function open({batch,format,studentIds}){
    const ids=studentIds && new Set(studentIds);
    const selected=batch.papers.filter(p=>!ids||ids.has(p.studentId))
        .sort((a,b)=>a.paperCode.localeCompare(b.paperCode));
    if(!selected.length)throw Error('请选择含失分题的学生');
    const title=batch.title||'错题练习';
    let source=preset();
    try{
        const saved=JSON.parse(BioPreferences.getItem(key));
        if(saved && ['quiz','exam'].includes(saved.paper_type)) {
            source={...source,...saved,show_paper_code:false,layout:PaperLayoutDefaults.read(saved)};
            if(saved.batch!==batch.id)delete source.title;
        }
    }catch{}
    const dialog=document.createElement('dialog');
    dialog.className='review-layout';
    dialog.setAttribute('aria-labelledby','retLayoutHeader');
    const e=window.Campus.esc;
    const field=(label,control,full='')=>'<label class="rl-field '+full+'"><span>'+label+'</span>'+control+'</label>';
    const input=(k,max=200)=>'<input name="'+k+'" type="text" maxlength="'+max+'">';
    const check=(k,label)=>'<label><input type="checkbox" name="'+k+'">'+label+'</label>';
    const option=(k,label)=>'<option value="'+e(k)+'">'+e(label)+'</option>';
    const font=(k,label)=>field(label,'<select name="'+k+'">'+PaperLayoutDefaults.fonts[k].map(pair=>option(...pair)).join('')+'</select>');
    const token=(k,label)=>'<button type="button" data-place="'+k+'">'+label+'</button>';
    const buttonLabel=(format==='pdf'?'PDF':'Word');
    dialog.innerHTML='<form><header><h2 id="retLayoutHeader">导出错题卷</h2><b>'+selected.length+' 份 · '+buttonLabel+'</b>'+
        '<button type="button" class="rl-jump" data-preview>预览</button>'+
        '<button type="button" data-close aria-label="关闭"><i class="fa-solid fa-xmark"></i></button></header>'+
        '<div class="rl-content"><div class="rl-controls"><div class="rl-grid">'+
        field('试卷模板','<select name="paper_type">'+option('quiz','日常小练')+option('exam','常规试卷')+'</select>')+
        field('作答留白（厘米）','<input name="solution_space" type="number" min="0" max="30" step="0.1" required>')+
        field('主标题',input('title'),'rl-all')+field('科目行',input('subject_text'))+field('副标题',input('subtitle'))+
        '<div class="rl-checks rl-all">'+check('include_explanations','答案附解析')+check('include_key','题序与答案表')+check('show_paper_code','显示个人卷号')+'</div>'+
        '<div class="rl-checks rl-all">'+check('show_secret','卷首标记')+check('show_notice','答题说明')+check('title_bold','标题加粗')+'</div>'+
        field('标记文字',input('secret_text'),'rl-all rl-secret')+
        '<div class="rl-row rl-all"><label for="rlSummary">考试信息</label>'+token('pages','页数')+token('count','题数')+token('score','总分')+'</div>'+
        '<textarea id="rlSummary" class="rl-all" name="summary_text" maxlength="1000" rows="2"></textarea>'+
        '<div class="rl-row rl-all rl-notice"><label for="rlNotice">说明文字</label>'+token('rule','作答规则')+'</div>'+
        '<textarea id="rlNotice" class="rl-all rl-notice" name="notice_text" maxlength="4000" rows="2"></textarea>'+
        font('title_font','中文标题')+font('body_font','中文正文')+font('latin_font','英文与数字')+font('math_font','数学公式')+
        '</div></div><section class="rl-preview"><div class="rl-sample"><select name="sample" aria-label="预览学生">'+
        selected.map(p=>option(p.studentId,p.exportName||p.name)).join('')+'</select>'+
        '<select name="edition" aria-label="预览内容">'+option('student','试题')+option('answers','答案')+'</select>'+
        '<button type="button" data-refresh>预览</button></div><div class="rl-pages" tabindex="0" aria-label="打印预览"></div>'+
        '<div role="status"></div></section></div>'+
        '<footer><button type="button" data-copy>套用组卷设置</button><button type="button" data-reset>恢复默认</button>'+
        '<button type="button" data-close>取消</button><button type="submit" data-review-confirm>导出 '+buttonLabel+'</button></footer></form>';
    document.body.append(dialog);
    const $=selector=>dialog.querySelector(selector);
    const form=$('form'), fields=form.elements, pages=$('.rl-pages'), status=$('[role=status]');
    fields.title.required=true;
    const layoutFields=Object.keys(source.layout);
    function inputs(){
        const layout=Object.fromEntries(layoutFields.map(k=>[k,k==='title_bold'?fields[k].checked:fields[k].value]));
        return {title:fields.title.value.trim(),subtitle:fields.subtitle.value.trim(),layout,
                paper_type:fields.paper_type.value,show_secret:fields.show_secret.checked,show_notice:fields.show_notice.checked,
                solution_space:Number(fields.solution_space.value),include_key:fields.include_key.checked,
                show_paper_code:fields.show_paper_code.checked,include_explanations:fields.include_explanations.checked};
    }
    function toggles(){
        $('.rl-secret').hidden=!fields.show_secret.checked;
        dialog.querySelectorAll('.rl-notice').forEach(n=>n.hidden=!fields.show_notice.checked);
        const showCode=fields.show_paper_code.checked;
        if(fields.sample.dataset.codes!==String(showCode)){
            selected.forEach((p,i)=>{
                fields.sample.options[i].textContent=(p.exportName||p.name)+(showCode?' · '+p.paperCode:'');
            });
            fields.sample.dataset.codes=String(showCode);
        }
        fields.title.setCustomValidity(fields.title.value.trim()?'':'请填写主标题');
    }
    function fill(meta){
        const values={...meta,...meta.layout,title:meta.title||title};
        for(const k of ['paper_type','title','subtitle','solution_space','show_secret','show_notice','include_key','include_explanations','show_paper_code',...layoutFields]){
            if(fields[k].type==='checkbox')fields[k].checked=values[k]===true;
            else fields[k].value=values[k]??'';
        }
        toggles();
    }
    let version=0,timer,rendering=false,queued=false;
    async function preview(){
        if(rendering){queued=true;return;}
        if(!dialog.open || !form.checkValidity())return;
        const revision=version, student=fields.sample.value, answers=fields.edition.value==='answers';
        rendering=true;queued=false;
        status.textContent='正在排版…';
        try{
            const proof=await Campus.api('/reviews/'+encodeURIComponent(batch.id)+'/print-preview',
                {...inputs(),studentId:student,preview_answers:answers});
            if(!dialog.open||revision!==version)return;
            pages.replaceChildren();
            proof.pages.forEach(([width,height],index)=>{
                const image=document.createElement('img');
                image.className='rl-page';image.alt='第 '+(index+1)+' 页';
                image.style.aspectRatio=width+'/'+height;
                image.loading=index?'lazy':'eager';
                image.src='/api/paper/preview/'+encodeURIComponent(proof.id)+'/'+(index+1)+'.png';
                image.onerror=()=>{if(image.isConnected)status.textContent='请重新预览';};
                pages.append(image);
            });
            pages.scrollTop=0;
            pages.dataset.sha256=proof.sha256;
            pages.dataset.edition=answers?'answers':'student';
            pages.dataset.student=student;
            status.textContent=(answers?(fields.include_explanations.checked?'答案与解析':'答案'):'试题')+' · '+proof.page_count+' 页';
        }catch(err){if(revision===version)status.textContent=err.message;}
        finally{
            rendering=false;
            if(queued && dialog.open){queued=false;preview();}
        }
    }
    function refresh(delay=550){
        version++;clearTimeout(timer);
        pages.replaceChildren();delete pages.dataset.sha256;
        status.textContent=form.checkValidity()?'正在排版…':'请核对卷面设置';
        timer=setTimeout(preview,delay);
    }
    fill(source);
    let paperType=fields.paper_type.value;
    form.oninput=ev=>{
        if(ev.target===fields.paper_type){
            const current=preset(paperType).layout;
            paperType=fields.paper_type.value;
            const next=preset(paperType).layout;
            for(const k of ['summary_text','secret_text','notice_text']){
                if(fields[k].value===current[k])fields[k].value=next[k];
            }
        }
        toggles();
        if(ev.target!==fields.include_key)refresh(ev.target.tagName==='SELECT'?100:550);
    };
    $('[data-copy]').onclick=()=>{
        const m=PaperStore.meta;
        paperType=m.paper_type==='quiz'?'quiz':'exam';
        fill({...inputs(),layout:PaperLayoutDefaults.read(m),paper_type:paperType,
              subtitle:m.subtitle,show_notice:m.show_notice!==false,show_secret:!!m.show_secret,
              include_explanations:m.include_explanations!==false,
              solution_space:m.solution_space_default||0});
        refresh(0);
    };
    $('[data-reset]').onclick=()=>{fill(preset());paperType='quiz';refresh(0);};
    $('[data-refresh]').onclick=()=>{if(form.reportValidity())refresh(0);};
    const pane=$('.rl-content'),jump=$('[data-preview]'),panel=$('.rl-preview');
    const atPreview=()=>panel.getBoundingClientRect().top<pane.getBoundingClientRect().top+pane.clientHeight*.5;
    pane.onscroll=()=>{jump.textContent=atPreview()?'排版':'预览';};
    jump.onclick=()=>{
        const edit=atPreview();
        pane.scrollTop=edit?0:pane.scrollTop+panel.getBoundingClientRect().top-pane.getBoundingClientRect().top;
        (edit?fields.paper_type:fields.sample).focus({preventScroll:true});
    };
    for(const button of dialog.querySelectorAll('[data-place]')){
        button.onclick=()=>{
            const name=button.dataset.place;
            const field=name==='rule'?fields.notice_text:fields.summary_text;
            field.setRangeText('{'+name+'}',field.selectionStart,field.selectionEnd,'end');
            field.focus();refresh();
        };
    }
    return new Promise(resolve=>{
        let result=null;
        dialog.querySelectorAll('[data-close]').forEach(button=>button.onclick=()=>dialog.close());
        dialog.onclose=()=>{clearTimeout(timer);version++;dialog.remove();resolve(result);};
        form.onsubmit=event=>{
            event.preventDefault();
            if(!form.reportValidity())return;
            result=inputs();
            window.BioPreferences?.setItem(key,JSON.stringify({...result,show_paper_code:false,batch:batch.id}));
            dialog.close();
        };
        dialog.showModal();
        refresh(120);
    });
}
window.ReviewLayout={open};
})();
