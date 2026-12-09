import {check,digest,type Point} from "../stream/table.js";
import {code,int,list,name,order,shape,unique} from "../stream/values.js";
import {minuteLimit} from "../network/timetable.js";
import {PassageBoard,material,materialsDocument,validateMaterials,
  type PassageMaterial,type SplitState} from "../network/passages.js";
import {findReliefRoutes,type ReliefRoute,type RouteLeg} from "../network/reroute.js";
import {type Leg,type Load} from "../ride/capacity.js";
import {type Ticket} from "../ride/tickets.js";
import {type Intake} from "./intake.js";

export interface PositionReport {
  ticket:string;at:number;station:string;confirmed:boolean;passage:string|null;toward:string|null;
}
export interface ReliefRequest {
  label:string;at:number;materials:PassageMaterial[];positions:PositionReport[];tickets:string[];
}

export function reliefRequest(raw:unknown):ReliefRequest{
  const v=shape(raw,["label","at","materials","positions","tickets"]);
  const at=int(v.at,0,minuteLimit);
  const materials=list(v.materials,400).map((row,i)=>material(row,i));
  const positions=list(v.positions,400).map((value):PositionReport=>{
    const p=shape(value,["ticket","at","station","confirmed","passage","toward"]);
    check(typeof p.confirmed==="boolean","boolean",0,"到站确认标志必须是布尔值");
    return {ticket:code(p.ticket),at:int(p.at,0,minuteLimit),station:code(p.station),
      confirmed:p.confirmed,passage:p.passage===null?null:code(p.passage),
      toward:p.toward===null?null:code(p.toward)};
  });
  const tickets=list(v.tickets,500).map(rawId=>code(rawId));
  unique(tickets,id=>id,"relief_ticket_duplicate");
  return {label:name(v.label),at,materials,positions,tickets};
}

export {materialsDocument};

/** passages 命令可直接吃完整复核单（含 positions/tickets），也可吃纯材料单。 */
export function passageDocument(raw:unknown):ReturnType<typeof materialsDocument>{
  check(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"shape",0,"通行材料登记需要对象");
  const record=raw as Record<string,unknown>;
  return materialsDocument({label:record.label,at:record.at,materials:record.materials});
}

export interface GuidanceStep {
  seq:number;
  kind:"ride"|"walk"|"confirm"|"info";
  status:"direct"|"confirm"|"blocked";
  text:string;
  trip?:string;stop?:string;from?:string;to?:string;
  depart?:number;arrive?:number;minutes?:number;
  basis:string[];
  requires?:string[];
}

export interface FirmDecision {
  optionId:string;
  ticket:string;
  commitments:1;
  added:{trip:string;first:number;last:number;from:string;to:string;depart:number;arrive:number};
  basis:string[];
}

export type ReliefAction="change"|"retain"|"wait"|"manual"|"none";

export interface ReliefCase {
  ticket:string;party:string;places:number;chairs:number;destination:string;status:string;
  applicable:boolean;
  ridden:{trip:string;from:string;to:string;usedAt:number|null;proof:Point|null}[];
  anchor:{station:string;certainty:"sighting"|"booked_segment";at:number;confirmed:boolean;
    passage:string|null;toward:string|null};
  positions:PositionReport[];
  disruptions:{trip:string;edge:string;entryAt:number;reasons:string[];materialIds:string[];margin:number}[];
  options:OptionView[];
  guidance:GuidanceStep[];
  decision:{action:ReliefAction;firm:FirmDecision|null;reason:string};
  brief:string;
}

export interface OptionLegView {
  mode:"ride"|"walk";from:string;to:string;
  trip?:string;segment?:Leg;depart?:number;arrive?:number;fare?:number;
  minutes?:number;split?:string;entryAt?:number;checks:{code:string;ok:boolean;detail:string;materialIds:string[]}[];
}
export interface OptionView {
  id:string;
  feasible:boolean;
  canCommitSingleTrip:boolean;
  endAt:number;fare:number;minutesOnFoot:number;newRides:number;
  blockedReasons:string[];basis:string[];confirmations:string[];
  legs:OptionLegView[];
}

