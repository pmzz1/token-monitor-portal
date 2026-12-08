'use strict';

const http = require('node:http');

const port = Number(process.env.PORTAL_INTERNAL_PORT || 17322);
const timeoutMs = Number(process.env.BACKUP_TRIGGER_TIMEOUT_MS || 120000);

const req = http.request({
  hostname: '127.0.0.1',
  port,
  path: '/internal/backup/run',
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'content-length': '2'
  },
  timeout: timeoutMs
}, (res) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (res.statusCode === 200) {
      process.stdout.write(`${body}\n`);
      process.exit(0);
    }
    process.stderr.write(`HTTP ${res.statusCode} ${body}\n`);
    process.exit(res.statusCode === 409 ? 2 : 1);
  });
});

req.on('timeout', () => {
  req.destroy(new Error('backup_request_timeout'));
});

req.on('error', (err) => {
  process.stderr.write(`Backup trigger failed: ${err.message}\n`);
  process.exit(1);
});

req.write('{}');
req.end();
