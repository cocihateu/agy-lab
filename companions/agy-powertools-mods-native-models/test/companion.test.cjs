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
 assert.equal((await api('GET','/api/status')).version,'0.3.3');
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


test('companion Anthropic Messages streams thinking, text, tool call and split usage',async t=>{
 const received=[];
 const baseUrl=await server(t,async(req,res)=>{
  assert.equal(req.url,'/v1/messages');
  assert.equal(req.headers['anthropic-version'],'2023-06-01');
  assert.equal(req.headers['x-api-key'],'anth-key');
  const body=await json(req);received.push(body);
  if(received.length===1){
   res.writeHead(200,{'content-type':'text/event-stream'});
   const events=[
    {type:'message_start',message:{usage:{input_tokens:12,cache_read_input_tokens:34,cache_creation_input_tokens:5}}},
    {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}},
    {type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'thought step'}},
    {type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig-1'}},
    {type:'content_block_stop',index:0},
    {type:'content_block_start',index:1,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:1,delta:{type:'text_delta',text:'answer text'}},
    {type:'content_block_stop',index:1},
    {type:'content_block_start',index:2,content_block:{type:'tool_use',id:'toolu_1',name:'read_sample',input:{}}},
    {type:'content_block_delta',index:2,delta:{type:'input_json_delta',partial_json:'{"path":"a.txt"}'}},
    {type:'content_block_stop',index:2},
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:40,output_tokens_details:{thinking_tokens:10}}},
    {type:'message_stop'},
   ];
   res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
   return;
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end([
   `event: message_start\ndata: ${JSON.stringify({type:'message_start',message:{usage:{input_tokens:20,output_tokens:1}}})}\n\n`,
   `event: content_block_start\ndata: ${JSON.stringify({type:'content_block_start',index:0,content_block:{type:'text',text:''}})}\n\n`,
   `event: content_block_delta\ndata: ${JSON.stringify({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'done'}})}\n\n`,
   `event: content_block_stop\ndata: ${JSON.stringify({type:'content_block_stop',index:0})}\n\n`,
   `event: message_delta\ndata: ${JSON.stringify({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:5}})}\n\n`,
   `event: message_stop\ndata: ${JSON.stringify({type:'message_stop'})}\n\n`,
  ].join(''));
 });
 const chunks=[];let lastUsage;
 await generate({
  connection:{baseUrl,model:'claude-opus-5-5',wireApi:'anthropic',apiKey:'anth-key'},
  request:{
   systemInstruction:{parts:[{text:'sys'}]},
   contents:[{role:'user',parts:[{text:'hello'}]}],
   tools:[{functionDeclarations:[{name:'read_sample',parameters:{type:'object'}}]}],
  },
  reasoningEffort:'high',
  signal:AbortSignal.timeout(5000),
  onUsage:u=>{lastUsage=u;},
  onChunk:c=>chunks.push(c),
 });
 assert.equal(received[0].system,'sys');
 assert.equal(received[0].output_config.effort,'high');
 assert.deepEqual(received[0].tools[0].input_schema,{type:'object',properties:{}});
 const parts=chunks.flatMap(c=>(c.candidates||[]).flatMap(cand=>cand.content?.parts||[]));
 assert.ok(parts.some(p=>p.thought&&p.text==='thought step'));
 assert.ok(parts.some(p=>p.text==='answer text'));
 const call=parts.find(p=>p.functionCall);
 assert.equal(call.functionCall.name,'read_sample');
 assert.deepEqual(call.functionCall.args,{path:'a.txt'});
 assert.match(Buffer.from(call.thoughtSignature,'base64').toString('utf8'),/^agy-anthropic-thinking-v1:/);
 assert.equal(lastUsage.promptTokenCount,51);
 assert.equal(lastUsage.cachedContentTokenCount,34);
 assert.equal(lastUsage.thoughtsTokenCount,10);
});

test('companion seals unsigned Gemini tool turns only for Anthropic Gemini models',()=>{
 const {sealUnsignedGeminiToolTurns,requestFor}=require('../lib/engine/anthropic.cjs');
 const unsigned=[
  {role:'user',content:[{type:'text',text:'start'}]},
  {role:'assistant',content:[{type:'tool_use',id:'t1',name:'read',input:{}}]},
  {role:'user',content:[{type:'tool_result',tool_use_id:'t1',content:'ok'}]},
 ];
 const sealed=sealUnsignedGeminiToolTurns(unsigned);
 assert.equal(sealed.length,5);
 assert.equal(sealed[2].role,'user');
 assert.equal(sealed[3].role,'assistant');
 assert.equal(sealed[4].role,'user');
 const req={contents:[
  {role:'user',parts:[{text:'hi'}]},
  {role:'model',parts:[{functionCall:{id:'t1',name:'read',args:{}}}]},
  {role:'user',parts:[{functionResponse:{id:'t1',name:'read',response:{ok:true}}}]},
 ]};
 const geminiPayload=requestFor({baseUrl:'https://api.anthropic.com',model:'gemini-3-pro',wireApi:'anthropic'},req,'high');
 assert.equal(geminiPayload.messages.length,5);
 const claudePayload=requestFor({baseUrl:'https://api.anthropic.com',model:'claude-opus-5-5',wireApi:'anthropic'},req,'high');
 assert.equal(claudePayload.messages.length,3);
});

test('companion includeOrchestratorExec emits hidden agy-ext--exec slots with planner windows and resolves base/ctx IDs',t=>{
 const {injectCatalogue,resolveVariant,ORCHESTRATOR_EXEC_PREFIX}=require('../lib/engine/native-models.cjs');
 const {SlotTable}=require('../lib/engine/native-model-slots.cjs');
 const slots=new SlotTable();
 const connections=[{id:'abcdef12345678',baseUrl:'http://127.0.0.1:3434/v1',model:'gpt-5.4',label:'GPT 5.4',contextTokens:512000}];
 const baseCatalogue={
  models:{
   'gemini-plan':{model:'MODEL_PLACEHOLDER_M532',maxTokens:1048576,maxOutputTokens:65536},
  },
  agentModelSorts:[{groups:[{modelIds:['gemini-plan']}]}],
 };
 const withExec=injectCatalogue(baseCatalogue,connections,slots,{includeOrchestratorExec:true});
 const regularId=[...withExec.variants.keys()].find(id=>id.startsWith('agy-ext-')&&!id.startsWith(ORCHESTRATOR_EXEC_PREFIX));
 assert.ok(regularId);
 const execIds=[...withExec.variants.keys()].filter(id=>id.startsWith(ORCHESTRATOR_EXEC_PREFIX));
 assert.ok(execIds.length>=2);
 // Base exec slot + alternate planner-context window both exist and are hidden from the first sort group.
 const baseExec=execIds.find(id=>!/--ctx\d+$/.test(id));
 const altExec=execIds.find(id=>/--ctx\d+$/.test(id));
 assert.ok(baseExec&&altExec);
 assert.equal(withExec.catalogue.models[baseExec].tagDescription.startsWith('agy-lab:planner:'),true);
 const allGroups=withExec.catalogue.agentModelSorts[0].groups;
 assert.equal(allGroups[0].modelIds.includes(regularId),true);
 for(const execId of execIds)assert.equal(allGroups[0].modelIds.includes(execId),false);
 assert.equal(allGroups.at(-1).modelIds.includes(baseExec),true);

 const resolvedBase=resolveVariant(baseExec,connections);
 assert.equal(resolvedBase.orchestratorExec,true);
 assert.equal(resolvedBase.contextTokens,512000);
 const resolvedAlt=resolveVariant(altExec,connections);
 assert.equal(resolvedAlt.orchestratorExec,true);
 assert.equal(resolvedAlt.contextTokens,983040);
});

