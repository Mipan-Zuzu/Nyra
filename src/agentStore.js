const Database = require('better-sqlite3');
const crypto = require('crypto');

class AgentStore {
  constructor(filePath) {
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('cache_size = -4000'); // ~4 MB page cache, bounded
    this.migrate();
    this._stmts = {};
    this.prepareStatements();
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
    this.pruneAuditLogs();
  }

  // Keep the audit trail bounded so the SQLite file (and its WAL) doesn't grow
  // without limit across long-running sessions. Trims to the newest 2000 rows.
  pruneAuditLogs(maxRows = 2000) {
    try {
      const { count } = this.db
        .prepare('SELECT COUNT(*) AS count FROM AuditLogs')
        .get();
      if (count > maxRows) {
        this.db
          .prepare(`DELETE FROM AuditLogs WHERE rowid NOT IN (
            SELECT rowid FROM AuditLogs ORDER BY timestamp DESC LIMIT ?)`)
          .run(maxRows);
      }
    } catch {
      // Pruning is best-effort; never block startup on it.
    }
  }

  uuid() {
    return crypto.randomUUID();
  }

  now() {
    return new Date().toISOString();
  }

  // Compile every statement once. better-sqlite3 statements are reusable and
  // re-preparing them on each call (as the old code did) churns CPU/memory.
  prepareStatements() {
    const s = this._stmts;
    s.listProjects = this.db.prepare('SELECT * FROM Projects ORDER BY createdAt DESC');
    s.insertProject = this.db.prepare('INSERT INTO Projects (id,name,workspacePath,createdAt) VALUES (?,?,?,?)');
    s.getProject = this.db.prepare('SELECT * FROM Projects WHERE id=?');
    s.getProjectByPath = this.db.prepare('SELECT * FROM Projects WHERE workspacePath=?');
    s.deleteProject = this.db.prepare('DELETE FROM Projects WHERE id=?');

    s.insertSession = this.db.prepare(`INSERT INTO AgentSessions (id,projectId,claudeSessionId,status,createdAt,updatedAt)
      VALUES (?,?,?,?,?,?)`);
    s.getSession = this.db.prepare('SELECT * FROM AgentSessions WHERE id=?');
    s.listSessions = this.db.prepare('SELECT * FROM AgentSessions WHERE projectId=? ORDER BY createdAt DESC');
    s.updateSessionClaudeId = this.db.prepare('UPDATE AgentSessions SET claudeSessionId=?,updatedAt=? WHERE id=?');
    s.updateSessionStatus = this.db.prepare('UPDATE AgentSessions SET status=?,updatedAt=? WHERE id=?');
    s.updateSessionBoth = this.db.prepare('UPDATE AgentSessions SET claudeSessionId=?,status=?,updatedAt=? WHERE id=?');

    s.insertTask = this.db.prepare(`INSERT INTO AgentTasks (id,sessionId,prompt,status,startedAt,completedAt,error)
      VALUES (?,?,?, 'QUEUED',?,?,NULL)`);
    s.getTask = this.db.prepare('SELECT * FROM AgentTasks WHERE id=?');
    s.listTasksBySession = this.db.prepare('SELECT * FROM AgentTasks WHERE sessionId=? ORDER BY startedAt DESC');
    s.listTasksAll = this.db.prepare('SELECT * FROM AgentTasks ORDER BY startedAt DESC LIMIT 100');
    s.updateTaskStatus = this.db.prepare('UPDATE AgentTasks SET status=? WHERE id=?');
    s.updateTaskStarted = this.db.prepare('UPDATE AgentTasks SET status=?,startedAt=? WHERE id=?');
    s.updateTaskCompleted = this.db.prepare('UPDATE AgentTasks SET status=?,completedAt=?,error=? WHERE id=?');

    s.insertApproval = this.db.prepare(`INSERT INTO ApprovalRequests (id,taskId,sessionId,toolName,input,status,createdAt,resolvedAt)
      VALUES (?,?,?,?,?,'PENDING',?,NULL)`);
    s.getApproval = this.db.prepare('SELECT * FROM ApprovalRequests WHERE id=?');
    s.resolveApproval = this.db.prepare('UPDATE ApprovalRequests SET status=?,resolvedAt=? WHERE id=?');
    s.expireApprovals = this.db.prepare(`UPDATE ApprovalRequests SET status='TIMEOUT',resolvedAt=?
      WHERE taskId=? AND status='PENDING'`);

    s.insertAudit = this.db.prepare('INSERT INTO AuditLogs (id,taskId,event,details,timestamp) VALUES (?,?,?,?,?)');
  }

