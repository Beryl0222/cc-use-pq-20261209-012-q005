import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {intake} from "../src/office/intake.js";
import {Workbench} from "../src/ride/ledger.js";
import {TableReader} from "../src/stream/table.js";
import {Bundles} from "../src/stream/bundle.js";
import {PassageBoard,material,validateMaterials} from "../src/network/passages.js";
import {reliefRequest,reliefReport,sealRelief,verifyRelief,passageView} from "../src/office/relief.js";
import {model,put,folder,pack,issue,board} from "./fixture.js";

const run=promisify(execFile);

const closeCross={id:"PM-CLOSE",split:"CrossRiver",edge:{from:"Hill",to:"Dock"},kind:"close",
  start:18,end:10080,dir:null,stepFree:false,note:"跨河捷径灯会中途封闭"} as const;
const accessStone={id:"PM-ACCESS",split:"StoneChannel",edge:{from:"Steps",to:"Ice"},kind:"access",
  start:0,end:10080,dir:null,stepFree:true,note:null} as const;
const onewayStone={id:"PM-ONEWAY",split:"StoneChannel",edge:{from:"Steps",to:"Ice"},kind:"oneway",
  start:28,end:42,dir:{from:"Steps",to:"Ice"},stepFree:false,note:null} as const;

const passRows=(ids:string[]=[]):(string|number)[][]=>[
  ["pass","PM-CLOSE","CrossRiver","Hill","Dock","close",18,10080,"-","-",0],
  ["pass","PM-ACCESS","StoneChannel","Steps","Ice","access",0,10080,"-","-",1],
  ["pass","PM-ONEWAY","StoneChannel","Steps","Ice","oneway",28,42,"Steps","Ice",0]
].filter(row=>ids.length===0||ids.includes(String(row[1])));

function receive(input:Buffer,target=new Workbench(model())){
  const reader=new TableReader();
  const batches=new Bundles(part=>target.submit(part));
  reader.push(input,row=>batches.row(row));
  reader.finish();
  batches.finish(reader.offset);
  return target;
}

function alphaTape(){
  return Buffer.concat([
    pack("Desk1","Desk",1,[issue("Alpha",2,1,1,55)]),
    pack("North1","NorthCar",1,[board("Alpha","Shuttle","Gate",10,1)])
  ]);
}

