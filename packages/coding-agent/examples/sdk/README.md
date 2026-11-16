# SDK Examples

Programmatic usage of pi-coding-agent via `createAgentSession()` and `createAgentSessionRuntime()`.

The runtime example shows how to build a recreate function that closes over process-global fixed inputs and recreates cwd-bound services and sessions as the active session cwd changes.

## Examples

| File | Description |
|------|-------------|
| `01-minimal.ts` | Simplest usage with all defaults |
| `02-custom-model.ts` | Select model and thinking level |
| `03-custom-prompt.ts` | Replace or modify system prompt |
| `04-skills.ts` | Discover, filter, or replace skills |
| `05-tools.ts` | Built-in tool allowlists |
| `06-extensions.ts` | Logging, blocking, result modification |
| `07-context-files.ts` | AGENTS.md context files |
| `08-prompt-templates.ts` | File-based prompt templates |
| `09-api-keys-and-oauth.ts` | API key resolution, OAuth config |
| `10-settings.ts` | Override compaction, retry, terminal settings |
| `11-sessions.ts` | In-memory, persistent, continue, list sessions |
| `12-full-control.ts` | Replace everything, no discovery |
| `13-session-runtime.ts` | Manage runtime-backed session replacement |
| `14-codemode-mcp.ts` | Add the `codemode`, `tool_search`, and MCP extensions |
| `15-run-trace.ts` | Run a scripted model and reopen a recorder extension's persisted summary |
| `16-report-export.ts` | Exercise local report-export tools and grade the actual downloaded report |
| `17-report-backgrounds.ts` | Assemble source-aligned A/B/C backgrounds with an explicitly scripted proposal |
| `18-deepseek-report.ts` | Run one real DeepSeek report task with fixed settings and persisted usage |
| `19-report-reflection.ts` | Ask DeepSeek for one evidence-checked reflection and record its separate usage |
| `20-reflection-backgrounds.ts` | Recheck a saved model reflection and assemble A/B/C backgrounds with its record reference |
| `21-report-evaluation-tasks.ts` | Save the four fixed evaluation-task definitions without running model requests |
| `22-report-evaluation.ts` | Compare A/B/C for one selected task and include one reflection-generation charge for C |
| `23-report-batch-limit.ts` | Run one batch-limit learning task and freeze four independent evaluation tasks |

## Running

```bash
cd packages/coding-agent
node examples/sdk/01-minimal.ts
```

For the run-trace example, pass a recorder extension that writes `evolution-run` entries. From the repository root,
after building the workspace packages:

```bash
node packages/coding-agent/examples/sdk/15-run-trace.ts .pi/extensions/evolution-run-trace.ts
```

It uses a local scripted model, writes a real session under `.artifacts/evolution-run-trace/`, and reopens the file to
verify the summary. No model API key is required.

Add `--recover` to first send an `echo` call without its required `text` argument. The scripted model checks that the
validation error reached its next request before issuing a corrected call:

```bash
node packages/coding-agent/examples/sdk/15-run-trace.ts .pi/extensions/evolution-run-trace.ts --recover
```

This produces two recorded calls and one error within a single run. Only the corrected call executes the tool function
and reaches `tool_result` handlers. The correction follows a scripted rule; the example verifies error feedback and
recording rather than a model's ability to learn a correction.

Both modes also print reflection input assembled from the reopened session: the current task messages, each call and
its declaration at the time of the call, the matching result, the final assistant response, and the run summary.
`run-reflection-input.ts` selects the summary's branch and the boundary captured before the prompt, so earlier runs
and other branches are excluded. Task verification remains `unverified`; this step prepares evidence for reflection.

The example then checks predefined reflection JSON with `run-reflection-output.ts`. The default mode returns `none`;
recovery mode returns a `candidate` with applicability, an action, and the failed/corrected call IDs. The parser checks
the JSON shape, evidence membership, failure/success flags, later-message ordering, and matching tool declarations.
The program binds `sourceSummaryEntryId`. This checks the proposal's provenance; its advice and usefulness still need
independent validation. Proposal text is scripted and the checked output is printed to the console.

