/* Native dialogs can stack above both the editor and the original-paper reader. */
(() => {
    'use strict';
    const dialog = document.getElementById('imageLightbox');
    const image = dialog.querySelector('img');
    const stage = dialog.querySelector('.iv-stage');
    const message = dialog.querySelector('.iv-message');
    const original = dialog.querySelector('a');
    const fit = dialog.querySelector('[data-zoom=fit]');
    const smaller = dialog.querySelector('[data-zoom=out]');
    const larger = dialog.querySelector('[data-zoom=in]');
    const maxZoom = 6;
    let factor = 1;
    let drag;
    let moved = false;
    let opener;

    function resize(zoom = factor, pointer) {
        if (image.hidden || !dialog.open || !image.naturalWidth) return;
        const before = image.getBoundingClientRect();
        const box = stage.getBoundingClientRect();
        const x = pointer ? pointer.clientX - box.left : stage.clientWidth / 2;
        const y = pointer ? pointer.clientY - box.top : stage.clientHeight / 2;
        const u = (x + box.left - before.left) / before.width;
        const v = (y + box.top - before.top) / before.height;
        factor = Math.min(maxZoom, Math.max(1, zoom));
        const base = Math.min(stage.clientWidth / image.naturalWidth, stage.clientHeight / image.naturalHeight);
        image.style.width = Math.floor(base * factor * image.naturalWidth) + 'px';
        image.classList.toggle('iv-enlarged', factor > 1);
        fit.textContent = factor === 1 ? '适应' : Math.round(factor * 100) + '%';
        smaller.disabled = factor === 1;
        larger.disabled = factor === maxZoom;
        stage.scrollLeft = factor === 1 ? 0 : u * image.offsetWidth - x;
        stage.scrollTop = factor === 1 ? 0 : v * image.offsetHeight - y;
    }

    function open(source) {
        const path = window.MathBankSafe.safeImageUrl(source.getAttribute('src'));
        if (!path || dialog.open) return;
        opener = source.closest('button') || source;
        moved = false;
        factor = 1;
        image.hidden = true;
        image.alt = source.alt || '试题插图';
        image.title = '右键在新标签页打开原图';
        message.textContent = '正在加载图片…';
        smaller.disabled = fit.disabled = larger.disabled = true;
        fit.textContent = '适应';
        original.setAttribute('href', path);
        dialog.showModal();
        image.src = path;
    }

    function close() {
        if (!dialog.open) return;
        dialog.close();
        image.hidden = true;
        image.removeAttribute('src');
        original.removeAttribute('href');
        if (opener?.isConnected) opener.focus({preventScroll:true});
        opener = drag = null;
    }

    image.onload = () => {
        if (!dialog.open) return;
        message.textContent = '';
        image.hidden = fit.disabled = false;
        resize(1);
    };
    image.onerror = () => {
        if (dialog.open) message.textContent = '图片加载失败，请检查题库配图。';
    };
    image.oncontextmenu = event => {
        if (event.shiftKey) return; // Preserve the browser's copy/save commands.
        const path = window.MathBankSafe.safeImageUrl(image.getAttribute('src'));
        if (!path) return;
        event.preventDefault();
        window.open(path, '_blank', 'noopener,noreferrer');
    };
    smaller.onclick = () => resize(factor / 1.5);
    fit.onclick = () => resize(1);
    larger.onclick = () => resize(factor * 1.5);
    dialog.querySelector('[data-close]').onclick = close;
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    dialog.addEventListener('click', event => {
        event.stopPropagation();
        if (event.target === image) {
            if (!moved) resize(factor === 1 ? 2 : 1, event);
        } else if (!event.target.closest('a,button')) close();
    });
    image.addEventListener('pointerdown', event => {
        moved = false;
        if (event.button || factor === 1 || event.pointerType === 'touch') return;
        drag = {id:event.pointerId, x:event.clientX, y:event.clientY, left:stage.scrollLeft, top:stage.scrollTop};
        image.setPointerCapture(event.pointerId);
    });
    image.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        stage.scrollLeft = drag.left - dx;
        stage.scrollTop = drag.top - dy;
    });
    image.addEventListener('lostpointercapture', () => { drag = null; });
    new ResizeObserver(() => resize()).observe(stage);

    // Capture before the question card's own click handler. The two layout
    // editors retain their main action and expose a separate preview command.
    function preview(event) {
        const source = event.target;
        if (!(source instanceof HTMLImageElement) || dialog.open ||
            !source.matches('img[data-safe-image-open], img.paper-adjustable-image')) return;
        if (!event.ctrlKey && !event.metaKey &&
            source.matches('[data-editor-figure-layout], .paper-adjustable-image, [data-figure-align-qid]')) return;
        if (!window.MathBankSafe.safeImageUrl(source.getAttribute('src'))) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        open(source);
    }
    document.addEventListener('click', preview, true);
    window.addEventListener('keydown', event => {
        if (!dialog.open) {
            if (event.key === 'Enter' || event.key === ' ') preview(event);
            return;
        }
        // Keep Escape and Tab local to this native dialog even when another
        // modal layer has its own document-level focus trap.
        event.stopImmediatePropagation();
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        switch (event.key) {
            case 'Escape': case 'Esc': event.preventDefault(); close(); break;
            case '+': case '=': resize(factor * 1.5); break;
            case '-': resize(factor / 1.5); break;
            case '0': resize(1); break;
        }
    }, true);
    window.QuestionImageViewer = Object.freeze({open, close});
})();
