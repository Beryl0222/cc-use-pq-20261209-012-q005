/**
 * 任务 pq-20261209-012-005 端到端演练：
 * 灯会中途封闭 Hill→Dock 跨河捷径；复核台收齐临时通行材料后办理联程改签。
 * 运行：npm run relief（先 build）。全部命令走真实 CLI 子进程与合成 TSV 来件。
 */
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {folder,put,times,pack,issue,board} from "./fixture.js";

const run=promisify(execFile);
const cliPath=fileURLToPath(new URL("../src/cli.js",import.meta.url));

const materials=[
  {id:"PM-CLOSE",split:"CrossRiver",edge:{from:"Hill",to:"Dock"},kind:"close",
    start:18,end:10080,dir:null,stepFree:false,note:"灯会中途封闭跨河步行捷径"},
  {id:"PM-ACCESS",split:"StoneChannel",edge:{from:"Steps",to:"Ice"},kind:"access",
    start:0,end:10080,dir:null,stepFree:true,note:"石阶通道临时无障碍开通"},
  {id:"PM-ONEWAY",split:"StoneChannel",edge:{from:"Steps",to:"Ice"},kind:"oneway",
    start:28,end:42,dir:{from:"Steps",to:"Ice"},stepFree:false,note:"该无障碍段限时单向"}
];
const passRows=[
  ["pass","PM-CLOSE","CrossRiver","Hill","Dock","close",18,10080,"-","-",0],
  ["pass","PM-ACCESS","StoneChannel","Steps","Ice","access",0,10080,"-","-",1],
  ["pass","PM-ONEWAY","StoneChannel","Steps","Ice","oneway",28,42,"Steps","Ice",0]
];

