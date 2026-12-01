export type MarketFilter = "none" | "trend" | "trend_volatility";
export type RiskOffAction = "block_entries" | "exit_next_open";
export declare const FILTERS: MarketFilter[];
export declare const ACTIONS: RiskOffAction[];
export declare function validateOptions(marketFilter: MarketFilter, riskOffAction: RiskOffAction): void;
export declare function percentile(values: number[], fraction: number): number;
export declare function regimeStates(series: Array<{ date: string; close: number }>, marketFilter?: MarketFilter): Map<string, boolean> | null;
