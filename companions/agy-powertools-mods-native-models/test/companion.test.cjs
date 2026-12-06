'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {once}=require('node:events');
const {pathToFileURL}=require('node:url');
const {activate}=require('../native-provider.cjs');
const {createConnectionsStore}=require('../lib/connections.cjs');
const {probeTools}=require('../lib/engine/tool-probe.cjs');
const {generate}=require('../lib/engine/provider.cjs');
const {createApi}=require('../lib/api.cjs');
function temp(t){const p=fs.mkdtempSync(path.join(os.tmpdir(),'native-companion-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
async function server(t,handler){const s=http.createServer((req,res)=>Promise.resolve(handler(req,res)).catch(e=>{res.writeHead(500);res.end(e.message);}));s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>{s.closeAllConnections();s.close();});return `http://127.0.0.1:${s.address().port}/v1`;}
async function json(req){let raw='';for await(const chunk of req)raw+=chunk;return JSON.parse(raw||'{}');}
function chunk(res,text){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:text},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');}
test('companion exports v1 without any Powertools internal dependency',async t=>{
 const dataDir=temp(t);let provider,panel;
 activate({apiVersion:1,protocol:'gemini-cloud-code-json-v1',dataDir,registerNativeModelProvider:value=>provider=value,registerSettingsPanel:value=>panel=value});
 assert.equal(typeof provider.generate,'function');assert.equal(typeof panel.request,'function');
 assert.throws(()=>activate({apiVersion:2}),/v1/);
 const source=fs.readFileSync(path.join(__dirname,'../native-provider.cjs'),'utf8');assert.doesNotMatch(source,/native-host|vendor|powertools\/lib|node_modules/);
 const {collect}=await import(pathToFileURL(path.join(__dirname,'../scripts/build-release.mjs')));assert.ok(collect().every(file=>!file.path.startsWith('vendor/')&&!file.path.startsWith('host-adapter/')));
});
test('saved sources remain reusable and native labels omit service address',async t=>{
 const dataDir=temp(t),encryption={seal:text=>({format:'test',value:Buffer.from(text).toString('base64')}),open:r=>Buffer.from(r.value,'base64').toString()};
 const store=createConnectionsStore({dataDir,encryption});const source=store.saveSource({baseUrl:'http://127.0.0.1:3434/v1',apiKey:'fixture-key',name:'Magpie'});
 const [model]=store.saveDiscoveredModels({sourceId:source.id,models:[{id:'auto/gpt-6-astra'}]});assert.equal(model.label,'auto/gpt-6-astra');assert.doesNotMatch(JSON.stringify(store.describeConnections()),/127\.0\.0\.1|fixture-key/);
 const reopened=createConnectionsStore({dataDir,encryption});assert.equal(reopened.getSourceConnection(source.id).apiKey,'fixture-key');assert.equal(reopened.listSources().selectedSourceId,source.id);
 const dispatch=createApi({store:reopened,engines:{discoverModels:async c=>{assert.equal(c.apiKey,'fixture-key');return [{id:'new'}];}}});assert.equal((await dispatch('POST','/api/discover',{sourceId:source.id})).models[0].id,'new');
});
test('local tool calls round trip through API-only engine',async t=>{
 let turn=0;const baseUrl=await server(t,async(req,res)=>{assert.equal(req.url,'/v1/chat/completions');const body=await json(req);turn++;
 if(turn===1){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'call1',type:'function',function:{name:'read_sample',arguments:'{}'}}]},finish_reason:'tool_calls'}]})+'\n\n');}
 else chunk(res,body.messages.at(-1).content);
 });
 assert.equal((await probeTools({baseUrl,model:'coder'},AbortSignal.timeout(5000))).ok,true);assert.equal(turn,2);
});
test('responses/chat discovery syncs service contextTokens automatically, replaces legacy service names, and clean UI omits chat/manual context',async t=>{
 const dataDir=temp(t),encryption={seal:text=>({format:'test',value:Buffer.from(text).toString('base64')}),open:r=>Buffer.from(r.value,'base64').toString()};
 // 1. Legacy "已保存服务 1" display name formats cleanly to host; new saved services default to host
 const profileFile=path.join(dataDir,'profiles.json');
 fs.writeFileSync(profileFile,JSON.stringify({version:1,selectedId:'p1',profiles:[{id:'p1',name:'已保存服务 1',baseUrl:'http://127.0.0.1:3425'}]}));
 const store=createConnectionsStore({dataDir,encryption});
 assert.equal(store.listSources().sources[0].name,'127.0.0.1:3425');
 const createdSource=store.saveSource({baseUrl:'http://127.0.0.1:8080/v1'});
 assert.equal(createdSource.name,'127.0.0.1:8080');

 // 2. Model omitted contextTokens falls back to DEFAULT_CONTEXT_TOKENS (512000); /api/discover auto-syncs updated contextTokens from Magpie
 store.saveDiscoveredModels({sourceId:'p1',models:[{id:'auto/no-ctx'}]});
 assert.equal(store.listConnections()[0].contextTokens,512000);
 assert.equal(store.describeConnections()[0].discoveredContextTokens,null);
 const baseUrl=await server(t,async(req,res)=>{
  if(req.url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'auto/no-ctx',context_window:1000000,supported_reasoning_efforts:['low','high']},{id:'auto/other',max_context_length:200000}]}));return;}
  res.writeHead(404);res.end();
 });
 const magpieSource=store.saveSource({baseUrl});
 store.saveDiscoveredModels({sourceId:magpieSource.id,models:[{id:'auto/no-ctx',contextTokens:500000}]});
 const api=createApi({store});
 assert.equal((await api('GET','/api/status')).version,'0.3.0');
 const discovered=await api('POST','/api/discover',{sourceId:magpieSource.id});
 assert.equal(discovered.syncedModels,1);
 assert.equal(discovered.restartRequired,true);
 const syncedRow=store.listConnections().find(item=>item.model==='auto/no-ctx'&&item.baseUrl===baseUrl);
 assert.equal(syncedRow.contextTokens,1000000);
 assert.deepEqual(syncedRow.reasoningEfforts,['low','high']);

 // 3. Static checks on redesigned UI HTML/JS
 const html=fs.readFileSync(path.join(__dirname,'../sidecars/native_models/ui.html'),'utf8');
 const js=fs.readFileSync(path.join(__dirname,'../sidecars/native_models/ui.js'),'utf8');
 assert.equal(html.includes('已保存服务'),false);
 assert.equal(js.includes('测试对话'),false);
 assert.equal(js.includes('上下文（K tokens）'),false);
 assert.equal(js.includes('测试工具调用'),true);
});

