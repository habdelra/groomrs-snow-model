# Errors

## Error body

Errors raised by the API's own validation share one shape:

```json
{
  "error": "bad_request",
  "message": "season 2026 is not a northern season id (use 2025-26)"
}
```

| Field     | Type   | Description                                                         |
| --------- | ------ | ------------------------------------------------------------------- |
| `error`   | string | Stable, machine-readable code. Branch on this.                      |
| `message` | string | Human-readable explanation. Its wording may change; don't parse it. |
| `details` | any    | Optional extra data, for example the conflicting job id on a `409`. |

Validation messages for request bodies name the offending field:

```json
{
  "error": "bad_request",
  "message": "✖ Too big: expected number to be <=336\n  → at horizonHours"
}
```

## Error codes

| Status | `error`                | Returned by                                                                 | Meaning                                                                                                                                                                                            |
| ------ | ---------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`  | `unauthorized`         | every endpoint except `/health/live`                                        | No `Authorization: Bearer <key>` header, or a key that is unknown or revoked. The response has a `WWW-Authenticate: Bearer` header. See [authentication](overview.md#base-url-and-authentication). |
| `403`  | `forbidden`            | `POST /v1/resorts`                                                          | The key is valid but lacks the `can_add_resorts` permission. See [`POST /v1/resorts`](endpoints.md#post-v1resorts).                                                                                |
| `400`  | `bad_request`          | add resort, weather, initialize, refresh, observations (all three), results | A parameter or body field is missing, malformed or out of range. For an observation batch, also a `key` sent twice or `validTo` before `validFrom`. For a resort, also `summit` not above `base`.  |
| `404`  | `not_found`            | any endpoint with an id                                                     | No such resort, job, result, run or file. Malformed UUIDs are also `404`.                                                                                                                          |
| `409`  | `idempotency_conflict` | initialize, refresh, `POST` observations                                    | The `idempotencyKey` was already used for a different request. On initialize and refresh, `details.jobId` is the existing job. An observation batch's `409` has no `details`.                      |
| `409`  | `resort_exists`        | `POST /v1/resorts`                                                          | A resort with that `id` already exists with a different config. Resorts are never replaced. `details.configVersion` is the existing resort's.                                                      |
| `502`  | `weather_unavailable`  | weather                                                                     | Open-Meteo could not supply the requested window.                                                                                                                                                  |
| `503`  | (none)                 | `/health`                                                                   | A dependency is down. The body is the normal health document with `ok: false`.                                                                                                                     |

Example `409`:

```json
{
  "error": "idempotency_conflict",
  "message": "idempotency key initialize/vail-co/2025-26 was already used for a different request (job 9465f067-3c87-4485-bb32-0d1af5c3fd6c)",
  "details": { "jobId": "9465f067-3c87-4485-bb32-0d1af5c3fd6c" }
}
```

Example `409` from [`POST /v1/resorts/:id/observations`](endpoints.md#post-v1resortsidobservations), resending a stored batch's key with a different `through` (live stack):

```json
{
  "error": "idempotency_conflict",
  "message": "idempotency key docs/blue-mountain-pa/obs/2026-02-21T12:00Z was already used for a different batch of observations"
}
```

Example `400` for an observation batch. The message gives the record's index, and the field when it can (`→ at observations[0].validFrom` for a time with an offset, `→ at observations[0].skiDay` for a malformed day):

```json
{
  "error": "bad_request",
  "message": "✖ a reported base depth needs depthCm\n  → at observations[2]"
}
```

An unknown `kind`, `status`, `source` or `location` gives only `"✖ Invalid input\n  → at observations[0]"`, without the field's name.

## Framework errors

Some malformed requests are rejected by the HTTP framework (Fastify) before they reach the API, and use Fastify's body instead:

```json
{
  "statusCode": 400,
  "code": "FST_ERR_CTP_INVALID_JSON_BODY",
  "error": "Bad Request",
  "message": "Body is not valid JSON but content-type is set to 'application/json'"
}
```

This happens for invalid JSON (`FST_ERR_CTP_INVALID_JSON_BODY`), an empty body sent with `content-type: application/json` (`FST_ERR_CTP_EMPTY_JSON_BODY`), a content type other than JSON or plain text (`415`, `FST_ERR_CTP_INVALID_MEDIA_TYPE`), and unknown routes (`404`, no `code`). Unexpected server errors return `500` in the same format. Clients should treat any non-2xx response as an error and read `error`/`message` if they're present.

## Errors inside jobs

Problems found while a job runs (an uninitialized season, missing weather, a SNOWPACK crash) don't come back as HTTP errors. The job finishes as `blocked` or `failed`, with an `error` object. See [Jobs](jobs.md#blocked-reasons).
