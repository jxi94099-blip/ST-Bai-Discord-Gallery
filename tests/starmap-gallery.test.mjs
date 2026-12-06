import assert from 'node:assert/strict';
import { test } from 'node:test';
import { galleryImagePath } from '../browser-delivery.js';
import { isSameStarMapChat, isStarPortNotice, starMapChatIdentity, starMapReadNotice, starmapChatGallery } from '../starmap-gallery.js';

const image = index => `user/images/角色/illust_20261205_101402_${index}.png`;

test('uses StarMap’s own archive reader for active pictures without scanning previous versions', async () => {
    const current = { swipe_id: 1, extra: { starmap_illust: [{ imageUrl: image(0) }] },
        swipe_info: [{ extra: { starmap_illust: [{ imageUrl: image(0) }] } }, { extra: { starmap_illust: [
            { imageUrl: image(1), versions: [{ imageUrl: image(2) }] },
            { imageUrl: image(3) },
        ] } }] };
    const gallery = await starmapChatGallery({
        context: { chat: [current] },
        readGallery: async () => message => {
            assert.equal(message, current);
            return message.swipe_info[message.swipe_id].extra.starmap_illust;
        },
        renderedGallery: () => assert.fail('the archive reader is already available'),
    });
    assert.deepEqual(gallery.map(row => row.fileName), [image(1).split('/').at(-1), image(3).split('/').at(-1)]);
    for (const { folder, fileName, src } of gallery) assert.equal(src, galleryImagePath(folder, fileName));
});

test('only accepts readable local gallery paths from the mounted StarMap archive on other versions', async () => {
    const sources = [image(3), image(3), 'https://elsewhere.example/user/images/' + image(1),
        'data:image/png;base64,fixture', '/user/images/角色%2F别的角色/illust_20261205_101402_1.png'];
    const gallery = await starmapChatGallery({
        context: { chat: [{ extra: { starmap_illust: [{ imageUrl: image(0) }] } }] },
        readGallery: async () => null,
        renderedGallery: () => sources.map(src => ({ getAttribute: key => key === 'src' ? src : null })),
    });
    assert.deepEqual(gallery.map(row => row.fileName), [image(3).split('/').at(-1)]);
});

test('reads the StarPort public gallery without needing a compiled chunk or mounted popup', async () => {
    const refs = [
        { src: '/user/images/角色/illust_20261206_131500_123.png' },
        { src: 'https://example.com/user/images/c/illust_20261206_131501_456.png' },
        { imageUrl: 'user/images/角色/illust_20261206_131502_789.jpg' },
        { src: '/user/images/%2e%2e/illust_20261206_131503_1.png' },
    ];
    let inspected = false;
    const result = await starmapChatGallery({
        context: { chat: [] },
        bridge: { getChatGalleryImages() { return refs; } },
        onRead: () => { inspected = true; },
        readGallery: () => assert.fail('public interface should be preferred'),
        renderedGallery: () => assert.fail('closed gallery does not require DOM access'),
    });
    assert.equal(inspected, true);
    assert.deepEqual(result.map(image => image.fileName), ['illust_20261206_131502_789.jpg', 'illust_20261206_131500_123.png']);
});

test('an empty StarPort archive takes precedence over mounted images from another chat', async () => {
    const context = { chat: [] };
    const readGallery = () => assert.fail('an empty archive is a successful read');
    const renderedGallery = () => assert.fail('old rendered images should not be consulted');
    assert.deepEqual(await starmapChatGallery({
        context, readGallery, renderedGallery,
        bridge: { getChatGalleryImages() { return []; } },
    }), []);
});

test('recognizes only StarPort final-output notices for archive refresh', () => {
    const notice = { version: 1, sourceId: 'starmap-illust', images: [{ kind: 'generated-output' }] };
    assert.equal(isStarPortNotice(notice), true);
    assert.equal(isStarPortNotice({ ...notice, images: [{ kind: 'reference' }] }), false);
    assert.equal(isStarPortNotice({ ...notice, sourceId: 'other-plugin' }), false);
});

test('falls back to the public per-message reader when the archive bridge fails', async () => {
    const imageUrl = 'user/images/角色/illust_20261206_131501_456.png';
    const previous = 'user/images/角色/illust_20261206_131502_789.png';
    const context = { chatId: 'archive-a', chat: [{ active: [{ imageUrl, versions: [{ imageUrl: previous }] }] }] };
    let status;
    const images = await starmapChatGallery({
        context,
        onRead: result => { status = result; },
        bridge: {
            getChatGalleryImages() { throw new Error('bridge not ready'); },
            readMessageIllustrations(message) { return message.active; },
        },
        readGallery: () => assert.fail('public reader is available'),
    });
    assert.equal(starMapChatIdentity(context), 'archive-a');
    assert.equal(images.length, 1);
    assert.equal(images[0].fileName, 'illust_20261206_131501_456.png');
    assert.deepEqual(status, { available: true, returned: 1, local: 1 });
});

test('uses the image URL when a bridge record has an unusable src and reports a missing integration separately', async () => {
    const context = { chat: [] };
    let status;
    const images = await starmapChatGallery({
        context,
        bridge: { getChatGalleryImages: () => [{ src: 'blob:preview', imageUrl: '/user/images/角色/illust_20261206_131501_456.png' }] },
        onRead: result => { status = result; },
    });
    assert.equal(images.length, 1);
    assert.equal(starMapReadNotice(status), '');
    await starmapChatGallery({
        context, bridge: null, readGallery: async () => null, renderedGallery: () => [],
        onRead: result => { status = result; },
    });
    assert.match(starMapReadNotice(status), /接口尚未读取到/);
    assert.match(starMapReadNotice({ available: true, local: 0 }), /没有可收录/);
});

test('identical archive names on different roles or groups are distinct', () => {
    const chat = { chatId: 'story', characterId: 1 };
    assert.equal(isSameStarMapChat(chat, { ...chat }), true);
    assert.equal(isSameStarMapChat(chat, { ...chat, characterId: 2 }), false);
    assert.equal(isSameStarMapChat({ chatId: 'story', groupId: 'a' }, { chatId: 'story', groupId: 'b' }), false);
});