test("不同切分的封闭与解除按切分合并，互不覆盖",()=>{
  const boardA=new PassageBoard([
    material({id:"C1",split:"Cross",edge:{from:"Hill",to:"Dock"},kind:"close",start:18,end:10080,dir:null,stepFree:false,note:null}),
    material({id:"O1",split:"Other",edge:{from:"Steps",to:"Ice"},kind:"open",start:0,end:10080,dir:null,stepFree:false,note:null})
  ]);
  const cross=boardA.state("Cross",30);
  const other=boardA.state("Other",30);
  assert.equal(cross.closed,true);
  assert.equal(other.closed,false);
  assert.equal(other.lifted,true);
  assert.equal(cross.materials.length,1);
  assert.equal(other.materials.length,1);
  // 同一切分的解除在其窗口内覆盖封闭，但不影响另一切分
  const boardB=new PassageBoard([
    material({id:"C2",split:"X",edge:{from:"Hill",to:"Dock"},kind:"close",start:18,end:60,dir:null,stepFree:false,note:null}),
    material({id:"L2",split:"X",edge:{from:"Hill",to:"Dock"},kind:"open",start:40,end:10080,dir:null,stepFree:false,note:null}),
    material({id:"C3",split:"Y",edge:{from:"Steps",to:"Ice"},kind:"close",start:0,end:10080,dir:null,stepFree:false,note:null})
  ]);
  assert.equal(boardB.state("X",30).closed,true);
  assert.equal(boardB.state("X",45).closed,false);
  assert.equal(boardB.state("Y",45).closed,true);
  // 单向时段与方向判定
  const one=new PassageBoard([material({id:"W1",split:"Stone",edge:{from:"Steps",to:"Ice"},kind:"oneway",
    start:28,end:42,dir:{from:"Steps",to:"Ice"},stepFree:false,note:null})]);
  assert.equal(one.allows({from:"Steps",to:"Ice"},30,{want:{from:"Steps",to:"Ice"}}).ok,true);
  const against=one.allows({from:"Steps",to:"Ice"},30,{want:{from:"Ice",to:"Steps"}});
  assert.equal(against.ok,false);
  assert.ok(against.reasons.includes("direction_blocked"));
  assert.equal(one.allows({from:"Steps",to:"Ice"},27,{want:{from:"Ice",to:"Steps"}}).ok,true);
  // 无障碍材料与基础通道条件合取
  const acc=new PassageBoard([material({id:"A1",split:"Stone",edge:{from:"Steps",to:"Ice"},kind:"access",
    start:0,end:10080,dir:null,stepFree:true,note:null})]);
  const base=model().catalogue().walks.find(w=>w.from==="Steps"&&w.to==="Ice")!;
  assert.equal(acc.allows({from:"Steps",to:"Ice"},30,{chairs:1,base}).ok,true);
  assert.equal(new PassageBoard([]).allows({from:"Steps",to:"Ice"},30,{chairs:1,base}).ok,false);
  // 冲突单向与重复材料
  const conflict=new PassageBoard([
    material({id:"W2",split:"Stone",edge:{from:"Steps",to:"Ice"},kind:"oneway",start:0,end:90,dir:{from:"Steps",to:"Ice"},stepFree:false,note:null}),
    material({id:"W3",split:"Stone",edge:{from:"Steps",to:"Ice"},kind:"oneway",start:0,end:90,dir:{from:"Ice",to:"Steps"},stepFree:false,note:null})
  ]);
  assert.equal(conflict.state("Stone",30).directionConflict,true);
  assert.throws(()=>new PassageBoard([
    material({id:"D1",split:"A",edge:{from:"Hill",to:"Dock"},kind:"close",start:0,end:9,dir:null,stepFree:false,note:null}),
    material({id:"D1",split:"A",edge:{from:"Hill",to:"Dock"},kind:"close",start:0,end:10,dir:null,stepFree:false,note:null})
  ]),{code:"material_conflict"});
  // 登记校验
  assert.throws(()=>validateMaterials(model(),[material({id:"E1",split:"Z",edge:{from:"Gate",to:"Dock"},
    kind:"close",start:0,end:9,dir:null,stepFree:false,note:null})]),{code:"passage_unknown_edge"});
  assert.throws(()=>validateMaterials(model(),[
    material({id:"S1",split:"Same",edge:{from:"Hill",to:"Dock"},kind:"close",start:0,end:9,dir:null,stepFree:false,note:null}),
    material({id:"S2",split:"Same",edge:{from:"Steps",to:"Ice"},kind:"close",start:0,end:9,dir:null,stepFree:false,note:null})
  ]),{code:"split_conflict"});
});

