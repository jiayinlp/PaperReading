# PaperReading

English · [简体中文](README.zh-CN.md)

PaperReading is a local paper library. Add papers from links, annotate PDFs, chat about a paper, and discover related work. PDFs, paper cards, summaries, and chats are stored in `.paperreading/` by default.

## Get started

Run these commands in the project directory, then open the [local library](http://127.0.0.1:4317/).

```sh
npm ci --omit=optional
npm start
```

- Use Node.js 22.13 or newer.
- On macOS, PaperReading uses PDFKit for text extraction when Xcode Command Line Tools are available. Install them with `xcode-select --install`. On other systems, or when PDFKit is unavailable, install Poppler’s `pdftotext` and `pdfinfo`.

## Interface language

PaperReading uses the browser language on first open. Choose **English** or **简体中文** at the bottom of the sidebar to save your preference. New summaries and syntheses use the interface language at submission. Scheduled discovery uses the language selected when the schedule was saved. Paper text and saved model outputs keep their original language.

## Configure a model

Copy `.env.example` to `.env`, select a provider with `PAPERREADING_PROVIDER`, and restart the server. You can choose a model separately for summaries, syntheses, and chats.

| Provider | Setup |
| --- | --- |
| `codex` (default) | Uses the Codex CLI bundled with ChatGPT Desktop, or looks for `codex` on `PATH`. Set `CODEX_BIN` to use a specific executable. Run `codex login` first. PaperReading syncs models, reasoning effort levels, and Fast availability from Codex App Server. |
| `claude` | Install a Claude Code CLI that supports `--safe-mode` and run `claude auth login`. Set `CLAUDE_BIN` to use a specific executable. Set `PAPERREADING_MODELS` to aliases such as `sonnet,opus` or full model IDs. The default is `sonnet`. |
| `openai` | Use OpenAI or a Chat Completions-compatible service. Set `PAPERREADING_MODELS` and configure `PAPERREADING_API_BASE_URL` and `PAPERREADING_API_KEY` as needed. The default URL is `https://api.openai.com/v1`. |
| `anthropic` | Use the Claude Messages API. Set `PAPERREADING_MODELS` and the API key. The default URL is `https://api.anthropic.com/v1`. |

Set the base URL through `/v1` or your service’s equivalent prefix. The official endpoints also accept `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` from the environment. For a local compatible service, use its address, model ID, and any key it requires.

```dotenv
PAPERREADING_PROVIDER=openai
PAPERREADING_API_BASE_URL=http://127.0.0.1:11434/v1
PAPERREADING_MODELS=your-local-model
```

`PAPERREADING_MODELS` accepts a comma-separated list of model IDs. Use a JSON array to set display names, reasoning effort levels, or Fast availability. The first model is the default. Set the options your provider and model support.

```dotenv
PAPERREADING_MODELS='[{"id":"your-model-id","name":"My model","efforts":["low","medium","high"],"defaultEffort":"medium","fastTier":"priority"}]'
```

Codex reports which models support Fast. For other providers, set `"fastTier":"fast"` for supported models. OpenAI-compatible APIs also accept `"fastTier":"priority"` where available. The selected provider receives the paper excerpts and questions needed for generation.

[Codex App Server](https://developers.openai.com/codex/app-server/) · [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) · [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Claude Messages](https://platform.claude.com/docs/en/api/messages) · [Claude Fast](https://code.claude.com/docs/en/fast-mode)

## Use PaperReading

1. Click **Add papers** and paste one link per line. Supported sources include arXiv, OpenReview, ACL Anthology, PMLR, conference and journal pages, DOIs, and direct public PDF links. PaperReading can look for an open preprint by title and author. Known sources and identical PDFs reuse existing entries. A new source with a matching title and different PDF creates a separate entry with a warning. Edit the paper card to fill in missing metadata.
2. Create folders and subfolders in the sidebar. Select papers to copy or move them in bulk. Folder copies share the same PDF, card, summary, and chats. Moving papers from a specific folder changes that folder assignment. Moving from **All papers** replaces the papers’ folder assignments.
3. Filter by **Today**, **This week**, **This month**, or **Pick date**. Weeks start on Monday. The default library timezone is `Asia/Shanghai`.
4. Start summaries from a paper card or a batch selection. Choose a model, reasoning effort, and speed. Use **Queue speed** to change waiting tasks. Saved summaries are reused until you confirm regeneration. A successful rerun replaces the current summary.
5. Open **Paper chat** while reading. Start, switch, reload, rename, or fork chats. Choose the model, reasoning effort, and speed for each request. Use **Chat history** in the sidebar to search paper titles, session names, questions, answers and quotes or notes sent in chat. Select a result to resume that session at the matching exchange. The chat badge in the library and on cards opens a paper’s only chat or lists its sessions. Empty sessions stay in the paper’s session menu.
6. Select text in the **PDF** tab to underline it, add a note, or quote it in chat. Attach several quotes with separate notes and send them together. Citation links return to the source page and selection.
7. Choose **Browse cards** to review one paper at a time within the current folder and filters. The card shows the publication date beside the source, or the first submission date for arXiv. You can edit it down to the year, month or day. Date filters still use the day you added the paper. A saved summary appears first when available. You can switch to the abstract, swipe right to like, swipe left to dislike, or skip and revisit a paper. Review or change ratings in the **Like** and **Dislike** lists.
8. Open the **Summary board** to view submitted, queued, running, completed, and failed tasks. Retry failures or rerun completed tasks with optional revision notes. Each attempt appears in the history.
9. Select 2 to 80 papers, click **Synthesize selected papers**, and enter a comparison question. **Screen abstracts** ranks papers using only titles and abstracts and explains each decision. It flags truncated abstracts and leaves papers with missing abstracts for manual review. **Quick synthesis** uses abstracts and saved summaries, falling back to the first two nonempty PDF pages when both are missing.
   - Adjust the shortlist, select at least two papers with PDF text, and click **Set up close reading**. Choose the model, reasoning effort, and Fast setting independently. Close reading starts only after confirmation. Unchecked papers stay in your library.
   - Screening takes one model call. Close reading uses one call per uncached paper and one for the final synthesis. Long PDFs contribute up to 36,000 characters each, prioritizing relevant passages on methods, experiments, and limitations. Notes are reused for the same paper, focus, and language, including across retries and draft revisions.
   - Select a citation number in the close reading report to inspect quotes and open the corresponding PDF pages. PaperReading checks citation numbers and matches quotes against extracted page text. Verify each claim in context before using it. Older drafts with missing or invalid citations remain readable with copying disabled.
10. Open **Daily discovery** and configure the topic, paper limit, and summary settings, then click **Start discovery**. PaperReading searches OpenAlex and arXiv, ranks candidates using your ratings and library topics, and deduplicates by title, DOI, and arXiv ID. New papers are filed in the discovery folder and summarized. In **Discovery history**, view settings and results, or resume a paused or failed run.

Paper summaries, syntheses, and chats share two generation slots by default. Queued chats take priority when a slot opens. After a provider rate limit or overload, the queue backs off and continues with one slot until the app restarts. For scanned PDFs, add an abstract or import an OCR version so the model has text to work with.

## Research profile and personal insights

1. In **Browse cards**, rate papers and optionally add a **Rating note** in the Like or Dislike list. Changing or clearing a rating clears the associated reason.
2. Open **Research profile**. Edit the six fields directly, review local suggestions field by field or fill empty fields. **Refresh local suggestions** uses ratings, summary excerpts, recent annotations and chat questions on this computer. Only **Save profile** applies edits.
3. **Draft with model** is optional. It shares samples of titles, ratings, rating notes and summaries with your chosen model. Including recent highlights, annotation notes and chat questions requires a separate opt-in. Chat replies are excluded. Identical samples, language and consent choices reuse the draft. When the sample only grows, a new request can use the previous draft and additions. Changing or removing signals rebuilds the draft on the next request. You can still review and edit it before saving.
4. **Rank by preference** orders unread cards without hiding lower-ranked papers. The editable targets are 60% related work, 25% transferable methods and 15% potential challenges. Local rules compare title and abstract terms with your preferences and ratings. Match labels are cues for review. Check the paper before treating it as counterevidence. The actual mix depends on the available candidates.
5. **Daily discovery** searches with the explicit topic, the saved public query or keywords from paper titles. These search terms may reach OpenAlex and arXiv. The full profile, rating reasons and private notes are excluded from search queries. The local screen skips missing abstracts, ranks and deduplicates candidates, then downloads selected papers and queues summaries. A manual or scheduled run can also request personal insights for each new paper, at one extra model call per paper. This option starts off.
6. Use **Personal insights** on a paper, a card or a batch, or request insights with a summary. This sends the six saved fields and paper evidence to the model. It covers relevance, reusable methods, counterarguments, ideas, experiments and reading suggestions. Standard summaries remain independent and new ones include experiments and limitations. Insights are cached per paper and saved profile content. Changing the mix, query, model or interface language does not invalidate them. Existing results stay available when a profile changes. Regenerating a saved version requires confirmation. Use **Summary board → Personal** to track these jobs.
7. To personalize a synthesis, check the profile option when starting abstract screening or a quick synthesis. Close reading inherits the screening profile, even if you edit your interests later. Evidence and synthesis caches are separate for each profile and for ordinary requests.

## Schedule daily discovery

Open **Daily discovery → Daily schedule → Configure schedule**. Set the time, topic, paper limit, model, reasoning effort, and speed, then click **Save and enable**. The schedule uses the library timezone and starts at the next configured time. Edit or pause it from the same panel.

The server triggers discovery in the background, so you can close the browser. If the server is offline at the scheduled time, it catches up when it restarts on the same day. Manual and scheduled discovery share one run per day. If you already started a run that day, the schedule waits for the following day.

## Local settings

| Environment variable | Purpose |
| --- | --- |
| `PAPERREADING_PORT` | Local HTTP port. Defaults to `4317`. |
| `PAPERREADING_DATA` | Data directory. Defaults to `.paperreading/` in the project. |
| `PAPERREADING_TIMEZONE` | Library timezone for date filters and scheduling. Defaults to `Asia/Shanghai`. |
| `PAPERREADING_GENERATION_CONCURRENCY` | Shared generation limit. Defaults to `2`. Set it to `1` to run one task at a time. |
| `OPENALEX_API_KEY` | Optional key for a higher OpenAlex query budget. [OpenAlex authentication](https://help.openalex.org/api/authentication/) |

Stop the app before backing up the data directory. The library stores completed chats and results. PaperReading resumes native Codex threads when available. API and Claude Code requests use recent chat history from the local cache. After changing providers, you can continue a saved chat with a model from the current provider. Switch back to the original provider to retry a task with its original model.

## Development and license

Run `npm test` to check imports, the generation queue, caching, chat branches, and discovery using temporary libraries and mock models. The interface language packs are in `public/locales/`.

PaperReading is available under the [MIT license](LICENSE). Keep API keys in your local `.env` and papers and caches in your data directory. Use `.env.example` when sharing the source.
