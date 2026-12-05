import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ITEMS = ['plugin.json', 'package.json', 'native-provider.json', 'native-provider.cjs', 'lib', 'sidecars', 'assets', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'upstream.json', 'scripts'];
export function collect(source = root) {
  const files = [];
  function visit(file) {
    const info = fs.lstatSync(file); if (info.isSymbolicLink()) throw Error('No symlinks in release');
    if (info.isDirectory()) { for (const name of fs.readdirSync(file).sort()) visit(path.join(file, name)); return; }
    if (!info.isFile()) throw Error('Invalid release item');
    const relative = path.relative(source, file).replaceAll('\\', '/');
    if (relative.includes('vendor/') || relative.includes('host-adapter/') || relative.includes('node_modules/')) throw Error('Embedded host/Powertools dependency found');
    files.push({ path: relative, data: fs.readFileSync(file) });
  }
  for (const name of ITEMS) visit(path.join(source, name));
  return files;
}
function crc32(bytes) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
export function build(out = path.join(root, 'dist')) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const files = collect(), locals = [], central = []; let offset = 0;
  for (const file of files) {
    const name = Buffer.from(`${pkg.name}/${file.path}`), data = file.data, crc = crc32(data), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(name.length, 26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, name, data); central.push(c, name); offset += h.length + name.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...locals, directory, end]), name = `${pkg.name}-${pkg.version}.zip`;
  fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, name), bytes); fs.writeFileSync(path.join(out, name + '.sha256'), createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n');
  return { file: path.join(out, name), files: files.length, bytes: bytes.length };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(build(process.argv[2])));