test("复核报告为已起程旅客找到唯一单车次改签，并区分直接可用与待确认",async()=>folder(async dir=>{
  const path=await put(dir,"tape",alphaTape());
  const read=await intake(path,model(),8192);
  const request=reliefRequest({label:"灯会中途复核",at:19,
    materials:[closeCross,accessStone,onewayStone],positions:[],tickets:["Alpha"]});
  const report=reliefReport(read,request);
  assert.deepEqual(reliefReport(read,request),report); // 确定性
  assert.equal(report.counts.change,1);
  assert.equal(report.counts.firmCommitments,1);
  const alpha=report.cases[0];
  assert.equal(alpha.decision.action,"change");
  const firm=alpha.decision.firm!;
  assert.equal(firm.commitments,1);
  assert.equal(firm.added.trip,"Shuttle");
  assert.deepEqual([firm.added.first,firm.added.last],[1,2]);
  assert.equal(firm.added.from,"Hill");
  assert.equal(firm.added.to,"Steps");
  assert.equal(firm.added.depart,21);
  assert.equal(firm.added.arrive,28);
  assert.deepEqual(firm.basis.sort(),["PM-ACCESS","PM-CLOSE","PM-ONEWAY"]);
  // 已实乘段原样可见且带核销证据
  assert.deepEqual(alpha.ridden.map(r=>[r.trip,r.from,r.to,Boolean(r.proof)]),
    [["Shuttle","Gate","Hill",true]]);
  // 原捷径换乘被识别为封闭中断
  assert.ok(alpha.disruptions.some(d=>d.edge==="Hill->Dock"&&d.reasons.includes("passage_closed")
    &&d.materialIds.includes("PM-CLOSE")));
  // 走得通的路线 = 同车接续 Shuttle Hill->Steps + 临时无障碍单向步行 Steps->Ice，37 分到达
  const option=alpha.options.find(o=>o.id===firm.optionId)!;
  assert.ok(option);
  assert.equal(option.endAt,37);
  assert.equal(option.newRides,1);
  assert.equal(option.canCommitSingleTrip,true);
  assert.deepEqual(option.legs.map(l=>l.mode),["ride","walk"]);
  assert.equal(option.legs[1].split,"StoneChannel");
  // 指引区分可直接使用与还要确认
  assert.ok(alpha.guidance.some(g=>g.kind==="ride"&&g.status==="direct"&&g.trip==="Shuttle"));
  assert.ok(alpha.guidance.some(g=>g.kind==="walk"&&g.status==="direct"&&g.to==="Ice"
    &&g.basis.includes("PM-ONEWAY")));
  assert.ok(alpha.guidance.some(g=>g.kind==="confirm"&&g.status==="confirm"
    &&g.requires?.includes("onboard_chair_ready")));
  assert.ok(alpha.brief.includes("Shuttle")&&alpha.brief.includes("PM-CLOSE"));
  // 材料视图同时显示捷径封闭与石阶通道无障碍单向
  const view=passageView(read,{label:"v",at:28,materials:[closeCross,accessStone,onewayStone]});
  const cross=view.splits.find(s=>s.split==="CrossRiver")!;
  const stone=view.splits.find(s=>s.split==="StoneChannel")!;
  assert.equal(cross.closed,true);
  assert.equal(stone.access,true);
  assert.equal(stone.oneway?.dir.from,"Steps");
}));

test("河对岸已确认者保留原班；中途未确认者只拿分段指引且不占车次承诺",async()=>folder(async dir=>{
  const tape=Buffer.concat([
    pack("Desk1","Desk",1,[issue("Gamma",1,0,1,40),issue("Delta",1,0,1,55)]),
    pack("North1","NorthCar",1,[board("Gamma","Shuttle","Gate",10,1),board("Delta","Shuttle","Gate",10,1)])
  ]);
  const read=await intake(await put(dir,"tape",tape),model(),8192);
  const request=reliefRequest({label:"对岸与途中复核",at:24,
    materials:[closeCross,accessStone,onewayStone],
    positions:[
      {ticket:"Gamma",at:23,station:"Dock",confirmed:true,passage:null,toward:null},
      {ticket:"Delta",at:24,station:"Hill",confirmed:false,passage:"CrossRiver",toward:"Dock"}
    ],
    tickets:["Gamma","Delta"]});
  const report=reliefReport(read,request);
  assert.equal(report.counts.retain,1);
  assert.equal(report.counts.wait,1);
  assert.equal(report.counts.firmCommitments,0);
  const gamma=report.cases.find(c=>c.ticket==="Gamma")!;
  assert.equal(gamma.decision.action,"retain");
  assert.equal(gamma.anchor.station,"Dock");
  assert.equal(gamma.anchor.certainty,"sighting");
  assert.equal(gamma.guidance[0].trip,"River");
  assert.equal(gamma.guidance[0].stop,"Dock");
  assert.equal(gamma.decision.firm,null);
  const delta=report.cases.find(c=>c.ticket==="Delta")!;
  assert.equal(delta.decision.action,"wait");
  assert.equal(delta.decision.firm,null);
  assert.ok(delta.guidance.some(g=>g.status==="direct"&&g.kind==="info"&&g.text.includes("CrossRiver")));
  assert.ok(delta.guidance.some(g=>g.status==="confirm"&&g.text.includes("报到确认")));
  assert.ok(delta.options.some(o=>!o.feasible&&o.blockedReasons.includes("passage_closed")));
}));