await folder(async dir=>{
  const timetable=await put(dir,"timetable.json",JSON.stringify(times()));
  const tapeArrival=Buffer.concat([
    pack("Desk1","Desk",1,[
      issue("Alpha",2,1,1,55),
      issue("Gamma",1,0,1,40),
      issue("Delta",1,0,1,55)
    ]),
    pack("North1","NorthCar",1,[
      board("Alpha","Shuttle","Gate",10,1),
      board("Gamma","Shuttle","Gate",10,1),
      board("Delta","Shuttle","Gate",10,1)
    ])
  ]);
  const tapePath=await put(dir,"tape-arrival.tsv",tapeArrival);
  const alphaRequest=await put(dir,"relief-alpha.json",JSON.stringify({
    label:"复核台第一批：北坡已上车旅客",at:19,materials,positions:[],tickets:["Alpha"]
  }));
  const riverRequest=await put(dir,"relief-river.json",JSON.stringify({
    label:"复核台第二批：对岸等待与途中旅客",at:24,materials,
    positions:[
      {ticket:"Gamma",at:23,station:"Dock",confirmed:true,passage:null,toward:null},
      {ticket:"Delta",at:24,station:"Hill",confirmed:false,passage:"CrossRiver",toward:"Dock"}
    ],
    tickets:["Gamma","Delta"]
  }));
  const viewRequest=await put(dir,"passage-view.json",JSON.stringify({
    label:"材料合并视图（单向时段内）",at:28,materials
  }));
  const cli=async(name:string,extra:string[]=[],input=tapePath)=>{
    const args=[cliPath,name,"--timetable",timetable,"--input",input,"--chunk","8192",...extra];
    const child=await run(process.execPath,args,{maxBuffer:16*1024*1024});
    return JSON.parse(child.stdout);
  };

  console.log("== 1. 查看临时通行材料合并状态（不同切分互不覆盖，视图时刻 28） ==");
  const view=await cli("passages",["--request",viewRequest]);
  for(const s of view.splits){
    const dir=s.oneway?`${s.oneway.dir.from}->${s.oneway.dir.to}`:"-";
    console.log(`  切分 ${s.split} ${s.edge.from}->${s.edge.to}: closed=${s.closed} lifted=${s.lifted} access=${s.access} oneway=${dir}`);
  }
  assert.equal(view.splits.find((s:any)=>s.split==="CrossRiver").closed,true);
  const stone=view.splits.find((s:any)=>s.split==="StoneChannel");
  assert.equal(stone.access,true);
  assert.equal(stone.oneway.dir.from,"Steps");

  console.log("== 2. Alpha（已搭首程 Shuttle，捷径封闭）的联程改签 ==");
  const alpha=await cli("relief",["--request",alphaRequest]);
  const a=alpha.cases[0];
  console.log("  决策:",a.decision.action,"| 唯一承诺车段:",JSON.stringify(a.decision.firm?.added));
  console.log("  依据:",a.decision.firm?.basis.join(", "));
  console.log("  指引:");
  for(const g of a.guidance) console.log(`    [${g.status}/${g.kind}] ${g.text}`);
  assert.equal(a.decision.action,"change");
  assert.equal(a.decision.firm.commitments,1);
  assert.equal(a.decision.firm.added.trip,"Shuttle");
  assert.deepEqual([a.decision.firm.added.first,a.decision.firm.added.last],[1,2]);
  assert.equal(alpha.counts.firmCommitments,1);

  console.log("== 3. 签发并复算改签复核回执 ==");
  const receipt=join(dir,"relief-receipt.json");
  const sealed=await cli("seal-relief",["--request",alphaRequest,"--output",receipt]);
  const verified=await cli("verify-relief",["--request",alphaRequest,"--report",receipt]);
  console.log("  signature:",sealed.signature.slice(0,16)+"…","verified:",verified.verified);
  assert.equal(verified.verified,true);

  console.log("== 4. 河对岸等待者保留原班；走到一半未确认者只给分段指引 ==");
  const river=await cli("relief",["--request",riverRequest]);
  for(const c of river.cases){
    console.log(`  ${c.ticket}: ${c.decision.action} — ${c.brief}`);
    for(const g of c.guidance) console.log(`    [${g.status}/${g.kind}] ${g.text}`);
  }
  const gamma=river.cases.find((c:any)=>c.ticket==="Gamma");
  const delta=river.cases.find((c:any)=>c.ticket==="Delta");
  assert.equal(gamma.decision.action,"retain");
  assert.equal(gamma.guidance[0].trip,"River");
  assert.equal(delta.decision.action,"wait");
  assert.equal(delta.decision.firm,null);
  assert.equal(river.counts.firmCommitments,0);

  console.log("== 5. 复核台把 pass 材料与 change 决定记入运营来件，车载续核 ==");
  const changedTape=Buffer.concat([
    tapeArrival,
    pack("Pass1","Desk",2,passRows),
    pack("Change1","Desk",3,[["change","Alpha",19,"Shuttle","Hill","Steps","PM-CLOSE,PM-ACCESS,PM-ONEWAY"]]),
    pack("North2","NorthCar",2,[board("Alpha","Shuttle","Hill",21,1)])
  ]);
  const changedPath=await put(dir,"tape-changed.tsv",changedTape);
  const ticket=await cli("ticket",["--id","Alpha"],changedPath);
  console.log("  Alpha 状态:",ticket.status,"| 票段:",ticket.itinerary.map((c:any)=>`${c.segment.trip}(${c.state})`).join(" → "));
  console.log("  已实乘段证据行:",ticket.itinerary.map((c:any)=>c.evidence?.row??null).join(","));
  console.log("  变更记录:",ticket.changes.length,"条；依据:",ticket.changes[0].basis.map((b:any)=>b.id).join(", "));
  assert.equal(ticket.status,"complete");
  assert.deepEqual(ticket.itinerary.map((c:any)=>c.state),["boarded","boarded"]);
  assert.equal(ticket.changes.length,1);
  assert.deepEqual(ticket.changes[0].basis.map((b:any)=>b.id).sort(),["PM-ACCESS","PM-CLOSE","PM-ONEWAY"]);

  console.log("\nRELIEF DEMO OK：封闭/解除按切分合并不互相覆盖；已实乘段保留；");
  console.log("单次改签仅承诺一个车次；指引区分直接可用与待确认；票单可回查变更依据且车载按新站点/时刻核销。");
});
