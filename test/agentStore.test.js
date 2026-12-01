const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AgentStore } = require('../src/agentStore');
const { AgentGateway } = require('../src/agentGateway');

test('store creates project, session, task, approval, and audit records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyra-store-'));
  const store = new AgentStore(path.join(dir, 'test.sqlite'));
  const workspace = fs.mkdtempSync(path.join(dir, 'workspace-'));

  const project = store.addProject('Test', workspace);
  const session = store.createSession(project.id);
  const task = store.createTask(session.id, 'Inspect project');
  const approval = store.createApproval(task.id, session.id, 'Bash', { command: 'npm test' });
  store.audit(task.id, 'agent:started', { dataFields: ['status'] });

  assert.equal(store.listProjects().length, 1);
  assert.equal(store.listSessions(project.id).length, 1);
  assert.equal(store.listTasks(session.id).length, 1);
  assert.equal(store.getApproval(approval.id).status, 'PENDING');

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gateway canonicalizes workspace and rejects non-directory paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyra-gateway-'));
  const store = new AgentStore(path.join(dir, 'test.sqlite'));
  const gateway = new AgentGateway(store, () => {});
  const workspace = fs.mkdtempSync(path.join(dir, 'workspace-'));

  assert.equal(gateway.canonicalWorkspace(workspace), fs.realpathSync.native(workspace));
  assert.throws(() => gateway.canonicalWorkspace(path.join(dir, 'missing')), /workspace_not_found/);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('gateway switches between manual and automatic approval modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyra-mode-'));
  const store = new AgentStore(path.join(dir, 'test.sqlite'));
  const gateway = new AgentGateway(store, () => {});

  assert.equal(gateway.getApprovalMode(), 'MANUAL');
  assert.equal(gateway.setApprovalMode('AUTO').mode, 'AUTO');
  assert.equal(gateway.setApprovalMode('manual').mode, 'MANUAL');
  assert.throws(() => gateway.setApprovalMode('OTHER'), /invalid_approval_mode/);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('permission resolution is fail-safe and approval becomes declined', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyra-permission-'));
  const store = new AgentStore(path.join(dir, 'test.sqlite'));
  const gateway = new AgentGateway(store, () => {});
  const workspace = fs.mkdtempSync(path.join(dir, 'workspace-'));
  const project = gateway.registerProject('Test', workspace);
  const session = gateway.createSession(project.id);
  const task = store.createTask(session.id, 'Test task');
  const approval = store.createApproval(task.id, session.id, 'Write', { file_path: 'a.txt' });

  let resolved;
  gateway.pendingPermissions.set(approval.id, {
    taskId: task.id,
    sessionId: session.id,
    resolve(value) { resolved = value; },
    timer: setTimeout(() => {}, 10000),
  });

  const result = gateway.resolvePermission(approval.id, 'DECLINE', 'Review denied');
  assert.equal(result.ok, true);
  assert.equal(result.status, 'DECLINED');
  assert.equal(resolved.approved, false);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
