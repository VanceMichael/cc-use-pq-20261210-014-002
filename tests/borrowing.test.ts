import assert from 'node:assert/strict';
import test from 'node:test';
import {packSheet} from '../src/sheet.js';
import type {Envelope} from '../src/desk/intake.js';
import type {Board} from '../src/desk/assembly.js';
import type {Tryout} from '../src/desk/trials.js';
import {
  borrowReport,ledgerRows,planBorrowing,promote,readPermit,rebindActions,
  type Permit,type RehearsalRecord,
} from '../src/desk/borrowing.js';
import {issueReceipt,issueRehearsalReceipt,reopenReceipt,review} from '../src/archive/kit-receipt.js';
import {exportShow} from '../src/archive/show-copy.js';
import {acceptDeliveries} from '../src/desk/intake.js';
import {assemblyPlan} from '../src/desk/assembly.js';

const panel=(edition:number):Board=>({edition,width:50,height:40,required:{A:[1,2],B:[11],C:[21]}});

/** One edition's full set of originals, with serials prefixed so old and new
 *  copies never collide in a single intake. */
function edition(edition:number, under:number, prefix:string, cX=18):Envelope[] {
  return [
    {serial:prefix+'base',claimedLayer:'A',claimedEdition:edition,raw:packSheet({edition,layer:'A',pieces:[
      {id:1,x:0,y:2,width:14,height:20,under:0},
      {id:2,x:18,y:2,width:15,height:19,under:0},
    ]})},
    {serial:prefix+'scenery',claimedLayer:'B',claimedEdition:edition,raw:packSheet({edition,layer:'B',pieces:[
      {id:11,x:8,y:6,width:15,height:12,under},
    ]})},
    {serial:prefix+'front',claimedLayer:'C',claimedEdition:edition,raw:packSheet({edition,layer:'C',pieces:[
      {id:21,x:cX,y:9,width:6,height:8,under:11},
    ]})},
  ];
}

function log(plan:ReturnType<typeof assemblyPlan>, participant='tester'):Tryout[] {
  const rows:Tryout[]=[];
  for(const place of plan.placements) {
    const common={participant,layer:place.layer,piece:place.id,fingerprint:place.origin};
    rows.push({...common,kind:'place',index:rows.length+1});
    rows.push({...common,kind:'review',index:rows.length+1});
  }
  return rows;
}

function permitOf(source:number, edition:number,
  rules:{layer:'A'|'B'|'C';serials:string[]}[]=[{layer:'B',serials:['old-scenery']}]):Permit {
  return {id:'permit-one',edition,participant:'tester',source,allow:rules};
}

const bySerial=(list:Envelope[],...serials:string[])=>list.filter(x=>serials.includes(x.serial));

test('借用许可只放行所列来源版与原件，旧版正式凭据可先单独签发',()=>{
  const old=edition(4,1,'old-');
  const oldProof=issueReceipt(panel(4),old,'tester',log(assemblyPlan(acceptDeliveries(old,4),panel(4))));
  const opened=reopenReceipt(oldProof);
  assert.equal(opened.kind,'display');
  assert.equal(opened.temporary,false);
  assert.deepEqual(opened.borrowed,[]);

  assert.throws(()=>readPermit({...permitOf(4,5),edition:4}),/版号无效|版号/);
  assert.throws(()=>readPermit({...permitOf(4,5),allow:[]}),/暂借范围/);
  assert.throws(()=>readPermit({...permitOf(4,5),allow:[{layer:'B',serials:['old-scenery']},
    {layer:'B',serials:['other']}]}),/重复/);
  assert.throws(()=>readPermit({...permitOf(4,5),allow:[{layer:'B',serials:['Bad']}]}),/编号/);
  assert.throws(()=>planBorrowing(panel(5),old,permitOf(4,5),'someone'),/不属于本次试贴员/);
  assert.throws(()=>planBorrowing(panel(4),old,permitOf(4,5),'tester'),/版号不一致/);
  assert.equal(opened.plan.placements.length,4);
});

