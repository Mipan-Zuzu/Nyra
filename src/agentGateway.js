const fs = require('fs');
const path = require('path');

const TASK_STATUSES = new Set([
  'IDLE', 'QUEUED', 'RUNNING', 'WAITING_APPROVAL',
  'COMPLETED', 'FAILED', 'CANCELLED',
]);

// Cache the dynamically-imported SDK module so it is resolved/loaded once
// instead of on every task start (module cache lookup + promise alloc each time).
let sdkPromise = null;
function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import('@anthropic-ai/claude-agent-sdk').catch((err) => {
      sdkPromise = null; // allow a retry after a transient failure
      throw new Error(`claude_sdk_load_failed: ${err.message}`);
    });
  }
  return sdkPromise;
}

// The renderer displays a single short "operation" string per tool call. Keep
// only the fields it reads so large tool inputs aren't copied across IPC or
// held in memory longer than needed.
function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return input ?? null;
  const pick = ['command', 'file_path', 'path', 'query', 'pattern', 'target'];
  const summary = {};
  for (const key of pick) {
    if (input[key] != null) {
      const value = input[key];
      summary[key] = typeof value === 'string' ? value.slice(0, 500) : value;
    }
  }
  return summary;
}

function summarizeUsage(resultMessage) {
  if (!resultMessage || typeof resultMessage !== 'object') return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let thinkingTokens = 0;
  let hasModelUsage = false;

  const modelUsage = resultMessage.modelUsage;
  if (modelUsage && typeof modelUsage === 'object') {
    for (const entry of Object.values(modelUsage)) {
      if (!entry || typeof entry !== 'object') continue;
      hasModelUsage = true;
      inputTokens += Number(entry.inputTokens) || 0;
      outputTokens += Number(entry.outputTokens) || 0;
      cacheReadInputTokens += Number(entry.cacheReadInputTokens) || 0;
      cacheCreationInputTokens += Number(entry.cacheCreationInputTokens) || 0;
      thinkingTokens += Number(entry.thinkingTokens) || 0;
    }
  }

  if (!hasModelUsage && resultMessage.usage && typeof resultMessage.usage === 'object') {
    const u = resultMessage.usage;
    inputTokens = Number(u.input_tokens) || 0;
    outputTokens = Number(u.output_tokens) || 0;
    cacheReadInputTokens = Number(u.cache_read_input_tokens) || 0;
    cacheCreationInputTokens = Number(u.cache_creation_input_tokens) || 0;
  }

  const totalTokens =
    inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens;

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    thinkingTokens,
    totalTokens,
    costUSD: typeof resultMessage.total_cost_usd === 'number' ? resultMessage.total_cost_usd : null,
    numTurns: typeof resultMessage.num_turns === 'number' ? resultMessage.num_turns : null,
  };
}

