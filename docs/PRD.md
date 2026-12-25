# PRODUCT / GAME REQUIREMENTS DOCUMENT (PRD / GDD)
- **Version:** `v1.4`
- **Status:** `DRAFT`

## 1. Overview & Core Objectives
[Define product vision, core gameplay/user loop, and measurable success criteria.]

## 2. Functional Requirements
- **FR-01:** [Core feature specification]

## 3. Non-Functional Requirements (NFRs) & Assets
- **Performance / Bundle Constraints:** [e.g., 60fps target, < 5MB asset budget]
- **Security & Privacy:** [Auth, rate-limiting, input validation rules]
- **Required Assets:** [List sprites, backgrounds, videos, BGM and SFX, and who provides each]

## Template workflow
One Lead coordinates concurrent independent tickets, handles approvals and integrates verified work serially. Bound concurrency, respect dependencies and retain failed work. No UI or assets.

## Interactive Inbox
Users can approve, defer, reject or discuss a proposal, approve a rule or visual review, and see delivery and execution status. A verified Lead handles the work. Preserve offline decisions, avoid duplicates and show scheduler pauses and failures on the plugin Board. Require verification and a commit for applied changes.

## Model Ledger
Replace Usage with a dedicated Model Ledger tab. Preserve Board cooldowns. Compare roles, implementation and audit outcomes, time, token usage and reported costs with coverage, and inspect per-ticket attempts. Never treat missing cost as zero.

## Worker lifecycle
Check worker health after 60 seconds. Keep healthy workers active and confirm failed worker cleanup before switching providers.
