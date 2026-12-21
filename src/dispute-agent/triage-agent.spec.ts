import Anthropic from '@anthropic-ai/sdk';
import { MAX_TURNS, TriageAgent, TriageRecommendation } from './triage-agent';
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
    { record_id: 'ord_1', record_type: 'order', fact: 'Delivered on Dec 2' },
  ],
  draft_response: 'The order was delivered with tracking.',
};
const finalAnswer = reply('end_turn', [
  { type: 'text', text: JSON.stringify(ANSWER) },
]);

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

  const run = jest.fn((name: string) => Promise.resolve(`{"from":"${name}"}`));
  const tools = { run } as unknown as TriageTools;

  return { agent: new TriageAgent(tools, client), create, run, sent };
}

describe('TriageAgent loop', () => {
  it('runs the requested tool, sends the result back, and returns the answer', async () => {
    const { agent, run, sent } = setup([
      reply('tool_use', [toolUse('toolu_1', 'get_payment')]),
      finalAnswer,
    ]);

    await expect(agent.triage('pay_1')).resolves.toEqual(ANSWER);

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
            content: '{"from":"get_payment"}',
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

    await expect(agent.triage('pay_1')).resolves.toEqual(ANSWER);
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
