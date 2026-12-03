# evidence/

Records of real runs: transaction hashes with explorer links, the public parts of zkTLS records, and saved command output. No payment header values, no private keys, no order values.

The demo launchers write one JSON file per run here: the verdict of each call (Router checks, local decryption result, settlement references, the three amounts, the non-claims) and the budget summary. A file named `synthetic-*` comes from a run with the lab fixture CA and no funds; `testnet-*` from a run with public PKI on Base Sepolia.

Empty until the first run.
