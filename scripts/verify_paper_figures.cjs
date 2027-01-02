// Run with node scripts/verify_paper_figures.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const figures = require('../static/js/paper-figures.js');

const img = (id, label = '曲线') => `![${label}](/static/uploads/${id}.png)`;
const plot = (id, caption, label) => `${img(id, label)}\n\n${caption}`;
const entry = (scope, content, extra = {}) => ({scope, content, ...extra});
function check(source, expected) {
    const batch = source.map(item => ({...item}));
    const refs = batch.slice();
    figures.number(batch);
    assert.deepEqual(batch, expected);
    refs.forEach((item, i) => assert.equal(batch[i], item, 'keep draft item identity'));
    const repeat = source.map(item => ({...item}));
    figures.number(repeat);
    assert.deepEqual(repeat, expected, 'each render starts from the current paper order');
}

const ctx = {window:{}};
vm.runInNewContext(fs.readFileSync(require.resolve('../static/js/paper-figures.js'),'utf8'), ctx);
assert.equal(typeof ctx.window.BioPaperFigures.number, 'function');
check([], []);
check([entry('only', '见图5。\n\n' + plot('a', '图5 光照'))],
      [entry('only', '见图1。\n\n' + plot('a', '图1 光照'))]);

// Resolve within each source scope, using figure order (even when references go backwards).
const first = entry('a', plot('a1', '图5 光照'));
const last = entry('b', plot('b1', '图5 曲线'));
check([
    first,
    entry('group', '比较图5和图1。\n\n' + plot('g2','图5 生长'),
        {title:'图1 所示实验', material:plot('g1','图1 处理')}),
    entry('group','根据图1和图5选择。\n\n**A.** 图5显示增长。'),
    last,
], [
    entry('a',plot('a1','图1 光照')),
    entry('group', '比较图3和图2。\n\n' + plot('g2','图3 生长'),
        {title:'图2 所示实验', material:plot('g1','图2 处理')}),
    entry('group','根据图2和图3选择。\n\n**A.** 图3显示增长。'),
    entry('b',plot('b1','图4 曲线')),
]);

// Old packages often put all display text in the Markdown alt.
check([entry('alt', '见图９及图11。' + '\n\n' + img('fig9','图９ 甲') + '\n\n' + img('fig11','图11 乙'))],
      [entry('alt', '见图1及图2。' + '\n\n' + plot('fig9','图1','图1 甲') + '\n\n' + plot('fig11','图2','图2 乙'))]);
check([entry('range', img('set','图8～图11') + '\n\n比较图8、10、11。')],
      [entry('range', plot('set','图1～图4','图1～图4') + '\n\n比较图1、3、4。')]);
check([entry('ref', '见图5A、图5B。' + '\n\n' + plot('combined','图5 两条曲线','图5'))],
      [entry('ref', '见图1A、图1B。' + '\n\n' + plot('combined','图1 两条曲线','图1'))]);

// Keep originals, topic references and non-paper numbers byte-for-byte.
const protectedText = '图①、图a，文献图5，教材图5，表5，第5题，图5年，图5%。\n' +
    '$图5$、\\(图5\\)、\x60图5\x60，[文献](https://example.com/图5)，https://example.com/图5\n\n';
const unrelated = {answer_markdown:'见图5',analysis:'图5',image_url:'图5.png'};
check([entry('locked', protectedText + plot('图5','图5 曲线') + '\n\n参见图5。', unrelated)],
      [entry('locked', protectedText + plot('图5','图1 曲线') + '\n\n参见图1。', unrelated)]);
check([entry('plain','只有图5引用。图①，图②。')], [entry('plain','只有图5引用。图①，图②。')]);

const multiple = (a,b) => '见 Fig. ' + b + '，以及圖' + a + '。' +
    '\n\n' + plot('x','图' + a + ' 枝叶') + '\n\n' + plot('y','Figure ' + b + ' Roots');
check([entry('labels',multiple('10-1','10-2'))],[entry('labels',multiple('1','2'))]);
check([entry('reuse','先看图8与图5。'),entry('reuse',plot('s','图5 甲\n图8 乙'))],
      [entry('reuse','先看图2与图1。'),entry('reuse',plot('s','图1 甲\n图2 乙'))]);
check([entry('inline','**A.** ' + img('a','图5') + '\n\n**B.** ' + img('b','图6'))],
      [entry('inline','**A.** ' + img('a','图1') + '\n\n**B.** ' + img('b','图2'))]);
check([entry('dash',img('set','图7–11') + '\n\n观察图8和图10。')],
      [entry('dash',plot('set','图1～图5','图1–5') + '\n\n观察图2和图4。')]);
check([entry('implicit','根据图8判断。\n\n' + img('legacy'))],
      [entry('implicit','根据图1判断。\n\n' + plot('legacy','图1'))]);
check([entry('crlf',img('legacy','图9') + '\r\n\r\n图9\r\n\r\n对照图９。')],
      [entry('crlf',img('legacy','图1') + '\r\n\r\n图1\r\n\r\n对照图1。')]);
const units = '原图2、原文图2、图2℃、图2 μm、图2nm、图2 mm。';
check([entry('units',plot('cells','图2 细胞') + '\n\n' + units)],
      [entry('units',plot('cells','图1 细胞') + '\n\n' + units)]);

// A cross-question reference must wait for the later caption.
check([
    entry('g','与图13比较。\n\n' + plot('a','图10 叶片')),
    entry('g',plot('b','图11 茎')),
    entry('g',plot('c','图12 根')),
    entry('g',plot('d','图13 细胞'))
], [
    entry('g','与图4比较。\n\n' + plot('a','图1 叶片')),
    entry('g',plot('b','图2 茎')),
    entry('g',plot('c','图3 根')),
    entry('g',plot('d','图4 细胞'))
]);
console.log('组卷预览图序、组内引用、分图、图注和原文保护通过');
