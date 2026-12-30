import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { sql } from "ponder";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { candidateDiscreteOrder, conditionalOrderGenerator, discreteOrder } from "../../ponder.schema";
import { ORDERBOOK_API_URLS } from "../../src/data";
import { ponder } from "../__mocks__/ponder-registry";
import "../../src/application/handlers/block/candidateConfirmer";

const handler = ponder.on.mock.calls.find(([name]) => name === "CandidateConfirmer:block")![1];
const client = new PGlite();
const db = drizzle(client, { casing: "snake_case" });
const CHAIN_ID = 43114;
const NOW = 1000;
const owner = (id: string) => `0x${id.repeat(40)}`;

// Fake orderbook. The account endpoint knows order "a" as fulfilled.
let byUids: { status: number; body: unknown };
let accountReads: string[];
const server = createServer((req, res) => {
  const account = req.url!.match(/\/account\/(0x\w+)\/orders/)?.[1];
  if (account) accountReads.push(account);
  const { status, body } = account
    ? { status: 200, body: account === owner("a") ? [{ uid: "a", status: "fulfilled", executedSellAmount: "1", executedBuyAmount: "2", executedFee: "0" }] : [] }
    : byUids;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
});

beforeAll(async () => {
  const dialect = new PgDialect({ casing: "snake_case" });
  for (const table of [conditionalOrderGenerator, candidateDiscreteOrder, discreteOrder]) {
    const { name, columns, primaryKeys } = getTableConfig(table);
    const definitions = columns.map((column) =>
      `${dialect.sqlToQuery(sql`${column}`).sql.split(".").at(-1)} ${column.columnType === "PgEnumColumn" ? "text" : column.getSQLType()}`,
    );
    definitions.push(`primary key (${primaryKeys[0]!.columns.map((c) => `"${c.name}"`).join(", ")})`);
    await client.exec(`create table "${name}" (${definitions.join(", ")})`);
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ORDERBOOK_API_URLS[CHAIN_ID] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await client.exec("truncate conditional_order_generator, candidate_discrete_order, discrete_order");
  accountReads = [];
  // "a" and "b" have expired. The handler only gets to them while another candidate is still valid.
  for (const [id, validTo] of [["a", NOW - 1], ["b", NOW - 1], ["c", NOW + 1]] as const) {
    await client.query(`insert into conditional_order_generator
      (event_id, chain_id, owner, order_type, order_status, updated_at_block) values ($1, $2, $3, 'StopLoss', 'Active', 1)`,
      [id, CHAIN_ID, owner(id)]);
    await client.query(`insert into candidate_discrete_order
      (order_uid, chain_id, conditional_order_generator_id, sell_amount, buy_amount, fee_amount, valid_to, creation_date)
      values ($1, $2, $1, '1', '2', '0', $3, 1)`, [id, CHAIN_ID, validTo]);
  }
});

afterAll(async () => {
  server.close();
  await client.close();
});

async function run() {
  await handler({
    event: { block: { number: 100n, timestamp: BigInt(NOW) } },
    context: { chain: { id: CHAIN_ID }, db: { sql: db } },
  });
  return (await client.query("select order_uid, status from discrete_order order by order_uid")).rows;
}

it("looks up the owner's account only for expired orders the API returned an error for", async () => {
  byUids = { status: 200, body: [{ error: { uid: "a", description: "Internal server error" } }] };
  expect(await run()).toEqual([
    { order_uid: "a", status: "fulfilled" },
    { order_uid: "b", status: "expired" },
  ]);
  expect(accountReads).toEqual([owner("a")]);
});

it("looks up the owner's account for every expired order when the request fails", async () => {
  byUids = { status: 400, body: {} };
  expect(await run()).toEqual([
    { order_uid: "a", status: "fulfilled" },
    { order_uid: "b", status: "expired" },
  ]);
  expect(accountReads).toEqual([owner("a"), owner("b")]);
});
