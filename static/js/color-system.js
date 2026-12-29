/* Derive both modes before first paint. Material HCT stays local to the app.
   The chosen hue and chroma drive separate tones for text, fills and surfaces. */
(() => {
    'use strict';
    const {Hct,hexFromArgb,argbFromHex} = MaterialHCT;
    const presets = ['obsidian','violet','emerald','ocean','amber','crimson'];
    const classes = [...presets,'custom'].map(k=>'theme-'+k);
    const root = document.documentElement;
    const style = document.createElement('style');
    style.id = 'customThemeColors';
    document.head.append(style);
    const isSeed = s => typeof s==='string' && /^#[a-f0-9]{6}$/i.test(s);
    const rgb = hex => hex.slice(1).match(/../g).map(x=>parseInt(x,16));
    let current, scheme;
    function generate(seed) {
        const source = Hct.fromInt(argbFromHex(seed));
        const channels = rgb(seed);
        const neutral = Math.max(...channels)-Math.min(...channels) < 4;
        const hue = neutral ? 215 : source.hue;
        const chroma = neutral ? 0 : Math.min(66,Math.max(8,source.chroma));
        const colors = new Map();
        function tone(c,t,offset=0) {
            const key = [c,t,offset].join('/');
            if (!colors.has(key)) colors.set(key,hexFromArgb(Hct.from((hue+offset)%360,c,t).toInt()));
            return colors.get(key);
        }
        function mode(dark) {
            const roles = {};
            function accent(role,c,offset) {
                roles[role] = tone(c,dark?80:39,offset);
                roles['on-'+role] = tone(c,dark?20:100,offset);
                roles[role+'-container'] = tone(c,dark?30:90,offset);
                roles['on-'+role+'-container'] = tone(c,dark?90:30,offset);
            }
            accent('primary',chroma,0);
            accent('secondary',Math.min(chroma*.55,16),0);
            accent('tertiary',Math.min(chroma*.8,24),60);
            const n = Math.min(6,chroma*.22);
            for (const [role,light,night] of [
                ['surface',98,6],['surface-dim',87,6],['surface-bright',98,24],
                ['surface-container-lowest',100,4],['surface-container-low',96,10],
                ['surface-container',94,12],['surface-container-high',92,17],['surface-container-highest',90,22],
                ['on-surface',10,90],['inverse-surface',20,90],['inverse-on-surface',95,20]
            ]) roles[role]=tone(n,dark?night:light);
            roles['on-surface-variant']=tone(n*1.35,dark?80:30);
            roles.outline=tone(n*1.35,dark?60:50);
            roles['outline-variant']=tone(n*1.35,dark?30:80);
            roles['inverse-primary']=tone(chroma,dark?40:80);
            const lines=Object.entries(roles).map(([name,value])=>'--md-sys-color-'+name+':'+value);
            const levels = dark ? [14,23,82,77,39,33,20] : [96,90,80,49,39,32,22];
            [50,100,200,500,600,700,900].forEach((key,i) =>
                lines.push('--brand-'+key+'-rgb:'+rgb(tone(chroma,levels[i])).join(',')));
            lines.push('--brand-rgb:'+rgb(roles.primary).join(','));
            return {roles,css:':root.theme-custom'+(dark?'.dark':'')+'{'+lines.join(';')+'}'};
        }
        const light=mode(false), dark=mode(true);
        const low = [tone(50,41,165),tone(50,78,165)].map(hex=>hex.slice(1));
        const hsl = rgb(seed).map(v=>v/255);
        const [r,g,b]=hsl, max=Math.max(...hsl), range=max-Math.min(...hsl);
        const angle = neutral?212:60*(max===r ? (g-b)/range : max===g ? 2+(b-r)/range : 4+(r-g)/range);
        return {seed,light:light.roles,dark:dark.roles,css:light.css+dark.css,
            tones:[...low,...[87,264,45,213,123,312,25,190].map(d=>Math.round(angle+d+360)%360)]};
    }
    function apply(choice) {
        const custom = isSeed(choice);
        const key = custom ? choice.toLowerCase() : presets.includes(choice) ? choice : 'emerald';
        if (key===current) return key;
        if (custom && scheme?.seed!==key) {
            scheme=generate(key);
            style.textContent=scheme.css;
        }
        current=key;
        const name='theme-'+(custom?'custom':key);
        if (!root.classList.contains(name)) {
            root.classList.remove(...classes);
            root.classList.add(name);
        }
        if(custom)root.dataset.seed=key;
        else delete root.dataset.seed;
        return current;
    }
    window.BioColor = {apply,isSeed,presets,get current(){return current;},
        get scheme(){return current===scheme?.seed?scheme:null;}};
})();
