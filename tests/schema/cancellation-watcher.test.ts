import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { sql } from "ponder";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { conditionalOrderGenerator, discreteOrder } from "../../ponder.schema";
import { ponder } from "../__mocks__/ponder-registry";
import "../../src/application/handlers/block/cancellationWatcher";

const handler = ponder.on.mock.calls.find(([name]) => name === "CancellationWatcher:block")![1];
const client = new PGlite();
const db = drizzle(client, { casing: "snake_case" });
// Every swept generator reads as removed on-chain.
const multicall = vi.fn(async ({ contracts }) => contracts.map(() => ({ status: "success", result: false })));

beforeAll(async () => {
  const dialect = new PgDialect({ casing: "snake_case" });
  for (const table of [conditionalOrderGenerator, discreteOrder]) {
    const { name, columns } = getTableConfig(table);
    const definitions = columns.map((column) =>
      `${dialect.sqlToQuery(sql`${column}`).sql.split(".").at(-1)} ${column.columnType === "PgEnumColumn" ? "text" : column.getSQLType()}`,
    );
    await client.exec(`create table "${name}" (${definitions.join(", ")})`);
  }
});
afterAll(() => client.close());

async function seedTwap(id: string, partStatuses: string[]) {
  await client.query(`insert into conditional_order_generator
    (event_id, chain_id, owner, hash, order_type, order_status, all_candidates_known, next_check_block, last_check_block, updated_at_block)
    values ($1, 43114, '0x0000000000000000000000000000000000000001', $2, 'TWAP', 'Completed', true, 0, 0, 1)`,
    [id, `0x${"00".repeat(31)}0${id.length}`]);
  for (const [i, status] of partStatuses.entries()) {
    await client.query(`insert into discrete_order (order_uid, chain_id, conditional_order_generator_id, status)
      values ($1, 43114, $2, $3)`, [`${id}-${i}`, id, status]);
  }
}

// Regression: a TWAP removed while its last part was open. The cancel tx also
// invalidates that part, so OrderStatusTracker sees every part terminal and marks
// the TWAP Completed before the 100-block sweep can see the on-chain removal.
it("re-checks Completed TWAPs with a cancelled part and flips removed ones to Cancelled", async () => {
  await seedTwap("removed", ["fulfilled", "expired", "cancelled"]);
  await seedTwap("natural", ["fulfilled", "expired", "expired"]);

  await handler({
    event: { block: { number: 100n, timestamp: 1000n } },
    context: { chain: { id: 43114 }, db: { sql: db }, client: { multicall } },
  });

  expect(multicall.mock.calls[0]![0].contracts).toHaveLength(1);
  const { rows } = await client.query("select event_id, order_status from conditional_order_generator order by event_id");
  expect(rows).toEqual([
    { event_id: "natural", order_status: "Completed" },
    { event_id: "removed", order_status: "Cancelled" },
  ]);
});
