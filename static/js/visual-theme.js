/* Screen and export charts share a diverging scale, typography and point labels. */
(() => {
'use strict';
const root=document.documentElement;
const primary={
    emerald:[6,95,79],ocean:[3,105,161],violet:[109,40,217],
    obsidian:[32,32,32],amber:[157,75,10],crimson:[190,18,60]
};
// Contrasting endpoints and categorical hues are paired with each primary.
const tones={
    emerald:['b24e20','ffa979',222,322,192,260,107,347,44,240],
    ocean:['a54a15','ffad78',162,337,250,41,104,183,14,285],
    violet:['077568','53d1b5',21,333,205,83,307,141,48,234],
    amber:['145ca5','7cbaff',164,317,193,353,83,234,110,274],
    crimson:['087173','6fd2dc',222,33,261,148,88,298,202,14],
    obsidian:['ac491f','ffac84',183,251,336,210,86,145,34,282]
};
const mix=(a,b,f)=>a.map((v,i)=>Math.round(v+(b[i]-v)*f));
const rgb=v=>'rgb('+v.join(', ')+')';
const fromHex=hex=>hex.match(/../g).map(a=>parseInt(a,16));
function luminance(c){
    const [r,g,b]=c.map(x=>x/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return .2126*r+.7152*g+.0722*b;
}
function fg(color){
    const l=luminance(color);
    return l < .179 ? '#fff' : (l < .24 ? '#000' : '#121212');
}
const style=document.createElement('style');
style.id='chartPalette';
document.head.append(style);
let currentTheme,day,active;
const brandPath=document.getElementById('brandLeaf')?.getAttribute('d');
const logo=brandPath&&new Path2D(brandPath);
const swatches=document.getElementById('settingsThemes');
for(const [id,base] of Object.entries(primary)){
    const label=document.getElementById('check-'+id)?.closest('button')?.textContent.trim();
    if(!label||!swatches)continue;
    const dot=document.getElementById('check-'+id).closest('button').querySelector('span');
    if(dot)dot.style.backgroundColor=rgb(base);
    const control=document.createElement('button');
    control.type='button';
    control.textContent=label;
    control.style.setProperty('--swatch',rgb(base));
    control.dataset.theme=id;
    control.onclick=()=>window.changeTheme(id);
    swatches.append(control);
}
function paintIcon(){
    if(!logo)return;
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=180;
    const ctx=canvas.getContext('2d');
    ctx.scale(canvas.width/64,canvas.height/64);
    ctx.fillStyle=active.accent;
    ctx.beginPath();
    ctx.roundRect(0,0,64,64,22);
    ctx.fill();
    ctx.fillStyle=getComputedStyle(root).getPropertyValue('--md-sys-color-on-primary').trim()||'#fff';
    ctx.fill(logo,'evenodd');
    const url=canvas.toDataURL();
    document.querySelectorAll('link[rel=icon],link[rel=apple-touch-icon]').forEach(link=>{
        link.type='image/png';
        link.href=url;
    });
}
function refresh(){
    const dark=root.classList.contains('dark');
    const theme=Object.keys(primary).find(k=>root.classList.contains('theme-'+k))||'emerald';
    const custom=window.BioColor?.scheme;
    const selected=(custom?.seed||theme)+'-'+dark;
    if(currentTheme===selected)return;
    // Apply brand and chart colors together. Restore hover transitions after this paint.
    if(currentTheme){
        root.setAttribute('data-palette-change','');
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
            if(currentTheme===selected)root.removeAttribute('data-palette-change');
        }));
    }
    currentTheme=selected;
    for(const b of swatches?.children||[])b.setAttribute('aria-pressed',String(!custom && b.dataset.theme===theme));
    document.getElementById('settingsNightMode')?.setAttribute('aria-pressed',String(dark));
    const customButton=document.getElementById('settingsCustom');
    if(customButton) {
        customButton.setAttribute('aria-pressed',String(!!custom));
        document.getElementById('settingsSeed').textContent=custom?custom.seed.toUpperCase():'';
        root.style.setProperty('--bb-seed',custom?.seed||'var(--study-accent)');
    }
    const read=getComputedStyle(root);
    const tone = (key,alt) => {
        const hex = read.getPropertyValue('--md-sys-color-'+key).trim();
        return /^#[a-f0-9]{6}$/i.test(hex) ? fromHex(hex.slice(1)) : alt;
    };
    const accent=tone('primary',primary[theme]);
    const mark=accent;
    const high=accent;
    const chartTones=custom?.tones||tones[theme];
    const low=fromHex(chartTones[dark?1:0]);
    const panel=tone(dark?'surface-container':'surface-container-lowest',dark?[27,33,43]:[255,255,255]);
    // Keep the middle of the scale legible and subtly tinted, even for an all-50 T-score table.
    const center=mix(panel,high,dark?.12:.065);
    const base={surface:rgb([255,255,255]),ink:rgb([27,38,55]),muted:rgb([92,105,124]),
        line:rgb([222,229,236]),canvas:rgb([244,246,249])};
    const light=custom?fromHex(custom.light.primary.slice(1)):primary[theme];
    day={...base,accent:rgb(light),soft:rgb(mix([255,255,255],light,.09)),mark:rgb(light)};
    active={...base,accent:rgb(accent),mark:rgb(mark),soft:rgb(mix(panel,mark,dark?.14:.09)),surface:rgb(panel)};
    if(dark)Object.assign(active,{ink:rgb([236,240,247]),muted:rgb([170,182,198]),line:rgb([48,57,69]),canvas:rgb([17,21,27])});
    for(const [role,key] of Object.entries({ink:'on-surface',muted:'on-surface-variant',line:'outline-variant',canvas:dark?'surface':'surface-container-low'})){
        active[role]=rgb(tone(key,accent));
    }
    const tokens=['--viz-accent:'+active.accent,'--viz-0:'+rgb(mix(high,mark,.34)),'--viz-1:'+rgb(low)];
    chartTones.slice(2).forEach((h,i)=>{
        const tone=dark?(i%2?74:67):(i%2?45:39);
        tokens.push('--viz-'+(i+2)+':hsl('+h+' 57% '+tone+'%)');
    });
    // Each step carries its own accessible foreground, including in exported bitmaps.
    for(let i=0;i<=40;i++){
        const value=mix(center,i<20?low:high,Math.abs(i-20)/20);
        tokens.push('--heat-'+i+':'+rgb(value),'--heat-ink-'+i+':'+fg(value));
    }
    style.textContent=':root{'+tokens.join(';')+'}';
    paintIcon();
}
function heatStyle(ratio){
    if(!Number.isFinite(ratio))return '';
    const i=Math.min(40,Math.max(0,Math.round(40*ratio)));
    return 'background:var(--heat-'+i+');color:var(--heat-ink-'+i+')';
}
window.VisualTheme={heatStyle,palette:mode=>mode===false?day:active,refresh};
refresh();
new MutationObserver(refresh).observe(root,{attributes:true,attributeFilter:['class','data-seed']});

