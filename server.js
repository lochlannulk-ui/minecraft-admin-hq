const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const MASTER_SECRET = process.env.MASTER_SECRET || 'CHANGE-THIS-TO-A-LONG-RANDOM-SECRET-KEY-NOW';

// Ensure directories
['data', 'uploads'].forEach(dir => {
  const p = path.join(__dirname, dir);
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
});

// SQLite setup
const db = new Database(path.join(__dirname, 'data', 'hq.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS staff (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT DEFAULT 'mod',
    created_at INTEGER DEFAULT (strftime('%s','now')),
    active INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    staff_id TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS punishments (
    id TEXT PRIMARY KEY,
    player TEXT NOT NULL,
    type TEXT NOT NULL,
    reason TEXT,
    duration TEXT,
    staff_id TEXT,
    staff_name TEXT,
    evidence_id TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS command_logs (
    id TEXT PRIMARY KEY,
    player TEXT,
    command TEXT NOT NULL,
    staff_id TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY,
    player TEXT NOT NULL,
    filename TEXT NOT NULL,
    original_name TEXT,
    uploader_id TEXT,
    uploader_name TEXT,
    note TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    staff_id TEXT,
    staff_name TEXT,
    message TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );
`);

// Seed a default owner if none exist
const staffCount = db.prepare('SELECT COUNT(*) as c FROM staff').get().c;
if (staffCount === 0) {
  const ownerId = 'OWNER-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  db.prepare('INSERT INTO staff (id, name, role) VALUES (?, ?, ?)').run(ownerId, 'Server Owner', 'owner');
  console.log('\n========================================');
  console.log('  DEFAULT OWNER STAFF ID CREATED:');
  console.log('  ' + ownerId);
  console.log('  Save this ID! Use it to log in.');
  console.log('========================================\n');
}

// ========== ROTATING CODE GENERATOR ==========
// Generates a 10-character alphanumeric code that changes every 30 seconds
// Unique per staff ID
function generateRotatingCode(staffId, timeStep = 30) {
  const counter = Math.floor(Date.now() / 1000 / timeStep);
  const data = `${staffId}:${counter}`;
  const hmac = crypto.createHmac('sha256', MASTER_SECRET);
  hmac.update(data);
  const hash = hmac.digest('hex');

  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 10; i++) {
    const idx = parseInt(hash.substr(i * 2, 2), 16) % alphabet.length;
    code += alphabet[idx];
  }
  return code;
}

function getTimeRemaining(timeStep = 30) {
  return timeStep - (Math.floor(Date.now() / 1000) % timeStep);
}

// ========== MIDDLEWARE ==========
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Auth middleware
function requireAuth(req, res, next) {
  const token = req.headers['authorization']?.replace('Bearer ', '') || req.query.token;
  if (!token) return res.status(401).json({ error: 'No token' });

  const session = db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
    .get(token, Math.floor(Date.now() / 1000));
  if (!session) return res.status(401).json({ error: 'Invalid or expired session' });

  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(session.staff_id);
  if (!staff) return res.status(401).json({ error: 'Staff not found or inactive' });

  req.staff = staff;
  req.token = token;
  next();
}

// ========== MULTER (video uploads) ==========
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'uploads')),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, `${Date.now()}-${uuidv4()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['.mp4', '.webm', '.mov', '.mkv', '.avi'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Only video files allowed'));
  }
});

// ========== ROUTES ==========

// Get current rotating code for a staff ID
app.post('/api/code', (req, res) => {
  const { staffId } = req.body;
  if (!staffId) return res.status(400).json({ error: 'Staff ID required' });

  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(staffId.trim().toUpperCase());
  if (!staff) return res.status(404).json({ error: 'Invalid Staff ID' });

  const code = generateRotatingCode(staff.id);
  const remaining = getTimeRemaining();

  res.json({
    staffId: staff.id,
    name: staff.name,
    code,
    remaining,
    nextChangeIn: remaining
  });
});

// Login
app.post('/api/login', (req, res) => {
  const { staffId, code } = req.body;
  if (!staffId || !code) return res.status(400).json({ error: 'Staff ID and code required' });

  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1')
    .get(staffId.trim().toUpperCase());
  if (!staff) return res.status(401).json({ error: 'Invalid Staff ID' });

  const expected = generateRotatingCode(staff.id);
  if (code.trim().toUpperCase() !== expected) {
    return res.status(401).json({ error: 'Invalid or expired code' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expires = Math.floor(Date.now() / 1000) + (12 * 60 * 60);
  db.prepare('INSERT INTO sessions (token, staff_id, expires_at) VALUES (?, ?, ?)')
    .run(token, staff.id, expires);

  res.json({
    token,
    staff: { id: staff.id, name: staff.name, role: staff.role },
    expiresAt: expires
  });
});

// Get current user
app.get('/api/me', requireAuth, (req, res) => {
  res.json({ staff: { id: req.staff.id, name: req.staff.name, role: req.staff.role } });
});

// ========== STAFF MANAGEMENT ==========
app.get('/api/staff', requireAuth, (req, res) => {
  if (req.staff.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
  const list = db.prepare('SELECT id, name, role, created_at, active FROM staff ORDER BY created_at').all();
  res.json(list);
});

app.post('/api/staff', requireAuth, (req, res) => {
  if (req.staff.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
  const { name, role = 'mod' } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });

  const id = 'STF-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  db.prepare('INSERT INTO staff (id, name, role) VALUES (?, ?, ?)').run(id, name.trim(), role);
  res.json({ id, name: name.trim(), role });
});

app.patch('/api/staff/:id', requireAuth, (req, res) => {
  if (req.staff.role !== 'owner') return res.status(403).json({ error: 'Owner only' });
  const { active, role } = req.body;
  if (typeof active === 'number') {
    db.prepare('UPDATE staff SET active = ? WHERE id = ?').run(active, req.params.id);
  }
  if (role) {
    db.prepare('UPDATE staff SET role = ? WHERE id = ?').run(role, req.params.id);
  }
  res.json({ ok: true });
});

// ========== PUNISHMENTS ==========
app.get('/api/punishments', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT * FROM punishments ORDER BY created_at DESC LIMIT 200`).all();
  res.json(rows);
});

app.post('/api/punishments', requireAuth, (req, res) => {
  const { player, type, reason, duration, evidenceId } = req.body;
  if (!player || !type) return res.status(400).json({ error: 'Player and type required' });

  const id = uuidv4();
  db.prepare(`
    INSERT INTO punishments (id, player, type, reason, duration, staff_id, staff_name, evidence_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, player, type, reason || null, duration || null, req.staff.id, req.staff.name, evidenceId || null);

  const punishment = db.prepare('SELECT * FROM punishments WHERE id = ?').get(id);
  io.emit('punishment', punishment);
  res.json(punishment);
});

// ========== COMMAND LOGS ==========
app.get('/api/commands', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT * FROM command_logs ORDER BY created_at DESC LIMIT 300`).all();
  res.json(rows);
});

app.post('/api/commands', requireAuth, (req, res) => {
  const { player, command } = req.body;
  if (!command) return res.status(400).json({ error: 'Command required' });

  const id = uuidv4();
  db.prepare(`INSERT INTO command_logs (id, player, command, staff_id) VALUES (?, ?, ?, ?)`)
    .run(id, player || null, command, req.staff.id);

  const log = db.prepare('SELECT * FROM command_logs WHERE id = ?').get(id);
  io.emit('command', log);
  res.json(log);
});

// ========== EVIDENCE ==========
app.get('/api/evidence', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT * FROM evidence ORDER BY created_at DESC LIMIT 100`).all();
  res.json(rows);
});

app.post('/api/evidence', requireAuth, upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video uploaded' });
  const { player, note } = req.body;
  if (!player) return res.status(400).json({ error: 'Player name required' });

  const id = uuidv4();
  db.prepare(`
    INSERT INTO evidence (id, player, filename, original_name, uploader_id, uploader_name, note)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, player, req.file.filename, req.file.originalname, req.staff.id, req.staff.name, note || null);

  const evidence = db.prepare('SELECT * FROM evidence WHERE id = ?').get(id);
  io.emit('evidence', evidence);
  res.json(evidence);
});

// ========== CHAT ==========
app.get('/api/chat', requireAuth, (req, res) => {
  const rows = db.prepare(`SELECT * FROM chat_messages ORDER BY created_at DESC LIMIT 100`).all().reverse();
  res.json(rows);
});

app.post('/api/chat', requireAuth, (req, res) => {
  const { message } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: 'Empty message' });

  const id = uuidv4();
  db.prepare(`INSERT INTO chat_messages (id, staff_id, staff_name, message) VALUES (?, ?, ?, ?)`)
    .run(id, req.staff.id, req.staff.name, message.trim());

  const msg = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
  io.emit('chat', msg);
  res.json(msg);
});

// ========== REAL-TIME MOCK DATA ==========
let mockRealtime = {
  players: [
    { name: 'ExamplePlayer1', uuid: '0000', ping: 42, gamemode: 'SURVIVAL' },
    { name: 'ExamplePlayer2', uuid: '0001', ping: 67, gamemode: 'CREATIVE' }
  ],
  tps: 19.87,
  mspt: 48.2,
  uptime: 3600,
  online: 2,
  max: 50
};

app.get('/api/realtime', requireAuth, (req, res) => {
  res.json(mockRealtime);
});

app.post('/api/realtime', requireAuth, (req, res) => {
  mockRealtime = { ...mockRealtime, ...req.body, updatedAt: Date.now() };
  io.emit('realtime', mockRealtime);
  res.json({ ok: true });
});

// ========== SOCKET.IO ==========
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('Auth required'));

  const session = db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
    .get(token, Math.floor(Date.now() / 1000));
  if (!session) return next(new Error('Invalid session'));

  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(session.staff_id);
  if (!staff) return next(new Error('Staff inactive'));

  socket.staff = staff;
  next();
});

io.on('connection', (socket) => {
  console.log(`Staff connected: ${socket.staff.name} (${socket.staff.id})`);
  socket.join('staff');

  socket.on('disconnect', () => {
    console.log(`Staff disconnected: ${socket.staff.name}`);
  });
});

// Push mock realtime every 5s
setInterval(() => {
  mockRealtime.tps = +(19.5 + Math.random() * 0.5).toFixed(2);
  mockRealtime.mspt = +(45 + Math.random() * 15).toFixed(1);
  io.emit('realtime', mockRealtime);
}, 5000);

// ========== START ==========
server.listen(PORT, () => {
  console.log(`\nMinecraft Admin HQ running at http://localhost:${PORT}`);
  console.log(`Master secret is set. Change MASTER_SECRET env var in production!\n`);
});
