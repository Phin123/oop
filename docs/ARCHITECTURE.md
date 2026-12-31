# Oop: technical architecture

Approved at Milestone 1 and updated to match the Phase 1 backend as built. Section numbers written as "PRD 10.3" refer to the PRD v2.0.

## 1. Findings that change the PRD

These need the product owner's attention first. Each has a default already built into the design.

| # | Finding | What the design does |
|---|---|---|
| 1 | **The main example, a LinkedIn job, is the least reliable capture.** LinkedIn often answers automated requests with a block (HTTP 999), so a shared link may yield no title or description. | Use whatever text the share itself supplies, then try the public page. If both fail, name the item "Link from LinkedIn", say the page could not be read, and offer "add a screenshot". The user's intention still makes the reminder useful. |
| 2 | **iOS does not tell us which app shared something.** | "Source" comes from the link's domain. Text and images show no source unless the user adds one. |
| 3 | **Hourly reminders multiply.** Ten items reminding hourly over a 15-hour day is 150 notifications. People will switch notifications off, and the product stops working. | Daily is the preselected frequency. A daily limit (default 12) covers all items together. When four or more items fall due together they arrive as one summary. |
| 4 | **A one-time reminder conflicts with "remind until resolved"** (PRD 10.2 and 25.10). | After a specific date and time passes, the item reminds daily at that time until the user acts. |
| 5 | **"Saved" cannot be both instant and backend-confirmed** (PRD 7.3) on a poor connection. | Two honest messages: "Saved" after the server confirms, or "Kept on this phone. Will upload when you're online." |
| 6 | **The Share Extension should not share the app's login.** Supabase revokes the whole session if an old refresh token is reused outside a short window (10 seconds by default). Two processes refreshing separately could sign the user out. | The extension has its own capture-only token (section 6). |
| 7 | **Supabase Edge Functions are too small for document processing.** Hosted limits are 2 s of CPU and 256 MB of memory. | Processing and reminders run in one small, always-on server process. Supabase provides the database, sign-in and file storage. |
| 8 | **Apple requires in-app account deletion, and clear permission before personal data goes to a third-party AI.** | Both are in the MVP. Without AI permission, capture and reminders still work; items just have no generated description. |

## 2. System overview

```
 iOS Share Extension   Apple Shortcuts   Android share target     iOS / Android app
          \                  |                  /                        |
           +------ POST /api/v1/captures ------+            all other /api/v1 routes
                             |                                           |
                       +-----v-------------------------------------------v-----+
                       |  API process        checks input, stores, answers     |
                       +-----------------------------+-------------------------+
                                                     |
                 +-----------------------------------v--------------------------+
                 |  Supabase: PostgreSQL (data + queue), Auth, Storage (files)  |
                 +-----------------------------------^--------------------------+
                                                     |
                       +-----------------------------+-------------------------+
                       |  Worker process                                       |
                       |   content jobs: fetch, extract text, OCR, describe    |
                       |   reminder loop: find due, apply rules, send          |
                       +------+----------------------------------+-------------+
                              |                                  |
                   OpenAI, page extractor                   APNs, FCM
```

The API and worker are two entry points of one TypeScript (Node) codebase, deployed as one container image. PostgreSQL is also the job queue, so there is no separate queue service to run.

### Component responsibilities

| Component | Does | Does not |
|---|---|---|
| Share Extension / Android share target | Receives content, shows the compact form, keeps a local copy, uploads | Call AI, fetch web pages, hold a full login |
| Apple Shortcut (App Intent) | Hands its input to the same capture code | Have its own form or upload logic |
| Mobile app | Sign-in, dashboard, tasks, preferences, notification actions, retrying uploads | Compute reminder times |
| API | Authenticates, validates, stores, enqueues | Wait for AI |
| Worker | Understands content, schedules and sends reminders, purges deleted data | Accept outside traffic |

### Technology

| Layer | Choice | Compared with PRD 13.2 |
|---|---|---|
| iOS | Swift, SwiftUI, App Intents | Same |
| Android | Kotlin, Jetpack Compose, WorkManager | Same |
| API and worker | TypeScript on Node, one container | "Dedicated backend services" option, not Edge Functions |
| Data, sign-in, files | Supabase | Same |
| AI | OpenAI, behind a `ContentUnderstander` interface | Same |
| Web pages | Own fetcher first, Firecrawl as fallback, behind a `PageExtractor` interface | Same |
| OCR | The AI provider's image input, behind a `TextRecogniser` interface | Unspecified in PRD |
| Notifications | APNs directly for iOS, FCM for Android | Same |
| Web dashboard | Next.js, after the mobile MVP | Later than the PRD implies; see plan, decision 2 |