test("改签落账保留实乘段、释放旧预留、留变更依据，并放行后续车载核销",()=>{
  const desk=receive(alphaTape());
  const before=desk.tickets.get("Alpha");
  assert.deepEqual(before.itinerary.map(c=>c.state),["boarded","reserved"]);
  receive(Buffer.concat([
    pack("Pass1","Desk",2,passRows()),
    pack("Change1","Desk",3,[["change","Alpha",19,"Shuttle","Hill","Steps","PM-CLOSE,PM-ACCESS,PM-ONEWAY"]])
  ]),desk);
  const t=desk.tickets.get("Alpha");
  assert.equal(t.status,"open");
  assert.deepEqual(t.itinerary.map(c=>[c.state,c.segment.trip,c.segment.first,c.segment.last]),
    [["boarded","Shuttle",0,1],["reserved","Shuttle",1,2]]);
  assert.equal(t.changes.length,1);
  const record=t.changes[0];
  assert.equal(record.added.from,"Hill");
  assert.equal(record.added.to,"Steps");
  assert.deepEqual(record.superseded.map(s=>s.trip),["River"]);
  assert.deepEqual(record.basis.map(b=>b.id).sort(),["PM-ACCESS","PM-CLOSE","PM-ONEWAY"]);
  const closeBasis=record.basis.find(b=>b.id==="PM-CLOSE")!;
  assert.ok(closeBasis.point&&/^[a-f0-9]{64}$/.test(closeBasis.point.sha256));
  assert.equal(closeBasis.point!.row,2); // Pass1 包内 open 为第 1 行、PM-CLOSE 为第 2 行
  assert.ok(record.point.from>=0&&record.point.sha256.length===64);
  const river=desk.tickets.loads.report(model().trip("River"))[0];
  assert.deepEqual(river.reserved,{places:0,chairs:0});
  const shuttle=desk.tickets.loads.report(model().trip("Shuttle"));
  assert.deepEqual(shuttle[0].used,{places:2,chairs:1});
  assert.deepEqual(shuttle[1].reserved,{places:2,chairs:1});
  // 后续车载只认适用站点与换乘时间：NorthCar 在 Hill 核销同车接续区间
  receive(pack("North2","NorthCar",2,[board("Alpha","Shuttle","Hill",21,1)]),desk);
  const done=desk.tickets.get("Alpha");
  assert.equal(done.status,"complete");
  assert.deepEqual(done.itinerary.map(c=>c.state),["boarded","boarded"]);
  assert.equal(done.itinerary[1].evidence?.row,2); // North2 包内 open 为第 1 行、board 为第 2 行
  assert.match(done.itinerary[1].evidence!.sha256,/^[a-f0-9]{64}$/);
});

test("依据未收齐或无实乘段的改签整包回滚",()=>{
  const desk=receive(alphaTape());
  assert.throws(()=>receive(pack("Pass1","Desk",2,passRows()),desk)&&
    receive(pack("ChangeBad","Desk",3,[["change","Alpha",19,"Shuttle","Hill","Steps","PM-NOPE"]]),desk),
    {code:"basis_unknown"});
  assert.equal(desk.tickets.get("Alpha").changes.length,0);
  assert.deepEqual(desk.tickets.get("Alpha").itinerary.map(c=>c.state),["boarded","reserved"]);
  // 没有实乘段的票不能从入口重发（变更时刻早于首程发车，避免时钟先判错过）
  const fresh=receive(pack("Desk1","Desk",1,[issue("Solo",1,0,1,55)]));
  assert.throws(()=>receive(Buffer.concat([
    pack("Pass1","Desk",2,passRows()),
    pack("ChangeSolo","Desk",3,[["change","Solo",5,"Shuttle","Hill","Steps","PM-ACCESS"]])
  ]),fresh),{code:"change_not_started"});
});

