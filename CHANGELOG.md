# Changelog

## 0.1.3

- Failed calls give their cap room back. A signed payment still counts the moment Pass signs it. Once its signature has expired, Pass asks USDG on Robinhood Chain `authorizationState(payer, nonce)`:
  - `false`: the authorization was never used and can no longer be. The ledger marks it `released` and it stops counting toward `perDay` and `perMerchant`.
  - `true`: the ledger marks it `settled`.
- The check runs before each `call` and on `spend` / `tolla_spend` / `tolla_wallet`, only for expired payments of the last 24 hours, each one once. It waits 60 seconds past expiry so a last-second settlement lands first.
- It fails closed: if the chain cannot be read, nothing is released.
- Signed ledger lines now record `validBefore`. Older lines are treated as valid for the longest window (5 minutes) plus 60 seconds.
- Four new tests against a mock RPC: released, settled, unexpired left alone, RPC down releases nothing.

## 0.1.2

- A 402 offer is now checked before Pass reads it. Pass refuses, and signs nothing, when:
  - the `PAYMENT-REQUIRED` header is not strict base64 JSON (or is over 16 KB) and the body holds no valid offer
  - the offer says `x402Version` other than 2
  - `accepts` is empty or has more than 32 entries
  - a requirement asks for an amount of 0 or pays to the zero address
- Seven new end-to-end tests cover these cases against the mock merchant.

## 0.1.1

- First public release: CLI and MCP stdio server, spend caps checked before signing, encrypted local key.