## 3. Four kinds of information, never merged

| Kind | Table | Who can write it |
|---|---|---|
| Original content | `original_contents` | Written once at capture. The database rejects edits, even from our own server. |
| AI context | `ai_contexts` | Worker only |
| User intention | `user_intentions` | User only |
| Tasks | `tasks` | User. AI ideas wait in `task_suggestions` until approved. |

## 4. Database

The schema is `supabase/migrations/20261231000000_initial_schema.sql`. It is tested on PostgreSQL 16 and on Supabase's own PostgreSQL 17 image. A second migration creates the private file bucket.

```
profiles --1:1-- user_preferences
   |--< devices --1:1-- device_credentials
   |--< saved_items --< original_contents
             |--1:1-- ai_contexts
             |--0..1-- user_intentions --< task_suggestions --0..1-- tasks
             |--< tasks
             |--0..1-- reminder_schedules --< reminder_occurrences --< notification_history
             |                                    reminder_batches --< reminder_occurrences
             |--< processing_jobs
             |--< activity_history
```

### Differences from PRD section 14

| PRD | Schema | Why |
|---|---|---|
| `saved_items` holds content, context and intention ids | Removed | Those tables already point to the item. Links in both directions can disagree. |
| "Snoozed" as an item state | `reminder_schedules.snoozed_until` on an active item | PRD 12 says a snoozed item remains active. |
| `interval_value`, `custom_schedule` | Typed columns: interval, time of day, weekdays, one-off time | The database can reject an invalid schedule. |
| Quiet hours on each schedule | Set per user, with a per-item "ignore quiet hours" switch | One place to change them. |
| No place for unapproved AI tasks | `task_suggestions`, which requires an intention | Enforces PRD 25.8. |
| Not listed | `reminder_occurrences` | One row per due moment, which prevents duplicates. |
| Not listed | `reminder_batches` | One row per notification the user gets, whether one item or a summary. The daily limit counts these. |
| Not listed | `file_cleanup` | Files to erase. Uploads are listed before they start, so an interrupted one is always removed. |
| Not listed | `processing_jobs`, `device_credentials` | Work queue; Share Extension token. |

### Rules the database enforces

- A retried upload cannot create a second item.
- One reminder moment cannot be recorded twice.
- An AI deadline needs the source words it came from.
- Content marked inaccessible cannot have a description.
- Completing, archiving or deleting an item stops its reminders in the same transaction.
- Completing a task never changes its item.
- A child record cannot belong to a different user than its item.

## 5. API

Base path `/api/v1`. JSON, except capture. The full contract is `docs/openapi.json`, generated from the same definitions that validate requests. A test fails if it is out of date.

| Method and path | Purpose |
|---|---|
| `POST /captures` | Store content with optional intention, tasks and reminder |
| `GET /items` | List and search: `status`, `category`, `source`, `from`, `to`, `q`, `due_within_hours`, `cursor` |
| `GET` `PATCH` `DELETE /items/{id}` | Detail; edit title, category or status; delete |
| `POST /items/{id}/contents` | Add a screenshot or text to an existing item |
| `GET /items/{id}/contents/{contentId}/file` | Short-lived download link |
| `POST /items/{id}/process` | Try processing again |
| `PUT` `DELETE /items/{id}/intention` | Set or clear the intention |
| `POST /items/{id}/tasks`, `PATCH` `DELETE /tasks/{id}` | Tasks |
| `GET /tasks` | Tasks across items |
| `POST /items/{id}/suggestions` | Ask for ideas; requires an intention |
| `POST /suggestions/{id}/approve`, `/reject` | Decide on an idea |
| `PUT` `DELETE /items/{id}/reminder` | Set, change or turn off the reminder |
| `POST /items/{id}/snooze` | `minutes`, `until`, or `tomorrow` |
| `POST /notifications/{id}/interaction` | Opened, done, snoozed, dismissed |
| `GET` `PATCH /preferences` | Quiet hours, limits, pause, AI permission |
| `PUT` `DELETE /devices/{identifier}` | Register or remove a device and its push token |
| `DELETE /account` | Delete the account |

The PRD's paths are illustrative. The main change is `PUT` for intention and reminder, since each item has at most one.

