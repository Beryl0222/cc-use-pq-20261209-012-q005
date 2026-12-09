import {check,type Point} from "../stream/table.js";
import {code,digits,int,list,name,shape,unique} from "../stream/values.js";
import {minuteLimit,type Timetable,type Walk} from "./timetable.js";

/**
 * 临时通行材料（复核台收齐的封闭 / 解除 / 单向 / 无障碍开通通知）。
 * 每份材料只作用于一个切分 split；同一 split 的多份材料按时间合并，
 * 不同 split 的封闭与解除永远各自保留、互不覆盖。
 */
export type PassageKind="close"|"open"|"oneway"|"access";

export interface EdgeRef {from:string;to:string}

export interface PassageMaterial {
  id:string;
  split:string;
  edge:EdgeRef;
  kind:PassageKind;
  /** 生效起（含），整数分钟 */
  start:number;
  /** 生效止（不含） */
  end:number;
  /** oneway 通知允许的通行方向；其余种类为 null */
  dir:EdgeRef|null;
  /** access 通知是否临时授予无障碍通行 */
  stepFree:boolean;
  note:string|null;
}

export interface PassageCheck {code:string;ok:boolean;detail:string;materialIds:string[]}

export interface SplitState {
  split:string;
  edge:EdgeRef;
  materials:PassageMaterial[];
  closed:boolean;
  lifted:boolean;
  access:boolean;
  oneway:{dir:EdgeRef;materialId:string}|null;
  directionConflict:boolean;
  checks:PassageCheck[];
}

export const passageKinds:readonly PassageKind[]=["close","open","oneway","access"];

export function kindCode(value:unknown,at=0):PassageKind{
  check(typeof value==="string"&&(passageKinds as readonly string[]).includes(value),
    "passage_kind",at,"通行材料种类必须是 close/open/oneway/access");
  return value as PassageKind;
}

export function edgeRef(value:unknown,at=0):EdgeRef{
  const v=shape(value,["from","to"]);
  const from=code(v.from,at);
  const to=code(v.to,at);
  check(from!==to,"passage_edge",at,"通行切分的起终点不能相同");
  return {from,to};
}

function nullableEdge(value:unknown,at:number):EdgeRef|null{
  return value===null?null:edgeRef(value,at);
}

/** 解析一份 JSON 通行材料（字段与复核单约定一致）。 */
export function material(raw:unknown,at=0):PassageMaterial{
  const v=shape(raw,["id","split","edge","kind","start","end","dir","stepFree","note"]);
  const id=code(v.id,at);
  const split=code(v.split,at);
  const edge=edgeRef(v.edge,at);
  const kind=kindCode(v.kind,at);
  const start=int(v.start,0,minuteLimit,at);
  const end=int(v.end,start+1,minuteLimit,at);
  const dir=nullableEdge(v.dir,at);
  check(typeof v.stepFree==="boolean","boolean",at,"无障碍标志必须是布尔值");
  if(kind==="oneway") check(dir,"passage_dir",at,"单向通行通知必须给出允许方向");
  else check(dir===null,"passage_dir",at,"只有单向通知可以携带方向");
  if(kind==="access") check(v.stepFree===true,"passage_access",at,"无障碍开通材料必须声明 stepFree=true");
  const note=v.note===null?null:name(v.note,at);
  return {id,split,edge,kind,start,end,dir,stepFree:v.stepFree,note};
}

/** 解析 TSV `pass` 行的字段（kind 之后的十个字段）。 */
export function materialCells(cells:readonly string[],at:number):PassageMaterial{
  check(cells.length===10,"arity",at,"通行材料列数不符");
  const [id,split,from,to,kind,start,end,dirFrom,dirTo,access]=cells;
  const edge={from:code(from,at),to:code(to,at)};
  const dir=dirFrom==="-"&&dirTo==="-"?null:{from:code(dirFrom,at),to:code(dirTo,at)};
  return material({id,split,edge,kind:kindCode(kind,at),
    start:digits(start,0,minuteLimit,at),end:digits(end,1,minuteLimit,at),
    dir,stepFree:access==="1",note:null},at);
}

