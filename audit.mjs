// Offline triage for immutable, versioned reads. Never suppress or execute a tool here.
// Legacy status mode is for tools whose OK response guarantees a complete result.
export function audit(event, keyField="ledger.snapshot", options={}){
  if(!Array.isArray(event?.spans)) throw Error("Expected a transaction with a spans array");
  const {scopeField="",validationField="ledger.answer_valid",strict=false,statusOnly=false,terminalTools=null}=options;
  if(!keyField || (strict && !validationField))throw Error("Specify a key and validation field");
  if(strict&&statusOnly)throw Error("Choose just one validation mode");
  if(terminalTools!=null&&(!Array.isArray(terminalTools)||terminalTools.some(t=>typeof t!=="string"||!t.trim())))throw Error("Expected final tool names");
  let trace=event.contexts?.trace?.trace_id;
  const allowed=terminalTools==null?null:new Set(terminalTools);
  if(strict&&!allowed?.size)throw Error("Strict mode requires an explicit list of final read tools");
  const valid=x=>(typeof x==="string"&&x.trim().length>0)||Number.isSafeInteger(x);
  const text=x=>typeof x==="string"?x:"";
  const calls=[],tools=[],rows=[],seen=new Set();
  let input=0,output=0,replayed=0,errors=0;
  for(const [position,s] of event.spans.entries()){
    if(!s||typeof s!=="object")throw Error("Invalid span");
    if(!["gen_ai.execute_tool","gen_ai.chat"].includes(s.op))continue;
    if(valid(s.trace_id)){
      trace??=s.trace_id;
      if(trace!==s.trace_id)throw Error("Mixed trace IDs in one transaction");
    }
    if(valid(s.span_id)){
      if(seen.has(s.span_id))throw Error("Duplicate span ID");
      seen.add(s.span_id);
    }
    const d=s.data??{},key=d[keyField],scope=scopeField?d[scopeField]:"";
    const workflow=text(d["ledger.workflow"]);
    const id=valid(key)&&(!scopeField||valid(scope))?JSON.stringify([workflow,scope,key]):null;
    const start=s.start_timestamp,end=s.timestamp;
    const base={position:position+1,id,key:valid(key)?key:null,span:s.span_id,turn:d["ledger.turn"],start};
    if(s.op==="gen_ai.chat"){
      const i=d["gen_ai.usage.input_tokens"],o=d["gen_ai.usage.output_tokens"];
      if(![i,o].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error("Missing or invalid token usage");
      if(d["gen_ai.usage.total_tokens"]!=null&&d["gen_ai.usage.total_tokens"]!==i+o)throw Error("Token totals disagree");
      calls.push({...base,input:i,output:o});
      input+=i;output+=o;
      if(!Number.isSafeInteger(input+output))throw Error("Invalid token total");
      continue;
    }
    const tool=text(d["gen_ai.tool.name"]);
    const terminal=allowed?allowed.has(tool):workflow!=="order_support"||["read_pickup_desk","track_parcel"].includes(tool);
    const flag=d[validationField];
    const reason=!terminal?"prerequisite":s.status!=="ok"?"failed":
      !statusOnly&&(strict||Object.hasOwn(d,validationField))&&flag!==true?(flag===false?"invalid":"unverified"):"ready";
    if(s.status&&s.status!=="ok")errors++;
    tools.push({...base,tool,end,reason});
  }
  if(!calls.length)throw Error("No gen_ai.chat spans found");
  // Process tool completions in end-time order. An in-flight read cannot justify a skip.
  const ordered=tools.filter(t=>t.id&&Number.isFinite(t.start)&&Number.isFinite(t.end)&&t.end>=t.start)
    .sort((a,b)=>a.end-b.end);
  const completed=new Map(),last=new Map(),prep=new Map();
  calls.sort((a,b)=>(Number.isFinite(a.start)?a.start:Infinity)-(Number.isFinite(b.start)?b.start:Infinity));
  let j=0;
  for(const c of calls){
    while(Number.isFinite(c.start)&&j<ordered.length&&ordered[j].end<=c.start){
      const t=ordered[j++];
      if(t.reason==="prerequisite"){prep.set(t.id,t);continue}
      last.set(t.id,t);
      if(t.reason==="ready"&&!completed.has(t.id))completed.set(t.id,t);
    }
    const eligible=c.id!==null&&Number.isFinite(c.start);
    const evidence=eligible?(completed.get(c.id)??last.get(c.id)??prep.get(c.id)):null;
    const repeat=evidence?.reason==="ready";
    if(repeat)replayed+=c.input+c.output;
    rows.push({turn:c.turn??rows.length+1,key:c.key,input:c.input,output:c.output,span:c.span,repeat,
      reason:!eligible?"unknown":evidence?.reason??"first",
      prior:evidence?{position:evidence.position,turn:evidence.turn,span:evidence.span,tool:evidence.tool,end:evidence.end}:null});
  }
  return {calls:calls.length,tools:tools.length,errors,input,output,total:input+output,replayed,rows};
}
