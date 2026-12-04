import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importStarmapChatImages, importStarmapFiles } from '../starmap-gallery.js';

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
        folder: '角色', context, helper,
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
