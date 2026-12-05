import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installedImageSourceOptions } from '../image-sources.js';

test('only shows supported image sources installed for this account or shared globally', () => {
    const bai = { type: 'local', name: 'third-party/ST-BaiBai-Image-R3' };
    const star = { type: 'global', name: 'third-party/st-starmap-tools-main' };
    const other = { type: 'local', name: 'third-party/st-starmap-tools-unrelated' };
    assert.deepEqual(installedImageSourceOptions([other, { ...star, type: 'system' }]), []);
    assert.deepEqual(installedImageSourceOptions([bai, other]), [['bai', '柏宝绘']]);
    assert.deepEqual(installedImageSourceOptions([star, other]), [['starmap', '星航仪']]);
    assert.deepEqual(installedImageSourceOptions([star, bai, { ...star, type: 'local' }]), [
        ['bai', '柏宝绘'], ['starmap', '星航仪'],
    ]);
});