function optionView(route:ReliefRoute,chairs:number):OptionView{
  const confirmations:string[]=[];
  if(chairs>0&&route.legs.some(l=>l.mode==="ride")) confirmations.push("onboard_chair_ready");
  return {
    id:route.id,feasible:route.mechanicallyFeasible,
    canCommitSingleTrip:route.mechanicallyFeasible&&route.newRides===1&&route.capacityOk,
    endAt:route.endAt,fare:route.fare,minutesOnFoot:route.minutesOnFoot,newRides:route.newRides,
    blockedReasons:route.blockedReasons,basis:route.basis,confirmations,
    legs:route.legs.map((l:RouteLeg):OptionLegView=>({
      mode:l.mode,from:l.from,to:l.to,trip:l.trip,segment:l.segment,depart:l.depart,arrive:l.arrive,
      fare:l.fare,minutes:l.minutes,split:l.split,entryAt:l.entryAt,checks:l.checks
    }))
  };
}

function stepFromLeg(seq:number,leg:RouteLeg,status:GuidanceStep["status"],text:string,
  requires:string[]=[]):GuidanceStep{
  return {seq,kind:leg.mode,status,text,
    trip:leg.trip,stop:leg.mode==="ride"?leg.from:undefined,from:leg.from,to:leg.to,
    depart:leg.depart,arrive:leg.arrive,minutes:leg.minutes,
    basis:[...new Set(leg.checks.flatMap(c=>c.materialIds))],requires};
}

function latestPosition(positions:PositionReport[],ticket:string,at:number){
  const mine=positions.filter(p=>p.ticket===ticket);
  return mine.filter(p=>p.at<=at).sort((a,b)=>b.at-a.at||order(a.ticket,b.ticket))[0]
    ??[...mine].sort((a,b)=>b.at-a.at)[0]??null;
}

export function reliefReport(source:Intake,request:ReliefRequest){
  const schedule=source.desk.schedule;
  validateMaterials(schedule,request.materials);
  for(const p of request.positions) schedule.stop(p.station);
  const board=new PassageBoard([...source.desk.passages.list(),...request.materials]);
  const all=source.desk.tickets.byId;
  const ids=request.tickets.length?request.tickets:[...all.values()]
    .filter(t=>t.status==="open"&&t.itinerary.some(c=>c.state==="boarded")).map(t=>t.id);
  const cases:ReliefCase[]=[];
  for(const id of ids){
    const ticket=all.get(id);
    check(ticket,"ticket_unknown",0,"复核范围包含未登记票号 "+id);
    cases.push(buildCase(source,request,ticket,board));
  }
  const counts={tickets:cases.length,
    change:cases.filter(c=>c.decision.action==="change").length,
    retain:cases.filter(c=>c.decision.action==="retain").length,
    wait:cases.filter(c=>c.decision.action==="wait").length,
    manual:cases.filter(c=>c.decision.action==="manual").length,
    none:cases.filter(c=>c.decision.action==="none").length,
    firmCommitments:cases.reduce((n,c)=>n+(c.decision.firm?c.decision.firm.commitments:0),0)};
  // 硬不变量：每份改签决定至多一个、且仅一个车次承诺
  for(const c of cases){
    if(c.decision.firm) check(c.decision.firm.commitments===1,"commitment_guard",0,
      "一次改签不能占用两个不同车次的无条件承诺："+c.ticket);
  }
  return {label:request.label,at:request.at,schedule:schedule.hash,fault:source.fault,
    materials:request.materials,counts,cases};
}

function roomAfterSelfRelease(source:Intake,ticket:Ticket,seg:Leg){
  const room=source.desk.tickets.loads.room(seg);
  let addPlaces=0,addChairs=0;
  for(const c of ticket.itinerary){
    if(c.state!=="reserved") continue;
    const lo=Math.max(seg.first,c.segment.first);
    const hi=Math.min(seg.last,c.segment.last);
    if(lo<hi){addPlaces+=ticket.load.places;addChairs+=ticket.load.chairs;}
  }
  return {places:room.places+addPlaces,chairs:room.chairs+addChairs};
}

