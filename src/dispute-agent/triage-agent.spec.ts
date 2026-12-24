import Anthropic from '@anthropic-ai/sdk';
import {
  Evidence,
  MAX_TURNS,
  TriageAgent,
  TriageRecommendation,
} from './triage-agent';
import { TriageTools } from './triage-tools';

/**
 * The agent loop with a fake Claude and fake tools: no API calls, no database.
 * Each test scripts Claude's replies, then checks what the loop did with them.
 */

type Block = Record<string, unknown>;
type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const reply = (stop_reason: string, content: Block[]) => ({
  role: 'assistant',
  stop_reason,
  content,
});
const toolUse = (id: string, name: string, payment_id = 'pay_1') => ({
  type: 'tool_use',
  id,
  name,
  input: { payment_id },
});

const ANSWER: TriageRecommendation = {
  recommendation: 'contest',
  confidence: 'high',
  evidence: [
    {
      record_id: 'pay_1',
      record_type: 'payment',
      fact: 'Paid $100, not refunded',
    },
  ],
  draft_response: 'The order was delivered with tracking.',
};
const answerWith = (answer: TriageRecommendation) =>
  reply('end_turn', [{ type: 'text', text: JSON.stringify(answer) }]);
const finalAnswer = answerWith(ANSWER);

/** What each fake tool returns: rows with the ids the agent may cite. */
const FAKE_RESULTS: Record<string, string> = {
  get_payment: '{"id":"pay_1","amount":"10000"}',
  get_orders: '[{"id":"ord_1","carrier":"UPS"}]',
  get_ledger_entries: '[{"id":"101"},{"id":"102"}]',
  get_customer_history: '[]',
};

/**
 * Builds an agent whose Claude plays back `replies` in order. `sent` records
 * the messages of each call as they were at that moment (the loop keeps
 * adding to the same array, so it's copied).
 */
function setup(replies: unknown[]) {
  const sent: Params['messages'][] = [];
  const create = jest.fn((params: Params) => {
    sent.push(structuredClone(params.messages));
    const next = replies.shift();
    if (!next) throw new Error('test script ran out of replies');
    return Promise.resolve(next);
  });
  const client = { beta: { messages: { create } } } as unknown as Anthropic;

  const run = jest.fn((name: string) => Promise.resolve(FAKE_RESULTS[name]));
  const tools = { run } as unknown as TriageTools;

  return { agent: new TriageAgent(tools, client), create, run, sent };
}

describe('TriageAgent loop', () => {
  it('runs the requested tool, sends the result back, and returns the answer', async () => {
    const { agent, run, sent } = setup([
      reply('tool_use', [toolUse('toolu_1', 'get_payment')]),
      finalAnswer,
    ]);

    await expect(agent.triage('pay_1')).resolves.toEqual({
      recommendation: ANSWER,
      needs_manual_review: false,
      dropped_evidence: [],
    });

    expect(run).toHaveBeenCalledWith('get_payment', { payment_id: 'pay_1' });
    // Turn 2 sent the task, Claude's request, then the result for that request.
    expect(sent[1]).toEqual([
      { role: 'user', content: 'Triage the dispute on payment pay_1' },
      { role: 'assistant', content: [toolUse('toolu_1', 'get_payment')] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: FAKE_RESULTS.get_payment,
          },
        ],
      },
    ]);
  });

  it('answers two tool requests from one reply in one message', async () => {
    const { agent, run, sent } = setup([
      reply('tool_use', [
        { type: 'thinking', thinking: '', signature: 'sig' },
        toolUse('toolu_1', 'get_orders'),
        toolUse('toolu_2', 'get_customer_history'),
      ]),
      finalAnswer,
    ]);

    await agent.triage('pay_1');

    expect(run).toHaveBeenCalledTimes(2);
    const results = sent[1][2].content as unknown as Block[];
    expect(results.map((r) => r.tool_use_id)).toEqual(['toolu_1', 'toolu_2']);
    // Claude's reply goes back whole, thinking block included.
    expect((sent[1][1].content as unknown as Block[])[0].type).toBe('thinking');
  });

  it('ignores a text block in a tool_use reply (it is not the answer)', async () => {
    const { agent } = setup([
      reply('tool_use', [
        { type: 'text', text: 'Let me check the payment first.' },
        toolUse('toolu_1', 'get_payment'),
      ]),
      finalAnswer,
    ]);

    const result = await agent.triage('pay_1');
    expect(result.recommendation).toEqual(ANSWER);
  });

  it.each(['refusal', 'max_tokens'])(
    'stops with an error on %s, without running tools',
    async (stopReason) => {
      const { agent, run } = setup([
        reply(stopReason, [toolUse('toolu_1', 'get_payment')]),
      ]);

      await expect(agent.triage('pay_1')).rejects.toThrow(
        `agent stopped with ${stopReason}`,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('throws on end_turn with no text block', async () => {
    const { agent } = setup([reply('end_turn', [])]);

    await expect(agent.triage('pay_1')).rejects.toThrow(
      'end_turn without a text block',
    );
  });

  it(`gives up after ${MAX_TURNS} turns`, async () => {
    const forever = Array.from({ length: MAX_TURNS + 5 }, (_, i) =>
      reply('tool_use', [toolUse(`toolu_${i}`, 'get_payment')]),
    );
    const { agent, create } = setup(forever);

    await expect(agent.triage('pay_1')).rejects.toThrow(
      `no recommendation after ${MAX_TURNS} turns`,
    );
    expect(create).toHaveBeenCalledTimes(MAX_TURNS);
  });
});

describe('TriageAgent citation check', () => {
  const fact = 'some fact';
  const cite = (
    record_type: Evidence['record_type'],
    record_id: string,
  ): Evidence => ({ record_type, record_id, fact });

  /** Claude looks up the payment and orders, then answers citing `evidence`. */
  const run = (evidence: Evidence[]) => {
    const { agent } = setup([
      reply('tool_use', [toolUse('toolu_1', 'get_payment')]),
      reply('tool_use', [toolUse('toolu_2', 'get_orders')]),
      answerWith({ ...ANSWER, evidence }),
    ]);
    return agent.triage('pay_1');
  };

  it('keeps citations of records the tools returned, across turns', async () => {
    const evidence = [cite('payment', 'pay_1'), cite('order', 'ord_1')];

    const result = await run(evidence);

    expect(result.recommendation.evidence).toEqual(evidence);
    expect(result.needs_manual_review).toBe(false);
    expect(result.dropped_evidence).toEqual([]);
  });

  it('drops a made-up id and flags for review', async () => {
    const made_up = cite('order', 'ord_999');

    const result = await run([cite('order', 'ord_1'), made_up]);

    expect(result.recommendation.evidence).toEqual([cite('order', 'ord_1')]);
    expect(result.dropped_evidence).toEqual([made_up]);
    expect(result.needs_manual_review).toBe(true);
  });

  it('drops a real id with the wrong type (the bug from the first demo run)', async () => {
    const mislabelled = cite('ledger_entry', 'pay_1');

    const result = await run([cite('payment', 'pay_1'), mislabelled]);

    expect(result.dropped_evidence).toEqual([mislabelled]);
    expect(result.needs_manual_review).toBe(true);
  });

  it('flags for review when no evidence is left', async () => {
    const result = await run([cite('order', 'ord_999')]);

    expect(result.recommendation.evidence).toEqual([]);
    expect(result.needs_manual_review).toBe(true);
  });

  it('flags for review when Claude cites nothing at all', async () => {
    const result = await run([]);

    expect(result.needs_manual_review).toBe(true);
  });
});
