# My Prime ↔ ChatGPT ↔ Notion sync contract

Status: design baseline only. This branch is isolated from production.

## Fixed architecture

- My Prime website remains the only user interface.
- The website server calls the OpenAI API; the browser never receives the OpenAI key.
- The website server calls the Notion API; the browser never receives the Notion token.
- Notion remains the long-term memory. No extra service, database, or second tracker is introduced.
- All requests are scoped to the authenticated website user. Never include another member's private goals, check-ins, or notes in an AI request.

## Existing data sources

Daily journal data source:
- `collection://435a3aba-e59d-81ec-9ed4-000bfe9ff2ce`
- Existing properties: `Дата`, `Движение`, `Заметка`, `Запись`, `Настроение (1–5)`, `Подъём по плану`, `Практика навыка`, `Сон (часы)`, `Энергия (1–5)`.

Weekly review data source:
- `collection://435a3aba-e59d-8186-b02d-000b78a7c658`
- Existing properties: `Голова`, `Карьера и деньги`, `Минимум выполнен (дней)`, `Начало недели`, `Неделя`, `Следующий фокус`, `Тело`, `Что мешало`.

## Data mapping rules

- Website daily check-ins (body/career/mind) are not the same thing as Notion's `Движение` checkbox. Do not map them onto that checkbox.
- Website goals and progress must remain private to the matching website account.
- Do not overwrite a user's sleep, energy, mood, movement, or note values with missing or inferred website values.
- For a date that already has a daily Notion row, update that row; never create a second row for the same date.
- Until a compatible field mapping is agreed, website check-ins/goals are passed to the AI as context but are not written into unrelated Notion properties.

## API boundary

Planned authenticated server endpoint:
- `POST /api/assistant/ask`
- Input: a bounded user message.
- Server context: current user's website dashboard, goals and recent progress; only the minimum relevant Notion journal/weekly-review records.
- Output: assistant answer plus a clear indication of whether Notion context was available.
- Fail closed: if either integration is not configured, return a clear unavailable status; never silently pretend synchronization succeeded.

Planned sync operations:
- Read the current user's relevant Notion daily and weekly records.
- Update the existing daily row for a date when there is a direct, agreed field mapping.
- Keep writes idempotent and preserve unrelated properties/content.
- Never sync data between website accounts.

## Required server-only Railway variables

- `OPENAI_API_KEY`
- `NOTION_API_KEY`
- `NOTION_DAILY_DATA_SOURCE_ID`
- `NOTION_WEEKLY_DATA_SOURCE_ID`

Secrets must be added through Railway's protected variable interface. Never commit them to GitHub, write them to Notion, or paste them into chat.

## Release gates

1. Implement only on this feature branch.
2. Add tests for authentication, user isolation, input limits, disabled integrations, Notion errors, and duplicate-safe daily updates.
3. Run all tests against the isolated test database only.
4. Do not merge or deploy to production until the migration fix has been separately reviewed and the user explicitly authorizes the production release.
5. Verify the live site and a real Notion read/write test before calling synchronization ready.

## Current blockers

- OpenAI and Notion server credentials are not confirmed as configured in Railway.
- The existing Notion journal schema has no exact fields for the website's three daily check-ins and goal progress. Do not guess or overload unrelated fields.
- Production backup was intentionally skipped by the user; production changes therefore remain on hold.