test('companion unoffered-tools carries forward Anthropic thinking signature and native-signatures replays omitted secondary call signature',t=>{
 const {signatureFor,signatureFrom}=require('../lib/engine/anthropic.cjs');
 const {screenReply}=require('../lib/engine/unoffered-tools.cjs');
 const {PLACEHOLDER_SIGNATURE,SignatureStore}=require('../lib/engine/native-signatures.cjs');
 const sig=signatureFor([{type:'thinking',thinking:'plan',signature:'anth-sig'},{type:'redacted_thinking',data:'red-1'}],'dropped-call');
 const reply=screenReply(new Set(['keep_tool']));
 const chunk={candidates:[{content:{parts:[
  {functionCall:{id:'dropped-call',name:'drop_tool',args:{}},thoughtSignature:sig},
  {functionCall:{id:'keep-call',name:'keep_tool',args:{}},thoughtSignature:signatureFor([],'keep-call')},
 ]}}]};
 const screened=reply.screen(chunk);
 assert.equal(screened.candidates[0].content.parts.length,1);
 const keptSig=screened.candidates[0].content.parts[0].thoughtSignature;
 assert.ok(keptSig);
 const parsed=signatureFrom(keptSig);
 assert.equal(parsed.callId,'keep-call');
 assert.equal(parsed.blocks.length,2);

 const sigFile=path.join(temp(t),'signatures.json');
 const user={role:'user',parts:[{text:'hi'}]};
 const scope={connectionId:'conn1',sessionId:'sess1'};
 const parts=[
  {functionCall:{id:'call-a',name:'read',args:{index:1}},thoughtSignature:'sig-a'},
  {functionCall:{id:'call-b',name:'read',args:{index:2}},thoughtSignature:'sig-b'},
 ];
 new SignatureStore(sigFile).track(scope,[user]).conceal(parts);
 assert.equal(parts[0].thoughtSignature,PLACEHOLDER_SIGNATURE);
 assert.equal(parts[1].thoughtSignature,PLACEHOLDER_SIGNATURE);

 const hostParts=structuredClone(parts);
 delete hostParts[1].thoughtSignature;
 const history=[user,{role:'model',parts:hostParts}];
 new SignatureStore(sigFile).track(scope,history);
 assert.equal(hostParts[0].thoughtSignature,'sig-a');
 assert.equal(hostParts[1].thoughtSignature,'sig-b');
});

test('companion engine retries transient Chat/Responses/Anthropic stream failures, handles empty STOP, and preserves tool_use without content_block_stop',async t=>{
 // 1. Build-release collect() includes provider-transport.cjs with zero external deps
 const {collect}=await import(pathToFileURL(path.join(__dirname,'../scripts/build-release.mjs')));
 const files=collect();
 assert.ok(files.some(file=>file.path==='lib/engine/provider-transport.cjs'));

 // 2. Chat Completions: retries SSE server_error before output, recovers trailer disconnect after finish_reason=stop
 let chatAttempts=0;
 const chatUrl=await server(t,async(req,res)=>{
  await json(req);
  chatAttempts++;
  if(chatAttempts===1){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({error:{code:'server_error',message:'Temporary backend overload'}})+'\n\n');
   return;
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  const payload=
   'data: '+JSON.stringify({choices:[{index:0,delta:{content:'Recovered'}}]})+'\n\n'+
   'data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\n'+
   'data: {"usage":';
  await new Promise(resolve=>res.write(payload,resolve));
  await new Promise(resolve=>setTimeout(resolve,15));
  res.socket.destroy();
 });
 const chatChunks=[];
 await generate({
  connection:{baseUrl:chatUrl,model:'gpt-6',wireApi:'chat'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  streamRetryDelay:10,
  onChunk:c=>chatChunks.push(c),
 });
 assert.equal(chatAttempts,2);
 assert.match(JSON.stringify(chatChunks),/Recovered/);

 // 3. Chat Completions: retries emptyModelOutputError (STOP with no text or tools)
 let emptyAttempts=0;
 const emptyChatUrl=await server(t,async(req,res)=>{
  await json(req);
  emptyAttempts++;
  if(emptyAttempts===1){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
   return;
  }
  chunk(res,'NonEmpty');
 });
 const emptyChunks=[];
 await generate({
  connection:{baseUrl:emptyChatUrl,model:'gpt-6',wireApi:'chat'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  streamRetryDelay:10,
  onChunk:c=>emptyChunks.push(c),
 });
 assert.equal(emptyAttempts,2);
 assert.match(JSON.stringify(emptyChunks),/NonEmpty/);

 // 4. Responses: retries premature EOF before first output
 let respAttempts=0;
 const respUrl=await server(t,async(req,res)=>{
  await json(req);
  respAttempts++;
  if(respAttempts===1){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({type:'response.in_progress',response:{status:'in_progress'}})+'\n\n');
   return;
  }
  responsesEvent(res,[{type:'message',role:'assistant',content:[{type:'output_text',text:'RespOK'}]}]);
 });
 const respChunks=[];
 await generate({
  connection:{baseUrl:respUrl,model:'gpt-6',wireApi:'responses'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  streamRetryDelay:10,
  onChunk:c=>respChunks.push(c),
 });
 assert.equal(respAttempts,2);
 assert.match(JSON.stringify(respChunks),/RespOK/);

 // 5. Anthropic Messages: retries transient EOF before output & finalizes tool_use even if content_block_stop is omitted
 let anthAttempts=0;
 const anthUrl=await server(t,async(req,res)=>{
  await json(req);
  anthAttempts++;
  if(anthAttempts===1){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('event: message_start\ndata: '+JSON.stringify({type:'message_start',message:{usage:{input_tokens:5}}})+'\n\n');
   return;
  }
  res.writeHead(200,{'content-type':'text/event-stream'});
  const events=[
   {type:'message_start',message:{usage:{input_tokens:5}}},
   {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'plan'}},
   {type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig-omit-stop'}},
   {type:'content_block_start',index:1,content_block:{type:'tool_use',id:'toolu_omit',name:'read_sample',input:{}}},
   {type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{"path":"x.js"}'}},
   // Intentionally omit content_block_stop for both index 0 and index 1 before message_stop
   {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:9}},
   {type:'message_stop'},
  ];
  res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
 });
 const anthChunks=[];
 await generate({
  connection:{baseUrl:anthUrl,model:'claude-opus-5-5',wireApi:'anthropic',apiKey:'anth-key'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}],tools:[{functionDeclarations:[{name:'read_sample',parameters:{type:'object'}}]}]},
  signal:AbortSignal.timeout(5000),
  streamRetryDelay:10,
  onChunk:c=>anthChunks.push(c),
 });
 assert.equal(anthAttempts,2);
 const anthCall=anthChunks.flatMap(c=>(c.candidates||[]).flatMap(cand=>cand.content?.parts||[])).find(p=>p.functionCall);
 assert.equal(anthCall?.functionCall?.name,'read_sample');
 assert.deepEqual(anthCall?.functionCall?.args,{path:'x.js'});
 assert.ok(anthCall?.thoughtSignature);
});

