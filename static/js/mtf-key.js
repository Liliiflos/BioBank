/* The same scanner key is available from the paper, archive and export center. */
(() => {
    'use strict';
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    function eligible(store) {
        return Boolean(store?.cart?.length && store.cart.every(item =>
            store.questionsMap?.[item.id]?.question_type === 'mtf'));
    }
    async function file(payload) {
        const res = await fetch('/api/paper/export/mtf-key', {
            method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload)
        });
        if (!res.ok) {
            const error = await res.json().catch(() => ({}));
            throw Error(typeof error.detail === 'string' ? error.detail : '请重新加载试卷后导出机读答案。');
        }
        const blob = await res.blob();
        if (!blob.size || !blob.type.startsWith(mime)) throw Error('请重新生成机读答案。');
        const filename = /filename\*=UTF-8''([^;]+)/i.exec(res.headers.get('Content-Disposition') || '');
        return {blob, name: filename ? decodeURIComponent(filename[1]) : '机读答案.xlsx'};
    }
    async function download(payload, button, cartTitle) {
        if (button?.disabled) return;
        if (button) button.disabled = true;
        try {
            const {name, blob} = await file(payload);
            const link = document.createElement('a');
            link.download = cartTitle ? String(cartTitle).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0,90) + '机读答案.xlsx' : name;
            link.href = URL.createObjectURL(blob);
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 60000);
            window.showToast?.('已导出机读答案，题号按卷面顺序从 1 起连续排列。', 'success');
        } catch (error) {
            window.showToast?.(error.message, 'error');
        } finally {
            if (button) button.disabled = false;
        }
    }
    window.MtfKey = {eligible, file, download};
})();
