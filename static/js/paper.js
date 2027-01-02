/**
 * paper.js - 生物竞赛组卷系统 (Paper Studio)
 * 纯 Vanilla JS + 渐进式级联架构
 * 严禁使用正则后行断言 (?<!...) 和 (?<=...)
 */

(function () {
    'use strict';

    // Local Storage Keys
    const STORAGE_KEY_CART = 'mathbank_paper_cart';
    const STORAGE_KEY_META = 'mathbank_paper_meta';
    const PAPER_STREAM_PAGE_SIZE = 15;
    // Transient marks follow question IDs across pages of the current draft.
    const paperRemovalIds = new Set();
    const PAPER_QUESTION_CACHE_LIMIT = 120;
    const A4_PAGE = Object.freeze({ width: 794, height: 1123, margin: 76 });
    const CHINESE_FONTS = [
        ['SimSun', '宋体'], ['方正小标宋_GBK', '方正小标宋_GBK'],
        ['Noto Sans SC', 'Noto Sans SC'], ['Noto Serif SC', 'Noto Serif SC']
    ];
    const LATIN_FONTS = ['Times New Roman', 'Noto Sans', 'Noto Serif'].map(name => [name, name]);
    const MATH_FONTS = ['Cambria Math', 'Noto Sans Math'].map(name => [name, name]);
    const PAPER_FONTS = { title_font: CHINESE_FONTS, body_font: CHINESE_FONTS, latin_font: LATIN_FONTS, math_font: MATH_FONTS };

    function defaultPaperLayout(type) {
        const quiz = type === 'quiz';
        return {
            secret_text: quiz ? '' : '绝密★启用前',
            subject_text: '',
            summary_text: quiz ? '' : '本卷共 {pages} 页，{count} 题，满分 {score} 分。考试时间 120 分钟。',
            notice_text: quiz ? '{rule}' : '请填写姓名和考号。{rule}',
            body_font: 'SimSun',
            title_font: '方正小标宋_GBK',
            title_bold: false,
            latin_font: 'Times New Roman',
            math_font: 'Cambria Math'
        };
    }

    function readPaperLayout(meta) {
        const defaults = defaultPaperLayout(meta.paper_type);
        for (const key of Object.keys(defaults)) {
            const value = meta.layout?.[key];
            if (key === 'title_bold') {
                defaults.title_bold = value === true;
                continue;
            }
            if (typeof value !== 'string') continue;
            if (PAPER_FONTS[key] && !PAPER_FONTS[key].some(([name]) => value === name)) continue;
            defaults[key] = key === 'notice_text' && value === '请填写姓名和考号，按题目要求作答。'
                ? '请填写姓名和考号。{rule}' : value;
        }
        return defaults;
    }
    window.PaperLayoutDefaults = {fonts:PAPER_FONTS,defaults:defaultPaperLayout,read:readPaperLayout};
    const paperQuestionCacheAccess = new Map();

    // Global Store State
    window.PaperStore = {
        cart: [], // Array of { id: number, score: number }
        meta: {
            title: '生物学竞赛练习卷',
            subtitle: '',
            paper_type: 'exam',
            section_order: [],
            solution_space_default: '7.0',
            show_notice: true,
            show_secret: false,
            include_explanations: false,
            layout: defaultPaperLayout('exam')
        },
        filters: {
            compulsory: '',
            chapter: '',
            knowledge: '',
            sub_knowledge: [],
            sub_knowledge_mode: 'any',
            question_type: '',
            difficulty: '',
            keyword: '',
            knowledge_point_codes: [],
            knowledge_point_mode: 'any',
            knowledge_point_role: 'main',
            knowledge_point_status: 'all',
            knowledge_point_unlabeled: false,
            tab: 'all' // 'all' or 'selected'
        },
        isFilterCollapsed: true,
        keywordRules: [],
        bankQuestions: [], // Current server-paginated question bank page
        streamPagination: {
            all: { page: 1, total: null, totalPages: 1, loading: false, error: '', retryPage: 1 },
            selected: { page: 1 }
        },
        cartQuestionLoad: {
            loading: false,
            error: '',
            missingIds: [],
            confirmedMissingIds: [],
            failedIds: []
        },
        questionsMap: {}, // qid -> Question Object
        answerCache: Object.create(null), // qid -> full answer_markdown, loaded on demand
        expandedAnswerIds: new Set(),
        answerLoadingIds: new Set(),
        answerErrors: Object.create(null),
        get activeWorkspace() { return document.body.dataset.workspace || 'dashboard'; }
    };

    // Bound complete off-cart questions and answer objects across long paging sessions.
    // The visible page, selected paper and in-flight edits always retain their objects.
    window.prunePaperQuestionCache = function () {
        const store = window.PaperStore;
        const cartIds = new Set(store.cart.map(item => Number(item.id)));
        const protectedIds = new Set(store.bankQuestions.map(question => Number(question.id)));
        store.answerLoadingIds.forEach(qid => protectedIds.add(Number(qid)));
        if (window.EditorState && window.EditorState.questionId) protectedIds.add(Number(window.EditorState.questionId));
        Object.keys(store.questionsMap).forEach(key => {
            const qid = Number(key);
            if (typeof window.hasPendingFigureLayoutWrite === 'function' && window.hasPendingFigureLayoutWrite(qid)) {
                protectedIds.add(qid);
            }
            if (!paperQuestionCacheAccess.has(qid)) paperQuestionCacheAccess.set(qid, true);
        });
        store.bankQuestions.forEach(question => {
            const qid = Number(question.id);
            paperQuestionCacheAccess.delete(qid);
            paperQuestionCacheAccess.set(qid, true);
        });
        let count = Object.keys(store.questionsMap).filter(key => !cartIds.has(Number(key))).length;
        for (const qid of paperQuestionCacheAccess.keys()) {
            if (!store.questionsMap[qid]) {
                paperQuestionCacheAccess.delete(qid);
                continue;
            }
            if (count <= PAPER_QUESTION_CACHE_LIMIT) continue;
            if (cartIds.has(qid) || protectedIds.has(qid)) continue;
            delete store.questionsMap[qid];
            delete store.answerCache[qid];
            delete store.answerErrors[qid];
            store.expandedAnswerIds.delete(qid);
            paperQuestionCacheAccess.delete(qid);
            count -= 1;
        }
    };

    window.applyPaperPreviewZoom = applyPaperPreviewZoom;

    // Load the cart and layout from the active library
    // Ordered IDs and fallback scores only. Stems and figures stay in the existing paged cache.
    const groupMembers = new Map();
    const memberIds = id => groupMembers.get(+id)?.map(item => item.id) ?? [+id];
    window.paperGroupSize = id => groupMembers.get(+id)?.length ?? 1;
    window.paperMemberIds = memberIds;

    function wholeGroups(items) {
        const explicit = new Map(items.map(item => [Number(item.id), item]));
        const seen = new Set(), result = [];
        for (const item of items) {
            const group = groupMembers.get(Number(item.id));
            if (!group) result.push(item);
            else if (!seen.has(group)) {
                seen.add(group);
                for (const member of group) result.push(explicit.get(member.id) ?? {...member});
            }
        }
        return result;
    }
    window.setPaperGroups = blocks => {
        if (!Array.isArray(blocks)) return;
        groupMembers.clear();
        for (const block of blocks) {
            const members = block.map(([id,score]) => ({id,score}));
            for (const {id} of members) groupMembers.set(id, members);
        }
        const store = window.PaperStore;
        if (!store.cart.length || !groupMembers.size) return;
        const items = wholeGroups(store.cart);
        if (items.length === store.cart.length && items.every((item, i) => item === store.cart[i])) return;
        store.cart = items;
        saveCartToStorage();
        refreshPaperCartAfterChange();
    };
    let refreshIndex = 0;
    window.refreshPaperGroups = async () => {
        const ticket = ++refreshIndex;
        const response = await fetch('/api/config/metadata', {cache: 'no-store'});
        if (!response.ok) throw Error('请刷新题组目录');
        const meta = await response.json();
        if (ticket === refreshIndex) window.setPaperGroups(meta.paper_groups);
    };

    function loadStateFromStorage() {
        paperRemovalIds.clear();
        try {
            const rawCart = BioPreferences.getItem(STORAGE_KEY_CART);
            if (rawCart) {
                window.PaperStore.cart = wholeGroups(JSON.parse(rawCart));
            }
        } catch (e) {
            window.PaperStore.cart = [];
        }

        try {
            const rawMeta = BioPreferences.getItem(STORAGE_KEY_META);
            if (rawMeta) {
                const saved = JSON.parse(rawMeta);
                window.PaperStore.meta = { ...window.PaperStore.meta, ...saved, layout: readPaperLayout(saved) };
            }
        } catch (e) { }

    }

    window.addEventListener?.('biobank-preference', ({detail}) => {
        if(detail===STORAGE_KEY_CART || detail===STORAGE_KEY_META){
            if(detail===STORAGE_KEY_CART && !BioPreferences.getItem(STORAGE_KEY_CART))window.PaperStore.cart=[];
            loadStateFromStorage();
            updateCartBadges();
            updateRemovalControls();
        }
    });

    function saveCartToStorage() {
        try {
            if (window.PaperStore.cart.length === 0) {
                BioPreferences.removeItem(STORAGE_KEY_CART);
            } else {
                BioPreferences.setItem(STORAGE_KEY_CART, JSON.stringify(window.PaperStore.cart));
            }
        } catch (e) { }
        const loadState = window.PaperStore.cartQuestionLoad;
        if (loadState) {
            const cartIds = new Set(window.PaperStore.cart
                .map(item => parseInt(item.id, 10))
                .filter(qid => qid > 0));
            for (const id of paperRemovalIds) if (!cartIds.has(id)) paperRemovalIds.delete(id);
            const missingIds = getMissingCartQuestionIds();
            loadState.missingIds = missingIds;
            loadState.confirmedMissingIds = (loadState.confirmedMissingIds || [])
                .map(qid => parseInt(qid, 10))
                .filter(qid => cartIds.has(qid));
            loadState.failedIds = (loadState.failedIds || [])
                .map(qid => parseInt(qid, 10))
                .filter(qid => cartIds.has(qid));
            if (missingIds.length === 0
                    && loadState.confirmedMissingIds.length === 0
                    && loadState.failedIds.length === 0) {
                loadState.error = '';
                if (!cartQuestionsLoadPromise) loadState.loading = false;
            } else if (loadState.confirmedMissingIds.length > 0
                    || loadState.failedIds.length > 0) {
                loadState.error = buildCartQuestionLoadError(
                    loadState.confirmedMissingIds,
                    loadState.failedIds
                );
            }
        }
        updateCartBadges();
        if (typeof window.prunePaperQuestionCache === 'function') window.prunePaperQuestionCache();
    }

    function saveMetaToStorage() {
        try {
            BioPreferences.setItem(STORAGE_KEY_META, JSON.stringify(window.PaperStore.meta));
        } catch (e) { }
    }

    function getQuestionFigAlign(q, paperType = window.PaperStore.meta.paper_type) {
        const defaultAlign = paperType === 'quiz' ? 'bottom_right' : 'right';
        if (!q) return defaultAlign;
        if (q.custom_figure_align) return q.custom_figure_align;
        if (q.figure_align_custom && ['right', 'bottom_left', 'center', 'bottom_right'].includes(q.figure_align)) {
            return q.figure_align;
        }
        if (q.figure_align && q.figure_align !== 'right') return q.figure_align;
        return defaultAlign;
    }

    function hasCachedPaperAnswer(qid) {
        return Object.prototype.hasOwnProperty.call(window.PaperStore.answerCache, qid);
    }

    function seedPaperAnswerCache(q) {
        if (!q || !q.id || typeof q.answer_markdown !== 'string') return;
        window.PaperStore.answerCache[q.id] = q.answer_markdown;
        q.has_answer = Boolean(q.answer_markdown.trim());
    }

    let paperAnswerRevision = 0;
    function getPaperReferenceRefreshIds() {
        const ids = new Set(window.PaperStore.expandedAnswerIds);
        if (window.PaperStore.activeWorkspace === 'paper') {
            const visible = window.PaperStore.bankQuestions.concat(window.PaperStore.cart
                .map(item => window.PaperStore.questionsMap[item.id]).filter(Boolean));
            visible.forEach(question => {
                if ((question.question_references || []).some(item => item.field === 'content')) ids.add(question.id);
            });
        }
        return ids;
    }
    function refreshExpandedPaperReferences() {
        paperAnswerRevision += 1;
        Array.from(getPaperReferenceRefreshIds()).forEach(qid => loadPaperQuestionAnswer(qid, true));
    }
    window.addEventListener('focus', refreshExpandedPaperReferences);
    window.addEventListener('mathbank-question-mutated', refreshExpandedPaperReferences);

    async function loadPaperQuestionAnswer(qid, refresh = false) {
        qid = parseInt(qid, 10);
        if (!qid) return;
        if (window.PaperStore.answerLoadingIds.has(qid)) {
            updatePaperQuestionAnswer(qid);
            return;
        }

        const q = window.PaperStore.questionsMap[qid];
        if (q) seedPaperAnswerCache(q);
        if (hasCachedPaperAnswer(qid) && !refresh) {
            updatePaperQuestionAnswer(qid);
            return;
        }

        window.PaperStore.answerLoadingIds.add(qid);
        const requestRevision = paperAnswerRevision;
        delete window.PaperStore.answerErrors[qid];
        updatePaperQuestionAnswer(qid);

        try {
            const response = await fetch(`/api/questions/${qid}`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const detail = await response.json();
            if (requestRevision !== paperAnswerRevision
                    || (detail.id != null && Number(detail.id) !== qid)) return;
            const answer = typeof detail.answer_markdown === 'string'
                ? detail.answer_markdown
                : '';
            window.PaperStore.answerCache[qid] = answer;
            const currentQuestion = window.PaperStore.questionsMap[qid];
            if (currentQuestion) {
                const oldContentReferences = JSON.stringify((currentQuestion.question_references || [])
                    .filter(item => item.field === 'content'));
                currentQuestion.answer_markdown = answer;
                currentQuestion.question_references = Array.isArray(detail.question_references)
                    ? detail.question_references : [];
                if (typeof detail.content === 'string' && detail.content !== currentQuestion.content) {
                    // A reference refresh cannot overwrite the visible stem.
                    currentQuestion.question_references = currentQuestion.question_references
                        .filter(item => item.field !== 'content');
                }
                currentQuestion.has_answer = Boolean(answer.trim());
                if (oldContentReferences !== JSON.stringify(currentQuestion.question_references.filter(item => item.field === 'content'))) {
                    refreshPaperQuestionReferenceStem(currentQuestion);
                }
            }
        } catch (error) {
            console.error('Load paper question answer error:', error);
            window.PaperStore.answerErrors[qid] = '答案加载失败，请重试。';
        } finally {
            window.PaperStore.answerLoadingIds.delete(qid);
            updatePaperQuestionAnswer(qid);
            if (typeof window.prunePaperQuestionCache === 'function') window.prunePaperQuestionCache();
            if (requestRevision !== paperAnswerRevision && getPaperReferenceRefreshIds().has(qid)) {
                loadPaperQuestionAnswer(qid, true);
            }
        }
    }

    window.togglePaperQuestionAnswer = function (qid) {
        qid = parseInt(qid, 10);
        if (!qid) return;
        if (window.PaperStore.expandedAnswerIds.has(qid)) {
            window.PaperStore.expandedAnswerIds.delete(qid);
            updatePaperQuestionAnswer(qid);
            return;
        }

        window.PaperStore.expandedAnswerIds.add(qid);
        const question = window.PaperStore.questionsMap[qid];
        const references = question && question.question_references;
        loadPaperQuestionAnswer(qid, !Array.isArray(references) || references.length > 0);
    };

    window.retryPaperQuestionAnswer = function (qid) {
        qid = parseInt(qid, 10);
        if (!qid) return;
        delete window.PaperStore.answerErrors[qid];
        delete window.PaperStore.answerCache[qid];
        loadPaperQuestionAnswer(qid);
    };

    window.collapseAllPaperAnswers = function () {
        const expandedIds = Array.from(window.PaperStore.expandedAnswerIds);
        window.PaperStore.expandedAnswerIds.clear();
        expandedIds.forEach(updatePaperQuestionAnswer);
    };

    // Public Cart Helper Functions
    window.isInCart = function (qid) {
        qid = parseInt(qid, 10);
        return window.PaperStore.cart.some(item => item.id === qid);
    };

    function normalizePaperScore(value, fallback = null) {
        if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
        const score = Number(value);
        return Number.isFinite(score) && score >= 0 && score <= 1000 ? score : fallback;
    }

    function sourcePaperScore(question) {
        const original = groupMembers.get(Number(question?.id))?.find(m => m.id === Number(question.id));
        return normalizePaperScore(question?.score, original?.score ??
            (['detailed_answer', 'experimental'].includes(question?.question_type) ? 12 : 5));
    }

    function formatPaperScore(score) {
        return Number(score.toPrecision(12));
    }

    window.addToCart = function (qid, score = null) {
        qid = parseInt(qid, 10);
        if (qid > 0 && !window.isInCart(qid)) {
            const q = window.PaperStore.questionsMap[qid] || groupMembers.get(qid)?.find(item => item.id === qid);
            return window.addQuestionsToCart([{id:qid, score:normalizePaperScore(score, sourcePaperScore(q))}]);
        }
    };

    window.addQuestionsToCart = function (items, cartLimit = window.systemMetadata?.cart_limit) {
        const store = window.PaperStore;
        const existing = new Set(store.cart.map(item => Number(item.id)));
        const additions = [];
        const hydrated = [];
        const expanded = wholeGroups(items);
        for (const item of expanded) {
            const id = Number(item.id);
            if (!Number.isSafeInteger(id) || id <= 0 || existing.has(id)) continue;
            existing.add(id);
            const score = sourcePaperScore(item);
            additions.push({id, score});
            if (typeof item.content === 'string' && (!item.bio_group || item.bio_group.material !== undefined)) {
                hydrated.push(item);
            }
        }
        if (cartLimit && store.cart.length + additions.length > cartLimit) {
            window.showToast?.(`每份试卷可选 ${cartLimit} 道题，当前可再选 ${Math.max(0, cartLimit - store.cart.length)} 道。请缩小筛选范围。`, 'error');
            return false;
        }
        if (additions.length) {
            for (const item of hydrated) store.questionsMap[item.id] = item;
            store.cart.push(...additions);
            saveCartToStorage();
            refreshPaperCartAfterChange(additions.length > 1, additions.length === 1 ? additions[0].id : null);
            for (const button of document.querySelectorAll('[data-archive-add]')) {
                if (!existing.has(Number(button.dataset.archiveAdd))) continue;
                button.textContent = '已加入试题篮';
                button.disabled = true;
            }
        }
        const skipped = expanded.length - additions.length;
        const message = additions.length
            ? `已加入 ${additions.length} 题${skipped ? '，跳过已选 ' + skipped + ' 题' : ''}，试题篮共 ${store.cart.length} 题`
            : `这 ${items.length} 道题均已在试题篮中`;
        window.showToast?.(message, additions.length ? 'success' : 'info');
        return true;
    };

    // Reuse the successful list query so the batch includes every matching page
    // with exactly the same filters, repeated search rules and sort order.
    window.addFilteredQuestionsToCart = async function (button, query, total, current) {
        if (button.disabled || !total || !current()) return;
        const params = new URLSearchParams(query);
        params.delete('page');
        params.delete('page_size');
        params.set('for_cart', 'true');
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        try {
            const response = await fetch('/api/questions?' + params.toString(), {cache: 'no-store'});
            const data = await response.json();
            if (!current()) return;
            if (!response.ok) throw new Error(data.detail || '请重新加载题库后重试。');
            if (!Array.isArray(data.items) || data.items.length !== total ||
                    !Number.isSafeInteger(data.cart_limit)) {
                throw new Error('题库结果已变化，请刷新后再加入试题篮。');
            }
            window.addQuestionsToCart(data.items, data.cart_limit);
        } catch (error) {
            if (current()) window.showToast?.(error.message || '请重新加载题库后重试。', 'error');
        } finally {
            button.removeAttribute('aria-busy');
            if (current()) button.disabled = false;
        }
    };

    window.addPaperResultsToCart = function (button) {
        const results = window.PaperStore.streamPagination.all;
        const request = bankQuestionsRequestSeq;
        return window.addFilteredQuestionsToCart(button, results.params, results.total,
            () => request === bankQuestionsRequestSeq && !results.loading && !results.error);
    };

    function currentPrintDraft() {
        return {...paperMetadataPayload(window.PaperStore.meta), questions:buildCartQuestionsPayload()};
    }

    function prepareBasketPreview() {
        const store = window.PaperStore;
        const canPrepare = () => store.cart.length && ['dashboard', 'bank', 'originals'].includes(store.activeWorkspace);
        window.PrintProof?.prepareCart(canPrepare() ? async () => {
            if (!canPrepare()) return;
            const signature = getPaperCartSignature();
            if (await ensureCartQuestionsLoaded() && canPrepare() && signature === getPaperCartSignature()) {
                return currentPrintDraft();
            }
        } : null);
    }

    function refreshPaperCartAfterChange(batch = false, toggledId = null) {
        if (window.PaperStore.cart.length) window.PrintProof?.warm();
        if (window.PaperStore.activeWorkspace !== 'paper') {
            if (batch) prepareBasketPreview();
            else window.PrintProof?.prepareCart(null);
            return;
        }
        const pending = getMissingCartQuestionIds().length ? ensureCartQuestionsLoaded() : null;
        if (pending || !patchPaperCartAction(toggledId)) renderPart3QuestionStream();
        window.renderPaperCanvas();
        pending?.then(() => {
            if (window.PaperStore.activeWorkspace !== 'paper') return;
            renderPart3QuestionStream();
            window.renderPaperCanvas();
        });
    }

    window.syncEditedPaperQuestion = function (question) {
        if (!question?.content?.trim()) return;
        const store = window.PaperStore;
        const item = store.cart.find(entry => entry.id === question.id);
        const existing = store.questionsMap[question.id];
        if (!item && !existing) return;
        store.questionsMap[question.id] = question;
        seedPaperAnswerCache(question);
        delete store.answerErrors[question.id];
        const tools = window.ImageLayoutTools;
        if (!item?.image_layouts || !tools) return;
        const paths = [question.content, question.answer_markdown, question.bio_group?.material];
        const valid = new Set(paths.flatMap(text => tools.split(text).matches.map(m => tools.key(m[1]))));
        for (const key of Object.keys(item.image_layouts)) {
            if (!valid.has(key)) delete item.image_layouts[key];
        }
        saveCartToStorage();
    };

    window.replacePaperCartItem = function (qid, question) {
        const store = window.PaperStore;
        const index = store.cart.findIndex(item => item.id === qid);
        if (index < 0 || !question?.content?.trim() || !Number.isSafeInteger(question.id)
                || question.id <= 0 || window.isInCart(question.id)) return false;
        const removed = new Set(memberIds(qid));
        const block = wholeGroups([{id:question.id,score:sourcePaperScore(question)}]);
        if (block.some(row => window.isInCart(row.id))) return false;
        if (store.cart.length - removed.size + block.length > (window.systemMetadata?.cart_limit || 2000)) return false;
        const old = store.cart[index];
        const item = {id: question.id, score: old.score};
        if (isWrittenQuestionType(question.question_type) && old.solution_space != null) {
            item.solution_space = old.solution_space;
        }
        // Image keys belong to the original question. Rebuild group material and layouts from the new detail.
        const first = store.cart.findIndex(row => removed.has(row.id));
        store.cart = store.cart.filter(row => !removed.has(row.id));
        store.cart.splice(first, 0, ...(removed.size === 1 && block.length === 1 ? [item] : block));
        store.questionsMap[question.id] = question;
        for (const id of removed) store.expandedAnswerIds.delete(id);
        seedPaperAnswerCache(question);
        saveCartToStorage();
        refreshPaperCartAfterChange();
        return true;
    };

    window.removeDeletedPaperQuestions = function (ids) {
        const deleted = new Set(ids.map(Number));
        if (!deleted.size) return;
        const store = window.PaperStore;
        const previousSize = store.cart.length;
        store.cart = store.cart.filter(item => !deleted.has(Number(item.id)));
        store.bankQuestions = store.bankQuestions.filter(item => !deleted.has(Number(item.id)));
        for (const id of deleted) {
            delete store.questionsMap[id];
            delete store.answerCache[id];
            delete store.answerErrors[id];
            store.expandedAnswerIds.delete(id);
            store.answerLoadingIds.delete(id);
            paperQuestionCacheAccess.delete(id);
        }
        if (store.cart.length !== previousSize) {
            saveCartToStorage();
            refreshPaperCartAfterChange();
        }
    };

    window.removeFromCart = function (qid) {
        qid = parseInt(qid, 10);
        const ids = new Set(memberIds(qid));
        window.PaperStore.cart = window.PaperStore.cart.filter(item => !ids.has(item.id));
        saveCartToStorage();
        refreshPaperCartAfterChange(false, ids.size === 1 ? qid : null);
        window.showToast?.('已移出 ' + ids.size + ' 题', 'info');
    };

    window.toggleCart = function (qid, score = null) {
        qid = parseInt(qid, 10);
        if (window.isInCart(qid)) {
            window.removeFromCart(qid);
        } else {
            window.addToCart(qid, score);
        }
    };

    window.applyAutomaticPaper = function (items, replace, limit) {
        const store = window.PaperStore;
        items = wholeGroups(items);
        if (!items.length || items.length + (replace ? 0 : store.cart.length) > limit) return false;
        if (replace && store.cart.length && !window.confirm(`用新选的 ${items.length} 题替换试题篮中的 ${store.cart.length} 题？已保存的试卷会保留。`)) return false;
        if (replace) {
            paperRemovalIds.clear();
            store.cart = [];
        }
        return window.addQuestionsToCart(items, limit);
    };

    function updateRemovalControls() {
        const stream = document.getElementById('paperQuestionStream');
        const bar = stream?.querySelector('.paper-removal-bar');
        if (!bar) return;
        const count = paperRemovalIds.size;
        const boxes = [...stream.querySelectorAll('[data-paper-mark]')];
        for (const box of boxes) box.checked = paperRemovalIds.has(Number(box.dataset.paperMark));
        bar.querySelector('[data-remove-all]').disabled = count === window.PaperStore.cart.length;
        const page = bar.querySelector('[data-remove-page]');
        if (page) page.disabled = boxes.every(box => box.checked);
        bar.querySelector('[data-remove-cancel]').disabled = !count;
        const remove = bar.querySelector('[data-remove-apply]');
        remove.disabled = !count;
        remove.textContent = count ? `移除 ${count} 题` : '移除';
    }

    window.setPaperRemoval = function (action) {
        if (action === 'all') {
            for (const item of window.PaperStore.cart) paperRemovalIds.add(Number(item.id));
        } else if (action === 'page') {
            for (const box of document.querySelectorAll('#paperQuestionStream [data-paper-mark]')) {
                for (const id of memberIds(box.dataset.paperMark)) paperRemovalIds.add(id);
            }
        } else if (action === 'clear') {
            paperRemovalIds.clear();
        } else if (action === 'apply') {
            requestCartRemoval(new Set(paperRemovalIds));
            return;
        } else {
            for (const id of memberIds(action.dataset.paperMark)) {
                if (action.checked) paperRemovalIds.add(id);
                else paperRemovalIds.delete(id);
            }
        }
        updateRemovalControls();
    };

    function requestCartRemoval(ids) {
        if (!ids.size || document.getElementById('paperRemoveDialog')) return;
        const signature = getPaperCartSignature();
        const dialog = document.createElement('dialog');
        dialog.id = 'paperRemoveDialog';
        dialog.setAttribute('aria-labelledby','paperRemoveTitle');
        dialog.innerHTML = `
            <form method="dialog">
                <h2 id="paperRemoveTitle">从当前试卷移除 ${ids.size} 道题？</h2>
                <footer>
                    <button type="submit" value="cancel" class="md-text" autofocus>取消</button>
                    <button type="submit" value="remove" class="md-text">确认移除</button>
                </footer>
            </form>`;
        document.body.appendChild(dialog);
        dialog.onclose = () => {
            dialog.remove();
            if (dialog.returnValue !== 'remove' || !isPaperCartSnapshotCurrent(signature, '移除')) return;
            window.PaperStore.cart = window.PaperStore.cart.filter(item => !ids.has(Number(item.id)));
            paperRemovalIds.clear();
            saveCartToStorage();
            refreshPaperCartAfterChange();
            document.querySelector('#paperQuestionStreamTop [aria-pressed=true]')?.focus({preventScroll:true});
            window.showToast?.(`已从当前试卷移除 ${ids.size} 道题`, 'info');
        };
        dialog.showModal();
    }

    window.clearCart = function () {
        requestCartRemoval(new Set(window.PaperStore.cart.map(item => Number(item.id))));
    };

    function updateCartBadges() {
        const count = window.PaperStore.cart.length;
        const badges = document.querySelectorAll('.paper-cart-badge');
        badges.forEach(b => {
            b.textContent = b.classList.contains('app-nav-badge') ? String(count) : `${count}题`;
            b.setAttribute('aria-label', `当前试卷已选 ${count} 道题`);
            b.setAttribute('data-tooltip', `当前正在编排的试卷已选 ${count} 道题`);
            if (count > 0) {
                b.classList.remove('hidden');
            } else {
                b.classList.add('hidden');
            }
        });
    }

    window.setPaperMobilePane = function (pane) {
        const target = pane === 'preview' ? 'preview' : 'questions';
        if (target === 'preview' && window.matchMedia('(max-width: 960px)').matches) {
            setPaperFiltersOpen(false);
        }
        const body = document.querySelector('.paper-studio-body');
        body.dataset.mobilePane = target;
        body.closest('.paper-studio-frame').dataset.mobilePane = target;
        document.querySelectorAll('[data-paper-pane]').forEach(button => button.setAttribute('aria-selected', String(button.dataset.paperPane === target)));
        window.dispatchEvent(new Event('resize'));
    };

    window.setRecordView = function (view) {
        const panel = document.getElementById('savedPapersListContainer');
        const rows = view === 'rows';
        const top = panel.getBoundingClientRect().top;
        const anchor = Array.from(panel.querySelectorAll('.saved-paper-card')).find(card => card.getBoundingClientRect().bottom > top);
        panel.dataset.layout = rows ? 'rows' : 'cards';
        document.querySelectorAll('.record-view button').forEach((button, index) => button.setAttribute('aria-pressed', String(rows === (index === 1))));
        if (anchor && panel.scrollTop) panel.scrollTop += anchor.getBoundingClientRect().top - top;
    };

    // Keep the same panes mounted so active fields, selected questions and print proofs survive a layout change.
    window.setPaperPaneLayout = function (mode) {
        const body = document.querySelector('.paper-studio-body');
        const view = ['questions', 'preview'].includes(mode) ? mode : 'split';
        body.dataset.layout = view;
        document.querySelectorAll('[data-paper-layout]').forEach(button => {
            button.setAttribute('aria-pressed', String(button.dataset.paperLayout === view));
        });
        window.dispatchEvent(new Event('resize'));
    };
    function initPaperSplitResizer() {
        const workspaceBody = document.querySelector('.paper-studio-body');
        const library = document.querySelector('.paper-library-column');
        const preview = document.querySelector('.paper-preview-column');
        const resizer = document.getElementById('paperSplitResizer');
        if (!workspaceBody || !library || !preview || !resizer) return;
        resizer.addEventListener('dblclick', () => setPaperSplitRatio(defaultRatio, {notify:true}));
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || event.defaultPrevented || !workspaceBody.offsetWidth ||
                !['questions', 'preview'].includes(workspaceBody.dataset.layout) ||
                window.matchMedia('(max-width: 960px)').matches || document.querySelector('dialog[open]') ||
                !event.target.closest('#paperWorkspaceSection') || event.target.closest('input,select,textarea,[contenteditable],.question-filter-popover')) return;
            window.setPaperPaneLayout('split');
            document.querySelector('[data-paper-layout="split"]')?.focus({preventScroll:true});
        });

        const minRatio = Number(resizer.getAttribute('aria-valuemin')) || 36;
        const maxRatio = Number(resizer.getAttribute('aria-valuemax')) || 66;
        const defaultRatio = 45;
        let isDragging = false;

        function setPaperSplitRatio(value, { notify = false } = {}) {
            const ratio = Math.min(maxRatio, Math.max(minRatio, Number(value) || defaultRatio));
            workspaceBody.style.setProperty('--paper-library-track', `${ratio}fr`);
            workspaceBody.style.setProperty('--paper-preview-track', `${100 - ratio}fr`);
            resizer.setAttribute('aria-valuenow', String(Math.round(ratio)));
            if (notify) window.dispatchEvent(new Event('resize'));
            return ratio;
        }

        function ratioFromPointer(clientX) {
            const libraryRect = library.getBoundingClientRect();
            const previewRect = preview.getBoundingClientRect();
            const dividerWidth = resizer.getBoundingClientRect().width;
            const availableWidth = Math.max(1, previewRect.right - libraryRect.left - dividerWidth);
            const desiredLibraryWidth = clientX - libraryRect.left - dividerWidth / 2;
            return desiredLibraryWidth / availableWidth * 100;
        }

        function finishDragging(event) {
            if (!isDragging) return;
            isDragging = false;
            resizer.classList.remove('is-dragging');
            document.body.style.cursor = '';
            document.body.classList.remove('select-none');
            if (event && resizer.hasPointerCapture && resizer.hasPointerCapture(event.pointerId)) {
                resizer.releasePointerCapture(event.pointerId);
            }
            window.dispatchEvent(new Event('resize'));
        }

        resizer.addEventListener('pointerdown', event => {
            if (window.matchMedia('(max-width: 960px)').matches) return;
            event.preventDefault();
            isDragging = true;
            resizer.classList.add('is-dragging');
            document.body.style.cursor = 'col-resize';
            document.body.classList.add('select-none');
            if (resizer.setPointerCapture) resizer.setPointerCapture(event.pointerId);
            setPaperSplitRatio(ratioFromPointer(event.clientX));
        });

        resizer.addEventListener('pointermove', event => {
            if (!isDragging) return;
            event.preventDefault();
            setPaperSplitRatio(ratioFromPointer(event.clientX));
        });

        resizer.addEventListener('pointerup', finishDragging);
        resizer.addEventListener('pointercancel', finishDragging);

        resizer.addEventListener('keydown', event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
            event.preventDefault();
            const currentRatio = Number(resizer.getAttribute('aria-valuenow')) || defaultRatio;
            const nextRatio = event.key === 'Home'
                ? defaultRatio
                : currentRatio + (event.key === 'ArrowLeft' ? -2 : 2);
            setPaperSplitRatio(nextRatio, { notify: true });
        });

        resizer.addEventListener('dblclick', () => {
            setPaperSplitRatio(defaultRatio, { notify: true });
        });

        setPaperSplitRatio(defaultRatio);
        window.setPaperSplitRatio = setPaperSplitRatio;
    }

    function activePaperSearchRules() {
        return window.PaperStore.keywordRules
            .map(({field, operator, keyword}) => ({field, operator, keyword: keyword.trim()}))
            .filter(rule => rule.keyword);
    }

    function paperFilterCount() {
        const f = window.PaperStore.filters;
        const points = KnowledgePointState.filter('paper');
        return ['compulsory', 'chapter', 'knowledge', 'question_type', 'difficulty'].filter(key => f[key]).length
            + activePaperSearchRules().length + (f.sub_knowledge?.length ? 1 : 0)
            + (window.BioBank?.filterChips('paper').length || 0)
            + (points.knowledge_point_codes?.length || points.knowledge_point_unlabeled ? 1 : 0);
    }

    function reloadPaperBioFilters() {
        refreshPaperFilterSummary();
        reloadPaperFilterResults(true);
    }
    
    function refreshPaperFilterSummary() {
        const count = paperFilterCount();
        const collapsed = window.PaperStore.isFilterCollapsed;
        const label = document.getElementById('paperFilterToggleTxt');
        const button = document.getElementById('togglePaperFilterBtn');
        if (label) updateFilterBadge(label, count);
        if (button) button.setAttribute('aria-expanded', String(!collapsed));
        fitPaperFilterPopover();
    }

    function fitPaperFilterPopover() {
        fitQuestionFilterPopover('paperAdvancedFilters', 'paperWorkspaceSection', '.paper-library-column');
    }

    function setPaperFiltersOpen(open, restoreFocus = false) {
        if (window.PaperStore.isFilterCollapsed === !open) return;
        window.PaperStore.isFilterCollapsed = !open;
        const panel = document.getElementById('paperAdvancedFilters');
        if (panel) panel.hidden = !open;
        refreshPaperFilterSummary();
        if (open) { panel?.refreshFacets?.(); panel?.focus({preventScroll: true}); }
        else {
            const picker = knowledgePointViews.get('paper');
            if (picker?.open) setKnowledgePointPickerOpen(picker, false);
            if (restoreFocus) document.getElementById('togglePaperFilterBtn')?.focus({preventScroll: true});
        }
    }

    window.togglePaperFilterBar = function () {
        const open = window.PaperStore.isFilterCollapsed;
        if (open) window.syncPaperConfiguration(false);
        setPaperFiltersOpen(open, !open);
    };
    window.closePaperFilterPopover = function (restoreFocus = true) {
        setPaperFiltersOpen(false, restoreFocus);
    };
    bindQuestionFilterPopover('paperAdvancedFilters',
        '#paperAdvancedFilters, #togglePaperFilterBtn, #mb-kp-picker-paper',
        restoreFocus => setPaperFiltersOpen(false, restoreFocus), fitPaperFilterPopover);
    window.togglePaperConfiguration = function () {
        const panel = document.getElementById('paperMetaDetails');
        if (panel) window.syncPaperConfiguration(panel.hidden);
    };
    window.syncPaperConfiguration = function (open) {
        if (open) setPaperFiltersOpen(false);
        window.PaperStore.isMetaExpanded = open;
        const panel = document.getElementById('paperMetaDetails');
        if (panel) panel.hidden = !open;
        document.getElementById('togglePaperMetaBtn')?.setAttribute('aria-expanded', String(open));
    };
    window.clearPaperFilters = function () {
        window.BioBank.clearFilters('paper');
        Object.assign(window.PaperStore.filters, {keyword:'', compulsory:'', chapter:'', knowledge:'', sub_knowledge:[], sub_knowledge_mode:'any', question_type:'', difficulty:''});
        window.PaperStore.keywordRules = [];
        KnowledgePointState.setFilter('paper', {knowledge_point_codes:[], knowledge_point_mode:'any', knowledge_point_role:'main',
            knowledge_point_status:'all', knowledge_point_unlabeled:false});
        renderPart2FilterSection();
        reloadPaperFilterResults(true);
    };
    window.onPaperCurriculumChanged = function () {
        clearTimeout(filterDebounceTimer);
        cancelBankQuestionsFetch();
        const f = window.PaperStore.filters;
        Object.assign(f, {compulsory:'', chapter:'', knowledge:'', sub_knowledge:[], sub_knowledge_mode:'any'});
        const pagination = window.PaperStore.streamPagination.all;
        Object.assign(pagination, {page:1, total:null, totalPages:1, loading:false, error:'', retryPage:1});
        window.PaperStore.bankQuestions = [];
        renderPart2FilterSection();
        fetchBankQuestions(1).then(shouldRender => { if (shouldRender) renderPart3QuestionStream(); });
    };

    // Move Question Order
    window.movePaperQuestion = function (index, direction) {
        const cart = window.PaperStore.cart;
        if (!cart[index]) return;
        const origin = cart[index].id;
        const block = memberIds(origin);
        const from = index - block.indexOf(origin);
        const target = direction === 'up' ? from - 1 : from + block.length;
        if (!cart[target]) return;
        const shift = window.paperGroupSize(cart[target].id) * (direction === 'up' ? -1 : 1);
        const previous = window.PaperStore.streamPagination.selected.page;
        const moved = cart.splice(from, block.length);
        cart.splice(from + shift, 0, ...moved);
        if (window.PaperStore.filters.tab === 'selected') {
            window.PaperStore.streamPagination.selected.page = Math.floor((index + shift) / PAPER_STREAM_PAGE_SIZE) + 1;
        }
        saveCartToStorage();
        renderPart3QuestionStream();
        window.renderPaperCanvas();
        if (window.PaperStore.streamPagination.selected.page !== previous) scrollPaperQuestionStreamToTop();
    };

    // Update Score
    window.updatePaperQuestionScore = function (qid, newScore, input = null) {
        qid = parseInt(qid, 10);
        const item = window.PaperStore.cart.find(it => it.id === qid);
        if (item) {
            newScore = normalizePaperScore(newScore);
            if (newScore === null) {
                if (input) input.value = item.score;
                window.showToast?.('请输入 0 到 1000 之间的分值', 'error');
                return;
            }
            item.score = newScore;
            saveCartToStorage();
            window.renderPaperCanvas();
        }
    };

    let bankQuestionsAbortController = null;
    let filterDebounceTimer = null;
    let bankQuestionsRequestSeq = 0;
    let cartQuestionsLoadPromise = null;
    const paperActionInFlight = new Set();

    function getPaperCartSignature() {
        return JSON.stringify({
            ...paperMetadataPayload(window.PaperStore.meta),
            solution_space_default: window.PaperStore.meta.solution_space_default,
            questions: window.PaperStore.cart.map(item => [
                parseInt(item.id, 10) || 0,
                normalizePaperScore(item.score, 5),
                item.solution_space === undefined ? null : String(item.solution_space),
                item.image_layouts, item.saved_figure
            ])
        });
    }

    function beginPaperAction(actionKey, actionLabel) {
        if (paperActionInFlight.has(actionKey)) {
            if (window.showToast) window.showToast(`${actionLabel}正在进行，请稍候。`, 'info');
            return false;
        }
        paperActionInFlight.add(actionKey);
        return true;
    }

    function finishPaperAction(actionKey) {
        paperActionInFlight.delete(actionKey);
    }

    function isPaperCartSnapshotCurrent(expectedSignature, actionLabel) {
        if (getPaperCartSignature() === expectedSignature) return true;
        if (window.showToast) {
            window.showToast(`卷面试题已变化，本次${actionLabel}已停止，请重新操作。`, 'warning');
        }
        return false;
    }

    function clampPaperStreamPage(page, totalPages) {
        const safeTotalPages = Math.max(1, parseInt(totalPages, 10) || 1);
        return Math.max(1, Math.min(parseInt(page, 10) || 1, safeTotalPages));
    }

    function getSelectedPaperTotalPages() {
        return Math.max(1, Math.ceil(window.PaperStore.cart.length / PAPER_STREAM_PAGE_SIZE));
    }

    function clampStoredPaperStreamPages() {
        const pagination = window.PaperStore.streamPagination;
        pagination.all.page = clampPaperStreamPage(pagination.all.page, pagination.all.totalPages);
        pagination.selected.page = clampPaperStreamPage(
            pagination.selected.page,
            getSelectedPaperTotalPages()
        );
    }

    function cancelBankQuestionsFetch() {
        bankQuestionsRequestSeq += 1;
        if (bankQuestionsAbortController) {
            bankQuestionsAbortController.abort();
            bankQuestionsAbortController = null;
        }
        const pagination = window.PaperStore.streamPagination.all;
        pagination.loading = false;
    }

    function getMissingCartQuestionIds() {
        return Array.from(new Set(
            window.PaperStore.cart
                .map(item => parseInt(item.id, 10))
                .filter(qid => {
                    if (!qid) return false;
                    const question = window.PaperStore.questionsMap[qid];
                    return !question || (question.bio_group && question.bio_group.material === undefined);
                })
        ));
    }

    function uniquePaperCartQuestionIds() {
        return Array.from(new Set(
            window.PaperStore.cart
                .map(item => parseInt(item.id, 10))
                .filter(qid => qid > 0)
        ));
    }

    function buildCartQuestionLoadError(confirmedMissingIds, failedIds) {
        const messages = [];
        if (confirmedMissingIds.length > 0) {
            messages.push(`有 ${confirmedMissingIds.length} 道已选试题已删除或不存在`);
        }
        if (failedIds.length > 0) {
            messages.push(`有 ${failedIds.length} 道已选试题暂未通过服务端核验`);
        }
        return messages.length > 0 ? `${messages.join('；')}。` : '';
    }

    async function ensureCartQuestionsLoaded(options = {}) {
        const revalidateAll = Boolean(options && options.revalidateAll);
        if (cartQuestionsLoadPromise) await cartQuestionsLoadPromise;

        const loadState = window.PaperStore.cartQuestionLoad;
        const cartIds = uniquePaperCartQuestionIds();
        const cartIdSet = new Set(cartIds);
        const missingIds = getMissingCartQuestionIds();
        const idsToLoad = revalidateAll ? cartIds : missingIds;
        const previousConfirmedMissingIds = (loadState.confirmedMissingIds || [])
            .map(qid => parseInt(qid, 10))
            .filter(qid => cartIdSet.has(qid));
        const previousFailedIds = (loadState.failedIds || [])
            .map(qid => parseInt(qid, 10))
            .filter(qid => cartIdSet.has(qid));

        if (cartIds.length === 0) {
            loadState.loading = false;
            loadState.error = '';
            loadState.missingIds = [];
            loadState.confirmedMissingIds = [];
            loadState.failedIds = [];
            clampStoredPaperStreamPages();
            return true;
        }

        if (idsToLoad.length === 0) {
            loadState.loading = false;
            loadState.missingIds = [];
            loadState.confirmedMissingIds = previousConfirmedMissingIds;
            loadState.failedIds = previousFailedIds;
            loadState.error = buildCartQuestionLoadError(
                previousConfirmedMissingIds,
                previousFailedIds
            );
            clampStoredPaperStreamPages();
            return previousConfirmedMissingIds.length === 0 && previousFailedIds.length === 0;
        }

        loadState.loading = true;
        loadState.error = '';
        loadState.missingIds = missingIds;
        const confirmedMissingIds = new Set(revalidateAll ? [] : previousConfirmedMissingIds);
        const failedIds = new Set(revalidateAll ? [] : previousFailedIds);
        const freshConfirmedMissingIds = new Set();
        const previouslyConfirmedIds = new Set(previousConfirmedMissingIds);
        idsToLoad.forEach(qid => {
            confirmedMissingIds.delete(qid);
            failedIds.delete(qid);
        });

        const activeLoadPromise = (async () => {
            for (let start = 0; start < idsToLoad.length; start += 150) {
                const batchIds = idsToLoad.slice(start, start + 150);
                const protectedFigureLayouts = snapshotFigureLayoutsForBankFetch();
                try {
                    const params = new URLSearchParams({ ids: batchIds.join(',') });
                    const response = await fetch(`/api/paper/questions?${params.toString()}`);
                    if (!response.ok) throw new Error(`HTTP ${response.status}`);
                    const payload = await response.json();
                    if (!payload || payload.status !== 'success' || !Array.isArray(payload.data)) {
                        throw new Error('Invalid paper question response');
                    }
                    const returnedIds = new Set();
                    const stillInCart = new Set(uniquePaperCartQuestionIds());
                    payload.data.forEach(question => {
                        const qid = parseInt(question && question.id, 10);
                        if (!qid || !batchIds.includes(qid) || !stillInCart.has(qid)) return;
                        returnedIds.add(qid);
                        preserveNewerFigureLayout(question, protectedFigureLayouts);
                        window.PaperStore.questionsMap[qid] = question;
                        seedPaperAnswerCache(question);
                    });
                    batchIds.forEach(qid => {
                        failedIds.delete(qid);
                        if (returnedIds.has(qid)) {
                            confirmedMissingIds.delete(qid);
                        } else {
                            confirmedMissingIds.add(qid);
                            freshConfirmedMissingIds.add(qid);
                        }
                    });
                } catch (error) {
                    console.error('Load cart question batch error:', error);
                    batchIds.forEach(qid => {
                        if (previouslyConfirmedIds.has(qid)) {
                            confirmedMissingIds.add(qid);
                            failedIds.delete(qid);
                        } else {
                            confirmedMissingIds.delete(qid);
                            failedIds.add(qid);
                        }
                    });
                }
            }
        })();
        cartQuestionsLoadPromise = activeLoadPromise;

        try {
            await activeLoadPromise;
        } finally {
            if (cartQuestionsLoadPromise === activeLoadPromise) {
                cartQuestionsLoadPromise = null;
            }
        }
        const currentCartIds = new Set(uniquePaperCartQuestionIds());
        const confirmedCurrentIds = Array.from(confirmedMissingIds)
            .filter(qid => currentCartIds.has(qid));
        const failedCurrentIds = Array.from(failedIds)
            .filter(qid => currentCartIds.has(qid) && !confirmedMissingIds.has(qid));
        confirmedCurrentIds.forEach(qid => {
            delete window.PaperStore.questionsMap[qid];
            window.PaperStore.expandedAnswerIds.delete(qid);
            delete window.PaperStore.answerErrors[qid];
            delete window.PaperStore.answerCache[qid];
        });
        const unresolvedIds = getMissingCartQuestionIds();
        loadState.loading = false;
        loadState.missingIds = unresolvedIds;
        loadState.confirmedMissingIds = confirmedCurrentIds;
        loadState.failedIds = failedCurrentIds;
        loadState.error = buildCartQuestionLoadError(confirmedCurrentIds, failedCurrentIds);
        clampStoredPaperStreamPages();
        if (options && typeof options.onConfirmedMissing === 'function') {
            options.onConfirmedMissing(Array.from(freshConfirmedMissingIds)
                .filter(qid => currentCartIds.has(qid)));
        }
        return unresolvedIds.length === 0
            && confirmedCurrentIds.length === 0
            && failedCurrentIds.length === 0;
    }

    async function ensurePaperCartReady(actionLabel, expectedSignature = null) {
        const snapshot = () => JSON.stringify(window.PaperStore.cart.map(item => window.PaperStore.questionsMap[item.id]));
        const previous = snapshot();
        const recovering = window.PaperStore.cartQuestionLoad.error || getMissingCartQuestionIds().length;
        const complete = await ensureCartQuestionsLoaded({ revalidateAll: true });
        if (!complete || recovering || previous !== snapshot()) {
            renderPart3QuestionStream();
            window.renderPaperCanvas();
        }
        if (expectedSignature !== null && !isPaperCartSnapshotCurrent(expectedSignature, actionLabel)) {
            return false;
        }
        if (!complete) {
            const message = window.PaperStore.cartQuestionLoad.error || '已选试题尚未完整加载。';
            if (window.showToast) {
                window.showToast(`${message} 暂不能${actionLabel}。`, 'error');
            }
        }
        return complete;
    }

    // Fetch one server-paginated page for the Question Bank Stream.
    async function fetchBankQuestions(requestedPage = null) {
        clearTimeout(filterDebounceTimer);
        const protectedFigureLayouts = snapshotFigureLayoutsForBankFetch();
        const f = window.PaperStore.filters;
        const pagination = window.PaperStore.streamPagination.all;
        const targetPage = Math.max(1, parseInt(requestedPage, 10) || pagination.page || 1);
        const params = new URLSearchParams();
        if (f.compulsory) {
            params.append('compulsory', f.compulsory);
            params.append('category_compulsory', f.compulsory);
        }
        if (f.chapter) {
            params.append('chapter', f.chapter);
            params.append('category_chapter', f.chapter);
        }
        if (f.knowledge) {
            params.append('knowledge', f.knowledge);
            params.append('category_knowledge', f.knowledge);
        }
        if (f.question_type) {
            params.append('qtype', f.question_type);
            params.append('question_type', f.question_type);
        }
        if (f.difficulty) {
            params.append('difficulty', f.difficulty);
        }
        if (f.keyword) {
            params.append('q', f.keyword);
            params.append('search', f.keyword);
        }
        activePaperSearchRules().forEach(rule => params.append('search_rule', JSON.stringify(rule)));
        params.set('page', String(targetPage));
        params.set('page_size', String(PAPER_STREAM_PAGE_SIZE));
        params.set('sort', 'desc');
        window.BioBank.appendParams(params, 'paper');

        const requestSeq = ++bankQuestionsRequestSeq;
        if (bankQuestionsAbortController) bankQuestionsAbortController.abort();
        const controller = new AbortController();
        bankQuestionsAbortController = controller;
        pagination.loading = true;
        pagination.error = '';
        pagination.retryPage = targetPage;
        if ((window.PaperStore.filters.tab || 'all') === 'all') {
            renderPart3QuestionStream();
        }

        try {
            const res = await fetch(`/api/questions?${params.toString()}`, {
                signal: controller.signal
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const payload = await res.json();
            if (requestSeq !== bankQuestionsRequestSeq) return false;
            if (payload && Array.isArray(payload.items)) {
                payload.items.forEach(q => preserveNewerFigureLayout(q, protectedFigureLayouts));
                window.PaperStore.bankQuestions = payload.items;
                pagination.params = params.toString();
                pagination.total = Math.max(0, parseInt(payload.total, 10) || 0);
                pagination.totalPages = Math.max(1, parseInt(payload.total_pages, 10) || 1);
                pagination.page = clampPaperStreamPage(payload.page, pagination.totalPages);
                pagination.loading = false;
                pagination.error = '';
                payload.items.forEach(q => {
                    const cached = window.PaperStore.questionsMap[q.id];
                    const previous = cached?.bio_group;
                    if (previous?.id === q.bio_group?.id && previous?.source_paper_id === q.bio_group?.source_paper_id
                            && cached?.content === q.content && previous?.title === q.bio_group?.title
                            && q.bio_group && previous?.material !== undefined && q.bio_group.material === undefined) {
                        q.bio_group = {...previous, ...q.bio_group};
                    }
                    window.PaperStore.questionsMap[q.id] = q;
                });
                if (typeof window.prunePaperQuestionCache === 'function') window.prunePaperQuestionCache();
                return true;
            }
            throw new Error('Invalid paginated question response');
        } catch (e) {
            if (e && e.name === 'AbortError') return false;
            console.error('Fetch bank questions error:', e);
            if (requestSeq === bankQuestionsRequestSeq) {
                pagination.loading = false;
                pagination.error = '题库加载失败，请检查服务状态后重试。';
                return true;
            }
        } finally {
            if (requestSeq === bankQuestionsRequestSeq) {
                bankQuestionsAbortController = null;
            }
        }
        return false;
    }

    // Render Full Paper Workspace (Part 2, Part 3, Part 4)
    window.renderPaperWorkspace = async function (getRestoreTop) {
        window.PrintProof?.enterWorkspace();
        renderPart2FilterSection();
        await fetchBankQuestions();
        await ensureCartQuestionsLoaded({ revalidateAll: true });
        renderPart3QuestionStream(typeof getRestoreTop === 'function' ? getRestoreTop() : null);
        window.renderPaperCanvas();
    };

    // Render Part 2: Config & 3-Level Cascade Filter Section
    function renderPart2FilterSection() {
        const meta = window.PaperStore.meta;
        const f = window.PaperStore.filters;
        const container = document.getElementById('paperFilterSection');
        if (!container) return;
        const focusId = container.contains(document.activeElement) ? document.activeElement.id : '';
        const filterScroll = document.getElementById('paperFilterScroll')?.scrollTop || 0;

        const metadata = window.systemMetadata || {};
        // 4. Build Question Type options
        let qTypeOptions = `<option value="">全部题型</option>`;
        const qTypes = metadata.question_types || [
            { value: 'single_choice', label: '单选题' },
            { value: 'multi_choice', label: '多选题' },
            { value: 'mtf', label: 'MTF（逐项判断）' },
            { value: 'fill_in_blank', label: '填空题' },
            { value: 'detailed_answer', label: '解答题' },
            { value: 'experimental', label: '实验题' }
        ];
        qTypes.forEach(t => {
            qTypeOptions += `<option value="${escapeHtml(t.value)}" ${f.question_type === t.value ? 'selected' : ''}>${escapeHtml(t.label)}</option>`;
        });

        // 5. Build Difficulty options
        let diffOptions = `<option value="">全部难度</option>`;
        const difficulties = [
            { value: 'easy', label: '简单' },
            { value: 'medium', label: '中等' },
            { value: 'hard', label: '困难' },
            { value: 'expert', label: '极难' },
            { value: 'unrated', label: '待评估' }
        ];
        difficulties.forEach(d => {
            diffOptions += `<option value="${escapeHtml(d.value)}" ${f.difficulty === d.value ? 'selected' : ''}>${escapeHtml(d.label)}</option>`;
        });

        container.innerHTML = `
            <div class="question-filter-anchor">
                <div class="workspace-command-bar paper-command-bar">
                    <button type="button" id="togglePaperFilterBtn" class="glass-btn" onclick="togglePaperFilterBar()" aria-controls="paperAdvancedFilters" aria-expanded="${!window.PaperStore.isFilterCollapsed}"><i id="paperFilterToggleIcon" class="fa-solid fa-filter" aria-hidden="true"></i><span id="paperFilterToggleTxt">筛选</span></button>
                    <label class="workspace-search"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i><input id="paperFilterKeyword" type="search" aria-label="搜索组卷题库" value="${escapeHtml(f.keyword)}" placeholder="搜索题干、解析、来源或标签（#题号）…" class="glass-input"></label>
                    <div class="paper-pane-layout" role="group" aria-label="工作区布局">
                        <button type="button" data-paper-layout="questions" onclick="setPaperPaneLayout('questions')" aria-label="仅选题" title="仅选题"><i class="fa-solid fa-list" aria-hidden="true"></i></button>
                        <button type="button" data-paper-layout="split" onclick="setPaperPaneLayout('split')" aria-label="分栏组卷" title="分栏组卷"><i class="fa-solid fa-table-columns" aria-hidden="true"></i></button>
                        <button type="button" data-paper-layout="preview" onclick="setPaperPaneLayout('preview')" aria-label="仅试卷" title="仅试卷"><i class="fa-solid fa-file-lines" aria-hidden="true"></i></button>
                    </div>
                    <button type="button" id="autoPaperBtn" class="glass-btn-primary" onclick="BioAutoPaper.open()"><i class="fa-solid fa-shuffle" aria-hidden="true"></i>自动组卷</button>
                    <button type="button" id="togglePaperMetaBtn" class="glass-btn" onclick="togglePaperConfiguration()" aria-controls="paperMetaDetails" aria-expanded="${Boolean(window.PaperStore.isMetaExpanded)}"><i class="fa-solid fa-pen-ruler" aria-hidden="true"></i>卷首与字体</button>
                </div>
                <section id="paperAdvancedFilters" class="question-filter-popover" aria-labelledby="paperFilterHeading" tabindex="-1" ${window.PaperStore.isFilterCollapsed ? 'hidden' : ''}>
                    <header class="question-filter-popover-heading">
                        <h2 id="paperFilterHeading">筛选试题</h2>
                        <button type="button" id="clearPaperFiltersBtn" class="question-filter-action" onclick="clearPaperFilters()">重置</button>
                        <button type="button" class="question-filter-action question-filter-dismiss" aria-label="关闭筛选" onclick="closePaperFilterPopover()"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                    </header>
                    <div id="paperFilterScroll" class="workspace-filter-grid question-filter-scroll">
                        <div class="question-scope-filters" role="group" aria-label="试题范围">
                            <label>题型<select id="paperFilterType" class="glass-select" onchange="onPaperFilterChange('question_type', this.value)">${qTypeOptions}</select></label>
                            <label>难度<select id="paperFilterDifficulty" class="glass-select" onchange="onPaperFilterChange('difficulty', this.value)">${diffOptions}</select></label>
                            <div id="paperBioFilters" class="bio-filter-fields"></div>
                        </div>
                        <div class="bank-keyword-filters" role="group" aria-labelledby="paperKeywordHeading">
                            <div class="bank-keyword-heading">
                                <div><h3 id="paperKeywordHeading">关键词条件</h3></div>
                                <button type="button" id="addPaperSearchRuleBtn" class="glass-btn bank-keyword-add" aria-controls="paperSearchRules"><i class="fa-solid fa-plus" aria-hidden="true"></i> 添加条件</button>
                            </div>
                            <div id="paperSearchRules" class="bank-keyword-rules"></div>
                            <p id="paperSearchRuleLimit" class="bank-keyword-limit" role="status" hidden>筛选条件已达上限（8 条）</p>
                        </div>
                    </div>
                </section>
                <section id="paperMetaDetails" class="paper-configuration-panel paper-meta-details paper-control-section" aria-labelledby="togglePaperMetaBtn" ${window.PaperStore.isMetaExpanded ? '' : 'hidden'}>
                    ${paperLayoutControls(meta)}
                </section>
            </div>`;
        const currentLayout = document.querySelector('.paper-studio-body')?.dataset.layout || 'split';
        container.querySelectorAll('[data-paper-layout]').forEach(button =>
            button.setAttribute('aria-pressed', String(button.dataset.paperLayout === currentLayout)));
        const keywordInput = document.getElementById('paperFilterKeyword');
        const controls = document.getElementById('paperMetaDetails');
        controls.addEventListener('input', updateLayoutFromControl);
        controls.addEventListener('click', insertSummaryField);
        bindQuestionSearchInput(keywordInput, immediate => window.onPaperFilterChange('keyword', keywordInput.value, immediate),
            suspendPaperSearch);
        mountPaperSearchRules();
        window.BioBank.mountFilters('paper', document.getElementById('paperBioFilters'), reloadPaperBioFilters);
        if (typeof window.renderSubKnowledgeOptions === 'function') window.renderSubKnowledgeOptions('paper', f.sub_knowledge || []);

        refreshPaperFilterSummary();
        document.getElementById('paperFilterScroll').scrollTop = filterScroll;
        if (focusId) document.getElementById(focusId)?.focus({preventScroll: true});
    }

    function mountPaperSearchRules() {
        const host = document.getElementById('paperSearchRules');
        const add = document.getElementById('addPaperSearchRuleBtn');
        const limit = document.getElementById('paperSearchRuleLimit');
        const updateControls = () => updateQuestionSearchRuleControls(host, add, limit);
        const commit = (immediate, reload) => {
            window.PaperStore.keywordRules = readQuestionSearchRows(host)
                .map(({field, operator, keyword}) => ({field, operator, keyword}));
            if (reload) reloadPaperFilterResults(immediate);
        };
        const remove = row => {
            const adjacent = row.nextElementSibling || row.previousElementSibling;
            const reload = Boolean(row.querySelector('input').value.trim());
            row.remove();
            updateControls();
            commit(true, reload);
            const target = window.PaperStore.isFilterCollapsed ? document.getElementById('togglePaperFilterBtn')
                : adjacent?.querySelector('input') || add;
            target.focus();
        };
        const append = rule => appendQuestionSearchRuleRow(host, rule, commit, suspendPaperSearch, remove);
        window.PaperStore.keywordRules.forEach(append);
        add.addEventListener('click', () => {
            if (host.children.length >= MAX_QUESTION_SEARCH_RULES) return;
            const input = append({field:'all', operator:'include', keyword:''});
            updateControls();
            commit(true, false);
            input.focus();
        });
        updateControls();
    }

    function suspendPaperSearch() {
        clearTimeout(filterDebounceTimer);
        cancelBankQuestionsFetch();
    }

    function reloadPaperFilterResults(immediate) {
        window.PaperStore.filters.tab = 'all';
        scrollPaperQuestionStreamToTop();
        const allPagination = window.PaperStore.streamPagination.all;
        allPagination.page = 1;
        allPagination.total = null;
        allPagination.totalPages = 1;
        allPagination.error = '';
        allPagination.retryPage = 1;
        window.PaperStore.bankQuestions = [];
        suspendPaperSearch();
        refreshPaperFilterSummary();
        const load = async () => {
            if (await fetchBankQuestions(1)) renderPart3QuestionStream();
        };
        if (immediate) load();
        else {
            allPagination.loading = true;
            renderPart3QuestionStream();
            filterDebounceTimer = setTimeout(load, 180);
        }
    }

    window.onPaperFilterChange = function (key, value, immediate = key !== 'keyword') {
        const f = window.PaperStore.filters;
        f[key] = value;
        if (key === 'compulsory') {
            Object.assign(f, {chapter:'', knowledge:'', sub_knowledge:[]});
            renderPart2FilterSection();
        } else if (key === 'chapter') {
            Object.assign(f, {knowledge:'', sub_knowledge:[]});
            renderPart2FilterSection();
        } else if (key === 'knowledge') {
            f.sub_knowledge = [];
            if (typeof window.renderSubKnowledgeOptions === 'function') window.renderSubKnowledgeOptions('paper', []);
            renderKnowledgePointPicker('paper');
        }
        reloadPaperFilterResults(immediate);
    };

    function paperLayoutControls(meta) {
        const layout = readPaperLayout(meta);
        const textField = (key, label, maxLength, rows = 0) => {
            const attributes = `data-layout-key="${key}" id="paperLayout-${key}" maxlength="${maxLength}" class="glass-input"`;
            const value = escapeHtml(layout[key]);
            return `<label>${label}${rows
                ? `<textarea rows="${rows}" ${attributes}>${value}</textarea>`
                : `<input type="text" ${attributes} value="${value}">`}</label>`;
        };
        const fontField = (key, label) => `
            <label>${label}<select class="glass-select" data-layout-key="${key}">
                ${PAPER_FONTS[key].map(([name, title]) =>
                    `<option value="${name}" ${layout[key] === name ? 'selected' : ''}>${title}</option>`).join('')}
            </select></label>`;
        return `
            <div class="paper-layout-grid">
                <div class="paper-layout-fields">
                    <label>试卷模板<select id="paperMetaType" onchange="updatePaperMeta('paper_type', this.value)" class="glass-select">
                        <option value="exam" ${meta.paper_type === 'exam' ? 'selected' : ''}>常规试卷</option>
                        <option value="quiz" ${meta.paper_type === 'quiz' ? 'selected' : ''}>日常小练</option>
                        <option value="exam_19" ${meta.paper_type === 'exam_19' ? 'selected' : ''}>历史卷面（含答题卡）</option>
                    </select></label>
                    <label>主标题<input type="text" maxlength="200" id="paperMetaTitle" value="${escapeHtml(meta.title)}" oninput="updatePaperMeta('title', this.value)" class="glass-input"></label>
                    ${textField('subject_text', '科目行', 200)}
                    <label>副标题<input type="text" maxlength="200" id="paperMetaSubtitle" value="${escapeHtml(meta.subtitle)}" oninput="updatePaperMeta('subtitle', this.value)" class="glass-input"></label>
                </div>
                <div class="paper-layout-fields paper-layout-copy">
                    <div class="paper-layout-switches">
                        <label><input type="checkbox" data-layout-toggle="show_secret" ${meta.show_secret ? 'checked' : ''}>卷首标记</label>
                        <label><input type="checkbox" data-layout-toggle="show_notice" ${meta.show_notice !== false ? 'checked' : ''}>答题说明</label>
                        <label title="主标题、科目行和副标题"><input type="checkbox" data-layout-key="title_bold" ${layout.title_bold ? 'checked' : ''}>标题加粗</label>
                    </div>
                    <div data-layout-row="show_secret" ${meta.show_secret ? '' : 'hidden'}>${textField('secret_text', '标记文字', 200)}</div>
                    ${textField('summary_text', '考试信息', 1000, 2)}
                    <div class="paper-layout-placeholders" role="group" aria-label="插入自动更新的考试信息">
                        <span>插入</span>
                        <button type="button" data-summary-field="pages">页数</button>
                        <button type="button" data-summary-field="count">题数</button>
                        <button type="button" data-summary-field="score">总分</button>
                    </div>
                    <div data-layout-row="show_notice" ${meta.show_notice !== false ? '' : 'hidden'}>
                        ${textField('notice_text', '说明文字', 4000, 3)}
                        <div class="paper-layout-placeholders"><button type="button" data-summary-field="rule">插入单题型作答规则</button></div>
                    </div>
                </div>
                <div class="paper-layout-fields">
                    ${fontField('title_font', '中文标题')}
                    ${fontField('body_font', '中文正文')}
                    ${fontField('latin_font', '英文与数字')}
                    ${fontField('math_font', '数学公式')}
                    <button type="button" class="glass-btn" onclick="syncPaperConfiguration(false)">收起设置</button>
                </div>
            </div>`;
    }

    function insertSummaryField(event) {
        const button = event.target.closest('[data-summary-field]');
        if (!button) return;
        const input = document.getElementById(button.dataset.summaryField === 'rule'
            ? 'paperLayout-notice_text' : 'paperLayout-summary_text');
        const token = `{${button.dataset.summaryField}}`;
        if (input.value.length - (input.selectionEnd - input.selectionStart) + token.length > input.maxLength) return;
        input.setRangeText(token, input.selectionStart, input.selectionEnd, 'end');
        input.focus();
        input.dispatchEvent(new Event('input', {bubbles: true}));
    }

    function updateLayoutFromControl(event) {
        const control = event.target;
        const {layoutKey, layoutToggle} = control.dataset;
        if (!layoutKey && !layoutToggle) return;
        const meta = window.PaperStore.meta;
        if (layoutToggle) {
            meta[layoutToggle] = control.checked;
            event.currentTarget.querySelector(`[data-layout-row="${layoutToggle}"]`).hidden = !control.checked;
        } else {
            meta.layout = { ...readPaperLayout(meta), [layoutKey]: control.type === 'checkbox' ? control.checked : control.value };
        }
        saveMetaToStorage();
        const sheet = document.getElementById('a4PaperPreviewSheet');
        if (!sheet) return;
        applyPaperFonts(sheet, meta);
        const header = sheet.querySelector('.paper-page-header');
        if (header) {
            header.innerHTML = renderA4Header(meta, sheet.dataset.totalCount, sheet.dataset.totalScore,
                '…');
            if (PAPER_FONTS[layoutKey]) window.adaptChoicesGridLayout?.(sheet);
        }
        window.scheduleActiveA4Repagination?.();
    }

    function applyPaperFonts(sheet, meta) {
        const layout = readPaperLayout(meta);
        const fontStack = name => `"${layout.latin_font}", "${name}", "SimSun", serif`;
        sheet.style.setProperty('--paper-body-font', fontStack(layout.body_font));
        sheet.style.setProperty('--paper-title-font', fontStack(layout.title_font));
        sheet.dataset.titleFont = layout.title_font;
        sheet.style.setProperty('--paper-latin-font', `"${layout.latin_font}"`);
        sheet.style.setProperty('--paper-math-font', `"${layout.math_font}"`);
        sheet.style.setProperty('--paper-title-weight', layout.title_bold ? '700' : '400');
    }

    function syncCanvasHeaderMeta(key, value) {
        const node = document.querySelector(`#a4PaperPreviewSheet .canvas-meta-${key}`);
        if (node && node !== document.activeElement) node.textContent = value;
        const field = document.getElementById(key === 'title' ? 'paperMetaTitle' : 'paperMetaSubtitle');
        if (field && field !== document.activeElement) field.value = value;
    }

    window.editPaperLayoutField = function (key) {
        window.syncPaperConfiguration(true);
        document.getElementById(`paperLayout-${key}`)?.focus();
    };

    window.onPaperHeadingInput = function (element, key) {
        const value = element.innerText.replace(/[\r\n]+/g, ' ').slice(0, 200);
        if (element.innerText !== value) element.textContent = value;
        window.updatePaperMeta(key, value);
    };

    window.updatePaperMeta = function (key, value) {
        const meta = window.PaperStore.meta;
        const oldType = meta.paper_type;
        meta[key] = value;
        if (key === 'paper_type') {
            const oldLayout = defaultPaperLayout(oldType);
            const newLayout = defaultPaperLayout(value);
            for (const field of ['secret_text', 'summary_text', 'notice_text']) {
                if (meta.layout[field] === oldLayout[field]) meta.layout[field] = newLayout[field];
            }
            const newDefault = value === 'exam_19' ? '0.0' : '7.0';
            window.PaperStore.meta.solution_space_default = newDefault;
            window.PaperStore.cart.forEach(item => {
                item.solution_space = newDefault;
            });
            saveCartToStorage();
            renderPart2FilterSection();
        }
        saveMetaToStorage();

        if (key === 'include_explanations') return;
        if (key === 'title' || key === 'subtitle') {
            syncCanvasHeaderMeta(key, value);
            if (typeof window.scheduleActiveA4Repagination === 'function') {
                window.scheduleActiveA4Repagination();
            }
        } else {
            window.renderPaperCanvas();
        }
    };

    // Reference metadata stays outside the paper body and is fetched only on demand.


    window.clearAiAnalysis = function () {
        delete window.PaperStore.meta.ai_analysis;
        delete window.PaperStore.meta.ai_model_used;
        delete window.PaperStore.meta.ai_selection_summary;
        delete window.PaperStore.meta.ai_reference_profile;
        saveMetaToStorage();
        window.renderPaperCanvas();
    };

    function getPaperStreamPageNumbers(currentPage, totalPages) {
        const safeTotalPages = Math.max(1, parseInt(totalPages, 10) || 1);
        const safeCurrentPage = clampPaperStreamPage(currentPage, safeTotalPages);
        if (safeTotalPages <= 7) {
            return Array.from({ length: safeTotalPages }, (_, index) => index + 1);
        }

        const pages = [1];
        const windowStart = Math.max(2, safeCurrentPage - 1);
        const windowEnd = Math.min(safeTotalPages - 1, safeCurrentPage + 1);
        if (windowStart > 2) pages.push(null);
        for (let page = windowStart; page <= windowEnd; page += 1) pages.push(page);
        if (windowEnd < safeTotalPages - 1) pages.push(null);
        pages.push(safeTotalPages);
        return pages;
    }

    function renderPaperStreamPagination(tabName, currentPage, total, totalPages) {
        const safeTotal = Math.max(0, parseInt(total, 10) || 0);
        const safeTotalPages = Math.max(1, parseInt(totalPages, 10) || 1);
        const safeCurrentPage = clampPaperStreamPage(currentPage, safeTotalPages);
        const pageNumbers = getPaperStreamPageNumbers(safeCurrentPage, safeTotalPages);
        const pageDigits = Math.max(3, String(safeTotalPages).length);
        const baseButtonClass = 'min-w-[32px] h-8 px-2 rounded-lg border text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-35';
        const inactiveButtonClass = `${baseButtonClass} border-slate-200 bg-white text-slate-600 hover:border-brand-200 hover:text-brand-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300`;

        return `
            <nav class="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200/70 pt-4 dark:border-slate-700/70"
                aria-label="${tabName === 'selected' ? '已选试题' : '全库试题'}分页">
                <span class="text-xs text-slate-500 dark:text-slate-400">共 ${safeTotal} 题 / ${safeTotalPages} 页</span>
                <div class="flex flex-wrap items-center justify-end gap-1.5">
                    <button type="button" onclick="window.changePaperStreamPage('${tabName}', ${safeCurrentPage - 1})"
                        ${safeCurrentPage <= 1 ? 'disabled' : ''}
                        class="${inactiveButtonClass}">
                        上一页
                    </button>
                    ${pageNumbers.map(page => page === null
                        ? '<span class="min-w-[24px] text-center text-xs text-slate-400" aria-hidden="true">…</span>'
                        : `<button type="button" onclick="window.changePaperStreamPage('${tabName}', ${page})"
                            ${page === safeCurrentPage ? 'aria-current="page"' : ''}
                            class="${page === safeCurrentPage
                                ? `${baseButtonClass} md-current-page`
                                : inactiveButtonClass}">
                            ${page}
                        </button>`).join('')}
                    <button type="button" onclick="window.changePaperStreamPage('${tabName}', ${safeCurrentPage + 1})"
                        ${safeCurrentPage >= safeTotalPages ? 'disabled' : ''}
                        class="${inactiveButtonClass}">
                        下一页
                    </button>
                </div>
                ${safeTotalPages > 1 ? `
                    <form class="flex items-center gap-1.5" style="--pagination-digits-width: ${pageDigits}ch"
                        onsubmit="event.preventDefault(); window.changePaperStreamPage('${tabName}', this.elements.page.valueAsNumber)">
                        <label class="pagination-page-label text-slate-500 dark:text-slate-400">第
                            <input type="number" name="page" aria-label="跳转页码" inputmode="numeric"
                                min="1" max="${safeTotalPages}" step="1" required value="${safeCurrentPage}"
                                class="pagination-jump-input h-8">
                            页
                        </label>
                        <button type="submit" class="${inactiveButtonClass}">跳转</button>
                    </form>
                ` : ''}
            </nav>
        `;
    }

    function scrollPaperQuestionStreamToTop() {
        const stream = document.getElementById('paperQuestionStream');
        // Keep pagination inside the list: scrollIntoView also scrolls the page's ancestors.
        if (stream) stream.scrollTop = 0;
    }

    window.retryPaperBankQuestions = async function () {
        const pagination = window.PaperStore.streamPagination.all;
        const shouldRender = await fetchBankQuestions(pagination.retryPage || pagination.page || 1);
        if (shouldRender) renderPart3QuestionStream();
    };

    window.retryPaperCartQuestions = async function () {
        const actionKey = 'reload-cart';
        if (!beginPaperAction(actionKey, '重新加载卷面')) return;
        const expectedSignature = getPaperCartSignature();
        const expectedCart = window.PaperStore.cart;
        const expectedLoadState = window.PaperStore.cartQuestionLoad;
        let freshConfirmedMissingIds = [];
        try {
            const loadingPromise = ensureCartQuestionsLoaded({
                revalidateAll: true,
                onConfirmedMissing(ids) { freshConfirmedMissingIds = ids; }
            });
            renderPart3QuestionStream();
            window.renderPaperCanvas();
            await loadingPromise;
            if (!isPaperCartSnapshotCurrent(expectedSignature, '重新加载')) return;
            if (window.PaperStore.cart !== expectedCart
                    || window.PaperStore.cartQuestionLoad !== expectedLoadState) {
                if (window.showToast) window.showToast('卷面状态已变化，请重新操作。', 'warning');
                return;
            }
            removeConfirmedMissingPaperCartQuestions(freshConfirmedMissingIds, true);
        } finally {
            finishPaperAction(actionKey);
            renderPart3QuestionStream();
            window.renderPaperCanvas();
        }
    };

    window.removeMissingPaperCartQuestions = function () {
        return removeConfirmedMissingPaperCartQuestions();
    };

    function removeConfirmedMissingPaperCartQuestions(requestedIds = null, skipConfirmation = false) {
        const loadState = window.PaperStore.cartQuestionLoad;
        if (loadState.loading || cartQuestionsLoadPromise) return;
        const allowedIds = requestedIds === null ? null : new Set(
            Array.from(requestedIds).map(qid => parseInt(qid, 10))
        );
        const removableIds = new Set(
            (loadState.confirmedMissingIds || [])
                .map(qid => parseInt(qid, 10))
                .filter(qid => qid && (allowedIds === null || allowedIds.has(qid))
                    && window.PaperStore.cart.some(
                    item => parseInt(item.id, 10) === qid
                ))
        );
        if (removableIds.size === 0) {
            renderPart3QuestionStream();
            window.renderPaperCanvas();
            return;
        }
        if (!skipConfirmation
                && !confirm(`确定从卷面移除这 ${removableIds.size} 道已失效试题吗？其他已选试题会保留。`)) return;

        const previousLength = window.PaperStore.cart.length;
        window.PaperStore.cart = window.PaperStore.cart.filter(item => {
            return !removableIds.has(parseInt(item.id, 10));
        });
        const removedCount = previousLength - window.PaperStore.cart.length;
        removableIds.forEach(qid => {
            window.PaperStore.expandedAnswerIds.delete(qid);
            delete window.PaperStore.answerErrors[qid];
            delete window.PaperStore.answerCache[qid];
        });
        loadState.loading = false;
        loadState.confirmedMissingIds = (loadState.confirmedMissingIds || [])
            .filter(qid => !removableIds.has(parseInt(qid, 10)));
        loadState.failedIds = (loadState.failedIds || [])
            .filter(qid => !removableIds.has(parseInt(qid, 10)));
        loadState.missingIds = getMissingCartQuestionIds();
        loadState.error = buildCartQuestionLoadError(
            loadState.confirmedMissingIds,
            loadState.failedIds
        );
        saveCartToStorage();
        clampStoredPaperStreamPages();
        renderPart3QuestionStream();
        window.renderPaperCanvas();
        if (removedCount > 0 && window.showToast) {
            window.showToast(`已移除 ${removedCount} 道失效试题，其他已选试题已保留。`, 'success');
        }
    }

    window.changePaperStreamPage = async function (tabName, requestedPage) {
        if (!['all', 'selected'].includes(tabName)) return;

        if (tabName === 'selected') {
            window.PaperStore.streamPagination.selected.page = clampPaperStreamPage(
                requestedPage,
                getSelectedPaperTotalPages()
            );
            await ensureCartQuestionsLoaded();
            renderPart3QuestionStream();
            scrollPaperQuestionStreamToTop();
            return;
        }

        const allPagination = window.PaperStore.streamPagination.all;
        const targetPage = clampPaperStreamPage(requestedPage, allPagination.totalPages);
        if (targetPage === allPagination.page) return;
        const shouldRender = await fetchBankQuestions(targetPage);
        if (shouldRender) {
            renderPart3QuestionStream();
            scrollPaperQuestionStreamToTop();
        }
    };

    // Switch Part 3 Tab ('all' or 'selected') while preserving each tab's page.
    window.switchPaperStreamTab = async function (tabName) {
        if (!['all', 'selected'].includes(tabName)) return;
        if (tabName === 'all') paperRemovalIds.clear();
        window.PaperStore.filters.tab = tabName;
        clampStoredPaperStreamPages();
        if (tabName === 'selected') {
            const loadingPromise = ensureCartQuestionsLoaded();
            renderPart3QuestionStream();
            await loadingPromise;
        }
        renderPart3QuestionStream();
        scrollPaperQuestionStreamToTop();
    };

    function getPaperQuestionAnswerState(q) {
        const answerExpanded = window.PaperStore.expandedAnswerIds.has(q.id);
        const answerLoading = window.PaperStore.answerLoadingIds.has(q.id);
        const answerError = window.PaperStore.answerErrors[q.id] || '';
        const answerCached = hasCachedPaperAnswer(q.id);
        const answerText = answerCached ? window.PaperStore.answerCache[q.id] : '';
        const answerAvailabilityKnown = typeof q.has_answer === 'boolean' || answerCached;
        const hasAnswer = Boolean((answerText || '').trim()) || q.has_answer === true || !answerAvailabilityKnown;

        let answerBodyHtml = '';
        if (answerExpanded) {
            if (answerLoading) {
                answerBodyHtml = `
                    <div class="flex items-center justify-center gap-2 py-5 text-xs text-slate-500 dark:text-slate-400" aria-live="polite">
                        <i class="fa-solid fa-spinner fa-spin text-brand-500"></i>
                        <span>正在加载答案与解析...</span>
                    </div>
                `;
            } else if (answerError) {
                answerBodyHtml = `
                    <div class="flex flex-wrap items-center justify-between gap-2 py-3 text-xs text-rose-600 dark:text-rose-300" role="alert">
                        <span><i class="fa-solid fa-circle-exclamation mr-1"></i>${escapeHtml(answerError)}</span>
                        <button type="button" onclick="window.retryPaperQuestionAnswer(${q.id})"
                            class="px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 font-semibold transition-colors dark:bg-slate-800 dark:border-rose-900/60 dark:hover:bg-slate-700">
                            重试
                        </button>
                    </div>
                `;
            } else if ((answerText || '').trim()) {
                answerBodyHtml = typeof window.parseMarkdownWithMath === 'function'
                    ? window.parseMarkdownWithMath(answerText, {}, {
                        field: 'answer_markdown', source: answerText, sourceQuestionId: q.id, originalSource: answerText,
                        references: Array.isArray(q.question_references) ? q.question_references : [],
                        isCurrent: () => window.PaperStore.answerCache[q.id] === answerText
                            && window.PaperStore.expandedAnswerIds.has(q.id)
                    }, q)
                    : window.MathBankSafe.sanitizeRichHtml(answerText);
            } else {
                answerBodyHtml = '<p class="py-3 text-xs text-slate-400 italic">本题暂无答案与解析。</p>';
            }
        }
        return { answerExpanded, answerLoading, hasAnswer, answerBodyHtml };
    }

    function renderPaperAnswerMath(qid) {
        const answerEl = document.getElementById(`paper-q-answer-content-${qid}`);
        if (!answerEl || window.PaperStore.answerLoadingIds.has(qid)
                || window.PaperStore.answerErrors[qid] || typeof renderMathInElement !== 'function') return;
        try {
            renderMathInElement(answerEl, {
                delimiters: [
                    { left: '$$', right: '$$', display: true },
                    { left: '$', right: '$', display: false },
                    { left: '\\(', right: '\\)', display: false },
                    { left: '\\[', right: '\\]', display: true }
                ],
                throwOnError: false
            });
        } catch (e) { }
        initializeAutoFigureSizing(answerEl);
    }

    function refreshPaperQuestionReferenceStem(question) {
        if (window.PaperStore.cart.some(item => Number(item.id) === Number(question.id))) {
            schedulePaperReferenceCanvasRefresh();
        }
        const stem = document.getElementById(`paper-q-render-${question.id}`);
        if (!stem) return;
        const scrollLeft = stem.scrollLeft;
        const formulaScrolls = Array.from(stem.querySelectorAll('.katex-display')).map(node => node.scrollLeft);
        stem.innerHTML = formatQuestionContentHtml(question.content, question.id,
            getQuestionFigAlign(question), false, false, getQuestionFigSize(question), question.image_layouts || {});
        try {
            renderMathInElement(stem, {
                delimiters: [
                    {left: '$$', right: '$$', display: true}, {left: '$', right: '$', display: false},
                    {left: '\\(', right: '\\)', display: false}, {left: '\\[', right: '\\]', display: true}
                ], throwOnError: false
            });
            if (typeof window.adaptChoicesGridLayout === 'function') window.adaptChoicesGridLayout(stem);
        } catch (_) { }
        initializeAutoFigureSizing(stem);
        stem.scrollLeft = scrollLeft;
        Array.from(stem.querySelectorAll('.katex-display')).forEach((node, index) => {
            node.scrollLeft = formulaScrolls[index] || 0;
        });
    }

    let referenceCanvasFrame = null;
    let referenceCanvasPending = false;
    const referenceCanvasComposing = new Set();
    function hasActiveReferenceCanvasEditor(canvas) {
        if (!canvas) return false;
        for (const element of referenceCanvasComposing) {
            if (!element.isConnected) referenceCanvasComposing.delete(element);
            else if (canvas.contains(element)) return true;
        }
        const active = document.activeElement;
        return Boolean(active && canvas.contains(active) && (
            active.matches('input,textarea,select') || active.isContentEditable
            || active.closest('[contenteditable="true"],[contenteditable=""]')
        ));
    }
    function schedulePaperReferenceCanvasRefresh() {
        referenceCanvasPending = true;
        if (referenceCanvasFrame !== null) return;
        referenceCanvasFrame = requestAnimationFrame(() => {
            referenceCanvasFrame = null;
            const canvas = document.getElementById('paperCanvasSection');
            // Reference updates arrive independently of title/field input.
            // Replacing the canvas during focus or IME composition would lose
            // the editable node, caret and unfinished composition text.
            if (hasActiveReferenceCanvasEditor(canvas)) return;
            referenceCanvasPending = false;
            const scrollTop = canvas ? canvas.scrollTop : 0;
            window.renderPaperCanvas();
            if (canvas) canvas.scrollTop = scrollTop;
        });
    }
    if (typeof document.addEventListener === 'function') {
        document.addEventListener('compositionstart', event => {
            const canvas = document.getElementById('paperCanvasSection');
            if (canvas && canvas.contains(event.target)) referenceCanvasComposing.add(event.target);
        }, true);
        document.addEventListener('compositionend', event => {
            referenceCanvasComposing.delete(event.target);
            if (referenceCanvasPending) schedulePaperReferenceCanvasRefresh();
        }, true);
        document.addEventListener('blur', event => {
            const canvas = document.getElementById('paperCanvasSection');
            if (referenceCanvasPending && canvas && canvas.contains(event.target)) schedulePaperReferenceCanvasRefresh();
        }, true);
    }

    function updatePaperQuestionAnswer(qid) {
        const stream = document.getElementById('paperQuestionStream');
        const button = document.getElementById(`paper-answer-toggle-${qid}`);
        const section = document.getElementById(`paper-q-answer-${qid}`);
        const content = document.getElementById(`paper-q-answer-content-${qid}`);
        const q = window.PaperStore.questionsMap[qid];
        // A delayed response must not replace a newly selected page or workspace.
        if (!stream || !button || !section || !content || !q) return;
        const streamTop = stream.getBoundingClientRect().top;
        const anchor = Array.from(stream.querySelectorAll('.paper-resource-card'))
            .find(card => card.getBoundingClientRect().bottom > streamTop);
        const anchorTop = anchor ? anchor.getBoundingClientRect().top : null;
        const { answerExpanded, answerLoading, hasAnswer, answerBodyHtml } = getPaperQuestionAnswerState(q);
        const hint = answerExpanded ? '收起答案' : (hasAnswer ? '查看答案' : '本题暂无答案');
        button.setAttribute('aria-expanded', String(answerExpanded));
        button.setAttribute('aria-busy', String(answerLoading));
        button.setAttribute('data-tooltip', hint);
        button.disabled = !hasAnswer && !answerExpanded;
        button.classList.toggle('is-expanded', answerExpanded);
        button.querySelector('i').className = `fa-solid ${answerLoading ? 'fa-spinner fa-spin' : (answerExpanded ? 'fa-eye-slash' : 'fa-eye')}`;
        button.querySelector('span').textContent = answerLoading ? '加载中' : (answerExpanded ? '收起答案' : (hasAnswer ? '查看答案' : '暂无答案'));
        section.hidden = !answerExpanded;
        content.innerHTML = answerBodyHtml;
        if (answerExpanded) renderPaperAnswerMath(qid);
        const collapseButton = document.getElementById('paperCollapseAnswersBtn');
        if (collapseButton) {
            const hasExpanded = Array.from(stream.querySelectorAll('.paper-answer-toggle'))
                .some(item => item.getAttribute('aria-expanded') === 'true');
            collapseButton.style.visibility = hasExpanded ? 'visible' : 'hidden';
            collapseButton.disabled = !hasExpanded;
        }
        // Measure at completion, so users can keep scrolling while the request runs.
        if (anchor && anchor.isConnected) {
            stream.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
        }
    }

    let paperStreamLayoutRevision = 0;
    let paperStreamLayoutFrame = null;

    function paperResourceActions(q, cartItem, answerState) {
        const inCart = Boolean(cartItem);
        const currentScore = normalizePaperScore(cartItem?.score, sourcePaperScore(q));
        const { answerExpanded, answerLoading, hasAnswer } = answerState;
        return `
            <div class="paper-resource-actions">
                ${inCart ? `<button type="button" class="paper-answer-toggle paper-choice-action" onclick="PaperChoices.replace(${q.id})">换题</button>` : ''}
                <button type="button" class="paper-answer-toggle paper-choice-action" onclick="PaperChoices.edit(${q.id})">编辑试题</button>
                <button type="button" id="paper-answer-toggle-${q.id}"
                    onclick="window.togglePaperQuestionAnswer(${q.id})"
                    aria-expanded="${answerExpanded ? 'true' : 'false'}"
                    aria-controls="paper-q-answer-${q.id}" aria-busy="${answerLoading ? 'true' : 'false'}"
                    ${!hasAnswer && !answerExpanded ? 'disabled' : ''}
                    title="${answerExpanded ? '收起答案' : (hasAnswer ? '查看答案' : '本题暂无答案')}"
                    class="paper-answer-toggle ${answerExpanded ? 'is-expanded' : ''}">
                    <i class="fa-solid ${answerLoading ? 'fa-spinner fa-spin' : (answerExpanded ? 'fa-eye-slash' : 'fa-eye')}" aria-hidden="true"></i>
                    <span>${answerLoading ? '加载中' : (answerExpanded ? '收起答案' : (hasAnswer ? '查看答案' : '暂无答案'))}</span>
                </button>

                ${inCart ? `
                    <!-- Score Selector -->
                    <label class="paper-score-pill">
                        <input type="number" min="0" max="1000" step="any" value="${currentScore}"
                            onchange="window.updatePaperQuestionScore(${q.id}, this.value, this)"
                            aria-label="试题 #${escapeHtml(q.seq_num !== undefined ? q.seq_num : q.id)} 的分值"
                            class="text-center text-xs font-semibold rounded-md">
                        <span aria-hidden="true">分</span>
                    </label>

                    <!-- Remove Button -->
                    <button onclick="window.removeFromCart(${q.id})"
                        class="paper-cart-action is-selected" title="移出试题篮" aria-label="移出试题篮">
                        <i class="fa-solid fa-minus text-xs" aria-hidden="true"></i>
                        <span>${groupMembers.has(q.id) ? '移出整组' : '移出试题篮'}</span>
                    </button>
                ` : `
                    <!-- Add Button -->
                    <button onclick="window.addToCart(${q.id})"
                        class="paper-cart-action">
                        <i class="fa-solid fa-plus text-xs"></i>
                        <span>${groupMembers.has(q.id) ? '整组加入 · ' + window.paperGroupSize(q.id) + ' 题' : '加入试题篮'}</span>
                    </button>
                `}
            </div>
        `;
    }

    // A single toggle in the result list changes only its action row and
    // the selected count. Keep the remaining cards, answers and math intact.
    function patchPaperCartAction(qid) {
        const store = window.PaperStore;
        if (!qid || store.filters.tab === 'selected' || store.streamPagination.all.loading) return false;
        const stream = document.getElementById('paperQuestionStream');
        const count = stream?.querySelector('[data-selected-count]');
        const card = stream?.querySelector('[data-paper-question-id="' + qid + '"]');
        const row = card?.querySelector('.paper-resource-actions');
        const q = store.bankQuestions.find(item => item.id === qid);
        if (!q || !row || !count) return false;
        const cartItem = store.cart.find(item => item.id === qid);
        const focused = row.contains(document.activeElement);
        card.dataset.inCart = String(Boolean(cartItem));
        count.textContent = store.cart.length.toLocaleString('zh-Hans');
        row.outerHTML = paperResourceActions(q, cartItem, getPaperQuestionAnswerState(q));
        if (focused) card.querySelector('.paper-cart-action')?.focus({preventScroll:true});
        return true;
    }

    // Render Part 3: Full-Width Question Stream
    function renderPart3QuestionStream(restoreTop = null) {
        const container = document.getElementById('paperQuestionStream');
        if (!container) return;
        const layoutRevision = ++paperStreamLayoutRevision;
        if (paperStreamLayoutFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(paperStreamLayoutFrame);
        paperStreamLayoutFrame = null;
        // Restored lists need the fully measured cards before assigning scrollTop.
        const savedScrollTop = restoreTop ?? container.scrollTop;
        const activeWorkspace = window.PaperStore.activeWorkspace;

        const cart = window.PaperStore.cart;
        const bankQuestions = window.PaperStore.bankQuestions;
        const currentTab = window.PaperStore.filters.tab || 'all';
        const candidateLabel = window.PaperStore.filters.keyword?.trim() || paperFilterCount() ? '筛选结果' : '全库试题';
        const pagination = window.PaperStore.streamPagination;
        const cartLoadState = window.PaperStore.cartQuestionLoad;
        clampStoredPaperStreamPages();
        container.setAttribute(
            'aria-busy',
            (currentTab === 'all' ? pagination.all.loading : cartLoadState.loading) ? 'true' : 'false'
        );

        // Prepare one page while retaining the full-cart index for reorder actions.
        let displayEntries = [];
        let currentPage = pagination.all.page;
        let total = pagination.all.total;
        let totalPages = pagination.all.totalPages;
        if (currentTab === 'selected') {
            total = cart.length;
            totalPages = getSelectedPaperTotalPages();
            currentPage = clampPaperStreamPage(pagination.selected.page, totalPages);
            pagination.selected.page = currentPage;
            const startIndex = (currentPage - 1) * PAPER_STREAM_PAGE_SIZE;
            displayEntries = cart
                .slice(startIndex, startIndex + PAPER_STREAM_PAGE_SIZE)
                .map((item, pageIndex) => ({
                    question: window.PaperStore.questionsMap[item.id],
                    cartIndex: startIndex + pageIndex
                }))
                .filter(entry => Boolean(entry.question));
        } else {
            currentPage = clampPaperStreamPage(pagination.all.page, pagination.all.totalPages);
            pagination.all.page = currentPage;
            displayEntries = bankQuestions.map(question => ({ question, cartIndex: -1 }));
        }
        const displayList = displayEntries.map(entry => entry.question);
        const hasVisibleExpandedAnswers = displayList.some(
            q => q && window.PaperStore.expandedAnswerIds.has(q.id)
        );

        let html = `
            <!-- Part 3 Stream Header Bar -->
            <div id="paperQuestionStreamTop" class="flex flex-wrap items-center justify-between gap-2 pb-3 mb-4 border-b border-slate-200/60 dark:border-slate-700/60">
                <div class="md-segments" role="group" aria-label="试题范围">
                    <button type="button" onclick="switchPaperStreamTab('all')" aria-pressed="${currentTab === 'all'}">
                        ${candidateLabel} <span>${Number.isInteger(pagination.all.total) ? pagination.all.total.toLocaleString('zh-Hans') : '—'}</span>
                    </button>
                    <button type="button" onclick="switchPaperStreamTab('selected')" aria-pressed="${currentTab === 'selected'}">
                        已选试题 <span data-selected-count>${cart.length.toLocaleString('zh-Hans')}</span>
                    </button>
                </div>

                <div class="flex flex-wrap items-center justify-end gap-3">
                    ${currentTab === 'all' ? `<button type="button" class="cart-batch-button"
                        onclick="window.addPaperResultsToCart(this)"
                        title="将${candidateLabel}中的全部 ${total || 0} 道题加入试题篮，自动跳过已选试题"
                        ${pagination.all.loading || pagination.all.error || !total ? 'disabled' : ''}>
                        <i class="fa-solid fa-cart-plus" aria-hidden="true"></i> 全部加入试题篮
                    </button>` : cart.length ? `
                        <div class="paper-removal-bar" role="group" aria-label="批量移除试题">
                            ${totalPages > 1 ? '<button type="button" class="md-text" data-remove-page onclick="setPaperRemoval(\'page\')">选本页</button>' : ''}
                            <button type="button" class="md-text" data-remove-all onclick="setPaperRemoval('all')">全选</button>
                            <button type="button" class="md-text" data-remove-cancel onclick="setPaperRemoval('clear')">取消选择</button>
                            <button type="button" class="md-tonal" data-remove-apply onclick="setPaperRemoval('apply')" aria-live="polite">移除</button>
                        </div>` : ''}
                    <button type="button" id="paperCollapseAnswersBtn" onclick="window.collapseAllPaperAnswers()"
                        aria-label="收起全部答案" title="收起全部答案" ${hasVisibleExpandedAnswers ? '' : 'disabled'}
                        style="visibility: ${hasVisibleExpandedAnswers ? 'visible' : 'hidden'}"
                        class="paper-collapse-answers text-xs font-medium text-slate-500 hover:text-brand-600">
                        <i class="fa-solid fa-eye-slash" aria-hidden="true"></i>
                    </button>
                </div>
            </div>
        `;

        if (currentTab === 'all' && pagination.all.loading) {
            html += `
                <div class="ui-state ui-state-loading min-h-[220px] rounded-2xl border border-slate-200/80 bg-white/60 dark:border-slate-700 dark:bg-slate-800/50" role="status" aria-live="polite">
                    <span class="ui-state-icon" aria-hidden="true"><i class="fa-solid fa-spinner fa-spin"></i></span>
                    <strong class="ui-state-title">正在加载题库第 ${pagination.all.retryPage || 1} 页</strong>
                </div>
            `;
            container.innerHTML = html;
            return;
        }

        if (currentTab === 'all' && pagination.all.error) {
            html += `
                <div class="ui-state ui-state-error min-h-[220px] rounded-2xl border border-rose-200 bg-rose-50/60 px-5 dark:border-rose-900/60 dark:bg-rose-950/30" role="alert">
                    <span class="ui-state-icon" aria-hidden="true"><i class="fa-solid fa-circle-exclamation"></i></span>
                    <strong class="ui-state-title">${escapeHtml(pagination.all.error)}</strong>
                    <span class="ui-state-description">${Number.isInteger(pagination.all.total)
                        ? `上次成功加载时共 ${pagination.all.total} 题，本次请求尚未完成。`
                        : '当前筛选结果总数尚未确认。'}</span>
                    <button type="button" onclick="window.retryPaperBankQuestions()" class="ui-state-action">重新加载</button>
                </div>
            `;
            container.innerHTML = html;
            return;
        }

        if (currentTab === 'selected' && cartLoadState.error) {
            html += `
                <div class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200" role="alert">
                    <span><i class="fa-solid fa-triangle-exclamation mr-1.5"></i>${escapeHtml(cartLoadState.error)}</span>
                    <span class="flex flex-wrap items-center gap-2">
                        <button type="button" onclick="window.retryPaperCartQuestions()" ${cartLoadState.loading ? 'disabled' : ''} aria-busy="${cartLoadState.loading ? 'true' : 'false'}" class="rounded-lg border border-amber-300 bg-white px-3 py-1.5 font-semibold hover:bg-amber-100 disabled:cursor-wait disabled:opacity-60 dark:border-amber-800 dark:bg-slate-800 dark:hover:bg-slate-700">重新加载</button>
                        ${(cartLoadState.confirmedMissingIds || []).length > 0 ? `
                            <button type="button" onclick="window.removeMissingPaperCartQuestions()" class="rounded-lg border border-rose-300 bg-white px-3 py-1.5 font-semibold text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:bg-slate-800 dark:text-rose-300 dark:hover:bg-slate-700">移除失效试题</button>
                        ` : ''}
                    </span>
                </div>
            `;
        } else if (currentTab === 'selected' && cartLoadState.loading) {
            html += `
                <div class="mb-4 flex items-center gap-2 rounded-xl border border-brand-200 bg-brand-50/60 px-4 py-3 text-xs text-brand-700 dark:border-brand-900/60 dark:bg-brand-900/30 dark:text-brand-200" role="status" aria-live="polite">
                    <i class="fa-solid fa-spinner fa-spin"></i><span>正在加载已选试题...</span>
                </div>
            `;
        }

        if (displayList.length === 0) {
            const emptyTitle = currentTab === 'selected'
                ? (cart.length > 0 ? '正在加载已选试题' : '试题篮为空')
                : '匹配 0 道题';
            html += `
                <div class="ui-state ui-state-empty py-20 bg-white/50 backdrop-blur-md rounded-2xl border border-dashed border-slate-300 dark:bg-slate-800/40 dark:border-slate-700">
                    <div class="ui-state-icon w-12 h-12 rounded-2xl bg-brand-50 text-brand-500 flex items-center justify-center text-xl dark:bg-slate-800">
                        <i class="fa-solid fa-folder-open"></i>
                    </div>
                    <h4 class="ui-state-title font-semibold text-slate-700 dark:text-slate-200">${emptyTitle}</h4>
                </div>
            `;
            html += renderPaperStreamPagination(currentTab, currentPage, total, totalPages);
            container.innerHTML = html;
            return;
        }

        html += `<div class="space-y-4">`;

        displayEntries.forEach((entry) => {
            const q = entry.question;
            const cartIndex = entry.cartIndex;
            const members = memberIds(q.id);
            const blockStart = cartIndex - members.indexOf(q.id);
            const inCart = window.isInCart(q.id);
            const cartItem = cart.find(it => it.id === q.id);
            const qTypeLabel = getQuestionTypeCn(q.question_type);
            const diffTag = getDifficultyBadge(q.bio_difficulty || (q.source_paper ? 'unrated' : q.difficulty));
            seedPaperAnswerCache(q);
            const answerState = getPaperQuestionAnswerState(q);
            const { answerExpanded, answerBodyHtml } = answerState;

            html += `
                <div data-paper-question-id="${q.id}" data-in-cart="${inCart}" class="paper-resource-card p-5 rounded-2xl">
                    <!-- Card Top Controls Bar -->
                    <div class="paper-resource-header">
                        <div class="paper-resource-heading">
                            ${currentTab === 'selected' ? `<label class="paper-remove-check">
                                <input type="checkbox" data-paper-mark="${q.id}" onchange="setPaperRemoval(this)"
                                    aria-label="选择试题 #${escapeHtml(q.seq_num ?? q.id)}">
                            </label>` : ''}
                            <button type="button" class="paper-bank-jump" data-jump-id="${q.id}"
                                onclick="window.Campus.question(${q.id})" title="在题目管理中查看"
                                aria-label="在题目管理中查看试题 #${escapeHtml(q.seq_num ?? q.id)}">#${escapeHtml(q.seq_num ?? q.id)}<i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></button>
                            <span class="paper-question-type">${escapeHtml(qTypeLabel)}</span>
                            ${diffTag}
                                ${inCart && currentTab === 'selected' ? `
                                    <button onclick="window.movePaperQuestion(${cartIndex}, 'up')" ${blockStart === 0 ? 'disabled' : ''}
                                        class="paper-resource-reorder" title="上移" aria-label="上移本题">
                                        <i class="fa-solid fa-arrow-up text-xs"></i>
                                    </button>
                                    <button onclick="window.movePaperQuestion(${cartIndex}, 'down')" ${blockStart + members.length === cart.length ? 'disabled' : ''}
                                        class="paper-resource-reorder" title="下移" aria-label="下移本题">
                                        <i class="fa-solid fa-arrow-down text-xs"></i>
                                    </button>
                                ` : ''}

                        </div>

                        ${paperResourceActions(q, cartItem, answerState)}
                    </div>

                    <!-- Full Question Render Content -->
                    <div class="question-full-render-box text-sm leading-relaxed text-slate-800 dark:text-slate-100 overflow-x-auto select-text" id="paper-q-render-${q.id}">
                        ${formatQuestionContentHtml(q.content, q.id, getQuestionFigAlign(q), false, false, getQuestionFigSize(q), q.image_layouts || {})}
                    </div>

                        <section id="paper-q-answer-${q.id}" ${answerExpanded ? '' : 'hidden'}
                            role="region"
                            aria-label="试题 #${escapeHtml(q.seq_num !== undefined ? q.seq_num : q.id)} 的参考答案与解析"
                            class="mt-4 pt-4 border-t border-dashed border-brand-200/80 dark:border-brand-900/70">
                            <div class="mb-2 flex items-center gap-2 text-xs font-bold text-brand-700 dark:text-brand-200">
                                <i class="fa-solid fa-signature"></i>
                                <span>参考答案与解析</span>
                            </div>
                            <div class="paper-answer-render-box rounded-xl border border-brand-100 bg-brand-50/40 px-4 py-3 text-sm leading-relaxed text-slate-800 overflow-x-auto select-text dark:border-brand-900/60 dark:bg-brand-900/20 dark:text-slate-100">
                                <div id="paper-q-answer-content-${q.id}">${answerBodyHtml}</div>
                            </div>
                        </section>
                </div>
            `;
        });

        html += `</div>`;
        html += renderPaperStreamPagination(currentTab, currentPage, total, totalPages);
        container.innerHTML = html;
        if (currentTab === 'selected') updateRemovalControls();
        window.prepareQuestionPageImages?.(container);

        // Render a few full cards per frame when entering a page at its top.
        // Rebuilds that preserve a scrolled viewport stay synchronous so a later
        // callback cannot overwrite scrolling performed after an add/remove.
        const choiceRoots = [];
        const measureChoices = () => {
            if (choiceRoots.length) window.adaptChoicesGridLayout?.(choiceRoots);
            choiceRoots.length = 0;
        };
        const layoutQuestion = q => {
            const el = document.getElementById(`paper-q-render-${q.id}`);
            if (el) {
                const pointMeta = document.createElement('div');
                if (!q.bio_topics?.length && q.knowledge_points?.length) {
                    renderKnowledgePointBadges(pointMeta, q.knowledge_points, currentTab === 'all' ? KnowledgePointState.filter('paper') : null, true);
                }
                const badges = document.createElement('div');
                badges.className = 'bio-actions';
                window.BioBank.appendQuestionBadges(badges, q);
                if (badges.childElementCount) pointMeta.append(badges);
                if (pointMeta.childNodes.length) el.before(pointMeta);
            }
            if (el && typeof renderMathInElement === 'function') {
                try {
                    renderMathInElement(el, {
                        delimiters: [
                            { left: '$$', right: '$$', display: true },
                            { left: '$', right: '$', display: false },
                            { left: '\\(', right: '\\)', display: false },
                            { left: '\\[', right: '\\]', display: true }
                        ],
                        throwOnError: false
                    });
                    choiceRoots.push(el);
                } catch (e) { }
            }

            if (window.PaperStore.expandedAnswerIds.has(q.id)) renderPaperAnswerMath(q.id);
        };
        if (savedScrollTop > 0 || displayList.length <= 6 || typeof requestAnimationFrame !== 'function') {
            displayList.forEach(layoutQuestion);
            measureChoices();
            initializeAutoFigureSizing(container);
            container.scrollTop = savedScrollTop;
        } else {
            container.setAttribute('aria-busy', 'true');
            let nextIndex = 0;
            const renderNextCards = () => {
                paperStreamLayoutFrame = null;
                if (layoutRevision !== paperStreamLayoutRevision || container.isConnected === false
                        || document.getElementById('paperQuestionStream') !== container) return;
                if (window.PaperStore.activeWorkspace !== activeWorkspace) {
                    container.setAttribute('aria-busy', 'false');
                    return;
                }
                const end = Math.min(nextIndex + 6, displayList.length);
                while (nextIndex < end) {
                    const question = displayList[nextIndex++];
                    layoutQuestion(question);
                    const card = document.getElementById(`paper-q-render-${question.id}`);
                    if (card) initializeAutoFigureSizing(card);
                }
                measureChoices();
                if (nextIndex < displayList.length) paperStreamLayoutFrame = requestAnimationFrame(renderNextCards);
                else {
                    const state = window.PaperStore;
                    const stillLoading = state.filters?.tab === 'selected'
                        ? state.cartQuestionLoad?.loading : state.streamPagination?.all?.loading;
                    container.setAttribute('aria-busy', stillLoading ? 'true' : 'false');
                }
            };
            renderNextCards();
        }
    }

    // Render Part 4: Right A4 Canvas & Action Bar
    window.renderPaperCanvas = function () {
        const container = document.getElementById('paperCanvasSection');
        if (!container) return;

        if (window.activeA4PaginationResizeObserver) {
            window.activeA4PaginationResizeObserver.disconnect();
            window.activeA4PaginationResizeObserver = null;
        }
        window.PrintProof.detach();
        window.scheduleActiveA4Repagination = null;

        // 保存更新前的 A4 画布与外层 Section 滚动位置，解决重绘导致的视口跳回第一页问题
        const oldSheet = document.getElementById('a4PaperPreviewSheet');
        const savedSheetScrollTop = oldSheet?.querySelector('.a4-paper-sheet') && window.PrintProof.editing ? oldSheet.scrollTop : 0;
        const savedContainerScrollTop = container ? container.scrollTop : 0;

        const cart = window.PaperStore.cart;
        const meta = window.PaperStore.meta;
        const missingCartQuestionIds = getMissingCartQuestionIds();
        const cartLoadState = window.PaperStore.cartQuestionLoad;
        const unavailableCartQuestionIds = Array.from(new Set([
            ...missingCartQuestionIds,
            ...(cartLoadState.confirmedMissingIds || []),
            ...(cartLoadState.failedIds || [])
        ].map(qid => parseInt(qid, 10)).filter(qid => qid > 0)));
        const cartIncomplete = Boolean(cartLoadState.loading)
            || unavailableCartQuestionIds.length > 0;

        const validCartStats = cart.filter(item => {
            const q = window.PaperStore.questionsMap[item.id];
            return q && q.content && q.content.trim().length > 0;
        });

        const totalScore = formatPaperScore(validCartStats.reduce((sum, item) => sum + normalizePaperScore(item.score, 5), 0));
        const totalCount = validCartStats.length;

        const hasPaper = Boolean(totalCount && !cartIncomplete);
        const printing = hasPaper && !window.PrintProof.editing;
        const levels = [
            ['easy', '简单'], ['medium', '中等'], ['hard', '困难'], ['expert', '极难'], ['unrated', '待评估']
        ];
        const difficultyCounts = Object.fromEntries(levels.map(([key]) => [key, 0]));
        for (const item of validCartStats) {
            const level = window.PaperStore.questionsMap[item.id].difficulty_estimate?.level;
            difficultyCounts[Object.hasOwn(difficultyCounts, level) ? level : 'unrated']++;
        }
        const difficultyLabel = levels.map(([key, label]) => `${label} ${difficultyCounts[key]} 题`).join(' · ');
        const difficultySegments = levels.map(([key, label]) => {
            const count = difficultyCounts[key];
            if (!count) return '';
            const percent = count / totalCount * 100;
            const stat = `${count} 题 · ${percent.toFixed(1)}%`;
            return `<div class="level-${key}" style="width:${percent}%" tabindex="0" role="img"
                aria-label="${label} · ${stat}" data-viz="${label}" data-stat="${stat}"></div>`;
        }).join('');

        const aiAnalysisBanner = meta.ai_analysis ? `
            <details class="paper-selection-report" ${oldSheet?.querySelector('.paper-selection-report[open]') ? 'open' : ''}>
                <summary>选题依据与覆盖情况 · ${escapeHtml(meta.ai_model_used || 'AI')}</summary>
                <p>${escapeHtml(meta.ai_analysis)}</p>
                <button type="button" class="md-text" onclick="window.clearAiAnalysis()">移除分析</button>
            </details>` : '';

        const cartLoadBanner = cartIncomplete ? `
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200" role="alert">
                <span><i class="fa-solid fa-triangle-exclamation mr-1.5"></i>${cartLoadState.loading
                    ? '正在向服务端核验完整卷面，预览、保存与导出已暂停。'
                    : `${escapeHtml(cartLoadState.error || `有 ${unavailableCartQuestionIds.length} 道已选试题尚未完成核验。`)} 卷面预览、保存与导出已暂停。`}</span>
                <button type="button" onclick="window.retryPaperCartQuestions()" ${cartLoadState.loading ? 'disabled' : ''} aria-busy="${cartLoadState.loading ? 'true' : 'false'}" class="rounded-lg border border-amber-300 bg-white px-3 py-1.5 font-semibold hover:bg-amber-100 disabled:cursor-wait disabled:opacity-60 dark:border-amber-800 dark:bg-slate-800 dark:hover:bg-slate-700">重新加载</button>
            </div>
        ` : '';

        const options = `
            ${printing ? '' : `
                <label class="paper-answer-space" title="解答题和实验题的作答区域">作答留白
                    <input type="number" min="0" max="30" step="0.5" aria-label="全卷解答题与实验题留白厘米，0到30"
                        value="${normalizePaperSolutionSpace(meta.solution_space_default, meta.paper_type === 'exam_19' ? 0 : 7).toFixed(1)}"
                        onchange="window.updateGlobalSolutionSpace(this.value)" class="paper-global-solution-input">cm
                </label>`}
            <label class="paper-explanations"><input id="paperIncludeExplanations" type="checkbox"
                ${meta.include_explanations === true ? 'checked' : ''}
                onchange="updatePaperMeta('include_explanations',this.checked)">答案附解析</label>`;
        const locked = hasPaper ? '' : 'disabled';
        container.innerHTML = `
            <div class="flex-1 min-h-0 overflow-y-auto custom-scrollbar pb-10 flex flex-col items-center" id="a4PaperPreviewSheet">
            <div class="paper-preview-actions w-full shrink-0">
                ${cartLoadBanner}
                <div class="paper-preview-tools">
                    <div class="paper-preview-summary">
                        <strong aria-live="polite">${cartIncomplete ? '已载入 ' : ''}${totalCount} 题 · ${totalScore} 分</strong>
                        ${totalCount ? `<div class="paper-difficulty-meter"
                            role="group" aria-label="难度分布 · ${escapeHtml(difficultyLabel)}">${difficultySegments}</div>` : ''}
                        <button type="button" class="paper-clear-action md-text" onclick="clearCart()" title="清空试题篮"
                            aria-label="清空试题篮" ${cart.length ? '' : 'disabled'}><i class="fa-solid fa-trash-can" aria-hidden="true"></i></button>
                    </div>
                    <div class="paper-layout-toolbar">
                        <button type="button" onclick="window.BioAnalysis.openPaper('cart')" ${locked} aria-label="考点分析" title="考点分析"
                            class="md-text"><i class="fa-solid fa-chart-column" aria-hidden="true"></i><span>考点分析</span></button>
                        <button type="button" id="paperExportToggle" class="md-tonal" aria-haspopup="dialog" aria-label="导出" title="导出试题和答案"
                            aria-expanded="false" aria-controls="paperExportOptions" ${locked && !readPaperPreflightHistory().length ? 'disabled' : ''}>
                            <span>导出</span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
                            <i class="fa-solid fa-download" aria-hidden="true"></i></button>
                        <button type="button" onclick="savePaperToDb()" ${locked} aria-label="保存试卷" title="保存试卷"
                            class="md-btn"><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i><span>保存<span>试卷</span></span></button>
                    </div>
                </div>
                <dialog id="paperExportOptions" aria-label="导出试卷">
                    <button type="button" onclick="exportPaperWord()" ${locked}>
                        <i class="fa-solid fa-file-word" aria-hidden="true"></i>导出 Word</button>
                    <button type="button" onclick="exportPaperPdf('paper')" ${locked}>
                        <i class="fa-solid fa-file-pdf" aria-hidden="true"></i>导出 PDF</button>
                    <button type="button" onclick="exportPaperBundle()" ${locked}>
                        <i class="fa-solid fa-box-archive" aria-hidden="true"></i>导出 LaTeX</button>
                    ${hasPaper && window.MtfKey?.eligible(window.PaperStore) ? `
                        <button type="button" onclick="exportMtfKey(this)" title="导出机读答案">
                            <i class="fa-solid fa-file-excel" aria-hidden="true"></i>机读答案</button>` : ''}
                    ${meta.paper_type === 'exam_19' ? `
                        <button type="button" onclick="exportPaperPdf('sheet')" ${locked} title="预览答题卡 PDF">
                            <i class="fa-solid fa-file-lines" aria-hidden="true"></i>答题卡</button>` : ''}
                    <button type="button" class="paper-quick-preview" onclick="exportPaperPdf('paper', true)"
                        title="在新窗口预览 PDF" ${locked}>
                        <i class="fa-solid fa-eye" aria-hidden="true"></i>预览试题 PDF</button>
                    <button type="button" onclick="exportPaperPdf('answers', true)" ${locked}>
                        <i class="fa-solid fa-eye" aria-hidden="true"></i>预览答案 PDF</button>
                </dialog>
                ${aiAnalysisBanner}
            </div>
            ${hasPaper ? window.PrintProof.toolbar(options) : `<div class="print-switch paper-empty-options">${options}</div>`}
            ${printing ? '<div class="proof-pages" aria-label="试卷打印分页"></div>' : ''}
                ${cartIncomplete ? `
                    <div class="m-auto max-w-sm rounded-2xl border border-dashed border-amber-300 bg-white/80 px-6 py-8 text-center text-amber-800 shadow-sm dark:border-amber-800 dark:bg-slate-900/70 dark:text-amber-200">
                        <i class="fa-solid fa-file-circle-exclamation mb-3 text-2xl"></i>
                        <p class="text-sm font-semibold">卷面试题尚未完整加载</p>
                    </div>
                ` : printing ? '' : renderPaperEditor(cart, meta, totalCount, totalScore)}
            </div>
        `;

        // Render math in A4 sheet
        const sheet = document.getElementById('a4PaperPreviewSheet');
        sheet.dataset.totalCount = String(totalCount);
        sheet.dataset.totalScore = String(totalScore);
        // Reuse the preceding scale for the initial layout, then check it
        // against the new pane width (resizing and split-view changes).
        if (!printing && oldSheet?.dataset?.paperPreviewZoom) {
            sheet.dataset.paperPreviewZoom = oldSheet.dataset.paperPreviewZoom;
            sheet.style.setProperty('--paper-preview-zoom', oldSheet.dataset.paperPreviewZoom);
        }
        applyPaperFonts(sheet, meta);
        mountPaperExportMenu(sheet);
        renderPaperExportPreflightHistory();
        window.PrintProof.mount(sheet, hasPaper ? currentPrintDraft : null);
        if (printing) return;
        preparePaperEditor(sheet);
        if (typeof ResizeObserver !== 'undefined') {
            const resize = new ResizeObserver(() => applyPaperPreviewZoom(sheet));
            resize.observe(sheet);
            window.activeA4PaginationResizeObserver = resize;
        }

        // 恢复更新前的滚动位置，保证调排版/留白/格式时在原视口位置零跳跃渲染
        const restoreScroll = () => {
            const newSheet = document.getElementById('a4PaperPreviewSheet');
            if (!sheet || newSheet !== sheet || sheet.isConnected === false) return;
            if (savedSheetScrollTop > 0) {
                newSheet.scrollTop = savedSheetScrollTop;
            }
            const curContainer = document.getElementById('paperCanvasSection');
            if (curContainer && savedContainerScrollTop > 0) {
                curContainer.scrollTop = savedContainerScrollTop;
            }
        };

        restoreScroll();
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(restoreScroll);
        }
    };

    function preparePaperEditor(sheet) {
        // The editor is one continuous sheet. Load every local figure now so
        // scrolling to later questions won't change the document height.
        for (const image of sheet.querySelectorAll('img[loading="lazy"][src^="/static/uploads/"]')) {
            image.loading = 'eager';
        }
        prepareEditableParagraphs(sheet);
        if (sheet && typeof renderMathInElement === 'function') {
            try {
                renderMathInElement(sheet, {
                    delimiters: [
                        { left: '$$', right: '$$', display: true },
                        { left: '$', right: '$', display: false },
                        { left: '\\(', right: '\\)', display: false },
                        { left: '\\[', right: '\\]', display: true }
                    ],
                    throwOnError: false
                });
            } catch (e) { }
        }
        // Populate fonts, option widths and formulas before the first geometry read.
        applyPaperPreviewZoom(sheet);
        window.adaptChoicesGridLayout?.(sheet);
        initializeAutoFigureSizing(sheet);
        enablePaperImageControls(sheet);
    }

    function singlePaperForm(items, questionsMap) {
        const forms = new Set(items.map(item => questionsMap[item.id]?.question_type || 'single_choice'));
        return forms.size === 1 ? forms.values().next().value : null;
    }

    function paperInstructions(notice) {
        const {cart, questionsMap} = window.PaperStore;
        const items = cart.filter(item => questionsMap[item.id]?.content?.trim());
        const rules = {
            single_choice: '每题选择一个符合题意的选项。',
            multi_choice: '每题选出所有符合题意的选项。',
            mtf: '逐项判断各陈述的正误，正确填 T，错误填 F。',
            fill_in_blank: '请将答案填写在相应的空格内。',
            detailed_answer: '请按题目要求写出答案和推理依据。',
            experimental: '每项实验计为一道题，请按顺序回答各小问。'
        };
        const form = singlePaperForm(items, questionsMap);
        let rule = Object.hasOwn(rules, form) ? rules[form] : '';
        const scores = new Set(items.map(item => normalizePaperScore(item.score, 5)));
        const score = scores.values().next().value;
        if (rule && scores.size === 1 && score > 0) rule = `每题 ${formatPaperScore(score)} 分。` + rule;
        return notice.replaceAll('{rule}', rule).trim();
    }

    function renderA4Header(meta, totalCount, totalScore, totalPages) {
        const layout = readPaperLayout(meta);
        const summary = escapeHtml(layout.summary_text)
            .replaceAll('{pages}', `<span data-paper-total-pages>${totalPages}</span>`)
            .replaceAll('{count}', String(totalCount))
            .replaceAll('{score}', String(totalScore));
        const editable = (key, label, html) => html.trim()
            ? `<button type="button" class="paper-heading-field paper-heading-${key}"
                    title="编辑${label}" onclick="editPaperLayoutField('${key}')">${html}</button>`
            : '';
        return `
            ${meta.show_secret ? editable('secret_text', '卷首标记', escapeHtml(layout.secret_text)) : ''}
            <div class="title-header-group">
                <h1 contenteditable="plaintext-only" role="textbox" aria-label="卷面主标题"
                    oninput="onPaperHeadingInput(this, 'title')" onkeydown="if (event.key === 'Enter') event.preventDefault()"
                    title="点击编辑主标题" placeholder="填写主标题"
                    class="canvas-meta-title" spellcheck="false">${escapeHtml(meta.title)}</h1>
                ${editable('subject_text', '科目行', escapeHtml(layout.subject_text))}
                <div contenteditable="plaintext-only" role="textbox" aria-label="卷面副标题"
                    oninput="onPaperHeadingInput(this, 'subtitle')" onkeydown="if (event.key === 'Enter') event.preventDefault()"
                    title="点击编辑副标题" class="canvas-meta-subtitle" spellcheck="false">${escapeHtml(meta.subtitle)}</div>
            </div>
            ${editable('summary_text', '考试信息', summary)}
            ${meta.show_notice !== false ? editable('notice_text', '答题说明', escapeHtml(paperInstructions(layout.notice_text))) : ''}
        `;
    }

    function prepareEditableParagraphs(sheet) {
        // In Word subsequent prose paragraphs and captions start 7.4 mm in.
        sheet.querySelectorAll('.paper-q-item :is(.mb-preview-paragraph-break, [class*="mb-inline-image-align-"], div.overflow-x-auto:has(> table))').forEach(block => {
            if (block.closest('.choices-grid, .paper-edit-statement, table, li')) return;
            let next = block.nextSibling;
            while (next?.nodeType === Node.TEXT_NODE && !next.textContent.trim()) next = next.nextSibling;
            if (!next || (next.nodeType !== Node.TEXT_NODE && !next.matches?.('span, b, strong, i, em, a, code'))) return;
            const indent = document.createElement('span');
            indent.className = 'paper-indent';
            indent.setAttribute('aria-hidden', 'true');
            next.before(indent);
        });
        // Set the same maximum column count as Word before measuring the
        // available width with the selected document fonts.
        sheet.querySelectorAll('.paper-choice-options-row .choices-grid').forEach(grid => {
            if (grid.dataset.wordColumns) return;
            const answers = [...grid.querySelectorAll('.choices-content')];
            const maximum = Math.max(0, ...answers.map(el => [...el.textContent.trim().replace(/\\[A-Za-z]+|[{}$\\]/g, '')].length));
            let columns = maximum <= 10 && answers.length <= 4 ? 4 : maximum <= 24 ? 2 : 1;
            if (grid.querySelector('table')) columns = 1;
            grid.querySelectorAll('img').forEach(image => {
                const width = Number(image.dataset.widthCm || 0);
                columns = Math.min(columns, width > 7.5 ? 1 : width > 3.3 ? 2 : 4);
            });
            grid.dataset.preferredColumns = grid.dataset.choiceColumns = String(columns);
            grid.style.setProperty('--choices-columns', String(columns));
        });
    }

    function getPaperLayoutScale(element) {
        const page = element && typeof element.closest === 'function' ? element.closest('.a4-paper-sheet') : null;
        if (!page || !page.offsetWidth) return 1;
        const scale = page.getBoundingClientRect().width / page.offsetWidth;
        return Number.isFinite(scale) && scale > 0 ? scale : 1;
    }

    function applyPaperPreviewZoom(sheet) {
        if (!sheet || !sheet.clientWidth || !sheet.style) return;
        const style = window.getComputedStyle(sheet);
        const available = sheet.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
        if (available <= 0) return;
        // CSS zoom scales the page's visual box and scroll extent together while
        // keeping all line wrapping in fixed 794px layout coordinates.
        const zoom = Math.min(1, available / A4_PAGE.width);
        if (Math.abs(Number(sheet.dataset.paperPreviewZoom || 0) - zoom) < 0.0001) return;
        sheet.dataset.paperPreviewZoom = String(zoom);
        sheet.style.setProperty('--paper-preview-zoom', String(zoom));
    }

    function buildPaperDraftSections(cart, questionsMap, paperType) {
        const sections = new Map();
        const members = new Map();
        const groupedKeys = new Map();
        const validItems = cart.filter(item => questionsMap[item.id]?.content?.trim());
        const groupSection = singlePaperForm(validItems, questionsMap) || 'material_group';
        for (const item of validItems) {
            const data = questionsMap[item.id].bio_group;
            if (questionsMap[item.id].question_type === 'experimental' && !String(data?.id).startsWith('bb43-linked-')) continue;
            if (!data?.id || !data.source_paper_id) continue;
            const key = JSON.stringify([data.source_paper_id, data.id]);
            groupedKeys.set(item.id, key);
            if (!members.has(key)) members.set(key, []);
            members.get(key).push(item);
        }
        const seenGroups = new Set();
        function add(type, item) {
            if (!sections.has(type)) sections.set(type, []);
            sections.get(type).push(item);
        }
        for (const item of validItems) {
            const data = questionsMap[item.id];
            const key = groupedKeys.get(item.id);
            const group = members.get(key);
            if (group?.length > 1) {
                if (seenGroups.has(key)) continue;
                seenGroups.add(key);
                group.sort((a, b) => questionsMap[a.id].bio_group.position - questionsMap[b.id].bio_group.position);
                const target = paperType === 'exam_19' ? singlePaperForm(group, questionsMap) || 'material_group' : groupSection;
                for (const [index, member] of group.entries()) {
                    add(target, {...member, firstInGroup: index === 0, groupSize: group.length, groupIndex: index});
                }
            } else {
                add(data.question_type || 'single_choice', group?.length === 1 ? {...item, firstInGroup: true} : item);
            }
        }
        return sections;
    }

    window.paperItemsInPrintOrder = function () {
        const {cart, questionsMap, meta} = window.PaperStore;
        if (getMissingCartQuestionIds().length || cart.some(item => !questionsMap[item.id]?.content?.trim())) return cart;
        const sections = buildPaperDraftSections(cart, questionsMap, meta.paper_type);
        const order = getPaperTypeOrder([...sections.keys()], meta.paper_type, meta.section_order);
        const original = new Map(cart.map(item => [item.id, item]));
        const sorted = order.flatMap(type => sections.get(type) || []).map(item => original.get(item.id));
        return sorted.length === cart.length ? sorted : cart;
    };

    // Match bio_group_layout._once_per_group. Keep choice panels and solutions
    // independent, even if different questions reuse the same source image.
    function paperSecondaryBody(body, key, group, previous) {
        if (!/^bb43-(shared|linked)-/.test(group.id)) return body;
        const parts = body.split('\n\n'), prior = previous.get(key) || [];
        const lead = (group.material || '').split('\n\n',1)[0];
        if (parts.length > 1 && [...lead].length >= 20 &&
            parts[0].replace(/绘图见Q\d+(?:\.\d+)*。$/, '绘图如下。') === lead) parts.shift();
        previous.set(key, parts);
        let n = 0;
        if ([...parts[0]].length >= 20) {
            while (n+1 < Math.min(parts.length,prior.length) && parts[n] === prior[n]
                && !/^[ \t]*(?:\\begin\{choices\}|\\item\b|\*\*[A-H][.．、）)])/m.test(parts[n])) n++;
        }
        if (n && /^[ \t]*(?:\\begin\{choices\}|\\item\b|\*\*[A-H][.．、）)])/.test(parts[n])
                && /[？?：:]\s*$/.test(parts[n-1])) n--;
        return parts.slice(n).join('\n\n');
    }

    function paperGroupFigures(body, material, seen) {
        const figure = /^[ \t]*!\[[^\]\r\n]*\]\((\/?static\/(?:uploads|test_uploads)\/[^)\s]+)\)[ \t]*(?:\r?\n|$)/gm;
        for (const m of material.matchAll(figure)) seen.add(m[1]);
        if (!body.includes('![')) return body;
        const option = body.search(/^[ \t]*(?:\\begin\{choices\}|\\item\b|\*\*[A-H][.．、）)])/m);
        let stem = option < 0 ? body : body.slice(0,option);
        const tail = option < 0 ? '' : body.slice(option);
        const refs = [...stem.matchAll(figure)].map(m=>m[1]);
        const repeated = new Set(refs.filter(path=>seen.has(path)));
        refs.forEach(path=>seen.add(path));
        if (!repeated.size) return body;
        stem = stem.replace(figure,(match,path)=>repeated.has(path) ? '' : match);
        if (!stem.trim() && !tail) return body;
        if (!stem.includes('![')) stem = stem.replaceAll('根据下图','根据上图');
        stem = stem.replace(/^[ \t]*第\s*\d+\s*题的[^。\n]{1,16}图\s+[a-z][–—-][a-z][ \t]*$/gm,'');
        return (stem+tail).replace(/\n{3,}/g,'\n\n').trim();
    }

    // Resolve only members of this source and group, after final section ordering.
    function paperGroupAssignments(sections, order, questions, paperType) {
        const previous = new Map();
        const assignments = new Map(), byGroup = new Map(), figures = new Map();
        let printed = 0;
        for (const section of order) {
            if (paperType === 'exam_19' && sections.has(section)) {
                printed = ({single_choice:0, multi_choice:8, fill_in_blank:11, detailed_answer:14})[section] ?? printed;
            }
            for (const item of sections.get(section) || []) {
                printed++;
                const q = questions[item.id], group = q?.bio_group;
                const grouped = group && (item.firstInGroup || item.groupSize > 1);
                if (!grouped && (group || !q?.source_paper?.id)) continue;
                const key = JSON.stringify(grouped ? [group.source_paper_id,group.id] : [q.source_paper.id,null]);
                if (!byGroup.has(key)) byGroup.set(key, new Map());
                const assigned = byGroup.get(key);
                const number = String(group?.paper_number || q.paper_number || q.original_number || '').trim();
                assigned.set(number,assigned.has(number) ? null : printed);
                let content = q.paper_content ?? q.content;
                if (grouped) {
                    if (!figures.has(key)) figures.set(key,new Set());
                    const material = item.firstInGroup ? group.paper_material ?? group.material ?? '' : '';
                    const body = group.paper_body ?? window.BioBank.withoutGroupMaterial(q);
                    content = paperGroupFigures(paperSecondaryBody(body, key, group, previous), material, figures.get(key));
                }
                assignments.set(item.id, {numbers:assigned,content});
            }
        }
        return assignments;
    }

    function paperGroupView(q, assigned) {
        const group = q.bio_group;
        if (!assigned) return {content:q.paper_content ?? q.content};
        const local = !group && new Set([...q.content.matchAll(/!\[[^\]\n]*?第\s*(\d+)\s*题[^\]\n]*\]\(/g)].map(m=>m[1]));
        // Mirror bio_group_text.bind_references. Keep formulas, code and URLs literal.
        const protectedParts = /(\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\]\([^\n)]*\)|https?:\/\/\S+)/g;
        const ref = /(?:(?:原卷?)?第\s*|(?=^\d{1,4}\s*题[的中所])|(?<=认可)(?=\d{1,4}\s*题所))(\d{1,4}(?:[（(]\d+[）)])?)\s*题(所说的|所述的|中提到的)?/gm;
        function bind(text) {
            if (!text?.includes('题')) return text || '';
            return text.split(protectedParts).map((part,i) => i % 2 ? part : part.replace(ref, (_, number, clause) =>
                assigned.numbers.get(number) != null ? '第' + assigned.numbers.get(number) + '题' + (clause || '') :
                    !group ? (local.has(number) ? '题中所给' : '原卷第'+number+'题') + (clause || '') :
                    clause ? '' : '本组材料'
            )).join('');
        }
        if (!group) return {content:bind(assigned.content)};
        return {
            title:bind(group.paper_title ?? group.title),
            material:bind(group.paper_material ?? group.material),
            content:bind(assigned.content),
        };
    }

    // Only generated source captions change with selection and section order.
    // Preserve descriptive captions and the original title on the source record.
    function paperGroupTitle(title, start, count = 1) {
        const original = String(title || '').trim();
        const numbered = /^(?:(?:原卷?\s*)?第\s*\d+(?:\s*[-–—~～至]\s*\d+)?\s*题(?:\s*(?:共用)?材料)?|(?:题干\s*)?\d+\s*[-–—~～至]\s*\d+|(?:共用)?材料)$/;
        if (original && !numbered.test(original)) return original;
        return count > 1 ? `第 ${start}–${start + count - 1} 题共用材料` : `第 ${start} 题材料`;
    }

    function renderMtfOptions(raw, qid, layouts) {
        const markers = [...raw.matchAll(/^[ \t]*\*\*([A-Z])[.．、)）]\*\*(?=[ \t]|\r?$)[ \t]*/gm)];
        const start = markers.map(m => m[1]).lastIndexOf('A');
        const parts = markers.slice(start);
        if (parts.length < 2 || parts.some((m, i) => m[1] !== String.fromCharCode(65 + i))) return '';
        const render = text => window.parseMarkdownWithMath(text.trim(), layouts, paperContentReferenceContext(text, qid));
        const bodies = parts.map((m,i) => raw.slice(m.index + m[0].length, parts[i+1]?.index ?? raw.length).trim());
        const panel = bodies.length === 4 && bodies.every(text => /^!\[[^\]]*\]\([^)]+\)$/.test(text)) &&
            bodies.every(text => Number(layouts[window.ImageLayoutTools.key(text.slice(text.indexOf('](')+2,-1))]?.width_cm || 0) <= 7.5);
        const rows = parts.map((m, i) => {
            const text = bodies[i];
            return `<div class="paper-edit-statement"><span>${m[1]}.</span><div>${render(text)}</div></div>`;
        }).join('');
        return render(raw.slice(0, parts[0].index)) + (panel ? `<div class="paper-graph-panel">${rows}</div>` : rows);
    }

    function renderPaperEditor(cart, meta, totalCount, totalScore) {
        if (cart.length === 0) {
            return `
                <div class="a4-paper-sheet w-full max-w-[794px] h-[1123px] bg-white text-slate-900 px-10 py-12 shadow-2xl rounded-sm border border-slate-300 font-serif leading-relaxed relative overflow-hidden select-none">
                    <div class="paper-page-header">${renderA4Header(meta, totalCount, totalScore, '…')}</div>
                </div>
            `;
        }

        const grouped = buildPaperDraftSections(cart, window.PaperStore.questionsMap, meta.paper_type);
        const singleForm = singlePaperForm([...grouped.values()].flat(), window.PaperStore.questionsMap);
        const typeOrder = getPaperTypeOrder([...grouped.keys()], meta.paper_type, meta.section_order).filter(type => grouped.has(type));
        const assignments = paperGroupAssignments(grouped, typeOrder, window.PaperStore.questionsMap, meta.paper_type);
        const paperViews = new Map();
        for (const type of typeOrder) {
            for (const item of grouped.get(type)) {
                const q = window.PaperStore.questionsMap[item.id];
                const view = paperGroupView(q, assignments.get(item.id));
                if (!item.firstInGroup) {
                    delete view.material;
                    delete view.title;
                }
                view.scope = q.bio_group && (item.firstInGroup || item.groupSize > 1)
                    ? JSON.stringify([q.bio_group.source_paper_id, q.bio_group.id]) : String(item.id);
                paperViews.set(item.id, view);
            }
        }
        window.BioPaperFigures.number([...paperViews.values()]);
        const blocks = [];
        const secNums = [...'一二三四五六七八九十'];
        // Match Word's section labels and scoring text for each paper type.
        const sectionNames = {
            single_choice:'单选题', multi_choice:'多选题', mtf:'MTF（逐项判断）',
            fill_in_blank:'填空题', detailed_answer:'解答题', experimental:'实验题', material_group:'材料题组'
        };
        const sectionRules = {
            single_choice:'每题选择一项。', multi_choice:'每题选出所有符合题意的选项。',
            mtf:'按顺序为各陈述填写 T 或 F。', detailed_answer:'解答应写出文字说明、证明过程或演算步骤。',
            experimental:'每项实验计为一道题，请按顺序回答各小问。', material_group:'阅读材料后完成各小题。'
        };
        let secIdx = 0;
        const isExam19 = (meta.paper_type === 'exam_19');
        let globalQIndex = 1;

        typeOrder.forEach((qType, sectionIndex) => {
            const items = grouped.get(qType);
            if (!items || items.length === 0) return;

            // For exam_19: set fixed starting question number according to Gaokao rules
            if (isExam19) {
                if (qType === 'single_choice') globalQIndex = 1;
                else if (qType === 'multi_choice') globalQIndex = 9;
                else if (qType === 'fill_in_blank') globalQIndex = 12;
                else if (qType === 'detailed_answer') globalQIndex = 15;
            }

            const secNum = secNums[secIdx] || (secIdx + 1);
            secIdx++;

            const typeLabel = escapeHtml(sectionNames[qType] || getQuestionTypeCn(qType));
            const safeType = escapeHtml(qType);
            const count = items.length;
            const scores = items.map(item => normalizePaperScore(item.score, 5));
            const secScore = formatPaperScore(scores.reduce((sum, score) => sum + score, 0));
            const mixedScores = new Set(scores).size > 1;
            const unitText = mixedScores ? '' : `每小题 ${scores[0]} 分，`;
            const materialSection = qType === 'material_group' && items.length === items[0]?.groupSize;

            let secHeaderText = typeLabel;
            if (meta.paper_type !== 'quiz') {
                secHeaderText = qType === 'experimental'
                    ? `${secNum}、${typeLabel}：共 ${count} 项实验，合计 ${secScore} 分。`
                    : `${secNum}、${typeLabel}：本题共 ${count} 小题，${unitText}共 ${secScore} 分。`;
                if (sectionRules[qType]) secHeaderText += ' ' + sectionRules[qType];
            }

            if (!singleForm) blocks.push({
                type: 'section_title',
                qType: qType,
                html: `
                    <div class="paper-sec-block mb-3 flex items-start gap-3" data-qtype="${safeType}">
                        <h3 class="flex-1 min-w-0 font-bold text-[13.5px] font-serif mt-2 mb-2 text-slate-900 leading-snug">${secHeaderText}</h3>
                        ${isExam19 ? '' : `
                        <div class="paper-section-controls flex shrink-0 gap-1 print:hidden" aria-label="${typeLabel}大题排序">
                            <button type="button" data-section-move="up" onclick="window.movePaperSection(this.closest('[data-qtype]').dataset.qtype, 'up')" ${sectionIndex === 0 ? 'disabled' : ''}
                                class="min-h-[44px] min-w-[44px] px-2 rounded-lg text-xs font-sans text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-default" aria-label="上移${typeLabel}大题" title="上移整个大题">↑ 上移</button>
                            <button type="button" data-section-move="down" onclick="window.movePaperSection(this.closest('[data-qtype]').dataset.qtype, 'down')" ${sectionIndex === typeOrder.length - 1 ? 'disabled' : ''}
                                class="min-h-[44px] min-w-[44px] px-2 rounded-lg text-xs font-sans text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-default" aria-label="下移${typeLabel}大题" title="下移整个大题">↓ 下移</button>
                        </div>`}
                    </div>
                `
            });

            items.forEach((item, subIdx) => {
                const q = window.PaperStore.questionsMap[item.id];
                const imageLayouts = effectivePaperImages(item, q);
                const startIndex = subIdx - (item.groupIndex || 0);
                const endIndex = startIndex + (item.groupSize || 1) - 1;
                const groupView = paperViews.get(item.id);
                const rawContent = groupView.content;
                const questionType = q.question_type || 'single_choice';
                const writtenType = isWrittenQuestionType(questionType);
                const material = groupView.material;
                const groupHeading = item.firstInGroup && material
                    ? `<div class="paper-group-material mb-2"><h4 class="font-bold">${escapeHtml(paperGroupTitle(groupView.title, globalQIndex, item.groupSize))}</h4>${formatQuestionContentHtml(material, q.id, 'center', false, false, getQuestionFigSize(q), imageLayouts)}</div>`
                    : '';
                const figAlign = item.saved_figure?.figure_align ?? getQuestionFigAlign(q);
                const figSize = item.saved_figure?.figure_size ?? getQuestionFigSize(q);
                const figureMetrics = getDetachedFigureMetrics(rawContent, figAlign, figSize);
                const renderedFigAlign = figureMetrics.effectiveAlign;

                let solSpaceCm = 0;
                let isSolSpaceEmbedded = false;

                if (writtenType) {
                    const defaultFallback = meta.paper_type === 'exam_19' ? '0.0' : '7.0';
                    const defaultSpace = parseFloat(meta.solution_space_default !== undefined ? meta.solution_space_default : defaultFallback);
                    solSpaceCm = normalizePaperSolutionSpace(item.solution_space !== undefined ? item.solution_space : defaultSpace);

                    if (questionType !== 'experimental' && solSpaceCm > 0 && ['bottom_left', 'center', 'bottom_right'].includes(renderedFigAlign)) {
                        isSolSpaceEmbedded = true;
                    }
                }

                const isChoiceQuestion = questionType === 'single_choice' || questionType === 'multi_choice';
                const choiceContentParts = isChoiceQuestion
                    ? splitChoiceContentForPaperPreview(rawContent)
                    : { stemRaw: rawContent, choicesRaw: '' };
                const statements = questionType === 'mtf' ? renderMtfOptions(rawContent, q.id, imageLayouts) : '';
                let contentRes = statements || (q ? formatQuestionContentHtml(choiceContentParts.stemRaw, q.id, figAlign, isSolSpaceEmbedded, true, figSize, imageLayouts) : '');
                const separatedChoicesHtml = q && choiceContentParts.choicesRaw
                    ? formatQuestionContentHtml(choiceContentParts.choicesRaw, q.id, figAlign, false, false, figSize, imageLayouts)
                    : '';
                let contentHtml = '';
                let embeddedImgHtml = '';

                if (isSolSpaceEmbedded && typeof contentRes === 'object') {
                    contentHtml = contentRes.stemHtml;
                    embeddedImgHtml = contentRes.imgHtml || '';
                } else {
                    contentHtml = typeof contentRes === 'string' ? contentRes : (contentRes.stemHtml || '');
                }

                let stemLine = '';
                if (questionType === 'mtf') {
                    // Only the generated statement marker, preserving bold emphasis in the body.
                    contentHtml = contentHtml.replace(/<strong>([A-Z][.．、)）])<\/strong>(?=\s|<|$)/g, '$1');
                }
                if (isChoiceQuestion) {
                    let stemContent = contentHtml;
                    let choicesGrid = separatedChoicesHtml;
                    if (!choicesGrid && (contentHtml.includes('choices-grid') || contentHtml.includes('katex-choices-grid') || contentHtml.includes('grid-cols-'))) {
                        const match = contentHtml.match(/([\s\S]*?)(<(?:div|p)[^>]*class="[^"]*(?:choices-grid|katex-choices-grid|grid-cols-[124])"[\s\S]*)/i);
                        if (match) {
                            stemContent = match[1];
                            choicesGrid = match[2];
                        }
                    }
                    stemLine = `
                        <div class="paper-choice-stem-row">${stemContent}</div>
                        <div class="paper-choice-options-row">${choicesGrid}</div>
                    `;
                } else {
                    stemLine = contentHtml;
                }

                let solutionBlankHtml = '';
                if (writtenType) {
                    const spacePx = Math.round(solSpaceCm * 96 / 2.54);
                    const isZero = solSpaceCm <= 0;

                    let embeddedImgContainer = '';
                    if (isSolSpaceEmbedded && embeddedImgHtml) {
                        const posClass = renderedFigAlign === 'center'
                            ? 'left-1/2 -translate-x-1/2'
                            : (renderedFigAlign === 'bottom_left' ? 'left-3' : 'right-3');
                        embeddedImgContainer = `
                            <div class="absolute ${posClass} top-2 z-10" data-solution-space-figure>
                                ${embeddedImgHtml}
                            </div>
                        `;
                    }

                    const embeddedFigureHeight = figureMetrics.count > 0
                        ? Math.max(180, figureMetrics.blockHeight)
                        : 180;
                    const minHeightStyle = (isSolSpaceEmbedded && embeddedImgHtml)
                        ? `min-height: ${Math.max(spacePx, embeddedFigureHeight)}px; height: ${Math.max(spacePx, embeddedFigureHeight)}px;`
                        : (isZero ? 'min-height: 20px;' : `height: ${spacePx}px;`);

                    solutionBlankHtml = `
                        <div class="solution-space-zone group/blank relative mt-2 mb-1 ${isZero ? 'py-1 border-b border-dashed border-slate-200 hover:border-sky-300' : 'rounded-lg border border-dashed border-sky-300/80 bg-sky-50/20'} transition-all" data-solution-space-zone-qid="${q ? q.id : 0}" data-solution-space-total-px="${isZero ? 0 : Math.max(spacePx, isSolSpaceEmbedded && embeddedImgHtml ? embeddedFigureHeight : 0)}" data-solution-space-cm="${solSpaceCm}" style="${minHeightStyle}">
                            ${embeddedImgContainer}
                            <!-- Anchor controls to the zone's top edge. They stay out
                                 of document flow, so preview pagination remains stable. -->
                            <div class="solution-space-controls absolute right-2 top-2 opacity-0 group-hover/blank:opacity-100 focus-within:opacity-100 transition-opacity flex items-center space-x-1 whitespace-nowrap bg-white/95 backdrop-blur-sm px-2 py-0.5 rounded-lg border border-slate-200 shadow-sm text-[10px] font-sans select-none z-20" data-solution-space-controls-qid="${q ? q.id : 0}">
                                <span class="text-slate-400 mr-1 font-medium">留白微调:</span>
                                <button type="button" data-solution-space-delta="-1" onclick="event.stopPropagation(); window.updateQuestionSolutionSpace(${q ? q.id : 0}, -1.0)" class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 hover:bg-brand-100 hover:text-brand-700 font-bold transition-all" title="减少 1cm 留白">
                                    - 1cm
                                </button>
                                <button type="button" data-solution-space-delta="-0.5" onclick="event.stopPropagation(); window.updateQuestionSolutionSpace(${q ? q.id : 0}, -0.5)" class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 hover:bg-brand-100 hover:text-brand-700 font-bold transition-all" title="减少 0.5cm 留白">
                                    - 0.5
                                </button>
                                <span class="inline-flex w-14 justify-center px-1 font-bold text-brand-600" data-solution-space-value="${q ? q.id : 0}"><input type="number" min="0" max="30" step="0.5" value="${solSpaceCm.toFixed(1)}" data-solution-space-input="${q ? q.id : 0}" aria-label="本题留白厘米，0到30" class="paper-solution-space-input" onclick="event.stopPropagation()" onkeydown="event.stopPropagation(); if(event.key==='Enter') this.blur()" onchange="window.setQuestionSolutionSpace(${q ? q.id : 0}, this.value)"></span><span>cm</span>
                                <button type="button" data-solution-space-delta="0.5" onclick="event.stopPropagation(); window.updateQuestionSolutionSpace(${q ? q.id : 0}, 0.5)" class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 hover:bg-brand-100 hover:text-brand-700 font-bold transition-all" title="增加 0.5cm 留白">
                                    + 0.5
                                </button>
                                <button type="button" data-solution-space-delta="1" onclick="event.stopPropagation(); window.updateQuestionSolutionSpace(${q ? q.id : 0}, 1.0)" class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 hover:bg-brand-100 hover:text-brand-700 font-bold transition-all" title="增加 1cm 留白">
                                    + 1cm
                                </button>
                            </div>
                            <div class="absolute inset-0 flex items-center justify-center pointer-events-none ${isZero ? 'opacity-0 group-hover/blank:opacity-70' : 'opacity-40 group-hover/blank:opacity-80'} transition-opacity">
                                <span class="text-[10px] font-sans text-sky-700 font-medium tracking-wider select-none">
                                    <i class="fa-solid fa-pen-ruler mr-1"></i> ${typeLabel}留白区域 (${solSpaceCm.toFixed(1)} cm)
                                </span>
                            </div>
                        </div>
                    `;
                }

                const itemHtml = `
                    <div class="paper-q-item group relative text-[13px] leading-normal font-serif p-2 rounded-xl border border-transparent hover:border-brand-200 hover:bg-brand-50/30 transition-all duration-200 mb-2 ${materialSection ? '' : 'cursor-grab active:cursor-grabbing'}"
                        draggable="${!materialSection}"
                        data-print-number="${globalQIndex}" data-qid="${q ? q.id : ''}"
                        data-qtype="${safeType}"
                        data-sub-index="${subIdx}"
                        ondragstart="onPaperCanvasDragStart(event, ${q ? q.id : 0}, ${subIdx}, this.dataset.qtype)"
                        ondragover="onPaperCanvasDragOver(event)"
                        ondragenter="onPaperCanvasDragEnter(event)"
                        ondragleave="onPaperCanvasDragLeave(event)"
                        ondragend="onPaperCanvasDragEnd(event)"
                        ondrop="onPaperCanvasDrop(event)">

                        <!-- Hover Action Bar: Drag Handle & Quick Move/Remove Buttons -->
                        <div class="paper-canvas-toolbar absolute right-2 top-2 opacity-0 group-hover:opacity-100 transition-opacity flex items-center space-x-1.5 px-2.5 py-1 rounded-lg text-[10px] font-sans select-none z-10">
                            ${materialSection ? '' : `
                            <span class="toolbar-label font-medium mr-0.5"><i class="fa-solid fa-grip-vertical"></i> 按住拖拽排序</span>
                            <button onclick="event.stopPropagation(); window.movePaperQuestionWithinType(this.closest('[data-qtype]').dataset.qtype, ${startIndex}, 'up')" ${startIndex === 0 ? 'disabled' : ''} class="toolbar-btn p-0.5 disabled:opacity-30" title="上移">
                                <i class="fa-solid fa-chevron-up"></i>
                            </button>
                            <button onclick="event.stopPropagation(); window.movePaperQuestionWithinType(this.closest('[data-qtype]').dataset.qtype, ${endIndex}, 'down')" ${endIndex === items.length - 1 ? 'disabled' : ''} class="toolbar-btn p-0.5 disabled:opacity-30" title="下移">
                                <i class="fa-solid fa-chevron-down"></i>
                            </button>`}
                            ${q ? `<button type="button" class="toolbar-btn paper-choice-tool" onclick="event.stopPropagation(); PaperChoices.replace(${q.id})">换题</button>
                            <button type="button" class="toolbar-btn paper-choice-tool" onclick="event.stopPropagation(); PaperChoices.edit(${q.id})">编辑试题</button>` : ''}
                            <button onclick="event.stopPropagation(); window.removeFromCart(${q ? q.id : 0})" class="toolbar-btn p-0.5 hover:text-rose-500" title="移出试题篮">
                                <i class="fa-solid fa-xmark"></i>
                            </button>
                        </div>

                        ${groupHeading}
                        <div class="paper-edit-line">
                            <span class="font-normal mr-1 text-slate-900 shrink-0">${globalQIndex}.</span>
                            <div class="inline flex-1">
                                ${questionType === 'experimental' ? `<div class="paper-experiment-body">${stemLine}</div>` : stemLine}
                                ${solutionBlankHtml}
                            </div>
                        </div>
                    </div>
                `;

                blocks.push({
                    type: 'question',
                    qType: qType,
                    html: groupView._printed_labels ? window.BioPaperFigures.images(itemHtml, groupView) : itemHtml
                });

                globalQIndex++;
            });
        });

        const initialContent = blocks.map((block, index) => `
            <div class="paper-page-block flow-root" data-paper-block-index="${index}" data-paper-block-type="${block.type}" data-paper-block-qtype="${escapeHtml(block.qType || '')}">
                ${block.html}
            </div>
        `).join('');

        // A continuous editing surface. Only the printed PDF defines page breaks.
        return `
            <div class="a4-paper-sheet a4-paper-sheet--expanded font-serif relative select-none mb-8">
                <div class="paper-page-header">${renderA4Header(meta, totalCount, totalScore, '…')}</div>
                <div class="paper-page-content space-y-1.5 text-[13px]">
                    ${initialContent}
                </div>
            </div>
        `;
    }

    window.movePaperSection = function (qType, direction) {
        const store = window.PaperStore;
        if (store.meta.paper_type === 'exam_19' || !['up', 'down'].includes(direction)) return;
        const present = [...buildPaperDraftSections(store.cart, store.questionsMap, store.meta.paper_type).keys()];
        const order = getPaperTypeOrder(present, store.meta.paper_type, store.meta.section_order);
        const visible = order.filter(type => present.includes(type));
        const index = visible.indexOf(qType);
        const targetIndex = index + (direction === 'up' ? -1 : 1);
        if (index < 0 || targetIndex < 0 || targetIndex >= visible.length) return;
        const from = order.indexOf(qType);
        order.splice(from, 1);
        const to = order.indexOf(visible[targetIndex]);
        order.splice(direction === 'up' ? to : to + 1, 0, qType);
        store.meta.section_order = order;
        saveMetaToStorage();
        window.renderPaperCanvas();
        const focusSection = () => {
            const section = Array.from(document.querySelectorAll('.paper-sec-block'))
                .find(element => element.dataset.qtype === qType);
            if (!section) return;
            section.scrollIntoView({ block: 'nearest' });
            const buttons = Array.from(section.querySelectorAll('[data-section-move]'));
            const button = buttons.find(item => item.dataset.sectionMove === direction && !item.disabled)
                || buttons.find(item => !item.disabled);
            if (button) button.focus({ preventScroll: true });
        };
        // Follow the moved heading after the canvas has restored its scroll position.
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusSection);
        else focusSection();
    };

    // Reorder Items strictly within the same Question Type section
    function reorderItemsWithinType(cart, qType, fromSubIdx, toSubIdx) {
        const itemsOfType = buildPaperDraftSections(cart, window.PaperStore.questionsMap, window.PaperStore.meta.paper_type).get(qType) || [];

        if (fromSubIdx < 0 || fromSubIdx >= itemsOfType.length || toSubIdx < 0 || toSubIdx >= itemsOfType.length) {
            return cart;
        }

        // In a single-form paper a shared passage stays in sequence with standalone
        // questions. Move its complete block, then retain only the saved cart data.
        const originals = new Map(cart.map(item => [item.id, item]));
        const participating = new Set(itemsOfType.map(item => item.id));
        const start = i => i - (itemsOfType[i].groupIndex || 0);
        const from = start(fromSubIdx);
        const to = start(toSubIdx);
        if (from === to) return cart;
        const size = itemsOfType[from].groupSize || 1;
        const insertion = from < to ? to + (itemsOfType[to].groupSize || 1) - size : to;
        const moved = itemsOfType.splice(from, size);
        itemsOfType.splice(insertion, 0, ...moved);

        const newCart = [...cart];
        let subIdx = 0;
        cart.forEach((item, idx) => {
            if (participating.has(item.id)) {
                newCart[idx] = originals.get(itemsOfType[subIdx].id);
                subIdx++;
            }
        });

        return newCart;
    }

    // Move Question Order within same question type
    window.movePaperQuestionWithinType = function (qType, subIndex, direction) {
        const cart = window.PaperStore.cart;
        const targetSubIdx = direction === 'up' ? subIndex - 1 : subIndex + 1;
        window.PaperStore.cart = reorderItemsWithinType(cart, qType, subIndex, targetSubIdx);
        saveCartToStorage();
        renderPart3QuestionStream();
        window.renderPaperCanvas();
    };

    // Real-Time Dynamic Drag and Drop for A4 Paper Canvas Items (Restricted to same question type)
    let draggedItemData = null;
    let dragPlaceholder = null;

    function resetPaperDragTarget() {
        if (!draggedItemData) return;
        draggedItemData.target = null;
        const source = draggedItemData.element;
        if (dragPlaceholder && source.isConnected && source.parentNode) {
            source.parentNode.insertBefore(dragPlaceholder, source);
        }
    }

    function getPaperDragTargetPosition(cart, questionsMap, qType, sourceId, targetId, placeAfter) {
        const items = buildPaperDraftSections(cart, questionsMap, window.PaperStore.meta.paper_type).get(qType) || [];
        const fromIndex = items.findIndex(item => item.id === sourceId);
        const targetIndex = items.findIndex(item => item.id === targetId);
        if (fromIndex < 0 || targetIndex < 0 || sourceId === targetId) return null;
        const fromStart = fromIndex - (items[fromIndex].groupIndex || 0);
        const toStart = targetIndex - (items[targetIndex].groupIndex || 0);
        if (fromStart === toStart) return null;
        const insertionIndex = toStart + (placeAfter ? items[toStart].groupSize || 1 : 0);
        const toIndex = insertionIndex - (fromStart < insertionIndex ? 1 : 0);
        if (toIndex >= fromStart && toIndex < fromStart + (items[fromStart].groupSize || 1)) return null;
        return { fromIndex, toIndex };
    }

    window.onPaperCanvasDragStart = function (e, qid, subIndex, qType) {
        const card = e.currentTarget.closest('.paper-q-item');
        if (!card) return;

        draggedItemData = { 
            qid: parseInt(qid, 10),
            qType: qType,
            element: card,
            target: null
        };

        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(qid));

        // Create or reuse dynamic drop placeholder
        if (!dragPlaceholder) {
            dragPlaceholder = document.createElement('div');
            dragPlaceholder.className = 'paper-drag-placeholder border-2 border-dashed border-brand-500 bg-brand-50/70 rounded-xl my-2 flex items-center justify-center text-xs font-semibold text-brand-600 shadow-inner transition-all duration-200 select-none';
            dragPlaceholder.style.height = `${Math.max(48, card.offsetHeight - 8)}px`;
            dragPlaceholder.innerHTML = '<span class="flex items-center space-x-1.5"><i class="fa-solid fa-arrow-down-long text-brand-500 animate-bounce"></i> <span>释放在同题型内插入试题</span></span>';
            // The placeholder is a sibling of the card, so its drop does not
            // bubble through the card's inline handlers.
            dragPlaceholder.addEventListener('dragover', event => {
                if (draggedItemData && draggedItemData.target) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                }
            });
            dragPlaceholder.addEventListener('drop', event => window.onPaperCanvasDrop(event));
        }

        // Apply drag style to current card after browser creates drag ghost image
        setTimeout(() => {
            if (card.isConnected && draggedItemData && draggedItemData.element === card) {
                card.classList.add('opacity-30', 'scale-[0.98]', 'bg-slate-100');
                if (card.parentNode) {
                    card.parentNode.insertBefore(dragPlaceholder, card);
                }
            }
        }, 0);
    };

    window.onPaperCanvasDragOver = function (e) {
        e.preventDefault();
        if (!draggedItemData || !dragPlaceholder) return;

        const targetCard = e.target.closest('.paper-q-item');
        if (!targetCard || targetCard === draggedItemData.element) {
            if (!dragPlaceholder.contains(e.target)) resetPaperDragTarget();
            return;
        }

        // Strict boundary: check if targetCard belongs to the SAME question type section!
        const targetQType = targetCard.dataset.qtype;
        if (targetQType !== draggedItemData.qType) {
            // Different question type section! Disallow drag placeholder insertion
            e.dataTransfer.dropEffect = 'none';
            resetPaperDragTarget();
            return;
        }

        e.dataTransfer.dropEffect = 'move';
        const rect = targetCard.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        draggedItemData.target = {
            qid: parseInt(targetCard.dataset.qid, 10),
            placeAfter: e.clientY >= midY
        };

        if (e.clientY < midY) {
            if (targetCard.previousElementSibling !== dragPlaceholder) {
                targetCard.parentNode.insertBefore(dragPlaceholder, targetCard);
            }
        } else {
            if (targetCard.nextElementSibling !== dragPlaceholder) {
                targetCard.parentNode.insertBefore(dragPlaceholder, targetCard.nextElementSibling);
            }
        }
    };

    window.onPaperCanvasDragEnter = function (e) {
        e.preventDefault();
    };

    window.onPaperCanvasDragLeave = function (e) {
        e.preventDefault();
    };

    window.onPaperCanvasDragEnd = function (e, didDrop = false) {
        const drag = draggedItemData;
        if (!drag) return;
        const card = e.currentTarget.closest('.paper-q-item');
        if (card) {
            card.classList.remove('opacity-30', 'scale-[0.98]', 'bg-slate-100');
        }

        if (dragPlaceholder && dragPlaceholder.parentNode) {
            dragPlaceholder.parentNode.removeChild(dragPlaceholder);
        }
        draggedItemData = null;
        dragPlaceholder = null;
        // Each question has its own page-block wrapper. Resolve the insertion
        // against the cart's same-type IDs, independently of wrappers or pages.
        const position = didDrop && drag.target ? getPaperDragTargetPosition(
            window.PaperStore.cart, window.PaperStore.questionsMap,
            drag.qType, drag.qid, drag.target.qid, drag.target.placeAfter
        ) : null;
        const reordered = position && position.fromIndex !== position.toIndex;
        if (reordered) {
            window.PaperStore.cart = reorderItemsWithinType(
                window.PaperStore.cart, drag.qType, position.fromIndex, position.toIndex
            );
            saveCartToStorage();
        }
        renderPart3QuestionStream();
        window.renderPaperCanvas();
        if (reordered && window.showToast) window.showToast('试题顺序已更新', 'info');
    };

    window.onPaperCanvasDrop = function (e) {
        e.preventDefault();
        const drag = draggedItemData;
        const targetCard = e.target.closest('.paper-q-item');
        const onPlaceholder = dragPlaceholder && dragPlaceholder.contains(e.target);
        // A final drop can follow the last dragover at a different position.
        // Never commit a stale target when released on the source or elsewhere.
        const validDrop = Boolean(drag && drag.target && (onPlaceholder || (
            targetCard && targetCard !== drag.element
            && targetCard.dataset.qtype === drag.qType
            && parseInt(targetCard.dataset.qid, 10) === drag.target.qid
        )));
        window.onPaperCanvasDragEnd(e, validDrop);
    };

    // Solution Space Handlers
    function normalizePaperSolutionSpace(value, fallback = 0) {
        const numeric = Number(value);
        const safeFallback = Number.isFinite(Number(fallback)) ? Number(fallback) : 0;
        return Math.round(Math.max(0, Math.min(30, Number.isFinite(numeric) ? numeric : safeFallback)) * 10) / 10;
    }

    function restoreSolutionSpaceControlViewport(qid, anchorTop, activeDelta) {
        if (!Number.isFinite(anchorTop)) return;

        const restoreAnchor = () => {
            const nextControl = document.querySelector(`[data-solution-space-controls-qid="${qid}"]`);
            if (!nextControl) return;
            const shift = nextControl.getBoundingClientRect().top - anchorTop;
            if (Math.abs(shift) > 0.5) {
                let scrollParent = nextControl.parentElement;
                while (scrollParent) {
                    const style = window.getComputedStyle(scrollParent);
                    const canScroll = /(auto|scroll)/.test(style.overflowY || '') &&
                        scrollParent.scrollHeight > scrollParent.clientHeight + 1;
                    if (canScroll) {
                        scrollParent.scrollTop += shift;
                        break;
                    }
                    scrollParent = scrollParent.parentElement;
                }
            }
            if (activeDelta !== null && activeDelta !== undefined) {
                if (activeDelta === 'input') {
                    const input = nextControl.querySelector('[data-solution-space-input]');
                    if (input) input.focus({preventScroll: true});
                }
                const nextButton = Array.from(
                    nextControl.querySelectorAll('[data-solution-space-delta]')
                ).find(button => button.getAttribute('data-solution-space-delta') === String(activeDelta));
                if (nextButton) nextButton.focus({ preventScroll: true });
            }
        };

        // renderPaperCanvas schedules its own scroll restoration. Queue this
        // anchor correction afterwards, then repeat once for late layout.
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
                restoreAnchor();
                requestAnimationFrame(restoreAnchor);
            });
        } else {
            restoreAnchor();
        }
    }

    window.updateQuestionSolutionSpace = function (qid, delta) {
        qid = parseInt(qid, 10);
        const item = window.PaperStore.cart.find(it => it.id === qid);
        if (!item) return;
        const currentControl = document.querySelector(
            `[data-solution-space-controls-qid="${qid}"]`
        );
        const anchorTop = currentControl
            ? currentControl.getBoundingClientRect().top
            : Number.NaN;
        const activeDelta = currentControl && currentControl.contains(document.activeElement)
            ? document.activeElement.getAttribute('data-solution-space-delta')
            : null;
        const defaultSpace = normalizePaperSolutionSpace(window.PaperStore.meta.solution_space_default,
            window.PaperStore.meta.paper_type === 'exam_19' ? 0 : 7);
        let currentSpace = parseFloat(item.solution_space !== undefined ? item.solution_space : defaultSpace);
        if (isNaN(currentSpace)) currentSpace = 7.0;
        
        let newSpace = normalizePaperSolutionSpace(currentSpace + delta);
        item.solution_space = newSpace.toFixed(1);
        saveCartToStorage();
        window.renderPaperCanvas();
        restoreSolutionSpaceControlViewport(qid, anchorTop, activeDelta);
        const q = window.PaperStore.questionsMap[qid];
        const seqNum = (q && q.seq_num !== undefined) ? q.seq_num : qid;
        if (window.showToast) window.showToast(`试题 #${seqNum} 留白高度设为 ${newSpace.toFixed(1)} cm`, 'info');
    };

    window.setQuestionSolutionSpace = function (qid, value) {
        const item = window.PaperStore.cart.find(it => it.id === Number(qid));
        if (!item) return;
        const control = document.querySelector(`[data-solution-space-controls-qid="${Number(qid)}"]`);
        const anchorTop = control ? control.getBoundingClientRect().top : Number.NaN;
        const fallback = window.PaperStore.meta.paper_type === 'exam_19' ? 0 : 7;
        const previous = item.solution_space !== undefined ? item.solution_space
            : normalizePaperSolutionSpace(window.PaperStore.meta.solution_space_default, fallback);
        item.solution_space = normalizePaperSolutionSpace(value, Number(previous)).toFixed(1);
        saveCartToStorage();
        window.renderPaperCanvas();
        restoreSolutionSpaceControlViewport(Number(qid), anchorTop, 'input');
    };

    window.updateGlobalSolutionSpace = function (val) {
        const spaceVal = normalizePaperSolutionSpace(val).toFixed(1);
        window.PaperStore.meta.solution_space_default = spaceVal;
        window.PaperStore.cart.forEach(item => {
            item.solution_space = spaceVal;
        });
        saveMetaToStorage();
        saveCartToStorage();
        // A change event may run between pointerdown and click on another
        // control. Preserve that target, including the print and save buttons.
        const sheet = document.getElementById('a4PaperPreviewSheet');
        const input = sheet?.querySelector('.paper-global-solution-input');
        if (input) input.value = spaceVal;
        const page = sheet?.querySelector('.a4-paper-sheet');
        if (page?.querySelector('.solution-space-zone')) {
            const {cart, meta} = window.PaperStore;
            page.outerHTML = renderPaperEditor(cart, meta, Number(sheet.dataset.totalCount), sheet.dataset.totalScore);
            preparePaperEditor(sheet);
        }
        window.scheduleActiveA4Repagination?.();
        window.showToast?.(`作答留白已设为 ${spaceVal} cm`, 'success');
    };

    function paperMetadataPayload(meta) {
        return {
            title: meta.title,
            subtitle: meta.subtitle,
            paper_type: meta.paper_type,
            section_order: normalizeSectionOrder(meta.section_order),
            show_notice: meta.show_notice !== false,
            include_explanations: meta.include_explanations === true,
            include_answers: false,
            show_secret: meta.show_secret !== false,
            layout: readPaperLayout(meta)
        };
    }

    // A shared illustration belongs to the source paper and its material group.
    // A later addition to the cart should inherit the group's existing adjustment.
    function groupImageMembers(q, key) {
        const group = q.bio_group;
        if (!group?.id || !group.source_paper_id || !group.material) return [];
        const tools = window.ImageLayoutTools;
        if (!tools?.split(group.material).matches.some(match => tools.key(match[1]) === key)) return [];
        return window.PaperStore.cart.filter(other => {
            const member = window.PaperStore.questionsMap[other.id]?.bio_group;
            return member?.id === group.id && member.source_paper_id === group.source_paper_id;
        });
    }

    function effectivePaperImages(item, q) {
        const layouts = {...q.image_layouts, ...item.image_layouts};
        const material = q.bio_group?.material;
        if (material && window.ImageLayoutTools) {
            for (const match of window.ImageLayoutTools.split(material).matches) {
                const key = window.ImageLayoutTools.key(match[1]);
                const source = groupImageMembers(q, key).find(other => other.image_layouts?.[key]);
                if (source) layouts[key] = source.image_layouts[key];
            }
        }
        return layouts;
    }

    function setPaperImageLayout(item, q, key, layout) {
        const members = groupImageMembers(q, key);
        for (const target of members.length ? members : [item]) {
            target.image_layouts = {...target.image_layouts, [key]: layout};
        }
        saveCartToStorage();
    }

    // Helper: build cart questions payload with solution_space
    function buildCartQuestionsPayload() {
        const cart = window.PaperStore.cart;
        const missingIds = getMissingCartQuestionIds();
        if (missingIds.length > 0) {
            throw new Error(`Cannot build paper payload with ${missingIds.length} unloaded question(s)`);
        }
        const defaultSpace = normalizePaperSolutionSpace(window.PaperStore.meta.solution_space_default,
            window.PaperStore.meta.paper_type === 'exam_19' ? 0 : 7).toFixed(1);
        return cart.map((item, idx) => {
            const q = window.PaperStore.questionsMap[item.id];
            return {
                id: item.id,
                score: normalizePaperScore(item.score, sourcePaperScore(q)),
                order: idx + 1,
                figure_align: getQuestionFigAlign(q),
                figure_align_custom: Boolean(q.figure_align_custom || q.custom_figure_align),
                figure_size: getQuestionFigSize(q),
                ...item.saved_figure,
                image_layouts: effectivePaperImages(item, q),
                solution_space: item.solution_space !== undefined ? item.solution_space.toString() : defaultSpace
            };
        });
    }

    const PAPER_PREFLIGHT_HISTORY_KEY = 'mathbank_paper_export_preflights';

    function readPaperPreflightHistory() {
        try {
            const items = JSON.parse(BioPreferences.getItem(PAPER_PREFLIGHT_HISTORY_KEY) || '[]');
            return Array.isArray(items) ? items.filter(item => item && /^[a-f0-9]{32}$/.test(item.id)).slice(0, 5) : [];
        } catch (error) { return []; }
    }

    function rememberPaperExportPreflight(response, payload = null) {
        const report = payload && payload.preflight;
        const headerId = response && response.headers && response.headers.get('X-Export-Preflight-ID');
        const id = report && report.id || headerId;
        if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return '';
        const record = { id, status: report && report.status || 'passed', recorded_at: new Date().toISOString() };
        const history = [record, ...readPaperPreflightHistory().filter(item => item.id !== id)].slice(0, 5);
        try { BioPreferences.setItem(PAPER_PREFLIGHT_HISTORY_KEY, JSON.stringify(history)); } catch (error) {}
        renderPaperExportPreflightHistory();
        return id;
    }

    // A split view can turn into a single question pane on resize. Close
    // the top layer before its parent pane becomes hidden and inert.
    window.addEventListener('resize', () => {
        const menu = document.getElementById('paperExportOptions');
        if (menu?.open) menu.close();
    });

    function mountPaperExportMenu(sheet) {
        const trigger = sheet.querySelector('#paperExportToggle');
        const menu = sheet.querySelector('#paperExportOptions');
        // Native modal focus, Escape, and light dismissal. Keep the menu in the
        // top layer so the narrow preview and the scroll pane cannot clip it.
        trigger.onclick = () => {
            if (menu.open) return;
            const bounds = trigger.getBoundingClientRect();
            menu.showModal();
            trigger.setAttribute('aria-expanded', 'true');
            const left = Math.max(8, Math.min(bounds.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8));
            const top = Math.max(8, Math.min(bounds.bottom + 6, window.innerHeight - menu.offsetHeight - 8));
            menu.style.left = left + 'px';
            menu.style.top = top + 'px';
            menu.style.maxHeight = `calc(100dvh - ${top + 8}px)`;
        };
        menu.onclose = () => {
            trigger.setAttribute('aria-expanded', 'false');
            menu.style.maxHeight = '';
        };
        menu.addEventListener('click', event => {
            if (event.target === menu) {
                const r = menu.getBoundingClientRect();
                if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) menu.close();
            } else if (event.target.closest('#paperExportOptions > button')) menu.close();
        });
        menu.onkeydown = event => {
            if (!['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
            const choices = [...menu.querySelectorAll('button:enabled,summary')].filter(item => item.getClientRects().length);
            if (!choices.length) return;
            event.preventDefault();
            const next = choices.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1);
            choices[event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (next + choices.length) % choices.length].focus();
        };
    }

    function renderPaperExportPreflightHistory() {
        const actions = document.getElementById('paperExportOptions');
        if (!actions) return;
        const old = document.getElementById('paperExportPreflightStatus');
        if (old) old.remove();
        const history = readPaperPreflightHistory();
        if (!history.length) return;
        const panel = document.createElement('details');
        panel.id = 'paperExportPreflightStatus';
        document.getElementById('paperExportToggle').disabled = false;
        const title = document.createElement('summary');
        title.textContent = `导出检查记录（${history.length}）`;
        title.className = 'paper-history-toggle';
        panel.appendChild(title);
        history.forEach(item => {
            const button = document.createElement('button');
            button.type = 'button';
            const time = new Date(item.recorded_at);
            const date = Number.isFinite(time.valueOf()) ? time.toLocaleString('zh-CN', {
                month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit'
            }) : item.id.slice(0, 8);
            const status = {passed:'通过', failed:'需检查', warning:'有提示'}[item.status] || item.status;
            button.title = item.id;
            button.textContent = `${date} · ${status}`;
            button.addEventListener('click', async () => {
                if (panel.querySelector('button:disabled')) return;
                button.disabled = true;
                let detail = panel.querySelector('pre');
                if (!detail) {
                    detail = document.createElement('pre');
                    detail.className = 'mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all';
                    detail.setAttribute('aria-live', 'polite');
                    panel.appendChild(detail);
                }
                detail.textContent = '正在读取预检报告…';
                try {
                    const response = await fetch(`/api/paper/export/preflight/${item.id}`);
                    const data = await response.json();
                    if (!response.ok) throw new Error(data.message || '预检报告读取失败');
                    detail.textContent = JSON.stringify(data.preflight, null, 2);
                    detail.scrollIntoView({block:'nearest'});
                } catch (error) {
                    detail.textContent = error.message || '预检报告读取失败';
                } finally { button.disabled = false; }
            });
            panel.appendChild(button);
        });
        actions.appendChild(panel);
    }

    function paperExportErrorMessage(response, payload, fallback) {
        const id = rememberPaperExportPreflight(response, payload);
        const message = payload && payload.message || fallback;
        return id ? `${message}（预检 ${id}，详见“导出”中的检查记录）` : message;
    }

    // Export PDF, Word, TeX, and Save Handlers
    async function downloadPaperArtifact(payload, blob, filename, pdf = false) {
        let written = false;
        if (typeof window.showSaveFilePicker === 'function') {
            try {
                const handle = await window.showSaveFilePicker({
                    suggestedName: filename,
                    types: [pdf ? {description: 'PDF 试卷', accept: {'application/pdf': ['.pdf']}}
                        : filename.endsWith('.docx') ? {description: 'Word 文档', accept: {'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx']}}
                        : {description: 'ZIP 压缩包', accept: {'application/zip': ['.zip']}}]
                });
                const writable = await handle.createWritable();
                await writable.write(blob);
                await writable.close();
                written = true;
            } catch (error) {
                if (error?.name === 'AbortError') return false;
            }
        }
        if (!written) {
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = filename;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
        }
        try {
            if (payload) await window.BioAnalysis?.onExport?.(payload);
        } catch (error) {
            console.error('Paper use record', error);
            window.showToast?.('已导出文件，点击“保存试卷”可补充用卷记录。', 'warning');
        }
        return true;
    }

    window.exportPaperPdf = async function (target = 'paper', preview = target === 'sheet') {
        const cart = window.PaperStore.cart;
        if (cart.length === 0) {
            if (window.showToast) window.showToast('请先加入试题', 'warning');
            return;
        }

        const targetName = target === 'sheet' ? '答题卡' : target === 'answers' ? '答案' : '试卷';
        const actionKey = `pdf:${target}`;
        if (!beginPaperAction(actionKey, `导出${targetName} PDF`)) return;
        const expectedCartSignature = getPaperCartSignature();

        const tab = preview ? window.open('', '_blank') : null;
        if (preview && !tab) {
            finishPaperAction(actionKey);
            window.showToast?.('请允许浏览器打开预览窗口，或使用 “导出 PDF”。', 'warning');
            return;
        }
        setPdfTabLoadingState(tab, `正在生成${targetName} PDF…`);

        try {
            if (!await ensurePaperCartReady(`导出${targetName} PDF`, expectedCartSignature)) {
                if (tab && !tab.closed) {
                    setPdfTabErrorState(tab, `${targetName} PDF 生成暂停`, null, '请返回组卷页，重新加载已选试题。');
                }
                return;
            }
            if (!preview && window.showToast) {
                window.showToast(`正在生成${targetName} PDF…`, 'info');
            }

            const cartQuestions = buildCartQuestionsPayload();

            const payload = {
                ...paperMetadataPayload(window.PaperStore.meta),
                target,
                preview_answers: preview && target === 'answers',
                questions: cartQuestions
            };

            const res = await fetch(preview && target !== 'sheet' ? '/api/paper/preview/pdf' : '/api/paper/export/pdf', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            const single = preview || target === 'sheet';
            if (res.ok && res.headers.get('content-type')?.includes(single ? 'application/pdf' : 'application/zip')) {
                document.getElementById('paperCompileErrorPanel')?.remove();
                rememberPaperExportPreflight(res);
                const blob = await res.blob();
                if (preview) {
                    if (tab && !tab.closed) {
                        tab.location.href = URL.createObjectURL(blob);
                        window.showToast?.(`${targetName} PDF 已在新窗口打开。`, 'success');
                    }
                } else {
                    const title = (payload.title || '').trim().replace(/[/\\?%*:|"<>]/g, '_') || '试卷';
                    if (await downloadPaperArtifact(payload, blob, title + (single ? '_答题卡.pdf' : '_试题与答案_PDF.zip'), single)) {
                        window.showToast?.(`${targetName} PDF 已导出。`, 'success');
                    }
                }
            } else {
                let errLog = `${targetName} PDF 编译失败`;
                let errData = {};
                try {
                    errData = await res.json();
                    errLog = paperExportErrorMessage(res, errData, errLog);
                } catch (e) {}
                if (tab && !tab.closed) {
                    setPdfTabErrorState(tab, `${targetName} PDF 编译失败`, errData.diagnostic, errLog);
                } else {
                    showPaperExportDiagnostic(errData.diagnostic, errLog);
                }
                if (window.showToast) window.showToast(errLog, 'error');
            }
        } catch (e) {
            if (tab && !tab.closed) tab.close();
            if (window.showToast) window.showToast('PDF 生成中断，请重试', 'error');
        } finally {
            finishPaperAction(actionKey);
        }
    };

    function pdfTabIcon() {
        const href = document.querySelector('link[rel="icon"][type="image/svg+xml"]')?.href || '/favicon.svg';
        return `<link rel="icon" type="image/svg+xml" href="${escapeHtml(href)}">`;
    }

    function pdfTabHead(title) {
        const scheme = getComputedStyle(document.documentElement);
        const colors = ['surface-container-low','surface-container-lowest','surface-container','on-surface','on-surface-variant','error','primary','on-primary']
            .map(role => '--md-sys-color-' + role)
            .map(name => [name, scheme.getPropertyValue(name).trim()])
            .filter(([, value]) => /^#[\da-f]{6}$/i.test(value))
            .map(([name, value]) => name + ':' + value).join(';');
        return `<!DOCTYPE html><html lang="zh-CN"><head>
            <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            <title>${escapeHtml(title)}</title>${pdfTabIcon()}
            <style>
                :root{${colors}}
                *{box-sizing:border-box}
                body{margin:0;padding:24px;background:var(--md-sys-color-surface-container-low);
                    color:var(--md-sys-color-on-surface);font:16px/1.5 "Microsoft YaHei UI",sans-serif}
                h1{font-size:22px;line-height:28px;font-weight:500;margin:0}
            </style>`;
    }

    function setPdfTabLoadingState(tab, title) {
        if (!tab) return;
        try {
            tab.document.open();
            tab.document.write(`${pdfTabHead(title)}
                <style>
                    body{min-height:100vh;display:grid;place-content:center;justify-items:center;gap:24px}
                    progress{accent-color:var(--md-sys-color-primary);height:8px;width:100%}
                </style></head>
                <body><h1 role="status">${escapeHtml(title)}</h1><progress aria-label="生成进度"></progress></body></html>`);
            tab.document.close();
        } catch(e) {}
    }

    function paperDiagnosticEvidenceHtml(report) {
        const excerptLabel = report.excerpt_location_confidence === 'compiler_context'
            ? '编译器读到的未闭合片段（题范围定位）'
            : report.source_candidate_count > 1 ? '题内候选片段（请逐处核对）'
            : report.source_match_line ? '题内候选片段' : '请核对这一处';
        const excerpt = report.error_excerpt
            ? `<section class="section"><h2>${excerptLabel}</h2><pre class="overflow-auto whitespace-pre-wrap break-all">${escapeHtml(report.error_excerpt)}</pre><p>请在试题编辑页核对这段内容。</p></section>` : '';
        const local = report.ai_used && (report.local_summary || report.local_cause || report.local_fixes)
            ? `<section class="section"><h2>编译日志确认的信息</h2><p>${escapeHtml(report.local_summary || '')}</p><p>${escapeHtml(report.local_cause || '')}</p><ol>${(report.local_fixes || []).map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ol></section>` : '';
        const note = report.ai_note ? `<p>${escapeHtml(report.ai_note)}</p>` : '';
        return excerpt + local + note;
    }

    function showPaperExportDiagnostic(report, message) {
        const actions = document.querySelector('#a4PaperPreviewSheet .paper-preview-actions');
        if (!actions || !report) return;
        let panel = document.getElementById('paperCompileErrorPanel');
        if (!panel) {
            panel = document.createElement('section');
            panel.id = 'paperCompileErrorPanel';
            panel.style.gridColumn = '1 / -1';
            panel.style.width = '100%';
            panel.className = 'mt-3 rounded-xl border border-rose-200 bg-white p-4 text-sm text-slate-700 dark:bg-slate-900 dark:text-slate-200';
            panel.setAttribute('role', 'alert');
            actions.appendChild(panel);
        }
        panel.innerHTML = `<h3 class="font-semibold">${escapeHtml(message || report.summary)}</h3><p>${escapeHtml(report.location || '位置待核对')}</p>${paperDiagnosticEvidenceHtml(report)}<ol>${(report.fixes || []).map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ol><details><summary>查看局部源码和编译信息</summary><pre class="overflow-auto whitespace-pre-wrap break-all">${escapeHtml(report.source_context || '')}\n${escapeHtml(report.technical_error || '')}</pre></details>`;
    }

    function setPdfTabErrorState(tab, title, diagnostic, fallbackMessage) {
        if (!tab) return;
        const report = diagnostic || {};
        const fixes = Array.isArray(report.fixes) && report.fixes.length
            ? report.fixes
            : ['返回试题编辑页，核对报错位置附近的公式或排版命令。'];
        const fixesHtml = fixes.map(item => `<li>${escapeHtml(item)}</li>`).join('');
        const sourceHtml = report.source_context
            ? `<details><summary>查看出错位置附近的 LaTeX 源码</summary><pre>${escapeHtml(report.source_context)}</pre></details>`
            : '';
        const technicalHtml = report.technical_error
            ? `<details><summary>查看编译器技术信息</summary><pre>${escapeHtml(report.technical_error)}</pre></details>`
            : '';
        try {
            tab.document.open();
            tab.document.write(`${pdfTabHead(title)}
                    <style>
                        .card{max-width:760px;margin:auto;background:var(--md-sys-color-surface-container-lowest);border-radius:24px;padding:24px}
                        .head{color:var(--md-sys-color-error)}
                        .badge{color:var(--md-sys-color-on-surface-variant);font-size:14px}
                        .section,details{margin-top:24px}
                        h2{margin:0 0 8px;font-size:16px;font-weight:600}
                        p,ol{margin:4px 0}
                        summary{cursor:pointer;color:var(--md-sys-color-primary)}
                        pre{margin:12px 0;padding:16px;border-radius:12px;background:var(--md-sys-color-surface-container);white-space:pre-wrap;overflow-wrap:anywhere}
                        button{margin-top:24px;border:0;border-radius:24px;padding:10px 24px;background:var(--md-sys-color-primary);color:var(--md-sys-color-on-primary);cursor:pointer}
                    </style>
                </head>
                <body>
                    <main class="card">
                        <div class="head">
                            <div>
                                <h1>${escapeHtml(report.summary || fallbackMessage || title)}</h1>
                                <p>${escapeHtml(report.location || '试卷公式或模板附近')}</p>
                                <span class="badge">${report.ai_used ? 'AI 补充建议，请核对' : '本地诊断结果'}</span>
                            </div>
                        </div>
                        <section class="section"><h2>原因</h2><p>${escapeHtml(report.cause || fallbackMessage || '排版中断，请核对编译日志。')}</p></section>
                        <section class="section"><h2>修复步骤</h2><ol>${fixesHtml}</ol></section>
                        ${paperDiagnosticEvidenceHtml(report)}
                        ${sourceHtml}
                        ${technicalHtml}
                        <button onclick="window.close()">关闭此页并返回修改</button>
                    </main>
                </body>
                </html>
            `);
            tab.document.close();
        } catch (e) {}
    }

    function setPandocModalVisible(visible) {
        const modal = document.getElementById('pandocInstallModal');
        if (!modal) return;
        const surface = modal.querySelector('[data-modal-surface]');
        if (visible) {
            modal.classList.remove('hidden');
            modal.classList.add('flex');
            requestAnimationFrame(() => {
                modal.classList.remove('opacity-0');
                if (surface) surface.classList.remove('scale-95');
            });
            modal.setAttribute('aria-hidden', 'false');
        } else {
            modal.classList.add('opacity-0');
            if (surface) surface.classList.add('scale-95');
            modal.setAttribute('aria-hidden', 'true');
            setTimeout(() => {
                modal.classList.add('hidden');
                modal.classList.remove('flex');
            }, 200);
        }
    }

    function resetPandocInstallModal() {
        const progress = document.getElementById('pandocInstallProgress');
        const error = document.getElementById('pandocInstallError');
        const install = document.getElementById('pandocInstallBtn');
        const compatibility = document.getElementById('pandocCompatibilityBtn');
        const cancel = document.getElementById('pandocCancelBtn');
        if (progress) progress.classList.add('hidden');
        if (error) {
            error.classList.add('hidden');
            error.textContent = '';
        }
        if (install) {
            install.disabled = false;
            install.innerHTML = '<i class="fa-solid fa-download mr-1.5" aria-hidden="true"></i>安装并继续导出';
        }
        if (compatibility) compatibility.disabled = false;
        if (cancel) cancel.disabled = false;
    }

    function updatePandocInstallProgress(state) {
        const progress = document.getElementById('pandocInstallProgress');
        const text = document.getElementById('pandocInstallProgressText');
        const value = document.getElementById('pandocInstallProgressValue');
        const bar = document.getElementById('pandocInstallProgressBar');
        const install = document.getElementById('pandocInstallBtn');
        const compatibility = document.getElementById('pandocCompatibilityBtn');
        const cancel = document.getElementById('pandocCancelBtn');
        const percent = Math.max(0, Math.min(100, parseInt(state.progress || '0', 10)));
        if (progress) progress.classList.remove('hidden');
        if (text) text.textContent = state.message || '正在准备 Word 可编辑公式组件…';
        if (value) value.textContent = `${percent}%`;
        if (bar) bar.style.width = `${percent}%`;
        if (install) {
            install.disabled = true;
            install.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1.5" aria-hidden="true"></i>正在安装…';
        }
        if (compatibility) compatibility.disabled = true;
        if (cancel) cancel.disabled = true;
    }

    function showPandocInstallError(message, reconnect = false) {
        const error = document.getElementById('pandocInstallError');
        const install = document.getElementById('pandocInstallBtn');
        const compatibility = document.getElementById('pandocCompatibilityBtn');
        const cancel = document.getElementById('pandocCancelBtn');
        if (error) {
            error.textContent = message || 'Word 可编辑公式组件安装失败，可重试或选择本次兼容导出。';
            error.classList.remove('hidden');
        }
        if (install) {
            install.disabled = false;
            install.innerHTML = '<i class="fa-solid fa-rotate-right mr-1.5" aria-hidden="true"></i>'
                + (reconnect ? '重新连接原任务' : '重新安装');
        }
        if (compatibility) compatibility.disabled = false;
        if (cancel) cancel.disabled = false;
    }

    function waitForPandocDecision() {
        resetPandocInstallModal();
        setPandocModalVisible(true);
        return new Promise(resolve => {
            const install = document.getElementById('pandocInstallBtn');
            const compatibility = document.getElementById('pandocCompatibilityBtn');
            const cancel = document.getElementById('pandocCancelBtn');
            const finish = decision => {
                if (install) install.onclick = null;
                if (compatibility) compatibility.onclick = null;
                if (cancel) cancel.onclick = null;
                if (decision !== 'install') setPandocModalVisible(false);
                resolve(decision);
            };
            if (install) install.onclick = () => finish('install');
            if (compatibility) compatibility.onclick = () => finish('compatibility');
            if (cancel) cancel.onclick = () => finish('cancel');
        });
    }

    async function pollPandocInstall(taskId) {
        const deadline = Date.now() + MathBankTimeouts.PANDOC_INSTALL_MS;
        while (Date.now() < deadline) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), Math.min(MathBankTimeouts.QUERY_MS, deadline - Date.now()));
            try {
                const response = await fetch(`/api/runtime/pandoc/install/${encodeURIComponent(taskId)}`, {signal: controller.signal});
                if (!response.ok) {
                    const error = new Error(response.status === 404 ? 'Pandoc 安装任务已失效。' : '暂时无法查询 Pandoc 安装进度。');
                    error.pandocTaskTerminal = response.status === 404;
                    throw error;
                }
                const data = await response.json();
                const state = data.pandoc || {};
                updatePandocInstallProgress(state);
                if (state.status === 'completed' || state.status === 'ready') return true;
                if (state.status === 'error') {
                    const error = new Error(state.error || state.message || 'Pandoc 安装失败。');
                    error.pandocTaskTerminal = true;
                    throw error;
                }
            } catch (error) {
                if (error.name === 'AbortError') throw new Error('查询 Pandoc 安装进度超时，可重新连接原任务。');
                throw error;
            } finally {
                clearTimeout(timeout);
            }
            await new Promise(resolve => setTimeout(resolve, 750));
        }
        throw new Error('Pandoc 安装等待超时，可重新连接原任务查看进度。');
    }

    async function installPandocAndContinue(existingTaskId = null) {
        let retainedTaskId = existingTaskId;
        while (true) {
            try {
                let state;
                if (retainedTaskId) {
                    state = { task_id: retainedTaskId };
                } else {
                    updatePandocInstallProgress({ progress: 0, message: '正在准备安装…' });
                    const response = await fetch('/api/runtime/pandoc/install', { method: 'POST' });
                    const data = await response.json();
                    if (!response.ok || data.status !== 'success') {
                        throw new Error(data.message || 'Pandoc 安装任务创建失败。');
                    }
                    state = data.pandoc || {};
                }
                if (state.status !== 'ready') {
                    if (!state.task_id) throw new Error('Pandoc 安装任务缺少标识。');
                    retainedTaskId = state.task_id;
                    await pollPandocInstall(state.task_id);
                }
                setPandocModalVisible(false);
                if (window.showToast) window.showToast('Word 可编辑公式组件已安装，正在继续导出…', 'success');
                return true;
            } catch (error) {
                if (error?.pandocTaskTerminal) retainedTaskId = null;
                showPandocInstallError(error && error.message ? error.message : 'Pandoc 安装失败。', Boolean(retainedTaskId));
                const decision = await new Promise(resolve => {
                    const install = document.getElementById('pandocInstallBtn');
                    const compatibility = document.getElementById('pandocCompatibilityBtn');
                    const cancel = document.getElementById('pandocCancelBtn');
                    if (install) install.onclick = () => resolve('retry');
                    if (compatibility) compatibility.onclick = () => resolve('compatibility');
                    if (cancel) cancel.onclick = () => resolve('cancel');
                });
                if (decision === 'retry') continue;
                setPandocModalVisible(false);
                return decision === 'compatibility';
            }
        }
    }

    async function ensurePandocForWordExport() {
        let response;
        try {
            response = await fetch('/api/runtime/pandoc/status');
            if (!response.ok) throw new Error('无法检查 Pandoc 状态。');
            const data = await response.json();
            const state = data.pandoc || {};
            if (state.available || state.status === 'ready') return true;
            if (['queued', 'downloading', 'verifying'].includes(state.status) && state.task_id) {
                resetPandocInstallModal();
                setPandocModalVisible(true);
                updatePandocInstallProgress(state);
                return await installPandocAndContinue(state.task_id);
            }
            if (state.status === 'unsupported') {
                if (window.showToast) window.showToast('当前系统暂不支持自动安装 Pandoc，可使用兼容模式导出', 'warning');
            }
        } catch (error) {
            if (window.showToast) window.showToast(error.message || '无法检查 Word 公式组件', 'error');
            return false;
        }

        const decision = await waitForPandocDecision();
        if (decision === 'cancel') return false;
        if (decision === 'compatibility') return true;
        return installPandocAndContinue();
    }

    async function generateAndDownloadWord(payload) {
        try {
            window.showToast?.('正在生成 Word 试卷…', 'info');
            payload = {...payload, as_single_docx:false};
            const res = await fetch('/api/paper/export/word', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res.ok || !res.headers.get('content-type')?.includes('application/zip')) {
                let message = 'Word 导出失败';
                try {
                    const data = await res.json();
                    message = paperExportErrorMessage(res, data, message);
                } catch (e) {}
                if (window.showToast) window.showToast(message, 'error');
                return;
            }

            rememberPaperExportPreflight(res);
            const blob = await res.blob();
            const rawTitle = (payload.title || '试卷').trim();
            const safeTitle = rawTitle.replace(/[/\\?%*:|"<>]/g, '_') || '试卷';
            const filename = safeTitle + '_试题与答案_Word.zip';
            const nativeCount = parseInt(res.headers.get('X-Word-Native-Formulas') || '0', 10);
            const fallbackCount = parseInt(res.headers.get('X-Word-Fallback-Formulas') || '0', 10);
            const failedCount = parseInt(res.headers.get('X-Word-Failed-Formulas') || '0', 10);
            if (!await downloadPaperArtifact(payload, blob, filename)) return;

            if (window.showToast) {
                const baseTip = '已导出《'+filename+'》';
                if (failedCount > 0) {
                    window.showToast(`Word 已导出。共 ${failedCount} 处公式未能转换，请查看红字「公式待核对」。`, 'warning');
                } else if (fallbackCount > 0) {
                    window.showToast(`${baseTip}，${nativeCount} 处原生公式，${fallbackCount} 处图片保真公式`, 'warning');
                } else if (nativeCount > 0) {
                    window.showToast(`${baseTip}，${nativeCount} 处公式均可直接编辑`, 'success');
                } else {
                    window.showToast(baseTip, 'success');
                }
            }
        } catch (e) {
            if (window.showToast) window.showToast('Word 生成请求异常', 'error');
        }
    }

    window.exportMtfKey = async function (button) {
        const action = 'mtf-key';
        if (!beginPaperAction(action, '导出机读答案')) return;
        try {
            if (!await ensurePaperCartReady('导出机读答案', getPaperCartSignature())) return;
            // Shared material can reorder the last questions of a section.
            const questionIds = window.paperItemsInPrintOrder().map(item => Number(item.id));
            await window.MtfKey.download({questionIds}, button, window.PaperStore.meta.title);
        } finally {
            finishPaperAction(action);
        }
    };

    window.exportPaperWord = async function () {
        const cart = window.PaperStore.cart;
        if (cart.length === 0) {
            if (window.showToast) window.showToast('卷面为空，无法导出 Word 试卷', 'warning');
            return;
        }
        const actionKey = 'word';
        if (!beginPaperAction(actionKey, '导出 Word 试卷')) return;
        const expectedCartSignature = getPaperCartSignature();
        try {
            if (!await ensurePaperCartReady('导出 Word 试卷', expectedCartSignature)) return;
            if (!await ensurePandocForWordExport()) return;
            if (!isPaperCartSnapshotCurrent(expectedCartSignature, '导出 Word 试卷')) return;
            const payload = {
                ...paperMetadataPayload(window.PaperStore.meta),
                questions: buildCartQuestionsPayload()
            };
            await generateAndDownloadWord(payload);
        } finally {
            finishPaperAction(actionKey);
        }
    };

    window.exportPaperBundle = async function () {
        const cart = window.PaperStore.cart;
        if (cart.length === 0) {
            if (window.showToast) window.showToast('卷面为空，无法打包导出 LaTeX 资源包', 'warning');
            return;
        }
        const actionKey = 'bundle';
        if (!beginPaperAction(actionKey, '打包导出 LaTeX 资源')) return;
        const expectedCartSignature = getPaperCartSignature();

        try {
            if (!await ensurePaperCartReady('打包导出 LaTeX 资源', expectedCartSignature)) return;
            if (window.showToast) window.showToast('正在打包 LaTeX 源码并编译全套 PDF 归档...', 'info');

            const cartQuestions = buildCartQuestionsPayload();

            const payload = {
                ...paperMetadataPayload(window.PaperStore.meta),
                questions: cartQuestions
            };

            const res = await fetch('/api/paper/export/bundle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (res.ok) {
                document.getElementById('paperCompileErrorPanel')?.remove();
                rememberPaperExportPreflight(res);
                const blob = await res.blob();
                const rawTitle = (payload.title || '试卷').trim();
                const safeTitle = rawTitle.replace(/[/\\?%*:|"<>]/g, '_') || '试卷';
                const filename = `${safeTitle}_LaTeX打包.zip`;
                if (!await downloadPaperArtifact(payload, blob, filename)) return;
                if (window.showToast) window.showToast(`LaTeX 打包《${filename}》导出成功！`, 'success');
            } else {
                const errData = await res.json();
                showPaperExportDiagnostic(errData.diagnostic, errData.message);
                if (window.showToast) window.showToast(paperExportErrorMessage(res, errData, '导出失败'), 'error');
            }
        } catch (e) {
            if (window.showToast) window.showToast('LaTeX 打包请求异常', 'error');
        } finally {
            finishPaperAction(actionKey);
        }
    };

    window.savePaperToDb = async function () {
        const cart = window.PaperStore.cart;
        if (cart.length === 0) {
            if (window.showToast) window.showToast('卷面为空，无法保存试卷', 'warning');
            return;
        }
        const actionKey = 'save';
        if (!beginPaperAction(actionKey, '保存试卷')) return;
        const expectedCartSignature = getPaperCartSignature();

        try {
            if (!await ensurePaperCartReady('保存试卷', expectedCartSignature)) return;
            const payload = {
                ...paperMetadataPayload(window.PaperStore.meta),
                metadata: { solution_space_default: window.PaperStore.meta.solution_space_default },
                questions: buildCartQuestionsPayload()
            };

            const res = await fetch('/api/paper/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            const data = await res.json();
            if (data.status === 'success') {
                window.BioAnalysis?.refreshUsage?.();
                if (window.showToast) window.showToast('试卷已保存，试题使用记录已更新。', 'success');
            } else {
                if (window.showToast) window.showToast(data.message || '保存失败', 'error');
            }
        } catch (e) {
            if (window.showToast) window.showToast('保存试卷请求异常', 'error');
        } finally {
            finishPaperAction(actionKey);
        }
    };

    // ----------------- Saved Papers Archive Library -----------------
    let savedPaperRecords = [];
    let savedPaperLoadSequence = 0;
    let filteredPaperKeys=[];
    window.savedExportKeys=()=>filteredPaperKeys.slice();
    window.resetSavedPaperFilters = function () {
        for (const [id,value] of [['savedPaperSearch',''],['savedPaperType',''],['savedPaperSort','newest']]) {
            const input = document.getElementById(id);
            if (input) input.value = value;
        }
        window.filterSavedPapers();
    };
    window.filterSavedPapers = function () {
        const container = document.getElementById('savedPapersListContainer');
        const countEl = document.getElementById('savedPaperTotalCount');
        if (!container || !savedPaperRecords) return;
            const term = (document.getElementById('savedPaperSearch')?.value || '').trim().toLocaleLowerCase();
            const type = document.getElementById('savedPaperType')?.value || '';
            const sort = document.getElementById('savedPaperSort')?.value || 'newest';
            const papers = savedPaperRecords.filter(paper => (!type || paper.paper_type === type) &&
                `${paper.title || ''} ${paper.subtitle || ''} ${Campus.paperCode('saved:'+paper.id)}`.toLocaleLowerCase().includes(term)).sort((a, b) =>
                sort === 'title' ? String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN') :
                (sort === 'oldest' ? 1 : -1) * (String(a.created_at || '').localeCompare(String(b.created_at || '')) || Number(a.id) - Number(b.id)));
            filteredPaperKeys=papers.map(p=>'saved:'+p.id);
            const result = document.getElementById('savedPaperResultCount');
            if (result) result.textContent = `显示 ${papers.length} / ${savedPaperRecords.length} 份`;
            if (countEl) countEl.textContent = String(savedPaperRecords.length);
            if (papers.length === 0) {
                window.ReviewDesk?.selection(document.getElementById('savedSelection'), container, [], removeSavedPapers, '份');
                container.innerHTML = `
                    <div class="records-empty-state ui-state ui-state-empty">
                        <span class="ui-state-icon" aria-hidden="true"><i class="fa-solid fa-box-open"></i></span>
                        <strong class="ui-state-title">${savedPaperRecords.length ? '没有匹配的试卷' : '暂无保存的试卷'}</strong>
                    </div>
                `;
                return;
            }

            const paperTypeMap = {
                exam_19: '历史卷面',
                exam: '常规试卷',
                quiz: '日常小练',
                handout: '讲义/教案'
            };
            container.innerHTML = `<div class="records-paper-grid">${papers.map((paper) => {
                const paperId = Number.parseInt(paper.id, 10);
                const typeLabel = paperTypeMap[paper.paper_type] || '试卷';
                const dateText = paper.created_at
                    ? new Date(paper.created_at).toLocaleString('zh-CN', {
                        year: 'numeric', month: '2-digit', day: '2-digit',
                        hour: '2-digit', minute: '2-digit'
                    })
                    : '未知时间';
                const score = escapeHtml(String(paper.total_score ?? 0));
                const questionCount = escapeHtml(String(paper.question_count ?? 0));
                const title = escapeHtml(paper.title || '未命名试卷');
                const subtitle = paper.subtitle
                    ? escapeHtml(paper.subtitle)
                    : '';

                return `
                    <article class="saved-paper-card">
                        <div class="saved-paper-card-heading">
                            ${window.ReviewDesk?.pickBox(paperId, paper.title || Campus.paperCode('saved:'+paperId)) || ''}
                            <span class="saved-paper-type-badge">${escapeHtml(typeLabel)}</span>
                            <h4 title="${title}">${title}</h4>
                        </div>
                        <div class="saved-paper-card-meta">
                            <span><i class="fa-solid fa-calculator" aria-hidden="true"></i> ${score} 分</span>
                            <span><i class="fa-solid fa-list-check" aria-hidden="true"></i> ${questionCount} 题</span>
                            <span><i class="fa-regular fa-clock" aria-hidden="true"></i> ${escapeHtml(dateText)}</span>
                        </div>
                        <div class="camp-record"><span>${Campus.paperCode('saved:'+paperId)}</span>
                            <button onclick="Campus.importScores('saved:${paperId}')">导入成绩</button>
                            <button onclick="Campus.results('', 'saved:${paperId}')">成绩分析</button>
                            <button onclick="ExportCenter.open('records',{paperKeys:['saved:${paperId}']})">导出</button>
                            ${paper.mtf_only ? `<button onclick="MtfKey.download({paperKey:'saved:${paperId}'},this)" title="导出机读答案">机读答案</button>` : ''}
                        </div>
                        ${subtitle ? `<p class="saved-paper-card-note">${subtitle}</p>` : ''}
                        <div class="saved-paper-card-actions">
                            <button type="button" class="saved-paper-analysis-action" onclick="window.BioAnalysis.openPaper('saved:${paperId}')">
                                <i class="fa-solid fa-chart-column" aria-hidden="true"></i><span>考点分析</span>
                            </button>
                            <button type="button" class="saved-paper-load-action" onclick="loadSavedPaper(${paperId})" title="载入试卷">
                                <i class="fa-solid fa-arrow-right-to-bracket" aria-hidden="true"></i><span>载入试卷</span>
                            </button>
                            <button type="button" class="saved-paper-pdf-action" onclick="quickExportPaperPdf(${paperId})" title="导出 PDF">
                                <i class="fa-solid fa-file-pdf" aria-hidden="true"></i><span>导出 PDF</span>
                            </button>
                            <button type="button" class="saved-paper-delete-action" onclick="deleteSavedPaper(${paperId})" aria-label="删除试卷 ${title}" title="删除试卷">
                                <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
                            </button>
                        </div>
                    </article>
                `;
            }).join('')}</div>`;
            window.ReviewDesk?.selection(document.getElementById('savedSelection'), container, papers, removeSavedPapers, '份');
    };

    async function renderSavedPapersWorkspace() {
        const sequence = ++savedPaperLoadSequence;
        window.ReviewDesk?.records?.();
        const container = document.getElementById('savedPapersListContainer');
        const countEl = document.getElementById('savedPaperTotalCount');
        if (!container) return;

        // Keep the previous list out of exports while the server refreshes the records.
        savedPaperRecords = null;
        const selectionBar = document.getElementById('savedSelection');
        if (selectionBar) selectionBar.hidden = true;
        container.onchange = null;
        filteredPaperKeys = [];
        const result = document.getElementById('savedPaperResultCount');
        if (result) result.textContent = '';
        container.innerHTML = `
            <div class="records-loading-state ui-state ui-state-loading" role="status" aria-live="polite">
                <span class="ui-state-icon" aria-hidden="true"><i class="fa-solid fa-spinner fa-spin"></i></span>
                <strong class="ui-state-title">正在加载试卷</strong>
            </div>
        `;

        try {
            const res = await fetch('/api/papers');
            const data = await res.json();
            if (!res.ok || data.status !== 'success' || !Array.isArray(data.data)) {
                throw new Error(data.message || '无法读取试卷');
            }

            if (sequence !== savedPaperLoadSequence) return;
            savedPaperRecords = data.data;
            window.filterSavedPapers();
        } catch (error) {
            if (sequence !== savedPaperLoadSequence) return;
            console.error(error);
            if (countEl) countEl.textContent = '0';
            container.innerHTML = `
                <div class="records-error-state ui-state ui-state-error" role="alert">
                    <span class="ui-state-icon" aria-hidden="true"><i class="fa-solid fa-circle-exclamation"></i></span>
                    <strong class="ui-state-title">试卷加载失败</strong>
                    <span class="ui-state-description">${escapeHtml(error.message || '请稍后重试')}</span>
                    <button type="button" class="glass-btn" onclick="openSavedPapersModal()">重试</button>
                </div>
            `;
        }
    }

    window.closeSavedPapersModal = function () {
        const modal = document.getElementById('savedPapersModal');
        if (!modal) {
            if (window.PaperStore.activeWorkspace === 'records' && typeof window.selectWorkspace === 'function') {
                window.selectWorkspace('paper', '选题组卷');
            }
            return;
        }
        window.MathBankModal.close(modal);
        modal.remove();
    };

    window.reloadSavedPaperList = renderSavedPapersWorkspace;
    window.openSavedPapersModal = async function () {
        const recordsWorkspace = document.getElementById('recordsWorkspaceSection');
        if (recordsWorkspace && typeof window.selectWorkspace === 'function') {
            window.selectWorkspace('records', '我的试卷');
            await renderSavedPapersWorkspace();
            return;
        }

        let modal = document.getElementById('savedPapersModal');
        if (modal) {
            window.MathBankModal.close(modal);
            modal.remove();
        }

        modal = document.createElement('div');
        modal.id = 'savedPapersModal';
        modal.className = 'fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'savedPapersModalTitle');
        modal.innerHTML = `
            <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl shadow-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden font-sans">
                <!-- Header -->
                <div class="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/50">
                    <div class="flex items-center space-x-2.5">
                        <div class="w-9 h-9 rounded-2xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center font-bold text-lg">
                            <i class="fa-solid fa-folder-open"></i>
                        </div>
                        <div>
                            <h3 id="savedPapersModalTitle" class="font-bold text-slate-800 dark:text-slate-100 text-base">我的试卷</h3>
                        </div>
                    </div>
                    <button type="button" data-modal-close onclick="closeSavedPapersModal()" aria-label="关闭我的试卷" class="w-8 h-8 rounded-full hover:bg-slate-200/60 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 flex items-center justify-center transition-colors">
                        <i class="fa-solid fa-xmark text-sm"></i>
                    </button>
                </div>

                <!-- Body (Scrollable List) -->
                <div class="p-6 overflow-y-auto flex-1 space-y-3" id="savedPapersListContainer">
                    <div class="text-center py-12 text-slate-400 font-sans text-xs">
                        <i class="fa-solid fa-spinner fa-spin text-xl text-brand-500 mb-2 block"></i>
                        正在加载试卷列表...
                    </div>
                </div>

                <!-- Footer -->
                <div class="px-6 py-3.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/50 flex items-center justify-between text-xs text-slate-400">
                    <span>共保存 <strong id="savedPaperTotalCount" class="text-slate-700 dark:text-slate-200">0</strong> 份试卷</span>
                    <button type="button" onclick="closeSavedPapersModal()" class="px-4 py-1.5 rounded-xl bg-slate-200 text-slate-700 hover:bg-slate-300 font-medium transition-colors dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700">
                        关闭窗口
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
        window.MathBankModal.open(modal, { onEscape: window.closeSavedPapersModal });

        try {
            const res = await fetch('/api/papers');
            const data = await res.json();
            const container = document.getElementById('savedPapersListContainer');
            const countEl = document.getElementById('savedPaperTotalCount');

            if (data.status === 'success' && data.data) {
                const papers = data.data;
                if (countEl) countEl.textContent = papers.length;

                if (papers.length === 0) {
                    container.innerHTML = `
                        <div class="text-center py-16">
                            <div class="w-14 h-14 mx-auto rounded-3xl bg-slate-100 dark:bg-slate-800 text-slate-300 dark:text-slate-600 flex items-center justify-center text-2xl mb-3">
                                <i class="fa-solid fa-box-open"></i>
                            </div>
                            <p class="text-sm font-semibold text-slate-500 dark:text-slate-400">暂无保存的试卷</p>
                        </div>
                    `;
                    return;
                }

                const paperTypeMap = {
                    'exam_19': { label: '历史卷面', color: 'bg-indigo-50 text-indigo-600 border-indigo-200 dark:bg-indigo-950/40 dark:border-indigo-800 dark:text-indigo-300' },
                    'exam': { label: '常规试卷', color: 'bg-emerald-50 text-emerald-600 border-emerald-200 dark:bg-emerald-950/40 dark:border-emerald-800 dark:text-emerald-300' },
                    'quiz': { label: '日常小练', color: 'bg-amber-50 text-amber-600 border-amber-200 dark:bg-amber-950/40 dark:border-amber-800 dark:text-amber-300' },
                    'handout': { label: '讲义/教案', color: 'bg-rose-50 text-rose-600 border-rose-200 dark:bg-rose-950/40 dark:border-rose-800 dark:text-rose-300' }
                };

                container.innerHTML = papers.map(p => {
                    const typeInfo = paperTypeMap[p.paper_type] || { label: '试卷', color: 'bg-slate-100 text-slate-600' };
                    const dateStr = p.created_at ? new Date(p.created_at).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '未知时间';

                    return `
                        <div class="bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/80 dark:border-slate-700/60 rounded-2xl p-4 flex items-center justify-between hover:border-brand-200 dark:hover:border-brand-600 hover:shadow-md transition-all group">
                            <div class="flex-1 min-w-0 pr-4">
                                <div class="flex items-center space-x-2 mb-1">
                                    <span class="inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full border ${typeInfo.color}">
                                        ${typeInfo.label}
                                    </span>
                                    <h4 class="font-bold text-slate-800 dark:text-slate-100 text-sm truncate group-hover:text-brand-600 transition-colors">${escapeHtml(p.title)}</h4>
                                </div>
                                <div class="flex items-center space-x-4 text-xs text-slate-400">
                                    <span><i class="fa-solid fa-calculator text-[10px] mr-1 text-slate-400"></i>总分 <strong class="text-slate-600 dark:text-slate-300">${p.total_score}分</strong></span>
                                    <span><i class="fa-solid fa-list-check text-[10px] mr-1 text-slate-400"></i>题数 <strong class="text-slate-600 dark:text-slate-300">${p.question_count}题</strong></span>
                                    <span><i class="fa-regular fa-clock text-[10px] mr-1 text-slate-400"></i>${dateStr}</span>
                                </div>
                                ${p.subtitle ? `<p class="text-xs text-slate-400 mt-1 truncate italic">副标题 ${escapeHtml(p.subtitle)}</p>` : ''}
                            </div>
                            <div class="flex items-center space-x-2 shrink-0">
                                <button class="glass-btn" onclick="window.BioAnalysis.openPaper('saved:${Number(p.id)}')">考点分析</button>
                                <button onclick="loadSavedPaper(${p.id})" class="saved-paper-load px-3 py-1.5 rounded-xl active:scale-95 text-white text-xs font-semibold shadow-sm transition-all flex items-center space-x-1" title="载入试卷">
                                    <i class="fa-solid fa-arrow-right-to-bracket text-[11px]"></i>
                                    <span>载入试卷</span>
                                </button>
                                <button onclick="quickExportPaperPdf(${p.id})" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-semibold shadow-sm transition-all flex items-center space-x-1" title="导出 PDF">
                                    <i class="fa-solid fa-file-pdf text-[11px]"></i>
                                    <span>导出 PDF</span>
                                </button>
                                <button onclick="deleteSavedPaper(${p.id})" class="p-1.5 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors" title="删除试卷">
                                    <i class="fa-solid fa-trash-can text-xs"></i>
                                </button>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        } catch (e) {
            console.error(e);
            const container = document.getElementById('savedPapersListContainer');
            if (container) {
                container.innerHTML = `<div class="text-center py-12 text-rose-500 text-xs">加载试卷失败: ${escapeHtml(e.message)}</div>`;
            }
        }
    };


    let paperRequest = 0;
    async function savedPaperDetail(id) {
        const response = await fetch('/api/papers/' + Number(id), {cache:'no-store'});
        const result = await response.json();
        if (!response.ok || result.status !== 'success' || !result.data) {
            throw Error(result.message || '试卷记录待刷新');
        }
        const paper = result.data;
        if (!Array.isArray(paper.questions) || !paper.questions.length ||
            paper.questions.some(item => !Number.isInteger(item?.question?.id) || item.id !== item.question.id)) {
            throw Error('请核对试卷中的试题记录');
        }
        return paper;
    }

    window.loadSavedPaper = async function (paperId) {
        const store = window.PaperStore;
        const workspace = store.activeWorkspace;
        const sequence = ++paperRequest;
        const signature = getPaperCartSignature();
        try {
            const paper = await savedPaperDetail(paperId);
            if (sequence !== paperRequest || workspace !== store.activeWorkspace ||
                !isPaperCartSnapshotCurrent(signature, '载入试卷')) return;
            if (store.cart.length && !window.confirm(`载入《${paper.title}》将替换试题篮中的 ${store.cart.length} 题和当前排版。确认载入？`)) return;

            // Build both parts first so a malformed record leaves the active paper intact.
            const meta = {
                ...paperMetadataPayload(paper),
                title: paper.title || '未命名试卷',
                subtitle: paper.subtitle || '',
                paper_type: paper.paper_type || 'exam',
                solution_space_default: paper.solution_space_default ?? (paper.paper_type === 'exam_19' ? 0 : 7)
            };
            const cart = paper.questions.map(({question,score,image_layouts,solution_space}) => ({
                id: question.id,
                score: score ?? 5,
                saved_figure: {
                    figure_align: getQuestionFigAlign(question, meta.paper_type),
                    figure_align_custom: Boolean(question.figure_align_custom || question.custom_figure_align),
                    figure_size: getQuestionFigSize(question)
                },
                image_layouts: image_layouts ?? question.image_layouts ?? {},
                solution_space: solution_space ?? undefined
            }));
            store.meta = meta;
            paperRemovalIds.clear();
            store.cart = wholeGroups(cart);
            for (const {question} of paper.questions) store.questionsMap[question.id] = question;
            store.expandedAnswerIds.clear();
            store.filters.tab = 'selected';
            store.streamPagination.selected.page = 1;
            store.cartQuestionLoad = {
                loading: false, error: '', missingIds: [], confirmedMissingIds: [], failedIds: []
            };
            saveCartToStorage();
            saveMetaToStorage();

            if (document.getElementById('savedPapersModal')) window.closeSavedPapersModal();
            if (workspace !== 'paper' && typeof window.selectWorkspace === 'function') {
                await window.selectWorkspace('paper', '选题组卷');
            } else {
                await window.renderPaperWorkspace();
            }
            if (sequence === paperRequest && store.activeWorkspace === 'paper') {
                scrollPaperQuestionStreamToTop();
                window.showToast?.(`已载入《${meta.title}》`, 'success');
            }
        } catch (error) {
            if (sequence === paperRequest) window.showToast?.(error.message || '载入试卷失败', 'error');
        }
    };

    async function removeSavedPapers(papers) {
        if (!papers.length) return;
        const entries = papers.map(({id, stamp}) => ({id, stamp}));
        const labels = papers.map(p => Campus.paperCode('saved:'+p.id)+' · '+p.title);
        if (!await ReviewDesk.confirmDeletion('删除 '+papers.length+' 份已保存试卷', labels,
            '将移除组卷记录及其试卷链接。题库试题、考试成绩和已有错题卷保留。')) return;
        try {
            const result = await Campus.api('/api/papers/delete', {papers:entries});
            window.showToast?.('已删除 '+result.deleted+' 份试卷', 'success');
            window.BioAnalysis?.refreshUsage();
            Campus.refresh(true).catch(() => {});
            const container = document.getElementById('savedPapersListContainer');
            const position = container.scrollTop;
            await renderSavedPapersWorkspace();
            container.scrollTop = position;
        } catch (error) {
            window.showToast?.(error.message, 'error');
        }
    }
    window.deleteSavedPaper = async function (paperId) {
        if (document.getElementById('recordsWorkspaceSection')) {
            return removeSavedPapers(savedPaperRecords?.filter(p => p.id === paperId) || []);
        }
        if (!confirm('删除这份试卷记录？题库中的试题将保留。')) return;

        try {
            const res = await fetch(`/api/papers/${paperId}`, { method: 'DELETE' });
            const data = await res.json();
            if (data.status === 'success') {
                if (window.showToast) window.showToast('试卷已删除', 'success');
                window.BioAnalysis?.refreshUsage();
                if (document.getElementById('recordsWorkspaceSection')) await renderSavedPapersWorkspace();
                else if (document.getElementById('savedPapersModal')) await window.openSavedPapersModal();
            } else {
                if (window.showToast) window.showToast(data.message || '删除失败', 'error');
            }
        } catch (e) {
            console.error('Delete paper failed:', e);
            if (window.showToast) window.showToast('删除试卷请求失败', 'error');
        }
    };

    window.savedExportPayload = async function(id) {
        const paper=await savedPaperDetail(id);
        return {...paperMetadataPayload(paper),target:'paper',questions:savedExportItems(paper)};
    };
    function savedExportItems(paper) {
        return (paper.questions || []).map(item => ({
            id: item.id,
            score: item.score,
            figure_align: getQuestionFigAlign(item.question, paper.paper_type),
            figure_align_custom: Boolean(item.question.figure_align_custom || item.question.custom_figure_align),
            figure_size: getQuestionFigSize(item.question),
            image_layouts: item.image_layouts ?? item.question.image_layouts ?? {},
            solution_space: item.solution_space ?? paper.solution_space_default ?? (paper.paper_type === 'exam_19' ? 0 : 7)
                }));

    }
    function chooseSavedPdfOptions(payload) {
        const box = document.createElement('dialog');
        box.className = 'paper-key-options';
        box.setAttribute('aria-label','导出 PDF');
        box.innerHTML = `<form method="dialog">
            <h2>导出试题和答案</h2>
            <p></p>
            <label><input type="checkbox" name="explain">答案附解析</label>
            <footer><button value="cancel" class="md-text">取消</button>
                <button value="export" class="md-filled" autofocus>导出 PDF</button></footer>
        </form>`;
        box.querySelector('p').textContent = payload.title;
        const option = box.querySelector('input');
        option.checked = payload.include_explanations;
        document.body.append(box);
        return new Promise(resolve => {
            box.onclose = () => {
                if (box.returnValue === 'export') payload.include_explanations = option.checked;
                box.remove();
                resolve(box.returnValue === 'export');
            };
            box.showModal();
        });
    }

    window.quickExportPaperPdf = async function (paperId) {
        const actionKey = `saved-pdf:${paperId}`;

        if (!beginPaperAction(actionKey, '导出 PDF')) return;
        try {
            const payload = await window.savedExportPayload(paperId);
            if (!await chooseSavedPdfOptions(payload)) return;
            const res = await fetch('/api/paper/export/pdf', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload)
            });
            if (!res.ok || !res.headers.get('content-type')?.includes('application/zip')) {
                const detail = await res.json().catch(() => ({}));
                throw Error(paperExportErrorMessage(res, detail, '导出 PDF 失败'));
            }
            const blob = await res.blob();
            if (!blob.size) throw Error('PDF 文件为空，请重试');
            const title = (payload.title || '').trim().replace(/[/\\?%*:|"<>]/g, '_') || '试卷';
            // The source is already saved. Preserve that record when downloading it again.
            if (await downloadPaperArtifact(null, blob, title+'_试题与答案_PDF.zip')) {
                window.showToast?.('已导出试题和答案 PDF', 'success');
            }
        } catch (error) {
            window.showToast?.(error.message || '导出 PDF 失败', 'error');
        } finally {
            finishPaperAction(actionKey);
        }
    };

    // Dynamic Helper utilities
    function escapeHtml(str) {
        return window.MathBankSafe.escapeText(str);
    }

    function isWrittenQuestionType(type) {
        return !['single_choice', 'multi_choice', 'mtf', 'fill_in_blank'].includes(type || 'single_choice');
    }

    function normalizeSectionOrder(value) {
        return Array.isArray(value) ? [...new Set(value.filter(type => typeof type === 'string' && type.length > 0))] : [];
    }

    function getPaperTypeOrder(presentTypes, paperType, sectionOrder = []) {
        const legacyOrder = ['single_choice', 'multi_choice', 'fill_in_blank', 'detailed_answer', 'experimental'];
        if (paperType === 'exam_19') return legacyOrder.concat(presentTypes.filter(t => !legacyOrder.includes(t)));
        const order = ['single_choice', 'multi_choice', 'mtf', 'fill_in_blank', 'detailed_answer', 'experimental', 'material_group'];
        const configured = window.systemMetadata && Array.isArray(window.systemMetadata.question_types)
            ? window.systemMetadata.question_types : [];
        configured.forEach(item => {
            if (item && typeof item.value === 'string' && presentTypes.includes(item.value) && !order.includes(item.value)) {
                order.push(item.value);
            }
        });
        presentTypes.forEach(type => {
            if (!order.includes(type)) order.push(type);
        });
        const preferred = normalizeSectionOrder(sectionOrder);
        return preferred.concat(order.filter(type => !preferred.includes(type)));
    }

    function getQuestionTypeCn(type) {
        if (!type) return '试题';
        if (window.systemMetadata && Array.isArray(window.systemMetadata.question_types)) {
            const found = window.systemMetadata.question_types.find(t => t && t.value === type && typeof t.label === 'string' && t.label.trim());
            if (found) return found.label;
        }
        const map = {
            single_choice: '单选题',
            multi_choice: '多选题',
            mtf: 'MTF（逐项判断）',
            material_group: '材料题组',
            fill_in_blank: '填空题',
            detailed_answer: '解答题',
            experimental: '实验题'
        };
        return Object.prototype.hasOwnProperty.call(map, type) ? map[type] : type;
    }

    function getDifficultyBadge(diff) {
        if (!diff) return '';
        if (diff === 'unrated') return '<span class="px-2 py-0.5 rounded-lg text-xs font-medium bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-200">待评估</span>';
        let label = diff;
        let colorClass = '';
        if (window.systemMetadata && Array.isArray(window.systemMetadata.difficulties)) {
            const found = window.systemMetadata.difficulties.find(d => d.value === diff);
            if (found) {
                label = found.label;
                colorClass = window.getDifficultyColor?.(diff) || found.color;
            }
        } else {
            const fallbackMap = {
                easy: '普通题',
                easy_error: '易错题',
                medium: '挑战题',
                challenge: '挑战题',
                hard: '强基题',
                qiangji: '强基题'
            };
            label = fallbackMap[diff] || diff;
        }

        if (!colorClass) {
            if (typeof window.getDifficultyColor === 'function') {
                colorClass = window.getDifficultyColor(diff);
            } else if (diff === 'easy' || diff === 'normal') {
                colorClass = 'text-blue-600 bg-blue-50 border border-blue-200/60 dark:bg-blue-900/30 dark:text-blue-300';
            } else if (diff === 'easy_error') {
                colorClass = 'text-green-600 bg-green-50 border border-green-200/60 dark:bg-green-900/30 dark:text-green-300';
            } else if (diff === 'hard' || diff === 'qiangji') {
                colorClass = 'text-purple-600 bg-purple-50 border border-purple-200/60 dark:bg-purple-900/30 dark:text-purple-300';
            } else if (diff === 'challenge') {
                colorClass = 'text-red-600 bg-red-50 border border-red-200/60 dark:bg-red-900/30 dark:text-red-300';
            } else {
                colorClass = 'text-slate-600 bg-slate-100 border border-slate-200/60';
            }
        }

        const cleanLabel = String(label || '').replace(/[\u2700-\u27BF]|[\uE000-\uF8FF]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|[\u2011-\u26FF]|\uD83E[\uDD00-\uDFFF]/g, '').trim();
        colorClass = window.MathBankSafe.safeClassList(colorClass, 'text-slate-600 bg-slate-100 border border-slate-200/60');
        return `<span class="px-2 py-0.5 rounded-lg text-xs font-semibold ${colorClass}">${escapeHtml(cleanLabel)}</span>`;
    }

    const figureLayoutWrites = Object.create(null);
    const figureLayoutMutationRevision = Object.create(null);

    function persistedFigureAlign(q) {
        const value = String(q && q.figure_align || 'right');
        return ['right', 'bottom_left', 'center', 'bottom_right'].includes(value) ? value : 'right';
    }

    function snapshotFigureLayoutsForBankFetch() {
        const revisions = { ...figureLayoutMutationRevision };
        const pending = Object.create(null);
        Object.keys(figureLayoutWrites).forEach(key => {
            const state = figureLayoutWrites[key];
            const q = window.PaperStore.questionsMap[key];
            if (!state || state.pending <= 0 || !q) return;
            pending[key] = {
                figure_align: persistedFigureAlign(q),
                custom_figure_align: q.custom_figure_align,
                figure_align_custom: Boolean(q.figure_align_custom),
                figure_size: getQuestionFigSize(q)
            };
        });
        return { revisions, pending };
    }

    function preserveNewerFigureLayout(question, snapshot) {
        const qid = parseInt(question && question.id, 10);
        if (!qid || !snapshot) return;
        const revisionChanged = (figureLayoutMutationRevision[qid] || 0)
            !== (snapshot.revisions[qid] || 0);
        const pendingLayout = snapshot.pending[qid];
        if (!revisionChanged && !pendingLayout) return;
        const current = window.PaperStore.questionsMap[qid];
        const source = current || pendingLayout;
        if (!source) return;
        question.figure_align = persistedFigureAlign(source);
        question.custom_figure_align = source.custom_figure_align;
        question.figure_align_custom = Boolean(source.figure_align_custom || source.custom_figure_align);
        question.figure_size = getQuestionFigSize(source);
    }

    function getFigureLayoutWriteState(qid, q) {
        if (!figureLayoutWrites[qid]) {
            figureLayoutWrites[qid] = {
                revision: 0,
                pending: 0,
                tail: Promise.resolve(),
                settled: Promise.resolve(),
                confirmed: {
                    figure_align: persistedFigureAlign(q),
                    custom_figure_align: q.custom_figure_align,
                    figure_align_custom: Boolean(q.figure_align_custom),
                    figure_size: getQuestionFigSize(q)
                }
            };
        }
        return figureLayoutWrites[qid];
    }

    window.waitForFigureLayoutWrite = async function(qid) {
        const normalizedId = parseInt(qid, 10);
        if (!normalizedId) return;
        while (true) {
            const state = figureLayoutWrites[normalizedId];
            if (!state || state.pending <= 0) return;
            const observed = state.settled;
            await observed.catch(() => undefined);
            const latest = figureLayoutWrites[normalizedId];
            if (!latest || latest.pending <= 0) return;
        }
    };

    window.hasPendingFigureLayoutWrite = function(qid) {
        const normalizedId = parseInt(qid, 10);
        const state = normalizedId ? figureLayoutWrites[normalizedId] : null;
        return Boolean(state && state.pending > 0);
    };

    window.getFigureLayoutMutationRevision = function(qid) {
        const normalizedId = parseInt(qid, 10);
        return normalizedId ? (figureLayoutMutationRevision[normalizedId] || 0) : 0;
    };

    window.getCurrentQuestionFigureLayout = function(qid) {
        const normalizedId = parseInt(qid, 10);
        const question = normalizedId ? window.PaperStore.questionsMap[normalizedId] : null;
        return question ? {
            figure_align: persistedFigureAlign(question),
            figure_align_custom: Boolean(question.figure_align_custom || question.custom_figure_align),
            figure_size: getQuestionFigSize(question)
        } : null;
    };

    function applyQuestionFigureLayout(question, layout) {
        if (!question || !layout) return;
        question.figure_align = persistedFigureAlign(layout);
        question.custom_figure_align = layout.custom_figure_align;
        question.figure_align_custom = Boolean(layout.figure_align_custom || layout.custom_figure_align);
        question.figure_size = normalizeFigureSize(layout.figure_size);
    }

    function rerenderFigureLayoutPreviews() {
        if (typeof window.renderPart3QuestionStream === 'function') {
            window.renderPart3QuestionStream();
        }
        if (typeof window.renderPaperCanvas === 'function') {
            window.renderPaperCanvas();
        }
    }

    function refreshCurrentEditorFigureLayout(qid) {
        if (!window.EditorState || window.EditorState.questionId !== qid) return;
        if (typeof window.renderIllustrationBadges === 'function') {
            window.renderIllustrationBadges();
        }
        const textarea = document.getElementById('editContent');
        if (textarea) textarea.dispatchEvent(new Event('input'));
    }

    function syncCurrentEditorFigureLayout(qid, layout, commitBaseline = false, expectedCurrent = null) {
        if (!window.EditorState || window.EditorState.questionId !== qid || !window.FigureLayoutState) {
            return;
        }
        const align = persistedFigureAlign(layout);
        const size = normalizeFigureSize(layout && layout.figure_size);
        const customAlign = Boolean(
            layout && (layout.figure_align_custom || layout.custom_figure_align)
        );
        if (commitBaseline && typeof window.commitEditorFigureLayoutBaseline === 'function') {
            window.commitEditorFigureLayoutBaseline(qid, align, size, customAlign);
        }
        if (expectedCurrent && typeof window.FigureLayoutState.snapshot === 'function') {
            const editorLayout = window.FigureLayoutState.snapshot();
            if (editorLayout.figure_align !== persistedFigureAlign(expectedCurrent)
                    || editorLayout.figure_size !== normalizeFigureSize(expectedCurrent.figure_size)
                    || Boolean(editorLayout.figure_align_custom) !== Boolean(
                        expectedCurrent.figure_align_custom || expectedCurrent.custom_figure_align
                    )) {
                return;
            }
        }
        window.FigureLayoutState.setAlign(align);
        window.FigureLayoutState.setSize(size);
        window.FigureLayoutState.setCustomAlign(customAlign);
        refreshCurrentEditorFigureLayout(qid);
    }

    window.setFigureLayout = function (qid, alignVal, sizeVal) {
        qid = parseInt(qid, 10);
        if (!qid) return;
        const q = window.PaperStore.questionsMap[qid];
        if (!q) return;
        if (typeof window.isQuestionSaveInFlight === 'function' && window.isQuestionSaveInFlight()) {
            if (window.showToast) window.showToast('试题正在保存，请稍候再调整插图排版。', 'info');
            return;
        }

        const allowedAlignments = ['right', 'bottom_left', 'center', 'bottom_right'];
        const nextAlign = allowedAlignments.includes(alignVal) ? alignVal : getQuestionFigAlign(q);
        const nextSize = normalizeFigureSize(sizeVal);
        const writeState = getFigureLayoutWriteState(qid, q);
        const requestSequence = writeState.revision + 1;
        writeState.revision = requestSequence;
        writeState.pending += 1;
        figureLayoutMutationRevision[qid] = (figureLayoutMutationRevision[qid] || 0) + 1;
        const requestedLayout = {
            figure_align: nextAlign,
            custom_figure_align: nextAlign,
            figure_align_custom: true,
            figure_size: nextSize
        };

        // Optimistically update both layout dimensions so position and size never
        // drift apart between the bank card and the A4 canvas.
        const loadedItem = window.PaperStore.cart.find(item => Number(item.id) === qid);
        if (loadedItem?.saved_figure) {
            delete loadedItem.saved_figure;
            saveCartToStorage();
        }
        applyQuestionFigureLayout(q, requestedLayout);
        syncCurrentEditorFigureLayout(qid, requestedLayout);

        const existingPopover = document.getElementById('figureAlignPopoverMenu');
        if (existingPopover?.open) existingPopover.close();
        rerenderFigureLayoutPreviews();

        const formData = new FormData();
        formData.append('figure_align', nextAlign);
        formData.append('figure_size', nextSize);

        const requestPromise = writeState.tail.catch(() => undefined).then(() => fetch(
            `/api/questions/${qid}/figure_layout`,
            { method: 'POST', body: formData }
        )).then(async res => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.status !== 'success') {
                throw new Error(data.detail || data.message || `HTTP ${res.status}`);
            }
            return data;
        });
        writeState.tail = requestPromise;

        writeState.settled = requestPromise.then(data => {
            writeState.confirmed = {
                figure_align: allowedAlignments.includes(data.figure_align) ? data.figure_align : nextAlign,
                custom_figure_align: allowedAlignments.includes(data.figure_align) ? data.figure_align : nextAlign,
                figure_align_custom: data.figure_align_custom !== false,
                figure_size: normalizeFigureSize(data.figure_size || nextSize)
            };
            const editorReconciled = typeof window.reconcileEditorFigureLayout === 'function'
                && window.reconcileEditorFigureLayout(
                    qid,
                    writeState.confirmed,
                    requestedLayout,
                    true
                );
            if (!editorReconciled && typeof window.commitEditorFigureLayoutBaseline === 'function'
                    && window.EditorState && window.EditorState.questionId === qid) {
                window.commitEditorFigureLayoutBaseline(
                    qid,
                    writeState.confirmed.figure_align,
                    writeState.confirmed.figure_size,
                    writeState.confirmed.figure_align_custom
                );
            }
            if (writeState.revision !== requestSequence) return;
            const currentQuestion = window.PaperStore.questionsMap[qid];
            applyQuestionFigureLayout(currentQuestion, writeState.confirmed);
            if (editorReconciled) refreshCurrentEditorFigureLayout(qid);
            else syncCurrentEditorFigureLayout(qid, writeState.confirmed, true, requestedLayout);
            rerenderFigureLayoutPreviews();
            const alignLabels = {
                'right': '题干右侧',
                'bottom_left': '下方居左',
                'center': '下方居中',
                'bottom_right': '下方居右'
            };
            const seqNum = currentQuestion && currentQuestion.seq_num !== undefined
                ? currentQuestion.seq_num
                : qid;
            if (window.showToast) {
                window.showToast(`已调整试题 #${seqNum} 插图：${alignLabels[writeState.confirmed.figure_align]} · ${FIGURE_SIZE_LABELS[writeState.confirmed.figure_size]}`, 'success');
            }
        })
        .catch(err => {
            if (writeState.revision !== requestSequence) return;
            const currentQuestion = window.PaperStore.questionsMap[qid];
            applyQuestionFigureLayout(currentQuestion, writeState.confirmed);
            const editorReconciled = typeof window.reconcileEditorFigureLayout === 'function'
                && window.reconcileEditorFigureLayout(
                    qid,
                    writeState.confirmed,
                    requestedLayout,
                    false
                );
            if (editorReconciled) refreshCurrentEditorFigureLayout(qid);
            else syncCurrentEditorFigureLayout(qid, writeState.confirmed, false, requestedLayout);
            rerenderFigureLayoutPreviews();
            console.error('Update figure layout failed:', err);
            if (window.showToast) window.showToast(`插图排版保存失败：${err.message}`, 'error');
        })
        .finally(() => {
            writeState.pending = Math.max(0, writeState.pending - 1);
            if (writeState.pending === 0 && writeState.revision === requestSequence) {
                delete figureLayoutWrites[qid];
            }
            if (typeof window.prunePaperQuestionCache === 'function') window.prunePaperQuestionCache();
        });
    };

    window.setFigureAlign = function (qid, alignVal) {
        const q = window.PaperStore.questionsMap[parseInt(qid, 10)] || {};
        const currentSize = getQuestionFigSize(q);
        const nextSize = alignVal === 'right' && ['medium', 'large'].includes(currentSize)
            ? 'small'
            : currentSize;
        window.setFigureLayout(qid, alignVal, nextSize);
    };

    window.setFigureSize = function (qid, sizeVal) {
        const q = window.PaperStore.questionsMap[parseInt(qid, 10)] || {};
        const currentAlign = getQuestionFigAlign(q);
        const nextAlign = currentAlign === 'right' && ['medium', 'large'].includes(sizeVal)
            ? 'bottom_right'
            : currentAlign;
        window.setFigureLayout(qid, nextAlign, sizeVal);
    };

    window.showFigureAlignPopover = function (event, qid) {
        event.preventDefault();
        event.stopPropagation();

        qid = parseInt(qid, 10);
        const q = window.PaperStore.questionsMap[qid] || {};
        const currentAlign = getQuestionFigAlign(q);
        const currentSize = getQuestionFigSize(q);

        const origin = event.target.closest('button, img') || event.target;
        const trigger = origin.closest('.paper-figure-tools')?.querySelector('.paper-figure-trigger') || origin;
        const align = trigger.dataset.align || currentAlign;
        const size = trigger.dataset.size || currentSize;
        document.getElementById('figureAlignPopoverMenu')?.close();
        const popover = document.createElement('dialog');
        popover.id = 'figureAlignPopoverMenu';
        popover.setAttribute('aria-labelledby', 'paperFigureTitle');
        const choices = [
            ['right', '题干右侧', 'align-right'],
            ['bottom_left', '题干下方居左', 'align-left'],
            ['center', '题干下方居中', 'align-center'],
            ['bottom_right', '题干下方居右', 'align-right']
        ];
        popover.innerHTML = `
            <header><h3 id="paperFigureTitle">插图排版</h3>
                <button type="button" aria-label="关闭插图排版" data-close><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
            </header>
            <div class="figure-positions" role="group" aria-label="插图位置">
                ${choices.map(([id, label, icon]) => `
                    <button type="button" data-position="${id}" aria-label="插图位置：${label}" aria-pressed="${id === align}">
                        <i class="fa-solid fa-${icon}" aria-hidden="true"></i>${label}
                        ${id === align ? '<i class="fa-solid fa-check" aria-hidden="true"></i>' : ''}
                    </button>`).join('')}
            </div>
            <h4>尺寸</h4>
            <div class="figure-sizes" role="group" aria-label="插图尺寸">
                ${FIGURE_SIZE_VALUES.map(id => `
                    <button type="button" data-size="${id}" aria-pressed="${id === size}"
                        title="${align === 'right' && ['medium', 'large'].includes(id) ? '插图将移到题干下方居右' : '插图尺寸：' + FIGURE_SIZE_LABELS[id]}"
                        aria-label="插图尺寸：${FIGURE_SIZE_LABELS[id]}">${FIGURE_SIZE_LABELS[id]}</button>`).join('')}
            </div>`;
        popover.addEventListener('close', () => {
            window.removeEventListener('resize', place);
            popover.remove();
        }, {once:true});
        popover.addEventListener('click', e => {
            const button = e.target.closest('button');
            if (!button) {
                const r = popover.getBoundingClientRect();
                if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) popover.close();
                return;
            }
            popover.close();
            if (button.dataset.position) window.setFigureAlign(qid, button.dataset.position);
            if (button.dataset.size) window.setFigureSize(qid, button.dataset.size);
        });
        document.body.appendChild(popover);
        const bounds = origin.getBoundingClientRect();
        popover.showModal();
        const place = () => {
            const gap = 8;
            const w = popover.offsetWidth, h = popover.offsetHeight;
            const left = bounds.left + (bounds.width - w) / 2;
            const top = bounds.bottom + gap + h <= window.innerHeight - gap
                ? bounds.bottom + gap : bounds.top - gap - h;
            popover.style.left = Math.max(gap, Math.min(left, window.innerWidth - w - gap)) + 'px';
            popover.style.top = Math.max(gap, Math.min(top, window.innerHeight - h - gap)) + 'px';
        };
        place();
        window.addEventListener('resize', place);
        popover.querySelector('.figure-positions [aria-pressed=true]')?.focus({preventScroll:true});
    };

    function handleFigureAlignImageEvent(event) {
        const image = event.target && event.target.closest
            ? event.target.closest('img[data-figure-align-qid]')
            : null;
        if (!image) return;
        const qid = parseInt(image.dataset.figureAlignQid, 10);
        if (!qid) return;
        event.preventDefault();
        event.stopPropagation();
        window.showFigureAlignPopover(event, qid);
    }

    document.addEventListener('click', handleFigureAlignImageEvent);
    document.addEventListener('contextmenu', handleFigureAlignImageEvent);

    function splitChoiceContentForPaperPreview(raw) {
        const source = String(raw || '');
        const beginMarker = '\\begin{choices}';
        const endMarker = '\\end{choices}';
        const beginIndex = source.indexOf(beginMarker);
        if (beginIndex < 0) {
            return { stemRaw: source, choicesRaw: '' };
        }

        const endIndex = source.indexOf(endMarker, beginIndex + beginMarker.length);
        if (endIndex < 0) {
            return { stemRaw: source, choicesRaw: '' };
        }

        const choicesEnd = endIndex + endMarker.length;
        return {
            stemRaw: `${source.slice(0, beginIndex)}\n${source.slice(choicesEnd)}`.trim(),
            choicesRaw: source.slice(beginIndex, choicesEnd).trim()
        };
    }

    function shouldPreserveInlinePaperImages(raw) {
        const source = String(raw || '');
        const imagePattern = /!\[.*?\]\(([^)]+)\)/g;
        const matches = [...source.matchAll(imagePattern)];
        if (matches.length === 0) return false;

        // A trailing image (or a trailing cluster of images) is the legacy
        // detachable figure layout controlled by figure_align.  As soon as
        // authored content continues after the first image, the image is an
        // inline document anchor.  This includes images inside tabular cells,
        // between sub-questions, and before captions or explanatory text.
        const firstImageIndex = matches[0].index || 0;
        const trailingContent = source.slice(firstImageIndex)
            .replace(imagePattern, '')
            .trim();
        return trailingContent.length > 0;
    }

    const FIGURE_SIZE_VALUES = ['auto', 'small', 'medium', 'large'];
    const FIGURE_SIZE_LABELS = {
        auto: '自动',
        small: '小',
        medium: '中',
        large: '大'
    };

    function normalizeFigureSize(value) {
        return FIGURE_SIZE_VALUES.includes(value) ? value : 'auto';
    }

    function getQuestionFigSize(q) {
        return normalizeFigureSize(q && q.figure_size);
    }

    function getFigureDimensions(figSize, figAlign, imageCount) {
        const count = Math.max(1, parseInt(imageCount, 10) || 1);
        if (figAlign === 'right') {
            return count > 1
                ? { maxWidth: 125, maxHeight: 115 }
                : { maxWidth: 155, maxHeight: 135 };
        }

        const size = normalizeFigureSize(figSize);
        const sharedDimensions = window.ImageLayoutTools && typeof window.ImageLayoutTools.sizeDimensions === 'function'
            ? window.ImageLayoutTools.sizeDimensions('detached', size) : null;
        if (sharedDimensions) return sharedDimensions;
        if (size === 'medium') return { maxWidth: 320, maxHeight: 240 };
        if (size === 'large') return { maxWidth: 420, maxHeight: 300 };
        if (size === 'auto' && count > 1) return { maxWidth: 150, maxHeight: 140 };
        return { maxWidth: 200, maxHeight: 170 };
    }

    function getDetachedFigureMetrics(raw, figAlign, figSize) {
        const fullSource = String(raw || '');
        const source = window.ImageLayoutTools ? window.ImageLayoutTools.split(fullSource).tail : fullSource;
        if (shouldPreserveInlinePaperImages(source)) {
            return {
                count: 0,
                effectiveAlign: figAlign || 'right',
                maxWidth: 0,
                maxHeight: 0,
                blockHeight: 0
            };
        }

        const sources = [];
        const imagePattern = /!\[.*?\]\(([^)]+)\)/g;
        let match;
        while ((match = imagePattern.exec(source)) !== null) {
            const value = String(match[1] || '').trim();
            if (value && !sources.includes(value)) sources.push(value);
        }
        const count = sources.length;
        const effectiveAlign = count > 1 && figAlign === 'right'
            ? 'center'
            : (figAlign || 'right');
        if (count === 0) {
            return { count, effectiveAlign, maxWidth: 0, maxHeight: 0, blockHeight: 0 };
        }

        let dimensions = getFigureDimensions(figSize, effectiveAlign, count);
        if (normalizeFigureSize(figSize) === 'auto' && count === 1 && effectiveAlign !== 'right') {
            // Natural dimensions are not available until the image loads. Reserve
            // the wide-image ceiling up front so pagination and solution space
            // cannot clip a late auto expansion from 200px to 420px.
            dimensions = { maxWidth: 420, maxHeight: 300 };
        }
        if (effectiveAlign === 'right') {
            return {
                count,
                effectiveAlign,
                ...dimensions,
                blockHeight: Math.max(0, dimensions.maxHeight - 70)
            };
        }

        // Reserve against the fixed A4 body, including both page borders.
        // This conservative upper bound is only the provisional figure/space
        // budget; final pagination still measures the loaded DOM at that width.
        const bodyWidth = A4_PAGE.width - 2 * A4_PAGE.margin - 2;
        const columns = Math.max(1, Math.floor(bodyWidth / (dimensions.maxWidth + 8)));
        const rows = Math.ceil(count / columns);
        return {
            count,
            effectiveAlign,
            ...dimensions,
            blockHeight: rows * dimensions.maxHeight + Math.max(0, rows - 1) * 8 + 30
        };
    }

    function figureImageStyle(dimensions) {
        return `max-width: min(100%, ${dimensions.maxWidth}px); max-height: ${dimensions.maxHeight}px; width: auto; height: auto;`;
    }

    function paperImageWidth(value) {
        return Math.min(17, Math.max(0.5, Math.round(Number(value) * 10) / 10));
    }

    function applyPaperImageWidth(image, layout) {
        if (!Number.isFinite(Number(layout?.width_cm)) || !layout.width_cm) return;
        // The menu accepts 0.1 cm steps. Keep exact document dimensions here
        // for automatic sizes and images scaled to fit a column.
        const width = Math.min(17, Math.max(0.05, Number(layout.width_cm)));
        image.dataset.paperWidthCm = String(width);
        image.dataset.paperAlign = layout.align;
        image.style.setProperty('width', `${width}cm`, 'important');
        image.style.setProperty('max-width', '100%', 'important');
        image.style.setProperty('max-height', '24cm', 'important');
        image.style.setProperty('height', 'auto', 'important');
    }

    window.applyPaperProofLayout = function (sheet, proof) {
        const badge = document.querySelector('.paper-live-badge');
        if (badge) badge.textContent = '调整排版 · ' + proof.page_count + ' 页';
        sheet.querySelectorAll('[data-paper-total-pages]').forEach(node => {
            node.textContent = String(proof.page_count);
        });
        // Shared material is inside the card of the first selected group member.
        // Word records tables in reading order, starting with that material.
        sheet.querySelectorAll('.paper-q-item[data-qid]').forEach(card => {
            const id = card.dataset.qid;
            const columns = proof.choice_columns?.[id];
            if ([1, 2, 4].includes(columns)) {
                card.querySelectorAll('.paper-choice-options-row .choices-grid').forEach(grid => {
                    grid.dataset.preferredColumns = grid.dataset.wordColumns = String(columns);
                    grid.style.setProperty('--word-columns', String(columns));
                });
            }
            const widths = proof.table_widths?.[id];
            if (widths?.length) {
                card.querySelectorAll('div.overflow-x-auto > table').forEach((table, index) => {
                    const ratios = widths[index];
                    if (!ratios?.length || !ratios.every(ratio => ratio > 0 && ratio <= 1)) return;
                    const group = document.createElement('colgroup');
                    for (const ratio of ratios) {
                        const col = document.createElement('col');
                        col.style.width = ratio * 100 + '%';
                        group.append(col);
                    }
                    table.querySelector(':scope > colgroup')?.remove();
                    table.prepend(group);
                    table.style.tableLayout = 'fixed';
                });
            }
            const images = proof.image_widths?.[id];
            if (images) card.querySelectorAll('img.paper-adjustable-image').forEach(image => {
                const key = window.ImageLayoutTools.key(image.getAttribute('src'));
                if (images[key]) applyPaperImageWidth(image, {
                    width_cm: images[key], align: image.dataset.paperAlign || 'center'
                });
            });
        });
    };

    let closePaperImageMenu;

    function showPaperImageMenu(image, item, q, key) {
        closePaperImageMenu?.();
        const popover = document.createElement('div');
        popover.className = 'paper-image-menu';
        popover.setAttribute('role', 'dialog');
        popover.setAttribute('aria-label', '调整卷面插图');
        const rect = image.getBoundingClientRect();
        const layout = effectivePaperImages(item, q)[key];
        const initialWidth = paperImageWidth(layout?.width_cm ||
            rect.width / getPaperLayoutScale(image) / window.ImageLayoutTools.pxPerCm);
        const initialAlign = layout?.align || 'center';
        const shared = groupImageMembers(q, key).length > 0;
        const options = [['left', '居左'], ['center', '居中'], ['right', '居右']];
        popover.innerHTML = `
            <div class="paper-image-heading">
                <strong>${shared ? '共用材料插图' : '卷面插图'}</strong>
                <button type="button" data-image-view><i class="fa-solid fa-magnifying-glass-plus" aria-hidden="true"></i> 放大查看</button>
                <button type="button" data-image-close aria-label="收起尺寸面板"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="paper-image-size">
                <label for="paperImageRange">宽度</label>
                <input id="paperImageRange" type="range" min="0.5" max="17" step="0.1" value="${initialWidth}">
                <input type="number" aria-label="插图宽度，单位厘米" min="0.5" max="17" step="0.1" value="${initialWidth}"> cm
            </div>
            <div class="paper-image-align" role="group" aria-label="指定宽度并对齐">
                ${options.map(([align, label]) => `<button type="button" data-align="${align}"
                    aria-pressed="${initialAlign === align}">${label}</button>`).join('')}
                <button type="button" data-image-auto>自动宽度</button>
            </div>`;
        document.body.appendChild(popover);
        const range = popover.querySelector('input[type="range"]');
        const number = popover.querySelector('input[type="number"]');
        const alignButtons = [...popover.querySelectorAll('[data-align]')];
        const left = Math.min(window.innerWidth - popover.offsetWidth - 12, rect.left + rect.width / 2 - popover.offsetWidth / 2);
        const top = rect.bottom + popover.offsetHeight + 16 <= window.innerHeight ? rect.bottom + 8
            : Math.min(window.innerHeight - popover.offsetHeight - 12, rect.top - popover.offsetHeight - 8);
        popover.style.left = `${Math.max(12, left)}px`;
        popover.style.top = `${Math.max(12, top)}px`;

        const controller = new AbortController();
        const listener = {signal: controller.signal, capture: true};
        const close = () => {
            controller.abort();
            popover.remove();
            closePaperImageMenu = null;
        };
        closePaperImageMenu = close;
        const closeAndFocus = () => {
            close();
            image.focus({preventScroll: true});
        };
        let align = initialAlign;
        const commit = (auto = false) => {
            const width = paperImageWidth(Number.isFinite(number.valueAsNumber) ? number.valueAsNumber : range.value);
            range.value = number.value = String(width);
            const next = {align, size: 'auto'};
            if (!auto) next.width_cm = width;
            setPaperImageLayout(item, q, key, next);
            window.renderPaperCanvas();
            const selector = `#a4PaperPreviewSheet :is(.paper-q-item[data-qid="${Number(q.id)}"],[data-experiment-continuation="${Number(q.id)}"]) img`;
            image = Array.from(document.querySelectorAll(selector)).find(candidate =>
                window.ImageLayoutTools.key(candidate.getAttribute('src')) === key) || image;
            if (auto) closeAndFocus();
        };
        for (const input of [range, number]) {
            input.addEventListener('input', () => {
                if (!Number.isFinite(input.valueAsNumber)) return;
                const width = paperImageWidth(input.valueAsNumber);
                (input === range ? number : range).value = String(width);
                applyPaperImageWidth(image, {width_cm: width, align});
            });
            input.addEventListener('change', () => commit());
        }
        for (const button of alignButtons) {
            button.onclick = () => {
                align = button.dataset.align;
                alignButtons.forEach(option => option.setAttribute('aria-pressed', String(button === option)));
                commit();
            };
        }
        popover.querySelector('[data-image-auto]').onclick = () => commit(true);
        popover.querySelector('[data-image-close]').onclick = closeAndFocus;
        popover.querySelector('[data-image-view]').onclick = () => {
            closeAndFocus();
            window.QuestionImageViewer.open(image);
        };
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                if (document.activeElement === number) number.blur();
                closeAndFocus();
            } else if (event.key === 'Enter' && event.target === number) {
                number.blur();
                closeAndFocus();
            }
        }, listener);
        document.addEventListener('pointerdown', event => {
            if (!popover.contains(event.target)) {
                if (document.activeElement === number) number.blur();
                close();
            }
        }, listener);
        range.focus({preventScroll: true});
    }

    function enablePaperImageControls(sheet) {
        if (!sheet || !window.ImageLayoutTools || !sheet.querySelector('.paper-q-item img')) return;
        const items = new Map(window.PaperStore.cart.map(item => [Number(item.id), item]));
        const snapshots = new Map(buildCartQuestionsPayload().map(item => [Number(item.id), item]));
        sheet.querySelectorAll('.paper-q-item img').forEach(image => {
            const id = Number(image.closest('.paper-q-item').dataset.qid);
            const item = items.get(id);
            const q = window.PaperStore.questionsMap[id];
            const src = image.getAttribute('src');
            if (!q || !item || !src || !window.MathBankSafe.safeImageUrl(src)) return;
            const key = window.ImageLayoutTools.key(src);
            const current = effectivePaperImages(item, q)[key];
            image.draggable = false;
            image.tabIndex = 0;
            image.setAttribute('role', 'button');
            image.setAttribute('aria-haspopup', 'dialog');
            image.setAttribute('aria-label', `调整${image.alt || '插图'}尺寸，放大查看`);
            image.title = '点击调整插图，按住 Ctrl 或 Cmd 点击放大查看';
            image.removeAttribute('data-safe-image-open');
            image.removeAttribute('data-figure-align-qid');
            image.classList.add('paper-adjustable-image');
            const printed = window.PrintProof.measuredWidth(snapshots.get(id), key);
            applyPaperImageWidth(image, printed ? {width_cm: printed, align: current?.align || 'center'} : current);
            const open = event => {
                if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                event.stopPropagation();
                showPaperImageMenu(image, item, q, key);
            };
            image.addEventListener('click', open);
            image.addEventListener('contextmenu', open);
            image.addEventListener('keydown', open);
        });
    }

    function applyAutoFigureImageSize(image) {
        if (!image || image.dataset.paperWidthCm || image.dataset.figureSize !== 'auto') return;
        if (image.dataset.figureAlign === 'right' || image.dataset.figureImageCount !== '1') return;
        if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) return;

        const isWide = image.naturalWidth / image.naturalHeight >= 1.6;
        const dimensions = isWide
            ? { maxWidth: 420, maxHeight: 300 }
            : { maxWidth: 200, maxHeight: 170 };
        image.style.maxWidth = `min(100%, ${dimensions.maxWidth}px)`;
        image.style.maxHeight = `${dimensions.maxHeight}px`;
        image.dataset.figureAutoResolved = isWide ? 'wide' : 'standard';
    }

    function initializeAutoFigureSizing(scope) {
        if (!scope || !scope.querySelectorAll) return;
        scope.querySelectorAll('img[data-figure-size="auto"]').forEach(image => {
            if (image.complete) {
                applyAutoFigureImageSize(image);
                return;
            }
            if (image.dataset.figureAutoListening === 'true') return;
            image.dataset.figureAutoListening = 'true';
            image.addEventListener('load', () => applyAutoFigureImageSize(image), { once: true });
        });
    }

    function paperContentReferenceContext(source, qid) {
        if (!window.PaperStore || !window.PaperStore.questionsMap) return null;
        const question = window.PaperStore.questionsMap[qid];
        const original = String(question && question.content || '');
        // Image extraction, choice cleanup and split options can change offsets.
        // Only a proved prefix keeps every original character at its position.
        if (!source || !original.startsWith(source) || !window.QuestionReferenceTools) return null;
        const checked = window.QuestionReferenceTools.prepare(original, {
            field: 'content', source: original,
            references: Array.isArray(question.question_references) ? question.question_references : []
        });
        const chars = Array.from(source);
        const references = checked.entries.filter(entry => entry.reference.end <= chars.length)
            .flatMap(entry => entry.members.map(member => ({
                ...member.reference,
                suffix: chars.slice(member.reference.end,
                    member.reference.end + Array.from(member.reference.suffix || '').length).join('')
            })));
        const signature = JSON.stringify((question.question_references || []).filter(item => item.field === 'content'));
        return {
            field: 'content', source, originalSource: original, sourceQuestionId: qid, references,
            isCurrent: () => String(window.PaperStore.questionsMap[qid]?.content || '') === original
                && !window.PaperStore.answerLoadingIds.has(qid)
                && JSON.stringify((window.PaperStore.questionsMap[qid]?.question_references || [])
                    .filter(item => item.field === 'content')) === signature
        };
    }

    function formatQuestionContentHtml(raw, qid = null, figAlign = 'right', embedInSolSpace = false, showControls = true, figSize = 'auto', imageLayouts = {}) {
        if (!raw) return embedInSolSpace ? { stemHtml: '', imgHtml: null } : '';
        if (window.PaperStore.questionsMap[qid]?.question_type === 'experimental') {
            // Render the complete experiment in source order, including its final figure.
            return window.parseMarkdownWithMath(raw, imageLayouts, paperContentReferenceContext(raw, qid));
        }
        let html = String(raw).trim();
        figAlign = figAlign || 'right';
        figSize = normalizeFigureSize(figSize);

        if (typeof window.cleanChoiceStemParentheses === 'function' && (html.includes('choices') || html.match(/^\s*[-*]?\s*[A-D][\.、\s]/m))) {
            if (html.includes('\\begin{choices}')) {
                const parts = html.split('\\begin{choices}');
                parts[0] = window.cleanChoiceStemParentheses(parts[0]);
                html = parts[0] + '\\begin{choices}' + parts[1];
            } else {
                html = window.cleanChoiceStemParentheses(html);
            }
        }

        const imageParts = window.ImageLayoutTools ? window.ImageLayoutTools.split(html) : null;
        if (imageParts?.tail && imageParts.matches.some(match => match.index >= imageParts.tailStart &&
            imageLayouts[window.ImageLayoutTools.key(match[1])]?.width_cm)) {
            // Explicit physical widths need a full line, including trailing groups.
            imageParts.tail = '';
        }
        const anchoredHtml = imageParts && imageParts.tail && imageParts.body
            ? window.parseMarkdownWithMath(imageParts.body, imageLayouts, paperContentReferenceContext(imageParts.body, qid)) : '';
        if (imageParts && imageParts.tail) html = imageParts.tail;
        if (imageParts ? (!imageParts.tail && imageParts.matches.length > 0) : shouldPreserveInlinePaperImages(html)) {
            const inlineHtml = typeof window.parseMarkdownWithMath === 'function'
                ? window.parseMarkdownWithMath(html, imageLayouts, paperContentReferenceContext(html, qid))
                : window.MathBankSafe.sanitizeRichHtml(html);
            if (embedInSolSpace) {
                return {
                    stemHtml: `<div>${inlineHtml}</div>`,
                    imgHtml: null,
                    figAlign: figAlign
                };
            }
            return inlineHtml;
        }

        // 1. Extract ALL Markdown image syntaxes ![](/static/uploads/xxx.png) BEFORE KaTeX processing
        const imgSrcList = [];
        const imgMatches = [...html.matchAll(/!\[.*?\]\(([^)]+)\)/g)];
        imgMatches.forEach(m => {
            const safeSrc = window.MathBankSafe.safeImageUrl(m[1]);
            if (safeSrc && !imgSrcList.includes(safeSrc)) imgSrcList.push(safeSrc);
        });
        html = html.replace(/!\[.*?\]\(([^)]+)\)/g, '').trim();
        
        // 2. Process LaTeX formulas, \underline, choices environment & LaTeX standard paragraphs via preprocessFormulaForKaTeX
        if (typeof window.parseMarkdownWithMath === 'function') {
            html = window.parseMarkdownWithMath(html, imageLayouts, paperContentReferenceContext(html, qid));
        } else {
            html = window.MathBankSafe.sanitizeRichHtml(html);
        }

        const stemText = anchoredHtml + html;

        if (imgSrcList.length > 0) {
            // 如果存在多张插图且原设定为右侧，默认自动优化调整为下方居中 (center) 展示
            const effectiveAlign = (imgSrcList.length > 1 && figAlign === 'right') ? 'center' : (figAlign || 'right');
            const alignLabelMap = {
                'right': '题干右侧',
                'bottom_left': '下方居左',
                'center': '下方居中',
                'bottom_right': '下方居右'
            };
            const currentLabel = alignLabelMap[effectiveAlign] || '下方居中';
            const currentSizeLabel = FIGURE_SIZE_LABELS[figSize] || FIGURE_SIZE_LABELS.auto;
            const iconClass = effectiveAlign === 'center'
                ? 'fa-align-center'
                : (effectiveAlign === 'bottom_left' ? 'fa-align-left' : 'fa-align-right');
            const qidAttr = parseInt(qid, 10) || 0;
            const countTag = imgSrcList.length > 1 ? ` (${imgSrcList.length}图)` : '';
            const dimensions = getFigureDimensions(figSize, effectiveAlign, imgSrcList.length);
            const imageStyle = figureImageStyle(dimensions);
            const sizingAttrs = `data-figure-size="${figSize}" data-figure-align="${effectiveAlign}" data-figure-image-count="${imgSrcList.length}"`;

            const imgClass = showControls 
                ? 'paper-figure-image max-w-full object-contain rounded-lg border border-slate-200 shadow-sm cursor-pointer hover:ring-2 hover:ring-brand-500 hover:scale-[1.02] transition-all inline-block'
                : 'paper-figure-image max-w-full object-contain rounded-lg border border-slate-200 shadow-sm inline-block';

            const imageControls = idx => showControls
                    ? `data-figure-align-qid="${qidAttr}" title="点击或右击可切换插图排版位置 (图${idx + 1} 当前: ${currentLabel})"`
                    : 'data-safe-image-open="true" role="button" tabindex="0" aria-haspopup="dialog" title="点击放大查看"';
            const imgsHtml = imgSrcList.map((src, idx) => {
                const controlAttrs = imageControls(idx);
                return `<img src="${window.MathBankSafe.escapeAttribute(src)}" alt="试题配图 ${idx + 1}" class="${imgClass}" style="${imageStyle}" ${sizingAttrs} ${controlAttrs} loading="lazy" decoding="async">`;
            }).join('');

            const btnHtml = showControls ? `
                <div class="mt-1 ${effectiveAlign === 'center' ? 'text-center' : (effectiveAlign === 'bottom_left' ? 'text-left' : 'text-right')}">
                    <button type="button" class="paper-figure-trigger" onclick="window.showFigureAlignPopover(event, ${qidAttr})"
                        aria-haspopup="dialog" data-align="${window.MathBankSafe.escapeAttribute(effectiveAlign)}" data-size="${normalizeFigureSize(figSize)}"
                        aria-label="调整插图排版，${currentLabel}，${currentSizeLabel}${countTag}">
                        <i class="fa-solid ${iconClass}" aria-hidden="true"></i>${currentLabel} · ${currentSizeLabel}${countTag}<i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
                    </button>
                </div>
            ` : '';

            const imgControlHtml = `
                <div class="inline-block max-w-full relative group/fig paper-figure-tools">
                    <div class="flex flex-wrap items-center ${effectiveAlign === 'center' ? 'justify-center' : (effectiveAlign === 'bottom_left' ? 'justify-start' : 'justify-end')} gap-2">
                        ${imgsHtml}
                    </div>
                    ${btnHtml}
                </div>
            `;

            if (embedInSolSpace && ['bottom_left', 'center', 'bottom_right'].includes(effectiveAlign)) {
                return {
                    stemHtml: `<div>${stemText}</div>`,
                    imgHtml: imgControlHtml,
                    figAlign: effectiveAlign
                };
            }

            if (effectiveAlign === 'bottom_left') {
                return `<div>${stemText}</div><div class="my-2 text-left">${imgControlHtml}</div>`;
            } else if (effectiveAlign === 'center') {
                return `<div>${stemText}</div><div class="my-2 text-center">${imgControlHtml}</div>`;
            } else if (effectiveAlign === 'bottom_right') {
                return `<div>${stemText}</div><div class="my-2 text-right">${imgControlHtml}</div>`;
            } else { // default 'right': Give text 70%+ dominant width, constrain figure container to 160px
                const rightImgsHtml = imgSrcList.map((src, idx) => {
                    const controlAttrs = imageControls(idx);
                    const rightDimensions = getFigureDimensions(figSize, 'right', imgSrcList.length);
                    const rightImgClass = showControls
                        ? 'paper-figure-image max-w-full object-contain rounded-lg border border-slate-200 shadow-sm cursor-pointer hover:ring-2 hover:ring-brand-500 hover:scale-[1.02] transition-all inline-block'
                        : 'paper-figure-image max-w-full object-contain rounded-lg border border-slate-200 shadow-sm inline-block';
                    return `<img src="${window.MathBankSafe.escapeAttribute(src)}" alt="试题配图 ${idx + 1}" class="${rightImgClass}" style="${figureImageStyle(rightDimensions)}" data-figure-size="${figSize}" data-figure-align="right" data-figure-image-count="${imgSrcList.length}" ${controlAttrs} loading="lazy" decoding="async">`;
                }).join('');

                const rightImgControlHtml = `
                    <div class="inline-block max-w-full relative group/fig paper-figure-tools">
                        <div class="flex flex-wrap items-center justify-end gap-1.5">
                            ${rightImgsHtml}
                        </div>
                        ${btnHtml}
                    </div>
                `;

                return `
                    <div class="flex items-start justify-between gap-3 my-1">
                        <div class="flex-1 min-w-0 pr-1" style="max-width: calc(100% - 170px);">${stemText}</div>
                        <div class="shrink-0 text-right" style="width: 160px; max-width: 160px;">${rightImgControlHtml}</div>
                    </div>
                `;
            }
        }
        
        if (embedInSolSpace) {
            return { stemHtml: stemText, imgHtml: null, figAlign: figAlign };
        }

        return stemText;
    }

    // Init on DOMContentLoaded
    document.addEventListener('DOMContentLoaded', function () {
        initPaperSplitResizer();
        loadStateFromStorage();
        updateCartBadges();
        // The dashboard badge needs only the saved IDs. The paper workspace
        // revalidates the complete basket and warms Word when the user opens it.
    });

})();