test('companion Anthropic engine preserves prior thinking signature on partial content_block_stop and attaches metadata',async t=>{
 // 1. SSE: index 0 thinking omits content_block_stop, index 1 tool_use receives content_block_stop -> signature still preserved + message_start metadata attached
 const sseUrl=await server(t,async(req,res)=>{
  await json(req);
  res.writeHead(200,{'content-type':'text/event-stream'});
  const events=[
   {type:'message_start',message:{id:'msg_anth_1',model:'claude-opus-5-5-20260101',usage:{input_tokens:5}}},
   {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:'plan'}},
   {type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'sig-partial-stop'}},
   // Omit content_block_stop for index 0, but emit content_block_stop for index 1
   {type:'content_block_start',index:1,content_block:{type:'tool_use',id:'toolu_partial',name:'read_sample',input:{}}},
   {type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{"path":"y.js"}'}},
   {type:'content_block_stop',index:1},
   {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:7}},
   {type:'message_stop'},
  ];
  res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
 });
 const sseChunks=[];
 await generate({
  connection:{baseUrl:sseUrl,model:'claude-opus-5-5',wireApi:'anthropic',apiKey:'anth-key'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}],tools:[{functionDeclarations:[{name:'read_sample',parameters:{type:'object'}}]}]},
  signal:AbortSignal.timeout(5000),
  onChunk:c=>sseChunks.push(c),
 });
 const sseCall=sseChunks.flatMap(c=>(c.candidates||[]).flatMap(cand=>cand.content?.parts||[])).find(p=>p.functionCall);
 assert.equal(sseCall?.functionCall?.name,'read_sample');
 assert.deepEqual(sseCall?.functionCall?.args,{path:'y.js'});
 assert.ok(sseCall?.thoughtSignature);
 assert.equal(sseChunks[0]?.modelVersion,'claude-opus-5-5-20260101');
 assert.equal(sseChunks[0]?.responseId,'msg_anth_1');

 // 2. JSON whole message: uses message id and falls back to connection.model when message.model is omitted
 const jsonUrl=await server(t,async(req,res)=>{
  await json(req);
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({
   id:'msg_anth_json',
   type:'message',
   role:'assistant',
   content:[{type:'text',text:'JSON OK'}],
   stop_reason:'end_turn',
   usage:{input_tokens:3,output_tokens:2},
  }));
 });
 const jsonChunks=[];
 await generate({
  connection:{baseUrl:jsonUrl,model:'claude-sonnet-fallback',wireApi:'anthropic',apiKey:'anth-key'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  onChunk:c=>jsonChunks.push(c),
 });
 assert.equal(jsonChunks[0]?.modelVersion,'claude-sonnet-fallback');
 assert.equal(jsonChunks[0]?.responseId,'msg_anth_json');
});

test('companion Anthropic engine does not retry explicit [DONE] without message_stop',async t=>{
 let attempts=0;
 const anthUrl=await server(t,async(req,res)=>{
  await json(req);
  attempts++;
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: [DONE]\n\n');
 });
 await assert.rejects(
  ()=>generate({
   connection:{baseUrl:anthUrl,model:'claude-opus-5-5',wireApi:'anthropic',apiKey:'anth-key'},
   request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
   signal:AbortSignal.timeout(5000),
   streamRetries:2,
   streamRetryDelay:10,
   onChunk:()=>{},
  }),
  /The model stream ended before a finish event/
 );
 assert.equal(attempts,1);
});

test('companion proxyFetch routes remote endpoints through HTTP_PROXY while bypassing 127.0.0.1 and NO_PROXY',async t=>{
 const {discoverModels}=require('../lib/engine/model-discovery.cjs');
 const {resolveProxyForUrl,resetIdleProxySockets}=require('../lib/engine/proxy-transport.cjs');
 const proxyKeys=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'];
 const saved=Object.fromEntries(proxyKeys.map(k=>[k,process.env[k]]));
 t.after(()=>{
  resetIdleProxySockets();
  for(const k of proxyKeys){
   if(saved[k]===undefined)delete process.env[k];
   else process.env[k]=saved[k];
  }
 });
 for(const k of proxyKeys)delete process.env[k];

 let localHits=0;
 const localDirectUrl=await server(t,async(req,res)=>{
  localHits++;
  if(req.url==='/v1/models'){
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({data:[{id:'local-m1'}]}));
   return;
  }
  if(req.url==='/v1/chat/completions'){
   await json(req);
   chunk(res,'LOCAL_OK');
   return;
  }
  res.writeHead(404);res.end();
 });

 const proxyRequests=[];
 const proxyServer=http.createServer((req,res)=>{
  proxyRequests.push(req.url);
  if(req.url==='http://model.internal/v1/models'){
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({data:[{id:'remote-m1'}]}));
   return;
  }
  if(req.url==='http://model.internal/v1/chat/completions'){
   void json(req).then(()=>chunk(res,'PROXY_OK'));
   return;
  }
  res.writeHead(404);res.end();
 });
 proxyServer.listen(0,'127.0.0.1');
 await once(proxyServer,'listening');
 t.after(()=>{proxyServer.closeAllConnections();proxyServer.close();});
 const proxyUrl=`http://127.0.0.1:${proxyServer.address().port}`;

 process.env.HTTP_PROXY=proxyUrl;
 process.env.NO_PROXY='';

 // 1. 127.0.0.1 (e.g. local Magpie) always bypasses HTTP_PROXY
 const localModels=await discoverModels({baseUrl:localDirectUrl},AbortSignal.timeout(5000));
 assert.equal(localModels[0]?.id,'local-m1');
 const localChunks=[];
 await generate({
  connection:{baseUrl:localDirectUrl,model:'m1',wireApi:'chat'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  onChunk:c=>localChunks.push(c),
 });
 assert.match(JSON.stringify(localChunks),/LOCAL_OK/);
 assert.equal(localHits,2);
 assert.equal(proxyRequests.length,0);

 // 2. Non-loopback endpoint routes through HTTP_PROXY
 const remoteModels=await discoverModels({baseUrl:'http://model.internal/v1'},AbortSignal.timeout(5000));
 assert.equal(remoteModels[0]?.id,'remote-m1');
 const remoteChunks=[];
 await generate({
  connection:{baseUrl:'http://model.internal/v1',model:'m1',wireApi:'chat'},
  request:{contents:[{role:'user',parts:[{text:'hi'}]}]},
  signal:AbortSignal.timeout(5000),
  onChunk:c=>remoteChunks.push(c),
 });
 assert.match(JSON.stringify(remoteChunks),/PROXY_OK/);
 assert.deepEqual(proxyRequests,['http://model.internal/v1/models','http://model.internal/v1/chat/completions']);

 // 3. NO_PROXY bypasses HTTP_PROXY for matching hosts
 process.env.NO_PROXY='model.internal';
 assert.deepEqual(await resolveProxyForUrl('http://model.internal/v1/models'),{type:'direct'});
});