`run-reflection-store.ts` saves candidates under `.artifacts/evolution-run-trace/candidates/`, one JSON file per source
session ID and summary ID, named by the SHA-256 of that pair. A version 1 record contains its first creation time,
the source session ID and absolute file path, the entry ID before the run, and the checked candidate. Equal content
reuses the existing record and timestamp; different content or source metadata for that identity reports a conflict
without overwriting it. `none` skips storage.

Reading a candidate checks the stored format, reloads the original session into memory, verifies its ID, rebuilds the
selected run, and checks the candidate's evidence again. Source files are read without initialization or rewriting.
The example reads the saved candidate back and prints its file path; candidates retain their unverified status.

The report-export example adds a local task environment and an independent grader:

```bash
node packages/coding-agent/examples/sdk/16-report-export.ts .pi/extensions/evolution-run-trace.ts
```

`report-export.ts` provides `start_export`, `get_export`, and `download_report`. Each job has isolated state and new
job/file IDs. Progress advances by a fixture-defined number of queries, not wall-clock time. Zero queries means an
immediate terminal state. A ready job keeps the same file ID; a failed job keeps its failure reason. Business failure
is a normal status result, while unknown IDs and unavailable months cause tool errors.

The grader accepts only a downloaded report JSON (`status`, `fileId`, `month`, `csv`) or a failure JSON (`status`,
`reason`). It checks actual downloads, the requested month, and exact CSV content against private fixtures. Reporting
failure passes only after the target failure was observed and its reason is returned unchanged; this outcome is
`reported_failure`, distinct from a successful download. The grader is not exposed as a tool.

The scripted example deliberately confuses a job ID with a file ID, then queries twice and downloads the ready report.
It prints a unified result with the grader verdict, metrics, and session/summary references, plus its result-file path
under `.artifacts/evolution-run-trace/report-export/`.
It does not generate or apply experience, and its scripted recovery is not evidence of a real model's performance.

`report-task-runner.ts` now owns the example's single-task execution. It creates a fresh report environment and takes
a session factory so SDK callers and the test harness use the same runner. The factory supplies a new session with
the provided tools and the recorder, with retries, compaction, and cache warming disabled. Group A/B/C is a record
label; any supplied background text uses the same place in the task prompt. Expected CSV data is not put in the prompt.

The default budget admits eight tool attempts and requests cancellation after 30 seconds, including session setup.
Malformed arguments, unknown tools, and execution errors consume attempts. Registered tools and whole batches execute
sequentially. The final answer is allowed after the eighth attempt; a ninth attempt requests cancellation before its
tool function can execute. Metrics distinguish observed attempts (including denied requests), admitted attempts,
actual executions, and finalized tool errors. Cancellation waits for Pi to become idle before reporting, so elapsed
time can exceed the timeout. Session construction and tool/provider cancellation remain cooperative.

Each run writes a UUID-named version 1 JSON under `report-export/results/`. It records the task/group, background,
budget, model, session path and run boundaries, final response, elapsed time, token categories, and costs. Outcomes
are `completed` with the independent verdict, `budget_exceeded` with its reason, or `error`; interrupted runs do not
receive a passing task verdict. Missing session/summary sources are stored as null, rather than fabricated references.

Token totals contain input, output, cache-read, and cache-write tokens, without counting reasoning tokens twice.
Provider-reported and catalog-estimated costs are recorded separately. Failed/interrupted runs mark usage incomplete:
their recorded amounts do not imply a zero actual bill when usage is missing. There is no strict total-token cap.
The faux provider's token counts are simulated and its zero cost is not a real-model benchmark. Example 19 records
real reflection-generation usage separately for later experiment accounting.

`report-task-backgrounds.ts` reads a completed, passed learning result and loads its selected session branch without
rewriting the session. It validates the result/source fields it consumes, checks the session ID and run boundaries,
and matches the recorded final response. B retains the original task, tool declarations, assistant content, call
arguments, and model-facing results in message order. Timestamps, billing fields, local prompt sections, and duplicate
tool-result details are omitted. Declarations inherited from before the run are retained without copying earlier tasks.