**Conventions.** Errors return `{ "error": { "code", "message", "request_id" } }` with a stable `code`. Someone else's item returns 404, not 403. Rate limits return 429 with `Retry-After`.

### Capture in detail

1. The phone creates a `client_capture_id` and writes the capture to local storage before any network use.
2. It sends **one** request containing the details and the file. One request matters: iOS can finish a single background upload after the extension closes, but cannot reliably run a second step.
3. The server checks size and actual file type, saves the file, then writes the item, original, intention, tasks and reminder in one database transaction and queues processing.
4. It returns 201. Repeating the same `client_capture_id` returns the same item with 200.
5. If a different active item has the same link, the response includes `possible_duplicate_of`. The app offers "Open existing"; nothing is blocked or merged.

If step 3 fails after the file is saved, the file is removed an hour later. Maximum file size is 25 MB.

## 6. Sign-in and access

- **App:** Supabase Auth, starting with email and password. Adding Google sign-in may trigger Apple's rule requiring an equivalent login option, so it is deferred.
- **Share Extension and Shortcut:** at sign-in the app obtains a random capture token and stores it in the shared Keychain. The token can only call `POST /captures`. The server stores its hash and revokes it on sign-out. If the phone is lost, this token cannot read anything.
- **Android:** the share screen is part of the app, so it uses the app's session.
- **Two layers of access control:** user requests run in the database as that user, so row-level security applies even if an API check is missed. Only the worker and a small set of reviewed functions bypass it.
- **Not signed in when sharing:** the capture is kept on the phone and the user is asked to open the app once.

## 7. Understanding content

```
queued -> processing -> completed
                     -> inaccessible         page blocked, private or empty
                     -> skipped_no_consent   user has not allowed AI
                     -> failed               after 5 attempts with growing delays
```

1. **Get the text.** Link: fetch the public page, reading structured data (such as job-posting markup) before visible text. PDF or document: extract the text. Image or scanned PDF: OCR.
2. **If there is no usable text, stop.** The AI is never called with only a link, because that is how invented summaries happen.
3. **Ask the AI for a fixed structure:** the PRD 8.3 fields, with evidence for the deadline.
4. **Check the answer.** Reject anything that does not match the structure. Discard a deadline unless its quoted evidence appears word for word in the source. Discard an organisation that does not appear in the source, any statement containing a number the source does not, and any advice or comment on eligibility. Numeric dates that could be read two ways, such as 04/03/2027, are not accepted as deadlines.
5. **Save** to `ai_contexts` with the model version. Replace the item's title only if the user has not edited it.

**Boundaries.** The output structure has no field for suitability, eligibility or advice. The content request never includes the user's intention or profile. Task ideas are a separate request, made only when the user has written an intention.

**Hostile content.** Page text is treated as data. The model has no tools and can only fill in the structure, so instructions hidden in a page can at worst produce a poor description.

**Hostile files.** Pages, PDFs, Word files and HEIC photos are opened in a separate thread with memory and time limits and no access to secrets.

A job whose worker crashes becomes available again when its lease expires. The capture is unaffected by any processing failure.

## 8. Reminders

### Calculating the next reminder

One pure function takes the schedule, the user's preferences, the timezone and the current time, and returns the next time. All rules live there and are tested there.

- **Interval:** counted from the previous scheduled time, so it does not drift.
- **Daily and weekly:** calculated in the user's local time, so 09:00 stays 09:00 across clock changes and travel. The app updates the timezone when the phone's changes.
- **Snooze:** replaces the next reminder once; the normal pattern resumes afterwards.
- **After an outage:** one catch-up reminder, never a backlog.
- **Reopening an item:** recalculates its next reminder.

### Rules, in order

| Check | Result |
|---|---|
| Item not active, or reminder off | Do not send |
| Notifications off or paused | Do not send; resume from the next normal time |
| Quiet hours | Hold until they end; several held reminders for one item become one |
| Daily limit reached | Hold until the user's usual reminder time tomorrow; least recently reminded items go first |
| Four or more items due together | Send one summary, counted as one |
| No device with permission | Record as suppressed; show a banner in the app |

A specific-time reminder and a snooze both obey quiet hours unless the item is set to ignore them. The app warns when the chosen time falls inside them.

### Sending without duplicates

1. Every 15 seconds the worker locks due schedules, records one occurrence each and moves the schedule forward, in one transaction. Several workers can run safely.
2. It rechecks that the item is still active, then sends to each permitted device.
3. It records the result per device. Temporary failures are retried; an invalid device token is removed.

