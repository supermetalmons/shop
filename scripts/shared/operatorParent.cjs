const { realpathSync, rmSync, writeSync } = require('node:fs');
const { Socket } = require('node:net');
const { constants } = require('node:os');
const { basename, dirname, resolve } = require('node:path');

const directory = process.cwd();
const generated = realpathSync(resolve(__dirname, '../../cloud/workers/api/.cloudflare'));
if (dirname(directory) !== generated || !/^cli-[a-zA-Z0-9]{6}$/.test(basename(directory))) {
  throw new Error('Expected a private Cloudflare operator directory.');
}

process.once('exit', () => {
  process.chdir(generated);
  rmSync(directory, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(128 + constants.signals[signal]));
}

// The parent's end of fd 3 closes even if a synchronous caller is killed while blocked.
if (process.platform === 'win32') {
  // Windows gives the child a write-only pipe at this descriptor.
  const byte = Buffer.alloc(1);
  const checkOwner = () => {
    try { writeSync(3, byte); } catch { process.exit(1); }
  };
  checkOwner();
  setInterval(checkOwner, 50).unref();
} else {
  const owner = new Socket({ fd: 3, readable: true, writable: false });
  owner.on('end', () => process.exit(1));
  owner.on('error', () => process.exit(1));
  owner.unref().resume();
}