C contains only a candidate's status, applicability, and action. Evidence and source IDs remain in the bundle's
metadata. The assembler requires the session ID, file path, start boundary, and summary to match B's source, then
checks the candidate's evidence again. `none` keeps C empty and records its reason. Candidate prose is preserved;
format and source checks do not prove that the advice is correct or generalizable.

After running example 16, pass its result file to the background example:

```bash
node packages/coding-agent/examples/sdk/17-report-backgrounds.ts path/to/learning-result.json --scripted-candidate
node packages/coding-agent/examples/sdk/17-report-backgrounds.ts path/to/learning-result.json --scripted-none
```

These modes explicitly use predefined reflection text, without model calls. Candidate mode exercises the existing
candidate store and readback. Each invocation saves a new JSON under `report-export/backgrounds/` with A/B/C strings
and shared provenance. The strings are snapshots: later session appends do not update them. A future evaluation must
reuse the selected snapshot and keep it unchanged across new tasks; character lengths printed here are not token costs.

The DeepSeek example runs one real task after configuring credentials locally with `pi auth login deepseek --api-key`:

```bash
node packages/coding-agent/examples/sdk/18-deepseek-report.ts .pi/extensions/evolution-run-trace.ts
```

It uses the built-in `deepseek/deepseek-flash` model at `https://api.deepseek.com`, with thinking off and an output cap
of 512 tokens per provider request. It uses the default eight-attempt, 30-second task budget. Agent retries, provider
retries, compaction, and cache warming are disabled; tool-error corrections remain possible within the attempt budget.
Each invocation creates a fresh session, exposes only the three report tools, and loads only the supplied recorder.
Project context, skills, prompt templates, and MCP discovery are disabled. Authentication comes from the normal Pi
credential store or provider environment; model overrides from `models.json` are not loaded.

The task requests the September 2026 report with one pending poll. The default invocation has no historical background
(group A). The real model chooses its calls; their order, count, and success are not scripted. This is an integration example,
not an A/B/C effectiveness comparison. Running it sends billable requests to DeepSeek.

Append a saved background file and one group to select A, B, or C. Use the same file for all three invocations:

```bash
node packages/coding-agent/examples/sdk/18-deepseek-report.ts .pi/extensions/evolution-run-trace.ts path/to/backgrounds.json A
node packages/coding-agent/examples/sdk/18-deepseek-report.ts .pi/extensions/evolution-run-trace.ts path/to/backgrounds.json B
node packages/coding-agent/examples/sdk/18-deepseek-report.ts .pi/extensions/evolution-run-trace.ts path/to/backgrounds.json C
```

`readReportTaskBackgrounds()` validates the saved file, reloads its learning source read-only, rechecks the reflection
evidence, and requires all saved metadata and group strings to match the rebuilt bundle. A stays empty, B contains
the source trajectory, and C contains only the candidate conditions/action; `none` leaves C empty. The selected text
uses the same historical-information prompt slot in every group. Source IDs stay in execution metadata. A bundle from
example 17 still contains explicitly scripted advice; source checks do not make it model-generated or prove usefulness.

Artifacts go under `.artifacts/evolution-run-trace/report-export/deepseek/`: `sessions/` contains full trajectories,
`results/` contains the common task records, and each `<result-id>-execution.json` records the model endpoint, thinking
mode, per-request output cap, task budget, background-file selection and provenance, payload-hook invocation count,
response status codes, and result path.
The request count counts payload preparation, not a provider billing receipt. The output cap applies to each response,
not the whole task; input/history tokens are accounted separately. Exact provider bills remain authoritative.
The process exits unsuccessfully for a failed verdict, task error, or exceeded budget, while retaining the task record.

Pass a completed, passed report-task result to the real reflection example:

```bash
node packages/coding-agent/examples/sdk/19-report-reflection.ts path/to/learning-result.json
```

