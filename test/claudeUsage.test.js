const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeUsage } = require('../src/agentGateway');
const {
  ExternalClaudeMonitor,
  summarizeExternalModelUsage,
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

