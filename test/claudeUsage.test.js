const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AgentGateway,
  summarizeUsage,
  summarizeToolInput,
  extractToolResultText,
} = require('../src/agentGateway');
const {
  ExternalClaudeMonitor,
  summarizeExternalModelUsage,
  summarizeExternalToolResult,
} = require('../src/externalClaudeMonitor');

test('summarizeUsage aggregates modelUsage tokens and cost', () => {
  const usage = summarizeUsage({
    type: 'result',
    subtype: 'success',
    duration_ms: 4250,
    num_turns: 3,
    total_cost_usd: 0.1234,
    modelUsage: {
      'claude-sonnet-4-5': {
        inputTokens: 1000,
        outputTokens: 250,
        thinkingTokens: 100,
        cacheReadInputTokens: 4000,
        cacheCreationInputTokens: 500,
      },
      'claude-haiku-4-5': {
        inputTokens: 200,
        outputTokens: 50,
        thinkingTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  });

  assert.deepEqual(usage, {
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadInputTokens: 4000,
    cacheCreationInputTokens: 500,
    thinkingTokens: 100,
    totalTokens: 6000,
    costUSD: 0.1234,
    numTurns: 3,
  });
});

test('summarizeUsage falls back to result.usage when modelUsage is absent', () => {
  const usage = summarizeUsage({
    type: 'result',
    usage: {
      input_tokens: 300,
      output_tokens: 120,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 80,
    },
  });

  assert.equal(usage.inputTokens, 300);
  assert.equal(usage.outputTokens, 120);
  assert.equal(usage.cacheReadInputTokens, 800);
  assert.equal(usage.cacheCreationInputTokens, 80);
  assert.equal(usage.totalTokens, 1300);
});

test('ExternalClaudeMonitor parses cost-state records and emits usage + duration', () => {
  const events = [];
  const monitor = new ExternalClaudeMonitor({
    store: {
      listProjects: () => [],
      audit: () => {},
    },
    emitEvent: (evt) => events.push(evt),
  });

  const state = {
    projectId: 'proj-1',
    workspace: '/tmp/ws',
    sessionId: 'sess-1',
    activity: true,
    lastPrompt: null,
    startedAt: 1000,
    lastUsage: null,
    lastDurationMs: null,
    turnUsage: null,
  };

  monitor.parseLine(
    state,
    JSON.stringify({
      type: 'cost-state',
      sessionId: 'sess-1',
      totalCostUSD: 0.225,
      totalDuration: 122040,
      modelUsage: {
        claude: {
          inputTokens: 33632,
          outputTokens: 3002,
          thinkingTokens: 0,
          cacheReadInputTokens: 155520,
          cacheCreationInputTokens: 0,
        },
      },
    }),
  );

  assert.equal(state.lastDurationMs, 122040);
  assert.equal(state.lastUsage.totalTokens, 33632 + 3002 + 155520);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'claude_external:progress');
  assert.equal(events[0].data.durationMs, 122040);
  assert.equal(events[0].data.usage.totalTokens, 192154);

  assert.equal(summarizeExternalModelUsage(null), null);
});

test('ExternalClaudeMonitor emits realtime claude_external:progress usage on assistant messages', () => {
  const events = [];
  const monitor = new ExternalClaudeMonitor({
    store: {
      listProjects: () => [],
      audit: () => {},
    },
    emitEvent: (evt) => events.push(evt),
  });

  const state = {
    projectId: 'proj-1',
    workspace: '/tmp/ws',
    sessionId: 'sess-1',
    activity: false,
    lastPrompt: null,
    startedAt: null,
    lastUsage: null,
    lastDurationMs: null,
    turnUsage: null,
  };

  monitor.parseLine(
    state,
    JSON.stringify({
      message: {
        role: 'assistant',
        usage: {
          input_tokens: 150,
          output_tokens: 45,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 50,
        },
        content: [{ type: 'thinking', thinking: 'Checking files...' }],
      },
    }),
  );

  const progressEvents = events.filter((e) => e.type === 'claude_external:progress');
  assert.equal(progressEvents.length, 1);
  assert.equal(progressEvents[0].data.usage.inputTokens, 150);
  assert.equal(progressEvents[0].data.usage.outputTokens, 45);
  assert.equal(progressEvents[0].data.usage.totalTokens, 445);
});

test('summarizeToolInput keeps readable fields and caps long payloads', () => {
  const longCommand = 'x'.repeat(5000);
  const summary = summarizeToolInput({ command: longCommand, description: 'List files', other: 1 });
  assert.equal(summary.command.length, 2000);
  assert.equal(summary.description, 'List files');
  assert.equal(summary.other, undefined);

  // Unknown shapes fall back to a JSON preview of the first few keys.
  const fallback = summarizeToolInput({ alpha: 'a', beta: { nested: true } });
  assert.equal(fallback.alpha, 'a');
  assert.equal(typeof fallback.beta, 'string');

  assert.equal(summarizeToolInput(null), null);
});

test('extractToolResultText handles string, block arrays, and structured output', () => {
  assert.equal(extractToolResultText('plain output'), 'plain output');
  assert.equal(
    extractToolResultText([{ type: 'text', text: 'line one' }, { type: 'text', text: 'line two' }]),
    'line one\nline two',
  );
  assert.equal(
    extractToolResultText(null, { stdout: 'stdout text', stderr: 'stderr text' }),
    'stdout text\nstderr text',
  );
  assert.equal(extractToolResultText(null, null), undefined);
  assert.equal(extractToolResultText('y'.repeat(20000)).length, 10000);
});

test('ExternalClaudeMonitor summarizes structured tool_result content', () => {
  assert.equal(
    summarizeExternalToolResult([{ type: 'text', text: 'done' }]),
    'done',
  );
  assert.equal(summarizeExternalToolResult(null), undefined);
});

test('ExternalClaudeMonitor emits tool_start with input preview and tool_result output', () => {
  const events = [];
  const monitor = new ExternalClaudeMonitor({
    store: { listProjects: () => [], audit: () => {} },
    emitEvent: (evt) => events.push(evt),
  });
  const state = {
    projectId: 'proj-1',
    workspace: '/tmp/ws',
    sessionId: 'sess-1',
    activity: true,
    lastPrompt: null,
    startedAt: 1000,
    lastUsage: null,
    lastDurationMs: null,
    turnUsage: null,
  };

  monitor.parseLine(state, JSON.stringify({
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'tool-1',
        name: 'Bash',
        input: { command: 'git status', description: 'Show status' },
      }],
    },
  }));
  monitor.parseLine(state, JSON.stringify({
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: [{ type: 'text', text: 'clean tree' }],
      }],
    },
  }));

  const toolStart = events.find((e) => e.type === 'claude_external:tool_start');
  assert.equal(toolStart.data.toolName, 'Bash');
  assert.equal(toolStart.data.input.command, 'git status');
  assert.match(toolStart.data.inputPreview, /git status/);

  const toolResult = events.find((e) => e.type === 'claude_external:tool_result');
  assert.equal(toolResult.data.toolUseId, 'tool-1');
  assert.equal(toolResult.data.output, 'clean tree');
  assert.equal(toolResult.data.isError, false);
});

