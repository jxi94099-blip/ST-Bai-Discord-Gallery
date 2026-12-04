import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachedRole, matchingFolder, matchingTarget } from '../role-routing.js';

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
