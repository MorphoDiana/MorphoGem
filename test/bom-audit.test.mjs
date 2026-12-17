import test from 'node:test';
import assert from 'node:assert/strict';
import {auditBomParts} from '../public/bom-audit.mjs';

const part = {partId: 'tower', partName: 'Tower', mountBase: 'roof A', sourceBbox: [0.1, 0.2, 0.3, 0.8]};
const other = {...part, partId: 'tower_2', mountBase: 'roof B', sourceBbox: [0.7, 0.2, 0.9, 0.8]};

test('reject empty, invalid and duplicate normalized BOM entries with actionable errors', () => {
  for (const value of [null, [], {}, [null], [42]]) assert.equal(auditBomParts(value).passed, false);
  for (const [field, value] of Object.entries({partId: 'bad id', partName: '  ', surfaceType: 'unknown', viewCount: 5, symmetryX: 1})) {
    const result = auditBomParts([{...part, [field]: value}]);
    assert.equal(result.passed, false);
    assert.match(result.errors.join(), new RegExp(field));
  }
  assert.match(auditBomParts([part, {...other, partId: part.partId}]).errors.join(), /duplicate partId tower/);
});

test('missing legacy location metadata is not the same as malformed coordinates', () => {
  const legacy = auditBomParts([{partId: 'a', partName: '主体', sourceBbox: null, guideBboxes: null}]);
  assert.equal(legacy.passed, true);
  assert.match(legacy.warnings.join(), /mountBase.*coverage unknown/);
  for (const box of [[0, 0, 1], [0, 0, 1.2, 1], [0, NaN, 1, 1], [0, 1, 1, 1], [1, 0, 0, 1]]) {
    const result = auditBomParts([{...part, sourceBbox: box, guideBboxes: {top: box}}]);
    assert.match(result.errors.join(), /sourceBbox.*guideBboxes.top/);
  }
});

test('catch duplicate placement, allow layered, mirrored and depth-separated projections', () => {
  const clone = {...part, partId: 'copy', partName: ' tower ', sourceBbox: [0.101, 0.2, 0.3, 0.8]};
  assert.match(auditBomParts([part, clone]).errors.join(), /duplicate part name/);
  const layer = auditBomParts([part, {...clone, partName: '外壳'}]);
  assert.equal(layer.passed, true);
  assert.match(layer.warnings.join(), /conflict/);
  assert.equal(auditBomParts([part, {...clone, mountBase: 'roof B'}]).passed, true);
  const depth = auditBomParts([{...part, guideBboxes: {top: part.sourceBbox}}, {...clone, guideBboxes: {top: other.sourceBbox}}]);
  assert.equal(depth.passed, true);
  assert.doesNotMatch(depth.warnings.join(), /conflict/);
});

test('empty space warns; only an independent foreground point turns a gap into an error', () => {
  const parts = [other, part];
  const original = structuredClone(parts);
  const result = auditBomParts(parts);
  assert.equal(result.passed, true);
  assert.match(result.warnings.join(), /assembly gap/);
  assert.equal(auditBomParts(parts, {source: {visiblePoints: [[0.1, 0.2], [0.9, 0.8]]}}).passed, true);
  const gap = auditBomParts(parts, {source: {visiblePoints: [[0.5, 0.5]]}});
  assert.equal(gap.passed, false);
  assert.match(gap.errors.join(), /source: visible coverage gap/);
  assert.deepEqual(parts, original);
});

test('evidence is checked per projection, never against other views or the union envelope', () => {
  const parts = [{...part, guideBboxes: {top: other.sourceBbox}}];
  const point = {visiblePoints: [[0.8, 0.6]]};
  assert.equal(auditBomParts(parts, {guide: {top: point}}).passed, true);
  const result = auditBomParts(parts, {source: point, guide: {front: point, top: point}});
  assert.equal(result.errors.length, 2);
  assert.match(result.errors.join(), /source:.*front:/);
  for (const evidence of [{guide: {typo: point}}, {guide: {}}, {source: {}}, {source: {visiblePoints: []}}, {source: {visiblePoints: [[2, 0]]}}]) {
    assert.equal(auditBomParts(parts, evidence).passed, false);
  }
});
