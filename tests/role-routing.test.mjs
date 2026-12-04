import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachedRole, galleryRoles, gallerySource, matchingFolder, matchingRole, matchingRoleTarget, matchingTarget, roleName } from '../role-routing.js';

test('all images merge a role across sources while keeping distinct target bindings', () => {
    const bai = { source: 'bai', folder: '柏宝绘_Eddie', role: 'Eddie' };
    const star = { source: 'starmap', folder: 'Eddie', role: 'Eddie' };
    const all = galleryRoles([bai, star], 'all');
    assert.deepEqual([...all.keys()], ['Eddie']);
    assert.equal(matchingRole(all, 'eddie'), 'Eddie');
    assert.deepEqual([...galleryRoles([bai, star], 'starmap').get('Eddie').keys()], ['Eddie']);
    const first = { label: 'A', folder: bai.folder };
    assert.equal(matchingRoleTarget([first], all.get('Eddie')), first);
    assert.equal(matchingRoleTarget([first, { label: 'B', folder: star.folder }], all.get('Eddie')), null);
    const explicit = { label: '明确指定', roleNames: ['Eddie'] };
    assert.equal(matchingRoleTarget([first, explicit], all.get('Eddie')), explicit);
    assert.equal(matchingTarget([first, explicit], star.folder, 'starmap'), explicit);
});

test('recognizes saved 星航仪 files without mixing other images into the same gallery', () => {
    const starFile = 'illust_20261204_101402_7.webp';
    assert.equal(gallerySource('Eddie', starFile), 'starmap');
    assert.equal(gallerySource('Eddie', 'other.png'), '');
    assert.equal(gallerySource('Eddie', 'illust_preview.png'), '');
    assert.equal(gallerySource('柏宝绘_Eddie', 'other.png'), 'bai');
    assert.equal(gallerySource('柏宝绘_画师串', starFile), '');
    assert.equal(roleName('Eddie', 'starmap'), 'Eddie');
    assert.equal(matchingFolder(['Eddie'], 'eddie', 'starmap'), 'Eddie');
    const bound = { id: 'old', folder: '柏宝绘_Eddie' };
    assert.equal(matchingTarget([bound], 'Eddie', 'starmap'), bound);
    assert.equal(attachedRole([{folder: 'Eddie', source: 'starmap'}, {folder: '柏宝绘_Eddie', source: 'bai'}]), 'Eddie');
});

test('a chat matches an exact folder first and skips ambiguous normalized names', () => {
    assert.equal(matchingFolder(['柏宝绘_Eddie', '柏宝绘_Alex'], 'eddie'), '柏宝绘_Eddie');
    assert.equal(matchingFolder(['柏宝绘_Eddie', '柏宝绘_Ｅｄｄｉｅ'], 'Eddie'), '柏宝绘_Eddie');
    assert.equal(matchingFolder(['柏宝绘_Eddie', '柏宝绘_Ｅｄｄｉｅ'], 'eddie'), '');
    assert.equal(matchingFolder(['柏宝绘_Eddie'], ''), '');
});

test('selecting a role prefers its binding and otherwise requires a unique usable post label', () => {
    const named = { id: 'named', label: ' Eddie ', folder: '' };
    const bound = { id: 'bound', label: 'Gallery', folder: '柏宝绘_Eddie' };
    const assignedElsewhere = { id: 'other', label: 'Eddie', folder: '柏宝绘_Alex' };
    assert.equal(matchingTarget([named, bound], '柏宝绘_Eddie'), bound);
    assert.equal(matchingTarget([assignedElsewhere, named], '柏宝绘_Eddie'), named);
    assert.equal(matchingTarget([named, { ...named, id: 'duplicate' }], '柏宝绘_Eddie'), null);
    assert.equal(matchingTarget([assignedElsewhere], '柏宝绘_Eddie'), null);
});

test('the suggested title depends on the images that are actually attached', () => {
    const eddie = { folder: '柏宝绘_Eddie' };
    const alex = { folder: '柏宝绘_Alex' };
    assert.equal(attachedRole([]), '');
    assert.equal(attachedRole([eddie, eddie]), 'Eddie');
    assert.equal(attachedRole([eddie, alex]), '');
});
