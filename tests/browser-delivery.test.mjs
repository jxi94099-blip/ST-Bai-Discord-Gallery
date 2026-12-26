import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserDelivery, galleryImagePath, unboundWebhook } from '../browser-delivery.js';

const guild = '111111111111111111';
const channel = '222222222222222222';
const firstId = '333333333333333333';
const secondId = '444444444444444444';
const webhookId = '555555555555555555';
const webhookUrl = `https://discord.com/api/v10/webhooks/${webhookId}/${'fixture'.repeat(6)}`;
const first = `https://discord.com/channels/${guild}/${firstId}`;
const second = `https://discord.com/channels/${guild}/${secondId}`;

test('switching and detaching a post Webhook preserves the post, shared hooks and receipts', async () => {
    const values = new Map();
    const secondHook = '777777777777777777';
    const token = 'fixture'.repeat(6);
    const nextUrl = `https://discord.com/api/v10/webhooks/${secondHook}/${token}`;
    const sendUrls = [];
    const delivery = createBrowserDelivery({
        account: 'hooks', storage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
        fetchGallery: async () => new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z6D0HwAFRAIhkOgwuQAAAABJRU5ErkJggg==', 'base64')),
        async fetchDiscord(url, options) {
            if (!options.method) {
                return Response.json({ id: url === webhookUrl ? webhookId : secondHook, name: 'Fixture', guild_id: guild, channel_id: channel, type: 1 });
            }
            sendUrls.push(url);
            return Response.json({ id: '666666666666666666', channel_id: firstId });
        },
    });
    await delivery.saveWebhook({ webhookUrl });
    await delivery.saveWebhook({ webhookUrl: nextUrl });
    const fields = { label: '帖子 A', link: first, folder: '柏宝绘_测试' };
    const { selectedId } = await delivery.saveTarget({ ...fields, webhookId });
    await delivery.saveTarget({ label: '帖子 B', link: second, webhookId });
    await delivery.setRoleTarget({ role: '测试', targetId: selectedId });
    const send = { targetId: selectedId, threadId: firstId, folder: fields.folder, fileName: 'image.png' };
    assert.equal((await delivery.send(send)).status, 'sent');

    const unlinked = await delivery.saveTarget({ ...fields, id: selectedId, webhookId: unboundWebhook });
    assert.deepEqual(unlinked.targets.map(target => target.webhookId), ['', webhookId]);
    assert.deepEqual(unlinked.targets[0].roleNames, ['测试']);
    assert.equal(unlinked.targets[0].id, selectedId);
    assert.equal(unlinked.targets[0].folder, fields.folder);
    assert.deepEqual(unlinked.webhooks.map(hook => hook.id), [webhookId, secondHook]);
    await assert.rejects(delivery.send(send), { status: 400 });
    await assert.rejects(delivery.saveTarget({ label: '未配置的帖子', link: first, webhookId: unboundWebhook }), { status: 400 });
    assert.equal(sendUrls.length, 1);

    await delivery.saveTarget({ ...fields, id: selectedId, webhookId: secondHook });
    assert.equal((await delivery.send(send)).status, 'duplicate');
    assert.equal((await delivery.send({ ...send, resendUploaded: true })).status, 'sent');
    assert.deepEqual(sendUrls.map(url => url.split('?')[0]), [webhookUrl, nextUrl]);
});

