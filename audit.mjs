// Inspect a Sentry transaction locally. Only explicit stable read keys qualify as repeats.
export function audit(event, keyField="ledger.snapshot"){
  const completed=new Map(),rows=[];
  let calls=0,tools=0,errors=0,input=0,output=0,replayed=0;
  for(const s of [...event.spans].sort((a,b)=>a.start_timestamp-b.start_timestamp)){
    const d=s.data||{},key=d[keyField];
    if(s.op==="gen_ai.execute_tool"){
      tools++;
      // Reading the order is only a prerequisite. A fulfilled request needs a terminal result.
      const terminal=d["ledger.workflow"]!=="order_support" ||
        ["read_pickup_desk","track_parcel"].includes(d["gen_ai.tool.name"]);
      if(terminal && s.status==="ok" && key!=null) completed.set(key,Math.min(completed.get(key)??Infinity,s.timestamp));
      else if(s.status && s.status!=="ok") errors++;
    }
    if(s.op!=="gen_ai.chat") continue;
    const i=d["gen_ai.usage.input_tokens"],o=d["gen_ai.usage.output_tokens"];
    if(![i,o].every(n=>Number.isSafeInteger(n)&&n>=0)) throw Error("Missing or invalid token usage");
    const repeat=key!=null && completed.get(key)<=s.start_timestamp;
    if(repeat) replayed+=i+o;
    calls++; input+=i; output+=o;
    rows.push({turn:d["ledger.turn"]??calls,key,repeat,input:i,output:o,span:s.span_id});
  }
  if(!calls) throw Error("No gen_ai.chat spans found");
  return {calls,tools,errors,input,output,total:input+output,replayed,rows};
}
