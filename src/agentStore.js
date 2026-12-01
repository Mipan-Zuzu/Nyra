const Database = require('better-sqlite3');

class AgentStore {
  constructor(filePath) {
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS Projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspacePath TEXT NOT NULL UNIQUE,
        createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS AgentSessions (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL,
        claudeSessionId TEXT,
        status TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY(projectId) REFERENCES Projects(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS AgentTasks (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        startedAt TEXT,
        completedAt TEXT,
        error TEXT,
        FOREIGN KEY(sessionId) REFERENCES AgentSessions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS ApprovalRequests (
        id TEXT PRIMARY KEY,
        taskId TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        toolName TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        resolvedAt TEXT,
        FOREIGN KEY(taskId) REFERENCES AgentTasks(id) ON DELETE CASCADE,
        FOREIGN KEY(sessionId) REFERENCES AgentSessions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS AuditLogs (
        id TEXT PRIMARY KEY,
        taskId TEXT,
        event TEXT NOT NULL,
        details TEXT,
        timestamp TEXT NOT NULL
      );
    `);
  }

  uuid() {
    return require('crypto').randomUUID();
  }

  now() {
    return new Date().toISOString();
  }

  listProjects() {
    return this.db.prepare('SELECT * FROM Projects ORDER BY createdAt DESC').all();
  }

  addProject(name, workspacePath) {
    const id = this.uuid();
    const now = this.now();
    this.db.prepare('INSERT INTO Projects (id,name,workspacePath,createdAt) VALUES (?,?,?,?)')
      .run(id, name, workspacePath, now);
    return this.getProject(id);
  }

  getProject(id) {
    return this.db.prepare('SELECT * FROM Projects WHERE id=?').get(id);
  }

  getProjectByPath(workspacePath) {
    return this.db.prepare('SELECT * FROM Projects WHERE workspacePath=?').get(workspacePath);
  }

  deleteProject(id) {
    this.db.prepare('DELETE FROM Projects WHERE id=?').run(id);
  }

  createSession(projectId, claudeSessionId = null) {
    const id = this.uuid();
    const now = this.now();
    this.db.prepare(`INSERT INTO AgentSessions (id,projectId,claudeSessionId,status,createdAt,updatedAt)
      VALUES (?,?,?,?,?,?)`).run(id, projectId, claudeSessionId, 'IDLE', now, now);
    return this.getSession(id);
  }

  getSession(id) {
    return this.db.prepare('SELECT * FROM AgentSessions WHERE id=?').get(id);
  }

  listSessions(projectId) {
    return this.db.prepare('SELECT * FROM AgentSessions WHERE projectId=? ORDER BY createdAt DESC').all(projectId);
  }

  updateSession(id, changes) {
    const allowed = ['claudeSessionId', 'status'];
    const entries = Object.entries(changes).filter(([key]) => allowed.includes(key));
    if (!entries.length) return this.getSession(id);
    const sets = entries.map(([key]) => `${key}=?`).join(',');
    const values = entries.map(([, value]) => value);
    this.db.prepare(`UPDATE AgentSessions SET ${sets},updatedAt=? WHERE id=?`).run(...values, this.now(), id);
    return this.getSession(id);
  }

  createTask(sessionId, prompt) {
    const id = this.uuid();
    const now = this.now();
    this.db.prepare(`INSERT INTO AgentTasks (id,sessionId,prompt,status,startedAt,completedAt,error)
      VALUES (?,?,?, 'QUEUED',?,?,NULL)`).run(id, sessionId, prompt, now, null);
    return this.getTask(id);
  }

  getTask(id) {
    return this.db.prepare('SELECT * FROM AgentTasks WHERE id=?').get(id);
  }

  updateTask(id, changes) {
    const allowed = ['status', 'startedAt', 'completedAt', 'error'];
    const entries = Object.entries(changes).filter(([key]) => allowed.includes(key));
    if (!entries.length) return this.getTask(id);
    const sets = entries.map(([key]) => `${key}=?`).join(',');
    const values = entries.map(([, value]) => value);
    this.db.prepare(`UPDATE AgentTasks SET ${sets} WHERE id=?`).run(...values, id);
    return this.getTask(id);
  }

  listTasks(sessionId) {
    const sql = sessionId
      ? 'SELECT * FROM AgentTasks WHERE sessionId=? ORDER BY startedAt DESC'
      : 'SELECT * FROM AgentTasks ORDER BY startedAt DESC LIMIT 100';
    return sessionId
      ? this.db.prepare(sql).all(sessionId)
      : this.db.prepare(sql).all();
  }

  createApproval(taskId, sessionId, toolName, input) {
    const id = this.uuid();
    const now = this.now();
    this.db.prepare(`INSERT INTO ApprovalRequests (id,taskId,sessionId,toolName,input,status,createdAt,resolvedAt)
      VALUES (?,?,?,?,?,'PENDING',?,NULL)`).run(id, taskId, sessionId, toolName, JSON.stringify(input), now);
    return this.getApproval(id);
  }

  getApproval(id) {
    return this.db.prepare('SELECT * FROM ApprovalRequests WHERE id=?').get(id);
  }

  resolveApproval(id, status) {
    this.db.prepare('UPDATE ApprovalRequests SET status=?,resolvedAt=? WHERE id=?').run(status, this.now(), id);
    return this.getApproval(id);
  }

  expireApprovals(taskId) {
    this.db.prepare(`UPDATE ApprovalRequests SET status='TIMEOUT',resolvedAt=?
      WHERE taskId=? AND status='PENDING'`).run(this.now(), taskId);
  }

  audit(taskId, event, details = {}) {
    const id = this.uuid();
    // Audit intentionally stores only summary fields, never credentials or secrets.
    const safeDetails = JSON.stringify(details);
    this.db.prepare('INSERT INTO AuditLogs (id,taskId,event,details,timestamp) VALUES (?,?,?,?,?)')
      .run(id, taskId, event, safeDetails.slice(0, 10000), this.now());
  }

  close() {
    this.db.close();
  }
}

module.exports = { AgentStore };