test('browser reuses a named Webhook and identifies uploaded images per destination', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    const text = Buffer.from('parameters\0metadata-fixture');
    const chunk = Buffer.alloc(12 + text.length);
    chunk.writeUInt32BE(text.length);
    chunk.write('tEXt', 4);
    text.copy(chunk, 8);
    const decorated = Buffer.concat([original.subarray(0, 33), chunk, original.subarray(33)]);
    const image = { src: 'fixture', folder: '柏宝绘_测试', fileName: 'image.png' };
    const posts = [];
    let failure;
    const connect = () => createBrowserDelivery({
        account: 'fixture', storage, fetchGallery: async () => new Response(decorated),
        async fetchDiscord(url, options) {
            assert.equal(options.credentials, 'omit');
            if (url === webhookUrl) return Response.json({ id: webhookId, name: 'Discord name', guild_id: guild, channel_id: channel, type: 1 });
            const threadId = new URL(url).searchParams.get('thread_id');
            posts.push({ threadId, files: [...options.body.keys()].filter(key => key.startsWith('files')).length });
            assert.equal(options.method, 'POST');
            if (failure) return Response.json({}, { status: failure });
            return Response.json({ id: '666666666666666666', channel_id: threadId });
        },
    });
    const delivery = connect();
    let settings = await delivery.saveWebhook({ alias: '图库', webhookUrl });
    assert.equal(settings.webhooks[0].alias, '图库');
    assert.equal(settings.webhooks[0].token, undefined);
    await delivery.saveWebhook({ id: webhookId, alias: '画廊', webhookUrl: '' });
    settings = await delivery.importTargets({ webhookId, entries: [
        { label: '帖子 A', link: first, line: 1 },
        { link: first, line: 2 },
        { link: 'bad', line: 3 },
        { label: '帖子 B', link: second, line: 4 },
    ] });
    assert.equal(settings.added, 2);
    assert.equal(settings.duplicates, 1);
    assert.equal(settings.errors[0].line, 3);
    assert.equal(settings.webhooks[0].alias, '画廊');
    const [targetA, targetB] = settings.targets;
    assert.equal((await delivery.send({ ...image, targetId: targetA.id, threadId: firstId, stripMetadata: false })).status, 'sent');
    assert.equal((await delivery.send({ ...image, targetId: targetA.id, threadId: firstId, stripMetadata: true })).status, 'duplicate');

    const reopened = connect();
    assert.deepEqual([...((await reopened.findUploaded([{ image, target: targetA }])).uploaded)], ['fixture']);
    assert.equal((await reopened.findUploaded([{ image, target: targetB }])).uploaded.size, 0);
    assert.deepEqual(posts, [{ threadId: firstId, files: 1 }]);
    const body = { ...image, targetId: targetA.id, threadId: firstId, resendUploaded: true };
    failure = 400;
    await assert.rejects(reopened.send(body), { code: 'rejected' });
    assert.equal((await reopened.send({ ...body, resendUploaded: false })).status, 'duplicate');
    failure = 502;
    await assert.rejects(reopened.send(body), { code: 'pending' });
    assert.equal((await reopened.send({ ...body, resendUploaded: false })).status, 'duplicate');
    await assert.rejects(reopened.send(body), { code: 'pending-existing' });
    failure = undefined;
    assert.equal((await reopened.send({ ...body, retryPending: true })).status, 'sent');
    assert.equal((await reopened.send({ ...body, retryPending: true })).status, 'duplicate');
    const resend = await reopened.sendBatch({ ...body, images: [image, { ...image, fileName: 'copy.png' }] });
    assert.deepEqual(resend.results.map(result => result.status), ['sent', 'sent']);
    assert.deepEqual(posts.map(post => post.files), [1, 1, 1, 1, 2]);
    const secondBody = { ...image, targetId: targetB.id, threadId: targetB.threadId };
    const pendingItem = { image, target: targetB };
    failure = 502;
    await assert.rejects(reopened.send(secondBody), { code: 'pending' });
    assert.deepEqual([...(await reopened.findUploaded([pendingItem])).pending], ['fixture']);
    assert.deepEqual([...(await reopened.resolvePending([pendingItem], 'new'))], ['fixture']);
    assert.equal((await reopened.findUploaded([pendingItem])).unverified.size, 0);
    await assert.rejects(reopened.send(secondBody), { code: 'pending' });
    assert.deepEqual([...(await reopened.resolvePending([pendingItem], 'uploaded'))], ['fixture']);
    assert.deepEqual([...(await reopened.findUploaded([pendingItem])).uploaded], ['fixture']);
    const countAfterReview = posts.length;
    assert.deepEqual(await reopened.send(secondBody), { status: 'duplicate', link: second });
    assert.equal(posts.length, countAfterReview);
    assert.equal((await reopened.resolvePending([pendingItem], 'new')).size, 0);
    assert.equal((await reopened.findUploaded([{ image, target: targetA }])).uploaded.size, 1);
    await reopened.setRoleTarget({ role: 'Eddie', targetId: targetA.id });
    await reopened.setRoleTarget({ role: 'Harry', targetId: targetA.id });
    await reopened.setRoleTarget({ role: 'Eddie', targetId: targetB.id });
    await reopened.saveTarget({ id: targetA.id, label: '已更名', link: first, webhookId });
    assert.deepEqual((await connect().getSettings()).targets.map(target => target.roleNames), [['Harry'], ['Eddie']]);
    await reopened.setRoleTarget({ role: 'Eddie', targetId: '' });
    assert.deepEqual((await connect().getSettings()).targets.map(target => target.roleNames), [['Harry'], undefined]);
    await assert.rejects(reopened.deleteWebhook(webhookId), { status: 409 });
    await reopened.deleteTarget(targetA.id);
    await reopened.deleteTarget(targetB.id);
    assert.equal((await reopened.getSettings()).webhooks[0].alias, '画廊');
    assert.deepEqual((await reopened.deleteWebhook(webhookId)).webhooks, []);
});

