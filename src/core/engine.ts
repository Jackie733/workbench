// Public domain-engine API. Implementation lives in ./engine/*; keep this facade stable
// so CLI, MCP, and HTTP callers import from one place.

export {
  getProjectStatus,
  initProject,
  updateProjectConfig,
} from "./engine/project.ts";
export {
  type RequirementArchiveInput,
  validateRequirementArchiveInput,
  setRequirementArchived,
  getRequirementArchivePreview,
} from "./engine/archive.ts";
export {
  type CorruptRequirementEntry,
  listRequirements,
  getRequirement,
  getRequirementState,
  getDesignHistoryVersion,
  getVerificationEvidence,
  getAgentRunDetail,
  listRequirementAgentRuns,
  getAgentRunTrace,
  getAgentRunContext,
  saveAgentRunContext,
  pruneProjectTraces,
} from "./engine/queries.ts";
export {
  setRequirementTier,
  createRequirement,
  addRequirementAttachments,
  removeRequirementAttachment,
} from "./engine/requirements.ts";
export {
  extractInlineCriteriaFromDesign,
  extractInlineDecisionsFromDesign,
  updateDesign,
  type DecisionSelectionInput,
  applyDecisionSelectionsToItems,
  propose,
  saveDecisionSelections,
  submitDecisionsAndRevise,
  approveDesign,
  revisePlan,
} from "./engine/design.ts";
export {
  isStrictAppendOnlyCriteriaUpdate,
  appendBugRegressionCriteria,
  updateSpec,
  setManualCriterionCheck,
} from "./engine/criteria.ts";
export {
  setRequirementNeedsHuman,
  authorizeFastTrack,
  type SpawnSubRequirementItem,
  extractSpawnCandidatesFromRequirement,
  spawnSubRequirements,
  requestChanges,
  cancelRequirement,
  completeParentRequirement,
  reopenRequirement,
  saveHandoffMarkdown,
  syncRequirementBaseline,
  prepareRequirementForConflictSync,
} from "./engine/lifecycle.ts";
export {
  recordVerification,
  isUiRelatedRequirement,
  recordScreenshotBatch,
  getRequirementDiff,
  acceptRequirement,
} from "./engine/verification.ts";
export {
  buildSuggestedCommitMessage,
  recordLocalDelivery,
  recordDeliverySettlement,
  reconcileRequirementDelivery,
  type DeliveryCommandDeps,
  getRequirementDeliveryPreview,
  deliverRequirement,
  linkRequirementGitHubIssue,
  recordRequirementGitHubSync,
} from "./engine/delivery.ts";
export {
  addDiscussion,
  resolveDiscussions,
  deleteDiscussion,
} from "./engine/discussions.ts";
export {
  startAgentRun,
  startAgentRunWithReservation,
  finishAgentRun,
  recordReviewReport,
  recordDesignReviewReport,
  reserveRequirementProviderDispatch,
  updateRequirementProviderSession,
} from "./engine/runs.ts";
