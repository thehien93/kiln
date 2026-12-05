import http from 'node:http'; import fs from 'node:fs';
const [port, mode, out] = [Number(process.argv[2]), process.argv[3], process.argv[4]];
const h={task_id:'demo#1',run_id:'r-0001',stage:'implement',attempt:1,agent:{runtime:'codex',model:'m'},status:'done',summary:'ok',completed_steps:[],next_steps:[],files_touched:[],decisions:[],dead_ends:[],notes:[],open_questions:[],blocker:null,verify_ref:null,context_pointers:[]};
http.createServer((req,res)=>{const ch=[];req.on('data',c=>ch.push(c));req.on('end',()=>{
 fs.appendFileSync(out,JSON.stringify({m:req.method,u:req.url,body:Buffer.concat(ch).toString().slice(0,1500)})+'\n');
 const E=(c,t,m,x={})=>{res.writeHead(c,{'content-type':'application/json',...x});res.end(JSON.stringify({error:{type:t,message:m,code:t}}))};
 if(mode==='429') return E(429,'rate_limit_exceeded','mock rate limit',{'retry-after':'0'});
 if(mode==='401') return E(401,'invalid_api_key','Incorrect API key provided');
 if(mode==='404') return E(404,'model_not_found','The model nope does not exist');
 if(mode==='ctx') return E(400,'context_length_exceeded','Your input exceeds the context window of this model');
 if(!req.url.includes('responses')){return E(404,'x','nf')}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const s=(t,d)=>res.write(`event: ${t}\ndata: ${JSON.stringify({type:t,...d})}\n\n`);
 const r={id:'resp_1',object:'response',status:'in_progress',model:'m',output:[]};
 s('response.created',{response:r});
 const item={id:'msg_1',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify(h),annotations:[]}]};
 s('response.output_item.added',{output_index:0,item:{...item,content:[],status:'in_progress'}});
 s('response.output_item.done',{output_index:0,item});
 s('response.completed',{response:{...r,status:'completed',output:[item],usage:{input_tokens:1000,input_tokens_details:{cached_tokens:500},output_tokens:50,output_tokens_details:{reasoning_tokens:0},total_tokens:1050}}});
 res.end();
});}).listen(port,'127.0.0.1');