test('new forum posts use the full title as the saved label and track first-post attachments', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    const title = '长标题'.repeat(30);
    const tag = '777777777777777777';
    const image = { src: 'fixture', folder: '柏宝绘_测试', fileName: '首楼 #1.png' };
    const payloads = [];
    let mode = 'ok';
    const connect = () => createBrowserDelivery({
        account: 'fixture', storage, fetchGallery: async () => new Response(original),
        async fetchDiscord(url, options) {
            if (url === webhookUrl) return Response.json({ id: webhookId, name: 'Discord name', guild_id: guild, channel_id: channel, type: 1 });
            assert.equal(url, webhookUrl + '?wait=true');
            assert.equal(options.method, 'POST');
            const payload = JSON.parse(options.body.get('payload_json'));
            const file = options.body.get('files[0]');
            assert.equal(file?.name, image.fileName);
            payloads.push(payload);
            if (mode === 'tag') return Response.json({ code: 40067 }, { status: 400 });
            if (mode === 'unknown') throw new TypeError('fixture connection dropped');
            return Response.json({ id: '666666666666666666', channel_id: firstId });
        },
    });
    const delivery = connect();
    await delivery.saveWebhook({ webhookUrl });
    const data = { webhookId, title, images: [image] };
    await assert.rejects(delivery.createPost({ webhookId, title }), { status: 400 });
    mode = 'tag';
    await assert.rejects(delivery.createPost(data), { status: 422, discordCode: 40067 });
    assert.equal((await delivery.getSettings()).targets.length, 0);
    mode = 'unknown';
    await assert.rejects(delivery.createPost({ ...data, tags: tag }), { code: 'post-pending' });
    const reopened = connect();
    mode = 'ok';
    await assert.rejects(reopened.createPost({ ...data, tags: tag }), { code: 'post-pending' });
    assert.equal(payloads.length, 2);
    const result = await reopened.createPost({ ...data, tags: tag, retryPending: true });
    assert.deepEqual(payloads[2], { thread_name: title, applied_tags: [tag], allowed_mentions: { parse: [] } });
    assert.equal(result.link, first);
    assert.equal(result.targets[0].label, title);
    assert.equal(result.targets[0].id, result.selectedId);
    assert.deepEqual([...(await reopened.findUploaded([{ image, target: result.targets[0] }])).uploaded], ['fixture']);
});

test('eligible gallery paths retain literal image names for deletion and reject external paths', () => {
    assert.equal(galleryImagePath('柏宝绘_测试', '首楼 #1.png', false), 'user/images/柏宝绘_测试/首楼 #1.png');
    assert.equal(galleryImagePath('柏宝绘_测试', '首楼 #1.png'), '/user/images/%E6%9F%8F%E5%AE%9D%E7%BB%98_%E6%B5%8B%E8%AF%95/%E9%A6%96%E6%A5%BC%20%231.png');
    for (const folder of ['柏宝绘_画师串', '柏宝绘_试/../test']) {
        assert.throws(() => galleryImagePath(folder, 'image.png', false), { status: 400 });
    }
    assert.equal(galleryImagePath('custom/output', 'image.png'), '/user/images/custom/output/image.png');
    assert.throws(() => galleryImagePath('柏宝绘_测试', '..\\image.png', false), { status: 400 });
});

