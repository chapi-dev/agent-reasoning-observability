# 7 · The APIM policy, line by line

This is the policy fragment **`reasoning-telemetry`** exactly as it runs in Azure API Management (exported from the gateway: APIM → **APIs → Policy fragments → reasoning-telemetry → Policy editor**). The same file is [`apim/reasoning-telemetry.fragment.xml`](../apim/reasoning-telemetry.fragment.xml).

It is switched on for an API with **one line** in the API policy's `outbound` section:

```xml
<outbound>
    <base />
    <include-fragment fragment-id="reasoning-telemetry" />
</outbound>
```

It also uses two **named values** (APIM → APIs → Named values):

| Named value | Example | Used for |
|---|---|---|
| `eventhub-namespace` | `my-namespace` | Builds the Event Hubs URLs (lines 28 and 83) |
| `capture-reasoning` | `true` / `false` | Opt-in switch for sending reasoning summaries (line 81) |

## The policy

```xml
<!--
  Policy fragment "reasoning-telemetry" for an Azure API Management AI gateway.
  Add ONE line to the outbound section of any LLM API policy:
      <include-fragment fragment-id="reasoning-telemetry" />

  For every successful, non-streaming model response it logs:
    hub apim-llm        model, tokens (input / output / REASONING / cached), reasoning effort,
                            latency, agent (x-agent-name header) and the W3C traceparent
    hub apim-reasoning  ONLY when the named value capture-reasoning = true and the model returned
                            reasoning summaries (Responses API with reasoning.summary): the summary
                            text, to a separate Event Hub that lands in a restricted table
  Works with the Responses API (output_tokens_details) and Chat Completions (completion_tokens_details).
  Streaming responses are not parsed: use llm-emit-token-metric for their token counts.
  Join to the agent: the TraceId of the W3C traceparent matches the agent's trace. API Management's own
  W3C correlation rewrites the parent span id before any policy runs, so the agent also sends its chat
  span id in x-agent-span-id (logged as agentSpanId) for the span-level join.
  Delivery: send-one-way-request (fire-and-forget) to the Event Hubs REST API with the gateway's
  managed identity ("Azure Event Hubs Data Sender"). Namespace network: selected networks, default Deny,
  the gateway's IP allowed, trusted services on (with public access Disabled the requests are
  rejected; the log-to-eventhub logger did not deliver to a private namespace).
  Named values: eventhub-namespace, capture-reasoning.
-->
<fragment>
	<choose>
		<when condition="@(context.Response.StatusCode == 200 && context.Response.Headers.GetValueOrDefault("Content-Type", "").Contains("application/json"))">
			<set-variable name="llm-response" value="@(context.Response.Body.As<JObject>(preserveContent: true))" />
			<send-one-way-request mode="new">
				<set-url>https://{{eventhub-namespace}}.servicebus.windows.net/apim-llm/messages</set-url>
				<set-method>POST</set-method>
				<set-header name="Content-Type" exists-action="override">
					<value>application/json</value>
				</set-header>
				<set-body>@{
        var r = (JObject)context.Variables["llm-response"];
        var u = r["usage"] as JObject ?? new JObject();
        var outDetails = (u["output_tokens_details"] ?? u["completion_tokens_details"]) as JObject;
        var inDetails = (u["input_tokens_details"] ?? u["prompt_tokens_details"]) as JObject;
        var effort = r["reasoning"] is JObject ? (string)r["reasoning"]["effort"] : null;
        return new JObject(
          new JProperty("time", DateTime.UtcNow.ToString("o")),
          new JProperty("gateway", context.Deployment.ServiceName),
          new JProperty("region", context.Deployment.Region),
          new JProperty("requestId", context.RequestId.ToString()),
          new JProperty("traceparent", context.Request.Headers.GetValueOrDefault("traceparent", "")),
          new JProperty("agentSpanId", context.Request.Headers.GetValueOrDefault("x-agent-span-id", "")),
          new JProperty("agent", context.Request.Headers.GetValueOrDefault("x-agent-name", "unknown")),
          new JProperty("subscription", context.Subscription == null ? "" : context.Subscription.Name),
          new JProperty("api", context.Api.Name),
          new JProperty("operation", context.Request.Url.Path),
          new JProperty("model", context.Response.Headers.GetValueOrDefault("x-ms-served-model", (string)r["model"] ?? "")),
          new JProperty("deployment", (string)r["model"] ?? ""),
          new JProperty("reasoningEffort", effort ?? ""),
          new JProperty("status", context.Response.StatusCode),
          new JProperty("durationMs", (int)context.Elapsed.TotalMilliseconds),
          new JProperty("inputTokens", (int?)(u["input_tokens"] ?? u["prompt_tokens"]) ?? 0),
          new JProperty("outputTokens", (int?)(u["output_tokens"] ?? u["completion_tokens"]) ?? 0),
          new JProperty("reasoningTokens", outDetails == null ? 0 : ((int?)outDetails["reasoning_tokens"] ?? 0)),
          new JProperty("cachedTokens", inDetails == null ? 0 : ((int?)inDetails["cached_tokens"] ?? 0))
        ).ToString(Newtonsoft.Json.Formatting.None);
      }</set-body>
				<authentication-managed-identity resource="https://eventhubs.azure.net" />
			</send-one-way-request>
			<set-variable name="llm-reasoning-parts" value="@{
        var r = (JObject)context.Variables["llm-response"];
        var parts = new JArray();
        var output = r["output"] as JArray;
        if (output != null) {
          foreach (var item in output) {
            if ((string)item["type"] != "reasoning") { continue; }
            var summary = item["summary"] as JArray;
            if (summary == null) { continue; }
            foreach (var s in summary) {
              var text = (string)s["text"];
              if (!string.IsNullOrEmpty(text)) { parts.Add(new JObject(new JProperty("type", "reasoning"), new JProperty("content", text))); }
            }
          }
        }
        return parts.ToString(Newtonsoft.Json.Formatting.None);
      }" />
			<choose>
				<when condition="@("{{capture-reasoning}}" == "true" && (string)context.Variables["llm-reasoning-parts"] != "[]")">
					<send-one-way-request mode="new">
						<set-url>https://{{eventhub-namespace}}.servicebus.windows.net/apim-reasoning/messages</set-url>
						<set-method>POST</set-method>
						<set-header name="Content-Type" exists-action="override">
							<value>application/json</value>
						</set-header>
						<set-body>@{
            var r = (JObject)context.Variables["llm-response"];
            return new JObject(
              new JProperty("time", DateTime.UtcNow.ToString("o")),
              new JProperty("gateway", context.Deployment.ServiceName),
              new JProperty("requestId", context.RequestId.ToString()),
              new JProperty("traceparent", context.Request.Headers.GetValueOrDefault("traceparent", "")),
              new JProperty("agentSpanId", context.Request.Headers.GetValueOrDefault("x-agent-span-id", "")),
              new JProperty("agent", context.Request.Headers.GetValueOrDefault("x-agent-name", "unknown")),
              new JProperty("model", context.Response.Headers.GetValueOrDefault("x-ms-served-model", (string)r["model"] ?? "")),
              new JProperty("parts", JArray.Parse((string)context.Variables["llm-reasoning-parts"]))
            ).ToString(Newtonsoft.Json.Formatting.None);
          }</set-body>
						<authentication-managed-identity resource="https://eventhubs.azure.net" />
					</send-one-way-request>
				</when>
			</choose>
		</when>
	</choose>
</fragment>
```

