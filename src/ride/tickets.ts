import {type Point,check} from "../stream/table.js";
import {type Issue,type Swipe,type Cancel,type ChangeDecision} from "../stream/bundle.js";
import {type Timetable,type Source,type Walk} from "../network/timetable.js";
import {type Plan,type Ride,paths} from "../network/paths.js";
import {type PassageBoard} from "../network/passages.js";
import {walkCompletion} from "../network/reroute.js";
import {Loads,type Load,type Leg} from "./capacity.js";

export type RideState="reserved"|"boarded"|"missed"|"released";
export type Coupon=Ride&{state:RideState;usedAt:number|null;evidence:Point|null};
export interface ChangeBasisRef {id:string;split:string;kind:string;point:Point|null}
export interface ChangeRecord {
  at:number;
  point:Point;
  /** 本次改签新增的唯一一个承诺车段 */
  added:Coupon;
  /** 被替换掉的原未乘票段（已释放席位） */
  superseded:{trip:string;from:string;to:string;state:RideState}[];
  /** 本次走得通所依据的有效临时通行材料 */
  basis:ChangeBasisRef[];
}
export type Ticket={
  id:string;party:string;origin:string;destination:string;issued:number;deadline:number;
  load:Load;itinerary:Coupon[];price:number;issue:Point;change:Point|null;
  changes:ChangeRecord[];
  status:"open"|"complete"|"missed"|"cancelled";
};

export function progress(ticket:Ticket){
  return ticket.itinerary.findIndex(item=>item.state==="reserved");
}

function setLeg(ticket:Ticket,index:number,state:RideState,at:number,point:Point){
  const list=[...ticket.itinerary];
  list[index]={...list[index],state,usedAt:at,evidence:point};
  return list;
}

export class Tickets {
  readonly byId=new Map<string,Ticket>();
  readonly loads:Loads;
  private clock=0;

  constructor(readonly schedule:Timetable,old?:Tickets) {
    this.loads=old?.loads.clone()??new Loads(id=>schedule.trip(id));
    if(old){
      for(const [id,ticket] of old.byId) this.byId.set(id,ticket);
      this.clock=old.clock;
    }
  }