test('v1.3.11 sync: Gemini REST generation, Anthropic/Gemini discovery, provider icons, reasoning efforts, and manual save',async t=>{
 const {discoverModels}=require('../lib/engine/model-discovery.cjs');
 const {generate}=require('../lib/engine/provider.cjs');
 const {iconDetailsFor}=require('../lib/engine/native-model-icons.cjs');
 const {effortsFor,WIRE_APIS,needsGeminiThoughtSignature}=require('../lib/engine/reasoning.cjs');
 const {geminiSignatureFrom}=require('../lib/engine/gemini-output.cjs');
 const {createConnectionsStore}=require('../lib/connections.cjs');
 const {createApi}=require('../lib/api.cjs');
 const {SlotTable,injectCatalogue}=require('../lib/engine/native-models.cjs');

 assert.deepEqual([...WIRE_APIS],['chat','responses','anthropic','gemini']);
 assert.deepEqual(effortsFor({model:'gemini-helium'}),['minimal','low','medium','high','xhigh']);
 assert.deepEqual(effortsFor({model:'gemini-4-helium'}),['minimal','low','medium','high','xhigh']);
 assert.deepEqual(effortsFor({model:'gemini-3.1-pro'}),['low','medium','high']);
 assert.deepEqual(effortsFor({model:'gemini-3-pro'}),['low','high']);
 assert.equal(needsGeminiThoughtSignature('gemini-helium'),true);
 assert.deepEqual(effortsFor({model:'claude-sonnet-4-6',wireApi:'anthropic'}),['low','medium','high','max']);

 const claudeIcon=iconDetailsFor({model:'claude-sonnet-4-6',baseUrl:'https://example.invalid'});
 const geminiIcon=iconDetailsFor({model:'gemini-2.5-pro',baseUrl:'https://example.invalid'});
 const deepseekIcon=iconDetailsFor({model:'deepseek-v4',baseUrl:'https://example.invalid'});
 assert.ok(claudeIcon?.uri?.startsWith('data:image/svg+xml;base64,'));
 assert.ok(geminiIcon?.uri?.startsWith('data:image/svg+xml;base64,'));
 assert.ok(deepseekIcon?.uri?.startsWith('data:image/svg+xml;base64,'));

 const received=[];
 const base=await server(t,async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  received.push({url:req.url,headers:req.headers,body});
  if(req.url.startsWith('/v1/models?limit=')){
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({data:[{id:'claude-sonnet-4-6',max_input_tokens:200000}],has_more:false}));
   return;
  }
  if(req.url.startsWith('/v1beta/models?pageSize=')){
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({models:[{name:'models/gemini-2.5-pro',inputTokenLimit:1048576,supportedGenerationMethods:['generateContent']}]}));
   return;
  }
  if(req.url.includes('/v1beta/models/gemini-2.5-pro:streamGenerateContent')){
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end('data: '+JSON.stringify({
    modelVersion:'gemini-2.5-pro',
    responseId:'resp_gem_1',
    candidates:[{index:0,content:{role:'model',parts:[{text:'thinking...',thought:true},{functionCall:{id:'c1',name:'ping',args:{ok:true}},thoughtSignature:'sig-abc'}]},finishReason:'STOP'}],
    usageMetadata:{promptTokenCount:10,candidatesTokenCount:5,thoughtsTokenCount:3,totalTokenCount:18},
   })+'\n\n');
   return;
  }
  res.writeHead(404);res.end('{}');
 });
 const origin=base.replace(/\/v1$/,'');

 const anthModels=await discoverModels({baseUrl:origin,apiKey:'ak-test',wireApi:'anthropic'},AbortSignal.timeout(5000));
 assert.deepEqual(anthModels.map(m=>m.id),['claude-sonnet-4-6']);
 assert.equal(received.at(-1).headers['x-api-key'],'ak-test');

 const gemModels=await discoverModels({baseUrl:origin,apiKey:'gk-test',wireApi:'gemini'},AbortSignal.timeout(5000));
 assert.deepEqual(gemModels.map(m=>m.id),['gemini-2.5-pro']);
 assert.equal(received.at(-1).headers['x-goog-api-key'],'gk-test');

 const chunks=[];
 await generate({
  connection:{baseUrl:origin,apiKey:'gk-test',model:'gemini-2.5-pro',wireApi:'gemini'},
  request:{contents:[{role:'user',parts:[{text:'hello'}]}]},
  reasoningEffort:'high',
  signal:AbortSignal.timeout(5000),
  onChunk:c=>chunks.push(c),
 });
 const callPart=chunks.flatMap(c=>c.candidates?.[0]?.content?.parts||[]).find(p=>p.functionCall);
 assert.ok(callPart);
 assert.equal(geminiSignatureFrom(callPart.thoughtSignature),'sig-abc');

 const dir=temp(t);
 const store=createConnectionsStore({dataDir:dir,encryption:{seal:v=>({format:'dpapi-v1',value:v}),open:r=>r.value}});
 const api=createApi({store});
 const saved=await api('POST','/api/save',{baseUrl:base,apiKey:'gk-test',wireApi:'gemini',models:[{id:'gemini-helium'}]});
 assert.equal(saved.saved[0].wireApi,'gemini');
 const savedAgain=await api('POST','/api/save',{sourceId:saved.sourceId,wireApi:'chat',models:[{id:'gemini-helium'}]});
 assert.equal(savedAgain.saved[0].wireApi,'gemini','existing connection wireApi must not be overwritten by save');
 const cat=injectCatalogue({models:{},agentModelSorts:[{groups:[{modelIds:[]}]}]},store.listConnections(),new SlotTable(path.join(dir,'slots.json')));
 const heliumKey=Object.keys(cat.catalogue.models).find(k=>k.startsWith('agy-ext-'));
 assert.ok(heliumKey);
 assert.ok(cat.catalogue.models[heliumKey].iconDetails?.uri?.startsWith('data:image/svg+xml;base64,'));
});

