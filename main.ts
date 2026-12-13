// pump6h-sharpest-concentrated: entry point for the make.fun pump.fun paper replay.
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build, no install).
// All decisions live in strategy.ts; vendor/makefun-bot.ts is the kit's SDK shim, vendored
// byte for byte, and owns the stdin/stdout wire protocol (agent-fun/replay/v2).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, PARAMS } from './strategy.ts';

await runBot(createStrategy(PARAMS));