export function materialsDocument(raw:unknown){
  const v=shape(raw,["label","at","materials"]);
  const at=int(v.at,0,minuteLimit);
  const materials=list(v.materials,400).map((row,i)=>material(row,i));
  return {label:name(v.label),at,materials};
}

/** 把材料登记到班车网络：切分必须对应已登记的步行通道，方向必须沿该通道。 */
export function validateMaterials(schedule:Timetable,items:readonly PassageMaterial[]){
  unique(items,m=>m.id,"material_duplicate");
  const splitEdge=new Map<string,EdgeRef>();
  for(const m of items){
    const walk=schedule.walking(m.edge.from).find(w=>w.to===m.edge.to);
    check(walk,"passage_unknown_edge",0,"临时材料指向未登记的步行通道 "+m.edge.from+"->"+m.edge.to);
    const prior=splitEdge.get(m.split);
    check(!prior||(prior.from===m.edge.from&&prior.to===m.edge.to),
      "split_conflict",0,"同一切分 "+m.split+" 的材料指向了不同通道");
    splitEdge.set(m.split,m.edge);
    if(m.dir){
      const along=m.dir.from===m.edge.from&&m.dir.to===m.edge.to;
      const against=m.dir.from===m.edge.to&&m.dir.to===m.edge.from;
      check(along||against,"passage_dir",0,"单向方向不在该通道的两个端点之间");
    }
  }
}

function active(m:PassageMaterial,at:number){return m.start<=at&&at<m.end;}

function canonical(m:PassageMaterial){return JSON.stringify(m);}

/**
 * 合并后的通行状态板。构造时按 split 分组保留全部材料；
 * 相同编号且内容一致的材料去重，同号不同内容视为冲突。
 */
