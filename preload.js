const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nyra', {
  dragWindow: (delta) => ipcRenderer.send('window-drag', delta),
  closeWindow: () => ipcRenderer.send('window-close'),
  minimizeWindow: () => ipcRenderer.send('window-minimize'),

  transcribe: (audioBuffer) =>
    ipcRenderer.invoke('whisper-transcribe', audioBuffer),

  chat: (messages, effort) => ipcRenderer.invoke('llm-chat', messages, effort),

  synthesize: (text) => ipcRenderer.invoke('tts-synthesize', text),

  openApp: (appName) => ipcRenderer.invoke('open-app', appName),

  readScreen: (prompt) => ipcRenderer.invoke('read-screen', prompt),

  chooseAgentWorkspace: () => ipcRenderer.invoke('agent:choose-workspace'),
  listAgentProjects: () => ipcRenderer.invoke('agent:list-projects'),
  addAgentProject: (payload) => ipcRenderer.invoke('agent:add-project', payload),
  deleteAgentProject: (projectId) => ipcRenderer.invoke('agent:delete-project', projectId),
  listAgentSessions: (projectId) => ipcRenderer.invoke('agent:list-sessions', projectId),
  listClaudeSessions: (projectId) => ipcRenderer.invoke('agent:list-claude-sessions', projectId),
  createAgentSession: (payload) => ipcRenderer.invoke('agent:create-session', payload),
  startAgentTask: (payload) => ipcRenderer.invoke('agent:start-task', payload),
  cancelAgentTask: (taskId) => ipcRenderer.invoke('agent:cancel-task', taskId),
  resolveAgentPermission: (payload) => ipcRenderer.invoke('agent:resolve-permission', payload),
  getAgentApprovalMode: () => ipcRenderer.invoke('agent:get-approval-mode'),
  setAgentApprovalMode: (mode) => ipcRenderer.invoke('agent:set-approval-mode', mode),
  listAgentTasks: (sessionId) => ipcRenderer.invoke('agent:list-tasks', sessionId),
  onAgentEvent: (listener) => {
    const handler = (_event, agentEvent) => listener(agentEvent);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },
});