## What each part does

Line numbers match [the file on GitHub](../apim/reasoning-telemetry.fragment.xml), which shows them (for example [line 57](../apim/reasoning-telemetry.fragment.xml#L57), the reasoning tokens).

### Lines 1–22 · Header comment
Documentation only. It says what the fragment logs, which APIs it supports, how it joins the agent's traces, and how it delivers.

### Line 25 · Run only on successful JSON responses
```xml
<when condition="@(context.Response.StatusCode == 200 && context.Response.Headers.GetValueOrDefault("Content-Type", "").Contains("application/json"))">
```
The fragment runs in **outbound**, after the model has answered.
- **Errors** are skipped: their bodies carry no usage.
- **Streaming responses** (`text/event-stream`) are skipped: the body arrives in chunks and can't be parsed as one JSON document. For those, `llm-emit-token-metric` in the inbound section still counts tokens, reasoning tokens included.

### Line 26 · Read the model's response once, without consuming it
```xml
<set-variable name="llm-response" value="@(context.Response.Body.As<JObject>(preserveContent: true))" />
```
- `As<JObject>` parses the body into a JSON object (Newtonsoft.Json).
- **`preserveContent: true`** matters: without it, reading the body consumes it and the client would get an empty response.
- The parsed object goes into the context variable `llm-response`, so both events reuse it without parsing twice.

### Lines 27–62 · Event 1: usage of every call → hub `apim-llm`
```xml
<send-one-way-request mode="new">
    <set-url>https://{{eventhub-namespace}}.servicebus.windows.net/apim-llm/messages</set-url>
    <set-method>POST</set-method>
    ...
    <authentication-managed-identity resource="https://eventhubs.azure.net" />
</send-one-way-request>
```
| Line | Why |
|---|---|
| 27 `send-one-way-request mode="new"` | **Fire-and-forget.** The gateway doesn't wait for Event Hubs, so the client sees no extra latency. `mode="new"` builds a new request instead of copying the client's. |
| 28 `set-url` | The [Event Hubs REST "send event"](https://learn.microsoft.com/rest/api/eventhub/send-event) endpoint of hub `apim-llm`. `{{eventhub-namespace}}` is replaced by the named value. |
| 30–32 `Content-Type: application/json` | The event body is JSON. |
| 61 `authentication-managed-identity resource="https://eventhubs.azure.net"` | **No keys.** The gateway's managed identity gets an Entra token for Event Hubs and adds it as `Authorization: Bearer …`. The identity needs **Azure Event Hubs Data Sender** on the hub. |

**The event body (lines 33–60):**

| Line | Code | Meaning |
|---|---|---|
| 34 | `var r = (JObject)context.Variables["llm-response"]` | The model's response parsed on line 26 |
| 35 | `var u = r["usage"] as JObject ?? new JObject()` | The `usage` block, or an empty one if absent, so the code never fails |
| 36 | `outDetails = output_tokens_details ?? completion_tokens_details` | Where **reasoning tokens** live: `output_tokens_details` in the Responses API, `completion_tokens_details` in Chat Completions |
| 37 | `inDetails = input_tokens_details ?? prompt_tokens_details` | Where **cached tokens** live, in each API |
| 38 | `effort = r["reasoning"]["effort"]` | The reasoning effort the model applied (`low`, `medium`, `high`). The Responses API echoes it; Chat Completions doesn't, so it stays empty there |
| 40 | `time` | Timestamp at the gateway (UTC, ISO 8601) |
| 41–42 | `gateway`, `region` | Which gateway and region served the call |
| 43 | `requestId` | APIM's request id, also the key when there is no trace |
| 44 | `traceparent` | The caller's **W3C trace context**. Its TraceId equals the agent's OpenTelemetry trace |
| 45 | `agentSpanId` (header `x-agent-span-id`) | The agent's `chat` span id. Needed because APIM's own W3C correlation **rewrites the traceparent's parent id before any policy runs**; with this, the gateway record joins the exact agent span |
| 46 | `agent` (header `x-agent-name`) | The agent's name (`unknown` if not sent) |
| 47 | `subscription` | The APIM subscription, **one per agent**, which also scopes `llm-token-limit` |
| 48–49 | `api`, `operation` | API and path (`/openai/v1/responses`, `/openai/deployments/…/chat/completions`) |
| 50 | `model` = header `x-ms-served-model` | The **real model and version** (`gpt-5.4-mini-2026-03-17`) that Azure OpenAI reports, which you can price. The body's `model` is the deployment name |
| 51 | `deployment` = body `model` | The deployment name (`reasoning-mini`) |
| 52 | `reasoningEffort` | From line 38 |
| 53–54 | `status`, `durationMs` | HTTP status and gateway-to-backend latency (`context.Elapsed`) |
| 55–56 | `inputTokens`, `outputTokens` | `input_tokens` / `output_tokens` (Responses) or `prompt_tokens` / `completion_tokens` (Chat). **Output includes reasoning tokens.** |
| 57 | **`reasoningTokens`** | `outDetails.reasoning_tokens`: the tokens the model spent reasoning, billed at the output price |
| 58 | `cachedTokens` | `inDetails.cached_tokens` |
| 59 | `.ToString(Formatting.None)` | One compact JSON line per event |

Example of what lands in hub `apim-llm`:

```json
{"time":"2026-12-22T13:58:49Z","gateway":"my-gateway.azure-api.net","region":"Sweden Central","requestId":"0b0805a8-…",
 "traceparent":"00-a5384915bc464e6a5efcf7f0759926b7-…-01","agentSpanId":"d287d9bac83c92a1","agent":"billing-specialist",
 "subscription":"agent billing-specialist","api":"AI Gateway","operation":"/openai/v1/responses",
 "model":"gpt-5.4-mini-2026-03-17","deployment":"reasoning-mini","reasoningEffort":"medium","status":200,"durationMs":2027,
 "inputTokens":21,"outputTokens":193,"reasoningTokens":53,"cachedTokens":0}
```

### Lines 63–79 · Extract the reasoning summaries
```csharp
foreach (var item in output) {
    if ((string)item["type"] != "reasoning") { continue; }
    foreach (var s in item["summary"]) { parts.Add({ "type": "reasoning", "content": s["text"] }); }
}
```
- With `"reasoning": {"summary": "auto"}` in the request, the Responses API returns `output[]` items of `type: "reasoning"`, each with `summary[].text`.
- The loop collects every summary text as an OpenTelemetry **`ReasoningPart`** (`{"type":"reasoning","content":"…"}`): the same shape the agent emits, so both land in the same table.
- The result is kept as a JSON string in `llm-reasoning-parts`. It is `[]` when there is nothing, for example with Chat Completions or when no summary was requested.

### Lines 80–104 · Event 2: the summary → hub `apim-reasoning` (opt-in)
```xml
<when condition="@("{{capture-reasoning}}" == "true" && (string)context.Variables["llm-reasoning-parts"] != "[]")">
```
- It only sends if the named value **`capture-reasoning` is `true`** and there is at least one summary.
- Turn summary capture on or off by changing the named value, without editing the policy.
- It goes to a **separate hub** (`apim-reasoning`), so content never mixes with usage data. In Fabric it lands in `GenAIContentRestricted`, protected with restricted view access.
- The body (lines 89–99) carries the same join keys (`requestId`, `traceparent`, `agentSpanId`, `agent`, `model`) plus `parts`.
- Same delivery: one-way POST with the gateway's managed identity (line 101).

Example of what lands in hub `apim-reasoning`:

```json
{"time":"2026-12-22T14:02:35Z","gateway":"my-gateway.azure-api.net","requestId":"080a3970-…","traceparent":"00-6739…-01",
 "agentSpanId":"7d23c48833371ad7","agent":"care-orchestrator","model":"gpt-5.4-mini-2026-03-17",
 "parts":[{"type":"reasoning","content":"**Listing mobile transfer checks**\n\nI need to provide …"}]}
```

## What has to exist for it to work

| Item | Where |
|---|---|
| Event Hubs namespace with hubs `apim-llm` and `apim-reasoning` | Azure |
| **Azure Event Hubs Data Sender** for the API Management managed identity | On both hubs |
| Event Hubs network: *selected networks*, default **Deny**, the gateway's public IP allowed, trusted services on (private endpoint for the Fabric-side reader) | Namespace → Networking |
| Named values `eventhub-namespace` and `capture-reasoning` | API Management |
| The `include-fragment` line in the API policy outbound | API Management |
| Agents send `x-agent-name`, `traceparent` and `x-agent-span-id`, and request `reasoning.summary` | Agent code ([`samples/python/gateway_call.py`](../samples/python/gateway_call.py)) |
| A reader that lands both hubs in Eventhouse, plus the KQL that parses them | [`collector/eventhub-reader.yaml`](../collector/eventhub-reader.yaml), [`kql/04-gateway.kql`](../kql/04-gateway.kql) |

## How to check it is running

APIM **trace** of one call: debug credentials (`listDebugCredentials`), header `Apim-Debug-Authorization`, then `listTrace`. In the outbound section you should see:

```
include-fragment: Entering policy fragment 'reasoning-telemetry'
set-variable: llm-response ...
authentication-managed-identity: Obtaining managed identity token ... for https://eventhubs.azure.net audience succeeded.
send-one-way-request: One way request was successfully send to https://<namespace>.servicebus.windows.net/apim-llm/messages.
...
send-one-way-request: One way request was successfully send to https://<namespace>.servicebus.windows.net/apim-reasoning/messages.
include-fragment: Leaving policy fragment 'reasoning-telemetry'
```

Then in Eventhouse: `GatewayLlmCalls | take 10` and `GenAIContentRestricted | where Service startswith "apim:" | take 10`.