test('gateway emits trace events for thinking, tool calls, results, and system frames', () => {
  const events = [];
  const auditEvents = [];
  const gateway = new AgentGateway(
    { audit: (taskId, type) => auditEvents.push(type) },
    (event) => events.push(event),
  );

  gateway.event('agent:thinking', 'sess', 'task', { text: 'pondering' });
  gateway.event('agent:thinking_delta', 'sess', 'task', { text: 'pon' });
  gateway.event('agent:tool_progress', 'sess', 'task', { toolName: 'Bash' });
  gateway.event('agent:tool_start', 'sess', 'task', { toolName: 'Bash' });
  gateway.event('agent:system', 'sess', 'task', { subtype: 'init' });

  // High-frequency stream events must not hit the audit table, while full
  // blocks and lifecycle events still do.
  assert.deepEqual(auditEvents, ['agent:thinking', 'agent:tool_start', 'agent:system']);

  // System trace extraction covers representative subtypes.
  const traceState = {};
  gateway.emitSystemTrace('sess', 'task', {
    type: 'system',
    subtype: 'init',
    model: 'claude-sonnet',
    cwd: '/tmp/ws',
    permissionMode: 'default',
    claude_code_version: '2.1.0',
    tools: ['Bash', 'Read'],
    mcp_servers: [{ name: 'fs', status: 'connected' }],
  }, traceState);
  // A second init in the same task is suppressed.
  gateway.emitSystemTrace('sess', 'task', { type: 'system', subtype: 'init' }, traceState);
  gateway.emitSystemTrace('sess', 'task', {
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 3,
    retry_delay_ms: 500,
    error_status: 529,
  }, traceState);

  const initEvents = events.filter((e) => e.data?.subtype === 'init' && e.data?.model);
  assert.equal(initEvents.length, 1);
  assert.equal(initEvents[0].data.model, 'claude-sonnet');
  assert.deepEqual(initEvents[0].data.tools, ['Bash', 'Read']);

  const retry = events.find((e) => e.data?.subtype === 'api_retry');
  assert.equal(retry.data.attempt, 1);
  assert.equal(retry.data.errorStatus, 529);
});

