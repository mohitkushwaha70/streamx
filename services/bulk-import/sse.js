// Live dashboard event stream. Tails persistent MongoDB events by monotonic
// per-batch sequence so web and standalone worker processes both deliver updates.
const { redactSecrets } = require('./security');

function createEventHub({ queue, pollMs = 1000, heartbeatMs = 15000 }) {
  const clients = new Set();

  function broadcast(payload, scope = {}) {
    const text = redactSecrets(JSON.stringify(payload));
    for (const client of clients) {
      if (scope.batchId && client.batchId && scope.batchId !== client.batchId) continue;
      try { client.res.write(`event: bulk\ndata: ${text}\n\n`); } catch (e) { clients.delete(client); }
    }
  }

  function attach(res, { batchId = '', jobId = '', after = 0, oneShotMs = 0 } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');
    let lastSeq = Number(after) || 0;
    let closed = false;
    let timer = null;
    let beat = null;

    const client = { res, batchId, lastSeq };
    clients.add(client);

    async function pump() {
      if (closed) return;
      try {
        const events = await queue.listEvents({ batchId, jobId, after: lastSeq, limit: 100 });
        for (const ev of events) {
          if (ev.seq && ev.seq > lastSeq) lastSeq = ev.seq;
          client.lastSeq = lastSeq;
          res.write(`event: bulk\ndata: ${redactSecrets(JSON.stringify({
            id: ev.seq, batchId: ev.batchId, jobId: ev.jobId, type: ev.type,
            level: ev.level, message: ev.message, data: ev.data, ts: ev.ts
          }))}\n\n`);
        }
        const batch = batchId ? await queue.getBatch(batchId) : null;
        if (batch) {
          res.write(`event: snapshot\ndata: ${redactSecrets(JSON.stringify(batch))}\n\n`);
        }
      } catch (e) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: redactSecrets(e.message || '') })}\n\n`);
      }
    }

    pump();
    if (!oneShotMs) {
      timer = setInterval(pump, pollMs);
      beat = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, heartbeatMs);
    }
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearInterval(beat);
      clients.delete(client);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    if (oneShotMs) setTimeout(() => { pump().finally(() => { res.end(); cleanup(); }); }, oneShotMs);
    return cleanup;
  }

  return { attach, broadcast, clientCount: () => clients.size };
}

module.exports = { createEventHub };
