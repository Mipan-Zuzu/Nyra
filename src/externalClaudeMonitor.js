const fs = require('fs');
const path = require('path');
const { summarizeToolInput } = require('./agentGateway');

function summarizeExternalModelUsage(modelUsage, totalCostUSD = null) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let thinkingTokens = 0;
  let hasEntry = false;

  for (const entry of Object.values(modelUsage)) {
    if (!entry || typeof entry !== 'object') continue;
    hasEntry = true;
    inputTokens += Number(entry.inputTokens) || 0;
    outputTokens += Number(entry.outputTokens) || 0;
    cacheReadInputTokens += Number(entry.cacheReadInputTokens) || 0;
    cacheCreationInputTokens += Number(entry.cacheCreationInputTokens) || 0;
    thinkingTokens += Number(entry.thinkingTokens) || 0;
  }

  if (!hasEntry) return null;

  const totalTokens =
    inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens;

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    thinkingTokens,
    totalTokens,
    costUSD: typeof totalCostUSD === 'number' ? totalCostUSD : null,
  };
}

function summarizeExternalToolResult(content) {
  if (typeof content === 'string') return content.slice(0, 10000);
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object') {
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
  return undefined;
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

// Keep only the fields the renderer reads so large tool inputs (edits, writes)
// aren't copied across IPC; the full payload is already in the transcript.
// Reuses the gateway's summarizer so both paths agree on what's shown.
const summarizeExternalToolInput = summarizeToolInput;

class ExternalClaudeMonitor {
  constructor({ store, emitEvent, pollMs = 1500 }) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.pollMs = pollMs;
    this.timer = null;
    this.files = new Map();
    this.runningWorkspaces = new Map();
    // Reuse a single Buffer for tailing transcript files instead of allocating
    // a fresh one per poll; grow it only when a delta is larger.
    this._readBuffer = Buffer.allocUnsafe(64 * 1024);
    // Cache the resolved project map so we don't re-list SQLite every poll
    // unless the set of projects changes.
    this._projectCacheKey = '';
    this._projectCache = new Map();
  }

  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.files.clear();
    this.runningWorkspaces.clear();
  }

  getProjects() {
    const projects = this.store.listProjects();
    // Cheap change key — avoid rebuilding the Map on every poll when nothing
    // changed (listProjects hits SQLite each time).
    const key = projects.map((p) => p.id).join(',');
    if (key !== this._projectCacheKey) {
      this._projectCacheKey = key;
      this._projectCache = new Map(projects.map((p) => [p.workspacePath, p]));
    }
    return this._projectCache;
  }

  encodeProjectDir(workspace) {
    return '-' + workspace.replace(/^[/]+/, '').replace(/\//g, '-');
  }

  projectDirFor(workspace) {
    return path.join(process.env.HOME || '', '.claude', 'projects', this.encodeProjectDir(workspace));
  }

  runningClaudeProcesses() {
    const result = new Map();
    const proc = '/proc';
    if (!fs.existsSync(proc)) return result;

    let entries = [];
    try { entries = fs.readdirSync(proc); } catch { return result; }

    for (const entry of entries) {
      // First char must be a digit → skip non-PID dirs without a regex alloc.
      const c0 = entry.charCodeAt(0);
      if (c0 < 48 || c0 > 57) continue;
      try {
        const comm = fs.readFileSync(path.join(proc, entry, 'comm'), 'utf8').trim();
        if (!comm || comm.toLowerCase().indexOf('claude') === -1) continue;
        const cwd = fs.readlinkSync(path.join(proc, entry, 'cwd'));
        result.set(entry, cwd);
      } catch {}
    }
    return result;
  }

  poll() {
    const allowed = this.getProjects();
    // Nothing to match against — skip the /proc scan entirely.
    if (allowed.size === 0) {
      if (this.runningWorkspaces.size) {
        for (const [workspace, active] of this.runningWorkspaces.entries()) {
          this.runningWorkspaces.delete(workspace);
          this.emitExternal(active.projectId, active.sessionId, 'claude_external:completed', {
            reason: 'external_process_stopped',
          });
        }
      }
      return;
    }

    const running = this.runningClaudeProcesses();
    const seenCwds = new Set();

    // Realpath results rarely change; cache them across polls.
    if (!this._realpathCache) this._realpathCache = new Map();

    for (const cwd of running.values()) {
      let real = this._realpathCache.get(cwd);
      if (real === undefined) {
        try {
          real = fs.realpathSync.native(cwd);
        } catch {
          real = cwd;
        }
        this._realpathCache.set(cwd, real);
      }
      const project = allowed.get(real);
      if (!project) {
        const match = [...allowed.entries()].find(([workspace]) => this.isInside(workspace, real));
        if (!match) continue;
        seenCwds.add(match[0]);
        const sessionId = this.watchWorkspace(match[1]);
        this.markRunning(match[1], sessionId);
      } else {
        seenCwds.add(real);
        const sessionId = this.watchWorkspace(project);
        this.markRunning(project, sessionId);
      }
    }

    for (const [workspace, active] of this.runningWorkspaces.entries()) {
      if (!seenCwds.has(workspace)) {
        this.runningWorkspaces.delete(workspace);
        const fileState = this.files.get(`${workspace}:${active.sessionId}`);
        const durationMs =
          typeof fileState?.lastDurationMs === 'number'
            ? fileState.lastDurationMs
            : typeof fileState?.startedAt === 'number'
              ? Date.now() - fileState.startedAt
              : null;
        const usage = fileState?.lastUsage || (fileState?.turnUsage?.totalTokens ? fileState.turnUsage : null);
        this.emitExternal(active.projectId, active.sessionId, 'claude_external:completed', {
          reason: 'external_process_stopped',
          durationMs,
          usage,
        });
      }
    }

    // Drop tail state for workspaces that are no longer registered so the map
    // doesn't retain transcript offsets for deleted projects.
    if (this.files.size) {
      for (const [key, state] of this.files.entries()) {
        if (!allowed.has(state.workspace)) this.files.delete(key);
      }
    }
  }

  markRunning(project, sessionId) {
    if (!sessionId) return;
    const previous = this.runningWorkspaces.get(project.workspacePath);
    if (previous?.sessionId === sessionId && previous.running) return;

    this.runningWorkspaces.set(project.workspacePath, {
      projectId: project.id,
      sessionId,
      running: true,
    });

    this.emitExternal(project.id, sessionId, 'claude_external:running', {
      source: 'running Claude CLI',
      workspacePath: project.workspacePath,
    });
  }

  isInside(parent, child) {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }

  watchWorkspace(project) {
    const workspace = project.workspacePath;
    const transcriptDir = this.projectDirFor(workspace);

    let names;
    try {
      names = fs.readdirSync(transcriptDir).filter((name) => name.endsWith('.jsonl'));
    } catch { return null; }
    if (!names.length) return null;

    // Stat each file exactly once (the old sort stat'ed on every comparison),
    // then sort by mtime in memory.
    const entries = [];
    for (const name of names) {
      const full = path.join(transcriptDir, name);
      try {
        const stat = fs.statSync(full);
        entries.push({ name, full, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch { /* file vanished — skip */ }
    }
    if (!entries.length) return null;
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const activeSessionId = path.basename(entries[0].name, '.jsonl');

    for (let i = 0; i < entries.length && i < 5; i++) {
      const file = entries[i];
      const sessionId = path.basename(file.name, '.jsonl');
      const key = `${workspace}:${sessionId}`;
      const size = file.size;
      let state = this.files.get(key);
      if (!state) {
        state = {
          projectId: project.id,
          workspace,
          sessionId,
          offset: size,
          running: true,
          lastSize: size,
          full: file.full,
          activity: false,
          lastPrompt: null,
          startedAt: null,
          lastUsage: null,
          lastDurationMs: null,
          turnUsage: null,
        };
        this.files.set(key, state);
      } else {
        state.running = true;
      }

      if (size < state.offset) state.offset = 0;
      if (size === state.offset) continue;

      let content;
      try {
        const length = size - state.offset;
        if (this._readBuffer.length < length) {
          this._readBuffer = Buffer.allocUnsafe(length);
        }
        const fd = fs.openSync(file.full, 'r');
        try {
          fs.readSync(fd, this._readBuffer, 0, length, state.offset);
        } finally {
          fs.closeSync(fd);
        }
        content = this._readBuffer.toString('utf8', 0, length);
      } catch { continue; }

      const lastNewline = content.lastIndexOf('\n');
      if (lastNewline === -1) continue;
      const complete = content.slice(0, lastNewline + 1);
      state.offset += Buffer.byteLength(complete, 'utf8');

      for (const line of complete.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.parseLine(state, line);
      }
    }
    return activeSessionId;
  }

  emitExternal(projectId, sessionId, type, data = {}) {
    const event = {
      type,
      timestamp: new Date().toISOString(),
      sessionId,
      taskId: `external:${sessionId}`,
      data: { ...data, projectId, external: true },
    };
    // Don't audit the high-frequency progress/thinking stream — it would add a
    // SQLite write per token and grow the DB without bound. Only log lifecycle
    // events that matter for the audit trail.
    if (type !== 'claude_external:progress' && type !== 'claude_external:thinking') {
      this.store.audit(event.taskId, type, { external: true, sessionId });
    }
    this.emitEvent(event);
  }

  parseLine(state, line) {
    let record;
    try { record = JSON.parse(line); } catch { return; }

    if (record.type === 'last-prompt' && record.lastPrompt && state.lastPrompt !== record.lastPrompt) {
      state.lastPrompt = record.lastPrompt;
      state.activity = true;
      state.startedAt = Date.now();
      state.lastUsage = null;
      state.lastDurationMs = null;
      state.turnUsage = null;
      this.emitExternal(state.projectId, state.sessionId, 'claude_external:started', {
        prompt: record.lastPrompt,
        source: 'running Claude CLI',
      });
    }

    if (record.type === 'cost-state') {
      const usage = summarizeExternalModelUsage(record.modelUsage, record.totalCostUSD);
      if (usage) state.lastUsage = usage;
      if (typeof record.totalDuration === 'number') state.lastDurationMs = record.totalDuration;
      if (state.activity) {
        this.emitExternal(state.projectId, state.sessionId, 'claude_external:progress', {
          costUSD: record.totalCostUSD,
          durationMs: record.totalDuration,
          usage,
        });
      }
      return;
    }

    const message = record.message;
    if (!message) return;

    if (message.role === 'user') {
      const content = message.content;
      if (typeof content === 'string' && content.trim()) {
        state.activity = true;
        if (!state.startedAt) state.startedAt = Date.now();
        this.emitExternal(state.projectId, state.sessionId, 'claude_external:user', {
          text: content.trim(),
        });
      }
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result') {
            const isError = Boolean(block.is_error);
            this.emitExternal(state.projectId, state.sessionId, 'claude_external:tool_result', {
              toolUseId: block.tool_use_id,
              isError,
              output: summarizeExternalToolResult(block.content),
            });
          }
        }
      }
      return;
    }

    if (message.role === 'assistant') {
      let usageUpdated = false;
      if (message.usage && typeof message.usage === 'object') {
        const u = message.usage;
        const inputTokens = Number(u.input_tokens) || 0;
        const outputTokens = Number(u.output_tokens) || 0;
        const cacheReadInputTokens = Number(u.cache_read_input_tokens) || 0;
        const cacheCreationInputTokens = Number(u.cache_creation_input_tokens) || 0;
        if (!state.turnUsage) {
          state.turnUsage = {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            thinkingTokens: 0,
            totalTokens: 0,
            costUSD: null,
          };
        }
        state.turnUsage.inputTokens += inputTokens;
        state.turnUsage.outputTokens += outputTokens;
        state.turnUsage.cacheReadInputTokens += cacheReadInputTokens;
        state.turnUsage.cacheCreationInputTokens += cacheCreationInputTokens;
        state.turnUsage.totalTokens =
          state.turnUsage.inputTokens +
          state.turnUsage.outputTokens +
          state.turnUsage.cacheReadInputTokens +
          state.turnUsage.cacheCreationInputTokens;
        usageUpdated = state.turnUsage.totalTokens > 0;
      }

      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === 'thinking' && block.thinking?.trim()) {
            state.activity = true;
            if (!state.startedAt) state.startedAt = Date.now();
            this.emitExternal(state.projectId, state.sessionId, 'claude_external:thinking', {
              thinking: block.thinking.trim(),
            });
          }
          if (block.type === 'text' && block.text?.trim()) {
            state.activity = true;
            if (!state.startedAt) state.startedAt = Date.now();
            this.emitExternal(state.projectId, state.sessionId, 'claude_external:message', {
              text: block.text.trim(),
              role: 'assistant',
            });
          }
          if (block.type === 'tool_use') {
            state.activity = true;
            if (!state.startedAt) state.startedAt = Date.now();
            this.emitExternal(state.projectId, state.sessionId, 'claude_external:tool_start', {
              toolName: block.name,
              toolUseId: block.id,
              input: summarizeExternalToolInput(block.input),
              inputPreview: safeJsonPreview(block.input, 4000),
            });
          }
        }
      }

      if (usageUpdated && state.activity) {
        this.emitExternal(state.projectId, state.sessionId, 'claude_external:progress', {
          usage: { ...state.turnUsage },
        });
      }
    }
  }
}

module.exports = {
  ExternalClaudeMonitor,
  summarizeExternalModelUsage,
  summarizeExternalToolResult,
};
