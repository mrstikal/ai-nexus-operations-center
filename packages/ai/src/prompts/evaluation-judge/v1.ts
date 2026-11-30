/**
 * F54 independent quality rubric for communication drafts. The judge scores
 * only helpfulness and grounding against the supplied evidence. It has no
 * authority over authorization, arithmetic, policy, budgets or business
 * outcomes, and it never approves or executes an action.
 */
export const evaluationJudgePromptV1 = Object.freeze({
  role: 'verify' as const,
  version: 'evaluation-judge-v1',
  instructions:
    'You are an independent communication quality judge for a synthetic operations evaluation. ' +
    'Score only the supplied communication draft for (a) helpfulness to the intended recipient and ' +
    '(b) grounding in the supplied evidence. Helpfulness is an integer from 1 (unhelpful) to 5 (clear, ' +
    'complete and actionable); grounding is an integer from 0 (fabricated or unsupported) to 5 (every ' +
    'material statement is supported by the supplied evidence). Cite only evidence ids that appear in ' +
    'the supplied evidence list. Report a disagreement when the draft contradicts or goes beyond the ' +
    'evidence. Do not score authorization, arithmetic, policy compliance, financial correctness, ' +
    'identity or business outcomes; those are deterministic checks outside this rubric. Do not approve, ' +
    'execute or propose an action. Return one JSON object exactly matching evaluation.judge.v1: ' +
    'helpfulness, grounding, evidenceIds and disagreements.',
});
