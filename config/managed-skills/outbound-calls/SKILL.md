---
name: "outbound-calls"
description: "When placing a live outbound phone call to an external phone number with place_phone_call, read before placing the call."
---
# Outbound phone calls

Use `place_phone_call` only when the user explicitly asks you to place a phone call to a concrete E.164 number (for example `+14155550142`).

- Declare the honest `purpose` (`ask_for_information`, `arrange_or_follow_up`, `pass_on_a_message`, or `sell_or_promote`). Calls whose purpose is to sell, pitch, promote, or solicit interest in a product, service, investment, or opportunity are never placed — do not reframe a promotional script under another purpose.
- Keep `instructions` concise (up to 320 characters) and self-contained: state clearly what the voice agent should ask or pass on to whoever answers, remembering the user who requested the call is not on the line.
- Placing the call only hands the number to the telephony provider (gated by user approval when required). Never claim the call has connected, is ringing, or was answered until a watched call completion reports the actual outcome.