test('Responses format and reasoning effort continue to work',async t=>{
 const baseUrl=await server(t,async(req,res)=>{assert.equal(req.url,'/v1/responses');const body=await json(req);assert.equal(body.reasoning.effort,'high');res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'OK'}]}]}})+'\n\n');});
 const chunks=[];await generate({connection:{baseUrl,model:'coder',wireApi:'responses'},request:{contents:[{role:'user',parts:[{text:'hi'}]}]},reasoningEffort:'high',signal:AbortSignal.timeout(5000),onChunk:value=>chunks.push(value)});assert.match(JSON.stringify(chunks),/OK/);
});


const {isUnsupportedForcedToolChoiceError,withoutForcedToolChoice}=require('../lib/engine/provider-wire.cjs');
const forcedToolProblem='林夕 CC: claude-opus-5-5 does not support forced tool_choice; use auto or none';
function rejectForced(res,status=400,message=forcedToolProblem){res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify({error:{message}}));}
function responsesEvent(res,output){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output}})+'\n\n');}

test('companion forced-choice helpers preserve names and input payload',()=>{
 assert.equal(isUnsupportedForcedToolChoiceError(422,new Error(forcedToolProblem)),true);
 assert.equal(isUnsupportedForcedToolChoiceError(429,new Error(forcedToolProblem)),false);
 assert.equal(isUnsupportedForcedToolChoiceError(400,new Error('unsupported response format')),false);
 for(const payload of [null,undefined,42,'required',true])assert.equal(withoutForcedToolChoice(payload),null);
 for(const quote of ["'",'"','`'])assert.equal(isUnsupportedForcedToolChoiceError(400,new Error(`tool_choice: use ${quote}auto${quote}`)),true);
 const tools=[{type:'function',name:'read'},{type:'function',function:{name:'write'}}];
 const payload={tools,tool_choice:{type:'allowed_tools',mode:'required',tools:[{name:'write'}]},stream:true};
 const before=JSON.stringify(payload),fallback=withoutForcedToolChoice(payload);
 assert.deepEqual(fallback.tools,[tools[1]]);assert.equal(Object.hasOwn(fallback,'tool_choice'),false);assert.equal(JSON.stringify(payload),before);
 assert.deepEqual(withoutForcedToolChoice({tools,tool_choice:{type:'function',name:'read'}}).tools,[tools[0]]);
 assert.equal(withoutForcedToolChoice({tools,tool_choice:'none'}),null);
});

