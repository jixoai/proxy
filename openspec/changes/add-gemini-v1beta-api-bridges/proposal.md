# Change: Add Gemini v1beta Bridges for Messages and Responses APIs

## Why

The Gemini forward currently converts Anthropic Messages requests only when it recognizes Droid-specific prompt markers, and it does not translate OpenAI Responses requests. The configured upstream supports Gemini's native `v1beta` API, so both downstream protocols need request and response conversion at the same Gemini endpoint.

## What Changes

- Extend the Gemini hook to recognize downstream Anthropic Messages and OpenAI Responses request bodies independently of agent-specific identity text.
- Convert both request formats to Gemini `generateContent` or `streamGenerateContent` requests on the configured `v1beta` base URL.
- Convert Gemini JSON and SSE responses back to the original downstream API format, including function calling, usage, and errors.
- Reuse a maintained Messages/Responses ↔ Gemini protocol conversion library rather than duplicate protocol mappings.
- Keep the existing final-target agent identity cleanup effective after either request format is translated.
- Preserve the existing Droid-specific Gemini behavior.

## Impact

- Affected specs: `gemini-v1beta-proxy` (new)
- Affected code: `packages/proxy-plugin-gemini4droid` request/response bridge and tests; post-hook model validation in `src/proxy-server.ts`.
