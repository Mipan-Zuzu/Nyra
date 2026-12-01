const fs = require('fs');
const path = require('path');

class ExternalClaudeMonitor {
  constructor({ store, emitEvent, pollMs = 750 }) {
    this.store = store;
    this.emitEvent = emitEvent;
    this.pollMs = pollMs;
    this.timer = null;
    this.files = new Map();
    this.runningWorkspaces = new Map();
  }

  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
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
      if (!/^\d+$/.test(entry)) continue;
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
    const projects = this.store.listProjects();
    const allowed = new Map(projects.map((project) => [project.workspacePath, project]));
    const running = this.runningClaudeProcesses();
    const seenCwds = new Set();

    for (const cwd of running.values()) {
      const real = fs.existsSync(cwd) ? fs.realpathSync.native(cwd) : cwd;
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
        this.emitExternal(active.projectId, active.sessionId, 'claude_external:completed', {
          reason: 'external_process_stopped',
        });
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
    if (!fs.existsSync(transcriptDir)) return null;

    let files = [];
    try {
      files = fs.readdirSync(transcriptDir)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => ({
          name,
          full: path.join(transcriptDir, name),
        }))
        .sort((a, b) => fs.statSync(b.full).mtimeMs - fs.statSync(a.full).mtimeMs);
    } catch { return; }

    if (!files.length) return null;
    const activeSessionId = path.basename(files[0].name, '.jsonl');

    for (const file of files.slice(0, 5)) {
      const sessionId = path.basename(file.name, '.jsonl');
      const key = `${workspace}:${sessionId}`;
      const size = fs.existsSync(file.full) ? fs.statSync(file.full).size : 0;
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
        };
        this.files.set(key, state);
      } else {
        state.running = true;
      }

      if (size < state.offset) state.offset = 0;
      if (size === state.offset) continue;

      let content;
      try {
        const fd = fs.openSync(file.full, 'r');
        const length = size - state.offset;
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, state.offset);
        fs.closeSync(fd);
        content = buffer.toString('utf8');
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
    this.store.audit(event.taskId, type, { external: true, sessionId });
    this.emitEvent(event);
  }

  parseLine(state, line) {
    let record;
    try { record = JSON.parse(line); } catch { return; }

    if (record.type === 'last-prompt' && record.lastPrompt && state.lastPrompt !== record.lastPrompt) {
      state.lastPrompt = record.lastPrompt;
      state.activity = true;
      this.emitExternal(state.projectId, state.sessionId, 'claude_external:started', {
        prompt: record.lastPrompt,
        source: 'running Claude CLI',
      });
    }

    const message = record.message;
    if (!message) return;

    if (message.role === 'user') {
      const content = message.content;
      if (typeof content === 'string' && content.trim()) {
        state.activity = true;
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
              output: typeof block.content === 'string' ? block.content.slice(0, 10000) : undefined,
            });
          }
        }
      }
      return;
    }

    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block.type === 'thinking' && block.thinking?.trim()) {
          state.activity = true;
          this.emitExternal(state.projectId, state.sessionId, 'claude_external:thinking', {
            thinking: block.thinking.trim(),
          });
        }
        if (block.type === 'text' && block.text?.trim()) {
          state.activity = true;
          this.emitExternal(state.projectId, state.sessionId, 'claude_external:message', {
            text: block.text.trim(),
            role: 'assistant',
          });
        }
        if (block.type === 'tool_use') {
          state.activity = true;
          this.emitExternal(state.projectId, state.sessionId, 'claude_external:tool_start', {
            toolName: block.name,
            toolUseId: block.id,
            input: block.input,
          });
        }
      }
    }

    if (record.type === 'cost-state' && state.activity) {
      this.emitExternal(state.projectId, state.sessionId, 'claude_external:progress', {
        costUSD: record.totalCostUSD,
        durationMs: record.totalDuration,
      });
    }
  }
}

module.exports = { ExternalClaudeMonitor };