test("改签复核回执可签发、复算并防篡改",async()=>folder(async dir=>{
  const path=await put(dir,"tape",alphaTape());
  const read=await intake(path,model(),8192);
  const request=reliefRequest({label:"回执复核",at:19,materials:[closeCross,accessStone,onewayStone],
    positions:[],tickets:["Alpha"]});
  const sealed=sealRelief(read,request);
  assert.equal(verifyRelief(read,request,sealed).verified,true);
  const tampered=structuredClone(sealed);
  tampered.signature="0".repeat(64);
  assert.throws(()=>verifyRelief(read,request,tampered),{code:"relief_integrity"});
  const other=await intake(await put(dir,"other",Buffer.concat([alphaTape(),pack("Desk2","Desk",2,[note2()])])),model());
  assert.throws(()=>verifyRelief(other,request,sealed),{code:"relief_source"});
  const truncated=await intake(await put(dir,"cut",alphaTape().subarray(0,-1)),model(),3,true);
  assert.throws(()=>sealRelief(truncated,request),{code:"relief_partial"});
  assert.throws(()=>sealRelief(read,reliefRequest({label:"空材料",at:19,materials:[],positions:[],tickets:["Alpha"]})),
    {code:"materials_empty"});
}));

function note2(){return ["note","追加一条备注"];}

test("CLI 暴露 passages/relief/seal-relief/verify-relief 并可回查变更票单",async()=>folder(async dir=>{
  const timetable=await put(dir,"timetable.json",JSON.stringify(model().catalogue()));
  const tapePath=await put(dir,"tape.tsv",alphaTape());
  const requestPath=await put(dir,"request.json",JSON.stringify({
    label:"CLI 复核",at:19,
    materials:[closeCross,accessStone,onewayStone].map(m=>({...m})),
    positions:[],tickets:["Alpha"]
  }));
  const args=["--timetable",timetable,"--input",tapePath,"--chunk","8192"];
  const cli=async(name:string,extra:string[]=[])=>{
    const child=await run(process.execPath,["dist/src/cli.js",name,...args,...extra],{cwd:"/workspace"});
    return JSON.parse(child.stdout);
  };
  const report=await cli("relief",["--request",requestPath]);
  assert.equal(report.counts.change,1);
  // 同义命令别名走同一套校验与计算
  const aliasReport=await cli("reroute",["--request",requestPath]);
  assert.equal(aliasReport.counts.change,1);
  const passesView=await cli("passes",["--request",requestPath]);
  assert.ok(passesView.splits.some((s:{split:string;closed:boolean})=>s.split==="CrossRiver"&&s.closed));
  const view=await cli("passages",["--request",requestPath]);
  assert.ok(view.splits.some((s:{split:string;closed:boolean})=>s.split==="CrossRiver"&&s.closed));
  const receipt=join(dir,"relief.json");
  const sealed=await cli("seal-relief",["--request",requestPath,"--output",receipt]);
  assert.equal(sealed.cases,1);
  const verified=await cli("verify-relief",["--request",requestPath,"--report",receipt]);
  assert.equal(verified.verified,true);
  const aliasReceipt=join(dir,"relief-alias.json");
  const aliasSealed=await cli("seal-change",["--request",requestPath,"--output",aliasReceipt]);
  assert.equal(aliasSealed.cases,1);
  const aliasVerified=await cli("verify-change",["--request",requestPath,"--report",aliasReceipt]);
  assert.equal(aliasVerified.verified,true);
  // 含 pass + change + 后续车载核销的新来件：回查票单可见实乘段与变更依据
  const changedTape=Buffer.concat([alphaTape(),
    pack("Pass1","Desk",2,passRows()),
    pack("Change1","Desk",3,[["change","Alpha",19,"Shuttle","Hill","Steps","PM-CLOSE,PM-ACCESS,PM-ONEWAY"]]),
    pack("North2","NorthCar",2,[board("Alpha","Shuttle","Hill",21,1)])]);
  const changedPath=await put(dir,"changed.tsv",changedTape);
  const ticketChild=await run(process.execPath,["dist/src/cli.js","ticket","--id","Alpha",
    "--timetable",timetable,"--input",changedPath,"--chunk","8192"],{cwd:"/workspace"});
  const ticket=JSON.parse(ticketChild.stdout);
  assert.equal(ticket.status,"complete");
  assert.deepEqual(ticket.itinerary.map((c:{state:string;trip?:string})=>c.state),["boarded","boarded"]);
  assert.equal(ticket.changes.length,1);
  assert.deepEqual(ticket.changes[0].basis.map((b:{id:string})=>b.id).sort(),
    ["PM-ACCESS","PM-CLOSE","PM-ONEWAY"]);
}));
