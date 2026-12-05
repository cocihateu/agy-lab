'use strict';
const os = require('node:os');
const path = require('node:path');
const PLUGIN_ID = 'agy-powertools-mods-native-models';
function pluginDataDir(home = os.homedir()) {
  const override = process.env.AGY_NATIVE_MODELS_DATA_DIR;
  if (override && !path.isAbsolute(override)) throw new Error('AGY_NATIVE_MODELS_DATA_DIR 必须是绝对路径。');
  if (override) return override;
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (appData) {
    if (!path.isAbsolute(appData)) throw new Error('ANTIGRAVITY_APP_DATA_DIR 必须是绝对路径。');
    return path.join(appData, 'plugin_data', PLUGIN_ID);
  }
  return path.join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
}
module.exports = { PLUGIN_ID, pluginDataDir };
