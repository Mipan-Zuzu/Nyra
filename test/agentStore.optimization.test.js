const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentStore } = require('../src/agentStore');

function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyra-store-opt-'));
  const store = new AgentStore(path.join(dir, 'test.sqlite'));
  try {
    fn(store, dir);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('updateTask handles status-only, started, and completed transitions', () => {
  withStore((store) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    const project = store.addProject('Test', workspace);
    const session = store.createSession(project.id);
    const task = store.createTask(session.id, 'prompt');

    assert.equal(store.getTask(task.id).status, 'QUEUED');

    store.updateTask(task.id, { status: 'RUNNING', startedAt: '2024-01-01T00:00:00.000Z' });
    let row = store.getTask(task.id);
    assert.equal(row.status, 'RUNNING');
    assert.equal(row.startedAt, '2024-01-01T00:00:00.000Z');

    store.updateTask(task.id, {
      status: 'COMPLETED',
      completedAt: '2024-01-02T00:00:00.000Z',
      error: null,
    });
    row = store.getTask(task.id);
    assert.equal(row.status, 'COMPLETED');
    assert.equal(row.completedAt, '2024-01-02T00:00:00.000Z');
    assert.equal(row.error, null);

    store.updateTask(task.id, { status: 'FAILED', completedAt: '2024-01-03T00:00:00.000Z', error: 'boom' });
    row = store.getTask(task.id);
    assert.equal(row.status, 'FAILED');
    assert.equal(row.error, 'boom');
  });
});

test('updateSession handles single and combined field updates', () => {
  withStore((store) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    const project = store.addProject('Test', workspace);
    const session = store.createSession(project.id);

    store.updateSession(session.id, { claudeSessionId: 'abc' });
    assert.equal(store.getSession(session.id).claudeSessionId, 'abc');

    store.updateSession(session.id, { status: 'RUNNING' });
    assert.equal(store.getSession(session.id).status, 'RUNNING');

    store.updateSession(session.id, { claudeSessionId: 'xyz', status: 'IDLE' });
    const row = store.getSession(session.id);
    assert.equal(row.claudeSessionId, 'xyz');
    assert.equal(row.status, 'IDLE');
  });
});

test('audit log pruning keeps the newest bounded set', () => {
  withStore((store) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    const project = store.addProject('Test', workspace);
    const session = store.createSession(project.id);
    const task = store.createTask(session.id, 'prompt');

    for (let i = 0; i < 50; i++) store.audit(task.id, 'evt', { i });
    const before = store.db.prepare('SELECT COUNT(*) AS c FROM AuditLogs').get().c;
    assert.equal(before, 50);

    store.pruneAuditLogs(20);
    const after = store.db.prepare('SELECT COUNT(*) AS c FROM AuditLogs').get().c;
    assert.equal(after, 20);
  });
});
