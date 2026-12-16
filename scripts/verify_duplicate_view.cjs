// Pair navigation and option alignment with isolated DOM and fixture responses.
'use strict';
const fs = require('node:fs'), assert = require('node:assert/strict'), vm = require('node:vm');
const source=fs.readFileSync(require.resolve('../static/js/bio.js'),'utf8');
const nodes = {};
class Element {
    constructor(tag) {this.children=[];this.label='';this.tag=tag;}
    append(...elements) {this.children.push(...elements);}
    add(child){this.append(child);}
    closest(){return null;}
    replaceChildren(...elements){this.children=elements;}
    set textContent(value){this.label=value;}
    get textContent(){return this.label+this.children.map(c=>c.textContent).join(' ');}
    setAttribute(name,value){this[name]=value;}
    addEventListener(name,fn){this['on'+name]=fn;}
    showModal(){this.open=true;}
    querySelector(){return this;}
    focus(){}
}
const marks=[];
const document={
    createElement:tag=>new Element(tag),getElementById:id=>nodes[id]??=new Element(),
    createDocumentFragment:()=>new Element(),createTextNode:text=>({textContent:text}),
    createTreeWalker:element=>{
        const list=[{data:element.textContent,parentElement:element,replaceWith:frag=>{
            for(const entry of frag.children) if(entry.tag==='mark') marks.push(entry.textContent);
        }}];
        return {nextNode:()=>list.pop()};
    },
    addEventListener(){}
};
const window={BioSources:{normalize:()=>({})},renderQuestionPreviewContent:(body,text,opts)=>{
    assert(opts.includeImages); body.textContent=text;
}};
const context={document,window,Option:Element,AbortController,NodeFilter:{SHOW_TEXT:4},console};
vm.runInNewContext(source.replace('window.BioBank = {','window.BioBank = {openDuplicates,comparisonParts,optionPermutation,'), context);
const {openDuplicates,comparisonParts,optionPermutation}=window.BioBank;
const stem='题干图 ![图](/static/uploads/q.png)';
const mtf=stem+'\n\n**A．** 甲\n\n**B．** 乙';
const choice=stem+'\n\\begin{choices}\n\\item 乙\n\\item 甲\n\\end{choices}';
const a=comparisonParts(mtf), b=comparisonParts(choice);
assert.equal(a.stem,stem);assert.equal(b.stem,stem);
assert.deepEqual([...optionPermutation(a.options,b.options)],[1,0]);
assert.equal(optionPermutation(['甲','甲'],['甲','甲']),null);
assert.equal(optionPermutation(['甲','乙'],['甲','丙']),null);
assert.equal(comparisonParts('A. 甲\nD. 乙').options.length,0);
const item={id:4,content:choice,source:'测试',original_number:32,source_year:2023,similarity:0.91,
            signals:['选项顺序有变化','答案或解析有差异'],classification:'probable'};
const data={current:{id:3,source:'当前来源',content:mtf},count:2,
    items:[item,{...item,id:5,content:mtf.replace('甲','甲乙').replace('题干图','题面图'),signals:[]}]};
context.fetch=async()=>({ok:true,json:async()=>data});
(async()=>{
    await openDuplicates({id:3,content:'摘要'});
    const [toolbar,comparison]=nodes.bioDuplicateResults.children;
    assert.equal(nodes.bioDuplicateStatus.textContent,'');
    for(const label of ['当前来源','2023 年','原题号 32','相似度 91%','A→B','答案或解析有差异',stem]){
        assert(comparison.textContent.includes(label),label);
    }
    const aligned=comparison.children[1].children;
    assert.match(aligned[5].textContent,/B.*甲/);
    comparison.children[0].children.at(-1).onclick();
    assert.match(comparison.children[1].children[5].textContent,/A.*乙/);
    toolbar.children[2].onclick();
    assert(toolbar.children[2].disabled);
    assert.deepEqual(marks,['干','面','乙']);
    toolbar.children[0].onclick();
    assert(toolbar.children[0].disabled);
    console.log('Duplicate review passed: labels, images, paired and source order, navigation, text differences.');
})().catch(e=>{console.error(e);process.exitCode=1;});
