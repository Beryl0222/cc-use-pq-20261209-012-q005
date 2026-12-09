import {check} from "../stream/table.js";
import {order} from "../stream/values.js";
import {minuteLimit,type Timetable,type Walk} from "./timetable.js";
import {type Leg,type Load} from "../ride/capacity.js";
import {type PassageBoard,type PassageCheck,type EdgeRef} from "./passages.js";

export interface RouteMoveCheck extends PassageCheck {}

export interface RouteLeg {
  mode:"ride"|"walk";
  from:string;
  to:string;
  /** ride 时的车次与区间 */
  trip?:string;
  segment?:Leg;
  depart?:number;
  arrive?:number;
  fare?:number;
  /** walk 时的公布分钟与通道 */
  minutes?:number;
  walk?:Walk;
  split?:string;
  entryAt?:number;
  /** 该移动自身的约束检查 */
  checks:RouteMoveCheck[];
}

export interface ReliefRoute {
  id:string;
  legs:RouteLeg[];
  startAt:number;
  endAt:number;
  fare:number;
  minutesOnFoot:number;
  /** 本次需要新占用的车次数（不含已实乘段） */
  newRides:number;
  /** 所有硬性约束（方向/时段/无障碍/换乘时间/容量）是否通过 */
  mechanicallyFeasible:boolean;
  /** 容量检查结果 */
  capacityOk:boolean;
  /** 依赖的通行材料编号（使路径走得通的开通/方向材料） */
  basis:string[];
  /** 失败原因码 */
  blockedReasons:string[];
  rankKey:string;
}

export interface RerouteSeed {
  /** 锚点站：最后实乘段终点或现场确认站 */
  anchor:string;
  /** 到达锚点的最早时刻（实乘段公布到达时刻或现场报告时刻） */
  earliest:number;
  /** 最后一段已实乘票段（用于同车接续与换乘时间复算） */
  previous?:{trip:string;segment:Leg;arrive:number};
  /** 复核时刻：已过发车时刻的同车接续不再可承诺 */
  now:number;
}

export type Fits=(segment:Leg,use:Load)=>{ok:boolean;code:string;detail:string};

export interface SearchOptions {
  destination:string;
  by:number;
  load:Load;
  board:PassageBoard;
  fits:Fits;
  limit?:number;
  workBudget?:number;
}

interface DfsState {
  stop:string;
  time:number;
  arrivedByRide:boolean;
  legs:RouteLeg[];
  usedTrips:Set<string>;
  newRides:number;
  foot:number;
  fare:number;
  basis:Set<string>;
  reasons:Set<string>;
}

/**
 * 从已知锚点出发枚举仍能抵达终站的分段路线。
 * 与初次 plan 的区别：允许步行作为最后一段；通行通道受临时材料板约束；
 * 已实乘车次的相邻区间可作同车接续（不重复计进站时间）。
 */
