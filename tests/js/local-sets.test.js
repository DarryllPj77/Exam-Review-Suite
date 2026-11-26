const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const local = require('../../js/core/local-sets.js');
const core = require('../../js/core/learning.js');
const code = require('../../js/core/code.js');
function fixture() {
    const values = new Map(); let uid = 1;
    const storage = { getItem: k => values.get(k) || null, setItem: (k,v) => values.set(k,v) };
    const options = { storage, userId: () => uid, core: () => core, code: () => code, now: () => '2026-11-26T04:00:00.000Z' };
    const store = local.create(options);
    const saved = store.save({title:'Imported <script>data</script>',source:{type:'manual-import'},questions:[
        {text:'Two plus two?',choices:{A:'3',B:'4'},answer:['B'],maxSelections:1},
        {text:'Predict output',code:'print(4)',challenge:'output',expectedOutput:'4',choices:{A:'4',B:'3'},answer:['A']},
    ]});
    const network = async () => { throw Error('Unexpected network request'); };
    async function request(path,body,method=body?'POST':'GET') {
        const response=await store.request('https://quizer.example'+path,{method,body:body&&JSON.stringify(body)},network);
        const data=await response.json(); assert.equal(response.status,200,JSON.stringify(data)); return data;
    }
    return {store,saved,values,storage,options,request,setUser:value=>{uid=value;}};
}
test('imports survive reload, have stable question IDs, and are isolated by user',()=>{
    const f=fixture(), reloaded=local.create(f.options);
    assert.equal(reloaded.get(f.saved.id).questions[0].id,f.saved.questions[0].id);
    f.store.setActive(f.saved.id); assert.equal(reloaded.activeId(),f.saved.id);
    f.setUser(2); assert.deepEqual(reloaded.list(),[]); assert.equal(reloaded.get(f.saved.id),null);
    f.setUser(null); assert.throws(()=>reloaded.list(),/Sign in/);
    f.setUser(1); assert.equal(reloaded.list().length,1);
});
test('blocked, full, and malformed storage fail explicitly without uploading',()=>{
    const f=fixture(); f.storage.setItem=()=>{throw Error('quota');};
    assert.throws(()=>f.store.save({...f.saved,title:'Not persisted'}),/full or blocked/);
    assert.equal(f.store.get(f.saved.id).title,f.saved.title);
    f.values.set('quizer:local-sets:v1:u1','broken');assert.throws(()=>f.store.save(f.saved),/damaged/);
});
test('local question loads, study sessions, flashcards and attempts never call network',async()=>{
    const f=fixture(),sid=f.saved.id,q=f.saved.questions[0];
    assert.equal((await f.request('/api/sets/'+sid)).set.id,sid);
    await f.request(`/api/study-sessions/${sid}/flashcards`,{state:{index:1}},'PUT');
    assert.deepEqual((await f.request(`/api/study-sessions/${sid}/flashcards`)).state,{index:1});
    await f.request(`/api/progress/${sid}/flashcards/${q.id}`,{status:'know'},'PUT');
    await f.request(`/api/progress/${sid}/attempts`,{attempts:[{questionId:q.id,mode:'exam',outcome:'incorrect',clientAttemptId:'same'}]});
    await f.request(`/api/progress/${sid}/attempts`,{attempts:[{questionId:q.id,mode:'exam',outcome:'incorrect',clientAttemptId:'same'}]});
    assert.equal((await f.request(`/api/progress/${sid}/attempts`)).attempts.length,1);
    assert.equal((await f.request(`/api/progress/${sid}`)).progress[0].flashcard.status,'know');
    await f.request(`/api/study-sessions/${sid}/flashcards`,undefined,'DELETE');
    assert.equal((await f.request(`/api/study-sessions/${sid}/flashcards`)).state,null);
});
test('Learn mastery, code output, recall and mistakes work locally with idempotent answers',async()=>{
    const f=fixture(),sid=f.saved.id,q=f.saved.questions[0];
    const answer=(n,selected=['B'])=>f.request(`/api/learn/${sid}/${q.id}/answer`,{format:'choice',selected,clientAttemptId:'learn'+n});
    await answer(1);assert.equal((await answer(1)).duplicate,true);
    await answer(2);assert.equal((await answer(3)).stage,'mastered');
    assert.equal((await answer(4,['A'])).stage,'learning');
    assert.equal(f.store.overview().mistakes.items[0].open,true);
    await f.request(`/api/mistakes/${sid}/${q.id}/retry`,{selected:['B']});
    assert.equal((await f.request(`/api/mistakes/${sid}/${q.id}/retry`,{selected:['B']})).resolved,true);
    assert.equal((await f.request(`/api/code/${sid}/${f.saved.questions[1].id}/answer`,{format:'output',text:'4\r\n'})).outcome,'correct');
    assert.equal((await f.request(`/api/recall/${sid}/${q.id}/rate`,{rating:'partial',text:'4'})).autoMatched,true);
});
test('review schedules at local midnight and filtered views never query Neon',async()=>{
    const f=fixture(),sid=f.saved.id,q=f.saved.questions[0];
    await f.request(`/api/progress/${sid}/attempts`,{attempts:[{questionId:q.id,mode:'exam',outcome:'correct'}]});
    assert.equal((await f.request('/api/review/overview?setId='+sid)).counts.due,1);
    const r=await f.request(`/api/review/${sid}/${q.id}/answer`,{format:'choice',selected:['B']});
    assert.equal(r.intervalDays,1);const due=new Date(r.dueAt);assert.equal(due.getHours(),0);
    assert.equal((await f.request('/api/review/overview?setId='+sid)).counts.due,0);
    assert.equal((await f.request('/api/mistakes?setId='+sid)).items.length,0);
});
test('local practice and exam history, details, stats, and export never upload snapshots',async()=>{
    const f=fixture(),sid=f.saved.id;
    const body={setId:sid,mode:'Practice',score:100,total:1,correct:1,review:{questions:f.saved.questions},clientAttemptId:'practice1'};
    const r=await f.request('/api/history',body);assert.equal(r.entry.setTitle,f.saved.title);
    assert.equal((await f.request('/api/history',body)).duplicate,true);
    assert.deepEqual((await f.request('/api/history/'+r.entry.id)).entry.review,body.review);
    f.store.stats(sid,100);assert.equal(f.store.get(sid).stats.sessionsRun,1);
    assert.deepEqual(f.store.exportSet(sid).questions,f.saved.questions);
    f.store.remove(sid);assert.equal(f.store.get(sid),null);
});
test('cloud requests stay cloud; global history combines local and remote records without uploading',async()=>{
    const f=fixture(); await f.request('/api/history',{setId:f.saved.id,mode:'Exam',score:100,total:1,correct:1});
    let called=0;
    const network=async(url,opts)=>{called++;assert.equal(opts.method,'GET');return new Response(JSON.stringify({ok:true,history:[{id:99,date:'2026-11-25T00:00:00Z'}]}));};
    const response=await f.store.request('/api/history',{method:'GET'},network);
    assert.equal((await response.json()).history.length,2);assert.equal(called,1);
    const cloud=await f.store.request('/api/sets/qs_cloud',{method:'GET'},network);assert.equal(cloud.status,200);assert.equal(called,2);
});
test('real QSetStore imports, reloads, activates and deletes locally without set API writes',async()=>{
    const f=fixture(),calls=[];
    const source=fs.readFileSync(require.resolve('../../Cert.js'),'utf8');
    const begin=source.indexOf('const LocalSetStore ='),end=source.indexOf('const PROMPT_QUESTION_TYPE_CONFIG');
    const context={Quizer:{localSets:local,learning:core,code},currentUser:{id:1},localStorage:f.storage,console,URL,Response,Map,Date,Math,JSON,FormData,
        quizApiUrl:p=>p,fetch:async(url,opts)=>{calls.push([url,opts?.method||'GET']);return new Response(JSON.stringify(url==='/api/sets'?{ok:true,sets:[]}:{ok:true,activeId:null}));}};
    vm.createContext(context);vm.runInContext(source.slice(begin,end)+'\nglobalThis.store=QSetStore;',context);
    await context.store.bootstrap();calls.length=0;
    const saved=context.store.save({title:'Another import',source:{type:'manual-import'},questions:f.saved.questions});
    assert.equal(calls.length,0);assert.ok(await context.store.setActiveId(saved.id));
    context.store.reset();await context.store.bootstrap();assert.equal(context.store.getActiveId(),saved.id);
    assert.equal((await context.store.loadFull(saved.id)).title,'Another import');
    context.store.updateStats(saved.id,80);context.store.delete(saved.id);
    assert.ok(calls.every(([url,method])=>method==='GET'&&['/api/sets','/api/active-set'].includes(url)));
});
test('dashboard merges exact counts, notices in-flight local changes, and rejects switched accounts',async()=>{
    const f=fixture(),sid=f.saved.id,q=f.saved.questions[0];
    const cloud={ok:true,sets:[],continue:[],activity:[],practice:{recent:[],count:0},rules:{masteredStreak:3,retriesToResolve:2,matureDays:21},
        totals:{sets:0,questions:0,studied:0,graded:3,correct:1,accuracy:33,mastered:0,needsAttention:0,reviewDue:0}};
    let finish;
    const pending=f.store.request('/api/dashboard',{},()=>new Promise(resolve=>{finish=()=>resolve(new Response(JSON.stringify(cloud)));}));
    await f.request(`/api/learn/${sid}/${q.id}/answer`,{format:'choice',selected:['B']});
    finish();const result=await (await pending).json();
    assert.equal(result.totals.studied,1);assert.equal(result.totals.graded,4);assert.equal(result.totals.accuracy,50);
    assert.equal(result.sets[0].learn.familiar,1);
    const switched=f.store.request('/api/dashboard',{},()=>new Promise(resolve=>{finish=()=>resolve(new Response(JSON.stringify(cloud)));}));
    f.setUser(2);finish();assert.equal((await switched).status,401);
});
test('missing local IDs fail closed and writes in another tab are preserved',async()=>{
    const f=fixture(),tab=local.create(f.options);
    const second=tab.save({title:'Other tab',source:{type:'manual-import'},questions:f.saved.questions});
    f.store.stats(f.saved.id,80);assert.equal(tab.list().length,2);
    const response=await f.store.request('/api/sets/qs_local_missing',{},()=>{throw Error('must not upload');});
    assert.equal(response.status,400);
    f.store.remove(f.saved.id);assert.equal(tab.get(second.id).title,'Other tab');
});
