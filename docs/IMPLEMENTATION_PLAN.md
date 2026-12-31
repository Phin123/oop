# Oop: implementation plan

The order follows PRD section 18, with one change: a thin end-to-end test on a real iPhone comes early. The largest risks (Share Extension behaviour, background upload, push delivery) cannot be tested on a server.

## Decisions needed

Work can start on the defaults. Decision 1 becomes expensive to change at Phase 2, and decision 3 before launch.

| # | Question | Default | Why it matters |
|---|---|---|---|
| 1 | What is the final product name and app identifier? | "Oop" as a working name | The identifier cannot change after App Store release |
| 2 | Is the first dashboard in the mobile app or on the web? | Mobile app; web after Android | Building both at once delays testing the core idea |
| 3 | Which countries launch first? | None assumed | Privacy law, store listings, language |
| 4 | Is a shared limit of 12 notifications a day right? | 12, adjustable by the user | Strongest influence on whether people keep notifications on |
| 5 | After a one-time reminder passes, keep reminding daily? | Yes | PRD 10.2 and 25.10 conflict |
| 6 | How long are deleted items recoverable? | 30 days | Goes in the privacy policy |

## What we need from you

| Item | Needed for |
|---|---|
| A Git repository you own | Now |
| Supabase projects: development and production | Phase 1 |
| A container host for the API and worker | Phase 1 |
| OpenAI and Firecrawl API keys, stored as server secrets | Phase 1 |
| Apple Developer Program membership, a Mac with Xcode, an iPhone | Phase 2 |
| Firebase project, Google Play developer account, an Android phone | Phase 4 |

Register all accounts in your name or your company's, not a developer's.

## Phase 1: backend (Milestones 2 and 3)

**Status: built and tested. Not yet deployed, and not yet tried with live AI.**

| Step | Built | Evidence |
|---|---|---|
| 1.1 | Automated checks (`.github/workflows/ci.yml`) | Ready; runs once the code is in GitHub |
| 1.2 | Sign-in, devices, preferences | 16 routes return 404 for another user's data |
| 1.3 | Capture of links, text, images, PDF, Word | Ten simultaneous repeats give one item; 25 MB accepted, one byte more refused |
| 1.4 | Items, intentions, tasks, search | Found by title, source, intention, task, organisation, category |
| 1.5 | Reminder calculation | Clock changes, midnight quiet hours, snooze, plus 20,000 random combinations |
| 1.6 | Reminder worker with a stand-in sender | 24 workers, some stopped mid-send: 60 reminders, each recorded once |
| 1.7 | Page reading, text extraction, OCR route | Internal addresses refused in 9 spellings and by redirect; blocked pages reported |
| 1.8 | AI descriptions and task ideas | Tested against a stand-in. **To do: run `npm run evaluate-ai` with a real key, and add about 30 real examples to the 12 written ones** |
| 1.9 | API contract, deployment guide, container image | Image builds. **To do: deploy to staging** |

All of it also runs end to end against real Supabase PostgreSQL, Auth and Storage (`npm run test:supabase`).

**Remaining demonstration:** send a link, a screenshot and a PDF to staging; watch each gain a description and a reminder fall due.

## Phase 2: iOS capture (Milestone 4)

| Step | Build | Proof |
|---|---|---|
| 2.1 | Thin slice: minimal app, Share Extension and one real push | Share from Safari on an iPhone and receive a push |
| 2.2 | Local-first capture and background upload | Share in flight mode, close everything, reconnect: item arrives once |
| 2.3 | Quick and Detailed capture | Quick capture takes two taps after choosing Oop |
| 2.4 | All content types | Works from Safari, Chrome, LinkedIn, WhatsApp, Photos and Files, or the limit is documented |
| 2.5 | Setup: sign-in, AI permission, notifications, pinning Oop | Refusing AI or notifications still leaves a working app |
| 2.6 | App Intent and Shortcut | Uses the same capture code |

**Demonstration:** a TestFlight build in your hands.

## Phase 3: reminders and tasks (Milestones 5 and 6)

Notification actions, snooze picker, dashboard sections, search and filters, item detail showing the four kinds of information separately, preferences, account deletion.

**Demonstration:** save a job, get reminded, snooze, complete a task (reminders continue), mark the item done (reminders stop).

**Then pause for a small trial.** Give the iOS build to 10 to 20 people for two weeks before starting Android. Ask one question: do they return to what they saved? Android then copies something known to work.

## Phase 4: Android (Milestone 7)

Share target, capture form, background upload, notifications with actions, dashboard, home-screen shortcut. Test on at least one Pixel and one Samsung phone, plus a brand common in your launch market.

**Demonstration:** the Phase 3 script on Android, plus one account on both phones staying in step.

## Phase 5: production readiness (Milestone 8)

Independent security review, load test, restore a backup, week-long reminder test on real phones, accessibility check, store listings, privacy policy, handover documents. Every criterion below needs recorded evidence.

## Where each acceptance criterion is proved

| PRD 19 area | Automated | Real phone |
|---|---|---|
| 19.1 Capture | 1.3 | 2.2 to 2.4, Phase 4 |
| 19.2 AI | 1.7, 1.8 | |
| 19.3 Intention and tasks | Schema tests, 1.4 | Phase 3 |
| 19.4 Reminders | Schema tests, 1.5, 1.6 | Phase 3, Phase 5 |
| 19.5 Dashboard | 1.4 | Phase 3, Phase 4 |
| 19.6 Security | Schema tests, 1.2, 1.7 | Phase 5 review |

## Main risks

| Risk | Early signal | Response |
|---|---|---|
| Too many notifications; users mute the app | Notification permission falls during the trial | Lower the limit; make summaries the default |
| Descriptions too thin for blocked sites | Over 30% of links marked inaccessible | Prompt for a screenshot during capture |
| App Store rejection over AI permission or privacy | First TestFlight external review | Submit early in Phase 2 rather than at the end |
| AI cost grows with use | Cost per capture, tracked from step 1.8 | Per-user allowance; smaller model for simple pages |
