// Run with node scripts/verify_auto_paper.cjs [path to a saved /api/bio/selection/pool response].
const assert = require('node:assert/strict');
const {allocate, draw} = require('../static/js/auto-paper.js');
const rule = (code,weight=1) => ({code,weight});
const everything = [rule('')];
const scopes = [rule('1'),rule('2')], levels = [rule('easy'),rule('hard')];
const pool = [{id:1,primary:'1.1.1',difficulty:'easy'}, {id:2,primary:'1.2.1',difficulty:'hard'},
    {id:3,primary:'2.1.1',difficulty:'easy'}, {id:4,primary:'10.1.1',difficulty:'hard'}];
assert.deepEqual(allocate(7,[1,2,3]),[1,2,4]);
assert.deepEqual(allocate(11,[1,1,1]),[4,4,3]);
assert.throws(()=>allocate(2,[0,0]));
assert.throws(()=>allocate(1.5,[1,1]));
assert.throws(()=>draw(pool,2,scopes,[]));
for (let i=0;i<250;i++) {
    const r=draw(pool,2,scopes,levels);
    assert.ok(r.complete);
    assert.deepEqual(r.items.map(q=>q.id),[2,3]);
    assert.deepEqual(r.byLevel.map(x=>x.actual),[1,1]);
    assert.deepEqual(r.byScope.map(x=>x.actual),[1,1]);
}
assert.equal(draw(pool,2,[rule('1.1')],everything).complete,false);
assert.equal(draw(pool,3,[rule('1')],everything).items.length,2);
assert.equal(draw([{id:5,primary:null},...pool],2,[rule('1')],everything).items.length,2);
assert.equal(draw(pool.concat(pool),5,everything,everything).items.length,4);
assert.equal(draw(pool,2,scopes,[rule('hard')]).complete,false);
const shared = pool.map((q,i) => ({...q, group: i<2 ? 1 : 2}));
assert.deepEqual(draw(shared,1,everything,everything).items,[]);
assert.equal(draw(shared.slice(1),2,[rule('1')],everything,shared).complete,false);
assert.equal(draw(shared,2,everything,[rule('easy')]).complete,false);
assert.equal(draw(shared,2,scopes,levels).complete,false);
assert.deepEqual(draw(shared,2,[rule('1')],levels).items.map(q=>q.id),[1,2]);
assert.equal(draw([...shared,{id:5}],3,everything,everything).items.length,3);
if (process.argv[2]) {
    const {items} = JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8'));
    assert.equal(new Set(items.map(q=>q.id)).size,items.length);
    const plan=draw(items,72,everything,[rule('easy',2),rule('medium',4),rule('hard',3),rule('expert')]);
    assert.ok(plan.complete);
    assert.equal(new Set(plan.items.map(q=>q.id)).size,72);
    assert.deepEqual(plan.byLevel.map(x=>x.actual),[14,29,22,7]);
    console.log('Full pool',items.length,'drawn',plan.items.length);
}
console.log('Automatic paper selection passed');
