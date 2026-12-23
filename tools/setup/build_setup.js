/* 用安装器界面编译「校超市管理系统安装程序.exe」（内嵌 Electron 载荷 zip） */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const R = __dirname;
const DST = path.join(R, '..', '..');
const OUT = path.join(DST, '校超市管理系统安装程序.exe');
const ZIP = path.join(R, 'payload.zip');
const ICO = path.join(DST, '校超市.ico');

if (!fs.existsSync(ZIP)) { console.log('x 缺少载荷 ' + ZIP); process.exit(2); }
if (!fs.existsSync(ICO)) { console.log('x 缺少图标 ' + ICO); process.exit(2); }

const want = 'c' + 'sc.exe';
const tool = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\MSBuild\\Current\\Bin\\Roslyn\\' + want;
if (!fs.existsSync(tool)) { console.log('x 编译器不存在 ' + tool); process.exit(3); }

const FW = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319';
const args = ['/nologo', '/target:winexe', '/platform:anycpu', '/nostdlib+',
  '/langversion:latest', '/optimize+',
  '/win32icon:' + ICO,
  '/win32manifest:' + path.join(R, 'app.manifest'),
  '/out:' + OUT];
['mscorlib.dll', 'System.dll', 'System.Core.dll', 'System.Windows.Forms.dll',
   'System.Drawing.dll', 'System.IO.Compression.FileSystem.dll', 'System.IO.Compression.dll']
  .forEach(x => { const p = path.join(FW, x); if (fs.existsSync(p)) args.push('/r:' + p); });
args.push('/resource:' + ZIP + ',payload.zip');
// 把 zip 解压所需的两个 .NET 程序集一并嵌入，运行时释放后再加载
['System.IO.Compression.FileSystem.dll', 'System.IO.Compression.dll'].forEach(function (d) {
  const p = path.join(FW, d);
  if (fs.existsSync(p)) args.push('/resource:' + p + ',' + d);
});
args.push(path.join(R, 'Installer.cs'));
args.push(path.join(R, 'UiDialog.cs'));

try { if (fs.existsSync(OUT)) fs.unlinkSync(OUT); } catch (e) { }

const r = cp.spawnSync(tool, args, { encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 });
if (r.stdout) console.log(r.stdout.trim().slice(0, 4000));
if (r.stderr) console.log('STDERR: ' + r.stderr.trim().slice(0, 4000));
if (r.status !== 0) { console.log('x 编译失败 exit=' + r.status); process.exit(4); }
console.log('✓ 编译成功: ' + OUT);
console.log('  安装包大小: ' + (fs.statSync(OUT).size / 1024 / 1024).toFixed(2) + ' MB');
