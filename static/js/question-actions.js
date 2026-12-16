        // image-tools.js is loaded immediately before this module. Keep its public badge
        // renderers, but normalize every image path at the cascade boundary so
        // stored answer Markdown and API payloads cannot break out through a
        // filename/title interpolation in the legacy badge markup.
        (() => {
            const renderContentBadges = window.renderIllustrationBadges;
            if (typeof renderContentBadges === 'function') {
                window.renderIllustrationBadges = function() {
                    uploadedImages = Array.isArray(uploadedImages)
                        ? Array.from(new Set(uploadedImages.map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)))
                        : [];
                    return renderContentBadges();
                };
            }

            const renderAnswerBadges = window.renderAnswerImageBadges;
            if (typeof renderAnswerBadges === 'function') {
                window.renderAnswerImageBadges = function() {
                    uploadedAnswerImages = Array.isArray(uploadedAnswerImages)
                        ? Array.from(new Set(uploadedAnswerImages.map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)))
                        : [];
                    return renderAnswerBadges();
                };
            }

            window.collectAnswerImagePaths = function(markdown) {
                if (window.MathBankImageAssets) return window.MathBankImageAssets.collect(markdown);
                markdown = String(markdown || '');
                const foundImages = [];
                const imagePattern = /!\[.*?\]\(([^)]+)\)/g;
                let match;
                while ((match = imagePattern.exec(markdown)) !== null) {
                    const safePath = window.MathBankSafe.safeImageUrl(match[1]);
                    if (safePath && !foundImages.includes(safePath)) {
                        foundImages.push(safePath);
                    }
                }
                return foundImages;
            };

            window.syncAnswerImagesFromMarkdown = function() {
                const textarea = document.getElementById('editAnswerMarkdown');
                const markdown = textarea ? textarea.value : '';
                const hidden = new Set(TikzState.referencePaths());
                uploadedAnswerImages = window.collectAnswerImagePaths(markdown).filter(path => !hidden.has(path));
                if (typeof window.renderAnswerImageBadges === 'function') {
                    window.renderAnswerImageBadges();
                }
            };
        })();

        function syncEditorImageReferences() {
            const hidden = new Set(TikzState.referencePaths());
            const content = document.getElementById('editContent');
            const answer = document.getElementById('editAnswerMarkdown');
            uploadedImages = window.collectAnswerImagePaths(content ? content.value : '')
                .filter(path => !hidden.has(path));
            uploadedAnswerImages = window.collectAnswerImagePaths(answer ? answer.value : '')
                .filter(path => !hidden.has(path));
        }
        window.syncEditorImageReferences = syncEditorImageReferences;

        function editorAssetReferences() {
            syncEditorImageReferences();
            return Array.from(new Set([...window.MathBankImageAssets.all(
                document.getElementById('editContent').value,
                document.getElementById('editAnswerMarkdown').value,
                TikzState.contentAssets, TikzState.answerAssets
            ), ...window.MathBankImageAssets.collect(document.getElementById('editReview').value)]));
        }
        window.editorAssetReferences = editorAssetReferences;

        function applyEditorAssetPathMap(rawMapping, session) {
            if (!EditorState.isCurrent(session) || !window.MathBankImageAssets) return;
            const mapping = window.MathBankImageAssets.normalizeMap(rawMapping);
            if (!Object.keys(mapping).length) return;
            const content = document.getElementById('editContent');
            const answer = document.getElementById('editAnswerMarkdown');
            const review = document.getElementById('editReview');
            const mapped = window.MathBankImageAssets.mapRecord({
                content: content.value, answer_markdown: answer.value,
                review: review.value,
                content_tikz_assets: TikzState.contentAssets, answer_tikz_assets: TikzState.answerAssets,
                image_layouts: FigureLayoutState.imageLayouts
            }, mapping);
            // Only migrate URLs in the current values: text typed while saving
            // and later additions/removals remain untouched and remain dirty.
            window.MathBankImageAssets.mapInput(content, mapping);
            window.MathBankImageAssets.mapInput(answer, mapping);
            window.MathBankImageAssets.mapInput(review, mapping);
            TikzState.contentAssets = mapped.content_tikz_assets;
            TikzState.answerAssets = mapped.answer_tikz_assets;
            FigureLayoutState.imageLayouts = mapped.image_layouts;
            syncEditorImageReferences();
            if (typeof window.updateContentPreview === 'function') window.updateContentPreview();
            if (typeof window.updateAnswerPreview === 'function') window.updateAnswerPreview();
            if (typeof window.updateReviewPreview === 'function') window.updateReviewPreview();
            if (typeof renderIllustrationBadges === 'function') renderIllustrationBadges();
            if (typeof window.renderAnswerImageBadges === 'function') window.renderAnswerImageBadges();
            if (typeof window.renderAnswerTikzAssets === 'function') window.renderAnswerTikzAssets();
        }

        function findContentTikzImagePath(markdown) {
            return window.collectAnswerImagePaths(markdown).find(path => {
                const filename = String(path).split('/').pop() || '';
                return filename.startsWith('tikz_');
            }) || '';
        }

        window.hydrateTikzState = function(record) {
            const tikzCode = String(record && record.tikz_code || '').trim();
            const storedContentAssets = Array.isArray(record && record.content_tikz_assets)
                ? record.content_tikz_assets
                : [];
            TikzState.contentAssets = storedContentAssets.length > 0
                ? storedContentAssets
                : (tikzCode ? [{
                    id: 'content_tikz_legacy',
                    image_path: findContentTikzImagePath(record.content || ''),
                    tikz_code: tikzCode,
                    instruction: '',
                    reference_image_path: window.MathBankSafe.safeImageUrl(
                        record.tikz_reference_image_path || ''
                    )
                }] : []);
            TikzState.answerAssets = Array.isArray(record && record.answer_tikz_assets)
                ? record.answer_tikz_assets
                : [];
        };

        function resetTikzEditorState() {
            TikzState.reset();
            FigureLayoutState.reset();
            if (typeof window.renderContentTikzAssets === 'function') window.renderContentTikzAssets();
            if (typeof window.renderAnswerTikzAssets === 'function') window.renderAnswerTikzAssets();
        }

        function startNewQuestionWithoutPrompt() {
            if (window.blockEditorSessionChangeWhileSaving && window.blockEditorSessionChangeWhileSaving()) {
                return;
            }
            if (typeof window.invalidatePendingQuestionDetailLoad === 'function') {
                window.invalidatePendingQuestionDetailLoad();
            }
            EditorState.reset();
            window.BioBank.hydrateEditor();
            if (typeof window.setQuestionDetailEditAvailability === 'function') {
                window.setQuestionDetailEditAvailability(false);
            }
            document.getElementById('editorTitle').textContent = '录入生物试题';
            
            document.getElementById('editContent').value = '';
            document.getElementById('editSource').value = '';
            document.getElementById('editAnswerMarkdown').value = '';
            document.getElementById('editReview').value = '';
            loadAssociatedQuestionsInList(null);
            if (document.getElementById('editTags')) document.getElementById('editTags').value = '';
            if (typeof window.resetEditorSubKnowledge === 'function') window.resetEditorSubKnowledge();
            
            
            uploadedImages = [];
            uploadedAnswerImages = [];
            resetTikzEditorState();
            renderIllustrationBadges();
            
            document.getElementById('editQType').value = 'single_choice';
            document.getElementById('editDifficulty').selectedIndex = 0;
            document.getElementById('editCompulsory').value = '';
            document.getElementById('editCompulsory').onchange();
            
            document.getElementById('editQType').dispatchEvent(new Event('change'));
            document.getElementById('editDifficulty').dispatchEvent(new Event('change'));
            
            document.getElementById('editContent').dispatchEvent(new Event('input'));
            document.getElementById('editAnswerMarkdown').dispatchEvent(new Event('input'));
            document.getElementById('editorSection').scrollTop = 0;
            
            backupEditorState(null, null);
        }

        // Toast Helper
        function clearEditor() {
            // This function is called directly from index.html, so the guard
            // must live here rather than relying on the button or caller.
            if (window.blockEditorSessionChangeWhileSaving && window.blockEditorSessionChangeWhileSaving()) {
                return;
            }
            if (confirm('确认清空当前所有的编辑草稿吗？此操作无法撤销。')) {
                if (typeof window.invalidatePendingQuestionDetailLoad === 'function') {
                    window.invalidatePendingQuestionDetailLoad();
                }
                EditorState.reset();
            window.BioBank.hydrateEditor();
                document.getElementById('editorTitle').textContent = '录入生物试题';
                
                document.getElementById('editContent').value = '';
                document.getElementById('editSource').value = '';
                document.getElementById('editAnswerMarkdown').value = '';
                document.getElementById('editReview').value = '';
                if (document.getElementById('editTags')) document.getElementById('editTags').value = '';
                if (typeof window.resetEditorSubKnowledge === 'function') window.resetEditorSubKnowledge();
                document.getElementById('editRelatedQuestion').value = '';
                document.getElementById('editRelatedQuestionNum').value = '';
                document.getElementById('editReview').dispatchEvent(new Event('input')); // Hide review preview
                loadAssociatedQuestionsInList(null); // Reset associated questions panel
                
                
                uploadedImages = [];
                uploadedAnswerImages = [];
                resetTikzEditorState();
                renderIllustrationBadges();
                
                // Reset select lists
                document.getElementById('editQType').value = 'single_choice';
                document.getElementById('editDifficulty').selectedIndex = 0;
                document.getElementById('editCompulsory').value = '';
                document.getElementById('editCompulsory').onchange();
                
                document.getElementById('editQType').dispatchEvent(new Event('change'));
                document.getElementById('editDifficulty').dispatchEvent(new Event('change'));
                
                
                // Refresh previews
                document.getElementById('editContent').dispatchEvent(new Event('input'));
                document.getElementById('editAnswerMarkdown').dispatchEvent(new Event('input'));
                
                showToast('草稿已重置');

                // Reset the original state directly from the DOM!
                backupEditorState(null, null);
            }
        }

        function startNewQuestion() {
            if (window.blockEditorSessionChangeWhileSaving && window.blockEditorSessionChangeWhileSaving()) {
                return;
            }
            if (typeof window.invalidatePendingQuestionDetailLoad === 'function') {
                window.invalidatePendingQuestionDetailLoad();
            }
            EditorState.reset();
            window.BioBank.hydrateEditor();
            if (typeof window.setQuestionDetailEditAvailability === 'function') {
                window.setQuestionDetailEditAvailability(false);
            }
            document.getElementById('editorTitle').textContent = '录入生物试题';

            document.getElementById('editContent').value = '';
            document.getElementById('editSource').value = '';
            document.getElementById('editAnswerMarkdown').value = '';
            document.getElementById('editReview').value = '';
            if (document.getElementById('editTags')) document.getElementById('editTags').value = '';
            if (typeof window.resetEditorSubKnowledge === 'function') window.resetEditorSubKnowledge();
            
            document.getElementById('editRelatedQuestion').value = '';
            document.getElementById('editRelatedQuestionNum').value = '';
            document.getElementById('editReview').dispatchEvent(new Event('input')); // Hide review preview
            loadAssociatedQuestionsInList(null); // Reset associated questions panel
            
            // Clear hidden caches to avoid invisible leftovers when switching tabs
            
            
            uploadedImages = [];
            uploadedAnswerImages = [];
            resetTikzEditorState();
            renderIllustrationBadges();
            
            // Reset selects
            document.getElementById('editQType').value = 'single_choice';
            document.getElementById('editDifficulty').selectedIndex = 0;
            document.getElementById('editCompulsory').value = '';
            document.getElementById('editCompulsory').onchange();
            
            document.getElementById('editQType').dispatchEvent(new Event('change'));
            document.getElementById('editDifficulty').dispatchEvent(new Event('change'));
            
            
            // Sync-clear all previews to avoid 250ms debounce flash
            document.getElementById('contentPreview').innerHTML = '<p class="text-slate-400 italic">在左侧框中输入，此处将实时展示最终排版效果...</p>';
            document.getElementById('paperContent').innerHTML = '<p class="text-slate-400 italic text-center py-10">输入题干内容后，此处将展示实时试卷排版效果。</p>';
            document.getElementById('answerPreview').innerHTML = '<p class="text-slate-400 italic">在左侧输入解析内容，此处将实时展示 LaTeX 渲染排版...</p>';
            document.getElementById('paperAnalysisContent').innerHTML = '<p class="text-slate-400 italic">暂无解析内容。</p>';
            
            // Refresh previews
            document.getElementById('editContent').dispatchEvent(new Event('input'));
            document.getElementById('editAnswerMarkdown').dispatchEvent(new Event('input'));
            
            // Scroll editor into view
            document.getElementById('editorSection').scrollTop = 0;
            
            // Reload list styling selection
            loadQuestions();
            
            showToast('开始录入生物试题！');

            // Reset the original state directly from the DOM!
            backupEditorState(null, null);
        }

        let relatedListLoadSequence = 0;
        let relatedDropdownLoadSequence = 0;
        let relatedListController = null;
        let relatedCandidateController = null;
        let relatedCandidateTimer = null;
        let relatedSelectionRevision = 0;
        let relatedCandidatePage = 1;
        let relatedCandidatePages = 0;
        let relatedCandidateItems = [];
        let relatedCandidateSession = null;
        let relatedCandidateQuery = null;

        function cancelRelatedCandidateLoad() {
            ++relatedDropdownLoadSequence;
            clearTimeout(relatedCandidateTimer);
            relatedCandidateTimer = null;
            if (relatedCandidateController) relatedCandidateController.abort();
            relatedCandidateController = null;
        }

        function resetRelatedQuestionPicker() {
            cancelRelatedCandidateLoad();
            ++relatedListLoadSequence;
            if (relatedListController) relatedListController.abort();
            relatedListController = null;
            relatedSelectionRevision += 1;
            relatedCandidateItems = [];
            relatedCandidateSession = null;
            relatedCandidateQuery = null;
            relatedCandidatePage = 1;
            relatedCandidatePages = 0;
            const dropdown = document.getElementById('editRelatedQuestion');
            if (dropdown) dropdown.innerHTML = '<option value="">-- 选择要关联的题目 (可选) --</option>';
            ['editRelatedQuestionNum', 'editRelatedQuestionSearch'].forEach(id => {
                const input = document.getElementById(id);
                if (input) input.value = '';
            });
            const panel = document.getElementById('relatedQuestionSearchPanel');
            if (panel) panel.open = false;
            updateRelatedCandidatePagination('展开搜索或输入编号查找题目');
        }

        function updateRelatedCandidatePagination(message) {
            const label = document.getElementById('relatedQuestionPageStatus');
            if (label) label.textContent = message || (relatedCandidatePages
                ? `${relatedCandidatePage} / ${relatedCandidatePages} 页` : '未找到匹配题目');
            const previous = document.getElementById('relatedQuestionPrevPage');
            const next = document.getElementById('relatedQuestionNextPage');
            if (previous) previous.disabled = relatedCandidatePage <= 1;
            if (next) next.disabled = !relatedCandidatePages || relatedCandidatePage >= relatedCandidatePages;
        }

        function relatedQuestionOption(question) {
            const option = document.createElement('option');
            option.value = String(question.id);
            option.setAttribute('data-seq-num', question.seq_num || '');
            let snippet = String(question.content || '').replace(/[$\#\*\_]/g, '').slice(0, 40);
            if (String(question.content || '').length > 40) snippet += '...';
            option.textContent = question.seq_num
                ? `#${question.seq_num} [${getTypeText(question.question_type)}] - ${snippet}`
                : `已选题目 ID ${question.id}`;
            return option;
        }

        // Render one bounded candidate page, preserving the current selected
        // option even when it lies outside that page. Never read the full bank.
        function renderRelatedQuestionOptions(items, selection, options = {}) {
            const dropdown = document.getElementById('editRelatedQuestion');
            if (!dropdown) return false;
            selection = String(selection || '');
            const previous = Array.from(dropdown.options).find(option => String(option.value) === selection);
            dropdown.innerHTML = '<option value="">-- 选择要关联的题目 (可选) --</option>';
            const seen = new Set();
            items.forEach(question => {
                const id = String(question.id);
                if (id === String(EditorState.questionId || '') || seen.has(id)) return;
                seen.add(id);
                const option = relatedQuestionOption(question);
                option.selected = id === selection;
                dropdown.appendChild(option);
            });
            if (selection && !seen.has(selection)) {
                const option = previous || relatedQuestionOption({id: selection});
                option.selected = true;
                dropdown.appendChild(option);
            }
            dropdown.value = selection;
            const numberInput = document.getElementById('editRelatedQuestionNum');
            const selected = Array.from(dropdown.options).find(option => String(option.value) === selection);
            if (numberInput && !options.keepNumberInput) {
                numberInput.value = selected ? (selected.getAttribute('data-seq-num') || '') : '';
            }
            return true;
        }

        function loadRelatedQuestionCandidates(options = {}) {
            const session = options.session || EditorState.snapshot();
            cancelRelatedCandidateLoad();
            const sequence = relatedDropdownLoadSequence;
            const revision = relatedSelectionRevision;
            const controller = new AbortController();
            relatedCandidateController = controller;
            const page = options.page || 1;
            const params = new URLSearchParams({page: String(page), page_size: '20'});
            if (session.questionId) params.set('exclude_id', session.questionId);
            if (options.seqNum) params.set('seq_num', options.seqNum);
            else if (options.questionId) params.set('question_id', options.questionId);
            else params.set('q', options.query || '');
            const isCurrent = () => EditorState.isCurrent(session)
                && sequence === relatedDropdownLoadSequence;
            updateRelatedCandidatePagination('查找中...');
            const timeout = setTimeout(() => controller.abort(), MathBankTimeouts.QUERY_MS);
            return fetch(`/api/questions/association-candidates?${params}`, {signal: controller.signal})
                .then(response => {
                    if (!response.ok) throw new Error('关联题目查找失败');
                    return response.json();
                })
                .then(result => {
                    if (!isCurrent()) return false;
                    if (!result || !Array.isArray(result.items) || result.items.length > 20) {
                        throw new Error('关联题目选项格式错误');
                    }
                    const dropdown = document.getElementById('editRelatedQuestion');
                    let selection = dropdown.value;
                    if (options.seqNum && revision === relatedSelectionRevision) {
                        selection = result.items.length ? String(result.items[0].id) : '';
                    }
                    if (options.clearMissingSelection && result.items.length === 0
                            && revision === relatedSelectionRevision
                            && selection === String(options.questionId)) {
                        // Only a successful exact lookup proves this stable ID
                        // disappeared; transport/JSON errors never clear edits.
                        const missingId = selection;
                        selection = '';
                        if (originalQuestionState
                                && String(originalQuestionState.related_question_id || '') === missingId) {
                            commitEditorRelatedBaseline(session, '');
                        }
                    }
                    relatedCandidateItems = result.items;
                    relatedCandidateSession = session;
                    relatedCandidatePage = Number(result.page) || page;
                    relatedCandidatePages = Number(result.total_pages) || 0;
                    relatedCandidateQuery = options.seqNum || options.questionId ? null : String(options.query || '');
                    renderRelatedQuestionOptions(result.items, selection, {keepNumberInput: Boolean(options.seqNum)});
                    updateRelatedCandidatePagination();
                    return true;
                })
                .catch(error => {
                    if (!isCurrent()) return false;
                    updateRelatedCandidatePagination(error.name === 'AbortError' ? '查找超时，请重试' : '查找失败，请重试');
                    if (error.name !== 'AbortError') console.error('Failed to find related questions:', error);
                    return false;
                })
                .finally(() => {
                    clearTimeout(timeout);
                    if (relatedCandidateController === controller) relatedCandidateController = null;
                });
        }

        // Hydration uses only already returned associated rows. A saved draft
        // may resolve its single selected stable ID through the bounded API.
        function refreshRelatedDropdown(selectedId, options = {}) {
            const session = options.session || EditorState.snapshot();
            if (!EditorState.isCurrent(session) || (options.isCurrent && !options.isCurrent())) return Promise.resolve(false);
            const dropdown = document.getElementById('editRelatedQuestion');
            if (!dropdown) return Promise.resolve(false);
            if (options.refreshAfterDelete) {
                cancelRelatedCandidateLoad();
                relatedCandidateItems = [];
                relatedCandidateSession = null;
                relatedCandidateQuery = null;
                relatedCandidatePage = 1;
                relatedCandidatePages = 0;
                updateRelatedCandidatePagination('展开搜索或输入编号查找题目');
            }
            const initialValue = options.expectedValue !== undefined ? options.expectedValue : dropdown.value;
            const changed = dropdown.value !== String(initialValue || '')
                || (options.selectionRevision !== undefined && options.selectionRevision !== relatedSelectionRevision);
            const selection = changed || selectedId === undefined ? dropdown.value : String(selectedId || '');
            const cachedItems = relatedCandidateSession && EditorState.isCurrent(relatedCandidateSession)
                ? relatedCandidateItems : [];
            const selectedRow = options.items && options.items.find(question => String(question.id) === selection);
            const items = selectedRow ? [selectedRow, ...cachedItems] : cachedItems;
            renderRelatedQuestionOptions(items, selection, {keepNumberInput: changed});
            if (options.commitBaseline) commitEditorRelatedBaseline(session, selectedId);
            if (options.refreshAfterDelete && selection) {
                return loadRelatedQuestionCandidates({session, questionId: selection, clearMissingSelection: true});
            }
            if (!options.items && selection && !items.some(question => String(question.id) === selection)
                    && !Array.from(dropdown.options).some(option => String(option.value) === selection
                        && option.getAttribute('data-seq-num'))) {
                return loadRelatedQuestionCandidates({session, questionId: selection});
            }
            return Promise.resolve(true);
        }

        function activateRelatedQuestionSearch(page = 1) {
            const search = document.getElementById('editRelatedQuestionSearch');
            const query = search ? search.value.trim() : '';
            if (relatedCandidateSession && EditorState.isCurrent(relatedCandidateSession)
                    && relatedCandidateQuery === query && relatedCandidatePage === page) return Promise.resolve(true);
            return loadRelatedQuestionCandidates({query, page});
        }

        function setupRelatedQuestionPicker() {
            const dropdown = document.getElementById('editRelatedQuestion');
            const numberInput = document.getElementById('editRelatedQuestionNum');
            const search = document.getElementById('editRelatedQuestionSearch');
            const panel = document.getElementById('relatedQuestionSearchPanel');
            if (!dropdown || !numberInput) return;
            dropdown.addEventListener('focus', () => {
                if (!relatedCandidateController && !relatedCandidateTimer) activateRelatedQuestionSearch();
            });
            dropdown.addEventListener('change', () => {
                relatedSelectionRevision += 1;
                const option = dropdown.options[dropdown.selectedIndex];
                numberInput.value = option && option.value ? option.getAttribute('data-seq-num') || '' : '';
            });
            numberInput.addEventListener('input', () => {
                relatedSelectionRevision += 1;
                cancelRelatedCandidateLoad();
                dropdown.value = '';
                const value = numberInput.value.trim();
                if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return;
                const session = EditorState.snapshot();
                relatedCandidateTimer = setTimeout(() => {
                    if (EditorState.isCurrent(session)) loadRelatedQuestionCandidates({session, seqNum: value});
                }, 250);
            });
            if (panel) panel.addEventListener('toggle', () => {
                if (panel.open) activateRelatedQuestionSearch();
            });
            if (search) search.addEventListener('input', () => {
                cancelRelatedCandidateLoad();
                const session = EditorState.snapshot();
                relatedCandidateTimer = setTimeout(() => {
                    if (EditorState.isCurrent(session)) activateRelatedQuestionSearch();
                }, 250);
            });
            const previous = document.getElementById('relatedQuestionPrevPage');
            const next = document.getElementById('relatedQuestionNextPage');
            if (previous) previous.addEventListener('click', () => activateRelatedQuestionSearch(Math.max(1, relatedCandidatePage - 1)));
            if (next) next.addEventListener('click', () => activateRelatedQuestionSearch(relatedCandidatePage + 1));
        }

        // Associate selected target question with current loaded question (bidirectional, backend + UI)
        async function associateRelatedQuestion() {
            const targetSelect = document.getElementById('editRelatedQuestion');
            const targetId = targetSelect ? targetSelect.value : '';
            if (!targetId) {
                showToast('请先在编号框或下拉框中选择要关联的目标题目', 'warning');
                return;
            }

            if (!EditorState.questionId) {
                showToast('当前正在录入新题目，请先保存本题后再建立实时关联。', 'info');
                return;
            }

            if (parseInt(targetId, 10) === parseInt(EditorState.questionId, 10)) {
                showToast('题目不能与自身建立关联', 'warning');
                return;
            }

            const session = EditorState.snapshot();
            const sequence = ++relatedListLoadSequence;
            cancelRelatedCandidateLoad();
            if (relatedListController) relatedListController.abort();
            try {
                const formData = new FormData();
                formData.append('target_id', targetId);

                const res = await fetch(`/api/questions/${session.questionId}/associate`, {
                    method: 'POST',
                    headers: {
                        'X-Local-Token': localStorage.getItem('local_token') || ''
                    },
                    body: formData
                });

                const data = await res.json();
                if (!EditorState.isCurrent(session) || sequence !== relatedListLoadSequence) return false;
                if (res.ok && data.status === 'success') {
                    commitEditorRelatedBaseline(session, targetId);
                    const selectedOpt = Array.from(targetSelect.options).find(option => option.value === targetId);
                    const seqNum = selectedOpt ? selectedOpt.getAttribute('data-seq-num') : '';
                    showToast(`成功与题目 #${seqNum || targetId} 建立关联绑定！`, 'success');

                    // 刷新右侧预览区的关联变式题目卡片及下拉框
                    if (typeof loadAssociatedQuestionsInList === 'function') {
                        await loadAssociatedQuestionsInList(session.questionId, targetId);
                    }
                } else {
                    showToast(data.detail || data.message || '关联建立失败', 'error');
                }
            } catch (e) {
                console.error(e);
                showToast('关联请求异常: ' + e.message, 'error');
            }
        }

        // Clear the related question association (bidirectional, backend + UI)
        function clearRelatedQuestion() {
            relatedSelectionRevision += 1;
            cancelRelatedCandidateLoad();
            if (!EditorState.questionId) {
                // No question loaded, just clear the UI
                const dropdown = document.getElementById('editRelatedQuestion');
                const numInput = document.getElementById('editRelatedQuestionNum');
                if (dropdown) dropdown.value = '';
                if (numInput) numInput.value = '';
                showToast('已清除关联选择', 'success');
                return;
            }

            const session = EditorState.snapshot();
            const expectedValue = document.getElementById('editRelatedQuestion').value;
            const sequence = ++relatedListLoadSequence;
            cancelRelatedCandidateLoad();
            if (relatedListController) relatedListController.abort();
            return fetch(`/api/questions/${session.questionId}/associated`, { method: 'DELETE' })
                .then(r => {
                    if (!r.ok) throw new Error('解除关联请求失败');
                    return r.json();
                })
                .then(data => {
                    if (!EditorState.isCurrent(session) || sequence !== relatedListLoadSequence) return false;
                    if (data.status === 'success') {
                        commitEditorRelatedBaseline(session, '');
                        // Clear UI
                        const dropdown = document.getElementById('editRelatedQuestion');
                        const numInput = document.getElementById('editRelatedQuestionNum');
                        if (dropdown && dropdown.value === expectedValue) {
                            dropdown.value = '';
                            if (numInput) numInput.value = '';
                        }

                        // Hide associated list in preview
                        const wrapper = document.getElementById('paperAssociatedWrapper');
                        const container = document.getElementById('paperAssociatedList');
                        if (wrapper) wrapper.classList.add('hidden');
                        if (container) container.innerHTML = '';

                        showToast('已解除所有关联（双向生效）', 'success');
                    } else {
                        showToast(data.detail || '解除关联失败', 'error');
                    }
                })
                .catch(err => {
                    console.error('Failed to remove association:', err);
                    showToast('解除关联失败: ' + err.message, 'error');
                });
        }

        // Fetch associated questions under transitive group and populate live preview
        function loadAssociatedQuestionsInList(questionId, expectedValue) {
            const session = EditorState.snapshot();
            const sequence = ++relatedListLoadSequence;
            if (relatedListController) relatedListController.abort();
            const controller = new AbortController();
            relatedListController = controller;
            const selectionRevision = relatedSelectionRevision;
            const isCurrent = () => EditorState.isCurrent(session)
                && sequence === relatedListLoadSequence;
            const selectionAtRequest = expectedValue !== undefined
                ? expectedValue : document.getElementById('editRelatedQuestion').value;
            const wrapper = document.getElementById('paperAssociatedWrapper');
            const container = document.getElementById('paperAssociatedList');
            if (wrapper) wrapper.classList.add('hidden');
            if (container) container.innerHTML = '';
            
            if (!questionId) {
                return refreshRelatedDropdown('', { session, isCurrent, expectedValue: selectionAtRequest, items: [] });
            }
            
            return fetch(`/api/questions/${questionId}/associated`, {signal: controller.signal})
                .then(r => {
                    if (!r.ok) throw new Error('无法加载已关联题目');
                    return r.json();
                })
                .then(list => {
                    if (!isCurrent()) return false;
                    if (!Array.isArray(list)) throw new Error('已关联题目格式错误');
                    let associatedId = "";
                    if (list.length > 0) {
                        associatedId = list.some(q => String(q.id) === String(selectionAtRequest))
                            ? selectionAtRequest : list[0].id;
                        if (wrapper) wrapper.classList.remove('hidden');
                        
                        list.forEach(q => {
                            let cleanContent = (q.content || '').replace(/[$\#\*\_]/g, '');
                            if (cleanContent.length > 50) cleanContent = cleanContent.substring(0, 50) + '...';

                            const item = document.createElement('div');
                            item.className = "glass-list-item p-2.5 rounded-xl text-xs text-slate-700 flex items-center justify-between";
                            item.onclick = () => selectQuestionById(q.id);
                            item.innerHTML = `
                                <div class="truncate pr-2">
                                    <span class="font-normal text-brand-600 bg-brand-50 px-1.5 py-0.5 rounded text-[10px] mr-1.5 shadow-sm">#${window.MathBankSafe.escapeText(q.seq_num)}</span>
                                    <span class="text-[10px] bg-slate-100 px-1.5 py-0.5 rounded text-slate-500 mr-1.5">${window.MathBankSafe.escapeText(getTypeText(q.question_type))}</span>
                                    <span>${window.MathBankSafe.escapeText(cleanContent)}</span>
                                </div>
                                <i class="fa-solid fa-chevron-right text-[9px] text-slate-400 shrink-0"></i>
                            `;
                            if (container) container.appendChild(item);
                        });
                    }
                    return refreshRelatedDropdown(associatedId, {
                        session, isCurrent, expectedValue: selectionAtRequest, commitBaseline: true,
                        items: list, selectionRevision
                    });
                })
                .catch(err => {
                    if (err.name !== 'AbortError' && isCurrent()) console.error('Failed to load associated questions list:', err);
                    return false;
                });
        }

        // Jump to select another question by ID
        // The normal selector owns the single detail GET and the unsaved-edit guard.
        function selectQuestionById(id) {
            checkAndSwitch(() => selectQuestion({id}));
        }

        let questionDetailController = null;
        let referenceRefreshController = null;
        let questionDetailLoadSequence = 0;
        let questionDetailLoading = false;
        let saveQuestionInFlight = null;
        let referenceRefreshSequence = 0;

        function updateEditorReferencePreviews() {
            ['updateContentPreview', 'updateAnswerPreview', 'updateReviewPreview'].forEach(name => {
                if (typeof window[name] === 'function') window[name]();
            });
        }
        // Refresh the reference baseline alone. Never reload form values while
        // the user is typing or replace an editor that has since switched.
        window.refreshCurrentQuestionReferences = async function() {
            if (!EditorState.questionId || questionDetailLoading || saveQuestionInFlight) return false;
            const session = EditorState.snapshot(), sequence = ++referenceRefreshSequence;
            window.QuestionReferenceState.invalidate();
            if (referenceRefreshController) referenceRefreshController.abort();
            const controller = new AbortController();
            referenceRefreshController = controller;
            try {
                const response = await fetch(`/api/questions/${session.questionId}`, {signal: controller.signal});
                if (!response.ok) return false;
                const question = await response.json();
                if (sequence !== referenceRefreshSequence || !EditorState.isCurrent(session)
                        || Number(question.id) !== Number(session.questionId)) return false;
                window.QuestionReferenceState.hydrate(question);
                updateEditorReferencePreviews();
                return true;
            } catch (_) { return false; }
        };
        window.addEventListener('focus', () => window.refreshCurrentQuestionReferences());
        window.addEventListener('mathbank-question-mutated', () => window.refreshCurrentQuestionReferences());

        function blockEditorSessionChangeWhileSaving() {
            if (!saveQuestionInFlight) return false;
            showToast('题目正在保存，请等待完成后再重置或切换', 'info');
            return true;
        }
        window.blockEditorSessionChangeWhileSaving = blockEditorSessionChangeWhileSaving;

        window.isQuestionSaveInFlight = function() {
            return Boolean(saveQuestionInFlight);
        };

        function updateQuestionSaveButtonState() {
            if (window.KnowledgePointState) window.KnowledgePointState.setBusy(questionDetailLoading);
            const button = document.getElementById('saveQuestionBtn');
            if (!button) return;

            const isSaving = Boolean(saveQuestionInFlight);
            const isBusy = questionDetailLoading || isSaving;
            button.disabled = isBusy;
            button.setAttribute('aria-busy', isBusy ? 'true' : 'false');
            button.classList.toggle('opacity-60', isBusy);
            button.classList.toggle('pointer-events-none', isBusy);

            if (questionDetailLoading) {
                button.innerHTML = '<i class="fa-solid fa-spinner animate-spin"></i><span>加载题目...</span>';
            } else if (isSaving) {
                button.innerHTML = '<i class="fa-solid fa-spinner animate-spin"></i><span>保存中...</span>';
            } else {
                const fromPaper = document.getElementById('editorSection')?.dataset.fromPaper;
                button.innerHTML = '<i class="fa-solid fa-floppy-disk"></i><span>' + (fromPaper ? '保存并返回组卷' : '保存') + '</span>';
            }
            if (typeof refreshEditorFeedback === 'function') refreshEditorFeedback();
        }

        function invalidatePendingQuestionDetailLoad(options = {}) {
            questionDetailLoadSequence += 1;
            referenceRefreshSequence += 1;
            if (questionDetailController) questionDetailController.abort();
            if (referenceRefreshController) referenceRefreshController.abort();
            questionDetailController = null;
            referenceRefreshController = null;
            if (options.preserveRelated) {
                cancelRelatedCandidateLoad();
                ++relatedListLoadSequence;
                if (relatedListController) relatedListController.abort();
            } else resetRelatedQuestionPicker();
            questionDetailLoading = false;
            updateQuestionSaveButtonState();
        }
        window.invalidatePendingQuestionDetailLoad = invalidatePendingQuestionDetailLoad;

        // Select a question to Edit & Preview. The editor identity is committed
        // only after the requested detail payload has arrived successfully.
        function selectQuestion(item, options = {}) {
            const silent = options && options.silent === true;
            if (blockEditorSessionChangeWhileSaving()) {
                return;
            }
            const requestedQuestionId = Number(item && item.id);
            if (!Number.isSafeInteger(requestedQuestionId) || requestedQuestionId <= 0) {
                showToast('无法加载题目：题目 ID 无效', 'error');
                return;
            }
            invalidatePendingQuestionDetailLoad({preserveRelated: true});
            EditorState.beginTransition();
            const controller = new AbortController();
            questionDetailController = controller;
            const loadSequence = ++questionDetailLoadSequence;
            const figureLayoutRevisionAtRequest = typeof window.getFigureLayoutMutationRevision === 'function'
                ? window.getFigureLayoutMutationRevision(requestedQuestionId)
                : 0;
            const figureLayoutPendingAtRequest = typeof window.hasPendingFigureLayoutWrite === 'function'
                && window.hasPendingFigureLayoutWrite(requestedQuestionId);
            questionDetailLoading = true;
            if (typeof window.setQuestionDetailEditAvailability === 'function') {
                window.setQuestionDetailEditAvailability(false);
            }
            updateQuestionSaveButtonState();

            // Lazy-load details asynchronously
            return fetch(`/api/questions/${requestedQuestionId}`, {signal: controller.signal})
                .then(r => {
                    if (!r.ok) throw new Error('无法加载题目详情');
                    return r.json();
                })
                .then(async fullItem => {
                    if (loadSequence !== questionDetailLoadSequence) {
                        return;
                    }
                    if (!fullItem || Number(fullItem.id) !== requestedQuestionId) {
                        throw new Error('题目详情与请求 ID 不匹配');
                    }
                    if (fullItem.active_version_code && window.activeCurriculumVersion
                            && fullItem.active_version_code !== window.activeCurriculumVersion) {
                        throw new Error('教材版本已切换，请重新打开题目');
                    }
                    const currentFigureLayoutRevision = typeof window.getFigureLayoutMutationRevision === 'function'
                        ? window.getFigureLayoutMutationRevision(requestedQuestionId)
                        : figureLayoutRevisionAtRequest;
                    const figureLayoutStillPending = typeof window.hasPendingFigureLayoutWrite === 'function'
                        && window.hasPendingFigureLayoutWrite(requestedQuestionId);
                    if (figureLayoutPendingAtRequest || figureLayoutStillPending
                            || currentFigureLayoutRevision !== figureLayoutRevisionAtRequest) {
                        if (typeof window.waitForFigureLayoutWrite === 'function') {
                            await window.waitForFigureLayoutWrite(requestedQuestionId);
                        }
                        if (loadSequence !== questionDetailLoadSequence) return;
                        const latestLayout = typeof window.getCurrentQuestionFigureLayout === 'function'
                            ? window.getCurrentQuestionFigureLayout(requestedQuestionId)
                            : null;
                        if (latestLayout) {
                            fullItem.figure_align = latestLayout.figure_align;
                            fullItem.figure_size = latestLayout.figure_size;
                            fullItem.figure_align_custom = Boolean(
                                latestLayout.figure_align_custom
                            );
                        }
                    }
                    if (options.filterSequence && (options.filterSequence !== bankQuestionsLoadSequence ||
                        document.body.classList.contains('question-editor-open') || isEditorModified())) {
                        window.setQuestionDetailEditAvailability?.(!!EditorState.questionId &&
                            !document.getElementById('previewSection')?.hasAttribute('data-empty-results'));
                        return;
                    }
                    resetRelatedQuestionPicker();
                    EditorState.useQuestion(fullItem);
                    window.BioBank.hydrateEditor(fullItem);
                    document.getElementById('editorTitle').textContent = '编辑生物试题';


                    // Sync the active card highlight after the matching details load.
                    const questionsList = document.getElementById('questionsList');
                    const listCards = questionsList ? questionsList.children : [];
                    for (let i = 0; i < listCards.length; i++) {
                        const card = listCards[i];
                        if (parseInt(card.dataset.id, 10) === requestedQuestionId) {
                            card.classList.add('active');
                        } else {
                            card.classList.remove('active');
                        }
                    }
                    // Load values to editor
                    document.getElementById('editContent').value = fullItem.content;
                    document.getElementById('editSource').value = fullItem.source || '';
                    document.getElementById('editAnswerMarkdown').value = fullItem.answer_markdown || '';
                    document.getElementById('editReview').value = fullItem.review || '';

                    window.hydrateTikzState(fullItem);
                    FigureLayoutState.hydrate(fullItem);
                    const allStoredImages = Array.isArray(fullItem.image_paths)
                        ? fullItem.image_paths.map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)
                        : [];
                    uploadedAnswerImages = window.collectAnswerImagePaths(fullItem.answer_markdown || '');
                    const hiddenTikzReferencePaths = new Set(TikzState.referencePaths());
                    uploadedImages = window.MathBankImageAssets.withoutReviewOnly(
                        allStoredImages, fullItem.content, fullItem.answer_markdown, fullItem.review
                    ).filter(path => {
                        return !uploadedAnswerImages.includes(path)
                            && !hiddenTikzReferencePaths.has(path);
                    });
                    renderIllustrationBadges();
                    if (typeof window.renderAnswerImageBadges === 'function') {
                        window.renderAnswerImageBadges();
                    }
                    if (typeof window.renderAnswerTikzAssets === 'function') {
                        window.renderAnswerTikzAssets();
                    }
                    if (typeof window.renderContentTikzAssets === 'function') {
                        window.renderContentTikzAssets();
                    }
                    
                    // Cascade bindings
                    setEditorMetadataValue(document.getElementById('editQType'), fullItem.question_type);
                    if (document.getElementById('editTags')) {
                        document.getElementById('editTags').value = fullItem.tags || '';
                    }
                    
                    const compSelect = document.getElementById('editCompulsory');
                    const chapSelect = document.getElementById('editChapter');
                    const knowSelect = document.getElementById('editKnowledge');
                    
                    // In case the categories in item are not in tree yet, add them temporarily
                    // Repopulate with clean categoryTree
                    populateCategoryDropdowns();
                    
                    setEditorMetadataValue(compSelect, fullItem.category_compulsory || '');
                    compSelect.onchange();
                    setEditorMetadataValue(chapSelect, fullItem.category_chapter || '');
                    if (fullItem.category_chapter) chapSelect.disabled = false;
                    chapSelect.onchange();
                    setEditorMetadataValue(knowSelect, fullItem.category_knowledge || '');
                    if (typeof window.hydrateEditorSubKnowledge === 'function') window.hydrateEditorSubKnowledge(fullItem);
                    if (typeof window.hydrateEditorKnowledgePoints === 'function') window.hydrateEditorKnowledgePoints(fullItem);
                    
                    // Dispatch input previews or update synchronously
                    if (typeof window.updateContentPreview === 'function') {
                        window.updateContentPreview();
                    } else {
                        document.getElementById('editContent').dispatchEvent(new Event('input'));
                    }
                    if (typeof window.updateAnswerPreview === 'function') {
                        window.updateAnswerPreview();
                    } else {
                        document.getElementById('editAnswerMarkdown').dispatchEvent(new Event('input'));
                    }
                    if (typeof window.updateReviewPreview === 'function') {
                        window.updateReviewPreview();
                    } else {
                        document.getElementById('editReview').dispatchEvent(new Event('input'));
                    }
                    
                    // Render editor metadata through the single shared preview path.
                    renderEditorPaperMeta();
                    
                    // Load associated questions list and handle group selection
                    document.getElementById('editRelatedQuestion').value = '';
                    document.getElementById('editRelatedQuestionNum').value = '';
                    loadAssociatedQuestionsInList(fullItem.id);
                    
                    // Scroll editor
                    document.getElementById('editorSection').scrollTop = 0;
                    
                    // Scroll to card active or highlight in current view
                    if (!silent) {
                        if (typeof window.showBankDetail === 'function') window.showBankDetail();
                        showToast(`题目 #${fullItem.seq_num} 载入成功`);
                    }
         
                    // Backup the original loaded question state directly from the DOM!
                    backupEditorState(fullItem.id, null);
                    if (typeof window.setQuestionDetailEditAvailability === 'function') {
                        window.setQuestionDetailEditAvailability(true);
                    }
                    return fullItem;
                })
                .catch(err => {
                    if (loadSequence !== questionDetailLoadSequence || err.name === 'AbortError') return;
                    console.error('Failed to load full question details:', err);
                    showToast('获取题目详情失败: ' + err.message, 'error');
                    if (typeof window.setQuestionDetailEditAvailability === 'function') {
                        window.setQuestionDetailEditAvailability(false);
                    }
                })
                .finally(() => {
                    if (loadSequence !== questionDetailLoadSequence) return;
                    questionDetailLoading = false;
                    updateQuestionSaveButtonState();
                });
        }

        window.reloadCurrentQuestionSilently = function() {
            if (!EditorState.questionId) return false;
            if (typeof window.isEditorModified === 'function' && window.isEditorModified()) {
                showToast('配置已更新；当前未保存的编辑内容已保留，保存或重新打开题目后即可同步', 'info');
                return false;
            }
            selectQuestion({
                id: EditorState.questionId,
                seq_num: EditorState.seqNum,
                created_at: EditorState.createdAt
            });
            return true;
        };

        // Save/Update Question in SQLite (returns Promise)
        function saveQuestion() {
            if (window.editorCurriculumVersion && window.activeCurriculumVersion
                    && window.editorCurriculumVersion !== window.activeCurriculumVersion) {
                showToast('教材版本已切换，请切回原版本保存，或暂存草稿后重新打开题目。', 'info');
                return Promise.resolve(false);
            }
            if (questionDetailLoading) {
                showToast('题目详情仍在加载，请稍候再保存', 'info');
                return Promise.resolve(false);
            }
            if (saveQuestionInFlight) {
                return saveQuestionInFlight;
            }
            referenceRefreshSequence += 1;
            window.QuestionReferenceState.invalidate();

            const saveOperation = (async () => {
                const pendingLayoutQuestionId = EditorState.questionId;
                if (pendingLayoutQuestionId && typeof window.waitForFigureLayoutWrite === 'function') {
                    await window.waitForFigureLayoutWrite(pendingLayoutQuestionId);
                    if (EditorState.questionId !== pendingLayoutQuestionId) {
                        showToast('题目编辑会话已变化，本次保存已取消。', 'info');
                        return false;
                    }
                }
                if (typeof window.syncEditorImageReferences === 'function') window.syncEditorImageReferences();
                const editorSession = EditorState.snapshot();
                const knowledgePointCapture = KnowledgePointState.capture();
                const knowledgePoints = knowledgePointCapture.labels;
                const bioTopics = window.BioBank.editorValue();
                const rating = window.BioBank.editorAssessment();
                const curriculumVersion = window.activeCurriculumVersion || '';
                const content = document.getElementById('editContent').value;
                const qtype = document.getElementById('editQType').value;
                const compulsory = document.getElementById('editCompulsory').value;
                const chapter = document.getElementById('editChapter').value;
                const knowledge = document.getElementById('editKnowledge').value;
                const subKnowledge = typeof window.getEditorSubKnowledge === 'function' ? window.getEditorSubKnowledge() : [];
                const difficulty = document.getElementById('editDifficulty').value;
                const source = document.getElementById('editSource').value;
                const citation = window.BioBank.editorCitation();
                const answerMarkdown = document.getElementById('editAnswerMarkdown').value;
                const review = document.getElementById('editReview').value;
                let relatedQuestionId = document.getElementById('editRelatedQuestion').value;
                const contentTikzAssets = Array.isArray(TikzState.contentAssets)
                    ? TikzState.contentAssets
                    : [];
                const firstContentTikzAsset = contentTikzAssets[0] || null;
                const tikzCode = firstContentTikzAsset ? firstContentTikzAsset.tikz_code : '';
                const tikzReferencePath = firstContentTikzAsset
                    ? (window.MathBankSafe.safeImageUrl(firstContentTikzAsset.reference_image_path) || '')
                    : '';
                const rawTags = document.getElementById('editTags') ? document.getElementById('editTags').value : '';
                const tags = rawTags.trim();
                const figureLayout = FigureLayoutState.snapshot();
                
                const editorModal = document.getElementById('editorSection');
                if (editorModal) editorModal.dataset.validationAttempted = 'true';
                if (typeof refreshEditorFeedback === 'function') refreshEditorFeedback();
                if (!content.trim()) {
                    if (typeof switchQuestionEditorPanel === 'function') switchQuestionEditorPanel('content');
                    document.getElementById('editContent').focus();
                    showToast('保存失败：题干内容不能为空！', 'error');
                    return false;
                }
                if (!window.BioBank.validateEditorCitation(editorSession.questionId)) return false;
                if (qtype === 'experimental' && window.BioBank.currentEditorOrigin()?.bio_group) {
                    window.switchQuestionEditorPanel('classification');
                    showToast('当前记录是组题的小题。请将整项实验的材料、图表与各小问作为一道独立实验题录入。','error');
                    return false;
                }
                if (!window.BioBank.validateAssessment(rating)) return false;
                const topicError = window.BioBank.validateEditorTopics(bioTopics);
                if (topicError) {
                    window.switchQuestionEditorPanel('classification');
                    window.BioBank.focusEditorTopicPicker();
                    showToast(topicError, 'error');
                    return false;
                }
                
                let duplicateDecision = {
                    allowed: true,
                    duplicateOverride: '',
                    duplicateSnapshotHash: ''
                };
                if (typeof checkEditorDuplicateBeforeSave === 'function') {
                    duplicateDecision = await checkEditorDuplicateBeforeSave(editorSession);
                    if (!duplicateDecision.allowed) return false;
                    if (!EditorState.isCurrent(editorSession)) {
                        showToast('题目编辑会话已变化，本次保存已取消。', 'info');
                        return false;
                    }
                }
                relatedQuestionId = document.getElementById('editRelatedQuestion').value;
                if (curriculumVersion && window.activeCurriculumVersion !== curriculumVersion) {
                    showToast('教材版本在保存检查期间已变化，请重新打开题目后保存。', 'info');
                    return false;
                }

                const requestBackupSnapshot = Object.freeze({
                    content: content,
                    answer_markdown: answerMarkdown,
                    review: review,
                    question_type: qtype,
                    difficulty: difficulty,
                    source: source,
                    ...citation,
                    category_compulsory: compulsory,
                    category_chapter: chapter,
                    category_knowledge: knowledge,
                    knowledge_points: knowledgePoints,
                    bio_topics: bioTopics,
                    difficulty_estimate: rating,
                    sub_knowledge: subKnowledge,
                    version_code: curriculumVersion,
                    sub_knowledge_by_version: typeof window.editorSubKnowledgeVersionSnapshot === 'function' ? window.editorSubKnowledgeVersionSnapshot() : {},
                    classification_by_version: typeof window.editorClassificationVersionSnapshot === 'function' ? window.editorClassificationVersionSnapshot() : {},
                    related_question_id: relatedQuestionId,
                    image_paths: JSON.stringify(Array.from(uploadedImages)),
                    tikz_code: tikzCode,
                    tikz_reference_image_path: tikzReferencePath,
                    content_tikz_assets: JSON.stringify(contentTikzAssets),
                    answer_tikz_assets: JSON.stringify(TikzState.answerAssets),
                    figure_align: figureLayout.figure_align,
                    figure_size: figureLayout.figure_size,
                    image_layouts: figureLayout.image_layouts || {},
                    figure_align_custom: figureLayout.figure_align_custom,
                    tags: rawTags
                });
                if (typeof window.editorMatchesBackupSnapshot === 'function' &&
                    !window.editorMatchesBackupSnapshot(requestBackupSnapshot)) {
                    showToast('题目在查重期间已发生变化，请重新保存。', 'info');
                    return false;
                }
                
                const formData = new FormData();
                formData.append('content', content);
                formData.append('question_type', qtype);
                formData.append('category_compulsory', compulsory);
                formData.append('category_chapter', chapter);
                formData.append('category_knowledge', knowledge);
                formData.append('knowledge_points', JSON.stringify(knowledgePoints));
                formData.append('bio_topics', JSON.stringify(bioTopics));
                if (rating) formData.append('difficulty_assessment', JSON.stringify(rating));
                if (curriculumVersion) formData.append('expected_version_code', curriculumVersion);
                formData.append('difficulty', difficulty);
                formData.append('source', source);
                formData.append('source_year', citation.source_year);
                formData.append('original_number', citation.original_number);
                if (editorSession.questionId) formData.append('replace_source_tags', 'true');
                formData.append('answer_markdown', answerMarkdown);
                formData.append('review', review);
                formData.append('related_question_id', relatedQuestionId);
                formData.append('tikz_code', tikzCode);
                formData.append('tikz_reference_image_path', tikzReferencePath);
                formData.append('content_tikz_assets', JSON.stringify(contentTikzAssets));
                formData.append('answer_tikz_assets', JSON.stringify(TikzState.answerAssets));
                formData.append('figure_align', figureLayout.figure_align);
                formData.append('figure_size', figureLayout.figure_size);
                formData.append('image_layouts', JSON.stringify(figureLayout.image_layouts || {}));
                formData.append(
                    'figure_align_custom',
                    figureLayout.figure_align_custom ? 'true' : 'false'
                );
                formData.append('tags', tags);
                const combinedImages = typeof window.editorAssetReferences === 'function'
                    ? window.editorAssetReferences() : Array.from(new Set([
                    ...uploadedImages,
                    ...(typeof uploadedAnswerImages !== 'undefined' ? uploadedAnswerImages : []),
                    ...TikzState.referencePaths()
                ].map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)));
                formData.append('image_paths', JSON.stringify(combinedImages));
                if (duplicateDecision.duplicateSnapshotHash) {
                    formData.append('duplicate_snapshot_hash', duplicateDecision.duplicateSnapshotHash);
                }
                if (duplicateDecision.duplicateOverride === 'independent') {
                    formData.append('duplicate_override', 'independent');
                }
                
                let url = '/api/questions';
                let method = 'POST';
                
                if (editorSession.questionId) {
                    url = `/api/questions/${editorSession.questionId}`;
                    method = 'PUT';
                }

                try {
                    let response = await fetch(url, {
                        method: method,
                        body: formData
                    });
                    let responseData = null;
                    try {
                        responseData = await response.json();
                    } catch (parseError) {
                        responseData = null;
                    }
                    if (response.status === 409 && responseData &&
                        responseData.code === 'duplicate_review_required' &&
                        Array.isArray(responseData.candidates) && responseData.candidates.length > 0) {
                        const conflictResult = {
                            level: 'exact',
                            snapshot_hash: String(responseData.snapshot_hash || ''),
                            candidates: Array.isArray(responseData.candidates)
                                ? responseData.candidates.map(candidate => ({
                                    ...candidate,
                                    level: 'exact',
                                    score: 1,
                                    reasons: ['EXACT_TEXT'],
                                    needs_visual_review: true
                                }))
                                : [],
                            batch_matches: [],
                            needs_visual_review: true
                        };
                        const action = await openParsedDuplicateReviewModal([{
                            label: editorSession.questionId ? '当前编辑题目' : '当前待录入题目',
                            result: conflictResult
                        }], 'single');
                        if (action !== 'independent') return false;
                        if (!window.editorMatchesBackupSnapshot(requestBackupSnapshot)) {
                            showToast('题目在复核期间已发生变化，请重新保存。', 'info');
                            return false;
                        }
                        formData.set('duplicate_snapshot_hash', String(responseData.snapshot_hash || ''));
                        formData.set('duplicate_override', 'independent');
                        response = await fetch(url, { method: method, body: formData });
                        try {
                            responseData = await response.json();
                        } catch (parseError) {
                            responseData = null;
                        }
                    }
                    if (!response.ok) {
                        let message = `服务器返回错误 HTTP ${response.status}`;
                        message = responseData && (responseData.detail || responseData.message) || message;
                        throw new Error(message);
                    }

                    const data = responseData;
                    if (data.status === 'success') {
                        referenceRefreshSequence += 1;
                        if (data.warning) {
                            showToast(String(data.warning), 'warning');
                        } else {
                            showToast(editorSession.questionId ? '题目已成功更新！' : '题目已成功保存！');
                        }
                        const editorSessionStillCurrent = EditorState.isCurrent(editorSession);
                        if (editorSession.questionId) window.syncEditedPaperQuestion?.(data.question);
                        const requestStillVisible = editorSessionStillCurrent &&
                            window.editorMatchesBackupSnapshot(requestBackupSnapshot);
                        const mappedBackupSnapshot = window.MathBankImageAssets
                            ? window.MathBankImageAssets.mapRecord(requestBackupSnapshot,
                                window.MathBankImageAssets.normalizeMap(data.asset_path_map))
                            : requestBackupSnapshot;
                        const savedKnowledgePoints = Array.isArray(data.question.knowledge_points)
                            ? data.question.knowledge_points : knowledgePoints;
                        const savedBackupSnapshot = {...mappedBackupSnapshot, knowledge_points: savedKnowledgePoints};
                        if (requestStillVisible && data.question.source != null) {
                            document.getElementById('editSource').value = data.question.source;
                            window.BioBank.hydrateEditor(data.question);
                            Object.assign(savedBackupSnapshot, window.BioBank.editorCitation(), {
                                source: data.question.source,
                                bio_topics: window.BioBank.editorValue(),
                            });
                        }
                        if (editorSessionStillCurrent) KnowledgePointState.acknowledge(knowledgePointCapture, savedKnowledgePoints);
                        if (editorSessionStillCurrent && typeof applyEditorAssetPathMap === 'function') {
                            applyEditorAssetPathMap(data.asset_path_map, editorSession);
                        }

                        // A save confirms only this curriculum's mirror. Keep a
                        // linked draft while another version still has changes.
                        {
                            let drafts = getLocalStorageDrafts();
                            const draft = drafts.find(d => d.id === editorSession.draftId);
                            const version = requestBackupSnapshot.version_code;
                            const versionPaths = {...(draft?.sub_knowledge_by_version || {}), ...(requestBackupSnapshot.sub_knowledge_by_version || {})};
                            const savedPaths = {...(draft?.saved_sub_knowledge_by_version || originalQuestionState?.sub_knowledge_by_version || {}),
                                ...(version ? {[version]: subKnowledge} : {})};
                            const remaining = typeof window.subKnowledgeSignature === 'function'
                                ? Object.keys(versionPaths).filter(code => window.subKnowledgeSignature(versionPaths[code]) !== window.subKnowledgeSignature(savedPaths[code])) : [];
                            if (remaining.length) {
                                const retainedId = draft?.id || ('draft-' + Date.now());
                                const retained = {...(draft || {}), ...data.question, id: retainedId, isDraft: true,
                                    saved_question_id: data.question.id, version_code: version,
                                    sub_knowledge_by_version: versionPaths, saved_sub_knowledge_by_version: savedPaths,
                                    classification_by_version: {...(draft?.classification_by_version || {}), ...(requestBackupSnapshot.classification_by_version || {})},
                                    pending_sub_knowledge_versions: remaining, updated_at: new Date().toISOString()};
                                if (draft) drafts = drafts.map(item => item.id === draft.id ? retained : item);
                                else drafts.unshift(retained);
                                showToast(`当前版本已入库；草稿保留了 ${remaining.join('、')} 版本的未入库细分，请切换对应教材版本后继续保存。`, 'info');
                            } else drafts = drafts.filter(d => d.id !== editorSession.draftId);
                            setLocalStorageDrafts(drafts);
                            updateDraftCountBadge();
                            if (EditorState.draftId === editorSession.draftId) {
                                EditorState.clearDraft();
                            }
                        }

                        // Reload list, dropdown, and autocomplete selectors
                        loadQuestions();
                        loadCategories();

                        if (!editorSession.questionId && editorSessionStillCurrent) {
                            // The POST response already contains the complete saved
                            // question. Commit only its identity and saved baseline;
                            // never start a second detail request that could overwrite
                            // input typed after the POST response arrived.
                            EditorState.useQuestion(data.question);
                            backupEditorState(data.question.id, null, savedBackupSnapshot);
                            document.getElementById('editorTitle').textContent = '编辑生物试题';
                            if (!requestStillVisible) {
                                showToast('题目已保存；保存后继续输入的内容仍待再次保存', 'info');
                            }
                        } else if (editorSessionStillCurrent) {
                            backupEditorState(data.question.id, null, savedBackupSnapshot);
                            window.QuestionReferenceState.hydrate(data.question);
                        }
                        if (editorSessionStillCurrent) {
                            updateEditorReferencePreviews();
                            refreshRelatedDropdown(relatedQuestionId, { expectedValue: relatedQuestionId });
                            if (typeof window.setQuestionDetailEditAvailability === 'function') {
                                window.setQuestionDetailEditAvailability(true);
                            }
                            const editorDialog = document.getElementById('editorSection');
                            if (editorDialog) {
                                delete editorDialog.dataset.newQuestionMode;
                                delete editorDialog.dataset.returnQuestionId;
                            }
                        }
                        return true;
                    } else {
                        showToast('保存题目失败: ' + (data.detail || data.message || '未知错误'), 'error');
                        return false;
                    }
                } catch (err) {
                    showToast('保存数据出错: ' + err.message, 'error');
                    return false;
                }
            })();

            saveQuestionInFlight = saveOperation.finally(() => {
                saveQuestionInFlight = null;
                updateQuestionSaveButtonState();
                window.refreshCurrentQuestionReferences();
            });
            updateQuestionSaveButtonState();
            return saveQuestionInFlight;
        }

        function deleteQuestion(id) {
            return window.BankDelete.single(id);
        }

        // Toggle Paper Analysis reveal
        function togglePaperAnalysis() {
            const content = document.getElementById('paperAnalysisContent');
            const icon = document.getElementById('analysisIcon');
            const text = document.getElementById('analysisText');
            const copyBtn = document.getElementById('copyAnalysisBtn');
            
            if (content.classList.contains('hidden')) {
                content.classList.remove('hidden');
                icon.className = 'fa-solid fa-eye-slash';
                text.textContent = '隐藏解析';
                if (copyBtn) copyBtn.classList.remove('hidden');
            } else {
                content.classList.add('hidden');
                icon.className = 'fa-solid fa-eye';
                text.textContent = '查看解析';
                if (copyBtn) copyBtn.classList.add('hidden');
            }
        }

        // ==========================================
        // ==========================================

        let parsedDuplicateReviewResolver = null;
        let parsedDuplicateCandidateObserver = null;
        let parsedDuplicateCandidateRenderJobs = new WeakMap();
        let parsedDuplicateCandidateFallbackQueue = [];
        let parsedDuplicateCandidateFallbackFrame = null;
        let parsedDuplicateCandidateRenderGeneration = 0;
        function appendSafeImageBadge(container, imagePath) {
            if (!container) return;
            const safePath = window.MathBankSafe.safeImageUrl(imagePath);
            if (!safePath) return;

            let filename = safePath.split('/').pop() || '题目配图';
            try {
                filename = decodeURIComponent(filename.split('?')[0]);
            } catch (error) { }
            filename = window.MathBankSafe.sanitizePlainText(filename);

            const badge = document.createElement('div');
            badge.className = 'parsed-card-image-badge flex items-center space-x-1 px-2 py-0.5 bg-slate-100 border rounded-full text-[9px] font-semibold text-slate-500 hover:bg-white transition-colors cursor-pointer select-none';
            const icon = document.createElement('i');
            icon.className = 'fa-solid fa-image text-slate-400';
            const label = document.createElement('span');
            label.className = 'parsed-card-image-name';
            label.title = filename;
            label.textContent = filename;
            badge.append(icon, label);
            container.appendChild(badge);
        }

        function safeDuplicateImagePaths(paths) {
            if (!Array.isArray(paths)) return [];
            return Array.from(new Set(
                paths.map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)
            ));
        }

        function safeDuplicateTikzAssets(assets) {
            if (!Array.isArray(assets)) return [];
            return assets.map(asset => {
                if (!asset || typeof asset !== 'object') return null;
                return {
                    id: String(asset.id || ''),
                    tikz_code: String(asset.tikz_code || ''),
                    image_path: window.MathBankSafe.safeImageUrl(asset.image_path) || '',
                    reference_image_path: window.MathBankSafe.safeImageUrl(asset.reference_image_path) || ''
                };
            }).filter(Boolean);
        }

        function safePersistedTikzAssets(assets) {
            if (!Array.isArray(assets)) return [];
            return assets.map(asset => {
                if (!asset || typeof asset !== 'object') return null;
                return {
                    id: String(asset.id || ''),
                    tikz_code: String(asset.tikz_code || ''),
                    instruction: String(asset.instruction || ''),
                    image_path: window.MathBankSafe.safeImageUrl(asset.image_path) || '',
                    reference_image_path: window.MathBankSafe.safeImageUrl(asset.reference_image_path) || ''
                };
            }).filter(Boolean);
        }

        function collectTikzAssetImagePaths(...assetGroups) {
            const paths = [];
            assetGroups.forEach(assets => {
                if (!Array.isArray(assets)) return;
                assets.forEach(asset => {
                    if (!asset || typeof asset !== 'object') return;
                    paths.push(asset.image_path, asset.reference_image_path);
                });
            });
            return safeDuplicateImagePaths(paths);
        }

        function serializeQuestionDuplicateItem(item) {
            return JSON.stringify({
                content: String(item && item.content || ''),
                answer_markdown: String(item && item.answer_markdown || ''),
                review: String(item && item.review || ''),
                question_type: String(item && item.question_type || ''),
                image_paths: Array.isArray(item && item.image_paths) ? item.image_paths : [],
                content_tikz_assets: Array.isArray(item && item.content_tikz_assets)
                    ? item.content_tikz_assets
                    : [],
                answer_tikz_assets: Array.isArray(item && item.answer_tikz_assets)
                    ? item.answer_tikz_assets
                    : [],
                tikz_code: String(item && item.tikz_code || ''),
                tikz_reference_image_path: String(item && item.tikz_reference_image_path || ''),
                exclude_id: item && item.exclude_id ? Number(item.exclude_id) : null
            });
        }

        function buildEditorQuestionDuplicateItem(editorSession) {
            const contentInput = document.getElementById('editContent');
            const answerInput = document.getElementById('editAnswerMarkdown');
            const reviewInput = document.getElementById('editReview');
            const typeInput = document.getElementById('editQType');
            const contentAssets = typeof TikzState !== 'undefined' && Array.isArray(TikzState.contentAssets)
                ? TikzState.contentAssets
                : [];
            const answerAssets = typeof TikzState !== 'undefined' && Array.isArray(TikzState.answerAssets)
                ? TikzState.answerAssets
                : [];
            return {
                client_key: 'editor-question',
                content: contentInput ? contentInput.value : '',
                answer_markdown: answerInput ? answerInput.value : '',
                review: reviewInput ? reviewInput.value : '',
                question_type: typeInput ? typeInput.value : '',
                image_paths: safeDuplicateImagePaths([
                    ...(window.MathBankImageAssets ? window.MathBankImageAssets.collect(contentInput ? contentInput.value : '') : []),
                    ...(window.MathBankImageAssets ? window.MathBankImageAssets.collect(answerInput ? answerInput.value : '') : []),
                    ...(window.MathBankImageAssets ? window.MathBankImageAssets.collect(reviewInput ? reviewInput.value : '') : []),
                    ...(typeof uploadedImages !== 'undefined' ? uploadedImages : []),
                    ...(typeof uploadedAnswerImages !== 'undefined' ? uploadedAnswerImages : []),
                    ...(typeof TikzState !== 'undefined' ? TikzState.referencePaths() : []),
                    ...collectTikzAssetImagePaths(contentAssets, answerAssets)
                ]),
                content_tikz_assets: safeDuplicateTikzAssets(contentAssets),
                answer_tikz_assets: safeDuplicateTikzAssets(
                    answerAssets
                ),
                tikz_code: contentAssets[0] ? String(contentAssets[0].tikz_code || '') : '',
                tikz_reference_image_path: contentAssets[0]
                    ? (window.MathBankSafe.safeImageUrl(contentAssets[0].reference_image_path) || '')
                    : '',
                exclude_id: editorSession && editorSession.questionId ? editorSession.questionId : null
            };
        }

        async function requestQuestionDuplicateCheck(items) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), MathBankTimeouts.QUERY_MS);
            let response;
            try {
                response = await fetch('/api/questions/check-duplicates', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Local-Token': localStorage.getItem('local_token') || ''
                    },
                    body: JSON.stringify({ items: items, max_candidates: 5 }),
                    signal: controller.signal
                });
            } catch (error) {
                if (error && error.name === 'AbortError') {
                    throw new Error(`查重超时（${MathBankTimeouts.QUERY_MS / 1000} 秒）`);
                }
                throw error;
            } finally {
                clearTimeout(timeoutId);
            }
            if (response.ok === false) {
                let message = `HTTP ${response.status}`;
                try {
                    const errorData = await response.json();
                    message = errorData.detail || errorData.message || message;
                } catch (error) { }
                const requestError = new Error(message);
                requestError.httpStatus = response.status;
                requestError.isValidationError = response.status >= 400 && response.status < 500;
                throw requestError;
            }
            const data = await response.json();
            if (!data || (data.status && data.status !== 'success')) {
                throw new Error((data && (data.detail || data.message)) || '查重服务返回了无效结果');
            }
            if (!Array.isArray(data.items)) {
                throw new Error('查重服务未返回题目结果');
            }
            return data;
        }

        function duplicateBatchMatchCount(result) {
            if (!result) return 0;
            if (Array.isArray(result.batch_matches)) return result.batch_matches.length;
            const count = Number(result.batch_matches || 0);
            return Number.isFinite(count) ? Math.max(0, count) : 0;
        }

        function duplicateResultHasSignal(result) {
            if (!result) return false;
            const level = String(result.level || '').toLowerCase();
            const clearLevels = new Set(['', 'none', 'clear', 'unique', 'no_match']);
            return !clearLevels.has(level) ||
                (Array.isArray(result.candidates) && result.candidates.length > 0) ||
                duplicateBatchMatchCount(result) > 0 ||
                result.needs_visual_review === true;
        }

        function duplicateReasonLabel(reason) {
            const labels = {
                EXACT_CONTENT: '题干规范化后完全一致',
                EXACT_TEXT: '题干规范化后完全一致',
                STEM_MATCH: '题干一致',
                STEM_NEAR: '设问文字相近',
                OPTIONS_MATCH: '选项内容一致',
                OPTIONS_CHANGED: '部分选项改变',
                POLARITY_CHANGED: '题干否定词有变化',
                SAFE_NORMALIZATION_ONLY: '差异仅来自空格或排版写法',
                HIGH_TEXT_SIMILARITY: '题干文本高度相似',
                SAME_MATH_STRUCTURE: '公式结构高度相似',
                SAME_IMAGES: '可见配图一致',
                IMAGE_REVIEW_REQUIRED: '配图仍需人工核对',
                VISUAL_SIGNATURE_PENDING: '配图指纹尚未完整，需人工核对',
                FIGURE_EXACT: '可见配图一致',
                FIGURE_DIFF: '题干相似，但可见配图不同',
                TIKZ_DIFF: '题干相似，但 TikZ 图形不同',
                TYPE_DIFF: '题型不同',
                OPTION_ORDER_CHANGED: '选项顺序已变化',
                CRITICAL_MATH_DIFF: '数字、符号或公式条件有差异',
                CRITICAL_MATH_MATCH: '关键公式条件一致',
                NUMBER_CHANGED: '数字或区间端点不同，可能是变式题',
                RELATION_CHANGED: '等号或不等号等关系符不同',
                QUANTIFIER_CHANGED: '任意、存在等量词条件不同',
                VARIABLE_CHANGED: '变量或对象名称有差异',
                OPERATOR_CHANGED: '运算符或幂、下标结构不同',
                MATH_STRUCTURE_CHANGED: '关键公式结构有差异',
                OPTION_COUNT_DIFF: '选项数量不同',
                FIGURE_MISSING: '其中一题缺少可见配图',
                FIGURE_COUNT_DIFF: '可见配图数量不同',
                ANSWER_DIFF: '题干疑似相同，但答案或解析不同',
                BATCH_EXACT: '与本批其他题目完全一致',
                BATCH_SIMILAR: '与本批其他题目高度相似'
            };
            return labels[String(reason || '')] || window.MathBankSafe.sanitizePlainText(String(reason || ''));
        }

        function resetParsedDuplicateCandidateRendering() {
            parsedDuplicateCandidateRenderGeneration += 1;
            if (parsedDuplicateCandidateObserver) {
                parsedDuplicateCandidateObserver.disconnect();
                parsedDuplicateCandidateObserver = null;
            }
            parsedDuplicateCandidateRenderJobs = new WeakMap();
            parsedDuplicateCandidateFallbackQueue = [];
            parsedDuplicateCandidateFallbackFrame = null;
        }

        function drainParsedDuplicateCandidateFallbackQueue(generation) {
            if (generation !== parsedDuplicateCandidateRenderGeneration) return;
            parsedDuplicateCandidateFallbackFrame = null;
            const job = parsedDuplicateCandidateFallbackQueue.shift();
            if (job) job();
            if (parsedDuplicateCandidateFallbackQueue.length > 0) {
                parsedDuplicateCandidateFallbackFrame = window.requestAnimationFrame(() => {
                    drainParsedDuplicateCandidateFallbackQueue(generation);
                });
            }
        }

        function prepareParsedDuplicateCandidateRendering(root) {
            resetParsedDuplicateCandidateRendering();
            if (typeof window.IntersectionObserver !== 'function') return;
            const observer = new window.IntersectionObserver(entries => {
                entries.forEach(entry => {
                    if (!entry.isIntersecting && entry.intersectionRatio <= 0) return;
                    observer.unobserve(entry.target);
                    const job = parsedDuplicateCandidateRenderJobs.get(entry.target);
                    parsedDuplicateCandidateRenderJobs.delete(entry.target);
                    if (job) job();
                });
            }, {
                root: root,
                rootMargin: '120px 0px'
            });
            parsedDuplicateCandidateObserver = observer;
        }

        function scheduleParsedDuplicateCandidateRender(container, text) {
            if (!container) return;
            const generation = parsedDuplicateCandidateRenderGeneration;
            const render = () => {
                if (generation !== parsedDuplicateCandidateRenderGeneration) return;
                try {
                    window.renderQuestionPreviewContent(container, text, { includeImages: false });
                } catch (error) {
                    container.textContent = '题干渲染失败，请稍后重试。';
                } finally {
                    container.setAttribute('aria-busy', 'false');
                }
            };
            if (parsedDuplicateCandidateObserver) {
                parsedDuplicateCandidateRenderJobs.set(container, render);
                parsedDuplicateCandidateObserver.observe(container);
                return;
            }
            parsedDuplicateCandidateFallbackQueue.push(render);
            if (parsedDuplicateCandidateFallbackFrame === null) {
                parsedDuplicateCandidateFallbackFrame = window.requestAnimationFrame(() => {
                    drainParsedDuplicateCandidateFallbackQueue(generation);
                });
            }
        }

        function appendDuplicateCandidate(container, candidate) {
            if (!candidate || typeof candidate !== 'object') return;
            const row = document.createElement('div');
            row.className = 'rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900/80';
            const title = document.createElement('div');
            title.className = 'flex flex-wrap items-center gap-2 text-[10px] font-bold text-slate-600 dark:text-slate-200';
            const seq = candidate.seq_num || candidate.id || '?';
            const source = window.MathBankSafe.sanitizePlainText(String(candidate.source || '来源未标注'));
            title.textContent = `已收录 #${seq} · ${source} · 相似度 ${Math.round(Number(candidate.score || 0) * 100)}%`;
            row.appendChild(title);
            if (candidate.content_truncated) {
                const details = document.createElement('details');
                details.className = 'mt-2 rounded-lg border border-slate-200 p-2 dark:border-slate-700';
                const summary = document.createElement('summary');
                summary.className = 'min-h-11 cursor-pointer py-3 text-[10px] font-bold text-brand-600 dark:text-brand-200';
                summary.textContent = '点击加载并渲染完整题干';
                const fullContent = document.createElement('div');
                fullContent.className = 'mt-2 break-words text-[11px] leading-5 text-slate-700 dark:text-slate-200';
                fullContent.textContent = '展开后加载完整题干…';
                let mathRendered = false;
                details.addEventListener('toggle', async () => {
                    if (!details.open || mathRendered) return;
                    mathRendered = true;
                    try {
                        if (!candidate.id) throw new Error('候选题标识缺失');
                        const response = await fetch(`/api/questions/${Number(candidate.id)}`);
                        if (!response.ok) throw new Error(`HTTP ${response.status}`);
                        const fullQuestion = await response.json();
                        window.renderQuestionPreviewContent(
                            fullContent,
                            String(fullQuestion.content || ''),
                            { includeImages: false }
                        );
                    } catch (error) {
                        mathRendered = false;
                        fullContent.textContent = '完整题干加载失败，请稍后重试。';
                    }
                });
                details.append(summary, fullContent);
                row.appendChild(details);
            } else {
                const renderedContent = document.createElement('div');
                renderedContent.className = 'mt-2 break-words text-[11px] leading-5 text-slate-700 dark:text-slate-200';
                renderedContent.setAttribute('aria-busy', 'true');
                renderedContent.textContent = '进入可见区域后自动渲染题干…';
                scheduleParsedDuplicateCandidateRender(
                    renderedContent,
                    String(candidate.content || '')
                );
                row.appendChild(renderedContent);
            }
            const imagePaths = Array.isArray(candidate.image_paths)
                ? candidate.image_paths.map(path => window.MathBankSafe.safeImageUrl(path)).filter(Boolean)
                : [];
            if (imagePaths.length) {
                const imageStrip = document.createElement('div');
                imageStrip.className = 'mt-3 flex flex-wrap gap-2';
                imagePaths.slice(0, 4).forEach((path, imageIndex) => {
                    const imageButton = document.createElement('button');
                    imageButton.type = 'button';
                    imageButton.className = 'flex min-h-11 min-w-11 items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500';
                    imageButton.setAttribute('aria-label', `放大查看已收录候选题配图 ${imageIndex + 1}`);
                    imageButton.setAttribute('aria-haspopup', 'dialog');
                    imageButton.title = '点击放大查看';
                    const image = document.createElement('img');
                    image.src = path;
                    image.alt = '已收录候选题配图';
                    image.loading = 'lazy';
                    image.decoding = 'async';
                    image.setAttribute('data-safe-image-open', 'true');
                    image.className = 'h-20 w-24 rounded-lg border border-slate-200 bg-white object-contain dark:border-slate-700 dark:bg-slate-950';
                    imageButton.appendChild(image);
                    imageButton.addEventListener('click', event => {
                        if (event.target === imageButton) image.click();
                    });
                    imageStrip.appendChild(imageButton);
                });
                row.appendChild(imageStrip);
            }
            const reasons = Array.isArray(candidate.reasons) ? candidate.reasons.filter(Boolean) : [];
            if (reasons.length) {
                const reasonText = document.createElement('p');
                reasonText.className = 'mt-2 text-[9px] font-semibold text-amber-700 dark:text-amber-200';
                reasonText.textContent = reasons.map(duplicateReasonLabel).join(' · ');
                row.appendChild(reasonText);
            }
            container.appendChild(row);
        }

        function renderParsedDuplicateReview(entries, mode = 'single') {
            const list = document.getElementById('parsedDuplicateReviewList');
            if (!list) return;
            prepareParsedDuplicateCandidateRendering(list);
            list.textContent = '';
            entries.forEach(entry => {
                const section = document.createElement('section');
                section.className = 'rounded-2xl border border-amber-200/80 bg-amber-50/50 p-4 dark:border-amber-500/35 dark:bg-amber-500/10';
                const heading = document.createElement('h4');
                heading.className = 'text-xs font-bold text-slate-800 dark:text-slate-100';
                heading.textContent = entry.label;
                section.appendChild(heading);
                const result = entry.result || {};
                const candidates = Array.isArray(result.candidates) ? result.candidates : [];
                const meta = document.createElement('p');
                meta.className = 'mt-1 text-xs text-slate-600 dark:text-slate-300';
                meta.textContent = result.needs_visual_review
                    ? `候选 ${candidates.length} 道。请逐项核对题干、公式和配图。`
                    : `候选 ${candidates.length} 道。请核对题目。`;
                section.appendChild(meta);
                candidates.forEach(candidate => appendDuplicateCandidate(section, candidate));
                list.appendChild(section);
            });
        }

        function openParsedDuplicateReviewModal(entries, mode = 'single') {
            const modal = document.getElementById('parsedDuplicateReviewModal');
            if (!modal) return Promise.resolve('review');
            if (parsedDuplicateReviewResolver) {
                parsedDuplicateReviewResolver('review');
                parsedDuplicateReviewResolver = null;
            }
            renderParsedDuplicateReview(entries, mode);
            if (modal) modal.dataset.reviewMode = mode;
            const title = document.getElementById('parsedDuplicateReviewTitle');
            const returnBtn = document.getElementById('duplicateReviewReturnBtn');
            const independentBtn = document.getElementById('duplicateReviewIndependentBtn');
            if (title) title.textContent = mode === 'inspect' ? '查重依据' : '发现疑似已收录题目';
            if (returnBtn) returnBtn.textContent = mode === 'inspect' ? '关闭' : '返回审查';
            if (independentBtn) {
                independentBtn.classList.toggle('hidden', mode === 'inspect');
                independentBtn.textContent = mode === 'single' ? '仍作为独立题保存' : '导入勾选题目及其余非重复题';
            }

            modal.classList.remove('hidden');
            modal.classList.add('flex');
            modal.setAttribute('aria-hidden', 'false');
            window.MathBankModal.open(modal, {
                onEscape: () => closeParsedDuplicateReviewModal('review')
            });
            setTimeout(() => {
                modal.classList.remove('opacity-0');
                const surface = modal.querySelector('[data-modal-surface]');
                if (surface) {
                    surface.classList.remove('scale-95');
                    surface.classList.add('scale-100');
                }
            }, 20);
            return new Promise(resolve => {
                parsedDuplicateReviewResolver = resolve;
            });
        }

        function closeParsedDuplicateReviewModal(action = 'review') {
            const modal = document.getElementById('parsedDuplicateReviewModal');
            resetParsedDuplicateCandidateRendering();
            if (modal && !modal.classList.contains('hidden')) {
                window.MathBankModal.close(modal);
                modal.classList.add('opacity-0');
                modal.setAttribute('aria-hidden', 'true');
                const surface = modal.querySelector('[data-modal-surface]');
                if (surface) {
                    surface.classList.remove('scale-100');
                    surface.classList.add('scale-95');
                }
                setTimeout(() => {
                    modal.classList.add('hidden');
                    modal.classList.remove('flex');
                }, 200);
            }
            const resolve = parsedDuplicateReviewResolver;
            parsedDuplicateReviewResolver = null;
            if (resolve) resolve(action);
        }

        async function checkEditorDuplicateBeforeSave(editorSession) {
            const item = buildEditorQuestionDuplicateItem(editorSession);
            const localSnapshot = serializeQuestionDuplicateItem(item);
            try {
                const data = await requestQuestionDuplicateCheck([item]);
                const result = data.items.find(entry => String(entry.client_key) === item.client_key);
                if (!result) throw new Error('查重结果与当前题目无法对应');
                if (data.index && data.index.ready === false) {
                    const coverage = Math.min(99, Math.floor(Number(data.index.coverage || 0) * 100));
                    const warning = String(data.index.warning || '');
                    showToast(warning || `查重索引仍在构建，当前覆盖约 ${coverage}% 题库。`, 'warning');
                }
                let duplicateOverride = '';
                if (duplicateResultHasSignal(result)) {
                    const action = await openParsedDuplicateReviewModal([{
                        label: editorSession && editorSession.questionId ? '当前编辑题目' : '当前待录入题目',
                        result: result
                    }], 'single');
                    if (action !== 'independent') {
                        return { allowed: false, localSnapshot: localSnapshot };
                    }
                    duplicateOverride = 'independent';
                }
                const currentSnapshot = serializeQuestionDuplicateItem(
                    buildEditorQuestionDuplicateItem(editorSession)
                );
                if (currentSnapshot !== localSnapshot) {
                    showToast('题目在查重期间已发生变化，请重新保存以再次查重。', 'info');
                    return { allowed: false, localSnapshot: localSnapshot };
                }
                return {
                    allowed: true,
                    localSnapshot: localSnapshot,
                    duplicateOverride: duplicateOverride,
                    duplicateSnapshotHash: String(result.snapshot_hash || '')
                };
            } catch (error) {
                if (error && error.isValidationError) {
                    showToast(`查重请求内容无效：${error.message}。请修正后重试。`, 'warning');
                    return { allowed: false, checkFailed: true, localSnapshot: localSnapshot };
                }
                showToast(`查重暂不可用：${error.message}。本次将继续保存，请稍后人工核对。`, 'warning');
                return { allowed: true, checkFailed: true, localSnapshot: localSnapshot };
            }
        }

        document.addEventListener('DOMContentLoaded', () => {
            setupRelatedQuestionPicker();

            // ================== Shared on-demand multimodal TikZ workbench ==================
            const tikzWorkbenchState = {
                target: 'answer',
                referenceFile: null,
                referenceObjectUrl: '',
                referencePath: '',
                compiledPath: '',
                compiledCode: '',
                editingAssetId: null,
                caretStart: 0,
                caretEnd: 0,
                busy: false,
                editorSession: null
            };

            function setTikzWorkbenchStatus(text, tone = 'idle') {
                const status = document.getElementById('answerTikzWorkbenchStatus');
                if (!status) return;
                status.textContent = text;
                const tones = {
                    idle: 'bg-slate-100 text-slate-500',
                    busy: 'bg-indigo-50 text-indigo-700',
                    success: 'bg-emerald-50 text-emerald-700',
                    error: 'bg-red-50 text-red-700',
                    warning: 'bg-amber-50 text-amber-700'
                };
                status.className = `rounded-md px-2 py-1 text-[10px] font-semibold ${tones[tone] || tones.idle}`;
            }

            function setTikzWorkbenchBusy(isBusy, message = '') {
                tikzWorkbenchState.busy = isBusy;
                const loading = document.getElementById('answerTikzWorkbenchLoading');
                const loadingText = document.getElementById('answerTikzWorkbenchLoadingText');
                const generateButton = document.getElementById('generateAnswerTikzBtn');
                const compileButton = document.getElementById('compileTikzWorkbenchBtn');
                const insertButton = document.getElementById('insertAnswerTikzWorkbenchBtn');
                const source = document.getElementById('answerTikzWorkbenchCode');
                if (loading) {
                    loading.classList.toggle('hidden', !isBusy);
                    loading.classList.toggle('flex', isBusy);
                }
                if (loadingText && message) loadingText.textContent = message;
                for (const button of [generateButton, compileButton]) {
                    if (!button) continue;
                    button.disabled = isBusy;
                    button.setAttribute('aria-busy', String(isBusy));
                }
                if (insertButton) {
                    const compiledSourceIsCurrent = Boolean(
                        tikzWorkbenchState.compiledPath
                        && source
                        && source.value.trim() === tikzWorkbenchState.compiledCode
                    );
                    insertButton.disabled = isBusy || !compiledSourceIsCurrent;
                }
                if (isBusy) setTikzWorkbenchStatus(message || '处理中…', 'busy');
            }

            function resetTikzWorkbenchPreview() {
                tikzWorkbenchState.compiledPath = '';
                tikzWorkbenchState.compiledCode = '';
                const preview = document.getElementById('answerTikzWorkbenchPreviewImage');
                const placeholder = document.getElementById('answerTikzWorkbenchPlaceholder');
                const insertButton = document.getElementById('insertAnswerTikzWorkbenchBtn');
                if (preview) {
                    preview.src = '';
                    preview.classList.add('hidden');
                }
                if (placeholder) placeholder.classList.remove('hidden');
                if (insertButton) insertButton.disabled = true;
            }

            function clearTikzReference() {
                if (tikzWorkbenchState.referenceObjectUrl) {
                    URL.revokeObjectURL(tikzWorkbenchState.referenceObjectUrl);
                }
                tikzWorkbenchState.referenceFile = null;
                tikzWorkbenchState.referenceObjectUrl = '';
                tikzWorkbenchState.referencePath = '';
                const input = document.getElementById('answerTikzReferenceInput');
                const preview = document.getElementById('answerTikzReferencePreview');
                const previewWrap = document.getElementById('answerTikzReferencePreviewWrap');
                const placeholder = document.getElementById('answerTikzReferencePlaceholder');
                if (input) input.value = '';
                if (preview) preview.src = '';
                if (previewWrap) {
                    previewWrap.classList.add('hidden');
                    previewWrap.classList.remove('flex');
                }
                if (placeholder) placeholder.classList.remove('hidden');
            }

            function setTikzReferencePath(path, sourceLabel = '已载入题目参考图') {
                const safePath = window.MathBankSafe.safeImageUrl(path);
                if (!safePath) return;
                clearTikzReference();
                tikzWorkbenchState.referencePath = safePath;
                const preview = document.getElementById('answerTikzReferencePreview');
                const previewWrap = document.getElementById('answerTikzReferencePreviewWrap');
                const placeholder = document.getElementById('answerTikzReferencePlaceholder');
                if (preview) preview.src = safePath;
                if (previewWrap) {
                    previewWrap.classList.remove('hidden');
                    previewWrap.classList.add('flex');
                }
                if (placeholder) placeholder.classList.add('hidden');
                setTikzWorkbenchStatus(sourceLabel, 'success');
            }

            function tikzContextText() {
                const useContext = document.getElementById('answerTikzUseContext');
                if (useContext && !useContext.checked) return '';
                const content = document.getElementById('editContent').value.trim();
                const answer = document.getElementById('editAnswerMarkdown').value.trim();
                if (tikzWorkbenchState.target === 'content') {
                    return `【题干】\n${content || '暂无'}`;
                }
                return `【题干】\n${content || '暂无'}\n\n【当前解答】\n${answer || '暂无'}`;
            }

            function normalizedTikzAssets(target) {
                const assets = target === 'content'
                    ? TikzState.contentAssets
                    : TikzState.answerAssets;
                if (!Array.isArray(assets)) return [];
                return assets.filter(asset => {
                    return asset && typeof asset === 'object'
                        && typeof asset.id === 'string'
                        && window.MathBankSafe.safeImageUrl(asset.image_path)
                        && typeof asset.tikz_code === 'string'
                        && (!asset.reference_image_path || window.MathBankSafe.safeImageUrl(asset.reference_image_path));
                });
            }

            function normalizedContentTikzAssets() {
                return normalizedTikzAssets('content');
            }

            function normalizedAnswerTikzAssets() {
                return normalizedTikzAssets('answer');
            }

            function registerAutoTikzAsset(target, { tikzCode, imagePath, referenceImagePath }) {
                const safeImagePath = window.MathBankSafe.safeImageUrl(imagePath);
                const safeReferencePath = window.MathBankSafe.safeImageUrl(referenceImagePath);
                if (!tikzCode || !safeImagePath) return;
                const assets = target === 'content'
                    ? TikzState.contentAssets
                    : TikzState.answerAssets;
                const existingIndex = assets.findIndex(
                    asset => asset.image_path === safeImagePath
                );
                const asset = {
                    id: existingIndex >= 0
                        ? assets[existingIndex].id
                        : `tikz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                    image_path: safeImagePath,
                    tikz_code: tikzCode,
                    instruction: ''
                };
                if (safeReferencePath) asset.reference_image_path = safeReferencePath;
                if (existingIndex >= 0) assets.splice(existingIndex, 1, asset);
                else assets.push(asset);
                const uploadedPaths = target === 'content' ? uploadedImages : uploadedAnswerImages;
                if (!uploadedPaths.includes(safeImagePath)) {
                    uploadedPaths.push(safeImagePath);
                }
                if (typeof renderIllustrationBadges === 'function') renderIllustrationBadges();
                if (target === 'content') window.renderContentTikzAssets();
                else window.renderAnswerTikzAssets();
            }

            window.registerAutoContentTikzAsset = function(payload) {
                registerAutoTikzAsset('content', payload);
            };

            window.registerAutoAnswerTikzAsset = function(payload) {
                registerAutoTikzAsset('answer', payload);
            };

            function renderTikzAssetCollection(target) {
                const isContent = target === 'content';
                const assets = normalizedTikzAssets(target);
                if (isContent) TikzState.contentAssets = assets;
                else TikzState.answerAssets = assets;
                const panel = document.getElementById(
                    isContent ? 'contentTikzAssetsPanel' : 'answerTikzAssetsPanel'
                );
                const list = document.getElementById(
                    isContent ? 'contentTikzAssetsList' : 'answerTikzAssetsList'
                );
                const count = document.getElementById(
                    isContent ? 'contentTikzAssetsCount' : 'answerTikzAssetsCount'
                );
                if (!panel || !list || !count) return;
                list.replaceChildren();
                count.textContent = `${assets.length} 幅`;
                panel.classList.toggle('hidden', assets.length === 0);

                assets.forEach((asset, index) => {
                    const safePath = window.MathBankSafe.safeImageUrl(asset.image_path);
                    const card = document.createElement('div');
                    card.className = `answer-tikz-asset-card${isContent ? ' content-tikz-asset-card' : ''}`;

                    const image = document.createElement('img');
                    image.src = safePath;
                    image.alt = `${isContent ? '题干' : '解答'} TikZ 插图 ${index + 1} 缩略图`;
                    image.dataset.safeImageOpen = 'true';
                    image.tabIndex = 0;
                    image.setAttribute('role', 'button');
                    image.setAttribute('aria-haspopup', 'dialog');
                    image.title = '点击放大查看';
                    image.loading = 'lazy';
                    image.decoding = 'async';

                    const label = document.createElement('span');
                    label.className = 'min-w-0 max-w-[140px]';
                    const labelTitle = document.createElement('span');
                    labelTitle.className = 'block truncate text-[11px] font-semibold';
                    labelTitle.textContent = `${isContent ? '题干' : '解答'} TikZ 绘图 ${index + 1}`;
                    const labelMeta = document.createElement('span');
                    labelMeta.className = 'mt-0.5 block truncate text-[9px] text-slate-500';
                    labelMeta.textContent = asset.reference_image_path
                        ? (isContent ? '已绑定题目参考图' : '已绑定解答参考图')
                        : '可继续编辑';
                    label.append(labelTitle, labelMeta);

                    const editButton = document.createElement('button');
                    editButton.type = 'button';
                    editButton.className = 'flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center text-indigo-600 transition-colors hover:bg-indigo-50 focus:outline-none focus:ring-2 focus:ring-indigo-500/25';
                    editButton.setAttribute('aria-label', `修改${isContent ? '题干' : '解答'} TikZ 绘图 ${index + 1}`);
                    editButton.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i>';
                    editButton.addEventListener('click', () => {
                        if (isContent) window.openContentTikzWorkbench(asset.id);
                        else window.openAnswerTikzWorkbench(asset.id);
                    });

                    const deleteButton = document.createElement('button');
                    deleteButton.type = 'button';
                    deleteButton.className = 'flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 focus:outline-none focus:ring-2 focus:ring-red-500/25';
                    deleteButton.setAttribute('aria-label', `删除${isContent ? '题干' : '解答'} TikZ 绘图 ${index + 1}`);
                    deleteButton.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
                    deleteButton.addEventListener('click', () => {
                        if (isContent) window.deleteContentTikzAsset(asset.id);
                        else window.deleteAnswerTikzAsset(asset.id);
                    });

                    card.append(image, label, editButton, deleteButton);
                    list.appendChild(card);
                });
            }

            window.renderContentTikzAssets = function() {
                renderTikzAssetCollection('content');
            };

            window.renderAnswerTikzAssets = function() {
                renderTikzAssetCollection('answer');
            };

            window.openTikzWorkbench = function(target = 'answer', assetId = null) {
                const modal = document.getElementById('answerTikzWorkbenchModal');
                const surface = modal && modal.querySelector('[data-modal-surface]');
                const normalizedTarget = target === 'content' ? 'content' : 'answer';
                const targetInput = document.getElementById(
                    normalizedTarget === 'content' ? 'editContent' : 'editAnswerMarkdown'
                );
                if (!modal || !surface || !targetInput) return;

                const asset = assetId
                    ? normalizedTikzAssets(normalizedTarget).find(item => item.id === assetId)
                    : null;
                tikzWorkbenchState.editorSession = EditorState.snapshot();
                tikzWorkbenchState.target = normalizedTarget;
                tikzWorkbenchState.editingAssetId = asset ? asset.id : null;
                tikzWorkbenchState.caretStart = targetInput.selectionStart || 0;
                tikzWorkbenchState.caretEnd = targetInput.selectionEnd || tikzWorkbenchState.caretStart;
                clearTikzReference();
                resetTikzWorkbenchPreview();

                document.getElementById('answerTikzInstruction').value = asset ? (asset.instruction || '') : '';
                document.getElementById('answerTikzWorkbenchCode').value = asset ? asset.tikz_code : '';
                const targetLabel = normalizedTarget === 'content' ? '题干' : '解答';
                document.getElementById('answerTikzWorkbenchHeading').textContent = asset
                    ? `修改${targetLabel} TikZ 绘图`
                    : `新增${targetLabel} TikZ 绘图`;
                document.getElementById('tikzWorkbenchTargetBadge').textContent = asset
                    ? `修改${targetLabel}绘图`
                    : `新增到${targetLabel}`;
                document.getElementById('insertAnswerTikzWorkbenchLabel').textContent = asset
                    ? `更新${targetLabel}中的绘图`
                    : `新增到${targetLabel}当前光标位置`;
                document.getElementById('tikzWorkbenchDescription').textContent = asset
                    ? `修改当前${targetLabel}绘图；预览通过后只更新这一幅图。`
                    : `创建一幅新的${targetLabel}绘图；不会覆盖已有绘图。`;
                document.getElementById('tikzWorkbenchInsertHint').textContent = asset
                    ? `预览通过后只更新当前${targetLabel}绘图，不会新增副本。`
                    : `预览通过后新增到${targetLabel}当前光标位置，不会覆盖已有绘图。`;

                if (asset && asset.reference_image_path) {
                    setTikzReferencePath(
                        asset.reference_image_path,
                        normalizedTarget === 'content' ? '已载入原题参考图' : '已载入参考图'
                    );
                }

                if (asset) {
                    const safePath = window.MathBankSafe.safeImageUrl(asset.image_path);
                    if (safePath) {
                        const preview = document.getElementById('answerTikzWorkbenchPreviewImage');
                        document.getElementById('answerTikzWorkbenchPlaceholder').classList.add('hidden');
                        preview.src = safePath;
                        preview.classList.remove('hidden');
                        tikzWorkbenchState.compiledPath = safePath;
                        tikzWorkbenchState.compiledCode = asset.tikz_code;
                        document.getElementById('insertAnswerTikzWorkbenchBtn').disabled = false;
                        setTikzWorkbenchStatus(
                            asset.reference_image_path ? '已载入源码与参考图' : '已载入可编辑源码',
                            'success'
                        );
                    } else {
                        setTikzWorkbenchStatus('已载入源码，请编译预览', 'warning');
                    }
                } else {
                    setTikzWorkbenchStatus('等待输入', 'idle');
                }

                modal.classList.remove('hidden');
                modal.classList.add('flex');
                window.MathBankModal.open(modal, { onEscape: window.closeTikzWorkbench });
                requestAnimationFrame(() => {
                    modal.classList.remove('opacity-0');
                    surface.classList.remove('scale-95');
                    surface.classList.add('scale-100');
                });
            };

            window.openContentTikzWorkbench = function(assetId = null) {
                window.openTikzWorkbench('content', assetId);
            };

            window.openAnswerTikzWorkbench = function(assetId = null) {
                window.openTikzWorkbench('answer', assetId);
            };

            window.closeTikzWorkbench = function() {
                if (tikzWorkbenchState.busy) {
                    showToast('TikZ 正在生成或编译，请稍候。', 'info');
                    return;
                }
                const modal = document.getElementById('answerTikzWorkbenchModal');
                const surface = modal && modal.querySelector('[data-modal-surface]');
                if (!modal || modal.classList.contains('hidden')) return;
                window.MathBankModal.close(modal);
                modal.classList.add('opacity-0');
                if (surface) {
                    surface.classList.remove('scale-100');
                    surface.classList.add('scale-95');
                }
                setTimeout(() => {
                    modal.classList.add('hidden');
                    modal.classList.remove('flex');
                    clearTikzReference();
                }, 200);
            };

            async function renderTikzWorkbenchCode(tikzCode, { adjustLabels = false } = {}) {
                const formData = new FormData();
                formData.append('tikz_code', tikzCode);
                formData.append('context', tikzContextText());
                formData.append('review_labels', 'true');
                if (adjustLabels) formData.append('adjust_labels', 'true');
                const response = await fetch('/api/render_tikz', { method: 'POST', body: formData });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.status !== 'success') {
                    throw new Error(data.detail || data.message || 'TikZ 编译失败');
                }
                if (!EditorState.isCurrent(tikzWorkbenchState.editorSession)) {
                    throw new Error('当前编辑题目已变更，本次绘图结果已丢弃。');
                }
                const source = document.getElementById('answerTikzWorkbenchCode');
                if (source.value.trim() !== tikzCode.trim()) {
                    throw new Error('源码在编译期间已修改，请重新预览。');
                }
                const safePath = window.MathBankSafe.safeImageUrl(data.image_path);
                if (!safePath) throw new Error('服务器返回了无效的预览图路径。');
                const compiledCode = data.tikz_code || tikzCode;
                if (data.tikz_code) source.value = compiledCode;

                const preview = document.getElementById('answerTikzWorkbenchPreviewImage');
                document.getElementById('answerTikzWorkbenchPlaceholder').classList.add('hidden');
                preview.src = `${safePath}?t=${Date.now()}`;
                preview.classList.remove('hidden');
                tikzWorkbenchState.compiledPath = safePath;
                tikzWorkbenchState.compiledCode = compiledCode.trim();
                document.getElementById('insertAnswerTikzWorkbenchBtn').disabled = false;
                if (data.label_collisions?.length) {
                    setTikzWorkbenchStatus(`${data.label_collisions.join('、')} 标注与线条重叠，请调整`, 'warning');
                } else if (data.circle_review?.status === 'unverified') {
                    setTikzWorkbenchStatus('编译成功，圆的几何条件待核对', 'warning');
                } else {
                    setTikzWorkbenchStatus(
                        tikzWorkbenchState.editingAssetId ? '编译成功，可更新' : '编译成功，可新增',
                        'success'
                    );
                }
                return safePath;
            }

            window.compileTikzWorkbench = async function() {
                const tikzCode = document.getElementById('answerTikzWorkbenchCode').value.trim();
                if (!tikzCode) {
                    showToast('请先输入或生成 TikZ 源码。', 'error');
                    return;
                }
                setTikzWorkbenchBusy(true, '正在安全编译 TikZ…');
                try {
                    await renderTikzWorkbenchCode(tikzCode);
                } catch (error) {
                    setTikzWorkbenchStatus('编译失败', 'error');
                    document.getElementById('answerTikzSourceDetails').open = true;
                    showToast(error.message || 'TikZ 编译失败', 'error');
                } finally {
                    setTikzWorkbenchBusy(false);
                }
            };

            function insertMarkdownAtSavedCursor(textarea, markdown) {
                const start = Math.min(tikzWorkbenchState.caretStart, textarea.value.length);
                const end = Math.min(tikzWorkbenchState.caretEnd, textarea.value.length);
                const before = textarea.value.slice(0, start);
                const after = textarea.value.slice(end);
                const prefix = before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
                const suffix = after && !after.startsWith('\n\n') ? (after.startsWith('\n') ? '\n' : '\n\n') : '';
                const insertion = `${prefix}${markdown}${suffix}`;
                textarea.value = before + insertion + after;
                const nextPosition = before.length + insertion.length;
                textarea.setSelectionRange(nextPosition, nextPosition);
            }

            window.applyTikzWorkbench = function() {
                const tikzCode = document.getElementById('answerTikzWorkbenchCode').value.trim();
                const imagePath = window.MathBankSafe.safeImageUrl(tikzWorkbenchState.compiledPath);
                if (!imagePath || !tikzCode || tikzCode !== tikzWorkbenchState.compiledCode) {
                    showToast('源码已改动或尚未编译，请先点击“编译预览”。', 'error');
                    return;
                }
                if (!EditorState.isCurrent(tikzWorkbenchState.editorSession)) {
                    showToast('当前编辑题目已变更，请重新打开绘图工作台。', 'error');
                    return;
                }

                const instruction = document.getElementById('answerTikzInstruction').value.trim();
                const referencePath = window.MathBankSafe.safeImageUrl(
                    tikzWorkbenchState.referencePath
                );
                if (tikzWorkbenchState.target === 'content') {
                    const contentInput = document.getElementById('editContent');
                    if (!contentInput) return;
                    const editingIndex = TikzState.contentAssets.findIndex(
                        asset => asset.id === tikzWorkbenchState.editingAssetId
                    );
                    const assetId = editingIndex >= 0
                        ? TikzState.contentAssets[editingIndex].id
                        : `tikz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                    const nextAsset = {
                        id: assetId,
                        image_path: imagePath,
                        tikz_code: tikzCode,
                        instruction: instruction
                    };
                    if (referencePath) nextAsset.reference_image_path = referencePath;

                    let oldPath = '';
                    if (editingIndex >= 0) {
                        oldPath = TikzState.contentAssets[editingIndex].image_path;
                        if (oldPath && contentInput.value.includes(oldPath)) {
                            contentInput.value = contentInput.value.split(oldPath).join(imagePath);
                        } else if (!contentInput.value.includes(imagePath)) {
                            insertMarkdownAtSavedCursor(contentInput, `![TikZ 图示](${imagePath})`);
                        }
                        TikzState.contentAssets.splice(editingIndex, 1, nextAsset);
                    } else {
                        insertMarkdownAtSavedCursor(contentInput, `![TikZ 图示](${imagePath})`);
                        TikzState.contentAssets.push(nextAsset);
                    }
                    if (!uploadedImages.includes(imagePath)) uploadedImages.push(imagePath);
                    contentInput.dispatchEvent(new Event('input'));
                    if (oldPath && oldPath !== imagePath) {
                        removeUploadedPathIfUnused(oldPath);
                    }
                    renderIllustrationBadges();
                    window.renderContentTikzAssets();
                    window.closeTikzWorkbench();
                    contentInput.focus({ preventScroll: true });
                    showToast(editingIndex >= 0
                        ? 'TikZ 绘图已更新，请保存题目。'
                        : '已新增一幅 TikZ 绘图到题干。');
                    return;
                }

                const answerInput = document.getElementById('editAnswerMarkdown');
                const editingIndex = TikzState.answerAssets.findIndex(
                    asset => asset.id === tikzWorkbenchState.editingAssetId
                );
                const assetId = editingIndex >= 0
                    ? TikzState.answerAssets[editingIndex].id
                    : `tikz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                const nextAsset = {
                    id: assetId,
                    image_path: imagePath,
                    tikz_code: tikzCode,
                    instruction: instruction
                };
                if (referencePath) nextAsset.reference_image_path = referencePath;

                if (editingIndex >= 0) {
                    const oldPath = TikzState.answerAssets[editingIndex].image_path;
                    if (answerInput.value.includes(oldPath)) {
                        answerInput.value = answerInput.value.split(oldPath).join(imagePath);
                    } else {
                        insertMarkdownAtSavedCursor(answerInput, `![TikZ 图示](${imagePath})`);
                    }
                    TikzState.answerAssets.splice(editingIndex, 1, nextAsset);
                } else {
                    insertMarkdownAtSavedCursor(answerInput, `![TikZ 图示](${imagePath})`);
                    TikzState.answerAssets.push(nextAsset);
                }

                answerInput.dispatchEvent(new Event('input'));
                if (typeof window.syncAnswerImagesFromMarkdown === 'function') {
                    window.syncAnswerImagesFromMarkdown();
                }
                window.renderAnswerTikzAssets();
                window.closeTikzWorkbench();
                answerInput.focus({ preventScroll: true });
                showToast(editingIndex >= 0 ? 'TikZ 绘图已更新，请保存题目。' : '已新增一幅 TikZ 绘图到解答。');
            };

            function removeUploadedPathIfUnused(path, excludedAsset = null) {
                const safePath = window.MathBankSafe.safeImageUrl(path);
                if (!safePath) return;
                const content = document.getElementById('editContent').value;
                const answer = document.getElementById('editAnswerMarkdown').value;
                if (content.includes(safePath) || answer.includes(safePath)) return;
                const usedByContentAsset = normalizedContentTikzAssets().some(asset => {
                    return !(excludedAsset && excludedAsset.target === 'content' && asset.id === excludedAsset.id)
                        && (asset.image_path === safePath || asset.reference_image_path === safePath);
                });
                if (usedByContentAsset) return;
                const usedByAnswerAsset = normalizedAnswerTikzAssets().some(asset => {
                    return !(excludedAsset && excludedAsset.target === 'answer' && asset.id === excludedAsset.id)
                        && (asset.image_path === safePath || asset.reference_image_path === safePath);
                });
                if (usedByAnswerAsset) return;
                uploadedImages = uploadedImages.filter(item => item !== safePath);
            }

            window.deleteContentTikzAsset = function(assetId) {
                const asset = normalizedContentTikzAssets().find(item => item.id === assetId);
                if (!asset || !confirm('确定从题干中删除这幅 TikZ 绘图吗？')) return;
                const contentInput = document.getElementById('editContent');
                if (asset.image_path) {
                    const escapedPath = asset.image_path.replace(/[.*+?^${}()|[\]\\]/g, '\$&');
                    contentInput.value = contentInput.value
                        .replace(new RegExp(`!\\[[^\\]]*\\]\\(${escapedPath}\\)`, 'g'), '')
                        .replace(/\n{3,}/g, '\n\n');
                }
                const referencePath = asset.reference_image_path;
                TikzState.contentAssets = TikzState.contentAssets.filter(item => item.id !== assetId);
                contentInput.dispatchEvent(new Event('input'));
                removeUploadedPathIfUnused(asset.image_path, { target: 'content', id: assetId });
                removeUploadedPathIfUnused(referencePath, { target: 'content', id: assetId });
                renderIllustrationBadges();
                window.renderContentTikzAssets();
                showToast('TikZ 绘图已从题干中移除。', 'info');
            };

            window.deleteAnswerTikzAsset = function(assetId) {
                const asset = normalizedAnswerTikzAssets().find(item => item.id === assetId);
                if (!asset || !confirm('确定从解答中删除这幅 TikZ 绘图吗？')) return;
                const answerInput = document.getElementById('editAnswerMarkdown');
                const escapedPath = asset.image_path.replace(/[.*+?^${}()|[\]\\]/g, '\$&');
                answerInput.value = answerInput.value
                    .replace(new RegExp(`!\\[[^\\]]*\\]\\(${escapedPath}\\)`, 'g'), '')
                    .replace(/\n{3,}/g, '\n\n');
                TikzState.answerAssets = TikzState.answerAssets.filter(item => item.id !== assetId);
                answerInput.dispatchEvent(new Event('input'));
                if (typeof window.syncAnswerImagesFromMarkdown === 'function') window.syncAnswerImagesFromMarkdown();
                removeUploadedPathIfUnused(asset.image_path, { target: 'answer', id: assetId });
                removeUploadedPathIfUnused(asset.reference_image_path, { target: 'answer', id: assetId });
                renderIllustrationBadges();
                window.renderAnswerTikzAssets();
                showToast('TikZ 绘图已从解答中移除。', 'info');
            };

            document.getElementById('answerTikzWorkbenchCode').addEventListener('input', event => {
                if (event.target.value.trim() !== tikzWorkbenchState.compiledCode) {
                    document.getElementById('insertAnswerTikzWorkbenchBtn').disabled = true;
                    setTikzWorkbenchStatus('源码已修改，请重新编译', 'warning');
                }
            });
            window.renderAnswerTikzAssets();

            window.extractTikzCodeFromTextarea = function(textareaId) {
                const textarea = document.getElementById(textareaId);
                if (!textarea) return;
                
                let text = textarea.value;
                const tikzRegex = /(\\begin\s*\{\s*tikzpicture\s*\}[\s\S]*?\\end\s*\{\s*tikzpicture\s*\})/i;
                const match = text.match(tikzRegex);
                
                if (match) {
                    const tikzBlock = match[1].trim();
                    const isContent = (textareaId === 'editContent');

                    // Clear from textarea
                    text = text.replace(tikzRegex, '').trim();
                    textarea.value = text;
                    textarea.dispatchEvent(new Event('input'));
                    
                    if (typeof window.openTikzWorkbench === 'function') {
                        const editorSession = EditorState.snapshot();
                        const targetName = isContent ? '题干' : '解答';
                        showToast(`🎉 检测到${targetName}中的 TikZ 代码！已自动提取并开始编译。`, 'info');
                        setTimeout(() => {
                            if (!EditorState.isCurrent(editorSession)) return;
                            window.openTikzWorkbench(isContent ? 'content' : 'answer');
                            const workbenchCode = document.getElementById('answerTikzWorkbenchCode');
                            if (workbenchCode) workbenchCode.value = tikzBlock;
                            window.compileTikzWorkbench();
                        }, 200);
                    }
                }
            };
        });

        window.closeParsedDuplicateReviewModal = closeParsedDuplicateReviewModal;
        window.associateRelatedQuestion = associateRelatedQuestion;
        window.clearRelatedQuestion = clearRelatedQuestion;
