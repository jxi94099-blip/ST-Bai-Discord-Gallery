import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageSourceLabel, installedImageSourceOptions } from '../image-sources.js';

test('only shows supported image sources installed for this account or shared globally', () => {
    const bai = { type: 'local', name: 'third-party/ST-BaiBai-Image-R3' };
    const star = { type: 'global', name: 'third-party/st-starmap-tools-main' };
    const other = { type: 'local', name: 'third-party/st-starmap-tools-unrelated' };
    assert.deepEqual(installedImageSourceOptions([other, { ...star, type: 'system' }]), []);
    assert.deepEqual(installedImageSourceOptions([bai, other]), [['bai', '柏宝绘']]);
    assert.deepEqual(installedImageSourceOptions([star, other]), [['starmap', '星绘']]);
    assert.deepEqual(installedImageSourceOptions([star, bai, { ...star, type: 'local' }]), [
        ['bai', '柏宝绘'], ['starmap', '星绘'],
    ]);
});

test('offers StarPaint under the existing StarMap source ID', () => {
    const starPort = { type: 'global', name: 'third-party/ST-Starport-main' };
    assert.deepEqual(installedImageSourceOptions([starPort]), [['starmap', '星绘']]);
});

test('legacy names from archive records cannot override the built-in display label', () => {
    assert.equal(imageSourceLabel('starmap', '星航仪'), '星绘');
    assert.equal(imageSourceLabel('starmap-illust', '星港 · 星绘'), '星绘');
    assert.equal(imageSourceLabel('other', '其他插件'), '其他插件');
});
