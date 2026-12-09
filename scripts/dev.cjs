const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const serverScript = path.join(rootDir, 'server', 'src', 'server.js');
const viteBin = path.join(rootDir, 'node_modules', 'vite', 'bin', 'vite.js');

function canListen(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once('error', () => resolve(false))
      .once('listening', () => tester.close(() => resolve(true)));
    if (host) tester.listen(port, host);
    else tester.listen(port);
  });
}

async function isPortAvailable(port) {
  const anyOk = await canListen(port);
  const v4Ok = await canListen(port, '127.0.0.1');
  return anyOk && v4Ok;
}

async function pickPort(preferred) {
  for (let p = preferred; p < preferred + 10; p++) {
    if (await isPortAvailable(p)) return p;
  }
  return preferred;
}

(async () => {
  const preferredApiPort = Number(process.env.PORT || 3000);
  const apiPort = await pickPort(preferredApiPort);

  console.log('====================================================');
  console.log('  STARTING RYVON FULL-STACK SYSTEM (Vite + API)     ');
  if (apiPort !== preferredApiPort) {
    console.warn(`  Port ${preferredApiPort} is occupied by another process; using API port ${apiPort}`);
  }
  console.log(`  Backend API: http://127.0.0.1:${apiPort}`);
  console.log('====================================================');

  const serverProcess = spawn(process.execPath, [serverScript], {
    cwd: path.join(rootDir, 'server'),
    stdio: 'inherit',
    env: { ...process.env, PORT: String(apiPort) },
  });

  const viteProcess = spawn(process.execPath, [viteBin], {
    cwd: rootDir,
    stdio: 'inherit',
    env: { ...process.env, VITE_PROXY_TARGET: `http://127.0.0.1:${apiPort}` },
  });

  const cleanup = () => {
    try { serverProcess.kill(); } catch {}
    try { viteProcess.kill(); } catch {}
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
})();
