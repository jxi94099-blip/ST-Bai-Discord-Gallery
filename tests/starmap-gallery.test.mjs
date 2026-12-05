import assert from 'node:assert/strict';
import { test } from 'node:test';
import { galleryImagePath } from '../browser-delivery.js';
import { importStarmapChatImages, importStarmapFiles, starmapChatGallery } from '../starmap-gallery.js';

const first = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');
const second = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z6D0HwAFRAIhkOgwuQAAAABJRU5ErkJggg==', 'base64');
const inline = `data:image/png;base64,${first.toString('base64')}`;
const remote = 'https://images.example/second.png';
const blocked = 'https://images.example/blocked.png';

test('supplements missing StarMap images from the active chat and saved swipe versions', async () => {
    const local = 'user/images/角色/illust_20261204_101402_7.png';
    const context = { chat: [{ extra: { starmap_illust: [{ imageUrl: local }, { imageUrl: inline }] } }] };
    const helper = {
        getChatMessages(range, options) {
            assert.equal(range, '0-{{lastMessageId}}');
            assert.equal(options.include_swipes, true);
            return [{ message_id: 0, swipes_info: [{ extra: { starmap_illust: [
                { imageUrl: inline, versions: [{ imageUrl: remote }, { imageUrl: remote }] }, { imageUrl: blocked },
            ] } }] }];
        },
    };
    const saved = new Map();
    const reads = [];
    const importOptions = {
        folder: '角色', context, helper, knownPaths: new Set([galleryImagePath('角色', local.split('/').at(-1))]),
        async fetchImage(url, options) {
            assert.equal(options.credentials, 'omit');
            reads.push(url);
            if (url === inline) return new Response(first);
            if (url === remote) return new Response(second);
            assert.equal(url, blocked);
            throw new TypeError('CORS');
        },
        async request(path, { method, data }) {
            assert.equal(path, '/api/images/upload');
            assert.equal(method, 'POST');
            assert.equal(data.ch_name, '角色');
            assert.match(data.filename, /^illust_import_[a-f0-9]{64}$/);
            const fileName = `${data.filename}.${data.format}`;
            assert.ok(!saved.has(fileName));
            saved.set(fileName, Buffer.from(data.image, 'base64'));
            return { path: `user/images/角色/${fileName}` };
        },
    };
    assert.deepEqual(await importStarmapChatImages(importOptions), { added: 2, skipped: 0, failed: 1 });
    assert.deepEqual(reads, [inline, remote, blocked]);
    assert.deepEqual([...saved.values()], [first, second]);
    assert.deepEqual(await importStarmapChatImages({ ...importOptions, knownFiles: new Set(saved.keys()) }), { added: 0, skipped: 2, failed: 1 });
    const file = new File([second], 'saved-from-chat.png');
    assert.deepEqual(await importStarmapFiles([file], { ...importOptions, knownFiles: new Set(saved.keys()) }), { added: 0, skipped: 1, failed: 0 });
});

test('reads StarMap file locations from current chat and all saved image versions', async () => {
    const base = 'illust_20261205_101402_';
    const local = (directory, index) => `user/images/${directory ? directory + '/' : ''}${base}${index}.png`;
    const path = local('星航仪/角色 #1', 1);
    const root = local('', 2);
    const invalid = [local('星航仪/%2e%2e', 3), local('柏宝绘_画师串', 4), local('星航仪%2f角色', 5), remote];
    const context = { chat: [{
        extra: { starmap_illust: [{ imageUrl: path, versions: [...invalid.map(imageUrl => ({ imageUrl })), { imageUrl: root }] }] },
        swipe_info: [{ extra: { starmap_illust: [{ imageUrl: local('角色', 6) }] } }],
    }] };
    const helper = { getChatMessages: () => [{ message_id: 0, extra: {}, swipes_info: [] }] };
    const gallery = await starmapChatGallery({ context, helper });
    assert.deepEqual(gallery.map(image => [image.folder, image.fileName]), [
        ['星航仪/角色 #1', base + '1.png'], ['', base + '2.png'], ['角色', base + '6.png'],
    ]);
    for (const { folder, fileName, src } of gallery) assert.equal(src, galleryImagePath(folder, fileName));
    assert.throws(() => galleryImagePath('星航仪/../照片', base + '1.png'), { status: 400 });
});

test('supplements chat images with a different local filename using the current session', async () => {
    const context = { chat: [{ extra: { starmap_illust: [{ imageUrl: 'user/images/星航仪/角色/new-name.png' }] } }] };
    const result = await importStarmapChatImages({
        context, folder: '角色',
        async fetchImage(url, options) {
            assert.equal(url, '/user/images/%E6%98%9F%E8%88%AA%E4%BB%AA/%E8%A7%92%E8%89%B2/new-name.png');
            assert.equal(options.credentials, 'same-origin');
            return new Response(first);
        },
        async request(path, { data }) {
            assert.equal(path, '/api/images/upload');
            assert.equal(data.ch_name, '角色');
            return { path: `user/images/角色/${data.filename}.png` };
        },
    });
    assert.deepEqual(result, { added: 1, skipped: 0, failed: 0 });
});