test('DPAPI decrypt cache pre-warms on seal, hits on open, misses on rotation, and never caches errors',()=>{
 const {createDpapiEncryption}=require('../lib/connections.cjs');
 const calls=[];let shouldFail=false;
 const enc=createDpapiEncryption((mode,input)=>{
  calls.push([mode,input]);
  if(shouldFail)throw new Error('dpapi unavailable');
  return Buffer.from(mode==='Protect'
   ?'enc:'+Buffer.from(input,'base64').toString('utf8')
   :Buffer.from(input,'base64').toString('utf8').replace(/^enc:/,'')).toString('base64');
 });
 const sealed=enc.seal('sk-first');
 assert.equal(calls.length,1);
 assert.equal(enc.open(sealed),'sk-first');
 assert.equal(calls.length,1,'seal must pre-warm open cache');

 const uncached={format:'dpapi-v1',value:Buffer.from('enc:sk-rotated').toString('base64')};
 shouldFail=true;
 assert.throws(()=>enc.open(uncached),/dpapi unavailable/);
 assert.equal(calls.length,2);
 shouldFail=false;
 assert.equal(enc.open(uncached),'sk-rotated');
 assert.equal(calls.length,3);
 assert.equal(enc.open(uncached),'sk-rotated');
 assert.equal(calls.length,3,'second open must hit cache');
});

test('file-lock recovers dead-PID and stale legacy locks while blocking live owners',t=>{
 const {acquireFileLock}=require('../lib/file-lock.cjs');
 const dir=temp(t),lock=path.join(dir,'connections.lock');
 let clock=100_000;
 fs.writeFileSync(lock,JSON.stringify({format:1,pid:999999,nonce:'dead',createdAt:clock-1000}));
 const release1=acquireFileLock(lock,'busy',{pid:1234,now:()=>clock,isAlive:p=>p===1234});
 release1();
 assert.equal(fs.existsSync(lock),false);

 // Legacy 0-byte lock older than legacyStaleMs is reclaimed
 fs.writeFileSync(lock,'');
 const oldTime=new Date(clock-20_000);fs.utimesSync(lock,oldTime,oldTime);
 const release2=acquireFileLock(lock,'busy',{pid:1234,now:()=>clock,legacyStaleMs:15_000});
 assert.throws(()=>acquireFileLock(lock,'busy',{pid:5678,now:()=>clock,isAlive:()=>true}),/busy/);
 release2();
 assert.equal(fs.existsSync(lock),false);
});

test('source profiles persist wireApi and reuse it across discover and save',async t=>{
 const dir=temp(t);
 const store=createConnectionsStore({dataDir:dir,encryption:{seal:v=>({format:'dpapi-v1',value:v}),open:r=>r.value}});
 const seenDiscover=[];
 const api=createApi({store,engines:{
  discoverModels:async conn=>{seenDiscover.push(conn.wireApi);return [{id:'claude-sonnet-4-6'}];},
  probeChat:async()=>({ok:true}),probeTools:async()=>({ok:true}),
 }});
 const savedSrc=await api('POST','/api/sources/save',{baseUrl:'https://anth.example.com',apiKey:'ak',wireApi:'anthropic',name:'Anth'});
 assert.equal(savedSrc.source.wireApi,'anthropic');
 await api('POST','/api/discover',{sourceId:savedSrc.source.id});
 assert.deepEqual(seenDiscover,['anthropic']);
 const added=await api('POST','/api/save',{sourceId:savedSrc.source.id,models:[{id:'claude-sonnet-4-6'}]});
 assert.equal(added.saved[0].wireApi,'anthropic');
 const savedGem=await api('POST','/api/discover',{baseUrl:'https://gem.example.com',apiKey:'gk',wireApi:'gemini'});
 assert.equal((await api('GET','/api/sources')).sources.find(s=>s.id===savedGem.sourceId).wireApi,'gemini');
});

