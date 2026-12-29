(function () {
    'use strict';

    // Both navigation layouts share labels, order and entry actions.
    const links = new Map(Array.from(document.querySelectorAll('#appNavigation [data-app-nav-target]'),
        button => [button.dataset.appNavTarget, button]));
    const workspaceIds = Array.from(links.keys());
    const dropdown = document.getElementById('workspaceDropdownMenu');
    for (const [id, link] of links) {
        const item = document.createElement('button');
        item.id = 'ws-btn-' + id;
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.className = 'glass-dropdown-item w-full px-3.5 py-2.5 text-xs text-left flex items-center justify-between rounded-xl';
        const check = document.createElement('i');
        check.className = 'fa-solid fa-check hidden';
        check.id = 'ws-check-' + id;
        check.setAttribute('aria-hidden', 'true');
        item.append(link.querySelector('span').cloneNode(true), check);
        item.onclick = () => { closeWorkspaceDropdown(); link.click(); };
        dropdown.append(item);
    }

    function closeWorkspaceDropdown() {
        const menu = document.getElementById('workspaceDropdownMenu');
        if (!menu) return;
        const trigger = document.getElementById('workspaceDropdownBtn');
        if (menu.contains(document.activeElement)) trigger?.focus({preventScroll: true});
        menu.inert = true;
        menu.classList.add('scale-90', 'opacity-0', 'pointer-events-none');
        menu.classList.remove('scale-100', 'opacity-100');
        trigger?.setAttribute('aria-expanded', 'false');
        document.getElementById('workspaceDropdownArrow')?.classList.remove('rotate-180');
        document.removeEventListener('click', closeWorkspaceDropdown);
    }

    window.toggleWorkspaceDropdown = function (event) {
        event.stopPropagation();
        const menu = document.getElementById('workspaceDropdownMenu');
        if (!menu) return;
        if (!menu.classList.contains('pointer-events-none')) {
            closeWorkspaceDropdown();
            return;
        }
        closeThemeDropdown();
        menu.inert = false;
        menu.classList.remove('scale-90', 'opacity-0', 'pointer-events-none');
        menu.classList.add('scale-100', 'opacity-100');
        document.getElementById('workspaceDropdownBtn')?.setAttribute('aria-expanded', 'true');
        document.getElementById('workspaceDropdownArrow')?.classList.add('rotate-180');
        document.addEventListener('click', closeWorkspaceDropdown);
    };

    document.getElementById('workspaceDropdownContainer')?.addEventListener('keydown', event => {
        if (dropdown.inert) return;
        const buttons = Array.from(dropdown.children);
        const pos = buttons.indexOf(document.activeElement);
        const keys = {ArrowDown: (pos + 1) % buttons.length, ArrowUp: pos <= 0 ? buttons.length - 1 : pos - 1, Home: 0, End: buttons.length - 1};
        if (event.key === 'Escape') {
            event.preventDefault();
            closeWorkspaceDropdown();
        } else if (Object.hasOwn(keys, event.key)) {
            event.preventDefault();
            buttons[keys[event.key]].focus();
        }
    });

    function updateNavigation(workspaceId, workspaceName) {
        document.querySelectorAll('[data-app-nav-target]').forEach(button => {
            if (button.dataset.appNavTarget === workspaceId) {
                button.setAttribute('aria-current', 'page');
            } else {
                button.removeAttribute('aria-current');
            }
        });
        const title = document.getElementById('currentWorkspaceName');
        if (title) title.textContent = links.get(workspaceId).querySelector('span').textContent;
        const label = document.querySelector('#appNavigation [aria-current="page"] > span');
        document.getElementById('studioPageTitle').textContent = label?.textContent || workspaceName;

        for (const id of workspaceIds) {
            document.getElementById(`ws-check-${id}`)?.classList.toggle('hidden', id !== workspaceId);
            const option = document.getElementById('ws-btn-' + id);
            option.classList.toggle('font-medium', id === workspaceId);
            if (id === workspaceId) option.setAttribute('aria-current', 'page');
            else option.removeAttribute('aria-current');
        }
        closeWorkspaceDropdown();
    }

    window.selectWorkspace = function (workspaceId, workspaceName) {

        if (!links.has(workspaceId)) workspaceId = 'bank';
        document.documentElement.classList.remove('init-ws-dashboard', 'init-ws-paper');
        const previousWorkspace = document.body.dataset.workspace || 'dashboard';
        if (workspaceId !== previousWorkspace) {
            if (previousWorkspace === 'bank') window.closeBankFilterPopover?.(false);
            if (previousWorkspace === 'paper') window.closePaperFilterPopover?.(false);
            if (workspaceId === 'import') {
                const section = document.getElementById('importWorkspaceSection');
                if (section) section.dataset.returnNavTarget = previousWorkspace;
            }
        }

        window.Campus.enter(workspaceId);
        updateNavigation(workspaceId, workspaceName);
        document.body.dataset.workspace = workspaceId;
        const target = workspaceId;
        if (target === 'bank') {
            window.closeBankDetail?.();
            window.ensureQuestionList?.();
            window.loadKnowledgePointCatalog?.().catch(()=>{});
        }
        for (const id of workspaceIds) {
            document.getElementById(`${id}WorkspaceSection`)?.classList.toggle('hidden', id !== target);
        }
        const ready = window.Campus.show(target);
        window.BioMotion?.navigate(target, ready);
        return ready;
    };

    const mainWorkspaceContainer = document.querySelector('#appContentShell > main');
    const paperWorkspace = document.getElementById('paperWorkspaceSection');
    for (const id of ['importWorkspaceSection', 'originalsWorkspaceSection']) {
        const page = document.getElementById(id);
        if (mainWorkspaceContainer && paperWorkspace && page) mainWorkspaceContainer.insertBefore(page, paperWorkspace);
    }

    // These paginated lists are small enough to load their local illustrations
    // before the user reaches the last rows. Keep whole-paper browsing bounded.
    window.prepareQuestionPageImages = function (container) {
        const sources = new Set();
        for (const image of container.querySelectorAll('img[loading="lazy"]')) {
            const src = image.getAttribute('src');
            if (!src?.startsWith('/static/uploads/')) continue;
            if (!sources.has(src) && sources.size >= 20) continue;
            sources.add(src);
            image.loading = 'eager';
        }
    };

    // Native scrolling handles ordinary wheel/touch events. When a single wheel
    // step crosses a nested list's edge, transfer its unused distance immediately.
    const nestedLists = [
        '#anSelected', '#anAvailable', '#anRanking', '.an-table-scroll', '.an-legend',
        '#campHeat', '.iv-scroll', '.gb-grid', '.gb-heat', '.rp-table', '.rp-density',
        '.rp-award-list', '.rp-exams', '#bioImportRows', '#libraryImportBatchList',
        '#bioPapersList', '#bioPaperDetail', '.ot-snaps', '.ot-audit details > div'
    ].join(',');
    mainWorkspaceContainer?.addEventListener('wheel', event => {
        if (!event.cancelable || event.defaultPrevented || event.ctrlKey || event.shiftKey ||
            !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
        const list = event.target.closest(nestedLists);
        if (!list || list.closest('dialog,[role=dialog]') ||
            event.target.closest('input,textarea,select,[contenteditable=true]')) return;
        const page = list.closest('.bio-workspace');
        if (!page || page.scrollHeight <= page.clientHeight || list.scrollHeight <= list.clientHeight) return;
        const down = event.deltaY > 0;
        // scrollTop can be fractional at high display scaling, while layout
        // heights are integers. The reported edge may differ by one pixel.
        const remaining = el => {
            const amount = down ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
            return amount > 1 ? amount : 0;
        };
        const delta = event.deltaY * (event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? list.clientHeight : 1);
        const available = remaining(list);
        const distance = Math.abs(delta);
        if (available >= distance) return;
        const outer = remaining(page);
        if (!outer) return;
        event.preventDefault();
        if (available) list.scrollTop = down ? list.scrollHeight : 0;
        page.scrollTop += Math.sign(delta) * Math.min(outer, distance - available);
    }, {passive: false});

    document.addEventListener('DOMContentLoaded', () => {
        // Reloading returns home. The feature scripts restore their own data.
        window.selectWorkspace('dashboard', '工作台');
    }, { once: true });
})();