  private addPlan(event:Issue,plan:Plan){
    const load={places:event.size,chairs:event.chairs};
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:load},"reserve");
    return {id:event.ticket,party:event.party,origin:event.from,destination:event.to,issued:event.request,
      deadline:event.deadline,load,price:plan.fare,issue:event.point,change:null,changes:[],status:"open",
      itinerary:plan.rides.map(ride=>({...ride,state:"reserved",usedAt:null,evidence:null}))} satisfies Ticket;
  }

  issue(event:Issue,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"出票必须由调度来源登记");
    check(!this.byId.has(event.ticket),"ticket_exists",at,"该票号已登记");
    check(this.byId.size<20_000,"ticket_limit",at,"同一来件的票号过多");
    this.advance(event.request,event.point);
    const candidates=paths(this.schedule,this.loads,{from:event.from,to:event.to,after:event.request,
      by:event.deadline,load:{places:event.size,chairs:event.chairs}});
    check(candidates.length,"no_route",at,"没有符合时间和席位要求的接驳路线");
    this.byId.set(event.ticket,this.addPlan(event,candidates[0]));
  }

  get(id:string,at=0){
    const value=this.byId.get(id);
    check(value,"ticket_unknown",at,"找不到对应票号");
    return value;
  }

  private drop(ticket:Ticket,first:number,state:"missed"|"cancelled",at:number,point:Point){
    const list=[...ticket.itinerary];
    for(let i=first;i<list.length;i++){
      const ride=list[i];
      if(ride.state!=="reserved") continue;
      this.loads.apply({segment:ride.segment,use:ticket.load},"release");
      list[i]={...ride,state:state==="missed"&&i===first?"missed":"released",usedAt:at,evidence:point};
    }
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:state,change:point});
  }

  private advance(now:number,point:Point){
    check(now>=this.clock,"event_time",point.from,"接驳事件时刻倒退");
    this.clock=now;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open") continue;
      const first=progress(ticket);
      if(first>=0&&ticket.itinerary[first].depart<now) this.drop(ticket,first,"missed",now,point);
    }
  }

  cancel(event:Cancel,origin:Source){
    check(origin.dispatch,"dispatch",event.point.from,"调度来源才可撤销车票");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,event.point.from);
    check(ticket.status==="open","ticket_closed",event.point.from,"车票已经结束办理");
    this.drop(ticket,progress(ticket),"cancelled",event.at,event.point);
  }

  /**
   * 复核台凭已收齐的临时通行材料办理一次联程改签：
   * - 已实乘段原样保留（含核销证据），绝不由入口重发路线；
   * - 释放原未乘预留，只新增唯一一个车次票段（一次改签不占两个车次的无条件承诺）；
   * - 新段的换乘时刻与后续车载核销公式一致，并复核新段之后能否按材料走到终站；
   * - 变更依据（材料编号 + 本记录字节点）写入 ticket.changes，回查票单可见。
   */
  applyReroute(event:ChangeDecision,board:PassageBoard,pointOf?:(id:string)=>Point|null){
    const byte=event.point.from;
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open","ticket_closed",byte,"车票已经结束办理，不能再次改签");
    const trip=this.schedule.trip(event.trip,byte);
    const firstIdx=trip.calls.findIndex(c=>c.stop===event.from);
    const lastIdx=trip.calls.findIndex(c=>c.stop===event.to);
    check(firstIdx>=0&&lastIdx>firstIdx,"change_segment",byte,"改签新车次的上下车站点不在该车次上");
    const segment:Leg={trip:trip.id,first:firstIdx,last:lastIdx};
    const boarding=trip.calls[firstIdx];
    const ending=trip.calls[lastIdx];
    const prefix=ticket.itinerary.filter(c=>c.state==="boarded");
    check(prefix.length>0,"change_not_started",byte,"只能为已经起程、存在实乘段的旅客接续，不能从入口重新发路线");
    const previous=prefix[prefix.length-1];

    // 原未乘票段全部退出预留并释放席位；它们被本次变更记录留痕
    const superseded:ChangeRecord["superseded"]=[];
    for(const old of ticket.itinerary.slice(prefix.length)){
      if(old.state==="reserved") this.loads.apply({segment:old.segment,use:ticket.load},"release");
      superseded.push({trip:old.segment.trip,from:old.from,to:old.to,state:old.state});
    }

    let transfer:Walk|null=null;
    let sameVehicle=false;
    if(previous.segment.trip===trip.id&&previous.to===event.from&&previous.segment.last===firstIdx){
      sameVehicle=true;
    }else{
      transfer=this.schedule.walking(previous.to).find(w=>w.to===event.from)??null;
      check(transfer,"change_transfer",byte,`最后实乘站 ${previous.to} 到新车上车站 ${event.from} 没有登记换乘通道`);
      const allowed=board.allows({from:transfer.from,to:transfer.to},previous.arrive,
        {want:{from:transfer.from,to:transfer.to},chairs:ticket.load.chairs,base:transfer});
      check(allowed.ok,"change_passage",byte,"临时通行材料不支持该换乘："+allowed.reasons.join(","));
    }
    const wait=sameVehicle?0:this.schedule.stop(event.from).minimum+(transfer?.minutes??0);
    check(previous.arrive+wait<=boarding.depart,"change_time",byte,"从最后实乘段到改签车次的换乘时间不足");

    // 新车段之后到终站的收尾步行必须在现行材料下走得通（允许一段步行，不再承诺第二个车次）
    const completion=walkCompletion(this.schedule,board,ending.stop,ending.arrive,ticket.destination,ticket.load.chairs);
    check(completion.ok,"change_completion",byte,"变更后无法凭有效通行材料抵达 "+ticket.destination+"："+completion.reasons.join(","));

    const basisIds=[...new Set([...event.basis,...completion.basis])];
    const basis:ChangeBasisRef[]=[];
    for(const id of basisIds){
      const material=board.material(id);
      check(material,"basis_unknown",byte,"变更依据的临时通行材料未收齐："+id);
      basis.push({id:material.id,split:material.split,kind:material.kind,point:pointOf?.(id)??null});
    }
    check(basis.length>0,"basis_missing",byte,"本次改签必须引用至少一份有效临时通行材料");

    // 唯一新增承诺：一个车次、一个区间，按同行组席位占用
    this.loads.apply({segment,use:ticket.load},"reserve");
    const added:Coupon={segment,from:boarding.stop,to:ending.stop,depart:boarding.depart,arrive:ending.arrive,
      fare:trip.fare,transfer,state:"reserved",usedAt:null,evidence:null};
    const record:ChangeRecord={at:event.at,point:event.point,added,superseded,basis};
    this.byId.set(ticket.id,{...ticket,itinerary:[...prefix,added],changes:[...ticket.changes,record],
      change:event.point,status:"open"});
  }

  board(event:Swipe,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open","ticket_closed",byte,"车票已经结束办理");
    const current=progress(ticket);
    const coupon=ticket.itinerary[current];
    check(coupon&&coupon.segment.trip===event.trip&&coupon.from===event.stop,"coupon",byte,"车次或上车站点与票段不一致");
    const previous=ticket.itinerary[current-1];
    const sameVehicle=Boolean(previous&&previous.state==="boarded"&&
      previous.segment.trip===coupon.segment.trip&&previous.to===coupon.from&&
      previous.segment.last===coupon.segment.first);
    if(current>0&&previous){
      if(sameVehicle){
        // 同车相邻区间接续：旅客未下车，按公布的到达/发车时刻核销，不另计进站与步行时间
        check(previous.arrive<=event.at,"transfer_time",byte,"同车接续的核销时刻早于上一区间到达");
      }else{
        const wait=this.schedule.stop(event.stop).minimum+(coupon.transfer?.minutes??0);
        check(previous.state==="boarded"&&previous.arrive+wait<=event.at,"transfer_time",byte,"当前乘客尚未完成上一段换乘");
      }
    }else{
      check(ticket.issued<=event.at,"boarding_time",byte,"上车不能早于出票");
    }
    check(event.at<=coupon.depart,"boarding_time",byte,"核销晚于本班发车");
    check(!ticket.load.chairs||event.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
    this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    const itinerary=setLeg(ticket,current,"boarded",event.at,event.point);
    const complete=itinerary.every(ride=>ride.state==="boarded");
    this.byId.set(ticket.id,{...ticket,itinerary,status:complete?"complete":"open",change:event.point});
  }

  inspect(now:number){
    check(now>=this.clock,"event_time",0,"查询时间早于已接收的最后事件");
    return [...this.byId.values()].map(ticket=>{
      const index=progress(ticket);
      return {id:ticket.id,status:ticket.status,party:ticket.party,
        next:index<0?null:ticket.itinerary[index].segment.trip,
        noShow:ticket.status==="open"&&index>=0&&ticket.itinerary[index].depart<now};
    });
  }
}
