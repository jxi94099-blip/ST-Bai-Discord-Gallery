// Offline entry-point regression. jsdom@26 optional; all traffic is mocked.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const {JSDOM} = createRequire(import.meta.url)('jsdom');
const {window} = new JSDOM('<body><div id="extensionsMenu"></div></body>',{url:'https://tavern.example/',pretendToBeVisual:true});
const {document,localStorage}=window;
const NativeFormData=globalThis.FormData;
for(const key of ['window','document','location','localStorage','Event','Node','Option','MutationObserver','HTMLInputElement','HTMLSelectElement','Element','HTMLElement','FormData','requestAnimationFrame','cancelAnimationFrame','getComputedStyle'])globalThis[key]=window[key];
globalThis.FormData=class extends NativeFormData {constructor(...args){super();if(args.length)return new window.FormData(...args);}};
const interval=globalThis.setInterval;
globalThis.setInterval=(...args)=>interval(...args).unref();
window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
window.HTMLDialogElement.prototype.close=function(){this.open=false;this.dispatchEvent(new Event('close'));};
globalThis.SillyTavern={getContext:()=>({getRequestHeaders:()=>({}),chat:[]})};
const scenario=process.argv[2] ?? 'multi';
const action=name=>document.querySelector('[data-action="'+name+'"]');
const ref=name=>document.querySelector('[data-ref="'+name+'"]');
const dialog=name=>document.querySelector('[data-dialog="'+name+'"]');
const key='bai-discord/browser-v2/alice';
const hook='555555555555555555', guild='111111111111111111', channel='222222222222222222';
const existing={id:'old',label:'旧名',folder:'',roleNames:['甲'],guildId:guild,threadId:'333333333333333333',webhookId:hook};
const multi=scenario==='multi'||scenario==='cancel-second';
const roles=multi?['甲','乙','丙']:scenario==='unknown'?['未命名角色']:scenario==='existing'?['甲']:['乙'];
const withExisting=multi||scenario==='existing';
const conf=[];
window.confirm=message=>{conf.push(message);return scenario!=='decline';};
const targets=withExisting?[existing]:scenario==='ambiguous'?[{...existing,id:'a',roleNames:['乙']},{...existing,id:'b',roleNames:['乙']}]:[];
localStorage.setItem(key,JSON.stringify({targets,webhooks:{[hook]:{id:hook,name:'fixture',guildId:guild,channelId:channel,token:'fixture'.repeat(6)}},receipts:{}}));
let posts=[],replies=[],unknown=[],profile=0;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z6D0HwAFRAIhkOgwuQAAAABJRU5ErkJggg==','base64');
const png2=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=','base64');
const name=folder=>folder.replace('柏宝绘_','');
const filenames=role=>[role+'-1.png',role+'-2.png'];
const json=(body,status=200)=>Response.json(body,{status});

