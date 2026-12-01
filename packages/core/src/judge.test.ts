import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  createJudgeRecorder,
  JUDGE_MODEL_ENV,
  resolveDefaultJudge,
  type JudgeInput,
} from './index.js';

const fakeJudge: Parameters<typeof createJudgeRecorder>[0] = async ({
  rubric,
}: JudgeInput) => {
  await new Promise((resolve) => setTimeout(resolve, rubric === 'a' ? 5 : 0));
  return {
    verdict: { passed: rubric === 'a', notes: rubric },
    call: {
      provider: 'openai',
      system: 'sys',
      prompt: rubric,
      output: { passed: rubric === 'a', notes: rubric },
      model: 'gpt-6-sol',
      usage: { inputTokens: 1, outputTokens: 1 },
      startedAt: 0,
      durationMs: 0,
    },
  };
};

describe('createJudgeRecorder', () => {
  it('keeps parallel calls in their own recorder', async () => {
    const first = createJudgeRecorder(fakeJudge);
    const second = createJudgeRecorder(fakeJudge);
    const verdicts = await Promise.all([
      first.judge({ input: '', rubric: 'a' }),
      second.judge({ input: '', rubric: 'b' }),
      first.judge({ input: '', rubric: 'c' }),
    ]);
    expect(verdicts.map((v) => v.passed)).toEqual([true, false, false]);
    expect(first.finish().map((call) => call.prompt)).toEqual(['c', 'a']);
    expect(second.finish().map((call) => call.prompt)).toEqual(['b']);
  });

  it('skips calls that throw', async () => {
    const recorder = createJudgeRecorder(async () => {
      throw new Error('rate limited');
    });
    await expect(recorder.judge({ input: '', rubric: 'a' })).rejects.toThrow(
      'rate limited'
    );
    expect(recorder.finish()).toEqual([]);
  });

  it('records reported usage and leaves unreported counts out', async () => {
    const model = new MockLanguageModelV3({
      modelId: 'judge-model',
      doGenerate: {
        content: [{ type: 'text', text: '{"passed":true,"notes":"ok"}' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 12, text: 2, reasoning: 10 },
        },
        warnings: [],
      },
    });
    const recorder = createJudgeRecorder();
    await recorder.judge({ model, input: 'x', rubric: 'r' });
    const [call] = recorder.finish();
    expect(call?.model).toBe('judge-model');
    expect(JSON.parse(JSON.stringify(call?.usage))).toEqual({
      outputTokens: 12,
      reasoningTokens: 10,
    });
  });

  it('ignores EVALS_JUDGE_MODEL when an explicit model is passed', async () => {
    const prev = process.env[JUDGE_MODEL_ENV];
    process.env[JUDGE_MODEL_ENV] = 'invalid-model-id';
    try {
      const model = new MockLanguageModelV3({
        modelId: 'explicit-judge',
        doGenerate: {
          content: [{ type: 'text', text: '{"passed":true,"notes":"ok"}' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: {
              total: 1,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
          warnings: [],
        },
      });
      const recorder = createJudgeRecorder();
      const verdict = await recorder.judge({ model, input: 'x', rubric: 'r' });
      expect(verdict.passed).toBe(true);
    } finally {
      if (prev === undefined) delete process.env[JUDGE_MODEL_ENV];
      else process.env[JUDGE_MODEL_ENV] = prev;
    }
  });
});

describe('resolveDefaultJudge', () => {
  it('keeps the CI judge when no override is set', () => {
    for (const env of [{}, { [JUDGE_MODEL_ENV]: '  ' }]) {
      const { model, providerOptions } = resolveDefaultJudge(env);
      expect(model.modelId).toBe('gpt-6.1-sol');
      expect(model.provider).toMatch(/^openai/);
      expect(providerOptions).toHaveProperty(
        'openai.reasoningEffort',
        'medium'
      );
    }
  });

  it('judges with Claude through native structured output', () => {
    const { model, providerOptions } = resolveDefaultJudge({
      [JUDGE_MODEL_ENV]: 'claude-sonnet-5-5',
    });
    expect(model.modelId).toBe('claude-sonnet-5-5');
    expect(model.provider).toMatch(/^anthropic/);
    // Without it the SDK forces a `json` tool call, which Claude rejects.
    expect(providerOptions).toHaveProperty(
      'anthropic.structuredOutputMode',
      'outputFormat'
    );
  });

  it('accepts another OpenAI judge with the OpenAI defaults', () => {
    const { model, providerOptions } = resolveDefaultJudge({
      [JUDGE_MODEL_ENV]: 'gpt-6-luna',
    });
    expect(model.modelId).toBe('gpt-6-luna');
    expect(providerOptions).toHaveProperty('openai.reasoningEffort', 'medium');
  });

  it('refuses a model it cannot route', () => {
    expect(() =>
      resolveDefaultJudge({ [JUDGE_MODEL_ENV]: 'grok-4.7' })
    ).toThrow(
      `${JUDGE_MODEL_ENV}=grok-4.7: expected a claude-* or gpt-* model id`
    );
  });
});