export class PassageBoard {
  private readonly bySplit=new Map<string,PassageMaterial[]>();
  private readonly byId=new Map<string,PassageMaterial>();
  constructor(items:readonly PassageMaterial[]=[]){
    for(const m of items){
      const prior=this.byId.get(m.id);
      if(prior){
        check(canonical(prior)===canonical(m),"material_conflict",0,"同号通行材料内容不一致 "+m.id);
        continue;
      }
      this.byId.set(m.id,m);
      const group=this.bySplit.get(m.split)??[];
      group.push(m);
      this.bySplit.set(m.split,group);
    }
  }
  static merge(...lists:readonly (readonly PassageMaterial[])[]){
    return new PassageBoard(lists.flat());
  }
  material(id:string){return this.byId.get(id);}
  materials(){return [...this.byId.values()];}
  splits(){return [...this.bySplit.keys()].sort();}
  groups(split:string){return this.bySplit.get(split)??[];}
  /** 某切分在时刻 at 的合并状态（封闭与解除按同切分时间窗合并，不做整体覆盖）。 */
  state(split:string,at:number):SplitState{
    const items=this.groups(split);
    check(items.length,"split_unknown",0,"找不到通行切分 "+split);
    const edge=items[0].edge;
    const checks:PassageCheck[]=[];
    const live=items.filter(m=>active(m,at));
    const closes=live.filter(m=>m.kind==="close");
    const opens=live.filter(m=>m.kind==="open");
    const accesses=live.filter(m=>m.kind==="access"&&m.stepFree);
    const oneways=live.filter(m=>m.kind==="oneway"&&m.dir);
    const dirs=new Map<string,PassageMaterial>();
    for(const m of oneways){dirs.set(m.dir!.from+"->"+m.dir!.to,m);}
    const directionConflict=dirs.size>1;
    const oneway=dirs.size===1?[...dirs.values()][0]:null;
    const closed=closes.length>0&&opens.length===0;
    if(closes.length){
      checks.push({code:"passage_closed",ok:!closed,
        detail:closed?"切分 "+split+" 在 "+at+" 分处于封闭时段":"封闭通知被同切分的解除通知覆盖",
        materialIds:closes.map(m=>m.id)});
    }
    if(opens.length){
      checks.push({code:"passage_open",ok:true,detail:"切分 "+split+" 已按解除通知开放",materialIds:opens.map(m=>m.id)});
    }
    if(directionConflict){
      checks.push({code:"direction_conflict",ok:false,detail:"切分 "+split+" 同时存在冲突的单向通知",
        materialIds:oneways.map(m=>m.id)});
    }else if(oneway){
      checks.push({code:"direction_oneway",ok:false,
        detail:"切分 "+split+" 在该时段只允许 "+oneway.dir!.from+"->"+oneway.dir!.to+" 方向",
        materialIds:[oneway.id]});
    }
    if(accesses.length){
      checks.push({code:"passage_access",ok:true,detail:"临时无障碍通道已开通",materialIds:accesses.map(m=>m.id)});
    }
    return {split,edge,materials:items,closed,lifted:opens.length>0,access:accesses.length>0,
      oneway:oneway?{dir:oneway.dir!,materialId:oneway.id}:null,directionConflict,checks};
  }
  /** 治理某条物理步行通道的全部切分（一条通道可被多个切分覆盖）。 */
  statesForEdge(edge:EdgeRef,at:number):SplitState[]{
    return this.splits().map(s=>this.state(s,at)).filter(s=>s.edge.from===edge.from&&s.edge.to===edge.to);
  }
  /**
   * 判断在 at 分进入通道 edge、按 want 方向通行、是否需要无障碍。
   * 返回每项约束的检查结果；ok 为所有切分与基础通道条件的合取。
   */
  allows(edge:EdgeRef,at:number,opts:{want?:EdgeRef;chairs?:number;base?:Walk}={}):{ok:boolean;reasons:string[];checks:PassageCheck[];states:SplitState[]}{
    const want=opts.want??edge;
    const states=this.statesForEdge(edge,at);
    const checks:PassageCheck[]=[];
    const reasons:string[]=[];
    if(opts.base&&opts.chairs&&opts.chairs>0&&!opts.base.stepFree&&!states.some(s=>s.access)){
      checks.push({code:"access_required",ok:false,detail:"该步行通道不是无障碍通道且无有效临时无障碍材料",materialIds:[]});
      reasons.push("access_required");
    }
    for(const state of states){
      for(const check of state.checks){
        if(check.code==="direction_oneway"&&state.oneway){
          const d=state.oneway.dir;
          const matches=d.from===want.from&&d.to===want.to;
          checks.push({...check,ok:matches,detail:matches?check.detail:
            "单向时段内通行方向应为 "+d.from+"->"+d.to+"，实际需要 "+want.from+"->"+want.to});
          if(!matches) reasons.push("direction_blocked");
        }else if(!check.ok){
          checks.push(check);
          reasons.push(check.code);
        }else{
          checks.push(check);
        }
      }
    }
    return {ok:reasons.length===0,reasons:[...new Set(reasons)],checks,states};
  }
}

/** 车载来件中累积的通行材料登记簿（随运营包事务克隆与切换）。 */
export class PassageBook {
  private readonly items:PassageMaterial[]=[];
  private readonly points=new Map<string,Point>();
  constructor(old?:PassageBook){
    if(old){
      this.items.push(...old.items);
      for(const [id,point] of old.points) this.points.set(id,point);
    }
  }
  clone(){return new PassageBook(this);}
  add(m:PassageMaterial,point?:Point){
    this.items.push(m);
    if(point) this.points.set(m.id,point);
  }
  list(){return [...this.items];}
  pointOf(id:string):Point|null{return this.points.get(id)??null;}
  board(){return new PassageBoard(this.items);}
}
