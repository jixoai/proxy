## 1. Request Conversion

- [x] 1.1 Add reliable request-format detection for Anthropic Messages and OpenAI Responses.
- [x] 1.2 Add `@zenmux/rosetta-ai` and use its Messages/Responses to Gemini request converters for generic requests.
- [x] 1.3 Build the Gemini v1beta endpoint URL, select streaming mode, and preserve upstream authentication and path prefixes.
- [x] 1.4 Flatten the converted Google SDK config into the native v1beta JSON request body.
- [x] 1.5 Map Messages `output_config.effort` to Gemini thinking budgets while retaining Responses effort conversion.

## 2. Response Conversion

- [x] 2.1 Persist downstream protocol and request metadata in the hook store.
- [x] 2.2 Convert Gemini JSON responses and errors with the matching Messages/Responses converter.
- [x] 2.3 Adapt Gemini SSE chunks through the matching converter and serialize downstream SSE events.

## 3. Verification

- [x] 3.1 Add unit tests for Messages and Responses request/response conversion.
- [x] 3.2 Add plugin tests for protocol detection, passthrough, auth/header handling, and response-state correlation.
- [x] 3.3 Verify recognized agent identity preambles are removed after both request formats are translated.
- [x] 3.4 Verify model-restricted forwards still accept a translated model carried in the Gemini URL.
- [x] 3.5 Run plugin tests and TypeScript checks.
- [x] 3.6 Verify low, medium, high, and xhigh effort values reach the Gemini v1beta request body.