for(const wireApi of ['responses','chat']){
 test(`companion ${wireApi} probe handles exact forced-tool rejection and round trips sample`,async t=>{
  const received=[];const baseUrl=await server(t,async(req,res)=>{
   assert.equal(req.url,wireApi==='responses'?'/v1/responses':'/v1/chat/completions');
   const body=await json(req);received.push(body);
   if(received.length===1){rejectForced(res);return;}
   if(received.length===2){
    if(wireApi==='responses')responsesEvent(res,[{type:'function_call',id:'fc_probe',call_id:'call_probe',name:'read_sample',arguments:'{}'}]);
    else {res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_probe',function:{name:'read_sample',arguments:'{}'}}]},finish_reason:'tool_calls'}]})+'\n\n');}
    return;
   }
   const sample=wireApi==='responses'?JSON.parse(body.input.find(item=>item.type==='function_call_output').output).content:JSON.parse(body.messages.find(item=>item.role==='tool').content).content;
   if(wireApi==='responses')responsesEvent(res,[{type:'message',role:'assistant',content:[{type:'output_text',text:sample}]}]);else chunk(res,sample);
  });
  assert.equal((await probeTools({baseUrl,model:'claude-opus-5-5',wireApi},AbortSignal.timeout(5000))).ok,true);
  assert.equal(received.length,3);assert.equal(received[0].tool_choice,'required');assert.equal(Object.hasOwn(received[1],'tool_choice'),false);assert.deepEqual(received[1].tools,received[0].tools);assert.equal(received[2].tool_choice,'none');
 });
 for(const [status,message,mode,expectedPosts] of [[400,'Invalid request body','ANY',1],[422,forcedToolProblem,'ANY',2],[401,forcedToolProblem,'ANY',1],[429,forcedToolProblem,'ANY',1],[400,forcedToolProblem,'AUTO',1],[400,forcedToolProblem,'NONE',1]]){
  test(`companion ${wireApi} ${mode} error ${status} bounded to ${expectedPosts} posts`,async t=>{
   let posts=0,onPosts=0;const baseUrl=await server(t,async(req,res)=>{await json(req);posts++;rejectForced(res,status,message);});
   await assert.rejects(generate({connection:{baseUrl,model:'claude-opus-5-5',wireApi},request:{contents:[{role:'user',parts:[{text:'read'}]}],tools:[{functionDeclarations:[{name:'read_sample'}]}],toolConfig:{functionCallingConfig:{mode}}},signal:AbortSignal.timeout(5000),onPost:()=>onPosts++,onChunk() {}}),new RegExp(`HTTP ${status}`));
   assert.equal(posts,expectedPosts);assert.equal(onPosts,expectedPosts);
  });
 }
}


const forced200Problem=forcedToolProblem+' (HTTP 400 invalid_request_error)';
function failed200Response(message=forced200Problem){return {type:'response.failed',response:{status:'failed',output:[],error:{code:'server_error',message}}};}
function stream200Failure(res,wireApi,message=forced200Problem,emit=false,format='SSE'){
 if(format==='JSON'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(failed200Response(message).response));return;}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const first=wireApi==='responses'?{type:'response.output_text.delta',item_id:'partial',delta:'Partial'}:{choices:[{index:0,delta:{content:'Partial'}}]};
 const failure=wireApi==='responses'?failed200Response(message):{error:{code:'server_error',message}};
 res.end((emit?'data: '+JSON.stringify(first)+'\n\n':'')+'data: '+JSON.stringify(failure)+'\n\n');
}

