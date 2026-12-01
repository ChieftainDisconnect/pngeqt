// Worker entry point for runPortfolioBacktestInWorker.
//
// A backtest is CPU-bound and fully synchronous once it starts. One worker per
// window keeps folds parallel.

import { parentPort, workerData } from "node:worker_threads";
import { runPortfolioBacktest } from "./portfolio-backtest.mjs";

const { context, options } = workerData;
parentPort.postMessage(await runPortfolioBacktest(context, options));
