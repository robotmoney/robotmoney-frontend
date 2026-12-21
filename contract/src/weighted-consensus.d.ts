// Types for weighted-consensus.js (issue 1839, D104).

export declare const CONSENSUS_RULE_WEIGHTED: "reputation-weighted-v1";
export declare const CONSENSUS_RULE_PLAIN: "plain-mean-v1";
export type ConsensusRule = typeof CONSENSUS_RULE_WEIGHTED | typeof CONSENSUS_RULE_PLAIN;
export declare const SCORE_SCALE: 100000000;
export declare const REPUTATION_START_E8: 100000000;

export interface ShareEntry { bucket: string; weight: number }

export interface WeightedConsensusTake {
  member_id: string;
  confidence_e8: number;
  reputation_before_e8: number;
  take_weight_e8: number;
}

export interface WeightedConsensusJudge {
  judgement_id: number;
  member_id: string;
  /** False for a judge that sent no scores (accepted before the grace date): it adds no portfolio. */
  scored: boolean;
  takes: WeightedConsensusTake[];
  portfolio: ShareEntry[] | null;
}

export interface WeightedConsensusComputation {
  rule: ConsensusRule;
  judges: WeightedConsensusJudge[];
  /** The reputation-weighted result; null under plain-mean-v1 or when no judge has a portfolio. */
  result: ShareEntry[] | null;
  /** True when judges scored and every one's take weights sum to 0: the advice is forced to hold. */
  noPortfolio: boolean;
}

export declare function scoreToE8(value: number): number;
export declare function nextReputationE8(reputationE8: number, scoreE8: number): number;
export declare function takeWeightE8(confidenceE8: number, reputationBeforeE8: number): number;
export declare function reputationKey(judgeMemberId: string, analystMemberId: string): string;
export declare function foldReputation(
  history: readonly { judge_member_id: string; analyst_member_id: string; confidence_e8: number }[],
): Map<string, number>;
export declare function normalizedShares(value: unknown): ShareEntry[] | null;
export declare function computeWeightedConsensus(input: {
  takes: readonly { member_id: string; weights: unknown }[];
  judges: readonly { judgement_id: number; member_id: string; scores: readonly { member_id: string; confidence: number }[] | null }[];
  reputationBefore: (judgeMemberId: string, analystMemberId: string) => number;
}): WeightedConsensusComputation;
