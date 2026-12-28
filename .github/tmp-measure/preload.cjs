// Measurement only: logs every child process, kill and local HTTP exchange of a Node process.
'use strict';
const fs = require('node:fs');
const cp = require('node:child_process');
if (process.env.MEASURE_CORES) require('node:os').availableParallelism = () => Number(process.env.MEASURE_CORES);
const dir = process.env.MEASURE_DIR;
if (dir) {
  const fd = fs.openSync(`${dir}/proc-${process.pid}.ndjson`, 'a');
  let buffer = '';
  const flush = () => {
    if (buffer) fs.writeSync(fd, buffer);
    buffer = '';
  };
  const log = (e, d) => {
    buffer += `${JSON.stringify({ t: Date.now(), e, ...d })}\n`;
    if (buffer.length > 65536) flush();
  };
  log('process', { pid: process.pid, argv: process.argv.slice(1), cores: require('node:os').cpus().length, parallelism: require('node:os').availableParallelism() });
  setInterval(flush, 1000).unref();
  process.on('exit', () => (log('process-exit', {}), flush()));
  const stack = () =>
    new Error().stack.split('\n').slice(3, 9).map((l) => l.trim().replace(/^at /, '').replace(/\(?file:.*\/dist\//, '(')).join(' < ');
  const original = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (options) {
    const result = original.call(this, options);
    const pid = this.pid;
    const args = (options.args || []).map(String);
    log('spawn', { pid, args });
    const verbose = args.includes('bootstatus');
    for (const name of ['stdout', 'stderr']) {
      const stream = this[name];
      if (!stream) continue;
      const push = stream.push;
      stream.push = function (chunk, ...rest) {
        if (chunk) log('out', { pid, s: name, n: chunk.length, ...(verbose ? { text: String(chunk).slice(0, 400) } : {}) });
        return push.call(this, chunk, ...rest);
      };
    }
    this.once('exit', (code, signal) => log('exit', { pid, code, signal }));
    this.once('close', () => log('close', { pid }));
    return result;
  };
  const kill = process.kill;
  process.kill = function (pid, signal) {
    if (signal !== 0) log('kill', { pid, signal: signal || 'SIGTERM', stack: stack() });
    return kill.call(process, pid, signal);
  };
  const childKill = cp.ChildProcess.prototype.kill;
  cp.ChildProcess.prototype.kill = function (signal) {
    log('kill', { pid: this.pid, signal: signal || 'SIGTERM', stack: stack() });
    return childKill.call(this, signal);
  };
  const spawnSync = cp.spawnSync;
  cp.spawnSync = function (file, ...rest) {
    const t0 = Date.now();
    const result = spawnSync.call(this, file, ...rest);
    log('sync', { ms: Date.now() - t0, file, args: Array.isArray(rest[0]) ? rest[0].map(String) : [], signal: result.signal });
    return result;
  };
  require('node:module').syncBuiltinESMExports();
  const dc = require('node:diagnostics_channel');
  const ids = new WeakMap();
  let next = 0;
  const id = (r) => (ids.has(r) || ids.set(r, ++next), ids.get(r));
  dc.subscribe('undici:request:create', ({ request }) => log('http', { id: id(request), k: 'start', url: `${request.origin}${request.path}`, body: typeof request.body === 'string' ? request.body.slice(0, 160) : undefined }));
  dc.subscribe('undici:request:headers', ({ request, response }) => log('http', { id: id(request), k: 'headers', status: response.statusCode }));
  dc.subscribe('undici:request:trailers', ({ request }) => log('http', { id: id(request), k: 'end' }));
  dc.subscribe('undici:request:error', ({ request, error }) => log('http', { id: id(request), k: 'error', error: String(error && (error.code || error.message)).slice(0, 120) }));
  dc.subscribe('http.client.request.start', ({ request }) => log('http1', { id: id(request), k: 'start', host: request.getHeader('host'), path: request.path }));
  dc.subscribe('http.client.response.finish', ({ request, response }) => log('http1', { id: id(request), k: 'end', status: response.statusCode }));
  dc.subscribe('http.client.request.error', ({ request, error }) => log('http1', { id: id(request), k: 'error', error: String(error && error.code) }));
  const { monitorEventLoopDelay } = require('node:perf_hooks');
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  setInterval(() => {
    log('loop', { max: Math.round(loop.max / 1e6), p99: Math.round(loop.percentile(99) / 1e6), cpu: process.cpuUsage() });
    loop.reset();
  }, 5000).unref();
}