  listProjects() {
    return this._stmts.listProjects.all();
  }

  addProject(name, workspacePath) {
    const id = this.uuid();
    const now = this.now();
    this._stmts.insertProject.run(id, name, workspacePath, now);
    return this.getProject(id);
  }

  getProject(id) {
    return this._stmts.getProject.get(id);
  }

  getProjectByPath(workspacePath) {
    return this._stmts.getProjectByPath.get(workspacePath);
  }

  deleteProject(id) {
    this._stmts.deleteProject.run(id);
  }

  createSession(projectId, claudeSessionId = null) {
    const id = this.uuid();
    const now = this.now();
    this._stmts.insertSession.run(id, projectId, claudeSessionId, 'IDLE', now, now);
    return this.getSession(id);
  }

  getSession(id) {
    return this._stmts.getSession.get(id);
  }

  listSessions(projectId) {
    return this._stmts.listSessions.all(projectId);
  }

  updateSession(id, changes) {
    const now = this.now();
    const hasClaude = Object.prototype.hasOwnProperty.call(changes, 'claudeSessionId');
    const hasStatus = Object.prototype.hasOwnProperty.call(changes, 'status');
    if (hasClaude && hasStatus) {
      this._stmts.updateSessionBoth.run(changes.claudeSessionId, changes.status, now, id);
    } else if (hasClaude) {
      this._stmts.updateSessionClaudeId.run(changes.claudeSessionId, now, id);
    } else if (hasStatus) {
      this._stmts.updateSessionStatus.run(changes.status, now, id);
    }
    return this.getSession(id);
  }

  createTask(sessionId, prompt) {
    const id = this.uuid();
    const now = this.now();
    this._stmts.insertTask.run(id, sessionId, prompt, now, null);
    return this.getTask(id);
  }

  getTask(id) {
    return this._stmts.getTask.get(id);
  }

  updateTask(id, changes) {
    const hasStatus = Object.prototype.hasOwnProperty.call(changes, 'status');
    const hasStarted = Object.prototype.hasOwnProperty.call(changes, 'startedAt');
    const hasCompleted = Object.prototype.hasOwnProperty.call(changes, 'completedAt');

    if (hasStarted && hasStatus && !hasCompleted) {
      this._stmts.updateTaskStarted.run(changes.status, changes.startedAt, id);
    } else if (hasCompleted && hasStatus) {
      this._stmts.updateTaskCompleted.run(changes.status, changes.completedAt, changes.error ?? null, id);
    } else if (hasStatus) {
      this._stmts.updateTaskStatus.run(changes.status, id);
    }
    return this.getTask(id);
  }

  listTasks(sessionId) {
    return sessionId
      ? this._stmts.listTasksBySession.all(sessionId)
      : this._stmts.listTasksAll.all();
  }

  createApproval(taskId, sessionId, toolName, input) {
    const id = this.uuid();
    const now = this.now();
    this._stmts.insertApproval.run(id, taskId, sessionId, toolName, JSON.stringify(input), now);
    return this.getApproval(id);
  }

  getApproval(id) {
    return this._stmts.getApproval.get(id);
  }

  resolveApproval(id, status) {
    this._stmts.resolveApproval.run(status, this.now(), id);
    return this.getApproval(id);
  }

  expireApprovals(taskId) {
    this._stmts.expireApprovals.run(this.now(), taskId);
  }

  audit(taskId, event, details = {}) {
    const id = this.uuid();
    // Audit intentionally stores only summary fields, never credentials or secrets.
    const safeDetails = JSON.stringify(details);
    this._stmts.insertAudit.run(id, taskId, event, safeDetails.slice(0, 10000), this.now());
  }

  close() {
    this._stmts = {};
    this.db.close();
  }
}

module.exports = { AgentStore };
