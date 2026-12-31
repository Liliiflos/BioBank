// Run with node scripts/verify_saved_papers.cjs. Generated records only.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const ids = ['recordsWorkspaceSection', 'savedPapersListContainer', 'savedPaperSearch',
    'savedPaperType', 'savedPaperSort', 'savedPaperResultCount', 'paperQuestionStream'];
const elements = Object.fromEntries(ids.map(key=>[key,{value:''}]));
const document = {body:{dataset:{workspace:'dashboard'}}, addEventListener(){},
    getElementById:id=>elements[id], querySelectorAll:()=>[]};
const events = [], saved = new Map(), files = [];
const data = id=>({id,title:'Paper '+id, paper_type:'exam', question_count:1,
    questions:[{id,question:{id,question_type:'mtf'},score:2}]});
const reply = data=>({ok:true,json:async()=>({status:'success',data})});
const ui = {
    document, bindQuestionFilterPopover(){}, addEventListener(){},
    MathBankSafe:{escapeText:String}, Campus:{paperCode:String},
    BioPreferences:{setItem:(key,value)=>saved.set(key,JSON.parse(value))},
    BioAnalysis:{onExport:()=>events.push('duplicate')},
    showToast:(text,type)=>events.push([text,type]),
    confirm:()=>true, selectWorkspace:name=>{document.body.dataset.workspace=name;},
    showSaveFilePicker:async ({suggestedName})=>({
        createWritable:async()=>({write:async blob=>files.push([suggestedName,blob]),close:async()=>{}})
    }),
};
ui.window=ui;
vm.runInNewContext(readFileSync(require.resolve('../static/js/paper.js'),'utf8'),ui);
const store=ui.PaperStore;
async function main() {
    ui.fetch=async path=>reply(path==='/api/papers'?[data(1),data(2)]:data(Number(path.split('/').pop())));
    await ui.loadSavedPaper(1);
    assert.equal(store.activeWorkspace,'paper');
    assert.equal(store.filters.tab,'selected');
    assert.equal(saved.get('mathbank_paper_cart')[0].id,1);
    await ui.openSavedPapersModal();
    assert.equal(store.activeWorkspace,'records');
    elements.savedPaperSearch.value='Paper 2';
    ui.filterSavedPapers();
    assert.deepEqual([...ui.savedExportKeys()],['saved:2']);
    ui.resetSavedPaperFilters();
    assert.deepEqual([...ui.savedExportKeys()],['saved:2','saved:1']);
    ui.confirm=()=>false;
    await ui.loadSavedPaper(2);
    assert.equal(store.activeWorkspace,'records');
    assert.equal(store.cart[0].id,1);
    ui.confirm=()=>true;
    let resolve;
    ui.fetch=()=>new Promise(done=>{resolve=done;});
    const refresh = ui.openSavedPapersModal();
    ui.filterSavedPapers();
    assert.equal(ui.savedExportKeys().length,0);
    resolve(reply([data(2)]));
    await refresh;
    const stale=ui.loadSavedPaper(2);
    ui.selectWorkspace('bank');
    resolve(reply(data(2)));
    await stale;
    assert.equal(store.cart[0].id,1);
    assert.equal(store.activeWorkspace,'bank');
    ui.selectWorkspace('records');
    const prior=ui.loadSavedPaper(1), done=resolve;
    const latest=ui.loadSavedPaper(2);
    resolve(reply(data(2)));
    await latest;
    done(reply(data(1)));
    await prior;
    assert.equal(store.activeWorkspace,'paper');
    assert.equal(store.cart[0].id,2);
    assert.equal(store.meta.title,'Paper 2');
    ui.selectWorkspace('records');
    ui.fetch=async()=>reply({...data(1),questions:[{id:1,question:null}]});
    await ui.loadSavedPaper(1);
    assert.equal(store.cart[0].id,2);
    assert.equal(store.meta.title,'Paper 2');
    assert.equal(events.at(-1)[1],'error');
    const pdf={size:10};
    const originalCreate=ui.document.createElement;
    const option={};
    ui.document.body={append(){}};
    ui.document.createElement=(name)=>name==='dialog'?{
        setAttribute(){},querySelector:()=>option,remove(){},
        showModal(){option.checked=true;this.returnValue='export';this.onclose();}
    }:originalCreate(name);
    ui.fetch=async (url,options)=>{
        if(url==='/api/papers/2')return reply(data(2));
        assert.equal(url,'/api/paper/export/pdf');
        assert.equal(JSON.parse(options.body).questions[0].id,2);
        assert.equal(JSON.parse(options.body).include_explanations,true);
        assert.equal(JSON.parse(options.body).include_answers,false);
        return {ok:true,headers:{get:()=> 'application/zip'},blob:async()=>pdf};
    };
    await Promise.all([ui.quickExportPaperPdf(2),ui.quickExportPaperPdf(2)]);
    assert.deepEqual(files,[['Paper 2_试题与答案_PDF.zip',pdf]]);
    assert.equal(events.includes('duplicate'),false);
    assert.equal(events.at(-1)[1],'success');
    console.log('Saved paper filters, navigation, confirmation, races, malformed rows and PDF download passed.');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
