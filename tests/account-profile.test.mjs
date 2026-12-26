import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readAccountProfile} from '../account-profile.js';
import {connectBrowserDelivery} from '../browser-delivery.js';
test('fresh same-origin handle with original CSRF header, manual redirects and no cache',async t=>{
    t.mock.method(globalThis,'fetch',async (url,o)=>{
        assert.equal(url,'/api/users/me');assert.equal(o.method,'GET');assert.equal(o.credentials,'same-origin');
        assert.equal(o.cache,'no-store');assert.equal(o.redirect,'manual');assert.equal(o.headers.get('X-CSRF-Token'),'fixture-token');
        assert.equal(o.headers.get('Accept'),'application/json');return Response.json({handle:'fixture-user',avatar:'fixture'});
    });
    assert.deepEqual(await readAccountProfile({'X-CSRF-Token':'fixture-token'}),{handle:'fixture-user'});
});
test('opaque redirect rejected, never followed',async t=>{
    const f=t.mock.method(globalThis,'fetch',async()=>({type:'opaqueredirect',status:0}));
    await assert.rejects(readAccountProfile({}),{code:'gallery-account-redirect'});assert.equal(f.mock.callCount(),1);
});
test('caller cancellation prevents retry',async t=>{
    const c=new AbortController();const f=t.mock.method(globalThis,'fetch',async(_url,o)=>{c.abort();throw o.signal.reason;});
    await assert.rejects(readAccountProfile({}, {signal:c.signal}),{name:'AbortError'});assert.equal(f.mock.callCount(),1);
});
test('invalid identity is not a new legacy account',async t=>{
    const old=globalThis.SillyTavern, storage=new Map();
    globalThis.SillyTavern={getContext:()=>({accountStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}})};
    t.after(()=>{globalThis.SillyTavern=old;});
    for(const status of [200,401,403,500,undefined]){
        const error=Object.assign(new Error('fixture'),{status});
        await assert.rejects(connectBrowserDelivery(async()=>{throw error}),err=>err===error);assert.equal(storage.size,0);
    }
});
test('body interruption retries the GET; HTML/incorrect identity never accepted',async t=>{
    const read=t.mock.method(globalThis,'fetch',async()=>({ok:true,status:200,headers:new Headers({'content-type':'application/json'}),
        text:async()=>{if(read.mock.callCount()===1)throw TypeError('fixture body interrupted');return '{"handle":"fixture"}';}}));
    assert.deepEqual(await readAccountProfile({}),{handle:'fixture'});assert.equal(read.mock.callCount(),2);
    read.mock.mockImplementation(async()=>new Response('<html>fixture</html>',{headers:{'content-type':'text/html'}}));
    await assert.rejects(readAccountProfile({}),{code:'gallery-account-html'});
    read.mock.mockImplementation(async()=>Response.json({user:{handle:'fixture'}}));
    await assert.rejects(readAccountProfile({}),{code:'gallery-account-shape'});
});
