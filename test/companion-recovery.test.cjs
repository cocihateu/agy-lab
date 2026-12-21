'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {recoverCompanionUpdate}=require('../lab/companion-update-recovery.cjs');
function fixture(t){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'lab-update-recovery-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));const id=crypto.randomUUID(),pluginDir=path.join(folder,'agy-powertools'),dataDir=path.join(folder,'data'),stage=path.join(folder,'.powertools-native-update-'+id),backup=path.join(folder,'.powertools-native-backup-'+id);fs.mkdirSync(dataDir);return {folder,pluginDir,dataDir,stage,backup,pending:path.join(dataDir,'pending-native-update.json')};}
function packageAt(dir,version){fs.mkdirSync(dir);const data=Buffer.from(JSON.stringify({name:'agy-powertools',version}));fs.writeFileSync(path.join(dir,'plugin.json'),data);return [{path:'plugin.json',sha256:crypto.createHash('sha256').update(data).digest('hex')}];}
function plan(f,files){fs.writeFileSync(f.pending,JSON.stringify({format:1,pluginDir:f.pluginDir,stage:f.stage,backup:f.backup,oldVersion:'1.0.0',version:'1.0.1',files}));}
test('recovery works before any missing installed API module is imported',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.stage,'1.0.1');plan(f,files);assert.equal(fs.existsSync(f.pluginDir),false);assert.equal(recoverCompanionUpdate(f).action,'restored-before-promotion');assert.equal(JSON.parse(fs.readFileSync(path.join(f.pluginDir,'plugin.json'))).version,'1.0.0');assert.ok(fs.existsSync(f.stage));assert.ok(fs.existsSync(f.pending));});
test('completed promotion with a leftover journal is verified and finalized',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.pluginDir,'1.0.1');plan(f,files);const result=recoverCompanionUpdate(f);assert.equal(result.action,'completed-promotion');assert.equal(fs.existsSync(f.pending),false);assert.equal(fs.existsSync(f.backup),false);assert.equal(path.dirname(result.backup),path.join(f.dataDir,'backups'));assert.ok(fs.existsSync(path.join(result.backup,'plugin.json')));assert.equal(recoverCompanionUpdate(f).recovered,false);});
test('completed promotion keeps original backup path when dataDir/backups is blocked',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.pluginDir,'1.0.1');plan(f,files);fs.writeFileSync(path.join(f.dataDir,'backups'),'blocked');const result=recoverCompanionUpdate(f);assert.equal(result.action,'completed-promotion');assert.equal(result.backup,f.backup);assert.equal(fs.existsSync(f.pending),false);assert.ok(fs.existsSync(f.backup));});
test('tampered promoted files and escaped backup paths fail without mutation',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.pluginDir,'1.0.1');plan(f,files);fs.writeFileSync(path.join(f.pluginDir,'extra'),'bad');assert.throws(()=>recoverCompanionUpdate(f),/checksum/);assert.ok(fs.existsSync(f.pending));const record=JSON.parse(fs.readFileSync(f.pending));record.backup=path.join(f.folder,'wrong');fs.writeFileSync(f.pending,JSON.stringify(record));assert.throws(()=>recoverCompanionUpdate(f),/escaped/);assert.ok(fs.existsSync(f.pluginDir));});

test('promotion does not leave the old CommonJS updater cached on the first new launch',async t=>{
 const {applyInstalledUpdate}=require('../lab/companion-bridge.cjs');
 const {pathToFileURL}=require('node:url');const f=fixture(t);fs.mkdirSync(path.join(f.pluginDir,'api'),{recursive:true});
 const updater=path.join(f.pluginDir,'api','host-update.cjs');
 const replacement="module.exports={version:'new',applyPendingHostUpdate(){return {applied:false}}};";
 fs.writeFileSync(updater,`module.exports={version:'old',applyPendingHostUpdate(){require('node:fs').writeFileSync(__filename,${JSON.stringify(replacement)});return {applied:true}}};`);
 assert.equal(applyInstalledUpdate(f.pluginDir,f.dataDir).applied,true);
 fs.writeFileSync(path.join(f.pluginDir,'api','desktop-host.mjs'),"import updater from './host-update.cjs';export const version=updater.version;");
 const loaded=await import(pathToFileURL(path.join(f.pluginDir,'api','desktop-host.mjs')).href);assert.equal(loaded.version,'new');
});

test('recovery supports staged updates under dataDir/staging and rejects escaped stage paths',t=>{
 const f1=fixture(t);const staged1=path.join(f1.dataDir,'staging',path.basename(f1.stage));
 fs.mkdirSync(path.dirname(staged1),{recursive:true});packageAt(f1.backup,'1.0.0');const files1=packageAt(staged1,'1.0.1');
 plan({...f1,stage:staged1},files1);
 assert.equal(recoverCompanionUpdate(f1).action,'restored-before-promotion');
 assert.equal(JSON.parse(fs.readFileSync(path.join(f1.pluginDir,'plugin.json'))).version,'1.0.0');
 assert.ok(fs.existsSync(staged1));assert.ok(fs.existsSync(f1.pending));

 const f2=fixture(t);const staged2=path.join(f2.dataDir,'staging',path.basename(f2.stage));
 fs.mkdirSync(path.dirname(staged2),{recursive:true});packageAt(f2.backup,'1.0.0');const files2=packageAt(f2.pluginDir,'1.0.1');
 plan({...f2,stage:staged2},files2);
 const done=recoverCompanionUpdate(f2);
 assert.equal(done.action,'completed-promotion');
 assert.equal(path.dirname(done.backup),path.join(f2.dataDir,'backups'));
 assert.equal(fs.existsSync(f2.pending),false);assert.equal(fs.existsSync(f2.backup),false);

 const f3=fixture(t);const escaped=path.join(f3.dataDir,'other',path.basename(f3.stage));
 packageAt(f3.backup,'1.0.0');const files3=packageAt(f3.pluginDir,'1.0.1');
 plan({...f3,stage:escaped},files3);
 assert.throws(()=>recoverCompanionUpdate(f3),/escaped/);
 assert.ok(fs.existsSync(f3.pluginDir));assert.ok(fs.existsSync(f3.pending));
});