`report-run-reflection.ts` loads the selected run read-only and makes one `ModelRuntime.completeSimple()` request,
without an agent loop or executable tools. It supplies the original trajectory as quoted evidence and explains the
candidate/none schema. A candidate requires a failed call followed by a successful correction to the same tool in a
later assistant message. With no recovery evidence, the model should return `none`; successful execution alone does
not satisfy this candidate rule. Historical task text and tool declarations are data inside the reflection prompt.

Example 19 uses the built-in DeepSeek Flash model with thinking off, 512 maximum output tokens, a 30-second request
timeout/cancellation signal, and zero provider retries. It sends a billable request. JSON and evidence validation reuse
the existing parser; the host binds the source summary ID. Normal valid responses are `accepted` with a candidate or
none. Invalid JSON, invalid evidence, tool calls, and non-normal completion (including `length`) are `rejected`.
Provider errors and cancellations are `error`. There is no automatic request to repair an invalid proposal.

Each invocation writes a UUID-named version 1 record under `report-export/reflections/`, with the learning source,
model and budget, full reflection context, raw response, validation outcome, and elapsed time. Tokens and cost are in
`response.usage`; `totalFromProvider` distinguishes billed totals from catalog estimates. Missing/failed response
usage is marked incomplete and does not establish a zero actual bill. This separate record keeps reflection cost
visible for later A/B/C accounting. The example exits unsuccessfully for rejected/error results. It records accepted
proposals for review. Example 20 consumes these records to store candidates and assemble A/B/C backgrounds.

Assemble backgrounds from an accepted reflection record without making another model request:

```bash
node packages/coding-agent/examples/sdk/20-reflection-backgrounds.ts path/to/reflection.json
```

The assembler validates the record fields it consumes, reloads the learning run, and checks the learning result ID,
task ID, session, boundary, and summary. It reconstructs the original reflection context with the shared prompt builder
in `report-reflection-context.ts` and requires the saved input to match. It parses the raw model response against the
selected evidence again, then requires the recorded checked output to equal that response. An `accepted` label by
itself cannot substitute for these checks; rejected/error records and truncated or tool-calling responses are refused.

A remains empty, B retains the source trajectory, and C contains only the checked candidate conditions/action or stays
empty for `none`. Candidates use the existing candidate store's reuse/conflict rules; `none` skips that store. The
example writes a new background file and reads it back through the normal background reader.

These backgrounds also contain `reflectionRecord` with the absolute generation-record path, its ID, and a SHA-256
fingerprint of the file bytes. Reading the background rechecks the referenced record and requires its fingerprint to
match, so a later file change prevents silent reuse. Example 18 copies this reference into execution metadata,
preserving the link to `response.usage` for later cost accounting. No generation-reference fields enter the model's
background text. Scripted backgrounds have no generation-record reference. This fingerprint detects changes relative
to the saved snapshot; it does not establish that advice is correct or useful.

Effectiveness evaluation requires tasks independent of the learning run. Example 18's fixed September report is a
connectivity example; repeating it with history from that same report does not measure transfer to a new task.

`report-evaluation-tasks.ts` defines four tasks for the first evaluation round:

| Target month | Scenario | Queries until terminal status | Correct tool calls | Passing outcome |
|--------------|----------|------------------------------|--------------------|-----------------|
| 2026-12 | Immediately ready | 0 | 2 | Downloaded target report |
| 2027-01 | Short wait | 1 | 3 | Downloaded target report |
| 2027-02 | Long wait | 5 | 7 | Downloaded target report |
| 2027-03 | Export failure | 2 | 3 | Reported observed failure |

Each task also offers the September 2026 report as an available non-target report. Downloading it succeeds as a tool
operation but fails task grading. Target CSV values and the observed failure reason differ from the learning examples.
The existing environment owns isolated job, file, and download state per run. The same eight-attempt budget is enough
for each correct path; the long-wait task allows one additional attempt. Treat the definitions as unchanged task data.

Save a version 1 task snapshot for review and later batch execution:

```bash
node packages/coding-agent/examples/sdk/21-report-evaluation-tasks.ts
```

