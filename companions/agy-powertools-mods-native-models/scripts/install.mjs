import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from './build-release.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--plugins-dir' || !path.isAbsolute(args[1])) throw Error('Usage: node scripts/install.mjs --plugins-dir <absolute-host-plugin-directory>');
const destination = path.join(args[1], 'agy-powertools-mods-native-models');
if (fs.existsSync(destination)) throw Error('Destination already exists; close the host and retain a backup before replacing this plugin.');
for (const file of collect(root)) { const target = path.join(destination, file.path); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, file.data); }
console.log(JSON.stringify({ installed: destination, enableVia: 'Customizations', hostRestartRequired: true }));