test('reply timeouts explain the failure and only send again after an explicit retry', async () => {
    const values = new Map();
    const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lR0AAAAASUVORK5CYII=', 'base64');
    const messageId = '666666666666666666';
    let posts = 0;
    let reads = 0;
    let galleryReads = 0;
    const delivery = createBrowserDelivery({
        account: 'fixture', storage, fetchGallery: async () => { galleryReads++; return new Response(png); },
        async fetchDiscord(url, options) {
            if (url === webhookUrl) return Response.json({ id: webhookId, name: 'Discord name', guild_id: guild, channel_id: channel, type: 1 });
            if (options.method === 'POST') {
                posts++;
                if (posts === 1) throw new DOMException('test timeout', 'TimeoutError');
                return Response.json({ id: messageId });
            }
            assert.equal(url, `${webhookUrl}/messages/${messageId}?thread_id=${firstId}`);
            reads++;
            return Response.json({ id: messageId, channel_id: firstId });
        },
    });
    await delivery.saveWebhook({ webhookUrl });
    const { selectedId } = await delivery.saveTarget({ label: '回复测试', link: first, webhookId });
    const body = { folder: '柏宝绘_测试', fileName: 'image.png', targetId: selectedId, threadId: firstId };
    await assert.rejects(delivery.send(body), { code: 'pending', message: /上传超时/ });
    const settings = await delivery.getSettings();
    const items = [{ image: { ...body, src: 'fixture' }, target: settings.targets[0] }];
    const receiptState = await delivery.findUploaded(items, false, { pendingOnly: true });
    assert.deepEqual([...receiptState.pending], ['fixture']);
    assert.deepEqual([...receiptState.unverified], ['fixture']);
    await assert.rejects(delivery.send(body), { code: 'pending-existing', message: /本次已跳过/ });
    assert.equal(posts, 1);
    assert.equal((await delivery.send({ ...body, retryPending: true })).link, `${first}/${messageId}`);
    assert.equal(posts, 2);
    assert.equal(reads, 1);
    const before = galleryReads;
    assert.equal((await delivery.findUploaded(items, false, { pendingOnly: true })).pending.size, 0);
    assert.equal(galleryReads, before);
});

test('guided VPS role post imports the fresh cover receipt BEFORE publishing the new role binding', async () => {
    const values = new Map(), key='bai-discord/browser-v2/role-post-vps';
    const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
    storage.setItem(key+'/network','vps');
    storage.setItem(key,JSON.stringify({targets:[],webhooks:{[webhookId]:{id:webhookId,token:'fixture'.repeat(6),guildId:guild,channelId:channel}},receipts:{}}));
    const events=[], runtime={mode:'vps',revision:1,queueRevision:0,images:[],queues:[],excluded:[],protected:[],archiveRoutes:true};
    const hash='a'.repeat(64),rawHash='b'.repeat(64);
    let reject=false;
    const delivery=createBrowserDelivery({account:'role-post-vps',storage,checkAccount:async()=>{},
        fetchGallery:async()=>{throw Error('unexpected gallery read');},fetchDiscord:async()=>{throw Error('external request forbidden');},
        relayRequest:async(url,options)=>{
            if(url.endsWith('/library'))return runtime;
            const body=options.data;
            if(url.endsWith('/relay/inspect'))return {results:[{hash,rawHash,size:128}]};
            if(url.endsWith('/relay') && body.operation==='execute'){events.push('execute');return {status:200,body:{id:'666666666666666666',channel_id:firstId}};}
            if(url.endsWith('/library/receipts')){
                events.push('receipts');assert.deepEqual(Object.keys(body.receipts).sort(),[firstId+':'+hash,firstId+':'+rawHash].sort());
                if(reject)throw Error('fixture backend unavailable');return {imported:2};
            }
            if(url.endsWith('/library/runtime')){
                events.push('publish');assert.ok(body.targets.some(t=>t.roleNames?.includes('测试')));return runtime;
            }
            throw Error('unexpected route '+url);
        }
    });
    const data={role:'测试',title:'测试',webhookId,images:[{folder:'柏宝绘_测试',fileName:'cover.png'}]};
    const result=await delivery.createPost(data);
    assert.deepEqual(events,['execute','receipts','publish']);
    assert.deepEqual(result.targets[0].roleNames,['测试']);
    assert.equal(Object.keys(JSON.parse(storage.getItem(key)).receipts).length,2);
    await assert.rejects(delivery.createPost(data),{status:409});
    assert.equal(events.length,3);
    await assert.rejects(delivery.createPost({...data,role:'其他'}),{status:409});
    assert.equal(events.length,3);
    reject=true;
    // A successful external create with lost receipt-import acknowledgement
    // leaves no new role binding, exposes the confirmed link and keeps pending.
    await assert.rejects(delivery.createPost({...data,role:'别的',title:'别的',images:[{folder:'柏宝绘_别的',fileName:'cover.png'}]}),{code:'post-not-saved',createdConfirmed:true});
    assert.deepEqual(events,['execute','receipts','publish','execute','receipts']);
    assert.equal(JSON.parse(storage.getItem(key)).targets.length,1);
});