test('v1.3.11 engine alignment: inline attachments, Anthropic adaptive/max_tokens/cache/toolId, unoffered rebasing, connectionScope, and discovery metadata',async t=>{
 const {messagesFor}=require('../lib/engine/provider-wire.cjs');
 const {defaultMaxTokens,sanitizeToolId,requestFor:anthRequestFor}=require('../lib/engine/anthropic.cjs');
 const {filterOfferedParts}=require('../lib/engine/unoffered-tools.cjs');
 const {signatureFor:openaiSigFor,signatureFrom:openaiSigFrom}=require('../lib/engine/responses-output.cjs');
 const {signatureFor:anthSigFor,signatureFrom:anthSigFrom}=require('../lib/engine/anthropic.cjs');
 const {geminiSignatureFor,geminiSignatureFrom}=require('../lib/engine/gemini-output.cjs');
 const {connectionScope}=require('../lib/engine/native-route.cjs');
 const {discoverModels}=require('../lib/engine/model-discovery.cjs');

 // 1. provider-wire inline text/JSON/SVG attachments & image/jpg normalization
 const msgs=messagesFor({contents:[{role:'user',parts:[
  {inlineData:{mimeType:'application/json',displayName:'cfg.json',data:Buffer.from('{"a":1}').toString('base64')}},
  {inlineData:{mimeType:'image/svg+xml',displayName:'icon.svg',data:Buffer.from('<svg/>').toString('base64')}},
  {inlineData:{mimeType:'image/jpg',data:Buffer.from('jpeg').toString('base64')}},
 ]}]});
 assert.equal(msgs[0].role,'user');
 assert.match(msgs[0].content[0].text,/\[cfg\.json \(application\/json\)\]\n\{"a":1\}/);
 assert.match(msgs[0].content[1].text,/\[icon\.svg \(image\/svg\+xml\)\]\n<svg\/>/);
 assert.ok(msgs[0].content[2].image_url.url.startsWith('data:image/jpeg;base64,'));

 // 2. Anthropic defaultMaxTokens, Claude 4.6 adaptive thinking, rolling cache_control, sanitizeToolId
 assert.equal(defaultMaxTokens('claude-3-opus-20240229'),4096);
 assert.equal(defaultMaxTokens('claude-3-5-sonnet-20241022'),8192);
 assert.equal(defaultMaxTokens('claude-sonnet-4-6'),16384);
 const badId='bad id!@#'.repeat(3);
 assert.match(sanitizeToolId(badId),/^toolu_[a-f0-9]{24}$/);
 assert.equal(sanitizeToolId('toolu_ok-123'),'toolu_ok-123');
 const p46=anthRequestFor(
  {baseUrl:'https://api.anthropic.com',model:'claude-opus-4-6',wireApi:'anthropic'},
  {systemInstruction:{parts:[{text:'sys'}]},contents:[{role:'user',parts:[{text:'hi'}]}],tools:[{functionDeclarations:[{name:'t1',parameters:{type:'object'}}]}]},
  'xhigh'
 );
 assert.deepEqual(p46.thinking,{type:'adaptive',display:'summarized'});
 assert.deepEqual(p46.output_config,{effort:'high'});
 assert.deepEqual(p46.tools[0].cache_control,{type:'ephemeral'});
 assert.deepEqual(p46.messages[0].content[0].cache_control,{type:'ephemeral'});

 // 3. unoffered-tools filterOfferedParts rebases OpenAI, Anthropic, and Gemini signatures
 const rebasedOai=filterOfferedParts([
  {functionCall:{id:'d1',name:'drop',args:{}},thoughtSignature:openaiSigFor({type:'function_call',call_id:'d1',name:'drop'},[{type:'reasoning',id:'r1',encrypted_content:'enc-1'}])},
  {functionCall:{id:'k1',name:'keep',args:{}},thoughtSignature:openaiSigFor({type:'function_call',call_id:'k1',name:'keep'},[{type:'reasoning',id:'r2',encrypted_content:'enc-2'}])},
 ],n=>n==='keep');
 assert.equal(rebasedOai.length,1);
 assert.deepEqual(openaiSigFrom(rebasedOai[0].thoughtSignature).prefix.map(x=>x.id),['r1','r2']);

 const rebasedAnth=filterOfferedParts([
  {functionCall:{id:'d2',name:'drop',args:{}},thoughtSignature:anthSigFor([{type:'thinking',thinking:'t',signature:'s1'}],'d2')},
  {functionCall:{id:'k2',name:'keep',args:{}},thoughtSignature:anthSigFor([{type:'redacted_thinking',data:'r1'}],'k2')},
 ],n=>n==='keep');
 assert.equal(rebasedAnth.length,1);
 assert.equal(anthSigFrom(rebasedAnth[0].thoughtSignature).blocks.length,2);
 assert.equal(anthSigFrom(rebasedAnth[0].thoughtSignature).callId,'k2');

 const rebasedGem=filterOfferedParts([
  {functionCall:{id:'d3',name:'drop',args:{}},thoughtSignature:geminiSignatureFor('gem-sig-1')},
  {functionCall:{id:'k3',name:'keep',args:{}}},
 ],n=>n==='keep');
 assert.equal(geminiSignatureFrom(rebasedGem[0].thoughtSignature),'gem-sig-1');

 // 4. connectionScope isolates endpoint, model, key, and wireApi changes
 const sBase=connectionScope({id:'c1',baseUrl:'https://a.example.com/v1',model:'m1',apiKey:'k1',wireApi:'chat'});
 assert.notEqual(sBase,connectionScope({id:'c1',baseUrl:'https://b.example.com/v1',model:'m1',apiKey:'k1',wireApi:'chat'}));
 assert.notEqual(sBase,connectionScope({id:'c1',baseUrl:'https://a.example.com/v1',model:'m2',apiKey:'k1',wireApi:'chat'}));
 assert.notEqual(sBase,connectionScope({id:'c1',baseUrl:'https://a.example.com/v1',model:'m1',apiKey:'k2',wireApi:'chat'}));
 assert.notEqual(connectionScope({id:'c1',baseUrl:'https://a.example.com/v1',model:'m1',apiKey:'k1',wireApi:'anthropic'}),
  connectionScope({id:'c1',baseUrl:'https://a.example.com/v1',model:'m1',apiKey:'k1',wireApi:'gemini'}));

 // 5. model-discovery exposes displayName, providerContextTokens, and supportsImages
 const base=await server(t,(req,res)=>{
  res.writeHead(200,{'content-type':'application/json'});
  if(req.url.startsWith('/v1/models?limit=')){
   res.end(JSON.stringify({data:[{id:'claude-sonnet-4-6',display_name:'Claude Sonnet 4.6',max_input_tokens:200000,capabilities:{image_input:{supported:true}}}]}));
   return;
  }
  res.end(JSON.stringify({data:[{id:'gpt-5.4',display_name:'GPT-5.4',context_window:200000,max_context_window:1000000,input_modalities:['text','image']}]}));
 });
 const oai=await discoverModels({baseUrl:base,wireApi:'chat'},AbortSignal.timeout(5000));
 assert.equal(oai[0].displayName,'GPT-5.4');
 assert.equal(oai[0].contextTokens,200000);
 assert.equal(oai[0].providerContextTokens,1000000);
 assert.equal(oai[0].supportsImages,true);
 const anth=await discoverModels({baseUrl:base.replace(/\/v1$/,''),wireApi:'anthropic'},AbortSignal.timeout(5000));
 assert.equal(anth[0].displayName,'Claude Sonnet 4.6');
 assert.equal(anth[0].providerContextTokens,200000);
 assert.equal(anth[0].supportsImages,true);
});

test('upstream.json modules match lib/engine/*.cjs 1-to-1',()=>{
 const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'../upstream.json'),'utf8'));
 const engineDir=path.join(__dirname,'../lib/engine');
 const actual=fs.readdirSync(engineDir).filter(name=>name.endsWith('.cjs')).map(name=>name.slice(0,-4)).sort();
 const declared=[...manifest.modules].sort();
 assert.deepEqual(declared,actual);
 assert.equal(manifest.modules.length,actual.length);
});

test('file-lock reclaims locks past staleMs even when isAlive reports true',t=>{
 const {acquireFileLock}=require('../lib/file-lock.cjs');
 const dir=temp(t),lock=path.join(dir,'stale.lock');
 let clock=500_000;
 fs.writeFileSync(lock,JSON.stringify({format:1,pid:4242,nonce:'stuck',createdAt:clock-65_000}));
 const release=acquireFileLock(lock,'busy',{pid:1234,now:()=>clock,isAlive:()=>true,staleMs:60_000,retries:0});
 release();
 assert.equal(fs.existsSync(lock),false);
});