// A single tooltip handles SVG marks, individual heatmap cells and HTML charts.
let target,timer,tip,frame,anchor,previousDescription;
function hide(){
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    frame=0;
    if(tip)tip.hidden=true;
    if(target&&tip&&target.getAttribute('aria-describedby')===tip.id){
        if(previousDescription)target.setAttribute('aria-describedby',previousDescription);
        else target.removeAttribute('aria-describedby');
    }
    target=null;
    anchor=null;
}
function align(){
    frame=0;
    if(!target?.isConnected||!target.getClientRects().length)return hide();
    const [name,note,value]=tip.children;
    const {viz,stat}=target.dataset;
    if(name.textContent!==viz)name.textContent=viz;
    const context=target.dataset.note;
    const subtitle=context&&context!==viz?context:'';
    if(note.textContent!==subtitle)note.textContent=subtitle;
    if(value.textContent!==(stat||''))value.textContent=stat||'';
    window.StudentCharts?.decorateTip?.(tip,target);
    const r=target.getBoundingClientRect(),w=tip.offsetWidth,h=tip.offsetHeight;
    const x=anchor?anchor.x:(Math.max(0,r.left)+Math.min(r.right,innerWidth))/2;
    const above=anchor?anchor.y-16:r.top-10;
    const below=anchor?anchor.y+20:r.bottom+10;
    tip.style.left=Math.round(Math.max(8,Math.min(x-w/2,innerWidth-w-8)))+'px';
    tip.style.top=Math.round(Math.max(8,Math.min(above-h>=8?above-h:below,innerHeight-h-8)))+'px';
}
function show(el,keyboard,event){
    if(target===el)return;
    hide();
    target=el;
    previousDescription=el.getAttribute('aria-describedby');
    const r=el.getBoundingClientRect();
    if(!keyboard&&(r.width>180||r.height>115))anchor={x:event.clientX,y:event.clientY};
    timer=setTimeout(()=>{
        if(!el.isConnected||el!==target)return hide();
        if(!tip){
            tip=document.createElement('div');
            tip.id='chartDetail';
            tip.setAttribute('role','tooltip');
            tip.append(document.createElement('strong'),document.createElement('span'),document.createElement('b'));
        }
        (el.closest('dialog[open]')||document.body).append(tip);
        el.setAttribute('aria-describedby',tip.id);
        tip.hidden=false;
        align();
    },keyboard?0:100);
}
document.addEventListener('pointerover',e=>{
    if(e.pointerType==='touch'||e.buttons)return;
    const el=e.target.closest?.('[data-viz]');
    if(el)show(el,false,e);
},true);
document.addEventListener('pointermove',e=>{
    if(!target?.contains(e.target))return;
    if(anchor){anchor.x=e.clientX;anchor.y=e.clientY;}
    if((anchor||target.classList.contains('an-ring'))&&tip&&!tip.hidden&&!frame)frame=requestAnimationFrame(align);
});
document.addEventListener('focusin',e=>{
    const el=e.target.closest?.('[data-viz]');
    if(el?.matches(':focus-visible'))show(el,true,e);
},true);
for(const type of ['pointerout','focusout']){
    document.addEventListener(type,e=>{
        if(target?.contains(e.target)&&(!(e.relatedTarget instanceof Node)||!target.contains(e.relatedTarget)))hide();
    },true);
}
for(const type of ['blur','pointerdown','wheel','scroll','resize']){
    window.addEventListener(type,hide,{capture:true,passive:true});
}
document.addEventListener('keydown',e=>{if(e.key==='Escape')hide();});
})();
