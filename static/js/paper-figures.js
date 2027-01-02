/* Editable paper preview. Keep in sync with mathbank/paper_figures.py. */
(function () {
    'use strict';

    if (typeof module !== 'undefined' && module.exports && typeof require === 'function' && !globalThis.BioPrintedFigures) {
        require('./printed-figures.js');
    }
    const registry = globalThis.BioPrintedFigures || Object.create(null);

    const id = '[0-9]{1,6}(?:[.．‐‑–—−－-][0-9]{1,6})*';
    const prefix = '(?:[图圖]|(?<![A-Za-z])fig(?:ure)?s?\\.?)[ \\t]*';
    // JavaScript \b treats Chinese characters as punctuation. Match Python's
    // Unicode word boundary after an English range delimiter.
    const boundary = '(?![\\p{L}\\p{N}_])';
    const end = '(?![0-9%％]|[ \\t]*年|(?:[.．][0-9]+)?[ \\t]*分(?=[\\s，。；、）),.]|$)|[ \\t]*(?:℃|(?:mg|mm|cm|nm|μm|ml|°C)(?![a-z])))';
    const label = new RegExp(prefix + '(' + id + ')' + end, 'giu');
    const more = new RegExp('[ \\t]*(?:[、&与及和至到~～]|(?:and|to)' + boundary +
        ')[ \\t]*(?:' + prefix + ')?(' + id + ')' + end, 'iyu');
    const dash = new RegExp(prefix + '([0-9]{1,6})[–—]([0-9]{1,6})(?![0-9])', 'giu');
    const sequential = new RegExp('(?:依次为|顺序为|按顺序)[ \\t]*' + prefix + '([0-9]{1,6})-([0-9]{1,6})(?![0-9])', 'giu');
    const timeline = new RegExp(prefix + '([0-9]{1,6})-([0-9]{1,6})(?=\\s*为按(?:照)?时间顺序)', 'giu');
    const range = new RegExp('[-–—至到~～]|to' + boundary, 'iu');
    const image = /!\[([^\]\n]*)\]\(([^)\n]+)\)/g;
    const lead = /^[ \t*_#【（(\[]*$/;
    const tail = /^(?:$|[ \t\r:：、,，.．·。；;（(）)】\]_*至到~～]|[A-Za-z](?:[\s\x1c-\x1f\x85]|$|[、：:]))/;
    const verb = /^[\s\x1c-\x1f\x85]*(?:表示|显示|展示|所示|可知|说明|为|是|和|与|及|的|中|上|下|内|分别|给出|描述|所列|所给|所绘)/;
    const foreign = /(?:文献|论文|原文|原刊|原研究|教材|原卷|原|参见文献)[ \t]*$/;
    const literal = /\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\]\([^\n)]*\)|https?:\/\/\S+/g;

    function mask(text) {
        // Preserve UTF-16 positions and leave circled subfigure numbers alone.
        return text.replace(/[０-９　]/g, c => c === '　' ? ' ' : String(c.charCodeAt(0) - 0xff10))
            .replace(literal, token => token.replace(/[^\n]/g, '\0'));
    }

    function* tokens(value) {
        // Em/en dashes can denote a range. Only normalize the scanner's
        // temporary view so the original punctuation survives each edit.
        const normalize = (text, lo, hi) => hi > Number(lo) && hi - lo <= 100
            ? text.slice(0, -hi.length - 1) + '~' + hi : text;
        value = value.replace(sequential, normalize).replace(timeline, normalize).replace(dash, normalize);
        let last = 0;
        for (let match of value.matchAll(label)) {
            if (match.index < last || foreign.test(value.slice(0, match.index))) continue;
            let first = true;
            while (match) {
                last = match.index + match[0].length;
                const key = match[1].replace(/[‐‑–—−－]/g, '-').replaceAll('．', '.');
                yield {at:match.index, start:last - match[1].length, end:last, key, first};
                first = false;
                more.lastIndex = last;
                match = more.exec(value);
            }
        }
    }

    function lineEnd(text, pos) {
        const next = text.indexOf('\n', pos);
        return next < 0 ? text.length : next;
    }

    function scan(text) {
        const masked = mask(text);
        const spans = [], anchors = [], captions = new Set(), images = [], refs = [];
        const ordered = [], printed = new Map(), ranges = [];
        for (const match of text.matchAll(image)) {
            const start = match.index, end = start + match[0].length;
            if (!masked.startsWith('![', start)) continue;
            const standalone = !text.slice(text.lastIndexOf('\n', start - 1) + 1, start).trim() &&
                !text.slice(end, lineEnd(text, end)).trim();
            images.push({start, end, standalone, keys:[]});
            const name = match[2].split('/').at(-1);
            if (Object.hasOwn(registry, name)) {
                if (!registry[name][1].length) {
                    const keys = registry[name][2];
                    images.at(-1).keys.push(...keys);
                    ordered.push([start, keys]);
                    continue;
                }
                const keys = registry[name][1].map(row => row[0]);
                ordered.push([start, keys]);
                printed.set(name, keys);
                keys.forEach(k => captions.add(k));
            }
        }
        let index = 0, previous, anchored, captionLine;
        for (const {at, start, end, key, first} of tokens(masked)) {
            while (index < images.length && images[index].end <= at) index++;
            const picture = images[index]?.start <= at ? images[index] : null;
            const lineStart = masked.lastIndexOf('\n', at - 1) + 1;
            const left = masked.slice(picture ? picture.start + 2 : lineStart, at);
            const right = masked.slice(end, lineEnd(masked, end));
            if (first) {
                const prior = images[index - 1];
                const follows = prior && prior.end <= lineStart && !masked.slice(prior.end, lineStart).trim();
                anchored = !!picture || captionLine === lineStart || (lead.test(left) &&
                    (tail.test(right) || follows || /^[–—]\d/.test(right)) && !verb.test(right));
                if (!picture && /^、\s*(?:图|圖)?\s*\d+\s*(?:的|为|中|表示|显示|展示)/.test(right)) anchored = false;
                if (anchored) captionLine = lineStart;
            }
            let keys = [key];
            if (!first && previous && range.test(masked.slice(previous.end, start)) &&
                    /^\d+$/.test(previous.key) && /^\d+$/.test(key)) {
                const lo = Number(previous.key), gap = Number(key) - lo;
                if (gap > 1 && gap <= 100) {
                    keys = Array.from({length:gap}, (_, i) => String(lo + i + 1));
                    if (!picture) ranges.push([at, [previous.key, ...keys]]);
                }
            }
            previous = {end, key};
            spans.push({start, end, key});
            if (anchored) {
                ordered.push([at, keys]);
                if (picture) picture.keys.push(...keys);
                else keys.forEach(k => captions.add(k));
            }
            if (!picture) refs.push(...keys);
        }
        if (images.length === 1 && !printed.size && !images[0].keys.length) ordered.push(...ranges);
        ordered.sort((a,b) => a[0] - b[0]).forEach(([,keys]) => anchors.push(...keys));
        return {spans, anchors, captions, images, refs, printed};
    }

    function number(entries) {
        // Collect in print order first so earlier prose can refer to later figures.
        const scopes = new Map(), fields = [];
        let next = 1;
        for (const view of entries) {
            if (typeof view.content === 'string') {
                view.content = view.content.replaceAll('表列为图14结构可能的组成部分', '表列为图中标号14所示结构可能的组成部分')
                    .replaceAll('上图 49–50 的发育过程中', '上图中标号 49–50 所示的发育过程中')
                    .replaceAll('在阶段 3 出现了花瓣原基', '在图 3 所示阶段出现了花瓣原基')
                    .replaceAll('图 6 所处阶段位于 3 和 4 之间', '图 6 所处阶段位于图 3 和图 4 之间')
                    .replaceAll('原刊图 2A，右图对应图 3A', '原刊图 2A，右图对应原刊图 3A')
                    .replaceAll('图1、2、3、4的参数改变后点击相应Show Chart', 'Chart 1、2、3、4 的参数改变后点击相应Show Chart');
            }
            if (!scopes.has(view.scope)) scopes.set(view.scope, {mapping:new Map(), declared:new Set(), refs:new Set(), candidates:[]});
            const {mapping, declared, refs, candidates} = scopes.get(view.scope);
            for (const field of ['title', 'material', 'content']) {
                const text = view[field];
                if (typeof text !== 'string' || !/[图圖]|fig|!\[/i.test(text)) continue;
                const part = scan(text);
                if (!part.spans.length && !part.images.length) continue;
                fields.push({view, field, text, part, mapping, declared});
                for (const key of part.anchors) declared.add(key);
                part.refs.forEach(k => refs.add(k));
                part.images.forEach(() => candidates.push(part));
            }
        }
        for (const {refs, candidates, declared} of scopes.values()) {
            if (candidates.length === 1 && !declared.size && refs.size === 1) candidates[0].refs = [...refs];
        }
        for (const {text, field, part, mapping, declared} of fields) {
            if (!part.spans.length && /!\[(?:图|圖)\s*[A-Za-z①-⑳]/.test(text)) part.refs = [];
            // A reference in prose can identify an unlabelled picture only
            // when no member of this group supplies the printed label.
            let order = part.anchors;
            if (part.images.length && (field !== 'title' || !part.anchors.length)) {
                const implicit = part.refs.filter(k => !declared.has(k) && !mapping.has(k));
                order = order.concat(implicit);
                if (!part.anchors.length && part.images.length === 1 && field !== 'title') {
                    part.images[0].keys = implicit;
                }
            }
            for (const key of order) if (!mapping.has(key)) mapping.set(key, String(next++));
        }
        for (const {view, field, text, part, mapping} of fields) {
            const edits = [];
            for (const [name, keys] of part.printed) {
                view._printed_labels ||= {};
                view._printed_labels[name] = keys.map(k => mapping.get(k));
            }
            for (const {start, end, key} of part.spans) {
                if (mapping.has(key)) edits.push({start, end, value:mapping.get(key)});
                else if (text[end] === '倍' && /^\d+$/.test(key) && mapping.has(key.slice(0,-1))) {
                    edits.push({start, end, value:mapping.get(key.slice(0,-1)) + '　' + key.at(-1)});
                }
            }
            // Image alt text disappears on paper. Supply a caption only for
            // standalone figures whose label would otherwise be hidden.
            for (const {end, standalone, keys} of part.images) {
                if (!standalone) continue;
                const labels = [...new Set(keys.filter(k => !part.captions.has(k) && mapping.has(k))
                    .map(k => mapping.get(k)))];
                if (!labels.length) continue;
                const caption = labels.length > 3 && labels.at(-1) - labels[0] === labels.length - 1
                    ? '图' + labels[0] + '～图' + labels.at(-1) : '图' + labels.join('、');
                edits.push({start:end, end, value:'\n\n' + caption});
            }
            // Each offset is relative to the untouched source, never a prior edit.
            let at = 0;
            const pieces = [];
            for (const {start, end, value} of edits.sort((a, b) => a.start - b.start)) {
                pieces.push(text.slice(at, start), value);
                at = end;
            }
            view[field] = pieces.join('') + text.slice(at);
        }
    }

    function images(html, view) {
        return html.replace(/(<img\b[^>]*?\ssrc=["'])\/static\/(?:test_)?uploads\/([\w.-]+)(?=["'])/gi,
            (full, prefix, name) => {
                const values = view._printed_labels[name];
                if (!values || !values.some((value,i) => value !== registry[name][1][i][0])) return full;
                return prefix + '/api/printed-figure/' + name + '/' + values.join(',');
            });
    }
    if (typeof window !== 'undefined') window.BioPaperFigures = {number, images};
    if (typeof module !== 'undefined') module.exports = {number, images};
})();