test('responses whitespace-collapsed prefix replay and checkpoint history preservation',()=>{
 const {requestFor}=require('../lib/engine/responses.cjs');
 const {signatureFor}=require('../lib/engine/responses-output.cjs');
 const {PromptStability}=require('../lib/engine/prompt-stability.cjs');

 const prefixMsg={type:'message',role:'assistant',content:[{type:'output_text',text:'Checking'},{type:'output_text',text:'files'}]};
 const sig=signatureFor({type:'function_call',id:'fc_ws',call_id:'call_ws',name:'read_file',arguments:'{"path":"a.txt"}'},[prefixMsg]);
 const payload=requestFor({baseUrl:'https://api.openai.com/v1',model:'gpt-5.4',wireApi:'chat'},{
  contents:[
   {role:'user',parts:[{text:'start'}]},
   {role:'model',parts:[{text:'Earlier\n\nChecking   files'},{functionCall:{id:'call_ws',name:'read_file',args:{path:'a.txt'}},thoughtSignature:sig}]},
   {role:'user',parts:[{functionResponse:{id:'call_ws',name:'read_file',response:{ok:true}}}]},
  ],
 },'medium');
 assert.equal(payload.input[1].role,'assistant');
 assert.equal(payload.input[1].content,'Earlier\n\n');
 assert.deepEqual(payload.input[2],prefixMsg);
 assert.equal(payload.input[3].type,'function_call');

 const stability=new PromptStability();
 const baseTools=[{functionDeclarations:[{name:'read_file',parameters:{type:'object'}}]}];
 const baseContents=[{role:'user',parts:[{text:'hello'}]}];
 stability.apply('conn-1',{systemInstruction:{parts:[{text:'sys-1'}]},contents:baseContents,tools:baseTools},{sessionId:'sess-1',describeUnavailable:true});
 const session=[...stability.sessions.values()][0];
 const hashesBefore=[...session.lastHashes];
 const toolsBefore=session.lastTools;
 stability.apply('conn-1',{systemInstruction:{parts:[{text:'sys-checkpoint'}]},contents:[...baseContents,{role:'model',parts:[{text:'ok'}]}],tools:baseTools},{sessionId:'sess-1',describeUnavailable:true,requestType:'checkpoint'});
 assert.deepEqual(session.lastHashes,hashesBefore);
 assert.equal(session.lastTools,toolsBefore);
});

test('unoffered-tools blocks phase transitions when allowed is undefined',()=>{
 const {screenReply}=require('../lib/engine/unoffered-tools.cjs');
 const phaseTools={};
 const reply=screenReply(undefined,{phaseTools});
 const ordinary=reply.screen({candidates:[{content:{parts:[{functionCall:{id:'c1',name:'read_file',args:{}}}]}}]});
 assert.ok(ordinary);
 assert.equal(reply.blocked,false);
 const enter=reply.screen({candidates:[{content:{parts:[{functionCall:{id:'c2',name:'enter_plan_mode',args:{}}}]}}]});
 assert.equal(enter,undefined);
 assert.equal(reply.blocked,true);
 assert.equal(reply.dropped,1);
 assert.equal(phaseTools.blockedEnter,1);

 const exitReply=screenReply(undefined,{phaseTools});
 const exitChunk=exitReply.screen({candidates:[{content:{parts:[{functionCall:{id:'c3',name:'exit_plan_mode',args:{}}}]}}]});
 assert.equal(exitChunk,undefined);
 assert.equal(exitReply.blocked,true);
 assert.equal(phaseTools.blockedExit,1);
});

