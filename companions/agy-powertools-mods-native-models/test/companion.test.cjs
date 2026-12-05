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
