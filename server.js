// ═════════════════════════════════════════════════════════════════
// Lewa Coder Backend — Cloud-ready AI coding agent server
// Observe → Act → Verify loop with file ops, terminal, tests, linting
// ═════════════════════════════════════════════════════════════════

import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { v4 as uuidv4 } from 'uuid';
import fs from 'fs/promises';
import path from 'path';
import { execSync, spawn } from 'child_process';
import os from 'os';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;
const SANDBOX_DIR = process.env.SANDBOX_DIR || path.join(os.tmpdir(), 'lewa-coder-sandbox');
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB max file size
const MAX_PROJECT_SIZE = 500 * 1024 * 1024; // 500MB max project size

// ─────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────

app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000', 'http://localhost:5173'],
  credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Rate limiting: 100 requests per 15 minutes per IP
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: 'Too many requests, please try again later',
  skip: (req) => req.path === '/health'
});
app.use(limiter);

// File upload handler
const upload = multer({
  dest: path.join(SANDBOX_DIR, 'uploads'),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const blocked = ['.exe', '.bat', '.cmd', '.sh'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (blocked.includes(ext)) return cb(new Error('File type not allowed'));
    cb(null, true);
  }
});

// ─────────────────────────────────────────────────────────────────
// Utilities — File & Project Management
// ─────────────────────────────────────────────────────────────────

async function ensureSandbox(sessionId) {
  const sessionDir = path.join(SANDBOX_DIR, sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  return sessionDir;
}

async function analyzeProject(sessionId) {
  const sessionDir = await ensureSandbox(sessionId);
  const files = [];
  const deps = new Set();
  let totalSize = 0;

  async function scanDir(dir, depth = 0) {
    if (depth > 5 || totalSize > MAX_PROJECT_SIZE) return; // prevent deep recursion
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (['.git', 'node_modules', '.env', '__pycache__'].includes(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        const stat = await fs.stat(fullPath);
        totalSize += stat.size;
        if (totalSize > MAX_PROJECT_SIZE) break;

        if (entry.isDirectory()) {
          await scanDir(fullPath, depth + 1);
        } else {
          const ext = path.extname(entry.name).toLowerCase();
          const relPath = path.relative(sessionDir, fullPath);
          files.push({ name: entry.name, path: relPath, size: stat.size, ext });

          // Parse dependencies from package.json, requirements.txt, go.mod, etc.
          if (entry.name === 'package.json') {
            try {
              const content = await fs.readFile(fullPath, 'utf-8');
              const pkg = JSON.parse(content);
              Object.keys(pkg.dependencies || {}).forEach(d => deps.add(d));
              Object.keys(pkg.devDependencies || {}).forEach(d => deps.add(d));
            } catch (e) {}
          }
          if (entry.name === 'requirements.txt') {
            try {
              const content = await fs.readFile(fullPath, 'utf-8');
              content.split('\n').forEach(line => {
                const pkg = line.split('==')[0].split('>=')[0].trim();
                if (pkg) deps.add(pkg);
              });
            } catch (e) {}
          }
        }
      }
    } catch (e) {
      console.error(`Error scanning ${dir}:`, e.message);
    }
  }

  await scanDir(sessionDir);

  return {
    files: files.slice(0, 1000), // limit to 1000 files in response
    fileCount: files.length,
    depCount: deps.size,
    dependencies: Array.from(deps).slice(0, 100),
    totalSize,
    languages: detectLanguages(files)
  };
}

function detectLanguages(files) {
  const langs = {};
  files.forEach(f => {
    const ext = f.ext.toLowerCase();
    if (!langs[ext]) langs[ext] = 0;
    langs[ext]++;
  });
  return langs;
}

// ─────────────────────────────────────────────────────────────────
// Utilities — Safe Command Execution
// ─────────────────────────────────────────────────────────────────

// Blocked commands to prevent misuse
const BLOCKED_COMMANDS = ['sudo', 'rm -rf', 'format', 'mkfs', 'dd if=', 'shutdown', 'reboot'];

function isSafeCommand(cmd) {
  const lower = cmd.toLowerCase();
  return !BLOCKED_COMMANDS.some(blocked => lower.includes(blocked));
}

async function execCommand(cmd, cwd, timeoutMs = 30000) {
  if (!isSafeCommand(cmd)) {
    return { error: 'Command not allowed for safety', exitCode: 1 };
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill();
      resolve({ error: 'Command timeout', exitCode: 124, output: '' });
    }, timeoutMs);

    try {
      const output = execSync(cmd, {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf-8'
      });
      clearTimeout(timer);
      resolve({ output, exitCode: 0 });
    } catch (e) {
      clearTimeout(timer);
      resolve({
        output: e.stdout || '',
        error: e.stderr || e.message,
        exitCode: e.status || 1
      });
    }
  });
}

