## Context

The existing `@jixo/proxy-plugin-gemini4droid` hook maps Anthropic Messages requests to Gemini `v1beta` and converts responses back to Anthropic Messages. It currently gates conversion on Droid-specific prompt markers. OpenAI Responses requests need the same Gemini endpoint to remember the downstream protocol and restore the corresponding response.

## Goals / Non-Goals

- Goals: support Messages and Responses over one configured Gemini forward; use Gemini native `v1beta` request paths; handle JSON and streaming responses; preserve Droid-specific behavior.
- Non-Goals: add Gemini Chat Completions translation, persistent Responses API state such as `previous_response_id`, or remote image fetching.

## Decisions

- Decision: use `@zenmux/rosetta-ai` 1.0.44 for generic Messages/Responses ↔ Gemini protocol conversion. It is Apache-2.0, was published on 2026-11-25, and exposes request, JSON response, and async streaming converters for both protocols.
- Decision: extend the existing Gemini hook rather than require competing hooks on one route. Detect the downstream format from the request JSON and store protocol, stream mode, model, and existing Droid context for response conversion.
- Decision: retain the in-repository converter for Droid-specific Messages requests because it includes cwd repair, Droid tool compatibility, and web-search handling. Use the maintained library for generic Messages requests and Responses requests.
- Decision: build the Gemini `v1beta/models/{model}:generateContent` URL from the configured upstream target, preserving any path prefix. Select `streamGenerateContent?alt=sse` for streaming requests.
- Decision: preserve configured upstream authentication headers, including Bearer authorization. Remove downstream-only protocol headers and set JSON/SSE headers appropriate to the upstream and downstream formats.
- Decision: flatten the converter's `GenerateContentParameters.config` into the native v1beta JSON request body and keep the proxy's configured upstream transport. The conversion package does not make the network request.
- Decision: retain final-target Gemini identity cleanup after protocol conversion. Responses `instructions` and Messages `system` become Gemini `systemInstruction` before the identity preamble is removed.
- Decision: if a protocol bridge removes the top-level JSON model because Gemini carries it in the target URL, provider capability validation falls back to the original request model.
- Alternatives considered: create a second hook package, which would require users to order two converters on one route and coordinate response state; reimplement Responses conversion, which duplicates maintained coverage for tools, multimodal content, and streaming.

## Risks / Trade-offs

- The existing hook buffers response bodies before conversion, so SSE event shape is preserved but events are delivered after the upstream response completes.
- The added package brings OpenAI, Anthropic, and Google SDK dependencies. The hook uses its plain request/response values and retains the existing proxy transport.
- Gemini function calls and Responses item events have different identifiers and lifecycles, so tests must cover tool calls and stream completion.
- Model-restricted forward groups must continue validating the source model after a protocol bridge moves the model into the Gemini URL.
- Requests using unsupported stateful fields such as `previous_response_id` cannot be fulfilled by this stateless Gemini bridge and must return a clear unsupported-request error.

## Migration Plan

Keep the existing package name and hook configuration. Existing Droid Messages requests continue to use the current conversion path. The same configured hook additionally recognizes ordinary Messages and Responses requests.

## Open Questions

- None.
