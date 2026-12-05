import http from 'node:http'; import fs from 'node:fs';
const [port, mode, out] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
let n=0;
function sse(res, evs){ res.writeHead(200,{'content-type':'text/event-stream'}); for(const [e,d] of evs) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); res.end(); }
function j(res,code,type,message,extra={}){res.writeHead(code,{'content-type':'application/json',...extra});res.end(JSON.stringify({type:'error',error:{type,message}}));}
http.createServer((req,res)=>{ const ch=[]; req.on('data',c=>ch.push(c)); req.on('end',()=>{
  const body=Buffer.concat(ch).toString(); fs.appendFileSync(out, JSON.stringify({m:req.method,u:req.url,body:body.slice(0,3000)})+'\n');
  n++;
  if(mode==='err400') return j(res,400,'invalid_request_error','mock bad request');
  if(mode==='429') return j(res,429,'rate_limit_error','mock rate limit',{'retry-after':'0'});
  if(mode==='529') return j(res,529,'overloaded_error','Overloaded');
  if(mode==='401') return j(res,401,'authentication_error','invalid x-api-key');
  if(mode==='404') return j(res,404,'not_found_error','model: nope');
  if(mode==='ctx') return j(res,400,'invalid_request_error','prompt is too long: 250000 tokens > 200000 maximum');
  let b={}; try{b=JSON.parse(body)}catch{}
  if(!b.messages || b.stream!==true){ res.writeHead(200,{'content-type':'application/json'}); return res.end(JSON.stringify({id:'msg_1',type:'message',role:'assistant',model:b.model||'m',content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:5,output_tokens:2}})); }
  const toolNames=(b.tools||[]).map(t=>t.name);
  const hasSO=toolNames.includes('StructuredOutput');
  const lastIsToolResult = JSON.stringify(b.messages.at(-1)).includes('tool_result');
  const handoff={task_id:'demo#1',run_id:'r-0001',stage:'implement',attempt:1,agent:{runtime:'claude',model:'m'},status:'done',summary:'ok',completed_steps:[],next_steps:[],files_touched:[],decisions:[],dead_ends:[],notes:[],open_questions:[],blocker:null,verify_ref:null,context_pointers:[]};
  const msg={id:'msg_'+n,type:'message',role:'assistant',model:b.model||'m',content:[],stop_reason:null,usage:{input_tokens:100,output_tokens:1}};
  if(hasSO && !lastIsToolResult && mode!=='text'){
    sse(res,[['message_start',{type:'message_start',message:msg}],
     ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_1',name:'StructuredOutput',input:{}}}],
     ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify(mode==='badso'?{foo:1}:handoff)}}],
     ['content_block_stop',{type:'content_block_stop',index:0}],
     ['message_delta',{type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:50}}],['message_stop',{type:'message_stop'}]]);
  } else {
    sse(res,[['message_start',{type:'message_start',message:msg}],
     ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}],
     ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'done'}}],
     ['content_block_stop',{type:'content_block_stop',index:0}],
     ['message_delta',{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}}],['message_stop',{type:'message_stop'}]]);
  }
});}).listen(port,'127.0.0.1');