test('新版只到部分原件时，按许可借上一版原件排练并逐件归类',()=>{
  const old=edition(4,1,'old-');
  const fresh=bySerial(edition(5,2,'new-'),'new-base');
  const permit=permitOf(4,5,[{layer:'B',serials:['old-scenery']},{layer:'C',serials:['old-front']}]);
  const view=planBorrowing(panel(5),[...fresh,...old],permit,'tester');
  assert.deepEqual(view.borrowed.map(row=>[row.layer,row.serial,row.edition]),
    [['B','old-scenery',4],['C','old-front',4]]);
  assert.deepEqual(view.categories.rehearsal.map(row=>[row.layer,row.piece,row.borrowed]),
    [['B',11,true],['C',21,true]]);
  assert.deepEqual(view.categories.rehearsal.map(row=>row.serial),['old-scenery','old-front']);
  assert.deepEqual(view.categories.display.map(row=>[row.layer,row.piece]),[['A',1],['A',2]]);
  assert.deepEqual(view.categories.retrial,[]);
  // Without an admitted new-edition B sheet there is nothing to compare the
  // borrowed support against, so no shift is claimed.
  assert.deepEqual(view.shifted,[]);
  assert.equal(view.approved,true);
});

test('借用后上层仍须等待重新试贴，来源原件摘要与实际借件均可回查',()=>{
  const old=edition(4,1,'old-');
  const fresh=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const view=planBorrowing(panel(5),[...fresh,...old],permitOf(4,5),'tester');
  assert.equal(view.approved,true);
  assert.deepEqual(view.categories.rehearsal.map(row=>[row.layer,row.piece]),[['B',11]]);
  assert.deepEqual(view.categories.display.map(row=>[row.layer,row.piece]),[['A',1],['A',2]]);
  assert.deepEqual(view.categories.retrial.map(row=>[row.layer,row.piece,row.reason]),
    [['C',21,'support-borrowed']]);
  assert.deepEqual(view.shifted,[]);
  const source=view.sources.find(row=>row.layer==='B'&&row.serial==='old-scenery');
  assert.equal(source?.borrowed,true);
  assert.match(source?.fingerprint??'',/^[0-9a-f]{64}$/);
  const report=borrowReport(panel(5),[...fresh,...old],permitOf(4,5),'tester');
  assert.deepEqual(report.borrowed,view.borrowed);
});

test('缺失、损坏、重名与标签不符的许可原件分别留痕',()=>{
  const old=edition(4,1,'old-');
  const fresh=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5,[{layer:'B',serials:['old-scenery','spare','broken','double','mislabel']}]);
  const broken={...old[1]!,serial:'broken',raw:Buffer.from(old[1]!.raw)};
  broken.raw[12]^=1;
  const doubleA={...old[1]!,serial:'double'};
  const doubleB={...old[1]!,serial:'double',raw:packSheet({edition:4,layer:'B',pieces:[
    {id:11,x:9,y:6,width:15,height:12,under:1}]})};
  const mislabel={...old[1]!,serial:'mislabel',claimedEdition:4,
    raw:packSheet({edition:4,layer:'C',pieces:[{id:21,x:30,y:9,width:6,height:8,under:11}]})};
  const view=planBorrowing(panel(5),[...fresh,...old,broken,doubleA,doubleB,mislabel],permit,'tester');
  assert.equal(view.borrowed.length,1);
  assert.equal(view.borrowed[0]?.serial,'old-scenery');
  assert.deepEqual(view.unavailable.map(row=>[row.serial,row.code]),[
    ['broken','damaged'],['double','ambiguous'],['mislabel','claim-mismatch'],['spare','absent'],
  ]);
});

function rehearsalOf(old:Envelope[], fresh:Envelope[], permit:Permit) {
  const inputs=[...fresh,...old];
  const view=planBorrowing(panel(5),inputs,permit,'tester');
  const actions=log(view.plan);
  const raw=issueRehearsalReceipt(panel(5),inputs,'tester',permit,actions);
  const opened=reopenReceipt(raw);
  const record:RehearsalRecord={edition:opened.plan.edition,participant:opened.participant,
    permit:opened.permit!,board:opened.board,intake:opened.intake,plan:opened.plan,
    borrowed:opened.borrowed,actions:opened.actions,receipt:opened.receipt};
  return {view,actions,raw,opened,record};
}