class AgentGateway {
  constructor(store, emitEvent) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.activeTasks = new Map();
    this.taskStartTimes = new Map();
    this.pendingPermissions = new Map();
    this.approvalMode = 'MANUAL';
  }

  canonicalWorkspace(inputPath) {
    if (typeof inputPath !== 'string' || !inputPath.trim()) {
      throw new Error('workspace_path_required');
    }
    const absolute = path.resolve(inputPath);
    if (!fs.existsSync(absolute)) throw new Error('workspace_not_found');
    const real = fs.realpathSync.native(absolute);
    if (!fs.statSync(real).isDirectory()) throw new Error('workspace_not_directory');
    return real;
  }

  isInside(parent, child) {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }

  registerProject(name, workspacePath) {
    const workspace = this.canonicalWorkspace(workspacePath);
    const existing = this.store.getProjectByPath(workspace);
    if (existing) return existing;
    return this.store.addProject(name || path.basename(workspace), workspace);
  }

  deleteProject(projectId) {
    const project = this.store.getProject(projectId);
    if (!project) throw new Error('project_not_found');
    this.store.deleteProject(projectId);
  }

  listProjects() {
    return this.store.listProjects();
  }

  createSession(projectId, resumeClaudeSessionId = null) {
    const project = this.store.getProject(projectId);
    if (!project) throw new Error('project_not_found');
    return this.store.createSession(projectId, resumeClaudeSessionId);
  }

  listSessions(projectId) {
    if (!projectId) throw new Error('project_id_required');
    if (!this.store.getProject(projectId)) throw new Error('project_not_found');
    return this.store.listSessions(projectId);
  }

  async listClaudeSessions(projectId) {
    const project = this.store.getProject(projectId);
    if (!project) throw new Error('project_not_found');
    const workspace = this.canonicalWorkspace(project.workspacePath);

    const sdk = await loadSdk();
    if (typeof sdk.listSessions !== 'function') {
      throw new Error('claude_session_discovery_unavailable');
    }

    const sessions = await sdk.listSessions({
      dir: workspace,
      limit: 30,
      includeWorktrees: true,
      includeSidechainSessions: false,
    });

    return sessions.map((session) => ({
      sessionId: session.sessionId,
      summary: session.customTitle || session.summary || session.firstPrompt || 'Claude session',
      firstPrompt: session.firstPrompt || null,
      lastModified: session.lastModified,
      gitBranch: session.gitBranch || null,
      cwd: session.cwd || workspace,
      archived: Boolean(session.archived),
    }));
  }

  event(type, sessionId, taskId, data = {}) {
    const event = {
      type,
      timestamp: new Date().toISOString(),
      sessionId,
      taskId,
      data,
    };
    // Streaming deltas (agent:progress) can fire per token; auditing each one
    // would mean a SQLite INSERT per token and unbounded DB growth. Only audit
    // meaningful state transitions.
    if (type !== 'agent:progress') {
      this.store.audit(taskId, type, {
        dataFields: Object.keys(data),
      });
    }
    this.emitEvent(event);
  }

  async startTask({ projectId, sessionId, prompt }) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt_required');
    if (!projectId || !sessionId) throw new Error('project_or_session_required');

    const project = this.store.getProject(projectId);
    const session = this.store.getSession(sessionId);
    if (!project || !session || session.projectId !== projectId) {
      throw new Error('invalid_project_session');
    }

    const workspace = this.canonicalWorkspace(project.workspacePath);
    if (!this.store.getProjectByPath(workspace)) throw new Error('workspace_not_allowlisted');

    const task = this.store.createTask(sessionId, prompt);
    this.store.updateTask(task.id, { status: 'QUEUED' });
    this.store.updateSession(sessionId, { status: 'QUEUED' });
    this.event('agent:started', sessionId, task.id, { projectId, status: 'QUEUED' });

    this._runTask({ project, session, task, prompt, workspace }).catch((err) => {
      this._failTask(sessionId, task.id, err);
    });

    return this.store.getTask(task.id);
  }

  async _runTask({ project, session, task, prompt, workspace }) {
    const abortController = new AbortController();
    const taskStartMs = Date.now();
    this.activeTasks.set(task.id, abortController);
    this.taskStartTimes.set(task.id, taskStartMs);
    this.store.updateTask(task.id, { status: 'RUNNING', startedAt: new Date().toISOString() });
    this.store.updateSession(session.id, { status: 'RUNNING' });

    let sdk;
    try {
      sdk = await loadSdk();
    } catch (err) {
      throw err;
    }

    const permissionTimeoutMs = 60000;
    const canUseTool = async (toolName, input, options = {}) => {
      if (abortController.signal.aborted) {
        return { behavior: 'deny', message: 'Task cancelled' };
      }

      const approval = this.store.createApproval(task.id, session.id, toolName, input);

      if (this.approvalMode === 'AUTO') {
        this.store.resolveApproval(approval.id, 'APPROVED');
        this.store.updateTask(task.id, { status: 'RUNNING' });
        this.store.updateSession(session.id, { status: 'RUNNING' });
        this.event('agent:permission_resolved', session.id, task.id, {
          requestId: approval.id,
          status: 'APPROVED',
          reason: 'Auto approved',
        });
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: [],
        };
      }

      let resolveDecision;
      const decisionPromise = new Promise((resolve) => { resolveDecision = resolve; });
      const pending = {
        taskId: task.id,
        sessionId: session.id,
        resolve: resolveDecision,
        timer: null,
      };
      pending.timer = setTimeout(() => {
        this.resolvePermission(approval.id, 'DECLINE', 'Automatic timeout');
      }, permissionTimeoutMs);
      this.pendingPermissions.set(approval.id, pending);

      this.store.updateTask(task.id, { status: 'WAITING_APPROVAL' });
      this.store.updateSession(session.id, { status: 'WAITING_APPROVAL' });

      const operation = input.command || input.path || input.file_path || input.target || input.query || null;
      const targetPath = input.path || input.file_path || input.target || null;
      this.event('agent:permission_request', session.id, task.id, {
        requestId: approval.id,
        toolName,
        operation,
        targetPath,
        title: options.title,
        description: options.description,
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        risk: 'This operation may read, change, or execute outside the task scope. Review before approval.',
      });

      const decision = await decisionPromise;
      if (decision.approved) {
        return {
          behavior: 'allow',
          updatedInput: decision.updatedInput || input,
          updatedPermissions: [],
        };
      }
      return { behavior: 'deny', message: decision.reason || 'Declined by user' };
    };

    const options = {
      cwd: workspace,
      permissionMode: 'default',
      canUseTool,
      abortController,
      includePartialMessages: true,
    };

    if (session.claudeSessionId) {
      options.resume = session.claudeSessionId;
    }

    const stream = sdk.query({ prompt, options });
    let completionError = null;
    let successfulResult = false;
    let lastResultMessage = null;
    const liveUsage = {
      completedInput: 0,
      completedOutput: 0,
      completedCacheRead: 0,
      completedCacheCreate: 0,
      turnInput: 0,
      turnOutput: 0,
      turnCacheRead: 0,
      turnCacheCreate: 0,
      lastEmittedKey: '',
    };

    const emitLiveUsage = () => {
      const inputTokens = liveUsage.completedInput + liveUsage.turnInput;
      const outputTokens = liveUsage.completedOutput + liveUsage.turnOutput;
      const cacheReadInputTokens = liveUsage.completedCacheRead + liveUsage.turnCacheRead;
      const cacheCreationInputTokens = liveUsage.completedCacheCreate + liveUsage.turnCacheCreate;
      const totalTokens =
        inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens;
      const key = `${inputTokens}:${outputTokens}:${cacheReadInputTokens}:${cacheCreationInputTokens}`;
      if (totalTokens > 0 && key !== liveUsage.lastEmittedKey) {
        liveUsage.lastEmittedKey = key;
        this.event('agent:progress', session.id, task.id, {
          usage: {
            inputTokens,
            outputTokens,
            cacheReadInputTokens,
            cacheCreationInputTokens,
            thinkingTokens: 0,
            totalTokens,
            costUSD: null,
            numTurns: null,
          },
        });
      }
    };

    for await (const message of stream) {
      if (abortController.signal.aborted) break;

      if (message.type === 'system') {
        if (message.subtype === 'init' && message.session_id) {
          this.store.updateSession(session.id, { claudeSessionId: message.session_id });
        }
      }

      if (message.type === 'assistant') {
        const msgUsage = message.message?.usage || message.usage;
        if (msgUsage && typeof msgUsage === 'object') {
          liveUsage.completedInput += Number(msgUsage.input_tokens) || 0;
          liveUsage.completedOutput += Number(msgUsage.output_tokens) || 0;
          liveUsage.completedCacheRead += Number(msgUsage.cache_read_input_tokens) || 0;
          liveUsage.completedCacheCreate += Number(msgUsage.cache_creation_input_tokens) || 0;
        } else {
          liveUsage.completedInput += liveUsage.turnInput;
          liveUsage.completedOutput += liveUsage.turnOutput;
          liveUsage.completedCacheRead += liveUsage.turnCacheRead;
          liveUsage.completedCacheCreate += liveUsage.turnCacheCreate;
        }
        liveUsage.turnInput = 0;
        liveUsage.turnOutput = 0;
        liveUsage.turnCacheRead = 0;
        liveUsage.turnCacheCreate = 0;
        emitLiveUsage();

        const content = message.message?.content || message.content || [];
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type === 'text' && block.text) {
            this.event('agent:message', session.id, task.id, { role: 'assistant', text: block.text });
          }
          if (block.type === 'tool_use') {
            this.event('agent:tool_start', session.id, task.id, {
              toolName: block.name,
              toolUseId: block.id,
              // The renderer only shows a short operation string; don't ship
              // (and retain) the full tool input payload across IPC.
              input: summarizeToolInput(block.input),
            });
          }
          if (block.type === 'tool_result') {
            this.event('agent:tool_result', session.id, task.id, {
              toolUseId: block.tool_use_id,
              isError: Boolean(block.is_error),
              output: typeof block.content === 'string' ? block.content.slice(0, 10000) : undefined,
            });
          }
        }
      }

      if (message.type === 'stream_event') {
        const ev = message.event;
        if (ev?.type === 'message_start' && ev.message?.usage) {
          const u = ev.message.usage;
          liveUsage.turnInput = Number(u.input_tokens) || 0;
          liveUsage.turnOutput = Number(u.output_tokens) || 0;
          liveUsage.turnCacheRead = Number(u.cache_read_input_tokens) || 0;
          liveUsage.turnCacheCreate = Number(u.cache_creation_input_tokens) || 0;
          emitLiveUsage();
        } else if (ev?.type === 'message_delta' && ev.usage) {
          const u = ev.usage;
          if (typeof u.output_tokens === 'number') liveUsage.turnOutput = u.output_tokens;
          if (typeof u.input_tokens === 'number') liveUsage.turnInput = u.input_tokens;
          if (typeof u.cache_read_input_tokens === 'number') liveUsage.turnCacheRead = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === 'number') liveUsage.turnCacheCreate = u.cache_creation_input_tokens;
          emitLiveUsage();
        }
        const delta = ev?.delta;
        if (delta?.type === 'text_delta' && delta.text) {
          this.event('agent:progress', session.id, task.id, { text: delta.text });
        }
      }

      if (message.type === 'result') {
        lastResultMessage = message;
        const isSuccess = message.subtype === 'success' && !message.is_error;
        if (isSuccess) {
          successfulResult = true;
        } else {
          completionError = message.error?.message || message.errors?.join(' ') || message.subtype || 'Claude task failed';
        }
      }
    }

    const durationMs =
      typeof lastResultMessage?.duration_ms === 'number'
        ? lastResultMessage.duration_ms
        : Date.now() - taskStartMs;
    const usage = summarizeUsage(lastResultMessage);

    this.activeTasks.delete(task.id);

    if (abortController.signal.aborted) {
      this._cancelTask(session.id, task.id, 'Cancelled by user', { durationMs, usage });
      return;
    }

    if (!successfulResult) {
      this._failTask(
        session.id,
        task.id,
        new Error(completionError || 'Claude did not return a successful result'),
        { durationMs, usage },
      );
      return;
    }

    this.taskStartTimes.delete(task.id);
    this.store.updateTask(task.id, { status: 'COMPLETED', completedAt: new Date().toISOString(), error: null });
    this.store.updateSession(session.id, { status: 'COMPLETED' });
    this.event('agent:completed', session.id, task.id, {
      status: 'COMPLETED',
      durationMs,
      usage,
    });
  }

  resolvePermission(requestId, decision, reason = '') {
    if (typeof requestId !== 'string' || !requestId) throw new Error('invalid_request');
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { ok: false, error: 'permission_not_pending' };

    const approval = this.store.getApproval(requestId);
    if (!approval) return { ok: false, error: 'permission_not_found' };

    clearTimeout(pending.timer);
    const approved = decision === 'APPROVE';
    let status = approved ? 'APPROVED' : 'DECLINED';
    if (reason === 'Automatic timeout') status = 'TIMEOUT';

    this.store.resolveApproval(requestId, status);
    this.pendingPermissions.delete(requestId);

    this.store.updateTask(pending.taskId, { status: 'RUNNING' });
    this.store.updateSession(pending.sessionId, { status: 'RUNNING' });
    pending.resolve({ approved, reason });

    this.event('agent:permission_resolved', pending.sessionId, pending.taskId, {
      requestId,
      status,
    });
    return { ok: true, status };
  }

  cancelTask(taskId) {
    if (typeof taskId !== 'string') throw new Error('task_id_required');
    const task = this.store.getTask(taskId);
    if (!task) return { ok: false, error: 'task_not_found' };

    const controller = this.activeTasks.get(taskId);
    if (controller) controller.abort();

    for (const [requestId, pending] of this.pendingPermissions.entries()) {
      if (pending.taskId === taskId) {
        clearTimeout(pending.timer);
        this.store.resolveApproval(requestId, 'CANCELLED');
        pending.resolve({ approved: false, reason: 'Task cancelled' });
        this.pendingPermissions.delete(requestId);
      }
    }

    this._cancelTask(task.sessionId, taskId, 'Cancelled by user');
    return { ok: true };
  }

  _cancelTask(sessionId, taskId, reason, meta = {}) {
    const startMs = this.taskStartTimes.get(taskId);
    const durationMs =
      typeof meta.durationMs === 'number'
        ? meta.durationMs
        : typeof startMs === 'number'
          ? Date.now() - startMs
          : null;
    this.taskStartTimes.delete(taskId);
    this.store.updateTask(taskId, { status: 'CANCELLED', completedAt: new Date().toISOString(), error: reason });
    this.store.updateSession(sessionId, { status: 'CANCELLED' });
    this.store.expireApprovals(taskId);
    this.activeTasks.delete(taskId);
    this.event('agent:cancelled', sessionId, taskId, {
      reason,
      durationMs,
      usage: meta.usage || null,
    });
  }

  _failTask(sessionId, taskId, err, meta = {}) {
    const startMs = this.taskStartTimes.get(taskId);
    const durationMs =
      typeof meta.durationMs === 'number'
        ? meta.durationMs
        : typeof startMs === 'number'
          ? Date.now() - startMs
          : null;
    this.taskStartTimes.delete(taskId);
    const message = err?.message || 'Unknown agent error';
    this.store.updateTask(taskId, { status: 'FAILED', completedAt: new Date().toISOString(), error: message });
    this.store.updateSession(sessionId, { status: 'FAILED' });
    this.store.expireApprovals(taskId);
    this.activeTasks.delete(taskId);
    this.event('agent:failed', sessionId, taskId, {
      error: message,
      durationMs,
      usage: meta.usage || null,
    });
  }

  listTasks(sessionId) {
    return this.store.listTasks(sessionId);
  }

  getTask(taskId) {
    return this.store.getTask(taskId);
  }

  setApprovalMode(mode) {
    const normalized = typeof mode === 'string' ? mode.trim().toUpperCase() : '';
    if (!['AUTO', 'MANUAL'].includes(normalized)) throw new Error('invalid_approval_mode');
    this.approvalMode = normalized;

    if (normalized === 'AUTO') {
      for (const [requestId] of this.pendingPermissions.entries()) {
        this.resolvePermission(requestId, 'APPROVE', 'Auto approved');
      }
    }

    return { mode: normalized, pendingApproved: normalized === 'AUTO' };
  }

  getApprovalMode() {
    return this.approvalMode;
  }
}

module.exports = { AgentGateway, TASK_STATUSES, summarizeUsage };