globalThis.fetch=async (url,options={})=>{
 if(url instanceof URL&&url.pathname.endsWith('/panel.html'))return new Response(await readFile(url));
 if(url==='/api/users/me'){profile++;return json({handle:'alice'});}
 if(url==='/api/images/folders')return json(roles.map(r=>'柏宝绘_'+r));
 if(url==='/api/images/list')return json(filenames(name(JSON.parse(options.body).folder)));
 if(url==='/api/extensions/discover')return json([]);
 if(String(url).startsWith('/api/plugins/bai-discord/')||String(url).startsWith('/user/files/'))return json({},404);
 if(String(url).startsWith('/user/images/')){
    // Include distinct harmless bytes outside cleaned metadata to distinguish the two fixtures.
    const part=decodeURIComponent(String(url)).split('/').at(-1);
    if(part.endsWith('-2.png'))return new Response(png2);
    return new Response(png);
 }
 if(String(url).startsWith('https://discord.com/api/v10/webhooks/')){
   const payload=JSON.parse(options.body.get('payload_json'));
   const files=[...options.body.entries()].filter(([k])=>k.startsWith('files')).map(([,f])=>f.name);
   if(payload.thread_name){
     posts.push({title:payload.thread_name,files});
     if(scenario==='reject'&&posts.length===1)return json({message:'fixture reject'},400);
     if(scenario==='pending'&&posts.length===1)throw Error('fixture lost acknowledgement');
     return json({id:String(700000000000000000n+BigInt(posts.length)),channel_id:String(800000000000000000n+BigInt(posts.length))});
   }
   replies.push({thread:new URL(url).searchParams.get('thread_id'),files});
   return json({id:'999999999999999999',channel_id:new URL(url).searchParams.get('thread_id')});
 }
 unknown.push(String(url));throw Error('unexpected URL');
};
async function until(fn,label){for(let i=0;i<400;i++){if(fn())return;await delay(10);}throw Error(label+': '+[...document.querySelectorAll('.bd-notice:not([hidden])')].map(e=>e.textContent).join('; '));}
const storage=()=>JSON.parse(localStorage.getItem(key));
const form=()=>ref('newPostForm');
const clickCreate=()=>form().dispatchEvent(new Event('submit',{cancelable:true}));
const cover=()=>decodeURIComponent(ref('newPostCover').value);
await import('../index.js');
await until(()=>document.querySelector('.bd-launch'),'mounted');document.querySelector('.bd-launch').click();
await until(()=>!action('select-all').disabled,'galleryReady');
ref('folders').value='';ref('folders').dispatchEvent(new Event('change'));
action('select-all').click();
await until(()=>ref('count').textContent.includes(String(roles.length*2)),'selected');
ref('targets').value='@role-distribution';
if(!ref('targets').value){
  const opt=[...ref('targets').options].find(o=>o.text.includes('按角色分发'));if(opt)ref('targets').value=opt.value;
}
ref('targets').dispatchEvent(new Event('change'));
assert.ok(ref('targets').value,'new roles can choose auto routing');
action('review').click();
if(scenario==='existing'){
 await until(()=>dialog('confirm').open,'existing routing');assert.equal(posts.length,0);assert.equal(conf.length,0);window.close();console.log('passed existing');process.exit(0);
}
if(scenario==='decline'||scenario==='unknown'||scenario==='ambiguous'){
 assert.equal(dialog('new-post').open,false);assert.equal(posts.length,0);assert.equal(ref('count').textContent,'已选 '+roles.length*2+' 张');window.close();console.log('passed',scenario);process.exit(0);
}
await until(()=>dialog('new-post').open,'guided');
assert.ok(conf[0].includes('乙'));const firstRole=form().elements.title.value;assert.ok(firstRole==='乙'||multi&&firstRole==='丙');assert.ok(cover().endsWith(firstRole+'-1.png'));
if(scenario==='cancel'){
 action('close-new-post').click();assert.equal(posts.length,0);assert.equal(ref('count').textContent,'已选 '+roles.length*2+' 张');window.close();console.log('passed',scenario);process.exit(0);
}
const selected=[...ref('newPostCover').options].find(o=>decodeURIComponent(o.value).endsWith(firstRole+'-2.png'));
ref('newPostCover').value=selected.value;ref('newPostCover').dispatchEvent(new Event('change'));
assert.ok([...ref('newPostCover').options].every(o=>decodeURIComponent(o.value).includes(firstRole)));
clickCreate();
if(scenario==='reject'||scenario==='pending'){
 await until(()=>ref('newPostStatus').dataset.tone==='warning','create fail');
 assert.equal(dialog('new-post').open,true);assert.equal(posts.length,1);assert.equal(storage().targets.length,0);assert.equal(ref('count').textContent,'已选 2 张');
 if(scenario==='pending'){
  clickCreate();await until(()=>ref('newPostStatus').dataset.tone==='warning','pending reject');assert.equal(posts.length,1);
 }
 window.close();console.log('passed',scenario);process.exit(0);
}
await until(()=>storage().targets.some(t=>t.roleNames?.includes(firstRole)),'first created');
assert.deepEqual(posts[0],{title:firstRole,files:[firstRole+'-2.png']});
if(multi){
 const nextRole=firstRole==='乙'?'丙':'乙';
 await until(()=>dialog('new-post').open&&form().elements.title.value===nextRole,'next role');
 assert.ok([...ref('newPostCover').options].every(o=>decodeURIComponent(o.value).includes(nextRole)));
 if(scenario==='cancel-second'){
  action('close-new-post').click();assert.equal(storage().targets.length,2);assert.equal(posts.length,1);assert.equal(ref('count').textContent,'已选 5 张');window.close();console.log('passed',scenario);process.exit(0);
 }
 clickCreate();await until(()=>storage().targets.some(t=>t.roleNames?.includes(nextRole)),'second created');
}
await until(()=>dialog('confirm').open,'resume upload review');
assert.equal(replies.length,0);assert.equal(posts.length,multi?2:1);
assert.equal(ref('count').textContent,'已选 '+(roles.length*2-posts.length)+' 张');
assert.ok(ref('confirmList').textContent.includes('乙'));
if(multi)assert.ok(ref('confirmList').textContent.includes('旧名')&&ref('confirmList').textContent.includes('丙'));
dialog('confirm').returnValue='cancel';dialog('confirm').close();
action('refresh').click();await until(()=>!action('select-all').disabled,'refresh');
ref('targets').value=[...ref('targets').options].find(o=>o.text.includes('按角色分发')).value;ref('targets').dispatchEvent(new Event('change'));action('review').click();
await until(()=>dialog('confirm').open,'review after refresh');
assert.equal(posts.length,multi?2:1);assert.equal(conf.length,1);
if(scenario==='success-send'||scenario==='multi'){
 // Re-select covers to prove receipt checking, then the platform must not
 // replay the first floors. Existing and new roles are routed independently.
 dialog('confirm').returnValue='cancel';dialog('confirm').close();
 action('select-all').click();action('review').click();
 await until(()=>dialog('confirm').open,'confirm selected again');
 dialog('confirm').returnValue='send';dialog('confirm').close();
 await until(()=>ref('count').textContent==='已选 0 张','dispatch complete');
 assert.equal(replies.length,multi?4:1); // two existing + one reply per new role
 assert.ok(replies.every(r=>r.files.length===1));
 const created=storage().targets.filter(t=>t.threadId!==existing.threadId);
 for(const t of created){
   const role=t.roleNames[0], attachment=posts.find(p=>p.title===role).files[0];
   const found=replies.find(r=>r.thread===t.threadId);
   assert.ok(found&&found.files[0]!==attachment&&found.files[0].startsWith(role));
 }
}else {dialog('confirm').returnValue='cancel';dialog('confirm').close();}
assert.deepEqual(unknown,[]);window.close();console.log('passed',scenario);
