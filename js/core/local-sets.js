/* Browser-only imported sets. No fallback uploads: failed writes stay failed.
   Read fresh state per operation so tabs do not overwrite a cached snapshot. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.Quizer = Object.assign(root.Quizer || {}, { localSets: api });
})(typeof window !== 'undefined' ? window : null, function () {
    'use strict';
    const isLocal = id => typeof id === 'string' && id.startsWith('qs_local_');
    const copy = x => JSON.parse(JSON.stringify(x));
    function create(options) {
        const storage = options.storage;
        const now = options.now || (() => new Date().toISOString());
        const core = () => options.core();
        const key = () => {
            const uid = options.userId();
            if (uid == null) throw new Error('Sign in before using local question sets.');
            return 'quizer:local-sets:v1:u' + uid;
        };
        function read() {
            const raw = storage.getItem(key());
            if (!raw) return { version: 1, sets: {}, activeId: null, history: [] };
            let data;
            try { data = JSON.parse(raw); } catch (_) { throw new Error('Local question data is damaged. Restore your browser backup before importing again.'); }
            if (data.version !== 1 || !data.sets || Array.isArray(data.sets) || !Array.isArray(data.history)) throw new Error('Unsupported local question data.');
            return data;
        }
        function write(data) {
            try { storage.setItem(key(), JSON.stringify(data)); }
            catch (_) { throw new Error('Browser storage is full or blocked. Export a backup or free browser space, then try again. Nothing was uploaded.'); }
        }
        const list = () => Object.values(read().sets).map(x => copy(x.record));
        function save(record) {
            const data = read();
            const id = isLocal(record.id) ? record.id : 'qs_local_' + core().newClientId('set');
            const previous = data.sets[id];
            const saved = copy(Object.assign({}, record, {
                id, storage: 'local', ownerId: options.userId(),
                createdAt: previous ? previous.record.createdAt : now(), updatedAt: now(),
                questionCount: record.questions.length,
                questions: record.questions.map((q, i) => Object.assign({}, q, { id: previous && /^q_local_\d+$/.test(q.id) ? q.id : 'q_local_' + i })),
                stats: record.stats || { sessionsRun: 0, lastPlayedAt: null, bestScore: null, averageScore: null },
            }));
            data.sets[id] = Object.assign({ progress: {}, sessions: {}, attempts: [], responses: {} }, previous, { record: saved });
            write(data);
            return copy(saved);
        }
        function get(id) { const item = read().sets[id]; return item ? copy(item.record) : null; }
        function remove(id) {
            const data = read(); delete data.sets[id];
            if (data.activeId === id) data.activeId = null;
            write(data);
        }
        function setActive(id) { const data = read(); data.activeId = id || null; write(data); }
        function stats(id, score) {
            const data = read(), item = data.sets[id];
            if (!item) throw new Error('Local question set not found.');
            const s = item.record.stats, runs = s.sessionsRun || 0;
            s.sessionsRun = runs + 1; s.lastPlayedAt = now();
            s.bestScore = s.bestScore == null ? score : Math.max(s.bestScore, score);
            s.averageScore = Math.round(((s.averageScore || 0) * runs + score) / (runs + 1));
            write(data); return copy(item.record);
        }
        function progress(item, qid) {
            return item.progress[qid] || (item.progress[qid] = {
                questionId: qid, flashcard: { status: null },
                learn: { stage: 'new', streak: 0, correct: 0, incorrect: 0 }, recall: { rating: null },
                mistake: { open: false, retryStreak: 0 },
                review: { step: 0, intervalDays: 0, dueAt: null, lastReviewedAt: null, lastOutcome: null },
            });
        }
        function recordAttempt(item, attempt) {
            if (attempt.clientAttemptId && item.attempts.some(a => a.clientAttemptId === attempt.clientAttemptId)) return false;
            const p = progress(item, attempt.questionId), at = now();
            item.attempts.push(Object.assign({}, copy(attempt), { createdAt: at }));
            p.updatedAt = at;
            if (attempt.outcome === 'incorrect' && attempt.mode !== 'mistakes') {
                p.mistake.open = true; p.mistake.retryStreak = 0; p.mistake.updatedAt = at;
            }
            if (attempt.mode !== 'review') {
                if (!p.review.dueAt || attempt.outcome === 'incorrect') p.review.dueAt = at;
            }
            return true;
        }
        const date = at => { const d = new Date(at); return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'); };
        function addDays(days) { const d = new Date(now()); d.setHours(0,0,0,0); d.setDate(d.getDate()+days); return d.toISOString(); }
        function mistakes(data, filter) {
            const items = [], sets = [];
            for (const [sid, item] of Object.entries(data.sets)) {
                let open = 0;
                for (const p of Object.values(item.progress)) {
                    if (!p.mistake.updatedAt) continue;
                    if (p.mistake.open) open++;
                    if (filter && sid !== filter) continue;
                    const attempts = item.attempts.filter(a => a.questionId === p.questionId);
                    const wrong = attempts.filter(a => a.outcome === 'incorrect');
                    const retries = attempts.filter(a => a.mode === 'mistakes');
                    const question = item.record.questions.find(q => q.id === p.questionId);
                    if (!question) continue;
                    items.push({ setId: sid, setTitle: item.record.title, questionId: p.questionId, question,
                        open: p.mistake.open, retryStreak: p.mistake.retryStreak, needed: 2,
                        timesWrong: wrong.length, lastWrongAt: wrong.at(-1)?.createdAt, lastWrongMode: wrong.at(-1)?.mode,
                        reviewAttempts: retries.length, reviewCorrect: retries.filter(a => a.outcome === 'correct').length,
                        updatedAt: p.mistake.updatedAt });
                }
                sets.push({ setId: sid, title: item.record.title, open });
            }
            return { ok: true, needed: 2, items, sets, summary: { open: items.filter(i=>i.open).length,
                resolved: items.filter(i=>!i.open).length, unavailable: 0,
                reviewAttempts: items.reduce((n,i)=>n+i.reviewAttempts,0), reviewCorrect: items.reduce((n,i)=>n+i.reviewCorrect,0) } };
        }
        function review(data, filter) {
            const today = date(now()), dueItems = [], sets = [], upcoming = [], history = [];
            const counts = { due:0, dueToday:0, overdue:0, scheduled:0, reviewedToday:0, correctToday:0 };
            const mastery = { notStarted:0, learning:0, young:0, mature:0 };
            for (let n=1;n<=7;n++) upcoming.push({date:date(addDays(n)),count:0});
            for (let n=-13;n<=0;n++) history.push({date:date(addDays(n)),reviews:0,correct:0,partial:0,incorrect:0});
            for (const [sid,item] of Object.entries(data.sets)) {
                if (filter && sid!==filter) continue;
                let due=0;
                for (const q of item.record.questions) {
                    const r=item.progress[q.id]?.review;
                    if (!r?.dueAt) {mastery.notStarted++;continue;}
                    counts.scheduled++;
                    mastery[r.intervalDays>=21?'mature':r.intervalDays>=7?'young':'learning']++;
                    const day=date(r.dueAt);
                    if (day<=today) {
                        due++; counts.due++; counts[day<today?'overdue':'dueToday']++;
                        dueItems.push({setId:sid,setTitle:item.record.title,questionId:q.id,question:q,...r,overdue:day<today});
                    }
                    const next=upcoming.find(x=>x.date===day); if(next)next.count++;
                }
                sets.push({setId:sid,title:item.record.title,due});
                item.attempts.filter(a=>a.mode==='review').forEach(a=>{const h=history.find(x=>x.date===date(a.createdAt));if(h){h.reviews++;h[a.outcome]++;}});
            }
            counts.reviewedToday=history.at(-1).reviews; counts.correctToday=history.at(-1).correct;
            return {ok:true,today,counts,mastery,upcoming,history,dueItems,sets,intervalsDays:[1,3,7,14,30]};
        }
        function dashboard(data) {
            const sets=[], activity=[], recent=[], continuation=[];
            for(let n=-13;n<=0;n++)activity.push({date:date(addDays(n)),answers:0,graded:0,correct:0});
            for(const [sid,item] of Object.entries(data.sets)) {
                const ps=Object.values(item.progress), attempts=item.attempts;
                const graded=attempts.filter(a=>['correct','incorrect'].includes(a.outcome)&&!a.response?.selfAssessed);
                const correct=graded.filter(a=>a.outcome==='correct').length;
                const count=(kind,prop,value)=>ps.filter(p=>p[kind][prop]===value).length;
                const scheduled=ps.filter(p=>p.review.dueAt);
                const total=item.record.questions.length;
                sets.push({setId:sid,title:item.record.title,questions:total,addedAt:item.record.createdAt,lastStudiedAt:attempts.at(-1)?.createdAt||null,
                    answers:{studied:new Set(attempts.map(a=>a.questionId)).size,graded:graded.length,correct,accuracy:graded.length?Math.round(correct*100/graded.length):null},
                    flashcards:{know:count('flashcard','status','know'),learning:count('flashcard','status','learning'),unmarked:total-ps.filter(p=>p.flashcard.status).length},
                    learn:{mastered:count('learn','stage','mastered'),familiar:count('learn','stage','familiar'),learning:count('learn','stage','learning'),new:total-ps.filter(p=>p.learn.stage!=='new').length},
                    mistakes:{open:ps.filter(p=>p.mistake.open).length,resolved:ps.filter(p=>p.mistake.updatedAt&&!p.mistake.open).length},
                    review:{due:scheduled.filter(p=>date(p.review.dueAt)<=date(now())).length,scheduled:scheduled.length,mature:scheduled.filter(p=>p.review.intervalDays>=21).length}});
                attempts.forEach(a=>{const day=activity.find(x=>x.date===date(a.createdAt));if(day){day.answers++;if(['correct','incorrect'].includes(a.outcome)&&!a.response?.selfAssessed){day.graded++;if(a.outcome==='correct')day.correct++;}}});
                const modes=new Map();attempts.forEach(a=>modes.set(a.mode,a.createdAt));
                modes.forEach((at,mode)=>{if(!['exam','training'].includes(mode))continuation.push({setId:sid,setTitle:item.record.title,mode,at});});
            }
            data.history.filter(h=>h.mode==='Practice').forEach(h=>recent.push({...h,finishedAt:h.date,passPercent:h.config?.passPercent||70}));
            const sum=(kind,prop)=>sets.reduce((n,s)=>n+s[kind][prop],0),graded=sum('answers','graded'),correct=sum('answers','correct');
            return {ok:true,today:date(now()),sets,activity,continue:continuation.sort((a,b)=>b.at.localeCompare(a.at)).slice(0,8),
                practice:{recent:recent.reverse(),count:recent.length},rules:{masteredStreak:3,retriesToResolve:2,matureDays:21},
                totals:{sets:sets.length,questions:sets.reduce((n,s)=>n+s.questions,0),studied:sum('answers','studied'),graded,correct,accuracy:graded?Math.round(correct*100/graded):null,mastered:sum('learn','mastered'),needsAttention:sum('mistakes','open'),reviewDue:sum('review','due')}};
        }
        function localRequest(path, method, body, query) {
            const data=read(), parts=path.split('/').filter(Boolean), sid=parts.find(isLocal)||(isLocal(body.setId)?body.setId:null), item=sid&&data.sets[sid];
            if(sid&&!item)throw new Error('Local question set is unavailable in this browser/account.');
            const kind=parts[1]; let result={ok:true};
            if(kind==='sets')result={ok:true,set:item.record};
            else if(kind==='study-sessions') {
                const mode=parts[3]; if(method==='PUT')item.sessions[mode]=body.state;else if(method==='DELETE')delete item.sessions[mode];
                result.state=item.sessions[mode]||null;
            } else if(kind==='progress'&&parts.length===3)result.progress=Object.values(item.progress);
            else if(kind==='progress'&&parts[3]==='attempts') {
                if(method==='POST'){body.attempts.forEach(a=>recordAttempt(item,a));result.inserted=body.attempts.length;}
                else result.attempts=item.attempts.filter(a=>(!query.get('mode')||a.mode===query.get('mode'))&&(!query.get('questionId')||a.questionId===query.get('questionId'))).slice(-500).reverse();
            } else if(kind==='progress'&&parts[3]==='flashcards') {
                const p=progress(item,parts[4]);p.flashcard={status:body.status,updatedAt:now()};result.status=body.status;
            } else if(kind==='history') {
                if(method==='POST') {
                    const existing=body.clientAttemptId&&data.history.find(h=>h.clientAttemptId===body.clientAttemptId);
                    result.duplicate=!!existing;
                    result.entry=existing||{...body,id:'local_history_'+core().newClientId('h'),setTitle:body.setTitle||item.record.title,date:now(),hasDetails:!!body.review};
                    if(!existing)data.history.unshift(result.entry);
                } else if(parts[2]){result.entry=data.history.find(h=>h.id===parts[2]);if(!result.entry)throw new Error('Local history is unavailable.');}
                else if(method==='DELETE')data.history=[];
                else result.history=data.history;
            } else if(kind==='mistakes'&&parts[2]==='reset') {
                let closed=0;Object.entries(data.sets).forEach(([id,x])=>{if(body.setId&&body.setId!==id)return;Object.values(x.progress).forEach(p=>{if((!body.questionId||p.questionId===body.questionId)&&p.mistake.open){p.mistake.open=false;p.mistake.retryStreak=0;closed++;}});});result.closed=closed;
            } else if(['learn','recall','code','review','mistakes'].includes(kind)&&sid) {
                const q=item.record.questions.find(q=>q.id===parts[3]);if(!q)throw new Error('Local question not found.');
                const token=body.clientAttemptId;
                if(token&&item.responses[token])return copy({...item.responses[token],duplicate:true});
                const p=progress(item,q.id),previousStage=p.learn.stage;
                let outcome;
                if(kind==='recall'||body.format==='recall')outcome=body.rating;
                else if(body.format==='output') {
                    const actual=options.code().normalizeOutput(body.text||''),expected=options.code().normalizeOutput(options.code().expectedOutput(q)||'');
                    outcome=actual&&expected&&actual===expected?'correct':'incorrect';
                }
                else if(body.format==='written') {
                    const actual=core().normalizeText(body.text),expected=core().normalizeText(q.choices?.[core().normalizeAnswerList(q.answer)[0]]);
                    outcome=actual&&expected&&actual===expected?'correct':'incorrect';
                }
                else outcome=core().isCorrectAnswer(q,body.selected||[])?'correct':'incorrect';
                const correct=outcome==='correct';
                recordAttempt(item,{questionId:q.id,mode:kind,outcome,response:{...body,selfAssessed:kind==='recall'||body.format==='recall'},clientAttemptId:token});
                if(kind==='learn') {p.learn.streak=correct?p.learn.streak+1:0;p.learn.stage=correct?(p.learn.streak>=3?'mastered':'familiar'):'learning';p.learn[correct?'correct':'incorrect']++;p.learn.updatedAt=now();}
                if(kind==='recall')p.recall={rating:outcome,updatedAt:now()};
                if(kind==='mistakes') {p.mistake.retryStreak=correct?p.mistake.retryStreak+1:0;p.mistake.open=p.mistake.retryStreak<2;p.mistake.updatedAt=now();}
                if(kind==='review') {
                    const r=p.review,intervals=[1,3,7,14,30];
                    r.step=correct?r.step+1:outcome==='partial'?r.step:0;
                    r.intervalDays=correct?(intervals[r.step-1]||Math.min(180,Math.max(1,r.intervalDays)*2)):outcome==='partial'?(r.intervalDays||1):1;
                    r.dueAt=addDays(r.intervalDays);r.lastReviewedAt=now();r.lastOutcome=outcome;
                }
                result={ok:true,duplicate:false,correct,outcome,correctAnswer:core().normalizeAnswerList(q.answer),stage:p.learn.stage,previousStage,streak:kind==='mistakes'?p.mistake.retryStreak:p.learn.streak,masteredAt:3,acceptedText:(q.choices||{})[core().normalizeAnswerList(q.answer)[0]],rating:outcome,autoMatched:core().matchesAccepted(q,body.text),needed:2,open:p.mistake.open,resolved:!p.mistake.open,...p.review};
                if(token)item.responses[token]=result;
            } else throw new Error('Unsupported local study action.');
            if(method!=='GET')write(data);
            return copy(result);
        }
        function merge(a,b) {
            const out={...a};
            for(const [k,v]of Object.entries(b)) {
                if(Array.isArray(v)) {
                    if(['activity','upcoming','history'].includes(k)&&v.every(x=>x&&x.date)) {
                        const rows=new Map((a[k]||[]).map(x=>[x.date,{...x}]));
                        v.forEach(x=>{const prev=rows.get(x.date)||{date:x.date};Object.entries(x).forEach(([p,n])=>{if(typeof n==='number')prev[p]=(prev[p]||0)+n;});rows.set(x.date,prev);});out[k]=[...rows.values()].sort((x,y)=>x.date.localeCompare(y.date));
                    } else out[k]=[...(a[k]||[]),...v];
                } else if(v&&typeof v==='object')out[k]=merge(a[k]||{},v);
                else if(typeof v==='number'&&!['needed','retriesToResolve','masteredStreak','matureDays'].includes(k))out[k]=(a[k]||0)+v;
                else if(!(k in out))out[k]=v;
            }
            if(out.totals){const t=out.totals;const correct=(a.totals.correct??Math.round((a.totals.accuracy||0)*a.totals.graded/100))+(b.totals.correct||0);t.correct=correct;t.accuracy=t.graded?Math.round(correct*100/t.graded):null;}
            if(out.continue)out.continue.sort((x,y)=>y.at.localeCompare(x.at));
            if(out.practice?.recent)out.practice.recent.sort((x,y)=>x.finishedAt.localeCompare(y.finishedAt));
            if(out.intervalsDays)out.intervalsDays=a.intervalsDays||b.intervalsDays;
            return out;
        }
        async function request(url, opts, network) {
            const parsed=new URL(url,'http://local'),path=decodeURIComponent(parsed.pathname),method=opts?.method||'GET';
            const body=typeof opts?.body==='string'?JSON.parse(opts.body):opts?.body||{};
            const local=path.includes('qs_local_')||path.includes('/history/local_history_')||isLocal(body.setId);
            const response=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
            try {
                const filter=parsed.searchParams.get('setId');
                if(isLocal(filter)&&method==='GET'&&['/api/review/overview','/api/mistakes'].includes(path)) {
                    const data=read();
                    return response(path.includes('review')?review(data,filter):mistakes(data,filter));
                }
                if(local)return response(localRequest(path,method,body,parsed.searchParams));
                if(path==='/api/learning/config') {const r=await network(url,opts);return r;}
                const aggregate=method==='GET'&&['/api/history','/api/mistakes','/api/review/overview','/api/dashboard'].includes(path);
                const reset=method==='DELETE'&&path==='/api/history'||method==='POST'&&path==='/api/mistakes/reset'&&!body.setId;
                if(!aggregate&&!reset)return network(url,opts);
                // Global summaries combine cloud and local data; no local question content is sent.
                let data;
                try { data=read(); } catch (_) { return network(url,opts); }
                if(reset)localRequest(path,method,body,parsed.searchParams);
                const owner=options.userId();
                const r=await network(url,opts);
                if(owner!==options.userId())return response({ok:false,error:'Account changed. Reload this page.'},401);
                // Read again after the request so an answer saved while it was
                // in flight is included in the result.
                try { data=read(); } catch (_) { /* keep the readable snapshot */ }
                if(!aggregate||!r.ok)return r;
                const cloud=await r.json();
                const localData=path==='/api/history'?{history:data.history}:path==='/api/mistakes'?mistakes(data,filter):path==='/api/dashboard'?dashboard(data):review(data,filter);
                if(path==='/api/history')return response({...cloud,history:[...cloud.history,...data.history].sort((a,b)=>b.date.localeCompare(a.date))});
                return response(merge(cloud,localData));
            }catch(error){return response({ok:false,error:error.message},400);}
        }
        return {isLocal,list,save,get,remove,setActive,activeId:()=>read().activeId,stats,request,
            exportSet:id=>({title:get(id)?.title,questions:get(id)?.questions}),
            // Public for local-only overview composition and deterministic tests.
            overview:()=>({dashboard:dashboard(read()),review:review(read()),mistakes:mistakes(read())})};
    }
    return {create,isLocal};
});
