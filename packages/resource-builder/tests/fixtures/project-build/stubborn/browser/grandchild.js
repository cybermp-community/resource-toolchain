// Survives SIGTERM so the timeout has to wait it out or escalate to SIGKILL.
// It exits on its own quickly, keeping the test fast without weakening it: the
// build promise must not settle while this process is still alive.
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 1000);
