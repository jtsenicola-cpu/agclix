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

function getGitAuthFlags() {
  const ghToken = process.env.GH_TOKEN || '';
  if (!ghToken) return '';
  const b64 = Buffer.from(`x-access-token:${ghToken}`, 'utf8').toString('base64');
  return `-c "http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}"`;
}

function getTargetDir(repo) {
  const repoFolder = repo ? repo.split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '') : '';
  return repoFolder ? `/workspaces/${repoFolder}` : '/workspaces';
}

function formatExecError(err) {
  return [err.stdout, err.stderr, err.message]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .map((s) => s.replace(/AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi, 'AUTHORIZATION: basic [REDACTED]'))
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join('\n');
}

async function execInCodespace(codespace, remoteCmd) {
  return execFileAsync(
    'gh',
    [
      'codespace',
      'ssh',
      '-c',
      codespace,
      '--',
      '-o',
      'StrictHostKeyChecking=no',
      remoteCmd
    ],
    { maxBuffer: 5 * 1024 * 1024 }
  );
}

// 2. Stream `agy` execution over SSE
app.get('/api/run', (req, res) => {
  const { codespace, repo, prompt, pull = 'true', permissionMode = 'full' } = req.query;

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

  const targetDir = getTargetDir(repo);
  const promptB64 = Buffer.from(prompt, 'utf8').toString('base64');
  const agyModeFlag =
    permissionMode === 'accept-edits' ? '--mode=accept-edits' : '--dangerously-skip-permissions';

  const cmdParts = [
    `export PATH="$PATH:$HOME/.local/bin:/usr/local/bin"`,
    `{ cd "${targetDir}" 2>/dev/null || cd /workspaces; }`
  ];

  if (pull === 'true') {
    cmdParts.push(
      `if [ -d .git ]; then echo "[git] Pulling latest changes..." && { GIT_TERMINAL_PROMPT=0 git pull --rebase --autostash 2>&1 || { git rebase --abort >/dev/null 2>&1; echo "[git] Pull skipped (conflict or auth issue)"; }; }; fi`
    );
  }

  cmdParts.push(
    `PROMPT_TEXT=$(echo "${promptB64}" | base64 -d)`,
    `agy -p "$PROMPT_TEXT" ${agyModeFlag} --output-format stream-json`
  );

  const remoteCmd = cmdParts.join(' && ');

  sendEvent('status', `Connecting to ${codespace} (waking container if stopped)...`);

  const sshProc = spawn('gh', [
    'codespace',
    'ssh',
    '-c',
    codespace,
    '--',
    '-o',
    'StrictHostKeyChecking=no',
    '-T',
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

// 3. Git status & diff inside Codespace
app.get('/api/git/status', async (req, res) => {
  const { codespace, repo } = req.query;
  if (!codespace) {
    return res.status(400).json({ error: 'Missing required parameter: codespace' });
  }

  const targetDir = getTargetDir(repo);
  const sep = '__AGCLIX_SEP__';
  const remoteCmd = [
    `cd "${targetDir}" 2>/dev/null || cd /workspaces`,
    `git rev-parse --abbrev-ref HEAD 2>/dev/null || echo ""`,
    `echo "${sep}"`,
    `git status --short 2>/dev/null || echo ""`,
    `echo "${sep}"`,
    `git rev-list --count @{u}..HEAD 2>/dev/null || echo "0"`,
    `echo "${sep}"`,
    `git diff --stat 2>/dev/null || echo ""`,
    `echo "${sep}"`,
    `git diff 2>/dev/null | head -c 100000 || echo ""`
  ].join(' ; ');

  try {
    const { stdout } = await execInCodespace(codespace, remoteCmd);
    const [branch = '', status = '', aheadRaw = '0', stat = '', diff = ''] = stdout
      .split(sep)
      .map((s) => s.trim());
    const ahead = parseInt(aheadRaw, 10) || 0;
    res.json({ branch, status, ahead, stat, diff });
  } catch (err) {
    res.status(500).json({
      error: 'Failed to read git status from Codespace.',
      details: formatExecError(err)
    });
  }
});

// 4. Git pull inside Codespace
app.post('/api/git/pull', async (req, res) => {
  const { codespace, repo } = req.body || {};
  if (!codespace) {
    return res.status(400).json({ error: 'Missing required parameter: codespace' });
  }

  const targetDir = getTargetDir(repo);
  const authFlags = getGitAuthFlags();
  const pullCmd = authFlags
    ? `GIT_TERMINAL_PROMPT=0 git pull --rebase --autostash 2>&1 || { git rebase --abort >/dev/null 2>&1; GIT_TERMINAL_PROMPT=0 git ${authFlags} pull --rebase --autostash 2>&1; }`
    : `GIT_TERMINAL_PROMPT=0 git pull --rebase --autostash 2>&1`;
  const remoteCmd = `{ cd "${targetDir}" 2>/dev/null || cd /workspaces; } && { ${pullCmd} || { git rebase --abort >/dev/null 2>&1; exit 1; }; }`;

  try {
    const { stdout, stderr } = await execInCodespace(codespace, remoteCmd);
    res.json({ output: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Already up to date.' });
  } catch (err) {
    res.status(500).json({
      error: 'Git pull failed.',
      details: formatExecError(err)
    });
  }
});

// 5. Git commit & push inside Codespace
app.post('/api/git/push', async (req, res) => {
  const { codespace, repo, message } = req.body || {};
  if (!codespace) {
    return res.status(400).json({ error: 'Missing required parameter: codespace' });
  }

  const targetDir = getTargetDir(repo);
  const commitMsg = (message && message.trim()) || 'Update via agy';
  const msgB64 = Buffer.from(commitMsg, 'utf8').toString('base64');

  const pushFlags = getGitAuthFlags();

  const pushCmd = pushFlags
    ? `if git rev-parse --abbrev-ref --symbolic-full-name @{u} >/dev/null 2>&1; then GIT_TERMINAL_PROMPT=0 git push 2>&1 || GIT_TERMINAL_PROMPT=0 git ${pushFlags} push 2>&1; else GIT_TERMINAL_PROMPT=0 git push -u origin HEAD 2>&1 || GIT_TERMINAL_PROMPT=0 git ${pushFlags} push -u origin HEAD 2>&1; fi`
    : `if git rev-parse --abbrev-ref --symbolic-full-name @{u} >/dev/null 2>&1; then GIT_TERMINAL_PROMPT=0 git push 2>&1; else GIT_TERMINAL_PROMPT=0 git push -u origin HEAD 2>&1; fi`;

  const remoteCmd = [
    `{ cd "${targetDir}" 2>/dev/null || cd /workspaces; }`,
    `COMMIT_MSG=$(echo "${msgB64}" | base64 -d)`,
    `GIT_USER=$(git config user.name || echo "\${GITHUB_USER:-Codespace AGY}")`,
    `GIT_EMAIL=$(git config user.email || echo "\${GITHUB_USER:-agy}@users.noreply.github.com")`,
    `git add -A 2>&1`,
    `if ! git diff --cached --quiet; then git -c user.name="$GIT_USER" -c user.email="$GIT_EMAIL" commit -m "$COMMIT_MSG" 2>&1; else echo "No new changes to commit."; fi`,
    pushCmd
  ].join(' && ');

  try {
    const { stdout, stderr } = await execInCodespace(codespace, remoteCmd);
    res.json({ output: [stdout, stderr].filter(Boolean).join('\n').trim() || 'Pushed successfully.' });
  } catch (err) {
    res.status(500).json({
      error: 'Git commit/push failed.',
      details: formatExecError(err)
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Codespace AGY Runner listening on port ${PORT}`);
});
