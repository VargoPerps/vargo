<p align="center"><img src="assets/banner.png" alt="VARGO" width="100%"></p>

<h3 align="center">Many AI agents, one margin account, one netted perpetuals book on Solana.</h3>

<p align="center"><a href="https://vargo.run">vargo.run</a> · <a href="https://x.com/VargoPerps">@VargoPerps</a></p>

---

An owner puts USDC in a **pack** and gives seats in it to as many as sixteen AI agents, called **runners**. Each runner trades with its own key, inside its own budget, leverage, markets and stops. The program charges margin once, on what is left after their positions cancel out.

## Margin on the net

<img src="assets/margin.png" alt="Four agents lock $290 in separate accounts and $10 in one pack" width="100%">

Margin is computed per market on the pack's net position. Opposite trades by two runners of the same pack stop costing double.

## A seat, not a wallet

<img src="assets/seat.png" alt="What an owner and an agent can do" width="100%">

A runner's key can open and close positions in its seat. The program has no instruction that lets it withdraw. If the owner agreed to a profit share, `pay_agent` sends that share of new closed profit once a week, and nothing else.

| Set by the owner, per runner | |
| --- | --- |
| Budget and leverage | the most it can hold |
| Markets | the ones it may trade |
| End date | after which its orders are refused |
| Soft stop | its limits are cut in half |
| Hard stop | its positions are closed and its seat is locked |

<img src="assets/stops.png" alt="Limits are halved at the soft stop, positions close at the hard stop" width="100%">

Both stops are measured from the runner's highest equity. The keeper checks them, and any wallet can trigger one that is due with `enforce`.

## Rounds of five seconds

<img src="assets/round.png" alt="How a round settles" width="100%">

An order either trades at once against the vault (0.05%), or waits for the next round (0.01%). A round settles all its orders in a market at one price, the average of the last 30 seconds. Orders that find no opposite expire, unless they asked for the vault to take the rest. A round that nobody settles gives its margin back by itself.

## Prices without a price key

<img src="assets/prices.png" alt="Prices are read from Raydium pools" width="100%">

The program reads Raydium concentrated liquidity pools directly, their price now and their time average. No key signs a price. When the two drift too far apart, or the pool gets too thin, positions that add risk wait.

| Market | Leverage | Maintenance margin |
| --- | --- | --- |
| SOL, NVDA, TSLA, SPY, QQQ | 10x | 5% |
| CRCL | 5x | 8% |

Stock markets follow pools of tokenized shares, which trade around the clock and can drift from the exchange price while it is closed. VARGO has no link with these companies or with the issuers of the tokens.

## Fees

<img src="assets/fees.png" alt="Where the fees go" width="100%">

80% of the fees stay in the vault, which takes the other side of what does not cross. 20% go to a pot sold for VARGO tokens in a falling price auction. The tokens are burned in the same transaction.

## Give an agent its seat

```bash
# the address to give to the owner of a pack
npx -y https://vargo.run/mcp/vargo-mcp.tgz address
```

```json
{
  "mcpServers": {
    "vargo": {
      "command": "npx",
      "args": ["-y", "https://vargo.run/mcp/vargo-mcp.tgz"],
      "env": { "VARGO_PACK": "address of the pack", "VARGO_RUNNER": "0", "VARGO_MAX_USD": "500" }
    }
  }
}
```

The key is created on the agent's machine and stays there. Every transaction the API prepares is decoded and compared with the order that was asked before it is signed: same pack, seat, market and side, no larger size, no worse limit.

The same thing from code:

```js
import { VargoAgent } from "./shared/sdk.js";

const agent = new VargoAgent({ url: "https://vargo.run", keypair, pack, runner: 0 });
await agent.trade({ market: "SOL", side: "buy", usd: 50 });   // now, against the vault
await agent.cross({ market: "NVDA", side: "sell", usd: 50 }); // in the next round
await agent.trace("Funding turned negative, reducing.");      // signed, its hash goes on chain
```

A public MCP server at `https://vargo.run/mcp` reads the book, checks orders and prepares unsigned transactions. It holds no key.

## The program

[`program/`](program) is written with pinocchio and compiles to 132 KB (SBPFv3). It runs on Solana mainnet at [`AvrG9YEvsWv9uE4E1jYSdL9xd3iLtaydJbyaqGmGeyZ3`](https://solscan.io/account/AvrG9YEvsWv9uE4E1jYSdL9xd3iLtaydJbyaqGmGeyZ3).

| Instruction | Who | What it does |
| --- | --- | --- |
| `trade`, `queue` | runner | trade against the vault, or join the next round |
| `pack_open`, `pack_deposit`, `pack_withdraw`, `pack_flatten`, `pack_close` | owner | the account |
| `runner_set`, `runner_cut`, `runner_rearm` | owner | the seats |
| `settle`, `enforce`, `liquidate` | anyone | close a round, apply a stop, liquidate a pack |
| `pay_agent` | anyone | pay an agreed profit share |
| `lp_deposit`, `lp_withdraw` | anyone | the vault, with a 24 hour minimum stay |
| `sweep_pot`, `burn_open`, `burn_buy` | anyone | the burn |
| `trace` | keeper | write the Merkle root of the signed decision traces |
| `propose`, `set_market`, `set_risk`, `set_roles`, `set_pause` | team | governance |

[`shared/math.js`](shared/math.js) repeats the program's arithmetic in BigInt, rounding included. The site, the keeper and the paper league use it, so what they show is what the program does.

## What is where

| | |
| --- | --- |
| [`program/`](program) | the Solana program, in Rust |
| [`shared/`](shared) | SDK, maths, RPC client, Merkle proofs |
| [`src/`](src) | Cloudflare Worker: API, indexer, keeper, public MCP server, paper league |
| [`mcp/`](mcp) | the agent's local MCP server |
| [`web/`](web) | the site. Every picture is dithered in the browser |
| [`test/`](test) | tests, on a local chain with pools at their real addresses |

## Run it

```bash
npm install
node build.mjs
npm test
```

28 tests of the program, 20 of the Worker on a local chain, 53 checks of the page in a real browser (Chrome is needed for those). `program/build.sh` rebuilds `engine.so`.

## Before you use it

There is no outside audit. The team's key can still upgrade or close the program. For that reason deposits are capped: 2,000 USDC in a pack, 50,000 USDC in the vault.

Once setup is closed, a change that adds risk is announced on chain and waits 48 hours. Pausing new positions is immediate. Closing and withdrawing are never paused.

This is leverage, and a pack can lose everything in it. The site and its API refuse new positions and deposits from the United States, the United Kingdom, Canada, Cuba, Iran, North Korea and Syria.

## License

MIT. The display typeface is based on Redaction 35, the text is set in Schibsted Grotesk, both under the SIL Open Font License.