It writes a new JSON under `report-export/evaluation-tasks/`, prints task IDs/scenarios/months, and verifies readback.
This snapshot includes private environment fixtures; evaluation prompts receive the requested month and normal task
instructions, not the expected CSV, poll count, or failure reason. This example does not run a task or model request.

The task-definition tests use the suite harness and faux provider. A scripted policy follows observed pending/ready/
failed results through the actual tools and checks that all four paths fit the shared budget and pass the grader.
Other cases download the wrong month or claim a failure without observing it and must fail grading. These checks
establish task reachability and grader behavior, not real-model performance or an advantage from experience.

Run one selected task across A/B/C using a task snapshot from example 21 and a model-generated background bundle
from example 20:

```bash
node packages/coding-agent/examples/sdk/22-report-evaluation.ts .pi/extensions/evolution-run-trace.ts path/to/tasks.json path/to/backgrounds.json report-eval-2026-12-immediate
```

`report-evaluation-runner.ts` accepts only the current version 1 task definitions and one known task ID. It validates
both saved inputs before starting any evaluation session, pins their contents for all groups, and records byte
fingerprints and complete input snapshots. The private fixtures stay outside model prompts. Groups run in A/B/C
order with new sessions and tool environments, receiving only their selected background text.

Examples 18 and 22 share `deepseek-report-sessions.ts`: the same model, system prompt, disabled thinking, 512-token
response cap, and disabled retry/compaction/cache-warming settings. Each session gets a fresh resource loader and
recorder instance. Example 22 runs exactly three tasks, one per group, and sends billable model requests. It does not
run the other evaluation tasks implicitly.

Artifacts go under `report-export/evaluations/`: session trajectories in `sessions/`, per-group results in `tasks/`,
and a UUID-named comparison JSON containing configuration, source snapshots, group order, request telemetry, raw task
results, and totals. A failed group retains its result and incomplete-usage marker; later groups still run independently.
The CLI exits unsuccessfully if any group does not pass. Request counts measure prepared payloads, not billing receipts.

Comparison totals include evaluation usage and exactly one reflection-generation charge for C, even when reflection
returns `none`. They exclude the shared source learning run. Provider-reported costs and catalog estimates remain
separate. Scripted bundles without a generation record, or records with incomplete/invalid generation usage, are
refused before evaluation. Future multi-task totals must charge this same generation once across the whole batch,
rather than once per task. Individual example-22 reports are separate one-task comparisons and must not simply be
summed to calculate that future batch total.

An accepted `none` leaves A and C with identical prompts. Differences between those runs cannot establish an
experience benefit. Fixed group order, provider caching, and single-trial variation also limit cost comparisons;
input/cache token categories remain available in each task result for inspection.

The batch-limit example adds a recoverable service constraint:

```bash
node packages/coding-agent/examples/sdk/23-report-batch-limit.ts .pi/extensions/evolution-run-trace.ts
```

`start_export` accepts an optional positive integer `batchSize`; the client default is 1000. A task's private
`maxBatchSize` sets its fixed service limit, defaulting to 1000 for the ordinary report tasks. An oversized batch
throws `BATCH_SIZE_TOO_LARGE` with the permitted maximum before creating a job. The rule applies on every call:
a valid first call succeeds, and an invalid call still fails after an earlier success. Batch size controls request
acceptance, without truncating or changing the report CSV. Invalid batch values consume tool attempts.

The learning task requests April 2027 from a service with limit 200 and one pending poll. DeepSeek chooses all
arguments and any correction itself. Tool declarations disclose the client's default and the possibility of a
smaller server limit, but do not disclose the private value 200 in advance. This deliberately constructed compatibility
scenario measures adaptation to that service's constraint; it is not a production report-service benchmark.

Example 23 writes a version 1 snapshot of `batchLimitReportEvaluationTasks` before running one learning task. New
targets are May through August 2027, covering immediate readiness, one poll, five polls, and business failure. Every
target shares the service limit 200 and has its own CSV or failure reason. The April learning report remains an
available non-target, so copying its result cannot pass grading. The long-wait path needs seven valid calls, or eight
total attempts if preceded by one batch-size error, fitting the shared budget.