// ─────────────────────────────────────────────────────────────────
// Routes — Project & File Operations
// ─────────────────────────────────────────────────────────────────

app.post('/api/session/create', (req, res) => {
  const sessionId = uuidv4();
  res.json({ sessionId, message: 'Session created' });
});

app.get('/api/project/:sessionId/analyze', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const analysis = await analyzeProject(sessionId);
    res.json({ success: true, analysis });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/files/:sessionId/upload', upload.single('file'), async (req, res) => {
  try {
    const { sessionId } = req.params;
    if (!req.file) return res.status(400).json({ error: 'No file provided' });

    const sessionDir = await ensureSandbox(sessionId);
    const dest = path.join(sessionDir, req.file.originalname);
    await fs.rename(req.file.path, dest);

    res.json({
      success: true,
      file: {
        name: req.file.originalname,
        size: req.file.size,
        path: path.relative(sessionDir, dest)
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/files/:sessionId/list', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const sessionDir = await ensureSandbox(sessionId);
    const files = [];

    async function listDir(dir, prefix = '') {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (['.git', 'node_modules', 'uploads'].includes(entry.name)) continue;
          const fullPath = path.join(dir, entry.name);
          const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

          if (entry.isDirectory()) {
            await listDir(fullPath, relPath);
          } else {
            const stat = await fs.stat(fullPath);
            files.push({
              name: entry.name,
              path: relPath,
              size: stat.size,
              ext: path.extname(entry.name)
            });
          }
        }
      } catch (e) {}
    }

    await listDir(sessionDir);
    res.json({ success: true, files: files.slice(0, 1000) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/files/:sessionId/read', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { path: filePath } = req.query;
    if (!filePath) return res.status(400).json({ error: 'Path required' });

    const sessionDir = await ensureSandbox(sessionId);
    const fullPath = path.resolve(path.join(sessionDir, filePath));

    // Security: prevent path traversal
    if (!fullPath.startsWith(sessionDir)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const stat = await fs.stat(fullPath);
    if (stat.size > MAX_FILE_SIZE) {
      // Return head + tail for large files
      const buffer = Buffer.alloc(Math.min(stat.size, 300 * 1024));
      const fd = await fs.open(fullPath, 'r');
      await fd.read(buffer, 0, buffer.length, 0);
      await fd.close();

      return res.json({
        success: true,
        content: buffer.toString('utf-8'),
        size: stat.size,
        truncated: true,
        message: `File truncated. Showing first ${buffer.length} bytes of ${stat.size} total.`
      });
    }

    const content = await fs.readFile(fullPath, 'utf-8');
    res.json({ success: true, content, size: stat.size });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/files/:sessionId/write', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { path: filePath, content, createDirs } = req.body;
    if (!filePath || content === undefined) {
      return res.status(400).json({ error: 'Path and content required' });
    }

    const sessionDir = await ensureSandbox(sessionId);
    const fullPath = path.resolve(path.join(sessionDir, filePath));

    // Security: prevent path traversal
    if (!fullPath.startsWith(sessionDir)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (createDirs) {
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
    }

    await fs.writeFile(fullPath, content, 'utf-8');
    res.json({ success: true, message: 'File written', path: filePath });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/files/:sessionId/delete', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { path: filePath } = req.body;
    if (!filePath) return res.status(400).json({ error: 'Path required' });

    const sessionDir = await ensureSandbox(sessionId);
    const fullPath = path.resolve(path.join(sessionDir, filePath));

    if (!fullPath.startsWith(sessionDir)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await fs.rm(fullPath, { recursive: true, force: true });
    res.json({ success: true, message: 'Deleted' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Command Execution
// ─────────────────────────────────────────────────────────────────

app.post('/api/exec/:sessionId/run', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { cmd, timeout } = req.body;
    if (!cmd) return res.status(400).json({ error: 'Command required' });

    const sessionDir = await ensureSandbox(sessionId);
    const result = await execCommand(cmd, sessionDir, timeout || 30000);

    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Dependencies & Package Management
// ─────────────────────────────────────────────────────────────────

app.post('/api/deps/:sessionId/install', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { manager } = req.body; // npm, pip, etc.

    const sessionDir = await ensureSandbox(sessionId);
    let cmd = 'npm install';

    if (manager === 'pip') cmd = 'pip install -r requirements.txt';
    else if (manager === 'cargo') cmd = 'cargo build';
    else if (manager === 'go') cmd = 'go mod download';

    const result = await execCommand(cmd, sessionDir, 120000); // 2 min timeout
    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Testing & Linting
// ─────────────────────────────────────────────────────────────────

app.post('/api/test/:sessionId/run', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { testCmd, framework } = req.body;

    const sessionDir = await ensureSandbox(sessionId);
    let cmd = testCmd || 'npm test';

    if (framework === 'jest') cmd = 'npm test -- --passWithNoTests';
    else if (framework === 'pytest') cmd = 'pytest -v';
    else if (framework === 'go') cmd = 'go test ./...';

    const result = await execCommand(cmd, sessionDir, 60000);
    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/lint/:sessionId/run', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { linter } = req.body; // eslint, pylint, etc.

    const sessionDir = await ensureSandbox(sessionId);
    let cmd = 'npx eslint .';

    if (linter === 'prettier') cmd = 'npx prettier --check .';
    else if (linter === 'pylint') cmd = 'pylint **/*.py';
    else if (linter === 'golint') cmd = 'golint ./...';

    const result = await execCommand(cmd, sessionDir, 30000);
    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Git Operations (if repo is present)
// ─────────────────────────────────────────────────────────────────

app.post('/api/git/:sessionId/status', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const sessionDir = await ensureSandbox(sessionId);
    const result = await execCommand('git status --porcelain', sessionDir);

    if (result.error && result.error.includes('fatal')) {
      return res.json({ success: true, status: 'not-a-repo', message: 'Not a git repository' });
    }

    res.json({ success: true, status: 'ok', output: result.output });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/git/:sessionId/commit', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { files, message } = req.body;
    if (!message) return res.status(400).json({ error: 'Commit message required' });

    const sessionDir = await ensureSandbox(sessionId);

    // Stage files
    if (files && files.length) {
      for (const file of files) {
        await execCommand(`git add "${file}"`, sessionDir);
      }
    } else {
      await execCommand('git add .', sessionDir);
    }

    // Commit
    const result = await execCommand(`git commit -m "${message}"`, sessionDir);
    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Verify & Report
// ─────────────────────────────────────────────────────────────────

app.post('/api/verify/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const { checks } = req.body;

    const sessionDir = await ensureSandbox(sessionId);
    const results = {};

    // Run requested verification checks
    if (checks.includes('syntax')) {
      const jsFiles = (await execCommand('find . -name "*.js" -type f', sessionDir)).output;
      if (jsFiles) {
        const result = await execCommand('npx eslint . --format=json', sessionDir);
        results.syntax = result.output;
      }
    }

    if (checks.includes('tests')) {
      const result = await execCommand('npm test -- --passWithNoTests 2>&1', sessionDir);
      results.tests = result;
    }

    if (checks.includes('lint')) {
      const result = await execCommand('npx eslint . --fix-dry-run 2>&1', sessionDir);
      results.lint = result;
    }

    if (checks.includes('project-analysis')) {
      results.analysis = await analyzeProject(sessionId);
    }

    res.json({ success: true, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Routes — Health & Info
// ─────────────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/info', (req, res) => {
  res.json({
    name: 'Lewa Coder Backend',
    version: '1.0.0',
    capabilities: [
      'file-operations',
      'project-analysis',
      'command-execution',
      'testing',
      'linting',
      'git-integration',
      'dependency-management'
    ],
    limits: {
      maxFileSize: `${MAX_FILE_SIZE / 1024 / 1024}MB`,
      maxProjectSize: `${MAX_PROJECT_SIZE / 1024 / 1024}MB`,
      commandTimeout: '30s'
    }
  });
});

// ─────────────────────────────────────────────────────────────────
// Error Handling & Startup
// ─────────────────────────────────────────────────────────────────

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error'
  });
});

app.listen(PORT, async () => {
  await fs.mkdir(SANDBOX_DIR, { recursive: true });
  console.log(`✓ Lewa Coder Backend running on port ${PORT}`);
  console.log(`✓ Sandbox: ${SANDBOX_DIR}`);
  console.log(`✓ Max file size: ${MAX_FILE_SIZE / 1024 / 1024}MB`);
  console.log(`✓ CORS origins: ${process.env.ALLOWED_ORIGINS || 'localhost:3000, localhost:5173'}`);
});
