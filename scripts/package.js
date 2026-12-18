// Builds dist/heron-transfer.zip for a Flex Consumption deployment: host.json, package.json,
// package-lock.json, src/ and the production node_modules, all at the ZIP root (the host looks for
// host.json there; a wrapping folder leaves the app with no function).
// Node has no ZIP writer, and Windows and Linux have no zip tool in common: hence the small
// writer below: stored or deflated entries, Unix modes, no ZIP64.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'stage');
const ZIP = path.join(DIST, 'heron-transfer.zip');
const SOURCES = ['host.json', 'package.json', 'package-lock.json', 'src'];

function npm(args, cwd) {
  // Under "npm run", npm_execpath is npm's own CLI script. Running it with this node avoids
  // spawning npm.cmd, which Node refuses to do without a shell on Windows.
  const cli = process.env.npm_execpath;
  const result = cli && cli.endsWith('.js')
    ? spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit' })
    : spawnSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}`);
  }
}

function stage() {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  for (const name of SOURCES) fs.cpSync(path.join(ROOT, name), path.join(STAGE, name), { recursive: true });
  // No bin links: they are symbolic links on Linux, and nothing runs them at runtime.
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'], STAGE);
}

// Entries in a stable order, directories before their content.
function collect(dir, prefix, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link in the package, refusing to follow it: ${name}`);
    if (entry.isDirectory()) {
      out.push({ name: `${name}/`, full, directory: true });
      collect(full, name, out);
    } else if (entry.isFile()) {
      out.push({ name, full, directory: false });
    }
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const UTF8_NAMES = 0x0800;
const MADE_BY_UNIX = (3 << 8) | 20;
const FILE_MODE = 0o100644;
const DIRECTORY_MODE = 0o040755;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

function writeZip(entries, file) {
  if (entries.length >= MAX_U16) throw new Error(`${entries.length} entries: past what a ZIP without ZIP64 can hold`);
  const fd = fs.openSync(file, 'w');
  const central = [];
  let offset = 0;
  const write = (buffer) => {
    fs.writeSync(fd, buffer);
    offset += buffer.length;
  };
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8');
      const { time, date } = dosTime(fs.statSync(entry.full).mtime);
      const data = entry.directory ? Buffer.alloc(0) : fs.readFileSync(entry.full);
      const deflated = data.length ? zlib.deflateRawSync(data, { level: 9 }) : data;
      const method = deflated.length < data.length ? 8 : 0;
      const body = method === 8 ? deflated : data;
      const crc = crc32(data);
      if (offset >= MAX_U32 || data.length >= MAX_U32) throw new Error(`${entry.name}: past what a ZIP without ZIP64 can hold`);

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(UTF8_NAMES, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);

      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(MADE_BY_UNIX, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(UTF8_NAMES, 8);
      header.writeUInt16LE(method, 10);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(date, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(body.length, 20);
      header.writeUInt32LE(data.length, 24);
      header.writeUInt16LE(name.length, 28);
      // Unix mode in the high half; 0x10 is the MS-DOS directory flag that Windows tools read.
      header.writeUInt32LE(((entry.directory ? DIRECTORY_MODE : FILE_MODE) * 0x10000 + (entry.directory ? 0x10 : 0)) >>> 0, 38);
      header.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([header, name]));

      write(local);
      write(name);
      write(body);
    }

    const directoryOffset = offset;
    const directory = Buffer.concat(central);
    if (directoryOffset + directory.length >= MAX_U32) throw new Error('Archive past 4 GiB: ZIP64 would be needed');
    write(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(directoryOffset, 16);
    write(end);
  } finally {
    fs.closeSync(fd);
  }
  return offset;
}

function main() {
  stage();
  const entries = [...SOURCES, 'node_modules'].flatMap((name) => {
    const full = path.join(STAGE, name);
    return fs.statSync(full).isDirectory() ? [{ name: `${name}/`, full, directory: true }, ...collect(full, name, [])] : [{ name, full, directory: false }];
  });
  fs.rmSync(ZIP, { force: true });
  const size = writeZip(entries, ZIP);
  fs.rmSync(STAGE, { recursive: true, force: true });

  const top = [...new Set(entries.map((e) => e.name.split('/')[0] + (e.name.includes('/') ? '/' : '')))];
  console.log(`${path.relative(ROOT, ZIP)}: ${size} bytes, ${entries.length} entries`);
  console.log(`top level: ${top.join(', ')}`);
}

main();
