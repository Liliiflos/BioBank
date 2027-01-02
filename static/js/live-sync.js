(() => {
    const el=id=>document.getElementById(id);
    let last, busy=false, signal='', manual='', asked=false;
    const pill=el('liveIndicator');
    if(!pill)return;
    const paint = data => {
        const status=data.error || (data.count ? data.count+' 项冲突' : data.pending ? '等待 '+data.pending+' 个变更' :
            data.last ? '最近检查 '+new Date(data.last*1000).toLocaleTimeString('zh-CN',{hour12:false}) : '正在连接');
        el('liveLabel').textContent=data.enabled ? status : '';
        el('liveLabel').classList.toggle('live-warning',Boolean(data.error || data.count));
        const action=el('liveAction');
        action.textContent=data.enabled ? '立即同步' : asked ? '确认开启' : '开启实时同步';
        el('liveConfirm').hidden=!asked || data.enabled;
        const message=data.enabled ? data.error ? '同步异常' : data.count ? '核对冲突 '+data.count : manual : '';
        pill.hidden=!message;
        pill.textContent=message;
        const key=JSON.stringify(data.conflicts);
        if(key===signal)return;
        signal=key;
        const list=el('liveIssues');
        list.replaceChildren();
        for(const item of data.conflicts){
            const line=document.createElement('article');
            const title=document.createElement('strong');
            title.textContent=[item.label,item.key,item.fields].filter(Boolean).join(' · ');
            line.append(title);
            for(const [choice,name] of [['local','保留本机'],['remote','采用对方']]){
                const value=document.createElement('span');
                value.textContent=item[choice];
                const btn=document.createElement('button');
                btn.type='button';btn.textContent=name;
                btn.onclick=()=>request('resolve',{id:item.id,choice});
                line.append(value,btn);
            }
            list.append(line);
        }
    };
    async function refresh(){
        const response=await fetch('/api/storage/live/preferences',{cache:'no-store'});
        if(!response.ok) throw Error('正在读取同步设置');
        await window.refreshPaperGroups?.();
        window.BioPreferences?.receive(await response.json());
        manual=await window.Campus.refreshSynced() ? '' : '有更新 · 刷新';
    }
    pill.onclick=async()=>{
        if(last?.count || last?.error){
            window.selectWorkspace('settings','系统设置');
            el('liveIssues').scrollIntoView({block:'center'});
        }else if(last){
            if(await window.Campus.refreshSynced(true)) manual='';
            paint(last);
        }
    };
    async function request(action='',args={}){
        if(busy || (!action && last && !last.enabled && !el('liveAction').offsetWidth))return;
        busy=true;
        const btn=el('liveAction');
        if(action){
            btn.disabled=true;
            btn.textContent=action==='enable'?'正在开启…':'同步中…';
        }
        try{
            const response=await fetch('/api/storage/live'+(action?'/'+action:''),action?{
                method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':window.__localToken},
                body:JSON.stringify({...args,instance:last?.instance})}:{cache:'no-store'});
            const data=await response.json();
            if(!response.ok)throw Error(data.detail || '请重试同步');
            if(last && data.enabled && data.revision!==last.revision)await refresh();
            if(data.enabled)asked=false;
            paint(data);
            last=data;
        }catch(err){
            if(action || last?.enabled){
                el('liveLabel').textContent=err.message;
                if(last?.enabled){pill.hidden=false;pill.textContent='同步重试中';}
                btn.textContent=last?.enabled?'重试同步':'重试开启';
            }
        }finally{busy=false;btn.disabled=false;}
    }
    el('liveAction').onclick=()=>{
        if(last?.enabled)return request('sync');
        if(!last)return request();
        if(asked)return request('enable');
        asked=true;paint(last);
    };
    el('liveCancel').onclick=()=>{asked=false;paint(last);};
    window.addEventListener('DOMContentLoaded',()=>{
        request();
        const timer=setInterval(()=>request(),1600);
        window.addEventListener('biobank-session-ended',()=>clearInterval(timer),{once:true});
    });
})();
