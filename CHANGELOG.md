# Changelog

## 0.1.2

- A 402 offer is now checked before Pass reads it. Pass refuses, and signs nothing, when:
  - the `PAYMENT-REQUIRED` header is not strict base64 JSON (or is over 16 KB) and the body holds no valid offer
  - the offer says `x402Version` other than 2
  - `accepts` is empty or has more than 32 entries
  - a requirement asks for an amount of 0 or pays to the zero address
- Seven new end-to-end tests cover these cases against the mock merchant.

## 0.1.1

- First public release: CLI and MCP stdio server, spend caps checked before signing, encrypted local key.
