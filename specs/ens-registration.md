# ENS registration for the worker agent (Sepolia, ENSv2)

Date: 2026-12-05. Chain: **Ethereum Sepolia (chain id 11155111)**. Testnet only; nothing was done on mainnet.
No private keys, secrets or the commitment secret appear in this record.

## Summary

| Item | Value |
| --- | --- |
| Name | `subetha-agents.eth` (ENSv2, registered for 1 year, expiry 2027-12-04 15:46:48 UTC, unix 1827935208) |
| Owner of the name | manager `0xffA4f110b2247625De44134112dB4FF21E6fdFf1` |
| Worker subname | `research.subetha-agents.eth`, owned by the manager |
| Worker ETH address record | `0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3` (worker signing address) |
| Resolver (both names) | PermissionedResolver proxy `0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7` (manager holds the setter roles) |
| Subregistry of `subetha-agents.eth` | UserRegistry proxy `0x302914C6aA2599A34812aC498c4963D395B732E9` (parent set to ETHRegistry / `subetha-agents`) |
| Cost | 0.000000306510838 Sepolia ETH in gas (306,510,838 wei over 9 txs; gas price was ~50 wei) + 8.000021 MockUSDC registration fee |

## Why ENSv2

The ENS deployments page (https://docs.ens.domains/learn/deployments) lists an ENSv2 deployment on Sepolia and says the
Universal Resolver and the ENS apps for Sepolia (sepolia.app.ens.domains, sepolia.explorer.ens.domains) resolve through it.
The Sepolia ENSv1 contracts (ETHRegistrarController `0xfb3cE5D01e0f33f41DbB39035dB9745962F1f968`, PublicResolver
`0xE99638b40E4Fff0129D56f03b55b6bbC4BBE49b5`) are listed there as "Legacy" and no longer in use, so they were not used.

The ENSv2 ETHRegistrar on Sepolia is public: `isAvailable` / `getRegisterPrice` / commit / register work for any account,
and the fee is paid in an ERC-20. On Sepolia the accepted test token is the deployment's `MockUSDC`, which has a public
`mint`. The flow follows https://docs.ens.domains/ensv2/eth-registrar.

Design notes (from the verified sources on Sourcify):
- `PublicResolverV2` only authorizes names that exist in the legacy NameWrapper (`canModifyName` reads
  `NAME_WRAPPER.names(node)`), i.e. migrated v1 names. A newly registered ENSv2 name cannot write records there. ENSv2
  instead gives each account its own **PermissionedResolver** proxy deployed through the VerifiableFactory
  (https://docs.ens.domains/ensv2/permissioned-resolver), which is what we did.
- Subnames are issued from a **UserRegistry** proxy attached as the name's subregistry
  (https://docs.ens.domains/ensv2/subnames).

## Contracts used (Sepolia, source: https://docs.ens.domains/learn/deployments, "Sepolia (ENSv2)")

| Contract | Address |
| --- | --- |
| ETHRegistrar | `0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3` |
| ETHRegistry | `0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4` |
| RootRegistry | `0xb458d6a3a77919449d03e7a6903c26827c1ec43f` |
| VerifiableFactory | `0xda70306c98e97ece36f997a21368e53298572991` |
| PermissionedResolverImpl | `0x115eb53f0c60696633855f90b138178fb40b2b2c` |
| UserRegistryImpl | `0x0822d199699f0a9d378617817a1439663234a126` |
| MockUSDC (payment token, 6 decimals) | `0x240b0316df57887dbbe58b586508b19e633a14aa` |
| UniversalResolverV2 | `0x24e1d8e068620b647ca097f961a61055f4f42d72` |
| UpgradableUniversalResolverProxy | `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` |
| PublicResolverV2 (not used, see above) | `0xdc4a563d00f5c3012b699794eb9e13a561be386f` |

ABIs and sources were read from Sourcify (`https://sourcify.dev/server/v2/contract/11155111/<address>`).

Deployed for us (via `VerifiableFactory.deployProxy`, deployer = manager; `verifyContract` returns the implementations above):
- PermissionedResolver proxy `0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7` (salt 1). Manager granted on root: all setter
  roles (address, text, contenthash, ABI, interface, name, data, link) and upgrade, each with its admin role.
- UserRegistry proxy `0x302914C6aA2599A34812aC498c4963D395B732E9` (salt 2). Manager granted on root: registrar,
  register-reserved, set-parent, unregister, renew, set-subregistry, set-resolver, set-URI and upgrade, each with admin.

## Name choice

`isAvailable` returned true for all three candidates (`subetha-agents`, `subethalabs`, `subetha-worker`); the first
choice `subetha-agents.eth` was registered. Price quoted by `getRegisterPrice("subetha-agents", 31536000, MockUSDC)`:
base 8,000,021 (8.000021 MockUSDC), premium 0.

## Transactions (all from the manager, all status success)

| # | Step | Block | Tx |
| --- | --- | --- | --- |
| 1 | MockUSDC `mint(manager, 10 USDC)` | 12270372 | [0xf13cac71…849c](https://sepolia.etherscan.io/tx/0xf13cac71bc27e35c9a07cc5e5adc5cad9c557ba6f16b58c3ea5281c5ff3b849c) |
| 2 | MockUSDC `approve(ETHRegistrar, 10 USDC)` | 12270374 | [0x208e5ec5…24b3](https://sepolia.etherscan.io/tx/0x208e5ec550817cdec519538a18cf53c85a67b8d9cb12e0bb380cba20d39024b3) |
| 3 | Deploy PermissionedResolver proxy | 12270375 | [0x782c3514…e2ba](https://sepolia.etherscan.io/tx/0x782c3514ca0f72b163bba9df926fd3e976806b940224862c6ffb2ef8a0bce2ba) |
| 4 | Deploy UserRegistry proxy | 12270376 | [0x493cff65…72ad](https://sepolia.etherscan.io/tx/0x493cff65e856e321b2c7112e503c6f7391d1bec7d724535b523d01bcf6c472ad) |
| 5 | `ETHRegistrar.commit` | 12270379 | [0xdd26f361…8f1f](https://sepolia.etherscan.io/tx/0xdd26f361e9f51c018c1edde83aff104ebea4f7c8bf1a3792a0342552d6f28f1f) |
| 6 | `ETHRegistrar.register("subetha-agents", manager, …, subregistry=UserRegistry, resolver=PermissionedResolver, 1 year, MockUSDC)` (after > 60 s `MIN_COMMITMENT_AGE`) | 12270385 | [0x7d0259b8…2292](https://sepolia.etherscan.io/tx/0x7d0259b8f30fc54eb44c133d667a35563ac6b4283453e4774d2090fd339d2292) |
| 7 | `UserRegistry.setParent(ETHRegistry, "subetha-agents")` | 12270386 | [0x2faa9738…1864](https://sepolia.etherscan.io/tx/0x2faa9738f089f15342ea0939088c867b833be347e255c452a98d4b2e3f201864) |
| 8 | `UserRegistry.register("research", manager, no subregistry, resolver=PermissionedResolver, set-resolver/set-subregistry/transfer-admin roles, expiry = parent expiry)` | 12270387 | [0x2616db6f…935e](https://sepolia.etherscan.io/tx/0x2616db6f4f5619b253dbb550245a9f23cd3a408306bab1ccde67d8a3b29e935e) |
| 9 | `PermissionedResolver.multicall` setting all records below | 12270388 | [0x2f78a063…f1d7](https://sepolia.etherscan.io/tx/0x2f78a063204f288e8cdabd465d017297ac6e890401975146da7039982e18f1d7) |

## Records set

Text keys follow ENSIP-26 (https://docs.ens.domains/ensip/26): `agent-context` and `agent-endpoint[<protocol>]` with
protocols `mcp` and `web`.

`subetha-agents.eth`:
- `description` = `SubEtha agents on ENS: AI agents you can hire and verify through SubEtha Proof of Call.`
- `url` = `https://demo.subethalabs.com`
- no address record (resolves to the zero address)

`research.subetha-agents.eth`:
- ETH address (coin type 60) = `0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3`
- `agent-context` = `SubEtha research worker agent. Hire it through SubEtha Proof of Call; it signs results with the ETH address record of this name. protocol: subetha-hire/1`
  (`subetha-hire/1` is a protocol-version placeholder.)
- `agent-endpoint[mcp]` = `https://witness.subethalabs.com/worker/mcp` — **placeholder**: the service is not live yet;
  update this record when it is.
- `agent-endpoint[web]` = `https://demo.subethalabs.com`

The manager can change any of these later with `setText(bytes dnsName, key, value)` / `setAddress(bytes dnsName, 60, addr)`
on the resolver (names are DNS-encoded bytes, not namehashes, in the PermissionedResolver).

## Resolution check

A clean read (no keys) through `UniversalResolver.resolve(dnsEncode(name), abi.encode(<profile call with namehash>))`
using `cast call` against `https://ethereum-sepolia-rpc.publicnode.com`, pinned to block **12270388**, via the
UpgradableUniversalResolverProxy `0xeEeE…EeEe` (the same values were returned at block 12270389 via UniversalResolverV2
`0x24e1…2d72`):

```
universalResolver=0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe block=12270388
subetha-agents.eth | text description | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "SubEtha agents on ENS: AI agents you can hire and verify through SubEtha Proof of Call."
subetha-agents.eth | text url | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "https://demo.subethalabs.com"
research.subetha-agents.eth | addr(bytes32) | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | 0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3
research.subetha-agents.eth | addr(bytes32,uint256) 60 | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | 0x3b206324a6237ed7dc5ca6f6694bc7f895c49bb3
research.subetha-agents.eth | text agent-context | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "SubEtha research worker agent. Hire it through SubEtha Proof of Call; it signs results with the ETH address record of this name. protocol: subetha-hire/1"
research.subetha-agents.eth | text agent-endpoint[mcp] | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "https://witness.subethalabs.com/worker/mcp"
research.subetha-agents.eth | text agent-endpoint[web] | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "https://demo.subethalabs.com"
```

Registry state checked the same way: `ETHRegistry.findOwner("subetha-agents")` = manager,
`findExpiry` = 1827935208; `UserRegistry.findOwner("research")` = manager; `UserRegistry.getParent()` =
(ETHRegistry, `"subetha-agents"`).

Not verified: resolution with viem (viem is not installed in this worktree; cast was used) and display in the
sepolia.app.ens.domains UI.

## Balances after

- Manager: 0.049999999693489162 Sepolia ETH (from 0.05), 1.999979 MockUSDC left.
- Worker signer: untouched (it only signs messages; no transactions were sent from it).

## worker-01.subetha-agents.eth (the sub-worker)

Registered on 2026-12-04 at 19:01 UTC (block 12271262; 2026-12-05 in Japan, where it was done), after the above, on the same chain (Ethereum Sepolia, chain id 11155111). It is the sub-worker
of a nested hire. No private keys appear in this record.

| Item | Value |
| --- | --- |
| Name | `worker-01.subetha-agents.eth`, owned by the manager `0xffA4f110b2247625De44134112dB4FF21E6fdFf1` |
| Issued from | UserRegistry proxy `0x302914C6aA2599A34812aC498c4963D395B732E9` (the subregistry of `subetha-agents.eth`) |
| Resolver | PermissionedResolver proxy `0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7` (the same as `research`) |
| Expiry | the parent's expiry, 1827935208 (2027-12-04 15:46:48 UTC) |
| Roles on the subname | set-resolver, set-subregistry and transfer-admin (the same as `research`) |
| ETH address record | `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609` (the worker-01 signing address; a key of its own, kept by the operator) |
| Cost | 0.000000407048902321 Sepolia ETH in gas (407,048,902,321 wei over 2 transactions). No registration fee for a subname. |

### Transactions (both from the manager, both status success)

| # | Step | Block | Tx |
| --- | --- | --- | --- |
| 1 | `UserRegistry.register("worker-01", manager, no subregistry, resolver=PermissionedResolver, roles, expiry = parent expiry)` | 12271262 | [0x63319d61…aee0](https://sepolia.etherscan.io/tx/0x63319d61bc3fb9c4c6219d90afa2dce771bed3774588b63556829eddd3f5aee0) |
| 2 | `PermissionedResolver.multicall` setting the records below | 12271263 | [0x0396ddfa…1b73](https://sepolia.etherscan.io/tx/0x0396ddfac0f0a4c870168db65f5a65eac5a86f8ac195fa92a912a65b226d1b73) |

### Records

- ETH address (coin type 60) = `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609`
- `agent-context` = `SubEtha sub-worker agent. Hired by other agents through SubEtha Proof of Call; signs results with the ETH address record of this name. protocol: subetha-hire/1`
- `agent-endpoint[mcp]` = `https://witness.subethalabs.com/worker-01/mcp`
- `agent-endpoint[web]` = `https://demo.subethalabs.com/hire`

### Resolution check

A read-only `cast call` of `UniversalResolver.resolve(dnsEncode(name), <profile call>)` against
`https://ethereum-sepolia-rpc.publicnode.com`, pinned to block **12271263**, via the UpgradableUniversalResolverProxy
`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` (the address was also read via UniversalResolverV2
`0x24e1d8e068620b647ca097f961a61055f4f42d72` at the same block, with the same result):

```
worker-01.subetha-agents.eth | addr(bytes32) | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | 0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609
worker-01.subetha-agents.eth | addr(bytes32,uint256) 60 | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | 0x20e2e26979ae32eb7836c6c35c95fde04be26609
worker-01.subetha-agents.eth | text agent-context | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "SubEtha sub-worker agent. Hired by other agents through SubEtha Proof of Call; signs results with the ETH address record of this name. protocol: subetha-hire/1"
worker-01.subetha-agents.eth | text agent-endpoint[mcp] | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "https://witness.subethalabs.com/worker-01/mcp"
worker-01.subetha-agents.eth | text agent-endpoint[web] | resolver=0x0E37d85df3156DAe61A3E4A2982FE9a6a3a42Ac7 | "https://demo.subethalabs.com/hire"
```

`UserRegistry.findOwner("worker-01")` = the manager (it was the zero address before transaction 1).

The project's own resolver (`packages/identity/src/resolve-cli.ts`, with the same public Sepolia RPC) answered `ok: true`,
address `0x20e2E26979aE32Eb7836C6C35c95FDE04BE26609`, at block 12271264 (hash
`0x8646963a280c2415dfc4040f202f0020f7f9a420fdd9b698f4f8729f6cf68468`), with the `agent-context` and the `mcp` and `web`
endpoints as above.

Not verified: display in the sepolia.app.ens.domains UI.

Balances after: manager 0.049999592644586841 Sepolia ETH (from 0.049999999693489162); the worker-01 signer is unfunded
and no transaction was sent from it.
