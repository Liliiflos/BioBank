/* Live preview is scoped to this tab. Only Apply writes to the library. */
(() => {
    'use strict';
    const dialog=document.createElement('dialog');
    dialog.id='bioPalette';
    dialog.setAttribute('aria-labelledby','paletteTitle');
    dialog.innerHTML=`
        <form>
            <header>
                <h2 id="paletteTitle">自定义配色</h2>
                <button type="button" id="paletteClose" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
            </header>
            <div class="palette-picker">
                <div class="palette-plane" aria-hidden="true"><span></span></div>
                <input type="range" id="paletteHue" min="0" max="360" aria-label="色相">
            </div>
            <div class="palette-fields">
                <label class="palette-chip" title="系统取色器"><input aria-label="系统取色器" type="color" id="paletteNative"></label>
                <label>HEX<input id="paletteHex" spellcheck="false" autocomplete="off" maxlength="7" aria-describedby="paletteError"></label>
                <label>饱和度 %<input type="number" min="0" max="100" id="paletteSat"></label>
                <label>明度 %<input type="number" min="0" max="100" id="paletteVal"></label>
            </div>
            <div role="status" id="paletteError"></div>
            <div class="palette-looks">
                <div id="paletteLight"><span>日间</span><i></i><b>选中</b></div>
                <div id="paletteDark"><span>夜间</span><i></i><b>选中</b></div>
            </div>
            <footer>
                <button class="md-text" type="button" id="paletteUndo">还原</button>
                <button class="md-text" type="button" id="paletteCancel">取消</button>
                <button class="md-btn" id="paletteApply">应用配色</button>
            </footer>
        </form>`;
    document.body.append(dialog);
    const get=s=>dialog.querySelector(s);
    const plane=get('.palette-plane'), pointer=plane.firstChild;
    const native=get('#paletteNative'), hex=get('#paletteHex'), hue=get('#paletteHue');
    const sat=get('#paletteSat'), val=get('#paletteVal'), apply=get('#paletteApply');
    let h=0, s=0, v=0, seed, frame, original, initial;
    const clamp=x=>Math.min(1,Math.max(0,x));
    function setSeed(color) {
        const rgb=color.slice(1).match(/../g).map(c=>parseInt(c,16)/255);
        const [r,g,b]=rgb;
        v=Math.max(...rgb);
        const d=v-Math.min(...rgb);
        if(d)h=(360+60*(v===r?(g-b)/d:v===g?2+(b-r)/d:4+(r-g)/d))%360;
        s=v ? d/v : 0;
        render(color);
    }
    function update() {
        const color=[5,3,1].map(n=>{
            const k=(n+h/60)%6;
            const c=v-v*s*Math.max(0,Math.min(k,4-k,1));
            return Math.round(c*255).toString(16).padStart(2,'0');
        });
        render('#'+color.join(''));
    }
    function validate(invalid) {
        apply.disabled=!!invalid;
        get('#paletteError').textContent=invalid===hex?'请输入六位色值，如 #176B54':invalid?'请输入 0 到 100 之间的整数':'';
        for(const field of [hex,sat,val])field.setAttribute('aria-invalid',String(invalid===field));
    }
    function render(color) {
        validate(null);
        seed=color.toLowerCase();
        hue.value=Math.round(h);
        sat.value=Math.round(s*100);
        val.value=Math.round(v*100);
        native.value=seed;
        if(document.activeElement!==hex || hex.value.replace(/^#/,'').toLowerCase()!==seed.slice(1))hex.value=seed.toUpperCase();
        dialog.style.setProperty('--picked',seed);
        dialog.style.setProperty('--hue',h);
        pointer.style.left=s*100+'%';
        pointer.style.top=(1-v)*100+'%';
        if(!frame)frame=requestAnimationFrame(preview);
    }
    function preview() {
        frame=0;
        if(!dialog.open)return;
        window.changeTheme(seed,false);
        for(const mode of ['Light','Dark']){
            const style=get('#palette'+mode).style;
            const colors=BioColor.scheme[mode.toLowerCase()];
            for(const role of ['on-surface','surface-container','primary','on-primary','primary-container'])
                style.setProperty('--preview-'+role,colors[role]);
        }
    }
    function select(e) {
        const rect=plane.getBoundingClientRect();
        s=clamp((e.clientX-rect.left)/rect.width);
        v=1-clamp((e.clientY-rect.top)/rect.height);
        update();
    }
    plane.onpointerdown=e=>{
        if(e.button!==0||!e.isPrimary)return;
        plane.setPointerCapture(e.pointerId);
        select(e);
    };
    plane.onpointermove=e=>{if(plane.hasPointerCapture(e.pointerId))select(e);};
    hue.oninput=()=>{h=Number(hue.value);update();};
    native.oninput=()=>setSeed(native.value);
    sat.oninput=val.oninput=e=>{
        if(!e.target.validity.valid||!e.target.value){validate(e.target);return;}
        if(e.target===sat)s=sat.valueAsNumber/100;
        else v=val.valueAsNumber/100;
        update();
    };
    hex.oninput=()=>{
        const code='#'+hex.value.trim().replace(/^#/,'');
        if(BioColor.isSeed(code))setSeed(code);
        else validate(hex);
    };
    function finish(save) {
        cancelAnimationFrame(frame);
        frame=0;
        dialog.close();
        window.changeTheme(save?seed:original,save);
    }
    dialog.oncancel=e=>{e.preventDefault();finish(false);};
    dialog.onclick=e=>{if(e.target===dialog)finish(false);};
    get('#paletteClose').onclick=get('#paletteCancel').onclick=()=>finish(false);
    get('#paletteUndo').onclick=()=>setSeed(initial);
    get('form').onsubmit=e=>{e.preventDefault();if(!apply.disabled)finish(true);};
    window.addEventListener('biobank-preference',e=>{
        if(dialog.open && e.detail==='theme-color'){original=BioColor.current;preview();}
    });
    window.BioPalette={
        open(){
            if(dialog.open)return;
            original=BioColor.current;
            initial=BioColor.isSeed(original)?original:getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary').trim();
            setSeed(initial);
            dialog.showModal();
            cancelAnimationFrame(frame);
            preview();
            hue.focus({preventScroll:true});
        }
    };
})();
