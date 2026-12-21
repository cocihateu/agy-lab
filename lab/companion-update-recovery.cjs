'use strict';
// Tiny v1 recovery protocol owned by Lab, so recovery remains available even
// when promotion was interrupted while the Powertools directory was absent.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
function identity(directory) {
  if (!fs.existsSync(directory)) return null;
  if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) throw Error('Linked update directory');
  const file = path.join(directory, 'plugin.json');
  if (fs.lstatSync(file).isSymbolicLink()) throw Error('Linked plugin identity');
  const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (metadata.name !== 'agy-powertools') throw Error('Update directory identity mismatch');
  return metadata.version;
}
function verifyFiles(directory, files) {
  if (!Array.isArray(files) || files.length > 2000) throw Error('Invalid pending file manifest');
  const expected = new Map();
  for (const file of files) {
    if (typeof file.path !== 'string' || file.path.includes('\\') || file.path.split('/').some(p => !p || p === '.' || p === '..') || path.isAbsolute(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || expected.has(file.path)) throw Error('Invalid update file record');
    expected.set(file.path, file.sha256);
  }
  function walk(current, prefix = '') {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const name = prefix ? prefix + '/' + entry.name : entry.name;
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw Error('Linked update file');
      if (entry.isDirectory()) walk(target, name);
      else if (entry.isFile()) {
        if (expected.get(name) !== crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')) throw Error('Promoted update checksum mismatch');
        expected.delete(name);
      } else throw Error('Unexpected update file type');
    }
  }
  walk(directory);
  if (expected.size) throw Error('Promoted update is incomplete');
}
function relocateBackup(backupPath, dataDir, oldVersion) {
  let dest;
  let created = false;
  try {
    const backupsDir = path.join(path.resolve(dataDir), 'backups');
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(backupsDir).isSymbolicLink()) return backupPath;
    const suffix = path.basename(backupPath).replace(/^\.powertools-native-backup-/, '');
    const safeVer = String(oldVersion || 'previous').replace(/[^a-zA-Z0-9._-]/g, '_');
    dest = path.join(backupsDir, `agy-powertools-${safeVer}-${suffix}`);
    try {
      fs.renameSync(backupPath, dest);
      return dest;
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error;
      if (fs.existsSync(dest)) return backupPath;
      created = true;
      fs.cpSync(backupPath, dest, { recursive: true, force: false, errorOnExist: true });
      if (!fs.existsSync(path.join(dest, 'plugin.json'))) throw Error('Backup copy incomplete');
      fs.rmSync(backupPath, { recursive: true, force: true });
      return dest;
    }
  } catch {
    if (created && dest) try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
    return backupPath;
  }
}
function recoverCompanionUpdate({ pluginDir, dataDir }) {
  const pending = path.join(dataDir, 'pending-native-update.json');
  if (!fs.existsSync(pending)) return { recovered: false };
  const stat = fs.lstatSync(pending);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw Error('Invalid pending update record');
  const plan = JSON.parse(fs.readFileSync(pending, 'utf8'));
  const root = path.resolve(pluginDir);
  if (plan.format !== 1 || plan.pluginDir !== root) throw Error('Update target mismatch');
  const stagingDir = path.join(path.resolve(dataDir), 'staging');
  const stageParent = typeof plan.stage === 'string' ? path.dirname(plan.stage) : '';
  const allowedStageParent = stageParent === path.dirname(root) || stageParent === stagingDir;
  if (!allowedStageParent || !/^\.powertools-native-update-[a-f0-9-]{36}$/.test(path.basename(plan.stage))) {
    throw Error('Update recovery path escaped plugin parent');
  }
  if (stageParent === stagingDir && fs.existsSync(stagingDir) && fs.lstatSync(stagingDir).isSymbolicLink()) {
    throw Error('Update recovery path escaped plugin parent');
  }
  if (typeof plan.backup !== 'string' || path.dirname(plan.backup) !== path.dirname(root) || !/^\.powertools-native-backup-[a-f0-9-]{36}$/.test(path.basename(plan.backup))) {
    throw Error('Update recovery path escaped plugin parent');
  }
  const current = identity(root);
  if (current === null) {
    if (identity(plan.backup) !== plan.oldVersion) throw Error('No matching previous installation to restore');
    fs.renameSync(plan.backup, root);
    return { recovered: true, action: 'restored-before-promotion' };
  }
  if (current === plan.version && identity(plan.backup) === plan.oldVersion && !fs.existsSync(plan.stage)) {
    verifyFiles(root, plan.files);
    fs.unlinkSync(pending);
    const backup = relocateBackup(plan.backup, dataDir, plan.oldVersion);
    return { recovered: true, action: 'completed-promotion', backup };
  }
  return { recovered: false };
}
module.exports = { recoverCompanionUpdate };