function buildCase(source:Intake,request:ReliefRequest,ticket:Ticket,board:PassageBoard):ReliefCase{
  const schedule=source.desk.schedule;
  const positions=request.positions.filter(p=>p.ticket===ticket.id).sort((a,b)=>a.at-b.at);
  const ridden=ticket.itinerary.filter(c=>c.state==="boarded");
  const base={ticket:ticket.id,party:ticket.party,places:ticket.load.places,chairs:ticket.load.chairs,
    destination:ticket.destination,status:ticket.status,positions};

  if(!ridden.length){
    return {...base,applicable:false,
      ridden:[],anchor:{station:ticket.origin,certainty:"booked_segment",at:ticket.issued,confirmed:true,
        passage:null,toward:null},
      disruptions:[],options:[],guidance:[{seq:1,kind:"info",status:"direct",
        text:"旅客尚未实乘，不适用中途改签；可按原票或从入口重新规划。",basis:[]}],
      decision:{action:"none",firm:null,reason:"无已实乘段，不能对未起程旅客套用中途变更"},
      brief:`${ticket.id} 尚未起程，不在本次联程改签范围。`};
  }

  if(ticket.status==="complete"){
    return {...base,applicable:false,
      ridden:ridden.map(c=>({trip:c.segment.trip,from:c.from,to:c.to,usedAt:c.usedAt,proof:c.evidence})),
      anchor:{station:ridden[ridden.length-1].to,certainty:"booked_segment",at:ridden[ridden.length-1].arrive,
        confirmed:true,passage:null,toward:null},
      disruptions:[],options:[],guidance:[{seq:1,kind:"info",status:"direct",
        text:"票单各段均已实乘核销完成，无需联程改签；变更历史仍保留在票单上。",basis:[]}],
      decision:{action:"none",firm:null,reason:"全部票段已完成"},
      brief:`${ticket.id} 已完成全部行程，无需再次改签。`};
  }

  const lastRidden=ridden[ridden.length-1];
  const sighting=latestPosition(positions,ticket.id,request.at);
  const confirmedSighting=sighting&&sighting.confirmed?sighting:null;
  const anchor=confirmedSighting?{station:confirmedSighting.station,certainty:"sighting" as const,
      at:confirmedSighting.at,confirmed:true,passage:confirmedSighting.passage,toward:confirmedSighting.toward}
    :{station:lastRidden.to,certainty:"booked_segment" as const,at:lastRidden.arrive,confirmed:false,
      passage:sighting?.passage??null,toward:sighting?.toward??null};

  // 原未乘段在现行材料下的中断点
  const disruptions:ReliefCase["disruptions"]=[];
  ticket.itinerary.forEach((coupon,i)=>{
    if(coupon.state!=="reserved"||!coupon.transfer) return;
    const prev=ticket.itinerary[i-1];
    const entryAt=prev&&prev.state==="boarded"?prev.arrive:lastRidden.arrive;
    const w=coupon.transfer;
    const allowed=board.allows({from:w.from,to:w.to},entryAt,
      {want:{from:w.from,to:w.to},chairs:ticket.load.chairs,base:w});
    const margin=coupon.depart-entryAt-w.minutes-schedule.stop(coupon.from).minimum;
    if(!allowed.ok||margin<0){
      disruptions.push({trip:coupon.segment.trip,edge:`${w.from}->${w.to}`,entryAt,
        reasons:[...new Set([...allowed.reasons,...(margin<0?["transfer_time"]:[])])],
        materialIds:allowed.checks.flatMap(c=>c.materialIds),margin});
    }
  });

  const fits=(seg:Leg,use:Load)=>{
    const room=roomAfterSelfRelease(source,ticket,seg);
    const ok=use.places<=room.places&&use.chairs<=room.chairs;
    return {ok,code:"capacity",detail:`区间剩余 ${room.places} 座 / ${room.chairs} 辅助位，需要 ${use.places} / ${use.chairs}`};
  };

  const routes=findReliefRoutes(schedule,{
    anchor:anchor.station,earliest:anchor.at,now:request.at,
    previous:anchor.certainty==="booked_segment"?{trip:lastRidden.segment.trip,segment:lastRidden.segment,arrive:lastRidden.arrive}:undefined
  },{destination:ticket.destination,by:ticket.deadline,load:ticket.load,board,fits,limit:8});
  const options=routes.map(r=>optionView(r,ticket.load.chairs));
  const firmRoute=routes.find(r=>r.mechanicallyFeasible&&r.newRides===1&&r.capacityOk)??null;

  // 原票下一段在“现场确认站”仍可直接核销时，保留原联程
  const currentTail=ticket.itinerary.find(c=>c.state==="reserved")??null;
  const retainable=Boolean(confirmedSighting&&currentTail&&currentTail.from===anchor.station&&
    anchor.at+schedule.stop(anchor.station).minimum<=currentTail.depart);

  const unconfirmed=sighting&&!sighting.confirmed?sighting:null;

  let decision:ReliefCase["decision"];
  let guidance:GuidanceStep[]=[];
  let brief="";

  const chairConfirm=(seq:number):GuidanceStep|null=>ticket.load.chairs>0?{seq,kind:"confirm",status:"confirm",
    text:`同行组需要 ${ticket.load.chairs} 个辅助席位：上车核销前须由车载确认辅助设备已就绪（board 需 chairReady=1）。`,
    basis:[],requires:["onboard_chair_ready"]}:null;

  if(retainable&&currentTail&&confirmedSighting){
    decision={action:"retain",firm:null,
      reason:`现场已确认在 ${anchor.station}，原票下段 ${currentTail.segment.trip}（${currentTail.from} ${currentTail.depart} 发）仍满足站点与换乘时间`};
    guidance=[{seq:1,kind:"ride",status:"direct",
      text:`可直接使用：在 ${currentTail.from} 乘 ${currentTail.segment.trip}，${currentTail.depart} 分发、${currentTail.arrive} 分到 ${currentTail.to}；凭原票由 ${(schedule.trip(currentTail.segment.trip).id)} 对应车载来源核销。`,
      trip:currentTail.segment.trip,stop:currentTail.from,from:currentTail.from,to:currentTail.to,
      depart:currentTail.depart,arrive:currentTail.arrive,basis:[]},
      ...(chairConfirm(2)?[chairConfirm(2)!]:[])];
    brief=`${ticket.id} 已确认在 ${anchor.station} 对岸等待，原计划 ${currentTail.segment.trip} 仍可兑现，无需改签；封闭通知不影响已过河旅客。`;
  }else if(unconfirmed&&(unconfirmed.passage||unconfirmed.toward)){
    // 已在通道中途但未确认到站：只给仍能兑现的分段指引，或等到站后全程改签；本次不锁新车次
    const passage=unconfirmed.passage?board.state(unconfirmed.passage,request.at):null;
    const edgeText=passage?`${passage.edge.from}->${passage.edge.to}`:unconfirmed.passage!;
    const walk=schedule.catalogue().walks.find(w=>`${w.from}/${w.to}`===unconfirmed.passage||
      `${w.from}->${w.to}`===unconfirmed.passage||w.from===unconfirmed.passage);
    const minutes=walk?.minutes;
    guidance=[
      {seq:1,kind:"info",status:"direct",
        text:`分段指引（仅适用于已进入切分 ${unconfirmed.passage}（${edgeText}）的在途旅客）：继续沿当前通道前往 ${unconfirmed.toward??"对岸站点"}${minutes?`，公布步行约 ${minutes} 分钟`: ""}；该指引不向新进入封闭切分的旅客开放。`,
        from:passage?.edge.from,to:unconfirmed.toward??undefined,
        minutes,basis:passage?.materials.map(m=>m.id)??[]},
      {seq:2,kind:"confirm",status:"confirm",
        text:`到达 ${unconfirmed.toward??"目标站"} 后必须向复核台报到确认到站；确认后按当时仍适用的站点、方向与时段办理全程改签。在此之前本单不承诺任何新车次。`,
        basis:[]},
      ...disruptions.map((d,i):GuidanceStep=>({seq:3+i,kind:"info",status:"blocked",
        text:`原计划通道 ${d.edge} 在 ${d.entryAt} 分起受材料限制（${d.reasons.join("、")}），不能作为新进入路线。`,
        basis:d.materialIds}))
    ];
    decision={action:"wait",firm:null,
      reason:"旅客走到一半且未确认到站：先发可兑现分段指引，到站确认后再给全程改签；本次不占用车次承诺"};
    brief=`${ticket.id} 尚在 ${unconfirmed.passage??"步行通道"} 中途、未确认到站：给出剩余分段指引，到站确认后再全程改签，当前不锁定车次。`;
  }else if(firmRoute){
    const firmLeg=firmRoute.legs.find(l=>l.mode==="ride"&&l.segment)!;
    // 变更依据既包括使新路线走得通的开通/方向材料，也包括使原计划失效的封闭材料
    const basis=[...new Set([...firmRoute.basis,...disruptions.flatMap(d=>d.materialIds)])].sort(order);
    const firm:FirmDecision={optionId:firmRoute.id,ticket:ticket.id,commitments:1,
      added:{trip:firmLeg.trip!,first:firmLeg.segment!.first,last:firmLeg.segment!.last,
        from:firmLeg.from,to:firmLeg.to,depart:firmLeg.depart!,arrive:firmLeg.arrive!},basis};
    decision={action:"change",firm,
      reason:`存在仅凭已收齐材料即可兑现的单车次接续：${firmLeg.trip} ${firmLeg.from}->${firmLeg.to}`};
    let seq=1;
    guidance=firmRoute.legs.map(leg=>{
      if(leg.mode==="ride"){
        const hardFail=leg.checks.some(c=>!c.ok);
        return stepFromLeg(seq++,leg,hardFail?"blocked":"direct",
          `可直接使用（本次改签唯一承诺车段）：${leg.trip} 在 ${leg.from} ${leg.depart} 分发，${leg.arrive} 到 ${leg.to}；改签落账后由适用车载来源按该站与换乘时间核销。`,
          ticket.load.chairs>0?["onboard_chair_ready"]:[]);
      }
      const blocked=leg.checks.some(c=>!c.ok&&c.code!=="direction_oneway");
      const dirBlock=leg.checks.some(c=>!c.ok);
      return stepFromLeg(seq++,leg,blocked||dirBlock?"blocked":"direct",
        `步行接续：${leg.from} 经 ${leg.split??"通道"} 到 ${leg.to}，约 ${leg.minutes} 分钟（进入时刻 ${leg.entryAt}）；方向、无障碍与可通行时段均由有效临时材料覆盖。`);
    });
    const chair=chairConfirm(seq++);
    if(chair) guidance.push(chair);
    const disruptionText=disruptions.map(d=>`原 ${d.edge} 封闭/受限（${d.materialIds.join(",")||d.reasons.join(",")}）`).join("；");
    brief=`${ticket.id} 已实乘 ${ridden.map(c=>`${c.segment.trip} ${c.from}→${c.to}`).join("、")}；${disruptionText||"原换乘不再可行"}。`+
      `从已知站 ${anchor.station} 改走 ${firmRoute.legs.map(l=>l.mode==="ride"?`${l.trip} ${l.from}→${l.to}`:`步行 ${l.from}→${l.to}`).join(" + ")}，${firmRoute.endAt} 分到达 ${ticket.destination}；`+
      `本次改签只无条件承诺 ${firmLeg.trip} 一个车次，依据 ${basis.join("、")}。`;
  }else{
    guidance=[{seq:1,kind:"info",status:"blocked",
      text:`从已知站 ${anchor.station} 在 ${request.at} 分没有同时满足方向、无障碍、时段、换乘时间与席位的接续。`,basis:[]},
      ...options.filter(o=>!o.feasible).slice(0,4).map((o,i):GuidanceStep=>({seq:2+i,kind:"info",status:"blocked",
        text:`备选 ${o.id} 不可行：${o.blockedReasons.join("、")||"约束未通过"}。`,basis:o.basis}))];
    decision={action:"manual",firm:null,reason:"自动规划无走得通的单承诺接续，转复核台人工处置或等到站确认"};
    brief=`${ticket.id} 从 ${anchor.station} 暂无可兑现接续，需人工处置。`;
  }

  return {...base,applicable:true,ridden:ridden.map(c=>({trip:c.segment.trip,from:c.from,to:c.to,
      usedAt:c.usedAt,proof:c.evidence})),
    anchor,disruptions,options,guidance,decision,brief};
}