export function findReliefRoutes(schedule:Timetable,seed:RerouteSeed,opts:SearchOptions):ReliefRoute[]{
  const {destination,by,load,board,fits}=opts;
  const limit=opts.limit??12;
  const budget=opts.workBudget??120_000;
  const results:ReliefRoute[]=[];
  let work=0;
  const riddenTrips=new Set<string>();
  if(seed.previous) riddenTrips.add(seed.previous.trip);

  function emit(state:DfsState){
    const blocked=[...state.reasons];
    const capacityOk=!blocked.includes("capacity");
    const mechanicallyFeasible=blocked.length===0;
    const route:ReliefRoute={
      id:"",legs:state.legs.map(l=>({...l,checks:l.checks.map(c=>({...c}))})),
      startAt:seed.earliest,endAt:state.time,fare:state.fare,minutesOnFoot:state.foot,
      newRides:state.newRides,mechanicallyFeasible,capacityOk,
      basis:[...state.basis].sort(order),blockedReasons:blocked.sort(order),
      rankKey:""
    };
    route.rankKey=route.legs.map(l=>l.mode==="ride"?`R${l.trip}/${l.segment!.first}-${l.segment!.last}`:`W${l.from}-${l.to}`).join("|");
    route.id=route.rankKey;
    results.push(route);
    results.sort((a,b)=>
      Number(b.mechanicallyFeasible)-Number(a.mechanicallyFeasible)||
      a.endAt-b.endAt||a.newRides-b.newRides||a.minutesOnFoot-b.minutesOnFoot||a.fare-b.fare||
      order(a.rankKey,b.rankKey));
    if(results.length>limit) results.pop();
  }

  function walkChecks(w:Walk,entryAt:number):{checks:RouteMoveCheck[];reasons:string[];basis:string[];split?:string}{
    const edge:EdgeRef={from:w.from,to:w.to};
    const allowed=board.allows(edge,entryAt,{want:edge,chairs:load.chairs,base:w});
    const checks:RouteMoveCheck[]=allowed.checks.map(c=>({...c}));
    const basis=allowed.checks.flatMap(c=>c.materialIds);
    const split=board.statesForEdge(edge,entryAt).map(s=>s.split)[0];
    return {checks,reasons:allowed.reasons,basis,split};
  }

  function dfs(state:DfsState){
    check(++work<=budget,"search_budget",0,"接续路线过多，请缩小复核范围");
    if(state.stop===destination){
      if(state.legs.length) emit(state);
      return;
    }
    if(state.legs.length>=6||state.newRides>3) return;

    // 0) 已实乘车次的同车相邻区间接续（旅客仍在车上，无需重新进站换乘）
    if(state.legs.length===0&&seed.previous){
      const prev=seed.previous;
      const trip=schedule.trip(prev.trip);
      const callIndex=prev.segment.last; // 上一实乘段终点调用的下标
      const atCall=trip.calls[callIndex];
      if(atCall&&atCall.stop===seed.anchor&&callIndex+1<trip.calls.length){
        const nextCall=trip.calls[callIndex+1];
        if(seed.now<=atCall.depart&&atCall.arrive<=atCall.depart&&nextCall.arrive<=by){
          const segment:Leg={trip:trip.id,first:callIndex,last:callIndex+1};
          const cap=fits(segment,load);
          const checks:RouteMoveCheck[]=[{code:"same_vehicle",ok:true,
            detail:"延续已乘 "+trip.id+" 同车至 "+nextCall.stop+"，无需重新换乘",materialIds:[]}];
          if(!cap.ok) checks.push({code:"capacity",ok:false,detail:cap.detail,materialIds:[]});
          const next:DfsState={
            stop:nextCall.stop,time:nextCall.arrive,arrivedByRide:true,
            legs:[...state.legs,{mode:"ride",from:atCall.stop,to:nextCall.stop,trip:trip.id,segment,
              depart:atCall.depart,arrive:nextCall.arrive,fare:trip.fare,checks}],
            usedTrips:new Set(state.usedTrips).add(trip.id),newRides:state.newRides+1,
            foot:state.foot,fare:state.fare+trip.fare,basis:new Set(state.basis),
            reasons:new Set(state.reasons)
          };
          if(!cap.ok) next.reasons.add("capacity");
          dfs(next);
        }
      }
    }

    // 1) 步行通道移动（含临时材料的方向 / 无障碍 / 时段约束）
    for(const w of schedule.walking(state.stop)){
      const entryAt=state.time;
      const inspected=walkChecks(w,entryAt);
      const arrive=state.time+w.minutes;
      if(arrive>minuteLimit) continue;
      const leg:RouteLeg={mode:"walk",from:w.from,to:w.to,minutes:w.minutes,walk:w,
        entryAt,split:inspected.split,checks:inspected.checks};
      const next:DfsState={
        stop:w.to,time:arrive,arrivedByRide:false,
        legs:[...state.legs,leg],usedTrips:new Set(state.usedTrips),newRides:state.newRides,
        foot:state.foot+w.minutes,fare:state.fare,
        basis:new Set([...state.basis,...inspected.basis]),
        reasons:new Set([...state.reasons,...inspected.reasons])
      };
      dfs(next);
    }

    // 2) 班车移动：进站时间一律计入；若上一移动是步行，state.time 已含步行分钟，
    //    与车载核销公式 previous.arrive + walk.minutes + 上车站.minimum 对齐。
    const earliest=state.time+schedule.stop(state.stop).minimum;
    for(const {trip,index} of schedule.next(state.stop,earliest)){
      const boarding=trip.calls[index];
      if(boarding.depart>=by) break;
      if(state.usedTrips.has(trip.id)) continue;
      if(load.chairs&&!schedule.stop(boarding.stop).stepFree) continue;
      for(let last=index+1;last<trip.calls.length;last++){
        const end=trip.calls[last];
        if(end.arrive>by) break;
        if(load.chairs&&!schedule.stop(end.stop).stepFree) continue;
        const segment:Leg={trip:trip.id,first:index,last};
        const cap=fits(segment,load);
        const checks:RouteMoveCheck[]=[];
        if(!cap.ok) checks.push({code:"capacity",ok:false,detail:cap.detail,materialIds:[]});
        const leg:RouteLeg={mode:"ride",from:boarding.stop,to:end.stop,trip:trip.id,segment,
          depart:boarding.depart,arrive:end.arrive,fare:trip.fare,checks};
        const next:DfsState={
          stop:end.stop,time:end.arrive,arrivedByRide:true,
          legs:[...state.legs,leg],usedTrips:new Set(state.usedTrips).add(trip.id),
          newRides:state.newRides+1,foot:state.foot,fare:state.fare+trip.fare,
          basis:new Set(state.basis),reasons:new Set(state.reasons)
        };
        if(!cap.ok) next.reasons.add("capacity");
        dfs(next);
      }
    }
  }

  dfs({stop:seed.anchor,time:seed.earliest,arrivedByRide:Boolean(seed.previous),
    legs:[],usedTrips:new Set(riddenTrips),newRides:0,foot:0,fare:0,
    basis:new Set(),reasons:new Set()});
  // 同一路线可能经不同枚举重复；按 rankKey 去重保留排序后的最优副本
  const dedup=new Map<string,ReliefRoute>();
  for(const route of results){
    const prior=dedup.get(route.rankKey);
    if(!prior||(Number(route.mechanicallyFeasible)>Number(prior.mechanicallyFeasible))||
      route.endAt<prior.endAt) dedup.set(route.rankKey,route);
  }
  return [...dedup.values()].sort((a,b)=>
    Number(b.mechanicallyFeasible)-Number(a.mechanicallyFeasible)||a.endAt-b.endAt||
    a.newRides-b.newRides||a.minutesOnFoot-b.minutesOnFoot||a.fare-b.fare||order(a.rankKey,b.rankKey))
    .slice(0,limit);
}

/** 供改签落账前复核：新车段之后是否能沿有效通道步行到终站（允许一段步行收尾）。 */
export function walkCompletion(schedule:Timetable,board:PassageBoard,from:string,at:number,
  destination:string,chairs:number):{ok:boolean;reasons:string[];basis:string[]}{
  if(from===destination) return {ok:true,reasons:[],basis:[]};
  const direct=schedule.walking(from).find(w=>w.to===destination);
  if(!direct) return {ok:false,reasons:["no_walk_completion"],basis:[]};
  const allowed=board.allows({from:direct.from,to:direct.to},at,{want:{from:direct.from,to:direct.to},chairs,base:direct});
  return {ok:allowed.ok,reasons:allowed.reasons,basis:allowed.checks.flatMap(c=>c.materialIds)};
}
