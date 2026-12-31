/* Native customizable pickers emit keydown on the focused option. Keep
   navigation and dismissal inside the picker, ahead of dialog shortcuts.
   The browser still owns default actions, focus, input and change events. */
(() => {
    if (!CSS.supports('selector(select:open)') || !CSS.supports('appearance:base-select')) return;
    const pickerKeys = new Set(['Escape','Esc','Enter',' ','Home','End','PageUp','PageDown',
        'ArrowUp','ArrowDown','ArrowLeft','ArrowRight']);
    window.addEventListener('keydown', event => {
        if (pickerKeys.has(event.key) && event.target instanceof Element &&
            event.target.closest('select:open')) event.stopPropagation();
    }, true);
})();