/** 仅查看临时材料在复核时刻对各切分 / 通道的合并状态。 */
export function passageView(source:Intake,doc:ReturnType<typeof materialsDocument>){
  validateMaterials(source.desk.schedule,doc.materials);
  const board=new PassageBoard([...source.desk.passages.list(),...doc.materials]);
  const at=doc.at;
  const splits:SplitState[]=board.splits().map(s=>board.state(s,at));
  const edges=source.desk.schedule.catalogue().walks.map(w=>({
    from:w.from,to:w.to,minutes:w.minutes,stepFree:w.stepFree,
    states:board.statesForEdge({from:w.from,to:w.to},at)
  }));
  return {label:doc.label,at,fault:source.fault,splits,edges};
}

export function sealRelief(source:Intake,request:ReliefRequest){
  const report=reliefReport(source,request);
  check(!source.fault,"relief_partial",source.parsed,"运营资料不完整，不能签发联程改签复核回执");
  check(request.materials.length>0,"materials_empty",0,"没有收齐有效的临时通行材料");
  const body={version:1,kind:"relief",input:source.sha256,schedule:source.desk.schedule.hash,request,report};
  return {...body,signature:digest(JSON.stringify(body))};
}

export function verifyRelief(source:Intake,request:ReliefRequest,raw:unknown){
  const v=shape(raw,["version","kind","input","schedule","request","report","signature"]);
  const actual=sealRelief(source,request);
  check(v.input===actual.input&&v.schedule===actual.schedule,"relief_source",0,"改签回执来自另一份运营资料或班车登记");
  check(JSON.stringify(v)===JSON.stringify(actual),"relief_integrity",0,"联程改签复核结果无法按原营业事实与材料复算");
  return {verified:true,cases:actual.report.counts.tickets,changes:actual.report.counts.change,signature:actual.signature};
}

/** 命名别名：联程改签（reroute）工作流。 */
export const rerouteRequest=reliefRequest;
export const rerouteReport=reliefReport;
export const sealReroute=sealRelief;
export const verifyReroute=verifyRelief;
