import assert from 'node:assert/strict';
import { test } from 'node:test';
import { galleryImagePath } from '../browser-delivery.js';
import { starmapChatGallery } from '../starmap-gallery.js';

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
