import test from 'node:test';
import assert from 'node:assert/strict';
import {viewIssueKeys} from '../scripts/view-issue-progress.mjs';
import {observeProgress} from '../scripts/agent-parallel.mjs';

const roles=['front','left','right','back','top'];
const complaint=(role,area,issue)=>({role,area,issue:'['+role+'] '+issue});

test('issue keys ignore box jitter, duplicate mentions, wording and suggested remedies',()=>{
  const a=complaint('left','missing_views','[box 0.4,0.1,0.6,0.3] [problem near-wing-missing] A panel is missing.');
  const b=complaint('left','missing_views','[problem near-wing-missing] 近侧翼板缺失。');
  const keys=viewIssueKeys([a],roles);
  assert.deepEqual(viewIssueKeys([b,a,{...a,fix:'Use the other camera.'}],roles),keys);
  assert.equal(keys.length,1);
  assert.doesNotMatch(keys[0],/panel|wing|box|missing/);
  assert.notDeepEqual(viewIssueKeys([{...a,role:'right'}],roles),keys);
  assert.deepEqual(viewIssueKeys([a],['top']),[]);
  const old=complaint('left','scale','[box 0.2,0.3,0.8,0.9] The tower is 20% too wide.');
  assert.deepEqual(viewIssueKeys([old],roles),
    viewIssueKeys([complaint('left','scale','Tower still 17% too wide')],roles));
});

test('a newly identified problem gets its own repair window even when only one direction fails each time',()=>{
  const mast=complaint('top','orientation','[box 0.46,0.19,0.64,0.33] Rear mast shown in elevation.');
  const panel=complaint('top','orientation','[box 0.32,0.32,0.61,0.44] Inclined panel shown at full height.');
  const wing=complaint('left','missing_views','[problem near-wing-missing] Near side wing missing.');
  const s={progress:{}};
  let i=0;
  const audit=repairs=>observeProgress(s,{stage:'whole_views',roles,kind:'audit_only',jobId:String(++i)},
    {advanced:false,hardVeto:true,repairs,fingerprint:'identical-pixels'}).stale;
  assert.deepEqual([[mast],[panel],[wing],[wing,wing],[panel,wing]].map(audit),[0,0,0,1,2]);
  assert.equal(audit([mast]),0);
});

test('the same missing corner in three reviews is one streak across different classifications',()=>{
  const s={progress:{}};
  const defects=[
    complaint('top','silhouette','[problem rear-corner-turret-missing] Rear corner is empty.'),
    complaint('top','alignment','[box 0.145,0.125,0.285,0.265] [problem rear-corner-turret-missing] Rear −X mount is absent.'),
    complaint('top','alignment','[problem rear-corner-turret-missing] Rear ring and barrels missing.'),
    complaint('top','alignment','[problem rear-tower-offset] Rear mast misplaced.'),
  ];
  const counts=defects.map((d,i)=>observeProgress(s,{stage:'whole_views',roles,kind:'audit_only',jobId:String(i)},
    {advanced:false,hardVeto:true,repairs:[d]}).stale);
  assert.deepEqual(counts,[0,1,2,0]);
});

for (const stage of ['whole_views','part_views']) {
  test(stage+' counts alternating defects independently while their direction remains rejected',()=>{
    const role=stage==='whole_views'?'top':'front';
    const panel=complaint(role,'orientation','[problem panel-tilt] Incorrect panel angle.');
    const mast=complaint(role,'orientation','[problem mast-elevation] Upright mast.');
    const wing=complaint('left','missing_views','[problem wing-missing] Missing side wing.');
    const s={progress:{},policy:{autoAdvance:true}};
    let id=0;
    const audit=repairs=>observeProgress(s,{stage,roles,kind:'audit_only',partId:stage==='part_views'?'turret':null,
      jobId:String(++id)},{hardVeto:!!repairs.length,advanced:!repairs.length,repairs,fingerprint:'same-pixels'});
    const counts=[[panel],[mast],[panel,panel],[mast],[panel]].map(repairs=>audit(repairs).stale);
    assert.deepEqual(counts,[0,0,1,1,2]);
    // Passing only this direction clears both issues, even if another view still fails.
    assert.equal(audit([wing]).stale,0);
    assert.equal(audit([panel,wing]).stale,1);
    assert.equal(audit([mast]).stale,0);
    assert.equal(audit([panel]).stale,1);
    assert.equal(audit([]).issueCounts,undefined);
    assert.equal(audit([panel]).stale,0);
  });
}
