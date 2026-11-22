#!/usr/bin/env node
'use strict';

// 実機なしデモ: シミュレーターとミキサーを同時に起動し、ブラウザを開く（Mac / Windows / Linux 共通）
const { spawn, exec } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const URL = 'http://localhost:8160/';

const mock = spawn(process.execPath, [path.join(__dirname, 'mock-v160hd.js'), '--port', '18023'], { stdio: 'inherit' });
const server = spawn(process.execPath, [path.join(root, 'server.js'), '--host', '127.0.0.1', '--port', '18023'], { stdio: 'inherit', cwd: root });

setTimeout(() => {
  const cmd = process.platform === 'win32' ? `start "" "${URL}"` : process.platform === 'darwin' ? `open "${URL}"` : `xdg-open "${URL}"`;
  exec(cmd, () => {});
  console.log(`\nデモ起動中: ${URL} をブラウザで開いてください（終了は Ctrl+C）`);
}, 1500);

const stop = () => {
  mock.kill();
  server.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', stop);
