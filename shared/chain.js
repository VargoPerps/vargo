// Solana mainnet. Every price comes from a Raydium concentrated liquidity pool against USDC, read on chain by the program.
// The deploy script checks each pool (program, mints, observation account, liquidity) before listing it.
export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
export const EXPLORER = "https://solscan.io";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const CLMM = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

const crypto = { stock: false, depth: 10_000_000, cap: 100_000, oiCap: 1_000_000, lev: 1000, mmr: 500, taker: 5, cross: 1, funding: 100, band: 100, twap: 60 };
const stock = { stock: true, depth: 4_000_000, cap: 50_000, oiCap: 500_000, lev: 1000, mmr: 500, taker: 5, cross: 1, funding: 100, band: 150, twap: 120 };
/** Markets listed at launch. depth, cap and oiCap in USDC. lev x100. Fees, funding (a day, at the cap) and band in basis points. twap in seconds. */
export const MARKETS = [
  { symbol: "SOL", name: "Solana", pool: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv", ...crypto },
  { symbol: "NVDA", name: "NVIDIA", pool: "49iMatQtoyabsYAQc8GafVq6aeBFVDxSRH44oiatyyw6", ...stock },
  { symbol: "TSLA", name: "Tesla", pool: "8aDaBQkTrS6HVMjyc6EZebgdiaXhLYGriDWKWWp1NpFF", ...stock },
  { symbol: "SPY", name: "S&P 500", pool: "6truu3rZuiB9rKQg4VYC3Dt3QwV7DgwGqXrYUcrvnDDE", ...stock },
  { symbol: "QQQ", name: "Nasdaq 100", pool: "GMjGLWzvK75LPetrgAmdeXnvxc4fUuQPwJxeQqTDU1aG", ...stock },
  { symbol: "CRCL", name: "Circle", pool: "GYqHjuDzTiw7i52Xv1qohDE6eJr6eSZpsrBVikGZyaFV", ...stock, lev: 500, mmr: 800 },
];
export const HOLD = 86400; // a deposit in the vault stays a day at least
