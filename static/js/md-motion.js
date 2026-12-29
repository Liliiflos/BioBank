/* Feedback is independent of navigation, data requests and the print layout. */
(() => {
    'use strict';
    const el = id => document.getElementById(id);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const running = new Map();
    const standard = 'cubic-bezier(.2,0,0,1)';
    const decelerate = 'cubic-bezier(.05,.7,.1,1)';

    // Replace the previous motion on the same surface when the user changes
    // direction quickly. No timeouts or animation callbacks gate a command.
    function play(node, frames, duration, easing = standard) {
        if (!node?.animate || reduced.matches || document.hidden) return;
        running.get(node)?.cancel();
        const animation = node.animate(frames, {duration, easing});
        running.set(node, animation);
        animation.onfinish = animation.oncancel = () => {
            if (running.get(node) === animation) running.delete(node);
        };
    }
    const cancel = () => {
        for (const animation of running.values()) animation.cancel();
        running.clear();
    };
    reduced.addEventListener('change', cancel);
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });

    const header = document.querySelector('#appContentShell > header');
    const bar = document.createElement('div');
    bar.id = 'mdLoadProgress';
    bar.setAttribute('aria-hidden','true');
    bar.hidden = true;
    header?.append(bar);
    let timer, page, pending = false;
    const questions = el('questionsList');
    function progress() {
        const busy = pending || (page === 'bank' && questions?.getAttribute('aria-busy') === 'true');
        if (!busy) {
            clearTimeout(timer);
            timer = null;
            bar.hidden = true;
        } else if (!timer) {
            // Short local reads finish before the indicator would be visible.
            timer = setTimeout(() => { bar.hidden = false; }, 180);
        }
    }
    if (questions) new MutationObserver(progress).observe(questions, {
        attributes:true, attributeFilter:['aria-busy']
    });
    let visit = 0;
    function navigate(id, task) {
        const token = ++visit;
        if (id !== page) {
            // Only animate opacity on the scrolling root. A transformed root
            // would change the reference box of fixed filters and dialogs.
            play(el(id+'WorkspaceSection'), [{opacity:.38},{opacity:1}], 220, decelerate);
            play(el('studioPageTitle'), [{opacity:.3,translate:'0 4px'},{opacity:1,translate:'0 0'}], 210);
            glide(document.querySelector('#appNavigation [aria-current="page"]'));
            play(document.querySelector('#appNavigation [aria-current="page"] > i'),
                [{scale:'.86'},{scale:'1.1',offset:.55},{scale:'1'}], 280);
        }
        page = id;
        pending = true;
        progress();
        const end = () => {
            if (token === visit) { pending = false; progress(); }
        };
        Promise.resolve(task).then(end,end);
    }

    // A small spring on the actual basket count also covers bulk adds and undo.
    const badge = document.querySelector('#appNavPaper .paper-cart-badge');
    if (badge) {
        let previous = badge.textContent;
        new MutationObserver(() => {
            const value = badge.textContent;
            if (value === previous) return;
            previous = value;
            play(badge,[{scale:'.78'},{scale:'1.17',offset:.52},{scale:'1'}],300);
        }).observe(badge,{childList:true});
    }
    const toastIcon = el('toastIconContainer');
    if (toastIcon) new MutationObserver(() => {
        play(toastIcon,[{scale:'.65',opacity:0},{scale:'1.1',opacity:1,offset:.6},{scale:'1'}],260);
    }).observe(toastIcon,{childList:true});

    // Use a bounded state layer on the activated control. Avoid synthetic
    // clicks, geometry reads and per-row listeners on long question lists.
    const targets = 'button:is(.studio-button,.paper-cart-action,.md-outline,.md-btn,.md-tonal,.md-text,.glass-btn,.glass-btn-primary,.app-nav-item,.paper-figure-trigger),'+
        ':is(.md-segments,.md-options,.an-tabs,#phScope,.paper-pane-layout,.print-switch,.rp-views,.rp-switch,.iv-chips,.gb-tabs,.ot-options,.mb-transfer-view-tabs,#gbMode,.record-view,.bank-sidebar-tabs .glass-tab,#figureAlignPopoverMenu,.md-editor-actions,#themeDropdownMenu,#settingsThemes,.collection-actions,.ret-card-filters,.paper-remove-actions,.storage-actions,.ph-actions,.an-actions,.paper-export-list) button';
    function pulse(event) {
        if (reduced.matches || (event.type === 'pointerdown' && event.button !== 0)) return;
        const button = event.target.closest?.(targets);
        if (!button || button.disabled || button.hasAttribute('data-md-ink')) return;
        let origin='center';
        if(event.type==='pointerdown'){
            const rect=button.getBoundingClientRect();
            origin=(event.clientX-rect.left)+'px '+(event.clientY-rect.top)+'px';
        }
        button.style.setProperty('--md-origin',origin);
        button.setAttribute('data-md-ink','');
        // A hidden or removed button need not fire animationend.
        setTimeout(() => {
            button.removeAttribute('data-md-ink');
            button.style.removeProperty('--md-origin');
        },380);
    }
    document.addEventListener('pointerdown',pulse,{passive:true,capture:true});
    document.addEventListener('keydown',e=>{
        if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) pulse(e);
    },true);
    // Use the actual distance between navigation destinations. Moving the
    // surface alone keeps the label, focus ring and pointer target in place.
    let activeNav = document.querySelector('#appNavigation [aria-current="page"]');
    function glide(next) {
        if (!next || next === activeNav) return;
        const from = activeNav;
        activeNav = next;
        if (!from?.isConnected || reduced.matches || document.hidden) return;
        const a = from.getBoundingClientRect(), b = next.getBoundingClientRect();
        if (!a.width || !b.width || Math.abs(a.y-b.y) > 260 || a.x !== b.x) return;
        play(next,[{translate:'0 '+(Math.sign(a.y-b.y)*5)+'px'},{translate:'0 0'}],240,decelerate);
    }
    // Follow the direction of a tab change. Some panels replace the entire
    // tab row on selection, so resolve the destination after the click.
    const axes = [
        ['#anGraphTabs','#anFocusGraph'], ['#anDimensions','#anTable'],
        ['#anModes','#anStatistics,#anQuestionPanel'], ['#retRecordTabs','#savedPapersListContainer,#retRecords'],
        ['.iv-tabs .iv-chips','.iv-content'], ['.gb-tabs','#gbBody'],
        ['.rp-heading>.rp-switch','.rp-contents']
    ];
    const tabButtons = axes.map(([row])=>row+' > button').join(',');
    document.addEventListener('click',event=>{
        if(reduced.matches || document.hidden)return;
        const button=event.target.closest?.(tabButtons);
        if(!button || button.disabled)return;
        const row=button.parentElement;
        const options=[...row.children];
        const active=options.findIndex(el=>el.matches('[aria-pressed=true],[aria-selected=true],.chosen,.active,.is-picked'));
        const index=options.indexOf(button);
        if(active<0 || index===active)return;
        const [selector,panels]=axes.find(([key])=>row.matches(key));
        const direction=Math.sign(index-active);
        requestAnimationFrame(()=>{
            const next=document.querySelector(selector)?.children[index];
            if(!next?.matches('[aria-pressed=true],[aria-selected=true],.chosen,.active,.is-picked'))return;
            for(const panel of document.querySelectorAll(panels)){
                if(!panel.getClientRects().length)continue;
                // Clipping the inner contents leaves scroll ranges and sticky
                // headings intact, including at the narrowest window width.
                const clip=direction>0?'inset(0 7% 0 0)':'inset(0 0 0 7%)';
                play(panel,[{opacity:.34,clipPath:clip},{opacity:1,clipPath:'inset(0)'}],250,decelerate);
            }
        });
    },true);
    window.BioMotion={navigate};
})();
