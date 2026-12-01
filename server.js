import express from 'express';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());

// Optional: Protect the public Render URL with HTTP Basic Auth if APP_PASSWORD is set
const APP_PASSWORD = process.env.APP_PASSWORD;
if (APP_PASSWORD) {
  app.use((req, res, next) => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Basic ')) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Codespace AGY Runner"');
      return res.status(401).send('Authentication required.');
    }
    const decoded = Buffer.from(auth.split(' ')[1], 'base64').toString();
    const password = decoded.split(':').slice(1).join(':');
    if (password !== APP_PASSWORD) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Codespace AGY Runner"');
      return res.status(401).send('Invalid password.');
    }
    next();
  });
}

app.use(express.static(path.join(__dirname, 'public')));

// 1. Fetch Codespaces (uses GH_TOKEN automatically)
app.get('/api/codespaces', async (req, res) => {
  try {
    const { stdout } = await execFileAsync('gh', [
      'codespace',
      'list',
      '--json',
      'name,displayName,repository,state'
    ]);
    res.json(JSON.parse(stdout || '[]'));
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list Codespaces. Verify GH_TOKEN has the `codespace` scope.',
      details: err.stderr || err.message
    });
  }
});

// 2. Stream `agy` execution over SSE
app.get('/api/run', (req, res) => {
  const { codespace, repo, prompt } = req.query;

  if (!codespace || !prompt) {
    return res.status(400).json({ error: 'Missing required parameters: codespace and prompt' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Prevents proxy buffering on Render
  res.flushHeaders();

  const sendEvent = (type, payload) => {
    res.write(`data: ${JSON.stringify({ type, payload })}\n\n`);
  };

  // Keep Render's proxy alive while a stopped Codespace boots up
  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 10000);

  const repoFolder = repo ? repo.split('/').pop() : '';
  const targetDir = repoFolder ? `/workspaces/${repoFolder}` : '/workspaces';
  const promptB64 = Buffer.from(prompt, 'utf8').toString('base64');

  const remoteCmd = [
    `export PATH="$PATH:$HOME/.local/bin:/usr/local/bin"`,
    `cd "${targetDir}" 2>/dev/null || cd /workspaces`,
    `PROMPT_TEXT=$(echo "${promptB64}" | base64 -d)`,
    `agy -p "$PROMPT_TEXT" --mode=auto --output-format stream-json`
  ].join(' && ');

  sendEvent('status', `Connecting to ${codespace} (waking container if stopped)...`);

  const sshProc = spawn('gh', [
    'codespace',
    'ssh',
    '-c',
    codespace,
    '--',
    '-o',
    'StrictHostKeyChecking=no',
    '-t',
    remoteCmd
  ]);

  let buffer = '';

  sshProc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        sendEvent('agy_event', parsed);
      } catch {
        sendEvent('raw', trimmed);
      }
    }
  });

  sshProc.stderr.on('data', (chunk) => {
    const msg = chunk.toString('utf8').trim();
    if (msg) sendEvent('stderr', msg);
  });

  sshProc.on('close', (code) => {
    clearInterval(heartbeat);
    if (buffer.trim()) {
      sendEvent('raw', buffer.trim());
    }
    sendEvent('done', { exitCode: code });
    res.end();
  });

  req.on('close', () => {
    clearInterval(heartbeat);
    if (!sshProc.killed) {
      sshProc.kill();
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Codespace AGY Runner listening on port ${PORT}`);
});
