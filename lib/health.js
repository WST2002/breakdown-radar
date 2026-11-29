import http from 'node:http';

// Small status endpoint for non-dashboard stages, so the platform can probe the container and show live counters.
export function serveHealth(name, getStats) {
  const port = Number(process.env.PORT || 8080);
  http
    .createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ stage: name, ok: true, ...getStats() }));
    })
    .listen(port, () => console.log(`[${name}] status on :${port}`));
}
