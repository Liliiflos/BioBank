        // Request waits only: animation, debounce and polling cadence stay separate.
        const MathBankTimeouts = Object.freeze({
            LOCAL_PROBE_MS: 30000,
            QUERY_MS: 60000,
            UPLOAD_MS: 600000,
            PANDOC_INSTALL_MS: 30 * 60 * 1000
        });
        window.MathBankTimeouts = MathBankTimeouts;

        const MathBankLimits = Object.freeze(Object.fromEntries(Object.entries({
            image_upload_bytes: 128 * 1024 * 1024, text_source_bytes: 5 * 1024 * 1024,
            bio_package_bytes: 512 * 1024 * 1024, library_archive_bytes: 2 * 1024 ** 3,
            document_upload_bytes: 30 * 1024 * 1024, pdf_pages: 80
        }).map(([key, fallback]) => {
            const value = window.__processingLimits?.[key];
            return [key, Number.isSafeInteger(value) && value > 0 ? value : fallback];
        })));
        window.MathBankLimits = MathBankLimits;
        document.addEventListener('DOMContentLoaded', () => {
            const label = document.getElementById('answerTikzReferenceLimit');
            if (label) label.textContent = `可选 · 最大 ${MathBankLimits.image_upload_bytes / (1024 * 1024)}MB`;
        });

        // Shared frontend trust boundary. All later cascade modules must use this
        // helper before inserting database, OCR, import or AI output into HTML.
        const MathBankSafe = (() => {
            const RICH_HTML_CONFIG = Object.freeze({
                ALLOWED_TAGS: [
                    'div', 'span', 'p', 'br', 'strong', 'b', 'em', 'i',
                    'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot',
                    'tr', 'th', 'td', 'img', 'sub', 'sup', 'code', 'pre', 'hr'
                ],
                ALLOWED_ATTR: [
                    'class', 'src', 'alt', 'title', 'colspan', 'rowspan',
                    'role', 'aria-label', 'aria-hidden',
                    'data-preferred-columns', 'data-choice-columns',
                    'data-safe-image-open', 'data-figure-align-qid', 'data-width-cm'
                ],
                ALLOW_DATA_ATTR: false,
                ALLOW_ARIA_ATTR: true,
                KEEP_CONTENT: true,
                RETURN_TRUSTED_TYPE: false
            });
            function asString(value) {
                return value == null ? '' : String(value);
            }

            function escapeHtmlRaw(value) {
                return asString(value)
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;')
                    .replace(/"/g, '&quot;')
                    .replace(/'/g, '&#039;');
            }

            function purify(value, config) {
                if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
                    return String(window.DOMPurify.sanitize(asString(value), config));
                }
                // DOMPurify is bundled locally. If it ever fails to load, render
                // inert text instead of falling back to unsafe HTML.
                return escapeHtmlRaw(value);
            }

            function sanitizePlainText(value) {
                // Plain-text sinks (.value, .textContent, title) do not parse
                // HTML and therefore need no HTML sanitizer. Returning the exact
                // string also preserves mathematical comparison signs.
                return asString(value);
            }

            function escapeText(value) {
                // This helper is used while constructing HTML. Encode the raw
                // characters directly: parsing "plain text" as HTML first would
                // treat expressions such as x<y>z as tags and silently drop them.
                return escapeHtmlRaw(value);
            }

            function escapeAttribute(value) {
                return escapeText(value).replace(/\r?\n/g, ' ');
            }

            function safeClassList(value, fallback = '') {
                const tokens = sanitizePlainText(value).split(/\s+/).filter(Boolean);
                const safeTokens = tokens.filter((token) => /^[A-Za-z0-9_:\[\]()./%#-]+$/.test(token));
                return safeTokens.length > 0 ? safeTokens.join(' ') : fallback;
            }

            function safeImageUrl(value) {
                const raw = asString(value).trim();
                if (!raw || /[\u0000-\u001F\u007F\\]/.test(raw)) return '';

                try {
                    const url = new URL(raw, window.location.href);
                    if (url.origin !== window.location.origin) return '';
                    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';

                    const decodedPath = decodeURIComponent(url.pathname);
                    const allowedPrefix = decodedPath.startsWith('/static/uploads/')
                        || decodedPath.startsWith('/static/test_uploads/')
                        || /^\/api\/bio\/papers\/[a-z0-9_-]{1,96}\/intro\/[a-z0-9_-]{1,96}\.png$/.test(decodedPath);
                    if (!allowedPrefix || decodedPath.split('/').includes('..')) return '';

                    // Only passive raster assets may be opened under the app's
                    // origin. In particular, never turn a legacy uploaded
                    // HTML/SVG file into a same-origin window via the preview
                    // click handler.
                    if (!/\.(?:png|jpe?g|gif|webp)$/i.test(decodedPath)) return '';

                    return url.pathname;
                } catch (error) {
                    return '';
                }
            }

            function sanitizeRichHtml(value) {
                const purified = purify(value, RICH_HTML_CONFIG);
                if (typeof document === 'undefined' || !document.createElement) {
                    return purified;
                }

                const template = document.createElement('template');
                template.innerHTML = purified;
                template.content.querySelectorAll('img').forEach((img) => {
                    const safeUrl = safeImageUrl(img.getAttribute('src'));
                    if (!safeUrl) {
                        img.remove();
                        return;
                    }
                    img.setAttribute('src', safeUrl);
                    img.setAttribute('data-safe-image-open', 'true');
                    img.setAttribute('role', 'button');
                    img.setAttribute('tabindex', '0');
                    img.setAttribute('aria-haspopup', 'dialog');
                    img.setAttribute('aria-label', '放大查看' + (img.alt || '试题插图'));
                    img.title = '点击放大查看';
                    const width = Number(img.dataset.widthCm);
                    if (width >= 0.5 && width <= 17) {
                        img.setAttribute('width', Math.round(width * 96 / 2.54));
                        img.classList.add('mb-physical-width');
                    }
                    img.setAttribute('loading', 'lazy');
                    img.setAttribute('decoding', 'async');
                });
                return template.innerHTML;
            }

            return Object.freeze({
                escapeText,
                escapeAttribute,
                sanitizePlainText,
                sanitizeRichHtml,
                safeImageUrl,
                safeClassList
            });
        })();
        window.MathBankSafe = MathBankSafe;

        // Shared, build-free dialog accessibility manager. Feature modules keep
        // their visual transitions while this layer owns focus trapping, Escape
        // handling, background isolation and focus restoration.
        const MathBankModal = (() => {
            const dialogStack = [];
            const focusableSelector = [
                'a[href]:not([tabindex="-1"])',
                'button:not([disabled]):not([tabindex="-1"])',
                'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
                'select:not([disabled]):not([tabindex="-1"])',
                'textarea:not([disabled]):not([tabindex="-1"])',
                '[tabindex]:not([tabindex="-1"])',
                '[contenteditable="true"]'
            ].join(',');

            function getFocusable(dialog) {
                return Array.from(dialog.querySelectorAll(focusableSelector)).filter((element) => {
                    return !element.hidden && element.getAttribute('aria-hidden') !== 'true'
                        && element.getClientRects().length > 0;
                });
            }

            function isolateBackground(isIsolated) {
                ['header', 'main'].forEach((selector) => {
                    const element = document.querySelector(selector);
                    if (!element) return;
                    element.inert = isIsolated;
                    if (isIsolated) {
                        element.setAttribute('aria-hidden', 'true');
                    } else {
                        element.removeAttribute('aria-hidden');
                    }
                });
            }

            function resolveInitialFocusTarget(dialog, options = {}) {
                const requested = options.initialFocus;
                if (requested instanceof Element && dialog.contains(requested)) {
                    return requested;
                }
                if (typeof requested === 'string') {
                    const matched = dialog.querySelector(requested);
                    if (matched) return matched;
                }

                const explicitAutofocus = dialog.querySelector('[autofocus]');
                if (explicitAutofocus) return explicitAutofocus;

                const labelledBy = dialog.getAttribute('aria-labelledby');
                if (labelledBy) {
                    const title = document.getElementById(labelledBy);
                    if (title && dialog.contains(title)) return title;
                }

                return dialog.querySelector('[data-modal-surface], .glass-modal') || dialog;
            }

            function focusDialogContext(dialog, options = {}) {
                dialog.querySelectorAll('[data-modal-initial-focus="true"]').forEach((element) => {
                    element.removeAttribute('data-modal-initial-focus');
                });
                const target = resolveInitialFocusTarget(dialog, options);
                const isInteractiveTarget = target.matches(focusableSelector);
                if (!target.hasAttribute('tabindex') && !isInteractiveTarget) {
                    target.setAttribute('tabindex', '-1');
                }
                if (!isInteractiveTarget) {
                    target.setAttribute('data-modal-initial-focus', 'true');
                }
                target.focus({ preventScroll: true });
            }

            function open(dialog, options = {}) {
                if (!dialog) return;
                const existingIndex = dialogStack.findIndex((entry) => entry.dialog === dialog);
                if (existingIndex !== -1) dialogStack.splice(existingIndex, 1);

                const previousDialog = dialogStack.length > 0 ? dialogStack[dialogStack.length - 1].dialog : null;
                if (previousDialog) previousDialog.setAttribute('aria-hidden', 'true');

                dialog.setAttribute('role', dialog.getAttribute('role') || 'dialog');
                dialog.setAttribute('aria-modal', 'true');
                dialog.setAttribute('aria-hidden', 'false');
                dialogStack.push({
                    dialog,
                    previousFocus: document.activeElement,
                    returnFocus: options.returnFocus,
                    onEscape: typeof options.onEscape === 'function' ? options.onEscape : null
                });
                isolateBackground(true);

                requestAnimationFrame(() => {
                    focusDialogContext(dialog, options);
                });
            }

            function close(dialog) {
                if (!dialog) return;
                const index = dialogStack.findIndex((entry) => entry.dialog === dialog);
                if (index === -1) {
                    dialog.setAttribute('aria-hidden', 'true');
                    return;
                }

                const [entry] = dialogStack.splice(index, 1);
                dialog.setAttribute('aria-hidden', 'true');
                const currentEntry = dialogStack.length > 0 ? dialogStack[dialogStack.length - 1] : null;
                if (currentEntry) {
                    currentEntry.dialog.setAttribute('aria-hidden', 'false');
                } else {
                    isolateBackground(false);
                }

                requestAnimationFrame(() => {
                    const restoreTarget = entry.returnFocus?.() || entry.previousFocus;
                    if (restoreTarget && restoreTarget.isConnected && typeof restoreTarget.focus === 'function') {
                        restoreTarget.focus({ preventScroll: true });
                    } else if (currentEntry) {
                        focusDialogContext(currentEntry.dialog);
                    }
                });
            }

            document.addEventListener('keydown', (event) => {
                const entry = dialogStack.length > 0 ? dialogStack[dialogStack.length - 1] : null;
                if (!entry) return;

                if (event.key === 'Escape' || event.key === 'Esc') {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    if (entry.onEscape) {
                        entry.onEscape();
                    } else {
                        const closeButton = entry.dialog.querySelector('[data-modal-close]');
                        if (closeButton) closeButton.click();
                    }
                    return;
                }

                if (event.key !== 'Tab') return;
                const focusable = getFocusable(entry.dialog);
                if (focusable.length === 0) {
                    event.preventDefault();
                    entry.dialog.focus({ preventScroll: true });
                    return;
                }
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (!entry.dialog.contains(document.activeElement)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                } else if (!focusable.includes(document.activeElement)) {
                    event.preventDefault();
                    (event.shiftKey ? last : first).focus();
                } else if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }, true);

            return Object.freeze({ open, close });
        })();
        window.MathBankModal = MathBankModal;

        // Mirror native disabled/loading state to assistive technology. This also
        // covers dynamically rendered import and paper buttons without requiring
        // each feature module to duplicate ARIA bookkeeping.
        function syncButtonAccessibility(button) {
            if (!(button instanceof HTMLButtonElement)) return;
            if (button.disabled) {
                button.setAttribute('aria-disabled', 'true');
            } else {
                button.removeAttribute('aria-disabled');
            }
            const hasSpinner = Boolean(button.querySelector('.animate-spin, .fa-spin, .apple-spinner'));
            if (button.disabled && hasSpinner) {
                button.setAttribute('aria-busy', 'true');
            } else if (button.id !== 'saveQuestionBtn') {
                button.removeAttribute('aria-busy');
            }
        }

        const buttonStateObserver = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                const target = mutation.target instanceof HTMLButtonElement
                    ? mutation.target
                    : mutation.target.closest && mutation.target.closest('button');
                if (target) syncButtonAccessibility(target);
                mutation.addedNodes.forEach((node) => {
                    if (!(node instanceof Element)) return;
                    if (node.matches('button')) syncButtonAccessibility(node);
                    node.querySelectorAll('button').forEach(syncButtonAccessibility);
                });
            });
        });
        buttonStateObserver.observe(document.documentElement, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['disabled']
        });
        document.querySelectorAll('button').forEach(syncButtonAccessibility);

        // CSRF Token protection & window.fetch Monkey Patch
        (() => {
            const originalFetch = window.fetch;
            window.fetch = async function (input, init) {
                const requestInit = init || {};
                const isRequest = typeof Request !== 'undefined' && input instanceof Request;
                const requestMethod = String(requestInit.method || (isRequest ? input.method : 'GET')).toUpperCase();
                const requestUrlValue = isRequest ? input.url : input;
                let requestUrl = null;
                try {
                    requestUrl = new URL(String(requestUrlValue), window.location.href);
                } catch (error) {
                    // Preserve native fetch error behaviour for malformed inputs.
                }
                
                // 1. Try to read local token from window global variable (injected directly into HTML)
                let localToken = window.__localToken || '';
                
                // 2. Try to read local_token from cookie as fallback
                if (!localToken) {
                    const cookies = document.cookie.split(';');
                    for (let cookie of cookies) {
                        const trimmed = cookie.trim();
                        if (!trimmed) continue;
                        const eqIndex = trimmed.indexOf('=');
                        if (eqIndex === -1) continue;
                        const name = trimmed.substring(0, eqIndex);
                        const value = trimmed.substring(eqIndex + 1);
                        if (name === 'local_token') {
                            localToken = value;
                            break;
                        }
                    }
                }
                
                // 3. Fallback to/from localStorage to prevent losing token on cookie clearing/block
                if (!localToken) {
                    try {
                        localToken = localStorage.getItem('local_token') || '';
                    } catch (e) {
                        console.error('Failed to read localToken from localStorage:', e);
                    }
                } else {
                    try {
                        localStorage.setItem('local_token', localToken);
                    } catch (e) {
                        console.error('Failed to save localToken to localStorage:', e);
                    }
                }
                
                const isSameOriginApi = requestUrl
                    && requestUrl.origin === window.location.origin
                    && requestUrl.pathname.startsWith('/api/');
                const isWriteRequest = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(requestMethod);
                const notifyQuestionMutation = async pending => {
                    const response = await pending;
                    if (response.ok && isSameOriginApi && isWriteRequest
                            && /^\/api\/questions(?:\/[1-9]\d*)?$/.test(requestUrl.pathname)) {
                        window.dispatchEvent(new Event('mathbank-question-mutated'));
                    }
                    return response;
                };

                if (localToken && isSameOriginApi && isWriteRequest) {
                    const headers = new Headers(isRequest ? input.headers : undefined);
                    new Headers(requestInit.headers || undefined).forEach((value, name) => {
                        headers.set(name, value);
                    });
                    if (!headers.has('X-Local-Token')) {
                        headers.set('X-Local-Token', localToken);
                    }
                    return notifyQuestionMutation(originalFetch.call(this, input, { ...requestInit, headers }));
                }
                
                return notifyQuestionMutation(originalFetch.call(this, input, init));
            };
        })();

        // Single source of truth for the current editor session identity.
        // Editable form values continue to live in the DOM during this low-risk phase.
        const EditorState = (() => {
            const state = {
                questionId: null,
                seqNum: null,
                createdAt: null,
                draftId: null,
                mode: 'new',
                generation: 0
            };

            const invalidateAsyncWork = () => {
                state.generation += 1;
                if (window.QuestionReferenceState) window.QuestionReferenceState.reset();
                if (typeof window.invalidateEditorSessionAsyncWork === 'function') {
                    window.invalidateEditorSessionAsyncWork();
                }
            };

            const reset = () => {
                invalidateAsyncWork();
                state.questionId = null;
                state.seqNum = null;
                state.createdAt = null;
                state.draftId = null;
                state.mode = 'new';
                if (window.KnowledgePointState) window.KnowledgePointState.reset();
            };

            const useQuestion = (question) => {
                invalidateAsyncWork();
                state.questionId = question && question.id != null ? question.id : null;
                state.seqNum = question && question.seq_num != null ? question.seq_num : null;
                state.createdAt = question && question.created_at ? question.created_at : null;
                state.draftId = null;
                state.mode = state.questionId == null ? 'new' : 'question';
                if (window.QuestionReferenceState) window.QuestionReferenceState.hydrate(question);
            };

            const useDraft = (draft) => {
                invalidateAsyncWork();
                state.questionId = null;
                state.seqNum = null;
                state.createdAt = null;
                state.draftId = draft && draft.id != null ? draft.id : null;
                state.mode = state.draftId == null ? 'new' : 'draft';
            };

            const beginTransition = () => {
                invalidateAsyncWork();
            };

            const setDraftId = (draftId) => {
                state.draftId = draftId == null ? null : draftId;
                if (state.questionId == null) {
                    state.mode = state.draftId == null ? 'new' : 'draft';
                }
            };

            const clearDraft = () => {
                state.draftId = null;
                state.mode = state.questionId == null ? 'new' : 'question';
            };

            const snapshot = () => ({ ...state });
            const isCurrent = (candidate) => Boolean(candidate) &&
                state.generation === candidate.generation &&
                state.questionId === candidate.questionId &&
                state.draftId === candidate.draftId &&
                state.mode === candidate.mode;

            return Object.freeze({
                get questionId() { return state.questionId; },
                get seqNum() { return state.seqNum; },
                get createdAt() { return state.createdAt; },
                get draftId() { return state.draftId; },
                get mode() { return state.mode; },
                get generation() { return state.generation; },
                reset,
                useQuestion,
                useDraft,
                beginTransition,
                setDraftId,
                clearDraft,
                snapshot,
                isCurrent
            });
        })();
        window.EditorState = EditorState;

        // References bind to the saved whole field, rather than a matching phrase
        // in a newly edited field. Their targets are stable IDs; seq_num is only
        // a fresh display value from the detail API.
        const QuestionReferenceState = (() => {
            const fields = ['content', 'answer_markdown', 'review'];
            let questionId = null, revision = 0, source = {}, references = [];
            function reset() {
                questionId = null; source = {}; references = []; revision += 1;
            }
            function invalidate() { references = []; revision += 1; }
            function hydrate(question) {
                reset();
                const id = Number(question && question.id);
                if (!Number.isSafeInteger(id) || id <= 0) return;
                questionId = id;
                fields.forEach(field => { source[field] = String(question[field] || ''); });
                references = Array.isArray(question.question_references)
                    ? question.question_references.map(item => ({...item})) : [];
            }
            function context(field, text) {
                const original = source[field];
                // Textarea.value normalizes CRLF/CR to LF. Multipart form text
                // may still contain CRLF in SQLite; translate offsets only for
                // this browser normalization, keeping the stored source exact.
                const normalizeLines = value => String(value || '').replace(/\r\n?/g, '\n');
                const baseline = typeof original === 'string' ? normalizeLines(original) : null;
                if (!fields.includes(field) || questionId !== EditorState.questionId
                        || typeof baseline !== 'string' || String(text || '') !== baseline) return null;
                const expectedId = questionId, expectedRevision = revision;
                const inputId = {content: 'editContent', answer_markdown: 'editAnswerMarkdown', review: 'editReview'}[field];
                const originalChars = Array.from(original);
                const fieldReferences = references.filter(item => item.field === field).map(item => {
                    if (original === baseline) return {...item};
                    if (!Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end)
                            || item.start < 0 || item.end <= item.start || item.end > originalChars.length
                            || originalChars.slice(item.start, item.end).join('') !== item.text) return {...item, status: 'stale'};
                    return {
                        ...item,
                        original_start: item.start, original_end: item.end,
                        start: Array.from(normalizeLines(originalChars.slice(0, item.start).join(''))).length,
                        end: Array.from(normalizeLines(originalChars.slice(0, item.end).join(''))).length,
                        text: normalizeLines(item.text), prefix: normalizeLines(item.prefix), suffix: normalizeLines(item.suffix)
                    };
                });
                return {
                    field, source: baseline, originalSource: original, sourceQuestionId: questionId, references: fieldReferences,
                    isCurrent() {
                        const input = document.getElementById(inputId);
                        return expectedId === EditorState.questionId && expectedRevision === revision
                            && Boolean(input) && input.value === baseline;
                    }
                };
            }
            return Object.freeze({reset, invalidate, hydrate, context});
        })();
        window.QuestionReferenceState = QuestionReferenceState;

        // Fine-grained points are independent of the single curriculum location
        // and free-form tags. Legacy statuses remain compatible; new AI labels are usable immediately.
        const KnowledgePointState = (() => {
            let labels = [];
            let revision = 0;
            let busy = false;
            const bankFilter = {knowledge_point_codes: [], knowledge_point_mode: 'any',
                knowledge_point_role: 'main', knowledge_point_status: 'all', knowledge_point_unlabeled: false};
            const copy = value => JSON.parse(JSON.stringify(value));
            function normalize(value) {
                if (!Array.isArray(value)) return [];
                const seen = new Set();
                return value.filter(item => item && typeof item === 'object' && !Array.isArray(item))
                    .map(item => ({...copy(item), code: String(item.code || '').trim(),
                        name: String(item.name || '').trim(), role: item.role === 'auxiliary' ? 'auxiliary' : 'main',
                        status: item.status === 'confirmed' ? 'confirmed' : 'suggested'}))
                    .filter(item => item.code && !seen.has(item.code) && Boolean(seen.add(item.code)));
            }
            const signature = value => JSON.stringify(normalize(value).map(item =>
                [item.code, item.role, item.status]).sort((a, b) => a[0].localeCompare(b[0])));
            function notify() {
                if (typeof window.onEditorKnowledgePointChange === 'function') window.onEditorKnowledgePointChange();
            }
            function replace(value) { labels = normalize(value); revision += 1; notify(); }
            function filter(kind = 'bank') {
                const current = kind === 'paper' && window.PaperStore ? window.PaperStore.filters : bankFilter;
                return {knowledge_point_codes: Array.from(new Set((Array.isArray(current.knowledge_point_codes) ? current.knowledge_point_codes : []).map(String))).filter(Boolean),
                    knowledge_point_mode: current.knowledge_point_mode === 'all' ? 'all' : 'any',
                    knowledge_point_role: current.knowledge_point_role === 'all' ? 'all' : 'main',
                    knowledge_point_status: 'all',
                    knowledge_point_unlabeled: Boolean(current.knowledge_point_unlabeled)};
            }
            function setFilter(kind, patch) {
                const target = kind === 'paper' && window.PaperStore ? window.PaperStore.filters : bankFilter;
                Object.assign(target, filter(kind), patch || {});
                Object.assign(target, filter(kind));
                return filter(kind);
            }
            function matching(value, selectedFilter) {
                const f = selectedFilter || filter();
                return normalize(value).filter(item => (f.knowledge_point_status === 'all' || item.status === 'confirmed')
                    && (f.knowledge_point_role === 'all' || item.role === 'main')
                    && (!f.knowledge_point_codes.length || f.knowledge_point_codes.includes(item.code)));
            }
            function matches(value, selectedFilter) {
                const f = selectedFilter || filter();
                const eligible = normalize(value).filter(item => f.knowledge_point_status === 'all' || item.status === 'confirmed');
                if (f.knowledge_point_unlabeled) return eligible.length === 0;
                if (!f.knowledge_point_codes.length) return true;
                const codes = new Set(matching(value, f).map(item => item.code));
                return f.knowledge_point_mode === 'all' ? f.knowledge_point_codes.every(code => codes.has(code))
                    : f.knowledge_point_codes.some(code => codes.has(code));
            }
            function appendParams(params, f = filter()) {
                f.knowledge_point_codes.forEach(code => params.append('knowledge_point_codes', code));
                ['knowledge_point_mode', 'knowledge_point_role', 'knowledge_point_status'].forEach(key => params.set(key, f[key]));
                if (f.knowledge_point_unlabeled) params.set('knowledge_point_unlabeled', 'true');
                return params;
            }
            return Object.freeze({normalize, signature, filter, setFilter, matching, matches, appendParams,
                get revision() { return revision; }, snapshot() { return copy(labels); }, hydrate: replace,
                get busy() { return busy; }, setBusy(value) { if (busy !== Boolean(value)) { busy = Boolean(value); notify(); } },
                reset() { replace([]); },
                capture() { return {session: window.EditorState.snapshot(), revision, labels: copy(labels)}; },
                isCurrent(snapshot) { return Boolean(snapshot) && window.EditorState.isCurrent(snapshot.session) && revision === snapshot.revision; },
                acknowledge(snapshot, value) { if (!this.isCurrent(snapshot)) return false; replace(value); return true; },
                mergeSuggestions(snapshot, value) {
                    if (!this.isCurrent(snapshot)) return false;
                    const existing = new Set(labels.map(item => item.code));
                    const additions = normalize(value).filter(item => !existing.has(item.code)).map(item =>
                        ({...item, status: 'confirmed'}));
                    if (additions.length) replace([...labels, ...additions]);
                    return true;
                },
                add(point) { const previous = labels.find(item => item.code === point.code) || {};
                    replace([...labels.filter(item => item.code !== point.code), {...previous, ...point, role: 'main', status: 'confirmed', origin: 'manual'}]); },
                accept(code = null) { replace(labels.map(item => item.status === 'suggested' && (code === null || item.code === code)
                    ? {...item, status: 'confirmed'} : item)); },
                setRole(code, role) { replace(labels.map(item => item.code === code ? {...item, role: role === 'auxiliary' ? 'auxiliary' : 'main'} : item)); },
                remove(code) { replace(labels.filter(item => item.code !== code)); }
            });
        })();
        window.KnowledgePointState = KnowledgePointState;

        // Global variables
        let categoryTree = {};
        let systemMetadata = { question_types: [], difficulties: [], curriculum: {} };
        let uploadedImages = [];
        let uploadedAnswerImages = [];
        const TikzState = {
            contentAssets: [],
            answerAssets: [],
            reset() {
                this.contentAssets = [];
                this.answerAssets = [];
            },
            referencePaths() {
                return [
                    ...this.contentAssets.map(asset => asset && asset.reference_image_path),
                    ...this.answerAssets.map(asset => asset && asset.reference_image_path)
                ].map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean);
            }
        };
        window.TikzState = TikzState;
        // Markdown owns visible images. Asset arrays additionally own editable
        // TikZ previews and private reference images, never the reverse.
        window.MathBankImageAssets = (() => {
            const safe = value => window.MathBankSafe.safeImageUrl(value);
            const unique = paths => Array.from(new Set(paths.map(safe).filter(Boolean)));
            function escaped(value, start) {
                let cursor = start - 1;
                while (cursor >= 0 && value[cursor] === '\\') cursor -= 1;
                return (start - cursor - 1) % 2 === 1;
            }
            function braceEnd(value, start) {
                let depth = 0;
                for (let index = start; index < value.length; index += 1) {
                    if (escaped(value, index)) continue;
                    if (value[index] === '{') depth += 1;
                    else if (value[index] === '}' && --depth === 0) return index + 1;
                }
                return value.length;
            }
            function maskLiterals(value, imageMatches) {
                const chars = value.split('');
                const starts = /<!--|^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$|`+|%|\\begin\s*\{(verbatim\*?|Verbatim\*?|lstlisting|minted|tikzpicture)\}|\\(?:verb|Verb|lstinline|mintinline|detokenize|url|path)(?![A-Za-z])\*?/gm;
                let match;
                while ((match = starts.exec(value))) {
                    const token = match[0];
                    let end = starts.lastIndex;
                    if (escaped(value, match.index)) continue;
                    // A complete image is one authored structure. Percent signs
                    // and backticks inside its alt/title/URL are not TeX/code
                    // delimiters for the rest of the line.
                    if (imageMatches.some(image => !escaped(value, image.index)
                            && match.index >= image.index && match.index < image.index + image[0].length)) continue;
                    if (token === '<!--') {
                        const closing = value.indexOf('-->', end);
                        end = closing >= 0 ? closing + 3 : value.length;
                    } else if (token === '%') {
                        const closing = value.indexOf('\n', end);
                        end = closing >= 0 ? closing : value.length;
                    } else if (match[1]) {
                        const fence = match[1];
                        const closing = new RegExp('^[ \\t]{0,3}' + fence[0] + '{' + fence.length + ',}[ \\t]*$', 'm')
                            .exec(value.slice(end));
                        end = closing ? end + closing.index + closing[0].length : value.length;
                    } else if (token.startsWith('`')) {
                        const closing = [...value.slice(end).matchAll(/`+/g)].find(part => part[0].length === token.length);
                        if (!closing) continue;
                        end += closing.index + closing[0].length;
                    } else if (match[2]) {
                        const environment = match[2].replace('*', '\\*');
                        const closing = new RegExp('\\\\end\\s*\\{' + environment + '\\}').exec(value.slice(end));
                        end = closing ? end + closing.index + closing[0].length : value.length;
                    } else {
                        const command = token.replace(/^\\/, '').replace(/\*$/, '');
                        let argument = end;
                        while (/[ \t]/.test(value[argument] || '') && argument < value.length) argument += 1;
                        if (value[argument] === '[' && ['Verb', 'lstinline', 'mintinline'].includes(command)) {
                            const closing = value.indexOf(']', argument + 1);
                            argument = closing >= 0 ? closing + 1 : value.length;
                        }
                        if (command === 'mintinline' && value[argument] === '{') argument = braceEnd(value, argument);
                        while (/[ \t]/.test(value[argument] || '') && argument < value.length) argument += 1;
                        if (argument >= value.length) end = value.length;
                        else if (value[argument] === '{' && !['verb', 'Verb'].includes(command)) end = braceEnd(value, argument);
                        else if (!/[A-Za-z0-9\u4e00-\u9fff\s]/.test(value[argument])) {
                            const closing = value.indexOf(value[argument], argument + 1);
                            const newline = value.indexOf('\n', argument + 1);
                            const lineEnd = newline >= 0 ? newline : value.length;
                            end = closing >= 0 && closing < lineEnd ? closing + 1 : lineEnd;
                        } else continue;
                    }
                    for (let index = match.index; index < end; index += 1) {
                        if (chars[index] !== '\r' && chars[index] !== '\n') chars[index] = ' ';
                    }
                    starts.lastIndex = end;
                }
                return chars.join('');
            }
            function spans(text) {
                const value = String(text || '');
                const images = /(!\[(?:\\.|[^\]\\])*\]\(\s*)(?:<([^>\n]+)>|([^\s)]+))(?:[ \t]+[^)\n]*)?\s*\)|(\\includegraphics\*?\s*(?:\[[^\]]*\]\s*)?\{)([^{}]+)\}|(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
                const matches = [...value.matchAll(images)];
                const masked = maskLiterals(value, matches);
                const result = [];
                for (const match of matches) {
                    if (masked.slice(match.index, match.index + 2) !== value.slice(match.index, match.index + 2)
                            || escaped(value, match.index)) continue;
                    const raw = match[2] || match[3] || match[5] || match[7] || match[8] || match[9];
                    const path = safe(raw);
                    if (!path) continue;
                    const prefix = match[1] || match[4] || match[6];
                    const start = match.index + prefix.length + (match[2] || match[7] || match[8] ? 1 : 0);
                    result.push({ start: start + raw.length - raw.trimStart().length,
                        end: start + raw.trimEnd().length, path });
                }
                return result;
            }
            function collect(markdown) {
                return unique(spans(markdown).map(span => span.path));
            }
            function all(content, answer, ...groups) {
                const paths = [...collect(content), ...collect(answer)];
                groups.forEach(group => (Array.isArray(group) ? group : []).forEach(asset => {
                    if (asset) paths.push(asset.image_path, asset.reference_image_path);
                }));
                return unique(paths);
            }
            function withoutReviewOnly(paths, content, answer, review) {
                const ordinary = new Set([...collect(content), ...collect(answer)]);
                const reviewOnly = new Set(collect(review).filter(path => !ordinary.has(path)));
                return unique(paths).filter(path => !reviewOnly.has(path));
            }
            function normalizeMap(raw) {
                const result = Object.create(null);
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    Object.entries(raw).forEach(([before, after]) => {
                        const oldPath = safe(before);
                        const newPath = safe(after);
                        if (oldPath && newPath && oldPath !== newPath) result[oldPath] = newPath;
                    });
                }
                return result;
            }
            function mapText(text, mapping) {
                let result = String(text || '');
                spans(result).reverse().forEach(span => {
                    if (mapping[span.path]) result = result.slice(0, span.start)
                        + mapping[span.path] + result.slice(span.end);
                });
                return result;
            }
            function mapInput(input, mapping) {
                if (!input) return;
                const before = String(input.value || '');
                const after = mapText(before, mapping);
                if (before === after) return;
                const translate = position => {
                    let delta = 0;
                    for (const span of spans(before)) {
                        const target = mapping[span.path];
                        if (!target) continue;
                        const { start, end } = span;
                        if (position >= end) delta += target.length - (end - start);
                        else if (position > start) return start + delta + Math.min(position - start, target.length);
                    }
                    return position + delta;
                };
                const start = translate(input.selectionStart || 0);
                const end = translate(input.selectionEnd || 0);
                const top = input.scrollTop;
                const left = input.scrollLeft;
                input.value = after;
                if (typeof input.setSelectionRange === 'function') input.setSelectionRange(start, end);
                input.scrollTop = top;
                input.scrollLeft = left;
            }
            function mapRecord(record, mapping) {
                const mapped = { ...record };
                const path = value => mapping[safe(value)] || value;
                const mapArray = (value, transform, deduplicate = false) => {
                    const transformArray = values => {
                        const result = values.map(transform);
                        return deduplicate ? Array.from(new Set(result)) : result;
                    };
                    if (typeof value === 'string') {
                        try { return JSON.stringify(transformArray(JSON.parse(value))); }
                        catch (_) { return value; }
                    }
                    return Array.isArray(value) ? transformArray(value) : value;
                };
                ['content', 'answer_markdown', 'review'].forEach(key => {
                    if (key in mapped) mapped[key] = mapText(mapped[key], mapping);
                });
                if ('image_paths' in mapped) mapped.image_paths = mapArray(mapped.image_paths, path, true);
                // Promotion preserves crop pixels. Keep local PDF navigation
                // receipts pointing to the promoted copy, retaining source-page
                // evidence and replacement history verbatim.
                ['pdf_source_figures', 'document_import_manual_crops'].forEach(key => {
                    if (Array.isArray(mapped[key])) mapped[key] = mapped[key].map(item => item && ({
                        ...item, image_path: path(item.image_path)
                    }));
                });
                ['content_tikz_assets', 'answer_tikz_assets'].forEach(key => {
                    if (key in mapped) mapped[key] = mapArray(mapped[key], asset => asset && ({
                        ...asset, image_path: path(asset.image_path),
                        ...(asset.reference_image_path ? { reference_image_path: path(asset.reference_image_path) } : {})
                    }));
                });
                if (mapped.tikz_reference_image_path) mapped.tikz_reference_image_path = path(mapped.tikz_reference_image_path);
                if (mapped.image_layouts) {
                    const keys = Object.create(null);
                    Object.entries(mapping).forEach(([before, after]) => {
                        keys[window.ImageLayoutTools.key(before)] = window.ImageLayoutTools.key(after);
                    });
                    mapped.image_layouts = Object.fromEntries(Object.entries(mapped.image_layouts)
                        .map(([key, layout]) => [keys[key] || key, layout]));
                }
                return mapped;
            }
            return Object.freeze({ spans, collect, all, withoutReviewOnly, normalizeMap, mapText, mapInput, mapRecord });
        })();
        const MARKDOWN_OPTION_LABEL = /^[ \t]*\*\*([A-Z][.．、)）])\*\*(?=[ \t]|$)[ \t]*/gm;

        // Image references remain at their authored anchors; only the final cluster detaches.
        window.ImageLayoutTools = {
            // Physical caps for explicit choices; auto/right-side sizing stays
            // contextual. Keep these profiles aligned with image_layout.py.
            sizeProfilesCm: Object.freeze({
                body: Object.freeze({
                    small: Object.freeze([5.0, 4.2]),
                    medium: Object.freeze([8.0, 6.0]),
                    large: Object.freeze([10.5, 7.5])
                }),
                detached: Object.freeze({
                    small: Object.freeze([5.0, 4.0]),
                    medium: Object.freeze([8.0, 6.0]),
                    large: Object.freeze([11.0, 8.0])
                })
            }),
            pxPerCm: 96 / 2.54,
            limitsCm: Object.freeze({ tableMaxHeight: 4.0, compactChoice: Object.freeze([3.0, 3.0]) }),
            sizeDimensions(profile, size) {
                const sizes = Object.prototype.hasOwnProperty.call(this.sizeProfilesCm, profile) ? this.sizeProfilesCm[profile] : null;
                const bounds = sizes && Object.prototype.hasOwnProperty.call(sizes, size) ? sizes[size] : null;
                if (!bounds) return null;
                return { maxWidth: bounds[0] * this.pxPerCm, maxHeight: bounds[1] * this.pxPerCm };
            },
            key(path) { return String(path || '').trim().replace(/^\/?(?:static\/)?uploads\//, ''); },
            split(raw) {
                const source = String(raw || '');
                const matches = [...source.matchAll(/!\[.*?\]\(([^)]+)\)/g)];
                const optionStart = matches.length ? source.search(MARKDOWN_OPTION_LABEL) : -1;
                let end = source.length;
                for (const match of matches.slice().reverse()) {
                    if (source.slice(match.index + match[0].length, end).trim()) break;
                    if (optionStart >= 0 && match.index >= optionStart) break;
                    const stack = [];
                    const envs = source.slice(0, match.index).matchAll(/\\(begin|end)\{(tabular\*?|tabularx|longtable|tblr|longtblr|talltblr|choices)\}/g);
                    for (const env of envs) {
                        if (env[1] === 'begin') stack.push(env[2]);
                        else if (stack[stack.length - 1] === env[2]) stack.pop();
                    }
                    if (stack.length) break;
                    end = match.index;
                }
                return { body: source.slice(0, end).trimEnd(), tail: source.slice(end).trim(), tailStart: end, matches };
            },
            normalize(layouts) {
                const result = {};
                if (!layouts || typeof layouts !== 'object' || Array.isArray(layouts)) return result;
                Object.entries(layouts).slice(0, 200).forEach(([path, layout]) => {
                    if (layout && ['left', 'center', 'right'].includes(layout.align)
                            && ['auto', 'small', 'medium', 'large'].includes(layout.size)) {
                        const item = {align: layout.align, size: layout.size};
                        if (Number.isFinite(layout.width_cm) && layout.width_cm >= 0.5 && layout.width_cm <= 17) {
                            item.width_cm = layout.width_cm;
                        }
                        Object.defineProperty(result, this.key(path), { value: item, enumerable: true, writable: true, configurable: true });
                    }
                });
                return result;
            }
        };
        // Publish the shared physical caps to every explicit body-image rule.
        // The guard keeps source-only helpers usable without a browser DOM.
        if (typeof document !== 'undefined' && document.documentElement
                && document.documentElement.style
                && typeof document.documentElement.style.setProperty === 'function') {
            const imageRootStyle = document.documentElement.style;
            Object.entries(window.ImageLayoutTools.sizeProfilesCm.body).forEach(([size, bounds]) => {
                imageRootStyle.setProperty(`--mb-image-body-${size}-width`, `${bounds[0]}cm`);
                imageRootStyle.setProperty(`--mb-image-body-${size}-height`, `${bounds[1]}cm`);
            });
            imageRootStyle.setProperty('--mb-image-table-max-height', `${window.ImageLayoutTools.limitsCm.tableMaxHeight}cm`);
        }
        const FigureLayoutState = {
            align: 'right',
            size: 'auto',
            customAlign: false,
            imageLayouts: {},
            reset() {
                this.align = 'right';
                this.size = 'auto';
                this.customAlign = false;
                this.imageLayouts = {};
            },
            hydrate(record) {
                const align = String(record && record.figure_align || 'right');
                const size = String(record && record.figure_size || 'auto');
                this.align = ['right', 'bottom_left', 'center', 'bottom_right'].includes(align)
                    ? align
                    : 'right';
                this.size = ['auto', 'small', 'medium', 'large'].includes(size)
                    ? size
                    : 'auto';
                this.customAlign = Boolean(record && record.figure_align_custom);
                this.imageLayouts = window.ImageLayoutTools ? window.ImageLayoutTools.normalize(record && record.image_layouts) : {};
            },
            setAlign(value) {
                if (['right', 'bottom_left', 'center', 'bottom_right'].includes(value)) {
                    this.align = value;
                }
            },
            setSize(value) {
                if (['auto', 'small', 'medium', 'large'].includes(value)) {
                    this.size = value;
                }
            },
            setCustomAlign(value) {
                this.customAlign = Boolean(value);
            },
            snapshot() {
                return {
                    figure_align: this.align,
                    figure_size: this.size,
                    figure_align_custom: this.customAlign,
                    image_layouts: JSON.parse(JSON.stringify(this.imageLayouts || {}))
                };
            }
        };
        window.FigureLayoutState = FigureLayoutState;
        let originalQuestionState = null;
        let contentOcrAbortController = null;
        let answerOcrAbortController = null;
        let aiSolveAbortController = null;

        // Global debounce utility
        const debounce = (func, delay) => {
            let timer;
            return (...args) => {
                clearTimeout(timer);
                timer = setTimeout(() => func.apply(this, args), delay);
            };
        };

        // Initialize Split Screen Resizers
        function showToast(message, type = 'success') {
            const toast = document.getElementById('toast');
            const msgEl = document.getElementById('toastMessage');
            const iconContainer = document.getElementById('toastIconContainer');
            
            msgEl.textContent = message;
            
            if (type === 'success') {
                iconContainer.className = "h-6 w-6 rounded-full flex items-center justify-center text-xs bg-brand-500/20 text-brand-500";
                iconContainer.innerHTML = '<i class="fa-solid fa-circle-check"></i>';
            } else if (type === 'error') {
                iconContainer.className = "h-6 w-6 rounded-full flex items-center justify-center text-xs bg-red-500/20 text-red-400";
                iconContainer.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
            } else {
                iconContainer.className = "h-6 w-6 rounded-full flex items-center justify-center text-xs bg-brand-500/20 text-brand-500";
                iconContainer.innerHTML = '<i class="fa-solid fa-circle-info"></i>';
            }
            
            // Show toast
            toast.classList.remove('translate-y-12', 'opacity-0');
            toast.classList.add('translate-y-0', 'opacity-100');
            
            clearTimeout(toast.dismissTimer);
            toast.dismissTimer = setTimeout(() => {
                toast.classList.add('translate-y-12', 'opacity-0');
                toast.classList.remove('translate-y-0', 'opacity-100');
            }, 3500);
        }

        // Responsive utility navigation is independent of API settings.
        document.addEventListener('DOMContentLoaded', () => {
            const header = document.getElementById('headerUtilityActions');
            if (header) {
                const more = document.createElement('details');
                more.id = 'headerMoreActions';
                more.innerHTML = '<summary aria-label="更多工具"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i></summary><div></div>';
                ['statsOpenBtn', 'shutdownBtn'].forEach(id => {
                    const button = document.getElementById(id);
                    if (!button) return;
                    const label = button.querySelector('span') || document.createElement('span');
                    label.textContent = id === 'statsOpenBtn' ? '数据统计' : '关闭题库';
                    button.appendChild(label);
                    button.addEventListener('click', () => { more.open = false; });
                    more.lastElementChild.appendChild(button);
                });
                header.appendChild(more);
                const compact = window.matchMedia('(max-width: 768px)');
                const updateBadge = document.getElementById('updateBadge');
                const desktopSettings = document.getElementById('appNavSettings');
                const headerSettings = document.getElementById('settingsOpenBtn');
                const placeUpdateBadge = () => {
                    const target = compact.matches ? headerSettings : desktopSettings;
                    if (updateBadge && target) target.appendChild(updateBadge);
                    more.open = false;
                };
                placeUpdateBadge();
                if (compact.addEventListener) compact.addEventListener('change', placeUpdateBadge);
                else if (compact.addListener) compact.addListener(placeUpdateBadge);
            }
        });

        // Graceful server shutdown trigger
        async function confirmShutdown() {
            if (confirm("确认关闭题库？")) {
                try {
                    await BioPreferences.flush();
                } catch (error) {
                    if (!confirm('部分设置仍在等待保存。继续关闭将保留上次保存的版本，确定继续吗？')) return;
                }
                showToast("正在关闭题库…", "info");
                
                // Show a beautiful premium full-screen overlay to block user interactions cleanly
                const overlay = document.createElement('div');
                overlay.className = "fixed inset-0 bg-slate-900/95 backdrop-blur-md flex flex-col items-center justify-center text-white z-[9999] transition-all duration-500 opacity-0";
                overlay.setAttribute('role', 'alertdialog');
                overlay.setAttribute('aria-modal', 'true');
                overlay.setAttribute('aria-live', 'assertive');
                overlay.setAttribute('aria-label', '题库系统正在关闭');
                overlay.innerHTML = `
                    <div class="p-8 max-w-md text-center space-y-5">
                        <div class="h-16 w-16 rounded-2xl bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-400 mx-auto text-3xl shadow-lg">
                            <i class="fa-solid fa-power-off"></i>
                        </div>
                        <div class="space-y-2">
                            <h2 class="text-xl font-bold tracking-wide font-['Outfit']">正在安全关闭题库</h2>
                            <p role="status">正在保存数据…</p>
                        </div>
                    </div>
                `;
                document.body.appendChild(overlay);
                setTimeout(() => {
                    overlay.classList.remove('opacity-0');
                }, 50);

                // Send shutdown request to backend
                fetch('/api/shutdown', {
                    method: 'POST',
                    signal: AbortSignal.timeout(30000),
                    headers: {
                        'X-MathBank-Launch-ID': window.__serverInstanceId || ''
                    }
                })
                    .then(async response => {
                        const data = await response.json();
                        if (!response.ok) {
                            overlay.remove();
                            showToast("当前页面属于已重启前的旧实例，请刷新页面后再关闭。", "error");
                            const error = new Error(data.detail || data.message || 'Shutdown rejected');
                            error.shutdownRejected = true;
                            throw error;
                        }
                        return data;
                    })
                    .then(async data => {
                        for (let n=0; n<180; n++) {
                            await new Promise(resolve => setTimeout(resolve, 800));
                            try {
                                const status = await fetch('/healthz', {cache:'no-store', signal:AbortSignal.timeout(4000)});
                                if ((await status.json()).server_instance_id === window.__serverInstanceId) continue;
                            } catch { /* The listener closed. */ }
                            overlay.querySelector('h2').textContent = '已停止接收操作';
                            overlay.querySelector('p').textContent = '可关闭此页面';
                            return;
                        }
                        overlay.remove();
                        showToast('关闭超时，请刷新页面核对题库状态。', 'error');
                    })
                    .catch(err => {
                        if (err && err.shutdownRejected) {
                            console.warn("Server shutdown rejected:", err);
                        } else {
                            overlay.remove();
                            showToast('连接中断，请刷新页面核对题库状态。', 'error');
                        }
                    });
            }
        }

        // --- TIKU DATABASE STATISTICS PANEL CONTROLLERS ---
        let globalStatsData = null;

        function loadCategories(options = {}) {
            const reloadCurrentQuestion = options.reloadCurrentQuestion === true;
            const retryCount = Number.isInteger(options.retryCount) ? options.retryCount : 0;
            return fetch('/api/config/metadata')
                .then(r => {
                    if (!r.ok) {
                        throw new Error(`获取元数据状态异常: ${r.status}`);
                    }
                    return r.json();
                })
                .then(meta => {
                    systemMetadata = meta;
                    window.systemMetadata = meta; // Global export
                    populateMetadataDropdowns();
                    
                    return fetch('/api/categories');
                })
                .then(r => {
                    if (!r.ok) {
                        throw new Error(`HTTP 状态码异常: ${r.status}`);
                    }
                    return r.json();
                })
                .then(async data => {
                    categoryTree = data;
                    window.categoryTree = data;
                    window.systemMetadata = systemMetadata;
                    const subdivisions = typeof window.loadSubKnowledgeCatalog === 'function'
                        ? await window.loadSubKnowledgeCatalog() : null;
                    populateCategoryDropdowns();
                    window.MathBankDocumentImportSession?.refreshCatalogs();
                    window.refreshParsedClassificationReviews?.();
                    populateFilterDropdowns();
                    // The full detail catalogue is needed by the editor and filters.
                    // Their open handlers request it when first used from the dashboard.
                    if (document.body.dataset.workspace !== 'dashboard' && typeof window.loadKnowledgePointCatalog === 'function') {
                        window.loadKnowledgePointCatalog().catch(error => console.warn('知识点目录暂不可用', error));
                    }
                    if (subdivisions && subdivisions.version_changed) {
                        if (activeSidebarTab === 'bank') loadQuestions(); else loadDrafts();
                        if (typeof window.onPaperCurriculumChanged === 'function') window.onPaperCurriculumChanged();
                    }
                    
                    // Most callers only need fresh dropdown data. Reloading the
                    // editor is an explicit settings/curriculum operation because
                    // it can replace text typed after a save or batch import.
                    if (reloadCurrentQuestion && typeof window.reloadCurrentQuestionSilently === 'function') {
                        window.reloadCurrentQuestionSilently();
                    }
                })
                .catch(err => {
                    console.error('加载分类目录树或元数据配置发生异常:', err);
                    if (retryCount < 3) {
                        console.warn(`[Auto-Retry] 正在尝试第 ${retryCount + 1} 次自适应重新加载数据...`);
                        setTimeout(() => loadCategories({ ...options, retryCount: retryCount + 1 }), 1500);
                    } else {
                        showToast('系统正在连接或初始化后台，加载分类及大纲数据失败，请刷新重试', 'error');
                    }
                });
        }

        // Populate Metadata Select Option Lists Dynamically
        function setEditorMetadataValue(select, value, label = '') {
            if (!select) return;
            const selectedValue = value == null ? '' : String(value);
            Array.from(select.options).forEach(option => {
                if (option.dataset.editorMetadataFallback === 'true' && option.value !== selectedValue) {
                    option.remove();
                }
            });
            if (!Array.from(select.options).some(option => option.value === selectedValue)) {
                const option = document.createElement('option');
                option.value = selectedValue;
                option.textContent = label || selectedValue || '-- 未选择 --';
                option.dataset.editorMetadataFallback = 'true';
                select.appendChild(option);
            }
            select.value = selectedValue;
        }

        function populateMetadataDropdowns() {
            if (!systemMetadata || !systemMetadata.question_types || !systemMetadata.difficulties) return;

            // 1. Edit Question Type select
            const editQType = document.getElementById('editQType');
            if (editQType) {
                const currentVal = editQType.value;
                const currentLabel = editQType.options[editQType.selectedIndex]?.textContent || '';
                editQType.innerHTML = '';
                systemMetadata.question_types.forEach(item => {
                    const opt = document.createElement('option');
                    opt.value = item.value;
                    opt.textContent = item.label;
                    editQType.appendChild(opt);
                });
                setEditorMetadataValue(editQType, currentVal, currentLabel);
            }

            // The editor derives difficulty from the four rubric scores.
            // 3. Sidebar Filter Question Type select
            const filterQType = document.getElementById('filterQType');
            if (filterQType) {
                const currentVal = filterQType.value || '';
                filterQType.innerHTML = '<option value="">全部题型</option>';
                systemMetadata.question_types.forEach(item => {
                    const opt = document.createElement('option');
                    opt.value = item.value;
                    opt.textContent = item.label;
                    filterQType.appendChild(opt);
                });
                filterQType.value = currentVal;
            }

        }

        // Keep only a small task receipt in storage. Questions and ZIP bytes stay
        // on the server; reconnecting always queries the same task with GET.
        let libraryTransferBusy = '';
        let libraryTransferPane = 'export';
        const libraryTransferStorageKey = 'mathbank.libraryTransferTask.v1';
        const libraryTransferReceiptKey = 'mathbank.libraryTransferReceipts.v1';
        let libraryTransferTask = null;
        // Each ZIP has its own persisted receipt. File handles stay in the selecting tab.
        let libraryImportBatch = null;
        let libraryTransferGeneration = 0;
        let libraryTransferPollTimer = null;
        let libraryTransferPollController = null;
        let libraryTransferPollPending = false;
        let libraryTransferAutoDownload = '';
        let libraryTransferRefreshedTask = '';
        const libraryTransferTerminal = new Set(['completed', 'failed']);
        const libraryTransferStages = {
            queued: '等待执行', uploading: '正在上传分享包', validating: '校验分享包', backup: '准备导入',
            installing: '安装配图', writing: '写入试题与关系', fingerprinting: '生成查重指纹',
            committing: '提交事务', reading: '读取选中试题', packaging: '打包试题与配图', verifying: '核验分享包'
        };
        document.addEventListener('pointerdown', event => {
            const filters = document.getElementById('libraryExportMoreFilters');
            if (filters && filters.open && !filters.contains(event.target)) filters.open = false;
        }, true);
        // Import and export share a task and its progress, each in its own workspace.
        function switchLibraryTransferPane(pane) {
            libraryTransferPane = pane;
            const host = document.querySelector(pane === 'import' ? '#shareImportGrid' : '#bankTransfer .mb-transfer-footer');
            host.append(document.getElementById('libraryTransferStatus'));
            updateLibraryTransferStatusVisibility();
            updateLibraryTransferControls();
        }
        const libraryExportSelection = {
            ids: new Set(), revision: 0, intent: 0, missing: new Set(), view: 'results', page: 1, pages: 1,
            items: [], total: 0, resultTotal: null, loading: false, ready: false,
            request: 0, controller: null, timer: null, selecting: false,
            points: [], pointCodes: new Set(), pointPage: 0, pointScope: false,
            pointLoading: false, pointError: '', pointVersion: '', pointRequest: 0
        };
        function libraryExportFilters() {
            return {
                search: document.getElementById('libraryExportSearch').value.trim(),
                source_keywords: Array.from(new Set(document.getElementById('libraryExportSource').value
                    .split(/[,，;；、\r\n]+/).map(value => value.trim()).filter(Boolean))),
                compulsory: document.getElementById('libraryExportCompulsory').value,
                chapter: document.getElementById('libraryExportChapter').value,
                knowledge: document.getElementById('libraryExportKnowledge').value,
                knowledge_point_codes: Array.from(libraryExportSelection.pointCodes).sort(),
                knowledge_point_mode: document.getElementById('libraryExportPointMode').value === 'all' ? 'all' : 'any'
            };
        }
        function libraryExportFilterSignature() { return JSON.stringify(libraryExportFilters()); }
        function updateLibraryTransferControls() {
            const busy = Boolean(libraryTransferBusy);
            const repeat = libraryTransferTask?.status === 'awaiting_confirmation';
            const running = libraryImportBatch?.running;
            const waiting = libraryImportBatch?.waiting || 0;
            const state = libraryExportSelection;
            document.getElementById('libraryTransferControls').disabled = busy;
            document.getElementById('libraryImportFile').disabled = busy || repeat || !!running;
            document.getElementById('libraryExportBtn').disabled = busy || repeat || running || state.selecting || !state.ids.size || Boolean(state.missing.size);
            document.getElementById('libraryImportRepeatLabel').classList.toggle('hidden', !repeat);
            document.getElementById('libraryImportRepeatName').textContent = repeat
                ? '确认重复包 · ' + (libraryTransferTask.filename || libraryTransferTask.task_id) : '';
            document.getElementById('libraryImportRepeatConfirm').disabled = busy;
            document.getElementById('libraryImportRepeatCancel').disabled = busy;
            document.getElementById('libraryImportBtn').disabled = busy || repeat || running || !waiting;
            document.getElementById('bankTransfer').setAttribute('aria-busy', String(busy));
            document.getElementById('shareImportGrid').setAttribute('aria-busy', String(busy));
            document.getElementById('bankTransfer').dataset.confirmImport = String(repeat);
            document.querySelector('#libraryExportBtn span').textContent = libraryTransferBusy === 'export' ? '正在打包…' : '导出 ' + state.ids.size + ' 题 · ZIP 分享包';
            document.querySelector('#libraryImportBtn span').textContent = repeat ? '等待确认'
                : running || libraryTransferBusy === 'import' ? '正在导入…'
                : waiting ? '确认导入（' + waiting + ' 个）' : '确认导入';
            document.getElementById('libraryExportCount').textContent = (state.resultTotal === null ? '' : '匹配 ' + state.resultTotal + ' 题 · ') + '已选 ' + state.ids.size + ' 题';
            document.getElementById('libraryExportSelectedViewBtn').textContent = '已选 (' + state.ids.size + ')';
            document.getElementById('libraryExportResultsViewBtn').setAttribute('aria-pressed', String(state.view === 'results'));
            document.getElementById('libraryExportSelectedViewBtn').setAttribute('aria-pressed', String(state.view === 'selected'));
            document.getElementById('libraryExportSelectPageBtn').disabled = busy || state.loading || !state.items.length;
            document.getElementById('libraryExportSelectAllBtn').disabled = busy || state.selecting || state.loading || state.resultTotal === 0;
            document.getElementById('libraryExportSelectAllBtn').textContent = state.selecting ? '正在全选…' : '全选结果';
            document.getElementById('libraryExportClearBtn').disabled = busy || !state.ids.size;
            document.getElementById('libraryExportPrevBtn').disabled = busy || state.loading || state.page <= 1;
            document.getElementById('libraryExportNextBtn').disabled = busy || state.loading || state.page >= state.pages;
            document.getElementById('libraryExportPageLabel').textContent = state.page + ' / ' + state.pages;
            document.getElementById('libraryExportList').setAttribute('aria-busy', String(state.loading));
            document.getElementById('libraryExportMissing').hidden = !state.missing.size;
            document.getElementById('libraryExportMissingText').textContent = '已选试题中有 ' + state.missing.size + ' 题已删除，导出已暂停。';
        }
        function onLibraryImportFileChange() {
            if (libraryTransferBusy || libraryImportBatch?.running || libraryTransferTask?.status === 'awaiting_confirmation') return;
            document.getElementById('libraryImportRepeatConfirm').checked = false;
            const list = document.getElementById('libraryImportBatchList');
            list.replaceChildren();
            const rows = Array.from(document.getElementById('libraryImportFile').files, (file, index) => {
                const problem = !/\.zip$/i.test(file.name) ? '请选择 ZIP 分享包'
                    : file.size > MathBankLimits.library_archive_bytes ? '每包上限 2 GiB' : !file.size ? '文件为空' : '';
                const node = libraryExportNode('li', '', 'py-1.5 break-words');
                node.style.borderBottom = '1px solid var(--study-line)';
                const label = libraryExportNode('div', '', 'flex flex-wrap justify-between gap-2');
                const state = libraryExportNode('span', problem || '待导入', 'shrink-0');
                state.style.color = problem ? 'var(--study-danger, #c2410c)' : 'var(--study-accent)';
                label.append(libraryExportNode('span', (index + 1) + '. ' + file.name, 'break-all'), state);
                node.append(label);
                list.append(node);
                return {file: problem ? null : file, state, node};
            });
            const waiting = rows.filter(row => row.file).length;
            libraryImportBatch = {rows, waiting, index: 0, running: false, active: null,
                completed: 0, imported: 0, skipped: 0, failed: rows.length - waiting};
            document.getElementById('libraryImportBatch').hidden = rows.length === 0;
            if (libraryTransferTask?.operation === 'import' && libraryTransferTerminal.has(libraryTransferTask.status)) {
                document.getElementById('libraryTransferStatus').classList.add('hidden');
            }
            updateImportSummary();
            updateLibraryTransferControls();
        }
        function updateImportSummary(note = '') {
            const batch = libraryImportBatch;
            const summary = ['共 ' + batch.rows.length + ' 包'];
            if (batch.waiting) summary.push('待导入 ' + batch.waiting);
            if (batch.active) summary.push('当前第 ' + batch.index + ' 包');
            if (batch.completed) summary.push('完成 ' + batch.completed, '新增 ' + batch.imported + ' 题');
            if (batch.skipped) summary.push('跳过 ' + batch.skipped);
            if (batch.failed) summary.push('需检查 ' + batch.failed);
            if (note) summary.push(note);
            document.getElementById('libraryImportBatchSummary').textContent = summary.join(' · ');
        }
        function updateImportBatchTask(task) {
            const batch = libraryImportBatch, row = batch?.active;
            if (!row || row.taskId !== task.task_id) return;
            const snapshot = task.snapshot, result = snapshot?.result;
            if (task.disconnected || ['unknown', 'interrupted'].includes(task.status)) {
                row.state.textContent = '等待核实原任务';
                return;
            }
            // A status read from preferences is only a receipt. Await its verified result.
            if (!libraryTransferTerminal.has(task.status) || (!snapshot && !task.submission_rejected && !task.resolved_at)) {
                row.state.textContent = task.status === 'awaiting_confirmation' ? '等待确认重复包'
                    : libraryTransferStages[snapshot?.stage || task.status] || '查询任务';
                return;
            }
            const notes = [];
            if (task.status === 'completed') {
                batch.completed++;
                batch.imported += result.imported_count;
                row.state.textContent = '新增 ' + result.imported_count + ' 题 · ' + result.image_count + ' 图';
                if (result.backup_path) notes.push('导入记录 ' + result.backup_path);
                if (Array.isArray(result.backup_warnings)) {
                    for (const warning of result.backup_warnings) if (warning?.message) notes.push(warning.message);
                }
            } else if (task.skipped) {
                batch.skipped++;
                row.state.textContent = '已跳过';
            } else {
                batch.failed++;
                row.state.textContent = task.resolved_at ? '已人工核实' : '需检查';
                notes.push(snapshot?.error?.message || task.error || '请检查分享包。');
            }
            const details = libraryExportNode('details', '', 'text-[11px] mt-1 break-all');
            details.append(libraryExportNode('summary', '任务记录', 'cursor-pointer'),
                libraryExportNode('div', '任务 ' + task.task_id));
            for (const text of notes) details.append(libraryExportNode('div', text));
            if (task.status === 'failed' && !task.skipped) details.open = true;
            row.node.append(details);
            row.file = null;
            batch.active = null;
            if (batch.waiting) {
                // Defer until the current request and browser lock have released.
                setTimeout(() => startNextLibraryImport(batch), 0);
            } else {
                batch.running = false;
                document.getElementById('libraryImportFile').value = '';
            }
            updateImportSummary();
        }
        function libraryExportNode(tag, text = '', className = '') {
            const node = document.createElement(tag); node.textContent = text;
            if (className) node.className = className;
            return node;
        }
        function invalidateLibraryExportPreview() {
            const state = libraryExportSelection;
            clearTimeout(state.timer); state.timer = null;
            state.request += 1;
            if (state.controller) state.controller.abort();
            state.controller = null; state.ready = false; state.items = []; state.loading = false;
        }
        function changeLibraryExportFilters(debounce = false) {
            if (libraryTransferBusy) return;
            const state = libraryExportSelection;
            state.intent += 1;
            invalidateLibraryExportPreview();
            state.view = 'results'; state.page = 1; state.pages = 1; state.resultTotal = null;
            document.getElementById('libraryExportList').replaceChildren();
            document.getElementById('libraryExportListMessage').textContent = '正在筛选试题…';
            const filters = libraryExportFilters();
            const count = [filters.compulsory, filters.chapter, filters.knowledge].filter(Boolean).length + filters.knowledge_point_codes.length;
            document.getElementById('libraryExportFilterSummary').textContent = count ? '· ' + count + ' 项条件' : '';
            updateLibraryTransferControls();
            if (debounce) state.timer = setTimeout(() => { state.timer = null; loadLibraryExportPage(); }, 250);
            else loadLibraryExportPage();
        }
        function populateLibraryExportLocations() {
            const tree = systemMetadata.curriculum || {};
            const comp = document.getElementById('libraryExportCompulsory');
            const chapter = document.getElementById('libraryExportChapter');
            const knowledge = document.getElementById('libraryExportKnowledge');
            const populate = (select, values, placeholder) => {
                const current = select.value; select.replaceChildren();
                const empty = libraryExportNode('option', placeholder); empty.value = ''; select.append(empty);
                values.forEach(value => { const option = libraryExportNode('option', value); option.value = value; select.append(option); });
                // A settings refresh must not erase a sharing filter already in use.
                if (current && !values.includes(current)) { const option = libraryExportNode('option', current); option.value = current; select.append(option); }
                select.value = current;
            };
            populate(comp, Object.keys(tree), '全部册次');
            populate(chapter, Object.keys(tree[comp.value] || {}), '全部章节');
            populate(knowledge, Array.isArray(tree[comp.value]?.[chapter.value]) ? tree[comp.value][chapter.value] : [], '全部小节');
        }
        function changeLibraryExportLocation(level) {
            if (libraryTransferBusy) return;
            if (level === 'compulsory') document.getElementById('libraryExportChapter').value = '';
            document.getElementById('libraryExportKnowledge').value = '';
            populateLibraryExportLocations(); renderLibraryExportPoints(); changeLibraryExportFilters();
        }
        async function prepareLibraryExportFilters(force = false) {
            populateLibraryExportLocations();
            const state = libraryExportSelection;
            const version = window.activeCurriculumVersion || window.editorCurriculumVersion || 'A';
            force = force === true;
            // The shared getter already caches the directory. Read it again so
            // editor-created points become available without a page reload.
            if (!force && state.pointLoading) { renderLibraryExportPoints(); return; }
            const request = ++state.pointRequest;
            state.pointVersion = '';
            state.pointLoading = true; state.pointError = ''; renderLibraryExportPoints();
            try {
                if (typeof window.loadKnowledgePointCatalog !== 'function') throw new Error('知识点目录尚未就绪，请稍后重试。');
                const points = await window.loadKnowledgePointCatalog(force);
                if (request !== state.pointRequest || version !== (window.activeCurriculumVersion || window.editorCurriculumVersion || 'A')) return;
                state.points = points; state.pointVersion = version;
            } catch (error) { if (request === state.pointRequest) state.pointError = error.message || '知识点目录加载失败'; }
            finally { if (request === state.pointRequest) { state.pointLoading = false; renderLibraryExportPoints(); } }
        }
        function searchLibraryExportPoints() {
            libraryExportSelection.pointPage = 0; libraryExportSelection.pointScope = false; renderLibraryExportPoints();
        }
        function toggleLibraryExportPointScope() {
            if (libraryTransferBusy) return;
            const state = libraryExportSelection; state.pointScope = !state.pointScope; state.pointPage = 0;
            document.getElementById('libraryExportPointSearch').value = ''; renderLibraryExportPoints();
        }
        function pageLibraryExportPoints(direction) { libraryExportSelection.pointPage += direction; renderLibraryExportPoints(); }
        function toggleLibraryExportPoint(code) {
            if (libraryTransferBusy) return;
            const codes = libraryExportSelection.pointCodes;
            if (codes.has(code)) codes.delete(code); else codes.add(code);
            renderLibraryExportPoints(); changeLibraryExportFilters();
        }
        function renderLibraryExportPoints() {
            const state = libraryExportSelection, filters = libraryExportFilters();
            const selected = document.getElementById('libraryExportPointsSelected'); selected.replaceChildren();
            state.pointCodes.forEach(code => {
                const point = state.points.find(item => item.code === code);
                const button = libraryExportNode('button', (point?.name || code) + ' ×', 'mb-transfer-point-chip'); button.type = 'button';
                button.setAttribute('aria-label', '移除知识点 ' + (point?.name || code));
                button.addEventListener('click', () => toggleLibraryExportPoint(code)); selected.append(button);
            });
            const query = document.getElementById('libraryExportPointSearch').value.trim().toLowerCase();
            const version = window.activeCurriculumVersion || window.editorCurriculumVersion || 'A';
            const recommended = state.pointScope && filters.compulsory && filters.chapter && !query;
            const candidates = state.points.filter(point => {
                const matches = !query || (query.startsWith('#') ? point.code.toLowerCase() === query.slice(1).trim()
                    : [point.name, point.original_name || '', ...(Array.isArray(point.aliases) ? point.aliases : [])]
                        .some(value => String(value).toLowerCase().includes(query)));
                return matches && (!recommended || (point.curriculum_paths || []).some(path =>
                    path.version_code === version && path.compulsory === filters.compulsory && path.chapter === filters.chapter
                    && (!filters.knowledge || path.knowledge === filters.knowledge)));
            });
            const pages = Math.max(1, Math.ceil(candidates.length / 8)); state.pointPage = Math.max(0, Math.min(state.pointPage, pages - 1));
            const scope = document.getElementById('libraryExportPointScope');
            scope.disabled = Boolean(libraryTransferBusy) || !filters.compulsory || !filters.chapter;
            scope.setAttribute('aria-pressed', String(Boolean(recommended)));
            const host = document.getElementById('libraryExportPointOptions'); host.replaceChildren();
            candidates.slice(state.pointPage * 8, (state.pointPage + 1) * 8).forEach(point => {
                const button = libraryExportNode('button', point.name, 'glass-btn mb-transfer-point-option'); button.type = 'button';
                button.setAttribute('aria-pressed', String(state.pointCodes.has(point.code)));
                button.addEventListener('click', () => toggleLibraryExportPoint(point.code)); host.append(button);
            });
            const info = document.getElementById('libraryExportPointInfo');
            info.textContent = state.pointLoading ? '正在读取知识点…' : state.pointError || (candidates.length ? candidates.length + ' 项 · ' + (state.pointPage + 1) + '/' + pages : '暂无匹配的知识点');
            if (state.pointError) {
                const retry = libraryExportNode('button', '重试', 'glass-btn'); retry.type = 'button';
                retry.addEventListener('click', prepareLibraryExportFilters); host.append(retry);
            }
            document.getElementById('libraryExportPointPrev').disabled = Boolean(libraryTransferBusy) || state.pointPage === 0;
            document.getElementById('libraryExportPointNext').disabled = Boolean(libraryTransferBusy) || state.pointPage >= pages - 1;
        }
        function setLibraryExportView(view) {
            if (libraryTransferBusy) return;
            libraryExportSelection.intent += 1;
            libraryExportSelection.view = view === 'selected' ? 'selected' : 'results';
            libraryExportSelection.page = 1; loadLibraryExportPage();
        }
        function pageLibraryExportQuestions(direction) {
            const state = libraryExportSelection;
            if (libraryTransferBusy || state.loading) return;
            state.page = Math.max(1, Math.min(state.pages, state.page + direction));
            document.querySelector('#libraryExportPanel .mb-transfer-toolbar').scrollIntoView({block: 'nearest'});
            loadLibraryExportPage();
        }
        function renderLibraryExportQuestions() {
            const state = libraryExportSelection, host = document.getElementById('libraryExportList');
            host.replaceChildren();
            state.items.forEach(item => {
                const row = libraryExportNode('article', '', 'mb-transfer-question'); row.dataset.questionId = String(item.id);
                const label = libraryExportNode('label', '', 'mb-transfer-question-check');
                const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = state.ids.has(item.id);
                checkbox.setAttribute('aria-label', '选择第 ' + item.seq_num + ' 题'); checkbox.dataset.questionId = String(item.id);
                checkbox.addEventListener('change', () => {
                    if (libraryTransferBusy) { checkbox.checked = state.ids.has(item.id); return; }
                    if (checkbox.checked) { state.ids.add(item.id); state.missing.delete(item.id); } else { state.ids.delete(item.id); state.missing.delete(item.id); }
                    state.revision += 1; row.classList.toggle('is-selected', checkbox.checked); updateLibraryTransferControls();
                    if (state.view === 'selected') loadLibraryExportPage();
                });
                label.append(checkbox, libraryExportNode('span', '#' + item.seq_num, 'mb-transfer-question-number')); row.append(label);
                const body = libraryExportNode('div', '', 'mb-transfer-question-body');
                const excerpt = libraryExportNode('div', '', 'mb-transfer-question-excerpt');
                const excerptContent = libraryExportNode('div', '', 'mb-transfer-question-excerpt-content');
                excerpt.append(excerptContent); body.append(excerpt);
                const metadata = [item.source || '未标注来源', item.category_knowledge || item.category_chapter || '未分类'];
                const attribution = libraryExportNode('p', metadata.join(' · '), 'mb-transfer-question-source');
                attribution.title = metadata.join(' · '); body.append(attribution);
                const detail = document.createElement('details'); detail.className = 'mb-transfer-question-detail';
                const previewToggle = libraryExportNode('summary', '预览');
                previewToggle.setAttribute('aria-label', '预览第 ' + item.seq_num + ' 题完整题干');
                detail.append(previewToggle);
                let rendered = false;
                detail.addEventListener('toggle', () => {
                    if (!detail.open || rendered) return;
                    const preview = libraryExportNode('div', '', 'mb-transfer-question-preview'); detail.append(preview);
                    renderLibraryExportQuestionMath(preview, item);
                    const pointNames = (item.knowledge_points || []).map(point => point.name).filter(Boolean);
                    if (pointNames.length) detail.append(libraryExportNode('p', '知识点 · ' + pointNames.join('、'), 'mb-transfer-question-source'));
                    rendered = true;
                });
                body.append(detail); row.append(body); row.classList.toggle('is-selected', state.ids.has(item.id)); host.append(row);
                // Choice columns and wide equations need the mounted width.
                renderLibraryExportQuestionMath(excerptContent, item);
            });
        }
        function renderLibraryExportQuestionMath(container, item) {
            if (typeof window.parseMarkdownWithMath !== 'function' || typeof window.renderQuestionPreviewContent !== 'function') {
                container.textContent = item.content || '';
                return;
            }
            // Parse literals and math first. Filtering raw Markdown would also
            // remove image examples inside code and corrupt the displayed source.
            const template = document.createElement('template');
            template.innerHTML = window.MathBankSafe.sanitizeRichHtml(
                window.parseMarkdownWithMath(item.content || '', item.image_layouts || {}));
            template.content.querySelectorAll('img').forEach(img => {
                const note = libraryExportNode('span', '[配图]', 'mb-transfer-image-note');
                const wrapper = img.parentElement;
                const imageOnlyWrapper = wrapper && wrapper.tagName === 'DIV'
                    && Array.from(wrapper.classList).some(name => name.startsWith('mb-inline-image-align-'))
                    && Array.from(wrapper.childNodes).every(node => node === img || (node.nodeType === 3 && !node.textContent.trim()));
                if (imageOnlyWrapper) wrapper.replaceWith(note); else img.replaceWith(note);
            });
            window.renderQuestionPreviewContent(container, item.content, {
                preparedHtml: template.innerHTML, includeImages: false,
            });
            if (!container.textContent.trim()) container.textContent = '此题暂无可显示的文字题干';
        }
        function validateLibraryExportPreview(data) {
            if (!data || !Array.isArray(data.items) || !Number.isSafeInteger(data.total) || data.total < 0
                    || !Number.isSafeInteger(data.page) || data.page < 1 || !Number.isSafeInteger(data.total_pages) || data.total_pages < 0
                    || !Array.isArray(data.missing_ids) || data.missing_ids.some(id => !Number.isSafeInteger(id) || id <= 0)
                    || data.items.some(item => !item || !Number.isSafeInteger(item.id) || item.id <= 0 || typeof item.content !== 'string')) {
                throw new Error('试题列表响应无效，请重试。');
            }
            return data;
        }
        async function loadLibraryExportPage() {
            const state = libraryExportSelection;
            clearTimeout(state.timer); state.timer = null;
            if (state.controller) state.controller.abort();
            const controller = new AbortController(); state.controller = controller;
            const request = ++state.request, view = state.view, revision = state.revision;
            const body = {page: state.page, page_size: 10};
            if (view === 'selected') body.question_ids = Array.from(state.ids); else body.filters = libraryExportFilters();
            state.loading = true; state.ready = false; state.items = [];
            document.getElementById('libraryExportList').replaceChildren();
            document.getElementById('libraryExportListMessage').textContent = '正在读取试题…'; updateLibraryTransferControls();
            try {
                const response = await fetch('/api/library-transfer/preview', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body), signal: controller.signal});
                if (!response.ok) throw await libraryTransferResponseError(response);
                const data = validateLibraryExportPreview(await response.json());
                if (request !== state.request || view !== state.view || (view === 'selected' && revision !== state.revision)) return;
                if (data.total > 0 && data.page > Math.max(1, data.total_pages)) {
                    state.page = Math.max(1, data.total_pages); loadLibraryExportPage(); return;
                }
                state.items = data.items; state.total = data.total; state.pages = Math.max(1, data.total_pages); state.page = Math.min(data.page, state.pages); state.ready = true;
                if (view === 'results') state.resultTotal = data.total;
                if (view === 'selected') state.missing = new Set(data.missing_ids.filter(id => state.ids.has(id)));
                renderLibraryExportQuestions();
                document.getElementById('libraryExportListMessage').textContent = data.total
                    ? '' : view === 'selected' ? '已选 0 题' : '匹配 0 题';
            } catch (error) {
                if (request !== state.request || error.name === 'AbortError') return;
                document.getElementById('libraryExportListMessage').textContent = '读取失败：' + (error.message || String(error));
                const retry = libraryExportNode('button', '重新读取', 'glass-btn mb-transfer-retry'); retry.type = 'button';
                retry.addEventListener('click', loadLibraryExportPage); document.getElementById('libraryExportList').replaceChildren(retry);
            } finally {
                if (request === state.request) { state.loading = false; state.controller = null; updateLibraryTransferControls(); }
            }
        }
        function selectLibraryExportPage() {
            const state = libraryExportSelection;
            if (libraryTransferBusy || state.loading) return;
            state.items.forEach(item => { state.ids.add(item.id); state.missing.delete(item.id); }); state.revision += 1;
            renderLibraryExportQuestions(); updateLibraryTransferControls();
        }
        async function selectAllLibraryExportResults() {
            const state = libraryExportSelection;
            if (libraryTransferBusy || state.selecting || state.loading) return;
            const filters = libraryExportFilters(), signature = JSON.stringify(filters), revision = state.revision, intent = state.intent;
            state.selecting = true; updateLibraryTransferControls();
            try {
                const response = await fetch('/api/library-transfer/select-ids', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({filters})});
                if (!response.ok) throw await libraryTransferResponseError(response);
                const data = await response.json();
                if (!data || !Array.isArray(data.ids) || data.ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('试题选择响应无效。');
                // An in-flight full selection cannot undo a later checkbox, clear
                // operation or filter edit. Only IDs are loaded, never all stems.
                if (libraryTransferBusy || signature !== libraryExportFilterSignature() || revision !== state.revision || intent !== state.intent) return;
                data.ids.forEach(id => { state.ids.add(id); state.missing.delete(id); }); state.revision += 1;
                renderLibraryExportQuestions();
                if (state.view === 'selected') loadLibraryExportPage();
            } catch (error) {
                if (signature === libraryExportFilterSignature() && revision === state.revision && intent === state.intent && !libraryTransferBusy) {
                    document.getElementById('libraryExportListMessage').textContent = '全选失败：' + (error.message || String(error));
                }
            } finally { state.selecting = false; updateLibraryTransferControls(); }
        }
        function clearLibraryExportSelection() {
            if (libraryTransferBusy) return;
            const state = libraryExportSelection; state.ids.clear(); state.missing.clear(); state.revision += 1;
            renderLibraryExportQuestions(); updateLibraryTransferControls();
            if (state.view === 'selected') { state.page = 1; loadLibraryExportPage(); }
        }
        function removeMissingLibraryExportQuestions() {
            if (libraryTransferBusy) return;
            const state = libraryExportSelection; state.missing.forEach(id => state.ids.delete(id)); state.missing.clear(); state.revision += 1;
            updateLibraryTransferControls(); loadLibraryExportPage();
        }

        function setLibraryTransferStatus(message, state, backupPath = '') {
            const status = document.getElementById('libraryTransferStatus');
            status.classList.remove('hidden');
            status.dataset.state = state;
            ['libraryTransferProgress', 'libraryTransferTaskInfo', 'libraryTransferReconnect',
                'libraryTransferDownload', 'libraryTransferResolve'].forEach(id => document.getElementById(id).classList.add('hidden'));
            status.dataset.pane = libraryTransferBusy || libraryTransferPane;
            status.setAttribute('role', state === 'error' ? 'alert' : 'status');
            document.getElementById('libraryTransferMessage').textContent = message;
            document.getElementById('libraryTransferSpinner').classList.toggle('hidden', state !== 'busy');
            const backup = document.getElementById('libraryTransferBackup');
            backup.textContent = backupPath ? '导入记录：' + backupPath : '';
            backup.classList.toggle('hidden', !backupPath);
            const warnings = document.getElementById('libraryTransferWarnings');
            warnings.textContent = ''; warnings.classList.add('hidden');
            updateLibraryTransferStatusVisibility();
        }
        function updateLibraryTransferStatusVisibility() {
            const status = document.getElementById('libraryTransferStatus');
            if (!status || !status.dataset.state) return;
            status.classList.toggle('hidden', !libraryTransferBusy && status.dataset.state !== 'busy'
                && Boolean(status.dataset.pane) && status.dataset.pane !== libraryTransferPane);
        }

        async function libraryTransferResponseError(response) {
            let message = '请求失败（HTTP ' + response.status + '）', data = null;
            try {
                data = await response.json();
                if (typeof data.detail === 'string') message = data.detail;
                else if (typeof data.message === 'string') message = data.message;
            } catch (error) { /* A proxy may return a non-JSON error page. */ }
            const error = new Error(message);
            if (data && data.code === 'active_import' && typeof data.active_task_id === 'string'
                    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.active_task_id)) {
                error.activeTaskId = data.active_task_id;
            }
            if (data && data.code === 'upload_rejected') error.uploadRejected = true;
            if (data && data.code === 'repeat_import') error.repeatImport = data;
            if (data && data.code === 'import_in_progress') error.uploadRejected = true;
            return error;
        }

        function libraryTransferDescriptor(task) {
            return {task_id: task.task_id, operation: task.operation, status: task.status,
                filename: task.filename || '', size: task.size || 0, last_modified: task.last_modified || 0,
                ...(task.status === 'failed' && task.submission_rejected === true ? {
                    submission_rejected: true, error: typeof task.error === 'string' ? task.error.slice(0, 600) : '',
                    ...(task.skipped ? {skipped: true} : {})
                } : {}),
                ...(Number.isFinite(task.resolved_at) && task.resolved_at > 0 ? {resolved_at: task.resolved_at} : {})};
        }
        function libraryTransferResolvedAt(taskId) {
            if (libraryTransferTask && libraryTransferTask.task_id === taskId && libraryTransferTask.resolved_at) return libraryTransferTask.resolved_at;
            try {
                const receipts = JSON.parse(BioPreferences.getItem(libraryTransferReceiptKey) || '[]');
                const receipt = Array.isArray(receipts) && receipts.find(item => item && item.task_id === taskId && Number.isFinite(item.resolved_at) && item.resolved_at > 0);
                if (receipt) return receipt.resolved_at;
            } catch (error) { /* A missing history does not resolve a task. */ }
            return 0;
        }
        function readLibraryTransferTask() {
            try {
                const task = JSON.parse(BioPreferences.getItem(libraryTransferStorageKey) || 'null');
                if (task && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(task.task_id)
                        && ['import', 'export'].includes(task.operation) && typeof task.status === 'string') {
                    const resolvedAt = task.resolved_at || libraryTransferResolvedAt(task.task_id);
                    if (resolvedAt) { task.resolved_at = resolvedAt; task.status = 'failed'; }
                    return libraryTransferDescriptor(task);
                }
            } catch (error) { /* Storage may be unavailable or contain old data. */ }
            return null;
        }
        function saveLibraryTransferTask() {
            try {
                BioPreferences.setItem(libraryTransferStorageKey, JSON.stringify(libraryTransferDescriptor(libraryTransferTask)));
                return true;
            } catch (error) { return false; }
        }
        function archiveLibraryTransferTask() {
            if (!libraryTransferTask) return;
            try {
                let receipts = JSON.parse(BioPreferences.getItem(libraryTransferReceiptKey) || '[]');
                if (!Array.isArray(receipts)) receipts = [];
                const resolvedAt = libraryTransferResolvedAt(libraryTransferTask.task_id);
                if (resolvedAt) { libraryTransferTask.resolved_at = resolvedAt; libraryTransferTask.status = 'failed'; }
                receipts = receipts.filter(item => item && item.task_id !== libraryTransferTask.task_id);
                receipts.push(libraryTransferDescriptor(libraryTransferTask));
                BioPreferences.setItem(libraryTransferReceiptKey, JSON.stringify(receipts.slice(-5)));
            } catch (error) { /* Do not erase a current receipt when storage fails. */ }
        }
        function newLibraryTransferId() {
            if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
            const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
            return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
        }
        function libraryTransferTaskIsCurrent(taskId, generation) {
            return Boolean(libraryTransferTask && libraryTransferTask.task_id === taskId && generation === libraryTransferGeneration);
        }
        function stopLibraryTransferPolling() {
            clearTimeout(libraryTransferPollTimer); libraryTransferPollTimer = null;
            if (libraryTransferPollController) libraryTransferPollController.abort();
            libraryTransferPollController = null; libraryTransferPollPending = false;
        }
        function renderLibraryTransferTask(message = '') {
            const task = libraryTransferTask;
            if (!task) return;
            const snapshot = task.snapshot;
            const status = snapshot ? snapshot.status : task.status;
            const completed = status === 'completed';
            const failed = status === 'failed';
            const awaiting = status === 'awaiting_confirmation';
            const uncertain = ['interrupted', 'unknown'].includes(status);
            libraryTransferBusy = libraryTransferTerminal.has(status) || (awaiting && !task.disconnected) ? '' : task.operation;
            const result = snapshot && snapshot.result || {};
            const state = completed || task.skipped ? 'success' : awaiting || failed || uncertain || task.disconnected ? 'error' : 'busy';
            if (!message) {
                if (completed && task.operation === 'import') message = '已导入 ' + result.imported_count + ' 题 · ' + result.image_count + ' 张图片';
                else if (completed) message = 'ZIP 分享包已生成';
                else if (awaiting) message = snapshot?.error?.message || '等待确认重复导入';
                else if (task.skipped) message = '已跳过当前重复分享包。';
                else if (failed && task.resolved_at) message = '已核实并结束此任务记录。再次导入仍会新增包内全部试题。';
                else if (failed) message = (task.operation === 'import' ? '导入失败：' : '导出失败：') + (snapshot && snapshot.error && snapshot.error.message || task.error || '请查看服务日志后重试。');
                else if (uncertain) message = '任务结果需要核实：' + (snapshot && snapshot.error && snapshot.error.message || '服务中断或未能确认提交结果。') + ' 请先查询原任务并核实题库，勿直接再次导入。';
                else {
                    const stage = snapshot && snapshot.stage || (task.operation === 'export' ? 'queued' : task.status);
                    message = (libraryTransferStages[stage] || '正在处理分享包') + '…';
                    if (snapshot && Number.isFinite(snapshot.total) && snapshot.total > 0 && Number.isFinite(snapshot.current)) {
                        message += ' 当前阶段 ' + snapshot.current + ' / ' + snapshot.total + '。';
                    }
                }
            }
            setLibraryTransferStatus(message, state, typeof result.backup_path === 'string' ? result.backup_path : '');
            const warnings = document.getElementById('libraryTransferWarnings');
            const warningMessages = Array.isArray(result.backup_warnings) ? result.backup_warnings
                .filter(warning => warning && typeof warning.message === 'string')
                .map(warning => warning.message) : [];
            warnings.textContent = warningMessages.join('\n');
            warnings.classList.toggle('hidden', !warningMessages.length);
            document.getElementById('libraryTransferStatus').dataset.pane = task.operation;
            const info = document.getElementById('libraryTransferTaskInfo');
            info.textContent = (task.filename ? task.filename + ' · ' : '') + '任务 ' + task.task_id;
            info.classList.remove('hidden');
            const progress = document.getElementById('libraryTransferProgress');
            progress.classList.toggle('hidden', state !== 'busy');
            if (snapshot && Number.isFinite(snapshot.total) && snapshot.total > 0 && Number.isFinite(snapshot.current)) {
                progress.max = snapshot.total; progress.value = Math.max(0, Math.min(snapshot.current, snapshot.total));
            } else progress.removeAttribute('value');
            const reconnect = document.getElementById('libraryTransferReconnect');
            reconnect.classList.toggle('hidden', !task.disconnected && !uncertain);
            reconnect.disabled = libraryTransferPollPending;
            document.getElementById('libraryTransferResolve').classList.toggle('hidden', !uncertain);
            const download = document.getElementById('libraryTransferDownload');
            download.classList.toggle('hidden', !completed || task.operation !== 'export');
            if (completed && task.operation === 'export') download.href = '/api/library-transfer/tasks/' + encodeURIComponent(task.task_id) + '/download';
            updateImportBatchTask(task);
            updateLibraryTransferStatusVisibility();
            updateLibraryTransferControls();
        }
        function applyLibraryTransferSnapshot(snapshot, taskId, generation) {
            if (!libraryTransferTaskIsCurrent(taskId, generation)) return false;
            const resolvedAt = libraryTransferResolvedAt(taskId);
            if (resolvedAt) {
                Object.assign(libraryTransferTask, {resolved_at: resolvedAt, status: 'failed', snapshot: null, disconnected: false});
                saveLibraryTransferTask(); renderLibraryTransferTask(); return false;
            }
            if (!snapshot || snapshot.task_id !== taskId
                    || (snapshot.operation !== libraryTransferTask.operation && !(snapshot.operation === 'unknown' && snapshot.status === 'unknown'))
                    || !['awaiting_confirmation', 'queued', 'running', 'committing', 'completed', 'failed', 'interrupted', 'unknown'].includes(snapshot.status)
                    || (snapshot.status === 'awaiting_confirmation' && (snapshot.operation !== 'import' || snapshot.error?.staged_task_id !== taskId))) {
                throw new Error('任务回执格式无效。');
            }
            if (snapshot.status === 'completed' && snapshot.operation === 'import'
                    && (!snapshot.result || !Number.isInteger(snapshot.result.imported_count) || snapshot.result.imported_count < 0
                        || !Number.isInteger(snapshot.result.image_count) || snapshot.result.image_count < 0)) throw new Error('导入结果格式无效。');
            const task = libraryTransferTask;
            task.snapshot = snapshot; task.status = snapshot.status; task.disconnected = false; task.failures = 0;
            document.getElementById('libraryImportRepeatConfirm').checked = false;
            saveLibraryTransferTask(); renderLibraryTransferTask();
            if (snapshot.status === 'completed') {
                if (task.operation === 'import' && libraryTransferRefreshedTask !== taskId) {
                    libraryTransferRefreshedTask = taskId; refreshLibraryTransferViews();
                }
                if (task.operation === 'export' && libraryTransferAutoDownload === taskId) {
                    libraryTransferAutoDownload = ''; document.getElementById('libraryTransferDownload').click();
                }
            }
            return !libraryTransferTerminal.has(snapshot.status) && !['awaiting_confirmation', 'interrupted', 'unknown'].includes(snapshot.status);
        }
        async function pollLibraryTransferTask() {
            if (!libraryTransferTask || libraryTransferTask.resolved_at || libraryTransferPollPending) return;
            const taskId = libraryTransferTask.task_id, generation = libraryTransferGeneration;
            libraryTransferPollPending = true;
            const controller = new AbortController(); libraryTransferPollController = controller;
            const timeout = setTimeout(() => controller.abort(), MathBankTimeouts.QUERY_MS);
            let nextDelay = 0;
            try {
                const response = await fetch('/api/library-transfer/tasks/' + encodeURIComponent(taskId), {signal: controller.signal});
                if (response.status === 404) {
                    if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                    if (libraryTransferTask.status === 'awaiting_confirmation') {
                        finishLibraryImportConfirmation('分享包暂存已失效，请重新选择并上传 ZIP。');
                        return;
                    }
                    libraryTransferTask.status = 'unknown'; libraryTransferTask.snapshot = null; libraryTransferTask.disconnected = true;
                    saveLibraryTransferTask(); renderLibraryTransferTask('未找到原任务回执，导入结果仍需核实。请检查题库或重新连接查询；不会重新上传分享包。');
                    return;
                }
                if (!response.ok) throw await libraryTransferResponseError(response);
                if (applyLibraryTransferSnapshot(await response.json(), taskId, generation)) nextDelay = 1000;
            } catch (error) {
                if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                const task = libraryTransferTask; task.disconnected = true; task.failures = (task.failures || 0) + 1;
                nextDelay = task.failures < 3 ? Math.min(8000, 1000 * Math.pow(2, task.failures)) : 0;
                renderLibraryTransferTask('暂时无法查询原任务：' + (error.name === 'AbortError' ? '连接超时。' : error.message || String(error))
                    + (nextDelay ? ' 正在重新连接，仅查询原任务。' : ' 请点击重新连接。不会重新上传或重复新增。'));
            } finally {
                clearTimeout(timeout);
                if (libraryTransferTaskIsCurrent(taskId, generation)) {
                    libraryTransferPollPending = false; libraryTransferPollController = null;
                    document.getElementById('libraryTransferReconnect').disabled = false;
                    if (nextDelay) libraryTransferPollTimer = setTimeout(pollLibraryTransferTask, nextDelay);
                }
            }
        }
        function reconnectLibraryTransfer() {
            if (!libraryTransferTask || libraryTransferTask.resolved_at || libraryTransferPollPending) return;
            clearTimeout(libraryTransferPollTimer); libraryTransferTask.failures = 0;
            pollLibraryTransferTask();
        }
        function restoreLibraryTransferTask(task = readLibraryTransferTask()) {
            if (!task) return;
            const batch = libraryImportBatch;
            if (batch?.active && batch.active.taskId !== task.task_id) {
                // Another tab took over. Never resubmit the in-flight file on a new ID.
                batch.active.state.textContent = '请核对任务 ' + batch.active.taskId;
                batch.active.file = null;
                batch.active = null;
                batch.running = false;
                batch.failed++;
                updateImportSummary('另一个窗口正在处理任务，后续文件已暂停');
            }
            stopLibraryTransferPolling(); libraryTransferGeneration += 1; libraryTransferAutoDownload = '';
            libraryTransferTask = task;
            if (task.resolved_at || task.submission_rejected) { renderLibraryTransferTask(); return; }
            renderLibraryTransferTask('正在查询上次分享任务的结果，不会重新上传或新增试题。');
            pollLibraryTransferTask();
        }
        function resolveLibraryTransferTask() {
            if (!libraryTransferTask || !['interrupted', 'unknown'].includes(libraryTransferTask.status)) return;
            if (!confirm('请先核实题库中是否已新增这些试题。结束此记录后，再次导入仍会新增包内全部试题。确认已核实并结束？')) return;
            stopLibraryTransferPolling(); libraryTransferGeneration += 1; archiveLibraryTransferTask();
            libraryTransferTask.status = 'failed'; libraryTransferTask.snapshot = null;
            libraryTransferTask.resolved_at = Date.now(); archiveLibraryTransferTask();
            libraryTransferTask.disconnected = false; libraryTransferTask.error = '已由用户核实并结束任务记录。';
            saveLibraryTransferTask(); renderLibraryTransferTask();
        }
        async function withLibraryTransferStart(start) {
            const guarded = async () => {
                const stored = readLibraryTransferTask();
                if (stored && !libraryTransferTerminal.has(stored.status)
                        && (!libraryTransferTask || stored.task_id !== libraryTransferTask.task_id)) {
                    restoreLibraryTransferTask(stored); return;
                }
                if (libraryTransferBusy) return;
                return start();
            };
            if (navigator.locks && typeof navigator.locks.request === 'function') {
                return navigator.locks.request('mathbank-library-transfer-start', {ifAvailable: true}, lock => lock ? guarded() : undefined);
            }
            return guarded();
        }
        function adoptActiveLibraryImport(activeTaskId) {
            if (libraryImportBatch?.active?.taskId === libraryTransferTask.task_id) {
                libraryImportBatch.active.taskId = activeTaskId;
            }
            libraryTransferTask.status = 'failed';
            archiveLibraryTransferTask();
            const active = {...libraryTransferDescriptor(libraryTransferTask), task_id: activeTaskId, status: 'queued'};
            restoreLibraryTransferTask(active); saveLibraryTransferTask();
            renderLibraryTransferTask('同一分享包已在处理中，正在查询原任务。');
        }

        function finishLibraryImportConfirmation(message) {
            Object.assign(libraryTransferTask, {status: 'failed', snapshot: null, disconnected: false,
                submission_rejected: true, error: message});
            saveLibraryTransferTask(); renderLibraryTransferTask(message);
        }

        async function decideLibraryImportConfirmation(accept) {
            if (libraryTransferBusy || libraryTransferTask?.status !== 'awaiting_confirmation') return;
            const taskId = libraryTransferTask.task_id, generation = libraryTransferGeneration;
            libraryTransferTask.submitting = true;
            libraryTransferBusy = 'import'; updateLibraryTransferControls();
            const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), MathBankTimeouts.QUERY_MS);
            try {
                const response = await fetch('/api/library-transfer/tasks/' + encodeURIComponent(taskId) + '/confirm-import',
                    {method: accept ? 'POST' : 'DELETE', signal: controller.signal});
                if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                if (response.status === 204) {
                    libraryTransferTask.skipped = true;
                    finishLibraryImportConfirmation('已跳过当前重复分享包。'); return;
                }
                if (response.ok) {
                    if (applyLibraryTransferSnapshot(await response.json(), taskId, generation)) pollLibraryTransferTask();
                    return;
                }
                const error = await libraryTransferResponseError(response);
                if (error.activeTaskId) { adoptActiveLibraryImport(error.activeTaskId); return; }
                if (response.status === 410 || error.uploadRejected) {
                    finishLibraryImportConfirmation(error.message); return;
                }
                if (response.status === 503) {
                    document.getElementById('libraryImportRepeatConfirm').checked = false;
                    renderLibraryTransferTask(error.message); return;
                }
                throw error;
            } catch (error) {
                if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                libraryTransferTask.disconnected = true;
                renderLibraryTransferTask('正在查询同一次确认的结果。');
                pollLibraryTransferTask();
            } finally {
                clearTimeout(timeout);
                if (libraryTransferTaskIsCurrent(taskId, generation)) libraryTransferTask.submitting = false;
            }
        }

        async function submitLibraryTransferTask(operation, payload, file = null) {
            archiveLibraryTransferTask(); stopLibraryTransferPolling(); libraryTransferGeneration += 1;
            const taskId = newLibraryTransferId(), generation = libraryTransferGeneration;
            libraryTransferTask = {task_id: taskId, operation, status: 'uploading', submitting: true,
                filename: file ? file.name : '', size: file ? file.size : 0, last_modified: file ? file.lastModified : 0};
            if (operation === 'import' && libraryImportBatch?.active) libraryImportBatch.active.taskId = taskId;
            document.getElementById('libraryImportRepeatConfirm').checked = false;
            if (!saveLibraryTransferTask()) {
                libraryTransferTask.status = 'failed'; libraryTransferTask.submitting = false;
                libraryTransferTask.submission_rejected = true;
                libraryTransferTask.error = '任务编号待保存，请核对数据目录的写入权限。';
                renderLibraryTransferTask(); return;
            }
            renderLibraryTransferTask();
            libraryTransferAutoDownload = operation === 'export' ? taskId : '';
            let body, headers;
            if (operation === 'import') {
                body = new FormData(); body.append('file', file); body.append('client_request_id', taskId);
            }
            else { body = JSON.stringify({...payload, client_request_id: taskId}); headers = {'Content-Type': 'application/json'}; }
            const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), MathBankTimeouts.UPLOAD_MS);
            try {
                const response = await fetch('/api/library-transfer/tasks/' + operation, {method: 'POST', body, headers, signal: controller.signal});
                if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                if (!response.ok) {
                    const error = await libraryTransferResponseError(response);
                    if (response.status === 409 && operation === 'import' && error.repeatImport?.staged_task_id === taskId) {
                        applyLibraryTransferSnapshot({task_id: taskId, operation: 'import', status: 'awaiting_confirmation',
                            error: error.repeatImport}, taskId, generation);
                        return;
                    }
                    if (response.status === 409 && operation === 'import' && error.activeTaskId) {
                        adoptActiveLibraryImport(error.activeTaskId);
                        return;
                    }
                    if ((response.status >= 400 && response.status < 500 && response.status !== 409) || response.status === 503 || error.uploadRejected) {
                        libraryTransferTask.status = 'failed'; libraryTransferTask.error = error.message;
                        libraryTransferTask.submission_rejected = true;
                        saveLibraryTransferTask(); renderLibraryTransferTask(); return;
                    }
                    throw error;
                }
                if (applyLibraryTransferSnapshot(await response.json(), taskId, generation)) pollLibraryTransferTask();
            } catch (error) {
                if (!libraryTransferTaskIsCurrent(taskId, generation)) return;
                libraryTransferTask.disconnected = true;
                renderLibraryTransferTask('未收到任务提交回执，正在查询原任务。不会重新上传分享包或重复新增。');
                pollLibraryTransferTask();
            } finally {
                clearTimeout(timeout);
                if (libraryTransferTaskIsCurrent(taskId, generation)) libraryTransferTask.submitting = false;
            }
        }
        async function exportLibraryTransfer() {
            if (libraryTransferBusy || libraryImportBatch?.running || libraryExportSelection.selecting || libraryTransferTask?.status === 'awaiting_confirmation') return;
            return withLibraryTransferStart(async () => {
                const state = libraryExportSelection, questionIds = Array.from(state.ids);
                if (!questionIds.length || state.missing.size) {
                    setLibraryTransferStatus(state.missing.size ? '请先移除已确认删除的试题，再导出。' : '请先勾选要导出的试题。', 'error'); return;
                }
                state.intent += 1; libraryTransferBusy = 'export'; updateLibraryTransferControls();
                setLibraryTransferStatus('正在核验已勾选试题，请稍候。', 'busy');
                let submitted = false;
                const checkController = new AbortController(), checkTimeout = setTimeout(() => checkController.abort(), MathBankTimeouts.QUERY_MS);
                try {
                    const checkResponse = await fetch('/api/library-transfer/preview', {
                        method: 'POST', headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({question_ids: questionIds, page: 1, page_size: 10}), signal: checkController.signal
                    });
                    if (!checkResponse.ok) throw await libraryTransferResponseError(checkResponse);
                    const checked = validateLibraryExportPreview(await checkResponse.json());
                    if (checked.missing_ids.length) {
                        state.missing = new Set(checked.missing_ids.filter(id => state.ids.has(id)));
                        setLibraryTransferStatus('部分已选试题已被删除，导出已暂停。请检查提示并移除这些试题。', 'error'); return;
                    }
                    submitted = true; await submitLibraryTransferTask('export', {question_ids: questionIds});
                } catch (error) {
                    setLibraryTransferStatus('导出失败：' + (error.name === 'AbortError' ? '已选试题核验超时，尚未创建导出任务，请重试。' : error.message || String(error)), 'error');
                } finally {
                    clearTimeout(checkTimeout);
                    if (!submitted) { libraryTransferBusy = ''; updateLibraryTransferControls(); }
                }
            });
        }

        function refreshLibraryTransferViews() {
            // Refresh read views without changing editor sessions, drafts, filters
            // or the paper cart. Stats are fetched afresh when their dialog opens.
            globalStatsData = null;
            const refreshes = [
                () => loadLibraryExportPage(),
                () => {
                    if (typeof loadQuestions === 'function' && (typeof activeSidebarTab === 'undefined' || activeSidebarTab === 'bank')) {
                        return loadQuestions();
                    }
                },
                () => prepareLibraryExportFilters(true),
                () => { if (typeof window.loadDashboardData === 'function') return window.loadDashboardData(); },
                () => {
                    if (document.body.dataset.workspace === 'paper'
                            && typeof window.renderPaperWorkspace === 'function') return window.renderPaperWorkspace();
                }
            ];
            refreshes.forEach(refresh => {
                Promise.resolve().then(refresh).catch(error => console.warn('导入已完成，部分视图刷新失败', error));
            });
            window.dispatchEvent(new Event('mathbank-question-mutated'));
        }

        async function startNextLibraryImport(batch) {
            if (batch !== libraryImportBatch || !batch.running || batch.active || !batch.waiting) return;
            let started = false;
            try {
                await withLibraryTransferStart(async () => {
                    if (batch !== libraryImportBatch || !batch.running || libraryTransferTask?.status === 'awaiting_confirmation') return;
                    while (!batch.rows[batch.index].file) batch.index++;
                    const row = batch.rows[batch.index++];
                    batch.active = row;
                    batch.waiting--;
                    started = true;
                    updateImportSummary();
                    await submitLibraryTransferTask('import', null, row.file);
                });
            } finally {
                if (!started && batch === libraryImportBatch) {
                    batch.running = false;
                    updateImportSummary('其他任务处理中，稍后可继续导入');
                    updateLibraryTransferControls();
                }
            }
        }
        function importLibraryTransfer() {
            const batch = libraryImportBatch;
            if (!batch?.waiting || batch.running || libraryTransferBusy || libraryTransferTask?.status === 'awaiting_confirmation') return;
            batch.running = true;
            libraryExportSelection.intent += 1;
            updateLibraryTransferControls();
            return startNextLibraryImport(batch);
        }
        document.addEventListener('DOMContentLoaded', () => restoreLibraryTransferTask());
        window.addEventListener('biobank-preference', event => {
            if (![libraryTransferStorageKey, libraryTransferReceiptKey].includes(event.detail) || (libraryTransferTask && libraryTransferTask.submitting)) return;
            const task = readLibraryTransferTask();
            if (!task) return;
            if (!libraryTransferTask || task.task_id !== libraryTransferTask.task_id
                    || task.status !== libraryTransferTask.status || task.resolved_at !== libraryTransferTask.resolved_at) restoreLibraryTransferTask(task);
        });

        window.openBankTransfer = function (ids=[], resume=false) {
            const state=libraryExportSelection;
            if (ids.length && !libraryTransferBusy && !libraryImportBatch?.running) {
                state.intent++;state.revision++;
                state.ids=new Set(ids);
                state.page=1;state.view='selected';state.missing.clear();
            }
            switchLibraryTransferPane('export');
            if (resume && !ids.length && state.ready) return;
            populateLibraryExportLocations();
            if (document.getElementById('libraryExportMoreFilters').open) prepareLibraryExportFilters();
            return loadLibraryExportPage();
        };

        function formatChineseDate(isoStr) {
            if (!isoStr) return '未知时间';
            try {
                const date = new Date(isoStr);
                if (isNaN(date.getTime())) return '未知时间';
                const y = date.getFullYear();
                const m = String(date.getMonth() + 1).padStart(2, '0');
                const d = String(date.getDate()).padStart(2, '0');
                const h = String(date.getHours()).padStart(2, '0');
                const min = String(date.getMinutes()).padStart(2, '0');
                return `${y}年${m}月${d}日 ${h}时${min}分`;
            } catch (e) {
                return '未知时间';
            }
        }

        // Helper string mappings
        function getDifficultyColor(val) {
            if (['easy', 'medium', 'hard', 'expert', 'unrated'].includes(val)) return 'level-badge level-' + val;
            if (!val) return 'text-slate-600 bg-slate-100 border border-slate-200/60';
            if (systemMetadata && Array.isArray(systemMetadata.difficulties) && systemMetadata.difficulties.length > 0) {
                const found = systemMetadata.difficulties.find(d => d.value === val);
                if (found && found.color) {
                    return MathBankSafe.safeClassList(found.color, 'text-slate-600 bg-slate-100 border border-slate-200/60');
                }
            }
            if (val === 'easy_error') return 'text-green-600 bg-green-50 border border-green-200/60';
            if (val === 'normal') return 'text-blue-600 bg-blue-50 border border-blue-200/60';
            if (val === 'challenge') return 'text-red-600 bg-red-50 border border-red-200/60';
            if (val === 'qiangji') return 'text-purple-600 bg-purple-50 border border-purple-200/60';
            return 'text-slate-600 bg-slate-100 border border-slate-200/60';
        }
        window.getDifficultyColor = getDifficultyColor;

        function getEstimatedDifficultyText(level) {
            const labels = {easy: '简单', medium: '中等', hard: '困难', expert: '极难', unrated: '待评估'};
            return Object.hasOwn(labels, level) ? labels[level] : labels.unrated;
        }

        function getDifficultyBadge(diff, {estimated = false} = {}) {
            if (estimated) {
                return `<span class="text-[9px] font-bold ${getDifficultyColor(diff)} px-1.5 py-0.5 rounded">${getEstimatedDifficultyText(diff)}</span>`;
            }
            if (!systemMetadata || !systemMetadata.difficulties || systemMetadata.difficulties.length === 0) {
                if (diff === 'easy_error') return '<span class="text-[9px] font-bold text-green-600 bg-green-50 px-1.5 py-0.5 rounded">易错</span>';
                if (diff === 'normal') return '<span class="text-[9px] font-bold text-blue-600 bg-blue-50 px-1.5 py-0.5 rounded">常规</span>';
                if (diff === 'challenge') return '<span class="text-[9px] font-bold text-red-600 bg-red-50 px-1.5 py-0.5 rounded">挑战</span>';
                if (diff === 'qiangji') return '<span class="text-[9px] font-bold text-purple-600 bg-purple-50 px-1.5 py-0.5 rounded">强基</span>';
                return '<span class="text-[9px] font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">未定</span>';
            }
            const found = systemMetadata.difficulties.find(d => d.value === diff);
            if (found) {
                // Strip emojis (symbols) from label to keep badge clean and neat
                const cleanLabel = String(found.label || '').replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD00-\uDFFF]/g, '').trim();
                const colorClass = getDifficultyColor(diff);
                return `<span class="text-[9px] font-bold ${colorClass} px-1.5 py-0.5 rounded">${MathBankSafe.escapeText(cleanLabel)}</span>`;
            }
            return `<span class="text-[9px] font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded">${MathBankSafe.escapeText(diff)}</span>`;
        }

        function getTypeText(type) {
            if (!systemMetadata || !systemMetadata.question_types || systemMetadata.question_types.length === 0) {
                if (type === 'single_choice') return '单选题';
                if (type === 'multi_choice') return '多选题';
                if (type === 'mtf') return 'MTF（逐项判断）';
                if (type === 'fill_in_blank') return '填空题';
                if (type === 'detailed_answer') return '解答题';
                if (type === 'experimental') return '实验题';
                return '试题';
            }
            const found = systemMetadata.question_types.find(t => t.value === type);
            return found ? found.label : type;
        }

        function getDifficultyText(val) {
            if (!systemMetadata || !systemMetadata.difficulties || systemMetadata.difficulties.length === 0) {
                if (val === 'easy_error') return '易错题';
                if (val === 'normal') return '常规题';
                if (val === 'challenge') return '挑战题';
                if (val === 'qiangji') return '强基题';
                return '未定';
            }
            const found = systemMetadata.difficulties.find(d => d.value === val);
            return found ? found.label : val;
        }

        // Tab Switching for 3-in-1 workflow
        function escapeRegExp(string) {
            return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }

        // Global Theme Color and Dark Mode Management
        window.changeTheme = function(themeName, save = true) {
            themeName = window.BioColor.apply(themeName);

            // Update dropdown UI (Dot, Text, Checkmarks)
            const nameSpan = document.getElementById('currentThemeName');
            if (nameSpan) nameSpan.textContent = getThemeChineseName(themeName);
            
            // Update check marks
            const themesOnly = [...BioColor.presets, "custom"];
            themesOnly.forEach(t => {
                const check = document.getElementById(`check-${t}`);
                if (check) {
                    const option = check.closest('button');
                    const selected = t === themeName || (t === 'custom' && BioColor.isSeed(themeName));
                    option?.setAttribute('role','menuitemradio');
                    option?.setAttribute('aria-checked',String(selected));
                    option?.setAttribute('aria-pressed',String(selected));
                    check.setAttribute('aria-hidden','true');
                    if (selected) {
                        check.classList.remove('hidden');
                    } else {
                        check.classList.add('hidden');
                    }
                }
            });
            
            if (save) {
                BioPreferences.setItem('theme-color', themeName);
                if (typeof showToast === 'function') {
                    showToast(`已切换至 ${getThemeChineseName(themeName)} 配色`);
                }
            }
        };

        // Dropdown toggle logic
        window.toggleThemeDropdown = function(event) {
            event.stopPropagation();
            const menu = document.getElementById('themeDropdownMenu');
            const arrow = document.getElementById('themeDropdownArrow');
            if (!menu) return;
            
            const isOpen = !menu.classList.contains('pointer-events-none');
            if (isOpen) {
                closeThemeDropdown();
            } else {
                menu.inert = false;
                menu.classList.remove('scale-90', 'opacity-0', 'pointer-events-none');
                menu.classList.add('scale-100', 'opacity-100');
                const themeDropdownButton = document.getElementById('themeDropdownBtn');
                if (themeDropdownButton) themeDropdownButton.setAttribute('aria-expanded', 'true');
                if (arrow) arrow.classList.add('rotate-180');
                
                // Add click listener to close when clicking outside
                document.addEventListener('click', closeThemeDropdownOnce);
                if (event.detail === 0) menu.querySelector('[aria-checked=true]')?.focus();
            }
        };
        
        function closeThemeDropdown() {
            const menu = document.getElementById('themeDropdownMenu');
            const arrow = document.getElementById('themeDropdownArrow');
            if (!menu) return;
            const themeDropdownButton = document.getElementById('themeDropdownBtn');
            if (menu.contains(document.activeElement)) themeDropdownButton?.focus({preventScroll: true});
            menu.inert = true;
            menu.classList.add('scale-90', 'opacity-0', 'pointer-events-none');
            menu.classList.remove('scale-100', 'opacity-100');
            if (themeDropdownButton) themeDropdownButton.setAttribute('aria-expanded', 'false');
            if (arrow) arrow.classList.remove('rotate-180');
            document.removeEventListener('click', closeThemeDropdownOnce);
        }
        
        function closeThemeDropdownOnce() {
            closeThemeDropdown();
        }

        document.getElementById('themeDropdownContainer')?.addEventListener('keydown', event => {
            const list = document.getElementById('themeDropdownMenu');
            if (!list.inert && ['ArrowUp','ArrowDown','Home','End'].includes(event.key)) {
                event.preventDefault();
                const items = Array.from(list.querySelectorAll('button'));
                const index = items.indexOf(document.activeElement);
                const i = event.key === 'Home' ? 0 : event.key === 'End' ? items.length-1 :
                    (index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
                items[i]?.focus();
            }
            if (event.key === 'Escape' && !list.inert) {
                event.preventDefault();
                closeThemeDropdown();
            }
        });

        window.selectTheme = function(themeName) {
            closeThemeDropdown();
            if (themeName === 'custom') window.BioPalette.open();
            else window.changeTheme(themeName);
        };

        window.toggleDarkMode = function() {
            const isDark = document.documentElement.classList.toggle('dark');
            document.body.classList.toggle('dark', isDark);
            
            BioPreferences.setItem('dark-mode', isDark);
            updateDarkModeIcon(isDark);
            
            if (typeof showToast === 'function') {
                showToast(isDark ? '已切换至夜间模式' : '已切换至日间模式');
            }
        };

        function getThemeChineseName(themeName) {
            const names = {
                'obsidian': '曜石黑',
                'violet': '罗兰紫',
                'emerald': '翡翠绿',
                'ocean': '深海蓝',
                'amber': '琥珀橙',
                'crimson': '玫瑰红'
            };
            return names[themeName] || '自定义';
        }

        function updateDarkModeIcon(isDark) {
            const btn = document.getElementById('darkModeBtn');
            if (btn) {
                btn.innerHTML = isDark 
                    ? '<i class="fa-solid fa-sun text-xs text-amber-500"></i>' 
                    : '<i class="fa-solid fa-moon text-xs"></i>';
                btn.title = isDark ? '切换亮色模式' : '切换夜间模式';
                btn.setAttribute('aria-label',btn.title);
            }
        }

        function initTheme() {
            const savedTheme = BioPreferences.getItem('theme-color') || 'emerald';
            const savedDarkMode = BioPreferences.getItem('dark-mode') === 'true';
            
            // Apply saved theme color without triggering toast
            window.changeTheme(savedTheme, false);
            
            // Apply saved dark mode status
            if (savedDarkMode) {
                document.documentElement.classList.add('dark');
                document.body.classList.add('dark');
                updateDarkModeIcon(true);
            } else {
                document.documentElement.classList.remove('dark');
                document.body.classList.remove('dark');
                updateDarkModeIcon(false);
            }
        }

        document.addEventListener('DOMContentLoaded', () => {
            loadCategories();
        }, { once: true });

        document.addEventListener('DOMContentLoaded', initTheme, {once: true});

        /**
         * =========================================================================
         * 全局极速自定义 Tooltip 悬浮提示系统 (Global Fast Tooltip System)
         * =========================================================================
         * 自动接管带有 title 或 data-tooltip 的元素；组卷来源使用可换行的提示样式：
         * 1. 移入按钮稳定停顿 0.5 秒 (500ms) 后平滑浮现提示文字。
         * 2. 移出目标立即隐藏；组卷来源可移入气泡继续阅读。
         * 3. 滑入新按钮重新独立计时 0.5 秒，鼠标快速扫过不闪烁。
         * 4. 自动移除原生 title 属性暂存至 dataset.tooltip，防止 2 秒后原生浏览器气泡重叠打架。
         * 5. 智能自适应视口边缘碰撞与上下翻转，点击、滚动与按键时即刻淡出隐藏。
         */
        (function initGlobalFastTooltip() {
            let tooltipEl = null;
            let showTimer = null;
            let activeTarget = null;
            const SHOW_DELAY = 500; // 首次悬停停顿 0.5 秒 (500ms) 后显示
            const OFFSET_Y = 6;     // 与目标元素的垂直微间距

            function ensureTooltipElement() {
                if (!tooltipEl) {
                    tooltipEl = document.createElement('div');
                    tooltipEl.className = 'global-tooltip';
                    tooltipEl.setAttribute('role', 'tooltip');
                    tooltipEl.setAttribute('aria-hidden', 'true');
                    tooltipEl.addEventListener('mouseleave', (event) => {
                        if (activeTarget && !activeTarget.contains(event.relatedTarget)) hideImmediately();
                    });
                    document.body.appendChild(tooltipEl);
                }
                return tooltipEl;
            }

            function getTooltipText(element) {
                if (!element || element.nodeType !== 1) return '';
                // 1. 优先读取已缓存或声明的 data-tooltip
                if (element.dataset && element.dataset.tooltip) {
                    return element.dataset.tooltip.trim();
                }
                // 2. 自动捕获原生 title 并抹除原生属性以防原生 2s 延迟黑框弹出
                if (element.hasAttribute('title')) {
                    const rawTitle = element.getAttribute('title') || '';
                    if (rawTitle.trim()) {
                        element.dataset.tooltip = rawTitle.trim();
                        element.removeAttribute('title');
                        return rawTitle.trim();
                    }
                }
                return '';
            }

            function positionTooltip(target, el) {
                const rect = target.getBoundingClientRect();
                if (rect.width === 0 && rect.height === 0) return;

                // 强制测量当前 tooltip 尺寸
                el.style.left = '0px';
                el.style.top = '0px';
                const tipWidth = el.offsetWidth || 100;
                const tipHeight = el.offsetHeight || 28;
                const viewportWidth = window.innerWidth;
                const viewportHeight = window.innerHeight;
                // 来源气泡与来源行贴合，鼠标可直接移进去阅读和滚动。
                const offset = el.classList.contains('is-paper-source') ? 0 : OFFSET_Y;

                // 水平居中计算并进行安全边缘 Clamp (左右保留 8px 安全边距)
                let left = rect.left + (rect.width - tipWidth) / 2;
                left = Math.max(8, Math.min(left, viewportWidth - tipWidth - 8));

                // 垂直定位计算：优先放置在下方，若下方空间不足则放置在上方
                let top = rect.bottom + offset;
                if (top + tipHeight > viewportHeight - 8) {
                    top = rect.top - tipHeight - offset;
                }
                top = Math.max(8, Math.min(top, viewportHeight - tipHeight - 8));

                el.style.left = Math.round(left) + 'px';
                el.style.top = Math.round(top) + 'px';
            }

            function hideImmediately() {
                if (showTimer) {
                    clearTimeout(showTimer);
                    showTimer = null;
                }
                if (tooltipEl) {
                    tooltipEl.classList.remove('is-visible');
                    tooltipEl.setAttribute('aria-hidden', 'true');
                }
                activeTarget = null;
            }

            function scheduleShow(target, text) {
                hideImmediately();
                activeTarget = target;
                showTimer = setTimeout(() => {
                    if (!target || !target.isConnected || activeTarget !== target) return;
                    const el = ensureTooltipElement();
                    el.classList.toggle('is-paper-source', target.dataset.tooltipVariant === 'paper-source');
                    el.textContent = text;
                    el.scrollTop = 0;
                    positionTooltip(target, el);
                    el.classList.add('is-visible');
                    el.setAttribute('aria-hidden', 'false');
                }, SHOW_DELAY);
            }

            // 全局捕获 mouseover 事件代理
            document.addEventListener('mouseover', (e) => {
                if (e.target.closest?.('[data-viz]')) {
                    hideImmediately();
                    return;
                }
                const target = e.target && e.target.closest ? e.target.closest('[title], [data-tooltip]') : null;
                if (!target) {
                    if (activeTarget && !e.target.closest('.global-tooltip')) {
                        hideImmediately();
                    }
                    return;
                }

                const text = getTooltipText(target);
                if (!text) {
                    hideImmediately();
                    return;
                }

                if (activeTarget === target) {
                    return;
                }

                scheduleShow(target, text);
            }, true);

            // 鼠标移出目标：立即瞬间隐藏，绝不滞留
            document.addEventListener('mouseout', (e) => {
                const target = e.target && e.target.closest ? e.target.closest('[title], [data-tooltip]') : null;
                if (target && target === activeTarget) {
                    if (!target.contains(e.relatedTarget) && !tooltipEl?.contains(e.relatedTarget)) {
                        hideImmediately();
                    }
                }
            }, true);

            // 在气泡外点击、触控或滚动时立即隐藏。
            ['mousedown', 'pointerdown', 'touchstart', 'wheel', 'scroll'].forEach((evtName) => {
                window.addEventListener(evtName, (event) => {
                    if (event.target instanceof Node && tooltipEl?.contains(event.target)) return;
                    hideImmediately();
                }, { passive: true, capture: true });
            });

            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') hideImmediately();
            });

            window.addEventListener('blur', hideImmediately);
        })();
