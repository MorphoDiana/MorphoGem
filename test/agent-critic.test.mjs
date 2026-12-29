import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROOF_CODE_RE,
  STAGE_RUBRICS,
  stageRubric,
  generateProofCode,
  blindCriticPrompt,
  evaluateBlindCriticResponse,
} from '../scripts/agent-critic.mjs';

test('coloring V3 changes only rubric weights and requests orthographic checks when present', () => {
  assert.deepEqual(stageRubric('coloring', 3).weights, [0.30, 0.40, 0.30]);
  assert.deepEqual(stageRubric('coloring', 3).floors, {palette: 7, placement: 7, clean: 6});
  assert.deepEqual(STAGE_RUBRICS.coloring.weights, [0.50, 0.30, 0.20]);
  assert.equal(stageRubric('clay', 3), STAGE_RUBRICS.clay);
  const prompt = blindCriticPrompt('coloring', {protocol: 3, hasOrthoCloseups: true});
  assert.match(prompt, /"placement" \(40%\)/);
  assert.match(prompt, /orthographic.*seam close-ups.*grooves.*bleeding.*ghosting/);
  assert.match(prompt, /8-9.*close-up.*minor/);
  assert.match(prompt, /color bleeding.*severe misalignment.*large unpainted areas.*<=6.*major/);
  assert.doesNotMatch(blindCriticPrompt('coloring'), /seam close-ups/);
  const response = {proof: '012345', rubric: {palette: 9, placement: 8, clean: 8}, defects: [], summary: 'OK'};
  assert.equal(evaluateBlindCriticResponse('coloring', response.proof, response, {protocol: 3}).agentScore, 83);
  assert.equal(evaluateBlindCriticResponse('coloring', response.proof, response).agentScore, 85);
});

test('a deferred occlusion check re-examines attachment across renders without repeating the old verdict',()=>{
  const viewChecks=[{scope:'whole',role:'back',area:'occlusion',issue:'delete a turret'}];
  const prompt=blindCriticPrompt('clay',{viewChecks});
  assert.match(prompt,/follow the same feature.*separate near-side support.*confirmed duplicate.*major/);
  assert.doesNotMatch(prompt,/delete a turret/);
  assert.doesNotMatch(blindCriticPrompt('clay'),/separate near-side support/);
});

test('generates zero-padded 6-digit visual proof codes and never leaks expected proof or valid literal proof in prompt', () => {
  const prompt = blindCriticPrompt('clay', {partId: 'turret_left', sheetFile: 'critic_sheet.png'});
  assert.match(prompt, /"shape"/);
  assert.match(prompt, /"volume"/);
  assert.match(prompt, /"clean"/);
  assert.doesNotMatch(prompt, /042819/);
  assert.doesNotMatch(prompt, /"proof":"000000"/);
  const schemaLine = prompt.split('\n').find(l => l.startsWith('{"proof":'));
  assert.ok(schemaLine);
  for (let i = 0; i < 60; i++) {
    const code = generateProofCode();
    assert.match(code, PROOF_CODE_RE);
    assert.equal(code.length, 6);
    assert.notEqual(code, '000000');
    const copiedExample = evaluateBlindCriticResponse('clay', code, schemaLine);
    assert.equal(copiedExample.ok, false);
    assert.equal(copiedExample.proofVerified, false);
  }
});

test('verifies exact 6-digit string proof including leading zeros and rejects numeric or mismatched proof', () => {
  const valid = evaluateBlindCriticResponse('clay', '004281', JSON.stringify({
    proof: '004281',
    rubric: {shape: 9, volume: 9, clean: 10},
    defects: [],
    summary: 'Clean 3D turret with deep recessed barrels.',
  }));
  assert.equal(valid.ok, true);
  assert.equal(valid.proofVerified, true);
  assert.equal(valid.agentScore, 92);

  // Leading-zero stripped number (4281) or wrong code must fail proof verification
  for (const bad of [
    {proof: 4281, rubric: {shape: 9, volume: 9, clean: 9}},
    {proof: '4281', rubric: {shape: 9, volume: 9, clean: 9}},
    {proof: '004282', rubric: {shape: 9, volume: 9, clean: 9}},
  ]) {
    const res = evaluateBlindCriticResponse('clay', '004281', JSON.stringify(bad));
    assert.equal(res.ok, false);
    assert.equal(res.proofVerified, false);
    assert.equal(res.reason, 'proof_mismatch');
    assert.equal(res.agentScore, null);
  }
});

