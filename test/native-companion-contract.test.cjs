'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {once}=require('node:events');
const {pathToFileURL}=require('node:url');
const {openBridge}=require('../lab/companion-bridge.cjs');
const {startCloudProxy}=require('../lab/cloud-proxy.cjs');
const companionRoot=path.resolve(__dirname,'../companions/agy-powertools-mods-native-models');
const ptRoot=path.resolve(process.env.POWERTOOLS_SOURCE || path.join(__dirname,'../../agy-powertools'));
const hasPt=fs.existsSync(path.join(ptRoot,'api/native-providers.mjs'));
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lab-companion-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function save(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));}
async function server(t,fn){const s=http.createServer((req,res)=>{Promise.resolve(fn(req,res)).catch(e=>{res.writeHead(500);res.end(e.message);});});s.listen(0,'127.0.0.1');await once(s,'listening');t.after(()=>{s.closeAllConnections();s.close();});return `http://127.0.0.1:${s.address().port}`;}
function enable(profile,dataDir,pt=ptRoot){save(path.join(profile,'native-companions.json'),{enabled:true,apiVersion:1,powertoolsDir:pt,companionDir:companionRoot,dataDir});}
test('plain Lab loads no companion without explicit configuration',async t=>{let loaded=0;assert.equal(await openBridge({profileDir:temp(t),loadModule:async()=>{loaded++;}}),null);assert.equal(loaded,0);});
test('disabled plugins fail before external code loads',{skip:!hasPt},async t=>{
 const profile=temp(t);enable(profile,path.join(profile,'models'));save(path.join(profile,'gemini/config/config.json'),{plugins:{'agy-powertools':{enabled:false}}});let loads=0;
 await assert.rejects(openBridge({profileDir:profile,loadModule:async()=>{loads++;}}),/disabled/);assert.equal(loads,0);
});
test('three independently installed packages route local models, preserve official errors and respect disable',{skip:!hasPt},async t=>{
 const profile=temp(t),dataDir=path.join(profile,'models');let providerCalls=0,googleCalls=0;
 const local=await server(t,async(req,res)=>{providerCalls++;assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,undefined);let body='';for await(const c of req)body+=c;assert.doesNotMatch(body,/google-secret|google-project/);res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:'local result'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');});
 const {createConnectionsStore}=require(path.join(companionRoot,'lib/connections.cjs'));const store=createConnectionsStore({dataDir});store.saveDiscoveredModels({baseUrl:local+'/v1',models:[{id:'coder'}]});
 let forbidden=false;const upstream=await server(t,async(req,res)=>{googleCalls++;res.setHeader('content-type','application/json');if(forbidden){res.writeHead(403);res.end('{"error":"permission denied"}');return;}res.end(JSON.stringify({models:{native:{model:'MODEL_PLACEHOLDER_M1'}},agentModelSorts:[{groups:[{modelIds:['native']}]}]}));});
 enable(profile,dataDir);const bridge=await openBridge({profileDir:profile});t.after(()=>bridge.registry.close());
 assert.ok(bridge.companion.panel.file.startsWith(companionRoot));
 const proxy=await startCloudProxy({upstream,external:bridge.route});t.after(()=>proxy.close());
 const cat=await(await fetch(proxy.url+'/v1internal:fetchAvailableModels',{method:'POST',body:'{}'})).json();const model=Object.keys(cat.models).find(id=>id.startsWith('agy-ext-'));
 assert.ok(model);assert.equal(cat.models[model].displayName,'coder');assert.doesNotMatch(JSON.stringify(cat),/127\.0\.0\.1/);
 const count=googleCalls;const generation=await fetch(proxy.url+'/v1internal:streamGenerateContent',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer google-secret'},body:JSON.stringify({model,project:'google-project',request:{contents:[{role:'user',parts:[{text:'hi'}]}]}})});
 assert.match(await generation.text(),/local result/);assert.equal(providerCalls,1);assert.equal(googleCalls,count);
 forbidden=true;const denied=await fetch(proxy.url+'/v1internal:fetchAvailableModels',{method:'POST'});assert.equal(denied.status,403);
 save(path.join(profile,'gemini/config/config.json'),{plugins:{'agy-powertools-mods-native-models':{enabled:false}}});
 const stopped=await fetch(proxy.url+'/v1internal:streamGenerateContent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model,request:{}})});assert.equal(stopped.status,503);assert.equal(providerCalls,1);
});
test('Powertools can be replaced in its own directory without changing companion files',{skip:!hasPt},async t=>{
 const profile=temp(t),copy=path.join(profile,'powertools-release'),dataDir=path.join(profile,'models');
 fs.cpSync(ptRoot,copy,{recursive:true,filter:file=>!['.git','node_modules','dist'].includes(path.basename(file))});
 const pluginHash=fs.readFileSync(path.join(companionRoot,'native-provider.cjs'),'utf8');
 enable(profile,dataDir,copy);const first=await openBridge({profileDir:profile});assert.equal(first.registry.list().length,1);await first.registry.close();
 const pkgFile=path.join(copy,'package.json'),pkg=JSON.parse(fs.readFileSync(pkgFile));pkg.version='99.0.0-contract-test';fs.writeFileSync(pkgFile,JSON.stringify(pkg));
 const second=await openBridge({profileDir:profile});assert.equal(second.registry.list().length,1);await second.registry.close();assert.equal(fs.readFileSync(path.join(companionRoot,'native-provider.cjs'),'utf8'),pluginHash);
});


test('companion bridge emits hidden agy-ext--exec slots accepted by Powertools and routes them locally',{skip:!hasPt},async t=>{
 const profile=temp(t),dataDir=path.join(profile,'models');let providerCalls=0;
 const local=await server(t,async(req,res)=>{providerCalls++;assert.equal(req.url,'/v1/chat/completions');let body='';for await(const c of req)body+=c;assert.doesNotMatch(body,/google-secret|google-project/);res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:'exec local result'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');});
 const {createConnectionsStore}=require(path.join(companionRoot,'lib/connections.cjs'));const store=createConnectionsStore({dataDir});
 store.saveDiscoveredModels({baseUrl:local+'/v1',models:[{id:'coder',contextTokens:512000}]});
 const upstream=await server(t,async(req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({models:{planner:{model:'MODEL_PLACEHOLDER_M532',maxTokens:1048576,maxOutputTokens:65536}},agentModelSorts:[{groups:[{modelIds:['planner']}]}]}));});
 enable(profile,dataDir);const bridge=await openBridge({profileDir:profile});t.after(()=>bridge.registry.close());
 const proxy=await startCloudProxy({upstream,external:bridge.route});t.after(()=>proxy.close());
 const cat=await(await fetch(proxy.url+'/v1internal:fetchAvailableModels',{method:'POST',body:'{}'})).json();
 const regular=Object.keys(cat.models).find(id=>id.startsWith('agy-ext-')&&!id.startsWith('agy-ext--exec-'));
 const execIds=Object.keys(cat.models).filter(id=>id.startsWith('agy-ext--exec-'));
 assert.ok(regular);assert.ok(execIds.length>=2);
 const groups=cat.agentModelSorts[0].groups;
 assert.equal(groups[0].modelIds.includes(regular),true);
 for(const execId of execIds)assert.equal(groups[0].modelIds.includes(execId),false);
 assert.equal(groups.at(-1).modelIds.includes(execIds[0]),true);
 // Verify Powertools registry.route.rewriteCatalogue validates the emitted catalogue cleanly.
 const rewritten=bridge.registry.route.rewriteCatalogue({models:{planner:{model:'MODEL_PLACEHOLDER_M532',maxTokens:1048576,maxOutputTokens:65536}},agentModelSorts:[{groups:[{modelIds:['planner']}]}]});
 assert.equal(rewritten.models[regular].model,cat.models[regular].model);
 assert.ok(execIds.every(id=>rewritten.models[id]?.model));
 // Verify hidden executor companion ID routes locally without leaking Google headers/project.
 const execRes=await fetch(proxy.url+'/v1internal:streamGenerateContent',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer google-secret'},body:JSON.stringify({model:execIds[0],project:'google-project',request:{contents:[{role:'user',parts:[{text:'hi'}]}]}})});
 assert.match(await execRes.text(),/exec local result/);
 assert.equal(providerCalls,1);
});

test('cloud-desktop geminiEnvironment is safe under companion bridge mode before nativeRoute initialization',()=>{
 const cloudDesktop=require('../lab/cloud-desktop.cjs');
 assert.deepEqual(cloudDesktop.geminiEnvironment('http://127.0.0.1:1'),{});
});