test('v1.3.13 engine sync: history attachments, Hy4 icons, cumulative Gemini usage, extendsBatch, and nameless tools guard',async t=>{
 const {adaptHistoryAttachments}=require('../lib/engine/history-attachments.cjs');
 const {messagesFor,classifyInlineAttachment}=require('../lib/engine/provider-wire.cjs');
 const {iconDetailsFor,PROVIDER_ICONS}=require('../lib/engine/native-model-icons.cjs');
 const {readGemini}=require('../lib/engine/gemini-output.cjs');
 const {PromptStability}=require('../lib/engine/prompt-stability.cjs');

 // 1. classifyInlineAttachment + history-attachments omission/preservation
 assert.deepEqual(classifyInlineAttachment('image/jpg; charset=utf-8'),{mime:'image/jpeg',kind:'image'});
 assert.deepEqual(classifyInlineAttachment('application/json'),{mime:'application/json',kind:'text'});
 assert.deepEqual(classifyInlineAttachment('application/pdf'),{mime:'application/pdf',kind:'unsupported'});
 const makeHistory=()=>[
  {role:'user',parts:[
   {inlineData:{mimeType:'text/plain',data:Buffer.from('hi').toString('base64')}},
   {inlineData:{mimeType:'image/png',data:Buffer.from('png').toString('base64')}},
   {inlineData:{mimeType:'application/pdf',data:Buffer.from('pdf').toString('base64')}},
   {fileData:{mimeType:'image/png',fileUri:'file:///old.png'}},
  ]},
  {role:'model',parts:[{functionCall:{id:'c1',name:'read_img',args:{}}}]},
  {role:'user',parts:[
   {functionResponse:{id:'c1',name:'read_img',response:{ok:true},parts:[{inlineData:{mimeType:'image/png',data:Buffer.from('tool-png').toString('base64')}}]}},
   {inlineData:{mimeType:'application/pdf',data:Buffer.from('current-pdf').toString('base64')}},
  ]},
 ];
 const noImg=makeHistory();
 adaptHistoryAttachments(noImg,false);
 assert.ok(noImg[0].parts[0].inlineData,'history text attachment preserved');
 assert.match(noImg[0].parts[1].text,/omitted/);
 assert.match(noImg[0].parts[2].text,/omitted/);
 assert.match(noImg[0].parts[3].text,/omitted/);
 assert.match(noImg[2].parts[0].functionResponse.parts[0].text,/omitted/,'tool result attachment in final entry omitted');
 assert.equal(noImg[2].parts[1].inlineData.mimeType,'application/pdf','current prompt direct upload preserved');
 const withImg=makeHistory();
 adaptHistoryAttachments(withImg,true);
 assert.ok(withImg[0].parts[1].inlineData,'history image preserved when supportsImages=true');
 assert.ok(withImg[2].parts[0].functionResponse.parts[0].inlineData,'tool image preserved when supportsImages=true');

 // 2. Three-stage icon rules including Hy4, vendor namespaces, Bedrock, and single-vendor hosts
 assert.equal(iconDetailsFor({model:'hy4'}),PROVIDER_ICONS.hunyuan);
 assert.equal(iconDetailsFor({model:'tencent/hy-turbo'}),PROVIDER_ICONS.hunyuan);
 assert.equal(iconDetailsFor({model:'openrouter/deepseek/r1'}),PROVIDER_ICONS.deepseek);
 assert.equal(iconDetailsFor({model:'us.anthropic.claude-sonnet-4-6-v1:0'}),PROVIDER_ICONS.claude);
 assert.equal(iconDetailsFor({model:'custom-model',baseUrl:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'}),PROVIDER_ICONS.qwen);

 // 3. Cumulative Gemini output usage counts across separate SSE frames
 const sseBody=[
  {candidates:[{index:0,content:{role:'model',parts:[{text:'part1'}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:4}},
  {candidates:[{index:0,content:{role:'model',parts:[{text:'part2'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,thoughtsTokenCount:6,totalTokenCount:20}},
 ].map(e=>`data: ${JSON.stringify(e)}\n\n`).join('');
 const usageReports=[];
 await readGemini(new Response(sseBody,{status:200,headers:{'content-type':'text/event-stream'}}),()=>{},{
  onUsage:u=>usageReports.push(u),
  fallbackModel:'gemini-2.5-pro',
 });
 assert.equal(usageReports.at(-1).outputTokenCount,10,'candidates (4) + thoughts (6) accumulated across frames');
 assert.equal(usageReports.at(-1).thoughtsTokenCount,6);

 // 4. Consecutive call-only model messages merge into one assistant tool batch
 const merged=messagesFor({contents:[
  {role:'user',parts:[{text:'go'}]},
  {role:'model',parts:[{functionCall:{id:'a1',name:'read_a',args:{}}}]},
  {role:'model',parts:[{functionCall:{id:'a2',name:'read_b',args:{}}}]},
  {role:'user',parts:[
   {functionResponse:{id:'a1',name:'read_a',response:{ok:1}}},
   {functionResponse:{id:'a2',name:'read_b',response:{ok:2}}},
  ]},
 ]});
 assert.equal(merged.filter(m=>m.role==='assistant').length,1);
 assert.deepEqual(merged.find(m=>m.role==='assistant').tool_calls.map(c=>c.id),['a1','a2']);

 // 5. PromptStability skips caching when any offered tool omits its name
 const stability=new PromptStability();
 const badReq={contents:[{role:'user',parts:[{text:'hi'}]}],tools:[{functionDeclarations:[{name:''}]}]};
 assert.deepEqual(stability.apply('conn-bad',badReq,{sessionId:'s-bad',describeUnavailable:true}),{request:badReq});
 assert.equal(stability.sessions.size,0);
});

test('1.4.1 engine sync: Gemini adaptive thinking on Anthropic wire, Chat reasoning replay, DeepSeek recovery, planning restriction, and warm prefix stability',async()=>{
 const {requestFor:anthropicRequestFor}=require('../lib/engine/anthropic.cjs');
 const {chatReasoningSignatureFor,chatReasoningSignatureFrom,messagesFor}=require('../lib/engine/provider-wire.cjs');
 const {createDeepSeekToolHistory}=require('../lib/engine/deepseek-tool-history.cjs');
 const {isPlanningTurn,restrictPlanningTools,screenReply}=require('../lib/engine/unoffered-tools.cjs');
 const {PromptStability}=require('../lib/engine/prompt-stability.cjs');
 const {iconDetailsFor,PROVIDER_ICONS}=require('../lib/engine/native-model-icons.cjs');

 // 1. Local fix: Gemini models over Anthropic wire emit adaptive thinking + effort and omit temperature/top_p
 for(const model of ['gemini-3.1-pro','google/gemini-2.5-pro']){
  const payload=anthropicRequestFor(
   {model,baseUrl:'https://relay.example/v1'},
   {contents:[{role:'user',parts:[{text:'think'}]}],generationConfig:{temperature:0.4,topP:0.9}},
   'high',
  );
  assert.deepEqual(payload.thinking,{type:'adaptive'});
  assert.deepEqual(payload.output_config,{effort:'high'});
  assert.equal(Object.hasOwn(payload,'temperature'),false);
  assert.equal(Object.hasOwn(payload,'top_p'),false);
 }

 // 2. Muse models map to Meta icon
 assert.equal(iconDetailsFor({model:'muse-spark-1'}),PROVIDER_ICONS.meta);

 // 3. Chat Completions reasoning_content round-trip replay across tool continuations
 const sig=chatReasoningSignatureFor('step-by-step reasoning');
 assert.equal(chatReasoningSignatureFrom(sig),'step-by-step reasoning');
 const chatMessages=messagesFor({contents:[
  {role:'user',parts:[{text:'check'}]},
  {role:'model',parts:[{functionCall:{id:'c1',name:'read_file',args:{path:'a'}},thoughtSignature:sig}]},
  {role:'user',parts:[{functionResponse:{id:'c1',name:'read_file',response:{ok:true}}}]},
 ]});
 assert.equal(chatMessages.find(m=>m.role==='assistant').reasoning_content,'step-by-step reasoning');

 // 4. DeepSeek foreign tool-result continuation recovery
 const deepSeekHistory=createDeepSeekToolHistory();
 const reqForeign={contents:[
  {role:'user',parts:[{text:'start'}]},
  {role:'model',parts:[{functionCall:{id:'planner-1',name:'read_file',args:{path:'x'}}}]},
  {role:'user',parts:[{functionResponse:{id:'planner-1',name:'read_file',response:{data:'ok'}}}]},
 ]};
 const ds=deepSeekHistory({id:'ds',model:'deepseek-reasoner',baseUrl:'https://api.deepseek.com/v1'},reqForeign,'high',['s1','c1','sess1','high']);
 assert.equal(ds.request.contents.length,reqForeign.contents.length+1,'foreign tool result adds continuation user message');
 const recovered=ds.recover(reqForeign,new Error('reasoning_content must be passed back'),400);
 assert.ok(recovered&&recovered.contents.length===reqForeign.contents.length+1);

 // 5. Planning-turn tool restriction preserves declarations and rejects workspace writes
 const planPrompt='This conversation runs in two phases, on two models, and each phase is a turn. This turn is a planning turn: you are the planning model (the strongest and most expensive one), and plan mode is on.';
 const planReq={
  systemInstruction:{parts:[{text:planPrompt}]},
  contents:[{role:'user',parts:[{text:'plan'}]}],
  tools:[{functionDeclarations:[{name:'read_file'},{name:'edit_file'},{name:'exit_plan_mode'}]}],
 };
 const hostTools=new Set(['read_file','edit_file','exit_plan_mode']);
 assert.equal(isPlanningTurn(planReq,hostTools),true);
 const restricted=restrictPlanningTools(planReq,hostTools);
 assert.deepEqual(restricted.toolConfig.functionCallingConfig.allowedFunctionNames,['read_file','exit_plan_mode']);
 assert.equal(restricted.tools,planReq.tools,'cached declarations stay unchanged');
 const reply=screenReply(new Set(['read_file','exit_plan_mode']),{mayCorrect:true,planning:true});
 assert.equal(reply.screen({candidates:[{content:{parts:[{functionCall:{id:'w1',name:'edit_file',args:{}}}]}}]}),undefined);
 assert.match(reply.continued(restricted).contents.at(-1).parts[0].functionResponse.response.error,/read-only/);

 // 6. Warm invoke_subagent Model enum order preserved across reorder
 const stability=new PromptStability();
 const makeSubagentReq=(models)=>({
  systemInstruction:{parts:[{text:'sys'}]},
  contents:[{role:'user',parts:[{text:'go'}]}],
  tools:[{functionDeclarations:[{name:'invoke_subagent',parameters:{type:'object',properties:{Model:{type:'string',enum:models}}}}]}],
 });
 const first=stability.apply('conn-sub',makeSubagentReq(['a','b','c']),{sessionId:'sess-sub',describeUnavailable:true});
 const second=stability.apply('conn-sub',makeSubagentReq(['c','a','b']),{sessionId:'sess-sub',describeUnavailable:true});
 assert.deepEqual(first.request.tools[0].functionDeclarations[0].parameters.properties.Model.enum,['a','b','c']);
 assert.deepEqual(second.request.tools[0].functionDeclarations[0].parameters.properties.Model.enum,['a','b','c']);
});