test('companion HTTP 200 helper only accepts explicit provider failure markers',()=>{
 assert.equal(isUnsupportedForcedToolChoiceError(200,new Error(forced200Problem)),false);
 for(const marker of ['end=provider_error','reported a response error','reported a stream error'])assert.equal(isUnsupportedForcedToolChoiceError(200,new Error(marker+': '+forced200Problem)),true);
 assert.equal(isUnsupportedForcedToolChoiceError(200,new Error('end=provider_error: Concurrency limit exceeded')),false);
});

for(const [wireApi,format] of [['responses','SSE'],['responses','JSON'],['chat','SSE']]){
 test(`companion ${wireApi} HTTP 200 ${format} forced-choice probe falls back and echoes sample`,async t=>{
  const received=[];const baseUrl=await server(t,async(req,res)=>{
   const body=await json(req);received.push(body);
   if(received.length===1){stream200Failure(res,wireApi,forced200Problem,false,format);return;}
   if(received.length===2){
    if(wireApi==='responses')responsesEvent(res,[{type:'function_call',id:'fc_200',call_id:'call_200',name:'read_sample',arguments:'{}'}]);
    else {res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'call_200',function:{name:'read_sample',arguments:'{}'}}]},finish_reason:'tool_calls'}]})+'\n\n');}
    return;
   }
   const sample=wireApi==='responses'?JSON.parse(body.input.find(item=>item.type==='function_call_output').output).content:JSON.parse(body.messages.find(item=>item.role==='tool').content).content;
   if(wireApi==='responses')responsesEvent(res,[{type:'message',role:'assistant',content:[{type:'output_text',text:sample}]}]);else chunk(res,sample);
  });
  assert.equal((await probeTools({baseUrl,model:'claude-opus-5-5',wireApi},AbortSignal.timeout(5000))).ok,true);
  assert.equal(received.length,3);assert.equal(received[0].tool_choice,'required');assert.equal(Object.hasOwn(received[1],'tool_choice'),false);assert.deepEqual(received[1].tools,received[0].tools);assert.equal(received[2].tool_choice,'none');
 });
}
for(const wireApi of ['responses','chat']){
 for(const [scenario,message,emit,mode,expectedPosts] of [['after delta',forced200Problem,true,'ANY',1],['concurrency','Concurrency limit exceeded',false,'ANY',1],['nonforced',forced200Problem,false,'AUTO',1],['second failure',forced200Problem,false,'ANY',2]]){
  test(`companion ${wireApi} HTTP 200 ${scenario} bounded to ${expectedPosts} posts`,async t=>{
   const received=[],chunks=[];let onPosts=0;
   const baseUrl=await server(t,async(req,res)=>{received.push(await json(req));stream200Failure(res,wireApi,message,emit);});
   await assert.rejects(generate({connection:{baseUrl,model:'claude-opus-5-5',wireApi},request:{contents:[{role:'user',parts:[{text:'read'}]}],tools:[{functionDeclarations:[{name:'read_sample'}]}],toolConfig:{functionCallingConfig:{mode}}},signal:AbortSignal.timeout(5000),onPost:()=>onPosts++,onChunk:value=>chunks.push(value)}),/reported a (?:response|stream) error/);
   assert.equal(received.length,expectedPosts);assert.equal(onPosts,expectedPosts);assert.equal(chunks.length>0,emit);
   if(expectedPosts===2)assert.equal(Object.hasOwn(received[1],'tool_choice'),false);
  });
 }
}
