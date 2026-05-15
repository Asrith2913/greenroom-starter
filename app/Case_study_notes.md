# Greenroom Case Study Notes

## Slice

I chose explainable standard Vs deal settlement.

The goal is to help Mariana settle a common guarantee-vs-percentage-of-net deal inside Greenroom instead of leaving for a spreadsheet at 2am.

## What changed

I added support for standard `dealType === "vs"` in the settlement engine.

The calculation now shows:

- Gross box office
- Ticketing/card fees
- Eligible expenses
- Expense cap treatment
- Net after fees and expenses
- Percentage-of-net payout
- Guarantee floor
- Winning side of the comparison
- Applied bonuses
- Risk warnings from deal notes

## What I intentionally cut

I did not support:

- Tier ratchets
- Door deals
- Walkout pots
- Vs-gross variants
- AI deal extraction
- Agent portal workflows
- Receipt upload/provenance

Those are real problems, but solving them here would make the prototype too broad. I focused on the standard Vs path because it is the smallest slice that gets Greenroom back into the settlement conversation.

## Validation plan

I would validate this by replaying historical Vs deals and comparing calculated results to actual logged settlements.

Then I would test the worksheet with Mariana and ask whether she would feel comfortable showing it directly to a tour manager during settlement.

The success metric is not only math correctness. It is whether the settlement explanation reduces spreadsheet fallback and avoids avoidable disputes.