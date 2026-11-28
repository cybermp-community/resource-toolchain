// A build command that starts a grandchild and then waits forever: the timeout
// has to take down this process and the grandchild it spawned.
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const child = spawn(process.execPath, [join(__dirname, 'grandchild.js')], {
  stdio: 'ignore',
});
writeFileSync(join(__dirname, 'grandchild.pid'), String(child.pid));

setInterval(() => {}, 1000);