Artifacts go under `report-export/batch-limit/`: the task snapshot, `learning/` task result, `sessions/` trajectory,
and an execution record containing the model policy, private learning fixture, task snapshot path, and request
telemetry. The example shares the same DeepSeek session factory as examples 18 and 22 and makes billable requests.

Pass the learning result to example 19 once, then assemble the accepted reflection with example 20. A candidate
still requires verified failure/correction evidence; an immediately correct run may return `none`. Use example 22
with the saved batch-limit snapshot and the same background file for each new task. The snapshot reader accepts
exactly either reviewed task set, and rejects edited constraints or task IDs belonging to the other snapshot.
Only each group's background changes within a comparison. The first round's ordinary task data remains unchanged;
the new tool declarations include the batch-size parameter, so comparisons should be assessed within their round.

Freeze the background before evaluation. Retain unsuccessful results and `none` responses; do not regenerate advice
or repeat learning runs merely to obtain a favorable outcome. Sum evaluation usage across tasks and add the referenced
reflection-generation cost once to C. Record the shared learning cost separately. A nonempty candidate's provenance
does not establish its usefulness; later independent task outcomes supply that evidence.

## Quick Reference

```typescript
import { getModel } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();

// Minimal
const { session } = await createAgentSession({ modelRuntime });

// Custom model
const model = getModel("anthropic", "claude-opus-4-5");
const { session } = await createAgentSession({ model, thinkingLevel: "high", modelRuntime });

// Modify prompt
const loader = new DefaultResourceLoader({
  systemPromptOverride: (base) => `${base}\n\nBe concise.`,
});
await loader.reload();
const { session } = await createAgentSession({ resourceLoader: loader, modelRuntime });

// Read-only
const { session } = await createAgentSession({ tools: ["read", "grep", "find", "ls"], modelRuntime });

// In-memory
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

// Full control
const customRuntime = await ModelRuntime.create({
  authPath: "/my/app/auth.json",
  modelsPath: "/my/app/models.json",
});
await customRuntime.setRuntimeApiKey("anthropic", process.env.MY_KEY!);

const resourceLoader = new DefaultResourceLoader({
  systemPromptOverride: () => "You are helpful.",
  extensionFactories: [myExtension],
  skillsOverride: () => ({ skills: [], diagnostics: [] }),
  agentsFilesOverride: () => ({ agentsFiles: [] }),
  promptsOverride: () => ({ prompts: [], diagnostics: [] }),
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  model,
  modelRuntime: customRuntime,
  resourceLoader,
  tools: ["read", "bash", "my_tool"],
  customTools: [myTool],
  sessionManager: SessionManager.inMemory(),
  settingsManager: SettingsManager.inMemory(),
});

// Run prompts
session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});
await session.prompt("Hello");
```

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `modelRuntime` | Runtime using `agentDir/auth.json` and `models.json` | Canonical model and authentication runtime |
| `cwd` | `process.cwd()` | Working directory |
| `agentDir` | `~/.pi/agent` | Config directory |
| `model` | From settings/first available | Model to use |
| `thinkingLevel` | From settings/"off" | off, low, medium, high |
| `tools` | `["read", "bash", "edit", "write"]` built-ins | Allowlist tool names across built-in, extension, and custom tools |
| `customTools` | `[]` | Additional tool definitions |
| `resourceLoader` | DefaultResourceLoader | Resource loader for extensions, skills, prompts, themes, and context files |
| `sessionManager` | `SessionManager.create(cwd)` | Persistence |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` | Settings overrides |

## Events

```typescript
session.subscribe((event) => {
  switch (event.type) {
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      break;
    case "tool_execution_start":
      console.log(`Tool: ${event.toolName}`);
      break;
    case "tool_execution_end":
      console.log(`Result: ${event.result}`);
      break;
    case "agent_settled":
      console.log("Done");
      break;
  }
});
```
