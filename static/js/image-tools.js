        document.addEventListener('DOMContentLoaded', () => {
            const targets = [
                ['illustrationDropZone', 'illustrationFileInput', 'editContent', uploadIllustration],
                ['imageAnswerDropZone', 'imageAnswerFileInput', 'editAnswerMarkdown', uploadAnswerImage],
            ];
            for (const [zoneId, inputId, fieldId, upload] of targets) {
                const zone = document.getElementById(zoneId);
                const input = document.getElementById(inputId);
                zone.onclick = () => input.click();
                input.onchange = () => {
                    Array.from(input.files).forEach(upload);
                    input.value = '';
                };
                zone.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        zone.click();
                    }
                });
                setupDragDropListeners(zone, upload);
                setupPasteListener(zone, upload);
                setupPasteListener(document.getElementById(fieldId), upload);
            }
        }, {once: true});

        function setupDragDropListeners(zone, onFileReceived) {
            ['dragenter', 'dragover'].forEach(eventName => {
                zone.addEventListener(eventName, (e) => {
                    e.preventDefault();
                    zone.classList.add('border-brand-500', 'bg-brand-50/20');
                }, false);
            });
            
            ['dragleave', 'drop'].forEach(eventName => {
                zone.addEventListener(eventName, (e) => {
                    e.preventDefault();
                    zone.classList.remove('border-brand-500', 'bg-brand-50/20');
                }, false);
            });
            
            zone.addEventListener('drop', (e) => {
                const dt = e.dataTransfer;
                const files = dt.files;
                if (files.length > 0) {
                    for (let i = 0; i < files.length; i++) {
                        onFileReceived(files[i]);
                    }
                }
            }, false);
        }

        // Paste clipboard screen captures handler
        function setupPasteListener(element, onFileReceived) {
            element.addEventListener('paste', (e) => {
                const items = (e.clipboardData || e.originalEvent?.clipboardData)?.items || [];
                for (let index in items) {
                    const item = items[index];
                    if (item.kind === 'file' && item.type.startsWith('image/')) {
                        const blob = item.getAsFile();
                        onFileReceived(blob);
                        e.preventDefault();
                        e.stopPropagation();
                    }
                }
            });
        }

        function uploadIllustration(file) {
            if (!file.type.startsWith('image/')) {
                showToast('请上传有效的图片格式！', 'error');
                return;
            }
            
            const formData = new FormData();
            formData.append('file', file);
            const editorSession = EditorState.snapshot();
            
            showToast('正在上传插图...', 'info');
            
            fetch('/api/upload', {
                method: 'POST',
                body: formData
            })
            .then(r => r.json())
            .then(data => {
                if (!EditorState.isCurrent(editorSession)) return;
                if (data.status === 'success') {
                    showToast('图片上传成功！');
                    uploadedImages.push(data.file_path);
                    renderIllustrationBadges();
                    
                    // Insert image markdown tag into textarea where cursor is
                    insertImageTag(data.file_path);
                } else {
                    showToast(data.message, 'error');
                }
            })
            .catch(err => {
                if (!EditorState.isCurrent(editorSession)) return;
                showToast('上传图片出错: ' + err, 'error');
            });
        }

        function insertImageTag(filePath) {
            const textarea = document.getElementById('editContent');
            const markdownTag = `\n\n![插图](${filePath})\n\n`;
            
            const startPos = textarea.selectionStart;
            const endPos = textarea.selectionEnd;
            const originalVal = textarea.value;
            
            textarea.value = originalVal.substring(0, startPos) + markdownTag + originalVal.substring(endPos);
            
            // Dispatch input event to refresh preview
            textarea.dispatchEvent(new Event('input'));
            textarea.focus();
            
            // Put cursor right after inserted image
            const newCursorPos = startPos + markdownTag.length;
            textarea.setSelectionRange(newCursorPos, newCursorPos);
        }

        const EDITOR_FIGURE_SIZE_LABELS = {
            auto: '自动',
            small: '小',
            medium: '中',
            large: '大'
        };
        const EDITOR_FIGURE_ALIGN_LABELS = {
            right: '题干右侧',
            bottom_left: '下方居左',
            center: '下方居中',
            bottom_right: '下方居右'
        };

        function currentEditorFigureLayout() {
            const snapshot = window.FigureLayoutState && typeof window.FigureLayoutState.snapshot === 'function'
                ? window.FigureLayoutState.snapshot()
                : {};
            const align = ['right', 'bottom_left', 'center', 'bottom_right'].includes(snapshot.figure_align)
                ? snapshot.figure_align
                : 'right';
            const size = ['auto', 'small', 'medium', 'large'].includes(snapshot.figure_size)
                ? snapshot.figure_size
                : 'auto';
            return { align, size };
        }

        function editorFigureDimensions(size, align, count) {
            if (align === 'right') {
                return count > 1
                    ? { maxWidth: 125, maxHeight: 115 }
                    : { maxWidth: 155, maxHeight: 135 };
            }
            const sharedDimensions = window.ImageLayoutTools && typeof window.ImageLayoutTools.sizeDimensions === 'function'
                ? window.ImageLayoutTools.sizeDimensions('detached', size) : null;
            if (sharedDimensions) return sharedDimensions;
            if (size === 'medium') return { maxWidth: 320, maxHeight: 240 };
            if (size === 'large') return { maxWidth: 420, maxHeight: 300 };
            if (size === 'auto' && count > 1) return { maxWidth: 150, maxHeight: 140 };
            return { maxWidth: 200, maxHeight: 170 };
        }

        function hasDetachedEditorFigureGroup(sourceText) {
            const source = String(sourceText || '');
            if (window.ImageLayoutTools) return Boolean(window.ImageLayoutTools.split(source).tail);
            const imagePattern = /!\[.*?\]\(([^)]+)\)/g;
            const matches = [...source.matchAll(imagePattern)];
            if (matches.length === 0) return false;
            const firstImageIndex = matches[0].index || 0;
            return source.slice(firstImageIndex).replace(imagePattern, '').trim().length === 0;
        }

        // The editor and read-only detail share image sizes, but only the editor changes layout.
        function markEditorImage(image, key, label) {
            image.dataset.editorFigureLayout = 'true';
            image.dataset.editorImageKey = key;
            image.setAttribute('role', 'button');
            image.tabIndex = 0;
            image.setAttribute('aria-label', label);
            image.title = '点击调整插图，按住 Ctrl 或 Cmd 点击放大查看';
            image.classList.remove('cursor-zoom-in');
            image.classList.add('cursor-pointer');
        }

        function applyEditorFigureLayoutPreview(targetContainer = null, sourceText = null) {
            const textarea = document.getElementById('editContent');
            if (!textarea && sourceText === null) return;
            const source = String(sourceText === null ? (textarea && textarea.value || '') : sourceText);
            const imagePattern = /!\[.*?\]\(([^)]+)\)/g;
            const matches = [...source.matchAll(imagePattern)];
            const parts = window.ImageLayoutTools ? window.ImageLayoutTools.split(source) : null;
            const detachedMatches = parts ? matches.filter(match => match.index >= parts.tailStart) : matches;
            const containers = targetContainer ? [targetContainer]
                : ['contentPreview', 'paperContent'].map(id => document.getElementById(id));
            if (parts) containers.forEach(container => {
                if (container?.id !== 'contentPreview') return;
                const images = Array.from(container.querySelectorAll('img'));
                images.forEach((image, index) => {
                    const match = matches[index];
                    if (!match || match.index >= parts.tailStart) return;
                    markEditorImage(image, window.ImageLayoutTools.key(match[1]), '调整此图：当前位置对齐与尺寸');
                });
            });
            if (!hasDetachedEditorFigureGroup(source)) return;

            // Keep table/interleaved images at their authored anchors, matching
            // the paper preview's existing semantic-position safeguard.
            const layout = currentEditorFigureLayout();
            const count = detachedMatches.length;
            const effectiveAlign = count > 1 && layout.align === 'right' ? 'center' : layout.align;
            const baseDimensions = editorFigureDimensions(layout.size, effectiveAlign, count);

            containers.forEach(container => {
                if (!container) return;
                const images = Array.from(container.querySelectorAll('img')).slice(-count);
                if (effectiveAlign === 'right' && images.length === 1) {
                    const rightWrapper = images[0].parentElement;
                    if (rightWrapper) {
                        rightWrapper.style.float = 'right';
                        rightWrapper.style.margin = '0 0 0.5rem 0.75rem';
                        container.insertBefore(rightWrapper, container.firstChild);
                        container.style.display = 'flow-root';
                    }
                } else {
                    images.forEach(image => {
                        if (image.parentElement) container.appendChild(image.parentElement);
                    });
                    container.style.display = '';
                }
                images.forEach(image => {
                    image.dataset.widthKey = window.ImageLayoutTools.key(image.getAttribute('src'));
                    if (container.id === 'contentPreview') {
                        markEditorImage(image, '',
                            `调整插图排版：${EDITOR_FIGURE_ALIGN_LABELS[layout.align]}，${EDITOR_FIGURE_SIZE_LABELS[layout.size]}`);
                    }
                    const wrapper = image.parentElement;
                    if (wrapper) {
                        wrapper.style.textAlign = effectiveAlign === 'center'
                            ? 'center'
                            : (effectiveAlign === 'bottom_left' ? 'left' : 'right');
                        wrapper.style.maxWidth = '100%';
                        if (effectiveAlign !== 'right') {
                            wrapper.style.float = 'none';
                            wrapper.style.marginLeft = '0';
                        }
                    }
                    const customWidth = window.FigureLayoutState.imageLayouts[image.dataset.widthKey]?.width_cm;
                    if (customWidth) {
                        image.style.width = customWidth + 'cm';
                        image.style.maxWidth = '100%';
                        image.style.maxHeight = 'none';
                        image.style.height = 'auto';
                        return;
                    }
                    image.style.width = 'auto';
                    image.style.height = 'auto';
                    image.style.maxWidth = `min(100%, ${baseDimensions.maxWidth}px)`;
                    image.style.maxHeight = `${baseDimensions.maxHeight}px`;

                    if (layout.size !== 'auto' || effectiveAlign === 'right' || count !== 1) return;
                    const resolveAuto = () => {
                        if (!(image.naturalWidth > 0) || !(image.naturalHeight > 0)) return;
                        const wide = image.naturalWidth / image.naturalHeight >= 1.6;
                        image.style.maxWidth = `min(100%, ${wide ? 420 : 200}px)`;
                        image.style.maxHeight = `${wide ? 300 : 170}px`;
                    };
                    if (image.complete) resolveAuto();
                    else image.addEventListener('load', resolveAuto, { once: true });
                });
            });
        }
        window.applyEditorFigureLayoutPreview = applyEditorFigureLayoutPreview;

        window.setEditorFigureLayout = function(kind, value) {
            if (!window.FigureLayoutState) return;
            const activePopover = document.getElementById('editorFigureLayoutPopover');
            const imageKey = activePopover && activePopover.dataset.imageKey;
            const contentElement = document.getElementById('editContent');
            if (activePopover && contentElement && activePopover._sourceText !== contentElement.value) {
                activePopover.remove();
                showToast('题干已变化，请重新点击要调整的图片。', 'info');
                return;
            }
            const widthKey = activePopover?.dataset.widthKey;
            if (kind === 'width' && widthKey && Number.isFinite(value) && value >= .5 && value <= 17) {
                const layouts = window.FigureLayoutState.imageLayouts;
                window.FigureLayoutState.imageLayouts = window.ImageLayoutTools.normalize({
                    ...layouts, [widthKey]: {align:'center', size:'auto', ...layouts[widthKey], width_cm:value}
                });
                activePopover.remove();
                renderIllustrationBadges();
                contentElement?.dispatchEvent(new Event('input'));
                return;
            }
            if (kind === 'size' && widthKey) {
                const settings = window.FigureLayoutState.imageLayouts[widthKey];
                if (settings) delete settings.width_cm;
            }
            if (imageKey) {
                const existingLayout = window.FigureLayoutState.imageLayouts[imageKey] || { align: 'center', size: 'auto' };
                const next = { ...existingLayout };
                if (kind === 'align' && ['left', 'center', 'right'].includes(value)) next.align = value;
                if (kind === 'size' && ['auto', 'small', 'medium', 'large'].includes(value)) next.size = value;
                window.FigureLayoutState.imageLayouts = window.ImageLayoutTools.normalize({
                    ...window.FigureLayoutState.imageLayouts, [imageKey]: next
                });
                activePopover.remove();
                renderIllustrationBadges();
                if (contentElement) contentElement.dispatchEvent(new Event('input'));
                return;
            }
            if (kind === 'align') {
                window.FigureLayoutState.setAlign(value);
                window.FigureLayoutState.setCustomAlign(true);
                if (value === 'right' && ['medium', 'large'].includes(window.FigureLayoutState.size)) {
                    window.FigureLayoutState.setSize('small');
                }
            }
            if (kind === 'size') {
                window.FigureLayoutState.setSize(value);
                if (['medium', 'large'].includes(value)
                        && window.FigureLayoutState.align === 'right') {
                    window.FigureLayoutState.setAlign('bottom_right');
                    window.FigureLayoutState.setCustomAlign(true);
                }
            }

            const popover = document.getElementById('editorFigureLayoutPopover');
            if (popover) popover.remove();
            if (typeof window.renderIllustrationBadges === 'function') {
                window.renderIllustrationBadges();
            }
            const textarea = document.getElementById('editContent');
            if (textarea) textarea.dispatchEvent(new Event('input'));
        };

        window.showEditorFigureLayoutPopover = function(event) {
            event.preventDefault();
            event.stopPropagation();
            const existing = document.getElementById('editorFigureLayoutPopover');
            if (existing) existing.remove();

            const selected = event.target && event.target.closest ? event.target.closest('[data-editor-image-key]') : null;
            const imageKey = selected && selected.dataset.editorImageKey || '';
            const layout = imageKey ? (window.FigureLayoutState.imageLayouts[imageKey] || { align: 'center', size: 'auto' }) : currentEditorFigureLayout();
            const popover = document.createElement('div');
            popover.dataset.imageKey = imageKey;
            popover._sourceText = document.getElementById('editContent').value;
            popover.id = 'editorFigureLayoutPopover';
            popover.setAttribute('role', 'dialog');
            popover.setAttribute('aria-label', '调整插图排版');
            popover.className = 'fixed z-50 w-64 rounded-2xl border border-slate-200 bg-white/95 p-2 font-sans text-xs text-slate-700 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100';
            const anchor = event.target && event.target.closest
                ? event.target.closest('img[data-editor-figure-layout]')
                : null;
            const anchorRect = anchor ? anchor.getBoundingClientRect() : null;
            popover._returnFocus = anchor || document.activeElement;
            let left = event.clientX > 0
                ? event.clientX + 5
                : (anchorRect ? anchorRect.right + 5 : 8);
            let top = event.clientY > 0
                ? event.clientY + 5
                : (anchorRect ? anchorRect.top : 8);
            if (left + 256 > window.innerWidth) left = window.innerWidth - 266;
            if (top + 238 > window.innerHeight) top = window.innerHeight - 248;
            popover.style.left = `${Math.max(8, left)}px`;
            popover.style.top = `${Math.max(8, top)}px`;

            const alignLabels = imageKey ? { left: '当前位置居左', center: '当前位置居中', right: '当前位置居右' } : EDITOR_FIGURE_ALIGN_LABELS;
            const alignButtons = Object.keys(alignLabels).map(align => `
                <button type="button" onclick="window.setEditorFigureLayout('align', '${align}')"
                    aria-label="插图位置：${alignLabels[align]}"
                    aria-pressed="${layout.align === align ? 'true' : 'false'}"
                    class="min-w-0 rounded-md border px-2 py-1.5 text-[10px] ${layout.align === align ? 'border-brand-200 bg-brand-50 font-bold text-brand-700' : 'border-slate-200 text-slate-500 hover:border-brand-200 hover:text-brand-600 dark:border-slate-600 dark:text-slate-300'}">${alignLabels[align]}</button>
            `).join('');
            const sizeButtons = ['auto', 'small', 'medium', 'large'].map(size => `
                <button type="button" onclick="window.setEditorFigureLayout('size', '${size}')"
                    aria-pressed="${layout.size === size ? 'true' : 'false'}"
                    class="min-w-0 flex-1 rounded-md border px-1 py-1 text-[10px] ${layout.size === size ? 'border-brand-200 bg-brand-50 font-bold text-brand-700' : 'border-slate-200 text-slate-500 hover:border-brand-200 hover:text-brand-600 dark:border-slate-600 dark:text-slate-300'}">${EDITOR_FIGURE_SIZE_LABELS[size]}</button>
            `).join('');
            popover.innerHTML = `
                <div class="mb-2 flex items-center justify-between border-b border-slate-100 px-1 pb-1.5 font-bold dark:border-slate-700">
                    <span><i class="fa-solid fa-sliders mr-1 text-brand-500"></i>${imageKey ? '此图排版' : '题末图片组排版'}</span>
                    ${anchor ? '<button type="button" data-image-view class="text-brand-600 hover:underline">放大查看</button>' : ''}
                    <button type="button" onclick="document.getElementById('editorFigureLayoutPopover').remove()" aria-label="关闭插图排版" class="text-slate-400 hover:text-slate-600"><i class="fa-solid fa-xmark"></i></button>
                </div>
                <div class="mb-2">
                    <div class="mb-1 text-[10px] text-slate-400">位置</div>
                    <div class="grid grid-cols-2 gap-1">${alignButtons}</div>
                </div>
                <div>
                    <div class="mb-1 flex justify-between text-[10px] text-slate-400"><span>尺寸</span><span>${imageKey ? '保持正文顺序' : (layout.align === 'right' ? '中/大图自动改为下方居右' : '下方布局生效')}</span></div>
                    <div class="flex gap-1">${sizeButtons}</div>
                </div>
                <div class="mt-2 text-[9px] text-slate-400">随题目保存后写入题库</div>
            `;
            if (anchor) popover.querySelector('[data-image-view]').onclick = () => {
                popover.remove();
                window.QuestionImageViewer.open(anchor);
            };
            const widthKey = imageKey || anchor?.dataset.widthKey;
            if (widthKey) {
                popover.dataset.widthKey = widthKey;
                const current = window.FigureLayoutState.imageLayouts[widthKey]?.width_cm;
                const fields = document.createElement('div');
                fields.className = 'editor-width-field';
                fields.innerHTML = `<label>此图宽度（厘米）<input type="number" min="0.5" max="17" step="0.1" required></label>
                    <input type="range" aria-label="调整此图宽度" min="0.5" max="17" step="0.1">
                    <button type="button">应用</button>`;
                const [number, slider] = fields.querySelectorAll('input');
                const save = fields.querySelector('button');
                number.value = slider.value = Math.max(.5, Math.min(17, current || (anchorRect?.width || 160) / window.ImageLayoutTools.pxPerCm)).toFixed(1);
                slider.oninput = () => { number.value = slider.value; };
                number.oninput = () => { if (number.validity.valid) slider.value = number.value; };
                number.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } };
                save.onclick = () => {
                    if (number.reportValidity()) window.setEditorFigureLayout('width', number.valueAsNumber);
                };
                popover.insertBefore(fields, popover.lastElementChild);
            }
            document.body.appendChild(popover);
            popover.style.maxHeight = 'calc(100vh - 16px)';
            popover.style.overflowY = 'auto';
            const bounds = popover.getBoundingClientRect();
            popover.style.top = `${Math.max(8, Math.min(top, window.innerHeight - bounds.height - 8))}px`;
            popover.style.left = `${Math.max(8, Math.min(left, window.innerWidth - bounds.width - 8))}px`;

            const closeHandler = function(closeEvent) {
                if (!popover.contains(closeEvent.target)) {
                    popover.remove();
                    document.removeEventListener('click', closeHandler);
                }
            };
            const removeElement = popover.remove.bind(popover);
            popover.remove = () => {
                document.removeEventListener('click', closeHandler);
                if (window.MathBankModal) window.MathBankModal.close(popover);
                removeElement();
            };
            if (window.MathBankModal) {
                if (anchor) anchor.focus({ preventScroll: true });
                window.MathBankModal.open(popover, { onEscape: () => popover.remove() });
            }
            setTimeout(() => {
                if (popover.isConnected) document.addEventListener('click', closeHandler);
            }, 0);
        };

        function handleEditorFigureLayoutPreviewClick(event) {
            const image = event.target && event.target.closest
                ? event.target.closest('img[data-editor-figure-layout]')
                : null;
            if (!image || event.metaKey || event.ctrlKey) return;
            event.preventDefault();
            event.stopPropagation();
            window.showEditorFigureLayoutPopover(event);
        }

        function handleEditorFigureLayoutPreviewKeydown(event) {
            const image = event.target && event.target.closest
                ? event.target.closest('img[data-editor-figure-layout]')
                : null;
            if (!image || (event.key !== 'Enter' && event.key !== ' ')) return;
            event.preventDefault();
            event.stopPropagation();
            window.showEditorFigureLayoutPopover(event);
        }

        // The viewer handles Cmd/Ctrl-click. Ordinary clicks edit the layout.
        document.addEventListener('click', handleEditorFigureLayoutPreviewClick, true);
        document.addEventListener('keydown', handleEditorFigureLayoutPreviewKeydown, true);

        function renderIllustrationBadges() {
            const listContainer = document.getElementById('illustrationsList');
            if (!listContainer) return;
            listContainer.innerHTML = '';

            const hiddenReferencePaths = new Set(TikzState.referencePaths());
            let layoutChipRendered = false;
            const textarea = document.getElementById('editContent');
            const allowLayoutControls = hasDetachedEditorFigureGroup(textarea ? textarea.value : '');
            const parts = window.ImageLayoutTools.split(textarea ? textarea.value : '');
            const anchoredKeys = new Set(parts.matches.filter(m => m.index < parts.tailStart).map(m => window.ImageLayoutTools.key(m[1])));

            uploadedImages.forEach((path, idx) => {
                if (hiddenReferencePaths.has(path)) return;
                const filename = path.split('/').pop();
                const safeFilename = window.MathBankSafe.escapeText(filename);
                const safeFilenameAttr = window.MathBankSafe.escapeAttribute(filename);
                const imageKey = window.ImageLayoutTools.key(path);
                const anchored = anchoredKeys.has(imageKey);
                const layout = anchored ? (window.FigureLayoutState.imageLayouts[imageKey] || { align: 'center', size: 'auto' }) : currentEditorFigureLayout();
                const layoutLabel = `${EDITOR_FIGURE_ALIGN_LABELS[layout.align]} · ${EDITOR_FIGURE_SIZE_LABELS[layout.size]}`;
                const showLayoutChip = anchored || (allowLayoutControls && !layoutChipRendered);
                if (showLayoutChip && !anchored) layoutChipRendered = true;
                const fileDisplay = `<button type="button" data-editor-image-key="${window.MathBankSafe.escapeAttribute(anchored ? imageKey : '')}" onclick="window.showEditorFigureLayoutPopover(event)" class="flex min-w-0 items-center gap-1.5 text-left hover:text-brand-600" title="${anchored ? '调整此图的对齐与尺寸，保持正文位置' : '调整题末图片组'}">
                    <i class="fa-solid fa-file-image shrink-0 text-brand-500"></i>
                    <span class="truncate max-w-[100px]" title="${safeFilenameAttr}">${safeFilename}</span>
                    ${showLayoutChip ? `<span class="shrink-0 rounded bg-brand-50 px-1 py-0.5 text-[9px] text-brand-600">${anchored ? '正文 · ' : ''}${EDITOR_FIGURE_SIZE_LABELS[layout.size]}</span>` : ''}
                </button>`;
                listContainer.innerHTML += `
                    <div class="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg border bg-white shadow-sm text-xs text-slate-600">
                        ${fileDisplay}
                        <button type="button" onclick="deleteUploadedIllustration(${idx})" class="text-slate-400 hover:text-red-500 transition-all font-semibold pl-1">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                `;
            });
            if (typeof window.renderContentTikzAssets === 'function') {
                window.renderContentTikzAssets();
            }
        }

        function deleteUploadedIllustration(idx) {
            // We just remove it from active images array
            const deletedPath = uploadedImages[idx];
            uploadedImages.splice(idx, 1);
            renderIllustrationBadges();
            
            // Remove markdown code from editor if user wants
            const textarea = document.getElementById('editContent');
            textarea.value = textarea.value.replace(new RegExp(`\\!\\[插图\\]\\(${deletedPath}\\)`, 'g'), '');
            textarea.dispatchEvent(new Event('input'));
            
            showToast('插图已移除');
        }

        // 1.5 Image Answer (No OCR) handler
        function uploadAnswerImage(file) {
            if (!file.type.startsWith('image/')) {
                showToast('请上传有效的图片格式！', 'error');
                return;
            }
            
            const formData = new FormData();
            formData.append('file', file);
            const editorSession = EditorState.snapshot();
            
            showToast('正在上传图片解答...', 'info');
            
            fetch('/api/upload', {
                method: 'POST',
                body: formData
            })
            .then(r => r.json())
            .then(data => {
                if (!EditorState.isCurrent(editorSession)) return;
                if (data.status === 'success') {
                    showToast('图片解答上传成功！');
                    insertAnswerImageTag(data.file_path);
                } else {
                    showToast(data.message, 'error');
                }
            })
            .catch(err => {
                if (!EditorState.isCurrent(editorSession)) return;
                showToast('上传图片出错: ' + err, 'error');
            });
        }

        function insertAnswerImageTag(filePath) {
            const textarea = document.getElementById('editAnswerMarkdown');
            const markdownTag = `\n\n![图片解答](${filePath})\n\n`;
            
            const startPos = textarea.selectionStart;
            const endPos = textarea.selectionEnd;
            const originalVal = textarea.value;
            
            textarea.value = originalVal.substring(0, startPos) + markdownTag + originalVal.substring(endPos);
            
            // Dispatch input event to refresh preview
            textarea.dispatchEvent(new Event('input'));
            textarea.focus();
            
            // Put cursor right after inserted image
            const newCursorPos = startPos + markdownTag.length;
            textarea.setSelectionRange(newCursorPos, newCursorPos);
            
            // Sync answer images array & badges
            syncAnswerImagesFromMarkdown();
        }

        function renderAnswerImageBadges() {
            const listContainer = document.getElementById('imageAnswersList');
            if (!listContainer) return;
            
            listContainer.innerHTML = '';
            
            if (uploadedAnswerImages.length === 0) {
                listContainer.innerHTML = '<p id="noImageAnswerPlaceholder" class="text-xs text-slate-400 italic w-full text-center py-2">暂无已上传的图片解答</p>';
                return;
            }
            
            uploadedAnswerImages.forEach((path, idx) => {
                const filename = path.split('/').pop();
                listContainer.innerHTML += `
                    <div class="flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg border bg-white shadow-sm text-xs text-slate-600">
                        <i class="fa-solid fa-file-image text-brand-500"></i>
                        <span class="truncate max-w-[100px]" title="${filename}">${filename}</span>
                        <button type="button" onclick="deleteUploadedAnswerImage(${idx})" class="text-slate-400 hover:text-red-500 transition-all font-semibold pl-1">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </div>
                `;
            });
        }

        function deleteUploadedAnswerImage(idx) {
            const deletedPath = uploadedAnswerImages[idx];
            const textarea = document.getElementById('editAnswerMarkdown');
            
            // Remove markdown code from editor
            const escaped = escapeRegExp(deletedPath);
            textarea.value = textarea.value.replace(new RegExp(`\\\\!\\\\\\[.*?\\\\\\]\\\\(${escaped}\\\\)`, 'g'), '');
            textarea.value = textarea.value.replace(new RegExp(`\\!\\[.*?\\]\\(${escaped}\\)`, 'g'), '');
            textarea.dispatchEvent(new Event('input'));
            
            showToast('图片解答已从解析中移除');
            
            // Sync badges
            syncAnswerImagesFromMarkdown();
        }

        function syncAnswerImagesFromMarkdown() {
            const val = document.getElementById('editAnswerMarkdown').value || '';
            const regex = /!\[.*?\]\((.*?)\)/g;
            let match;
            const foundImages = [];
            while ((match = regex.exec(val)) !== null) {
                if (match[1] && match[1].includes('/static/uploads/')) {
                    foundImages.push(match[1]);
                }
            }
            uploadedAnswerImages = foundImages;
            renderAnswerImageBadges();
        }

        // 2. OCR Answer screenshot handler
        // Quick math inserting helper
        function insertContentHelper(code) {
            const textarea = document.getElementById('editContent');
            const startPos = textarea.selectionStart;
            const endPos = textarea.selectionEnd;
            const originalVal = textarea.value;
            
            textarea.value = originalVal.substring(0, startPos) + code + originalVal.substring(endPos);
            textarea.dispatchEvent(new Event('input'));
            textarea.focus();
            
            const newCursorPos = startPos + code.length;
            textarea.setSelectionRange(newCursorPos, newCursorPos);
        }

