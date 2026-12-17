import test from 'node:test';
import assert from 'node:assert/strict';
import {schedulerSettings, schedulerSettingsPatch} from '../public/scheduler-settings.mjs';

const defaults = {enabled:true, image:2, audit:2, blender:1, local:4, flow:1, adaptive:true, resume:true};

test('scheduler reads only nested settings and defaults damaged fields independently', () => {
  assert.deepEqual(schedulerSettings(), defaults);
  assert.deepEqual(schedulerSettings({enabled:false, image:5}), defaults);
  assert.deepEqual(schedulerSettings({scheduler:null}), defaults);
  const raw = {scheduler:{enabled:false, image:0, audit:'4', blender:3, flow:2, adaptive:0, resume:false, extra:true}};
  assert.deepEqual(schedulerSettings(raw), {...defaults, enabled:false, blender:3, resume:false});
});

test('scheduler patch preserves unmentioned values without modifying the original', () => {
  const current = Object.freeze({scheduler:Object.freeze({image:4, adaptive:false, resume:false}), bananaPath:'custom'});
  assert.deepEqual(schedulerSettingsPatch({imageProvider:'agy'}, current), {});
  assert.deepEqual(schedulerSettingsPatch({scheduler:{enabled:false, local:8}}, current), {
    scheduler:{...defaults, enabled:false, local:8, image:4, adaptive:false, resume:false},
  });
});

test('scheduler rejects malformed or unknown updates and requires boolean flags', () => {
  for (const scheduler of [null, [], 1, 'true', {unknown:1}, {enabled:1}, {resume:'false'}, {adaptive:null}]) {
    assert.throws(() => schedulerSettingsPatch({scheduler}), /scheduler/i);
  }
});

test('scheduler validates integer bounds, including fixed Flow concurrency', () => {
  for (const [key, max] of Object.entries({image:5, audit:5, blender:3, local:8, flow:1})) {
    for (const value of [1, max]) {
      assert.equal(schedulerSettingsPatch({scheduler:{[key]:value}}).scheduler[key], value);
    }
    for (const value of [0, max + 1, 1.5, '1', true, null]) {
      assert.throws(() => schedulerSettingsPatch({scheduler:{[key]:value}}), /Invalid scheduler/);
    }
  }
});