test('排练凭据独立复算，保留许可与实借原件，且本身不获得展示资格',()=>{
  const old=edition(4,1,'old-');
  const fresh=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {opened,raw}=rehearsalOf(old,fresh,permit);
  assert.equal(opened.kind,'rehearsal');
  assert.equal(opened.temporary,true);
  assert.deepEqual(opened.borrowed.map(row=>row.serial),['old-scenery']);
  assert.deepEqual(opened.permit?.allow,[{layer:'B',serials:['old-scenery']}]);
  assert.equal(opened.outcome.confirmed,true);
  assert.throws(()=>exportShow([{station:'school',receipt:raw,notes:[]}]),/未达到展示资格/);
  const noBorrow=[...fresh,...bySerial(edition(5,1,'old-'),'old-scenery')];
  assert.throws(()=>issueRehearsalReceipt(panel(5),noBorrow,'tester',permit,
    log(assemblyPlan(acceptDeliveries(noBorrow,5),panel(5)))),/没有实际借用/);
});

test('新版原件到齐且支撑未变时，临时结果才可转正式展示',()=>{
  const old=edition(4,1,'old-');
  const partial=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {record,actions}=rehearsalOf(old,partial,permit);

  const stillMissing=promote(record,partial);
  assert.equal(stillMissing.displayEligible,false);
  assert.deepEqual(stillMissing.retrial.filter(row=>row.layer==='B').map(row=>row.reason),
    ['official-not-arrived']);
  assert.deepEqual(stillMissing.evidence,[{layer:'B',borrowedSerial:'old-scenery',
    officialSerial:null,officialFingerprint:null,match:false}]);

  const arrived=edition(5,1,'new-');
  const good=promote(record,arrived);
  assert.equal(good.displayEligible,true);
  assert.deepEqual(good.qualified.filter(row=>row.layer==='B').map(row=>[row.layer,row.piece,row.serial]),
    [['B',11,'new-scenery']]);
  assert.deepEqual(good.retrial,[]);
  assert.equal(good.evidence[0]?.officialSerial,'new-scenery');
  assert.match(good.evidence[0]?.officialFingerprint??'',/^[0-9a-f]{64}$/);

  const official=assemblyPlan(acceptDeliveries(arrived,5),panel(5));
  const rebound=rebindActions(record,official);
  assert.deepEqual(rebound.map(row=>row.index),actions.map(row=>row.index));
  assert.equal(review(panel(5),arrived,'tester',rebound).outcome.confirmed,true);
});

test('新版支撑已换位时，借用结果只退回复检而不能转为展示',()=>{
  const old=edition(4,1,'old-');
  const partial=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {record}=rehearsalOf(old,partial,permit);
  const shifted=promote(record,edition(5,2,'new-'));
  assert.equal(shifted.displayEligible,false);
  assert.deepEqual(shifted.retrial.map(row=>[row.layer,row.piece,row.reason]),[
    ['B',11,'support-shifted'],['C',21,'support-shifted'],
  ]);
  assert.equal(shifted.evidence[0]?.match,false);
  assert.equal(shifted.qualified.some(row=>row.layer==='B'),false);
});

test('异地台账同时列出两版凭据的试贴位置与原件编号',()=>{
  const old=edition(4,1,'old-');
  const oldProof=issueReceipt(panel(4),old,'tester',log(assemblyPlan(acceptDeliveries(old,4),panel(4))));
  const partial=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {raw:rehearsalProof}=rehearsalOf(old,partial,permit);

  const first=reopenReceipt(oldProof);
  const second=reopenReceipt(rehearsalProof);
  const rows=ledgerRows([
    {edition:first.plan.edition,participant:first.participant,receipt:first.receipt,
      intake:first.intake,plan:first.plan,borrowed:first.borrowed,permit:first.permit,
      trial:first.outcome.accepted},
    {edition:second.plan.edition,participant:second.participant,receipt:second.receipt,
      intake:second.intake,plan:second.plan,borrowed:second.borrowed,permit:second.permit,
      trial:second.outcome.accepted},
  ]);
  assert.deepEqual(rows.map(row=>[row.edition,row.temporary,row.permit]),[
    [4,false,null],[5,true,'permit-one'],
  ]);
  assert.deepEqual(rows[0]?.positions.map(row=>[row.layer,row.piece,row.support,row.serial]),[
    ['A',1,0,'old-base'],['A',2,0,'old-base'],['B',11,1,'old-scenery'],['C',21,11,'old-front'],
  ]);
  assert.deepEqual(rows[1]?.positions.map(row=>[row.layer,row.piece,row.serial]),[
    ['A',1,'new-base'],['A',2,'new-base'],['B',11,'old-scenery'],['C',21,'new-front'],
  ]);
  assert.deepEqual(rows[1]?.trials.filter(row=>row.layer==='B').map(row=>row.serial),
    ['old-scenery','old-scenery']);
  assert.throws(()=>ledgerRows([]),/一至八份/);
});

