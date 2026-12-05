'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {recoverCompanionUpdate}=require('../lab/companion-update-recovery.cjs');
function fixture(t){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'lab-update-recovery-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));const id=crypto.randomUUID(),pluginDir=path.join(folder,'agy-powertools'),dataDir=path.join(folder,'data'),stage=path.join(folder,'.powertools-native-update-'+id),backup=path.join(folder,'.powertools-native-backup-'+id);fs.mkdirSync(dataDir);return {folder,pluginDir,dataDir,stage,backup,pending:path.join(dataDir,'pending-native-update.json')};}
function packageAt(dir,version){fs.mkdirSync(dir);const data=Buffer.from(JSON.stringify({name:'agy-powertools',version}));fs.writeFileSync(path.join(dir,'plugin.json'),data);return [{path:'plugin.json',sha256:crypto.createHash('sha256').update(data).digest('hex')}];}
function plan(f,files){fs.writeFileSync(f.pending,JSON.stringify({format:1,pluginDir:f.pluginDir,stage:f.stage,backup:f.backup,oldVersion:'1.0.0',version:'1.0.1',files}));}
test('recovery works before any missing installed API module is imported',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.stage,'1.0.1');plan(f,files);assert.equal(fs.existsSync(f.pluginDir),false);assert.equal(recoverCompanionUpdate(f).action,'restored-before-promotion');assert.equal(JSON.parse(fs.readFileSync(path.join(f.pluginDir,'plugin.json'))).version,'1.0.0');assert.ok(fs.existsSync(f.stage));assert.ok(fs.existsSync(f.pending));});
test('completed promotion with a leftover journal is verified and finalized',t=>{const f=fixture(t);packageAt(f.backup,'1.0.0');const files=packageAt(f.pluginDir,'1.0.1');plan(f,files);assert.equal(recoverCompanionUpdate(f).action,'completed-promotion');assert.equal(fs.existsSync(f.pending),false);assert.ok(fs.existsSync(f.backup));assert.equal(recoverCompanionUpdate(f).recovered,false);});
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
