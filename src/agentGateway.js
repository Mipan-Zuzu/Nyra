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

// Keep readable tool input fields for the renderer trace view while capping
// large payloads so IPC and memory stay bounded.
function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') return input ?? null;
  const pick = [
    'command', 'description', 'file_path', 'path', 'notebook_path',
    'query', 'pattern', 'glob', 'target', 'url', 'prompt',
    'subagent_type', 'skill', 'args', 'old_string', 'new_string', 'content',
  ];
  const longKeys = new Set(['command', 'prompt', 'old_string', 'new_string', 'content']);
  const summary = {};
  for (const key of pick) {
    if (input[key] != null) {
      const value = input[key];
      const maxLen = longKeys.has(key) ? 2000 : 500;
      summary[key] = typeof value === 'string' ? value.slice(0, maxLen) : value;
    }
  }
  if (Object.keys(summary).length === 0) {
    for (const [key, value] of Object.entries(input).slice(0, 6)) {
      if (value == null) continue;
      if (typeof value === 'string') {
        summary[key] = value.slice(0, 500);
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        summary[key] = value;
      } else {
        try {
          summary[key] = JSON.stringify(value).slice(0, 500);
        } catch {}
      }
    }
  }
  return summary;
}

function clipText(value, maxLen) {
  if (typeof value !== 'string' || !value) return null;
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function safeJsonPreview(value, maxLen = 4000) {
  try {
    const text = JSON.stringify(value, null, 2);
    if (typeof text !== 'string') return null;
    return text.length > maxLen ? `${text.slice(0, maxLen)}\n… (truncated)` : text;
  } catch {
    return null;
  }
}

function extractToolResultText(content, toolUseResult = null) {
  if (typeof content === 'string') {
    return content.slice(0, 10000);
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item === 'object') {
        if (typeof item.text === 'string') parts.push(item.text);
        else if (item.type === 'tool_reference' && item.tool_name) parts.push(`[tool_reference: ${item.tool_name}]`);
        else {
          try { parts.push(JSON.stringify(item)); } catch {}
        }
      }
    }
    const joined = parts.join('\n').trim();
    if (joined) return joined.slice(0, 10000);
  }
  if (typeof toolUseResult === 'string' && toolUseResult) {
    return toolUseResult.slice(0, 10000);
  }
  if (toolUseResult && typeof toolUseResult === 'object') {
    const stdout = typeof toolUseResult.stdout === 'string' ? toolUseResult.stdout : '';
    const stderr = typeof toolUseResult.stderr === 'string' ? toolUseResult.stderr : '';
    const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
    if (combined) return combined.slice(0, 10000);
  }
  return undefined;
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
    // Streaming deltas (text/thinking per token) and tool heartbeats can fire
    // per token; auditing them would mean a SQLite INSERT per token and
    // unbounded DB growth. Only audit meaningful state transitions (a full
    // thinking block still gets an audit row; its per-token deltas do not).
    if (
      type !== 'agent:progress' &&
      type !== 'agent:thinking_delta' &&
      type !== 'agent:thinking_tokens' &&
      type !== 'agent:tool_progress' &&
      type !== 'agent:stream_start'
    ) {
      this.store.audit(taskId, type, {
        dataFields: Object.keys(data),
      });
    }
    this.emitEvent(event);
  }

  // Surface the non-message system frames (init, status, retries, hooks,
  // notifications, compaction, …) so the chat can show what Claude Code is
  // actually doing instead of hiding them. `traceState` dedupes frames the CLI
  // re-sends every turn (init, repeated status) so the transcript stays readable.
  emitSystemTrace(sessionId, taskId, message, traceState = {}) {
    const subtype = message.subtype;
    switch (subtype) {
      case 'init': {
        // init is re-emitted at the start of every turn; only show the first.
        if (traceState.initSent) return;
        traceState.initSent = true;
        this.event('agent:system', sessionId, taskId, {
          subtype,
          model: message.model || null,
          cwd: message.cwd || null,
          permissionMode: message.permissionMode || null,
          claudeCodeVersion: message.claude_code_version || null,
          tools: Array.isArray(message.tools) ? message.tools.slice(0, 60) : [],
          mcpServers: Array.isArray(message.mcp_servers)
            ? message.mcp_servers.map((s) => ({ name: s.name, status: s.status })).slice(0, 20)
            : [],
        });
        break;
      }
      case 'status': {
        // Suppress the bare per-turn "requesting" ping; keep meaningful state.
        if (!message.status && !message.compact_result) return;
        const key = `${message.status || ''}:${message.compact_result || ''}`;
        if (traceState.lastStatus === key) return;
        traceState.lastStatus = key;
        this.event('agent:system', sessionId, taskId, {
          subtype,
          status: message.status || null,
          compactResult: message.compact_result || null,
          compactError: message.compact_error || null,
        });
        break;
      }
      case 'api_retry':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          attempt: message.attempt ?? null,
          maxRetries: message.max_retries ?? null,
          retryDelayMs: message.retry_delay_ms ?? null,
          errorStatus: message.error_status ?? null,
          error: message.error || null,
        });
        break;
      case 'hook_started':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          hookName: message.hook_name || null,
          hookEvent: message.hook_event || null,
        });
        break;
      case 'hook_progress':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          hookName: message.hook_name || null,
          hookEvent: message.hook_event || null,
          output: clipText(message.output || message.stdout, 2000),
        });
        break;
      case 'hook_response':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          hookName: message.hook_name || null,
          hookEvent: message.hook_event || null,
          outcome: message.outcome || null,
          exitCode: message.exit_code ?? null,
          output: clipText(message.output || message.stdout, 2000),
          stderr: clipText(message.stderr, 2000),
        });
        break;
      case 'compact_boundary': {
        const meta = message.compact_metadata || {};
        this.event('agent:system', sessionId, taskId, {
          subtype,
          trigger: meta.trigger || null,
          preTokens: meta.pre_tokens ?? null,
          postTokens: meta.post_tokens ?? null,
          durationMs: meta.duration_ms ?? null,
        });
        break;
      }
      case 'informational':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          content: clipText(message.content, 4000),
          level: message.level || 'info',
        });
        break;
      case 'local_command_output':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          content: clipText(message.content, 4000),
        });
        break;
      case 'notification':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          text: clipText(message.text, 2000),
          priority: message.priority || 'medium',
        });
        break;
      case 'permission_denied':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          toolName: message.tool_name || null,
          message: clipText(message.message, 2000),
          decisionReason: message.decision_reason || null,
        });
        break;
      case 'thinking_tokens':
        this.event('agent:thinking_tokens', sessionId, taskId, {
          estimatedTokens: message.estimated_tokens ?? null,
          delta: message.estimated_tokens_delta ?? null,
        });
        break;
      case 'task_started':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          description: message.description || null,
          subagentType: message.subagent_type || null,
          taskType: message.task_type || null,
        });
        break;
      case 'task_progress': {
        // Progress fires repeatedly with the same summary; only emit changes.
        const key = `${message.task_id || ''}:${message.summary || ''}:${message.last_tool_name || ''}:${message.usage?.tool_uses ?? ''}`;
        if (traceState.lastTaskProgress === key) return;
        traceState.lastTaskProgress = key;
        this.event('agent:system', sessionId, taskId, {
          subtype,
          description: message.description || null,
          summary: message.summary || null,
          lastToolName: message.last_tool_name || null,
          usage: message.usage || null,
        });
        break;
      }
      case 'task_notification':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          status: message.status || null,
          summary: message.summary || null,
          usage: message.usage || null,
        });
        break;
      case 'session_state_changed': {
        if (traceState.lastSessionState === message.state) return;
        traceState.lastSessionState = message.state;
        this.event('agent:system', sessionId, taskId, {
          subtype,
          state: message.state || null,
        });
        break;
      }
      case 'model_refusal_fallback':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          originalModel: message.original_model || null,
          fallbackModel: message.fallback_model || null,
          explanation: message.api_refusal_explanation || null,
        });
        break;
      case 'model_refusal_no_fallback':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          originalModel: message.original_model || null,
          content: clipText(message.content, 2000),
        });
        break;
      case 'session_writes_lost':
        this.event('agent:system', sessionId, taskId, {
          subtype,
          errorCode: message.error_code || null,
          lost: Array.isArray(message.lost) ? message.lost : [],
        });
        break;
      default:
        // Unknown/new subtypes: still surface a minimal trace rather than
        // silently dropping them.
        this.event('agent:system', sessionId, taskId, { subtype: subtype || 'unknown' });
        break;
    }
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
    const traceState = {};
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
        this.emitSystemTrace(session.id, task.id, message, traceState);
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
        const subagent = message.parent_tool_use_id
          ? {
            parentToolUseId: message.parent_tool_use_id,
            agentId: message.agent_id || null,
            subagentType: message.subagent_type || null,
          }
          : null;

        for (const block of Array.isArray(content) ? content : []) {
          if (block.type === 'text' && block.text) {
            this.event('agent:message', session.id, task.id, {
              role: 'assistant',
              text: block.text,
              ...(subagent || {}),
            });
          }
          if (block.type === 'thinking' && (block.thinking || block.text)) {
            const thinking = block.thinking || block.text;
            this.event('agent:thinking', session.id, task.id, {
              text: thinking,
              signature: block.signature || null,
              ...(subagent || {}),
            });
          }
          if (block.type === 'redacted_thinking') {
            this.event('agent:thinking', session.id, task.id, {
              text: '[redacted thinking block]',
              redacted: true,
              ...(subagent || {}),
            });
          }
          if (block.type === 'tool_use') {
            this.event('agent:tool_start', session.id, task.id, {
              toolName: block.name,
              toolUseId: block.id,
              input: summarizeToolInput(block.input),
              inputPreview: safeJsonPreview(block.input, 4000),
              ...(subagent || {}),
            });
          }
        }
      }

      // Tool results are delivered back to the model as `user` messages. Show
      // them so the chat mirrors what Claude Code actually received.
      if (message.type === 'user') {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && block.type === 'tool_result') {
              this.event('agent:tool_result', session.id, task.id, {
                toolUseId: block.tool_use_id,
                isError: Boolean(block.is_error),
                output: extractToolResultText(block.content, message.tool_use_result),
                parentToolUseId: message.parent_tool_use_id || null,
              });
            }
          }
        }
      }

      if (message.type === 'tool_progress') {
        this.event('agent:tool_progress', session.id, task.id, {
          toolName: message.tool_name,
          toolUseId: message.tool_use_id,
          elapsedSeconds: message.elapsed_time_seconds,
          heartbeat: Boolean(message.heartbeat),
          subagentType: message.subagent_type || null,
          retry: message.subagent_retry || null,
        });
      }

      if (message.type === 'tool_use_summary' && message.summary) {
        this.event('agent:tool_summary', session.id, task.id, {
          summary: message.summary,
          toolUseIds: Array.isArray(message.preceding_tool_use_ids)
            ? message.preceding_tool_use_ids.slice(0, 20)
            : [],
        });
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
          this.event('agent:progress', session.id, task.id, {
            text: delta.text,
            parentToolUseId: message.parent_tool_use_id || null,
          });
        }
        if (delta?.type === 'thinking_delta' && delta.thinking) {
          this.event('agent:thinking_delta', session.id, task.id, {
            text: delta.thinking,
            parentToolUseId: message.parent_tool_use_id || null,
          });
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

module.exports = {
  AgentGateway,
  TASK_STATUSES,
  summarizeUsage,
  summarizeToolInput,
  extractToolResultText,
};
