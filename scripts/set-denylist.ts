// Attaches a PCL DENY_LIST_POLICY to PaymentRouter.pay on the deployed proxy.
// Calls to pay() from a denied sender are rejected by the chain before the
// contract runs. The addresses live in a PCL address list that the policy
// references by ID; the list is created once and reused.
//
// This REPLACES every policy on the proxy, including the KYC gate from
// kyc:setup. Passing an empty list removes all policies.
//
// Env:
//   MAROO_DENY           comma-separated addresses to deny (empty = allow all)
//   MAROO_FEE_CAP_OKRW   max total fees for this run (default 10)
import { marooPublicActions, marooWalletActions, policy, PolicySet } from "@maroo-chain/viem";
import { network } from "hardhat";
import { getAddress, isAddress, parseEther, toFunctionSelector } from "viem";

import { addressListChanges } from "../lib/address-list.js";
import { loadDeployment, saveDeployment } from "../lib/deployments.js";
import { assertMarooTestnet, FeeBudget } from "../lib/maroo.js";
import { MAROO_TESTNET } from "../lib/network.js";
import { sendGuarded } from "../lib/send.js";
import { runScript } from "../lib/run.js";

await runScript(async () => {
  const deny = (process.env.MAROO_DENY ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const a of deny) if (!isAddress(a)) throw new Error(`Invalid address in MAROO_DENY: ${a}`);

  const { viem } = await network.getOrCreate();
  const publicClient = (await viem.getPublicClient()).extend(marooPublicActions());
  const [base] = await viem.getWalletClients();
  const walletClient = base.extend(marooWalletActions());
  await assertMarooTestnet(publicClient);

  const deployment = loadDeployment(MAROO_TESTNET.chainId);
  if (!deployment) throw new Error("No deployment found. Run npm run deploy first.");

  const selector = toFunctionSelector("pay(address)");
  const ctx = {
    publicClient,
    walletClient: base,
    budget: new FeeBudget(parseEther(process.env.MAROO_FEE_CAP_OKRW ?? "10")),
  };

  if (deny.length) {
    const wanted = deny.map((a) => getAddress(a));

    // 1. Create the address list on first use. Whoever creates it is its admin.
    let listId: bigint;
    if (deployment.denyListId === undefined) {
      const receipt = await sendGuarded(ctx, {
        label: "create address list",
        ...walletClient.pcl.createAddressList.call(),
      });
      listId = walletClient.pcl.createAddressList.extractEvent(receipt.logs).args.listId;
      deployment.denyListId = listId.toString();
      saveDeployment(deployment);
    } else {
      listId = BigInt(deployment.denyListId);
    }

    // 2. Make its members match MAROO_DENY before the policy relies on it.
    const [current, page] = await publicClient.pcl.addressListMembers({
      listId,
      pageRequest: { key: "0x", offset: 0n, limit: 100n, countTotal: false, reverse: false },
    });
    if (page.nextKey !== "0x") throw new Error(`Address list ${listId} has over 100 members; this script does not page.`);
    const { add, remove } = addressListChanges(current, wanted);
    if (add.length || remove.length) {
      await sendGuarded(ctx, {
        label: `update address list ${listId} (+${add.length} -${remove.length})`,
        ...walletClient.pcl.updateAddressList.call({ listId, add, remove }),
      });
    }

    // 3. One root policy per selector; the deployer is the proxy's policy admin.
    await sendGuarded(ctx, {
      label: `denylist ${deny.length} address(es)`,
      ...walletClient.pcl.changeContractPolicies.call({
        contract: deployment.proxy,
        admin: base.account.address,
        policies: [policy.denyList({ listId, target: "From", selector })],
      }),
    });
  } else {
    // Clearing keeps the admin binding; it only removes the rules.
    await sendGuarded(ctx, {
      label: "clear policies",
      ...walletClient.pcl.removeContractPolicies.call({ contract: deployment.proxy }),
    });
  }

  const current = await publicClient.pcl.contractPolicies({ contract: deployment.proxy });
  console.log("Active contract policies:", JSON.stringify(current.policies.map(PolicySet.decode), (_k, v) =>
    typeof v === "bigint" ? v.toString() : v, 2));
});