test('applies worst-part cap 10*(weakest+1) and stage-specific rubric/defect vetoes', () => {
  // Weighted = 10*(0.5*10 + 0.3*10 + 0.2*5) = 90, but weakest=5 caps score at 10*(5+1) = 60 and triggers clean<6 floor veto!
  const capped = evaluateBlindCriticResponse('coloring', '918273', '```json\n' + JSON.stringify({
    proof: '918273',
    rubric: {palette: 10, placement: 10, clean: 5},
    defects: [{severity: 'minor', area: 'rim', issue: 'white fringe', fix: 'shrink margin'}],
    summary: 'White bleed along outer silhouette.',
  }) + '\n```');
  assert.equal(capped.ok, true);
  assert.equal(capped.weightedScore, 90);
  assert.equal(capped.weakest, 5);
  assert.equal(capped.agentScore, 60);
  assert.equal(capped.rubricVeto, true);
  assert.deepEqual(capped.failedFloors, ['clean']);

  // Material major defect triggers majorDefectVeto even when rubric numbers are 8/8/8
  const major = evaluateBlindCriticResponse('material', '120045', JSON.stringify({
    proof: '120045',
    rubric: {response: 8, relief: 8, clean: 8},
    defects: [{severity: 'major', area: 'rear hull', issue: 'dead black blotch', fix: 'fix normal winding'}],
  }));
  assert.equal(major.ok, true);
  assert.equal(major.agentScore, 80);
  assert.equal(major.rubricVeto, false);
  assert.equal(major.majorDefectVeto, true);

  // P2-05: 9th defect is major after 8 minor defects -> must STILL trigger majorDefectVeto and keep major defect in top 8!
  const nineDefects = [
    ...Array.from({length: 8}, (_, i) => ({severity: 'minor', area: `panel_${i}`, issue: 'tiny scratch', fix: 'smooth'})),
    {severity: 'major', area: 'baseplate', issue: 'open hole', fix: 'cap bottom'},
  ];
  const overflowMajor = evaluateBlindCriticResponse('clay', '007700', JSON.stringify({
    proof: '007700',
    rubric: {shape: 9, volume: 9, clean: 8},
    defects: nineDefects,
  }));
  assert.equal(overflowMajor.ok, true);
  assert.equal(overflowMajor.majorDefectVeto, true);
  assert.equal(overflowMajor.defects.length, 8);
  assert.equal(overflowMajor.defects[0].severity, 'major');
  assert.equal(overflowMajor.defects[0].area, 'baseplate');

  // Whitespace-padded "critical " trims cleanly and triggers majorDefectVeto; unknown severity fails closed!
  const paddedCritical = evaluateBlindCriticResponse('clay', '010203', JSON.stringify({
    proof: '010203',
    rubric: {shape: 10, volume: 10, clean: 10},
    defects: [{severity: 'critical ', area: 'hull', issue: 'hole'}],
  }));
  assert.equal(paddedCritical.ok, true);
  assert.equal(paddedCritical.majorDefectVeto, true);

  const badSev = evaluateBlindCriticResponse('clay', '010203', JSON.stringify({
    proof: '010203',
    rubric: {shape: 10, volume: 10, clean: 10},
    defects: [{severity: 'severe_unknown', area: 'hull', issue: 'hole'}],
  }));
  assert.equal(badSev.ok, false);
  assert.equal(badSev.reason, 'invalid_defect_severity');

  // Missing severity on a defect object MUST also fail closed instead of silently becoming "minor"
  const missingSev = evaluateBlindCriticResponse('clay', '010203', JSON.stringify({
    proof: '010203',
    rubric: {shape: 10, volume: 10, clean: 10},
    defects: [{area: 'hull', issue: 'unclassified hole'}],
  }));
  assert.equal(missingSev.ok, false);
  assert.equal(missingSev.reason, 'invalid_defect_severity');
});
