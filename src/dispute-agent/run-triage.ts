/**
 * Runs the dispute-triage agent once against the real Claude API.
 *
 *   npm run triage:demo
 *
 * Seeds one disputed payment in the dev database (a delivered order, disputed
 * as "product_not_received"), runs the agent on it, and prints each tool call,
 * each turn's token usage, and the recommendation. Costs real money per run.
 */
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'crypto';
import { createDb } from '../database/create-db';
import { LedgerService } from '../ledger/ledger.service';
import { PaymentsService } from '../payments/payments.service';
import { TriageAgent } from './triage-agent';
import { TriageTools } from './triage-tools';

/** Claude Opus 5.5 list prices, dollars per million tokens. */
const INPUT_PRICE = 4;
const OUTPUT_PRICE = 20;

/** TriageTools that prints each call, so the loop is visible. */
class LoggingTools extends TriageTools {
  async run(name: string, input: { payment_id: string }): Promise<string> {
    const result = await super.run(name, input);
    console.log(
      `  tool  ${name}(${input.payment_id}) -> ${result.length} chars`,
    );
    return result;
  }
}

async function main() {
  const db = createDb(process.env.DATABASE_URL!);
  const payments = new PaymentsService(db, new LedgerService(db));

  // 1. Seed a dispute the agent should contest: the order was delivered.
  const payment = await payments.create({
    customerId: `cus_demo_${randomUUID().slice(0, 8)}`,
    merchantId: 'demo_store',
    amount: 8999n,
    fee: 290n,
  });
  await payments.markSucceeded(payment.id);
  const order = await db
    .insertInto('orders')
    .values({
      payment_id: payment.id,
      carrier: 'UPS',
      tracking_number: '1Z999AA10123456784',
      shipped_at: new Date(Date.now() - 6 * 86_400_000),
      delivered_at: new Date(Date.now() - 3 * 86_400_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await payments.openDispute(payment.id, {
    disputeId: `dp_demo_${randomUUID().slice(0, 8)}`,
    reason: 'product_not_received',
    amount: 8999n,
  });
  console.log(`seeded payment ${payment.id} (order ${order.id})\n`);

  // 2. A real client, wrapped to print each turn's stop reason and tokens.
  const real = new Anthropic(); // uses the `ant auth login` sign-in
  let inputTokens = 0;
  let outputTokens = 0;
  const client = {
    beta: {
      messages: {
        create: async (
          params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
        ) => {
          const response = await real.beta.messages.create(params);
          inputTokens += response.usage.input_tokens;
          outputTokens += response.usage.output_tokens;
          console.log(
            `turn  stop_reason=${response.stop_reason} ` +
              `in=${response.usage.input_tokens} out=${response.usage.output_tokens}`,
          );
          return response;
        },
      },
    },
  } as unknown as Anthropic;

  // 3. Run the agent.
  const agent = new TriageAgent(new LoggingTools(db), client);
  try {
    const result = await agent.triage(payment.id);
    console.log('\nrecommendation:');
    console.log(JSON.stringify(result, null, 2));
  } finally {
    const cost =
      (inputTokens * INPUT_PRICE + outputTokens * OUTPUT_PRICE) / 1_000_000;
    console.log(
      `\ntokens: ${inputTokens} in, ${outputTokens} out, about $${cost.toFixed(3)}`,
    );
    await db.destroy();
  }
}

void main();
