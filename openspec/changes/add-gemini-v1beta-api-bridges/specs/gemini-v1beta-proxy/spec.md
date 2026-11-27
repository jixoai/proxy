## ADDED Requirements

### Requirement: Gemini v1beta downstream protocol bridges

The Gemini hook MUST translate Anthropic Messages and OpenAI Responses requests to Gemini v1beta `generateContent` or `streamGenerateContent` requests, then return the response in the same downstream protocol as the originating request. The hook MUST preserve the existing Droid-specific conversion behavior and configured upstream authentication.

#### Scenario: Anthropic Messages non-stream request

- **WHEN** a configured Gemini forward receives a valid Anthropic Messages JSON request with streaming disabled
- **THEN** the hook sends a Gemini v1beta `generateContent` request and converts the Gemini JSON response to Anthropic Messages JSON

#### Scenario: Anthropic Messages stream request

- **WHEN** a configured Gemini forward receives a valid Anthropic Messages JSON request with streaming enabled
- **THEN** the hook sends Gemini `streamGenerateContent` and returns Anthropic Messages SSE events

#### Scenario: OpenAI Responses non-stream request

- **WHEN** a configured Gemini forward receives a valid OpenAI Responses JSON request with streaming disabled
- **THEN** the hook sends a Gemini v1beta `generateContent` request and returns a Responses API JSON response

#### Scenario: OpenAI Responses stream request

- **WHEN** a configured Gemini forward receives a valid OpenAI Responses JSON request with streaming enabled
- **THEN** the hook sends Gemini `streamGenerateContent` and returns Responses API SSE events

#### Scenario: Reasoning effort conversion

- **WHEN** a Messages request includes `output_config.effort` or a Responses request includes `reasoning.effort`
- **THEN** the hook maps the requested effort to Gemini `generationConfig.thinkingConfig` in the v1beta request

#### Scenario: Tool call round trip

- **WHEN** a downstream request declares function tools and Gemini returns one or more function calls
- **THEN** the hook returns protocol-valid downstream function call items with their names and arguments

#### Scenario: Upstream authentication

- **WHEN** the configured Gemini forward uses Bearer authorization or Gemini API-key headers
- **THEN** the hook preserves the configured credential in the form expected by the upstream

#### Scenario: Gemini agent identity cleanup after translation

- **WHEN** either downstream protocol includes a recognized agent identity preamble and the translated request targets a Gemini model
- **THEN** the existing identity cleanup removes only the preamble from Gemini system instructions and preserves the remaining instructions

#### Scenario: Listed provider validates a translated Gemini model

- **WHEN** a model-restricted forward translates a supported source model to Gemini v1beta and the model is encoded in the target URL
- **THEN** provider validation uses the original or mapped model name and allows the compatible Gemini forward

#### Scenario: Unrecognized downstream request

- **WHEN** a request does not match Anthropic Messages or OpenAI Responses
- **THEN** the hook passes the request through without changing its body, URL, or headers