If a worker crashes after Apple or Google accepts a message but before we record it, a retry is possible. Each notification therefore carries a stable replacement key, so a repeat replaces the first instead of adding a second. Exactly-once delivery is not possible with either service.

We record "submitted", never "delivered" or "seen".

### Wording

| Situation | Text |
|---|---|
| Intention given | **Production Technician at OCS Stark** / You wrote: "I want to apply for this position." |
| No intention | **Remember this?** / Production Technician at OCS Stark, saved from LinkedIn |
| Page unreadable | **Remember this link?** / Saved from LinkedIn on 12 March |
| Summary | **5 saved things are waiting** / Production Technician, and 4 more |

Text comes from templates, not AI. The intention is quoted rather than reworded, so the app never puts words in the user's mouth. Hiding details on the lock screen is a phone setting on iOS; Android support comes in Phase 4.

### Actions

| Action | Effect |
|---|---|
| Open | Opens the item; status unchanged |
| Done | Completes the item; reminders stop; other devices clear their copy when possible |
| Snooze | 1 hour from the notification; other lengths open a picker in the app |
| Dismiss | Recorded where the platform reports it; schedule unchanged |

Actions taken offline are kept and sent later.

## 9. Platform limits

| Limit | Consequence |
|---|---|
| Share Extensions have a tight, undocumented memory limit, widely reported as about 120 MB | Stream files, never load them whole. Measure on real phones in Phase 2. |
| Extensions can be closed at any moment | Save locally first; hand the upload to iOS |
| Users may have to find Oop under "More" in the Share Sheet the first time | Setup shows how to pin it |
| Some apps share only a link, or do not share at all | Offer a screenshot instead |
| Android 13+ asks for notification permission; some phone makers restrict background apps | Ask at the first reminder; document per-maker settings |
| Push timing is best effort | Do not promise exact minutes |

Clipboard monitoring is not used anywhere.

## 10. Security and privacy

| Risk | Control |
|---|---|
| Reading another user's data | Row-level security plus ownership-matched keys, tested for every user table |
| Shared links aimed at our internal network | Only http and https; private addresses blocked after DNS lookup and on every redirect; connection pinned to the checked address; time and size limits |
| Dangerous files | Type checked from content, not the name; private storage; downloads through short-lived links; parsing in a limited thread |
| Leaked secrets | Provider keys only on the server; nothing secret in app builds; the server refuses an unencrypted remote database connection |
| Lost phone | Capture-only token; sessions revocable |
| Private text in logs | Structured logs contain ids and outcomes, never content, intentions or links |
| Abuse | Per-user and per-address rate limits; daily AI allowance per user |

**Deletion.** A deleted item disappears at once and is erased after 30 days. Account deletion ends access at once and erases data and files within minutes; it cannot be undone. Backups expire on their own schedule, which the privacy policy must state.

**Legal.** The privacy policy must name the AI and page-extraction providers. Data-protection duties depend on where you operate and launch; get local advice before release.

## 11. When things fail

| Failure | What the user sees | What the system does |
|---|---|---|
| No connection at capture | "Kept on this phone" | Uploads later with the same id |
| Rejected file | The specific reason: too large or unsupported type | Nothing stored |
| Page unreadable | "Couldn't read this page. The link is saved." | Offers screenshot or text |
| AI unavailable | "Description on its way" | Retries, then marks failed with a Retry button |
| Database down | Capture kept on the phone | API returns 503 |
| Notifications refused | Banner with a Settings button | Items still appear under Due |

**Monitoring.** Alert on: capture failure rate, oldest queued job, oldest overdue reminder, push rejection rate. These also supply the PRD 23 reliability metrics.

## Sources

- [Supabase Edge Function limits](https://supabase.com/docs/guides/functions/limits)
- [Supabase user sessions and refresh tokens](https://supabase.com/docs/guides/auth/sessions)
- [Apple: offering account deletion in your app](https://developer.apple.com/support/offering-account-deletion-in-your-app)
- [Apple forum thread quoting the third-party AI rule, 5.1.2(i)](https://developer.apple.com/forums/thread/815109). Confirm against the current guidelines before submission.
- [Apple: share extension background transfers](https://developer.apple.com/forums/thread/76656)
- [Apple: notification dismiss action](https://developer.apple.com/tutorials/data/documentation/usernotifications/unnotificationdismissactionidentifier.md)
- [HTTP 999 responses](https://http.dev/999)
