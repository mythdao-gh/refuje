/**
 * RAILGUN private-deployment glue for the refuje console (master plan T-2.4).
 * The generic engine + ephemeral-deployer plumbing lives in
 * @gkgo/contract-api/src/private-deploy.ts; this module keeps the console's
 * import surface small and re-exports what main.ts uses.
 */
export {
  PRIVATE_DEPLOY_FUND_AMOUNT,
  deployViaRailgun,
  isPrivacySupported,
  wethForChain,
} from "@gkgo/contract-api/src/private-deploy.ts";
