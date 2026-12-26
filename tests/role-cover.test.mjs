import {test} from 'node:test';
import assert from 'node:assert/strict';
import {missingRolePosts} from '../role-routing.js';
const valid={folder:'柏宝绘_甲',fileName:'1.png',role:'甲',source:'bai'};
const other={folder:'out',fileName:'2.png',role:'甲',source:'custom'};
test('a guided role cover must pass the same folder and source checks as submission',()=>{
 for(const image of [other,{...valid,role:'乙'},{...valid,role:'未分配角色',folder:'柏宝绘_未分配角色'}]){
  const split=missingRolePosts([], [image]);
  assert.deepEqual(split.missing,[]);
  assert.deepEqual(split.unresolved,[image]);
 }
});
test('mixed sources keep every selection but only compatible covers appear in the picker',()=>{
 const split=missingRolePosts([], [other,valid]);
 assert.equal(split.missing.length,1);
 assert.deepEqual(split.missing[0].images,[other,valid]);
 assert.deepEqual(split.missing[0].covers,[valid]);
 assert.deepEqual(split.unresolved,[]);
});
test('an ambiguous folder match must not suggest creating an extra post',()=>{
 const targets=[{folder:'柏宝绘_甲'},{folder:'柏宝绘_甲'}];
 assert.deepEqual(missingRolePosts(targets,[valid]).missing,[]);
});