test('modern same-account proof skips full browser bytes; old responses and malformed rows keep original reads', async () => {
    const storage=new Map(), account='fixture-proof', key='bai-discord/browser-v2/'+account;
    const raw='a'.repeat(64), hash='b'.repeat(64), target={id:'target',threadId:firstId};
    const image={src:'/user/images/fixture/a.png',folder:'fixture',fileName:'a.png'};
    storage.set(key,JSON.stringify({targets:[target],webhooks:{},receipts:{[firstId+':'+hash]:{messageId:'666666666666666666'}}}));
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z6D0HwAFRAIhkOgwuQAAAABJRU5ErkJggg==','base64');
    let scenario='valid',reads=0,accountReads=0;
    const make=()=>createBrowserDelivery({account,profileProof:true,storage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
        fetchGallery:async()=>{reads++;return new Response(png);},checkAccount:async()=>{accountReads++;},
        relayRequest:async(url,options)=>{
            assert.equal(url,'/api/plugins/bai-discord/relay/inspect');
            assert.equal(options.data.proofAccount,account);assert.equal(options.data.stripMetadata,false);
            assert.equal(Object.hasOwn(options.data,'webhook'),false);
            if(scenario==='unauthorized')throw Object.assign(new Error('fixture auth'),{status:403});
            if(scenario==='old')return {results:[{hash,rawHash:raw,size:128}]};
            if(scenario==='wrong')return {proofAccount:'other',results:[{hash,rawHash:raw,size:128}]};
            if(scenario==='malformed')return {proofAccount:account,results:[{error:'fixture',httpStatus:415}]};
            return {proofAccount:account,results:[{hash,rawHash:raw,size:128}]};
        }
    });
    let client=make();
    assert.equal((await client.originalHashes([image])).get(image.src),raw);assert.equal(reads,0);
    assert.equal((await client.findUploaded([{image,target}])).uploaded.has(image.src),true);assert.equal(reads,0);
    scenario='malformed';assert.notEqual((await client.originalHashes([image])).get(image.src),raw);assert.equal(reads,1);
    scenario='old';client=make();assert.notEqual((await client.originalHashes([image])).get(image.src),raw);assert.equal(reads,2);
    scenario='wrong';client=make();await assert.rejects(client.originalHashes([image]),{status:403});assert.equal(reads,2);
    scenario='unauthorized';client=make();await assert.rejects(client.originalHashes([image]),{status:403});assert.equal(reads,2);
    assert.equal(accountReads,0); // the authenticated per-page account echo is itself the identity proof
});

test('compact guard freshly checks current VPS protection, never cached or accepted from another account',async()=>{
    const values=new Map([['bai-discord/browser-v2/fixture-guard/network','vps']]);
    const storage={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)};
    let state='ok',calls=0,full=0,revision=5,protectedList=['first'];
    const make=()=>createBrowserDelivery({account:'fixture-guard',profileProof:true,storage,checkAccount:async()=>{},
        relayRequest:async(url,options)=>{
            if(url.endsWith('/library')){
                full++;return {mode:'vps',revision,queueRevision:1,protected:protectedList,queues:[],excluded:[],images:[]};
            }
            calls++;assert.equal(options.data.proofAccount,'fixture-guard');
            if(state==='old')throw Object.assign(new Error('legacy'),{status:404});
            return {mode:state==='changed'?'browser':'vps',revision,queueRevision:1,
                proofAccount:state==='wrong'?'other':'fixture-guard',protected:protectedList};
        },
    });
    const client=make();
    assert.deepEqual([...await client.protectedForDelete()],['first']);
    protectedList=['new'];revision++;
    assert.deepEqual([...await client.protectedForDelete()],['new']);assert.equal(calls,2);assert.equal(full,0);
    revision=4;await assert.rejects(client.protectedForDelete(),{status:503});
    revision=7;state='changed';await assert.rejects(client.protectedForDelete(),{status:409});
    state='wrong';await assert.rejects(client.protectedForDelete(),{status:503});
    state='old';const old=make();assert.deepEqual([...await old.protectedForDelete()],['new']);assert.equal(full,1);
    await old.protectedForDelete();assert.equal(full,2);
});