test('旧版正式凭据在新接收端重开仍给出当时结果',()=>{
  const old=edition(4,1,'old-');
  const proof=issueReceipt(panel(4),old,'tester',log(assemblyPlan(acceptDeliveries(old,4),panel(4))));
  const reopened=reopenReceipt(proof);
  assert.equal(reopened.plan.edition,4);
  assert.equal(reopened.outcome.confirmed,true);
  assert.equal(reopened.outcome.accepted.length,8);
  assert.deepEqual(reopened.intake.selected.B?.serial,'old-scenery');
  assert.deepEqual(reopened.borrowed,[]);
  assert.equal(reopened.temporary,false);
});

test('同一层有多个许可原件时，选用能拼装的那件并登记其余备选',()=>{
  const old=edition(4,1,'old-');
  const fresh=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const wrong={...old[1]!,serial:'old-broken-support',
    raw:packSheet({edition:4,layer:'B',pieces:[{id:11,x:8,y:6,width:15,height:12,under:0}]})};
  const permit=permitOf(4,5,[{layer:'B',serials:['old-broken-support','old-scenery']}]);
  const view=planBorrowing(panel(5),[...fresh,wrong,old[1]!],permit,'tester');
  assert.equal(view.borrowed[0]?.serial,'old-scenery');
  assert.deepEqual(view.unavailable.map(row=>[row.serial,row.code]),
    [['old-broken-support','unused']]);
});

test('新版原件到货后，早先的排练凭据仍可独立回查原借用',()=>{
  const old=edition(4,1,'old-');
  const partial=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {raw,record}=rehearsalOf(old,partial,permit);
  const arrived=edition(5,1,'new-');

  // The rehearsal archive only holds what was borrowed at rehearsal time; it
  // still reopens and recomputes after the official sheet has arrived.
  const reopened=reopenReceipt(raw);
  assert.equal(reopened.outcome.confirmed,true);
  assert.deepEqual(reopened.borrowed.map(row=>[row.layer,row.serial,row.edition]),[['B','old-scenery',4]]);
  assert.deepEqual(reopened.intake.selected.B?.serial,'old-scenery');
  assert.equal(reopened.outcome.confirmed,true);

  // Promotion keeps that rehearsal id in the evidence trail.
  const verdict=promote(record,arrived);
  assert.equal(verdict.rehearsal,reopened.receipt);
  assert.equal(verdict.displayEligible,true);
});

test('正式展示资料只收新版合格凭据，排练凭据须先改为正式凭据',()=>{
  const old=edition(4,1,'old-');
  const partial=bySerial(edition(5,1,'new-'),'new-base','new-front');
  const permit=permitOf(4,5);
  const {raw:rehearsal,record}=rehearsalOf(old,partial,permit);
  const arrived=edition(5,1,'new-');
  assert.throws(()=>exportShow([{station:'school',receipt:rehearsal,notes:[]}]),/未达到展示资格/);

  const official=assemblyPlan(acceptDeliveries(arrived,5),panel(5));
  const actions=rebindActions(record,official);
  const approved=issueReceipt(panel(5),arrived,'tester',actions);
  const opened=reopenReceipt(approved);
  assert.equal(opened.kind,'display');
  assert.equal(opened.temporary,false);
  assert.deepEqual(opened.borrowed,[]);
  const notes=opened.outcome.accepted.filter(row=>row.kind==='review').map(row=>({
    id:'check-'+row.index,piece:row.piece,layer:row.layer,lotFingerprint:row.fingerprint,
    inspector:'staff',observation:'accept' as const,comment:'',checkedIndex:row.index,
  }));
  const archive=exportShow([{station:'school',receipt:approved,notes}]);
  assert.ok(archive.length>0);
});
