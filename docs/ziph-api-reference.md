# Ziph API Reference

**Version:** 1.0.0 · **OpenAPI:** 3.1.0 · **Base URL:** `https://api.ziph.dev` (HTTPS, JSON requests and responses)

Send WhatsApp and SMS messages, check their status, and receive incoming WhatsApp messages through webhooks.

Use the dashboard to manage channels, API keys, webhook endpoints, and billing. See the quickstart, message guide, webhook guide, and billing guide for setup and usage details.

---

## Contents

1. [Overview](#1-overview)
2. [Messages](#2-messages)
   - [List messages](#21-list-messages)
   - [Send a message](#22-send-a-message)
   - [Get message details](#23-get-message-details)
3. [Webhook events](#3-webhook-events)
   - [Receive a WhatsApp message](#31-receive-a-whatsapp-message)
4. [Models](#4-models)
5. [Error codes](#5-error-codes)

---

## 1. Overview

### Authentication

Include the header below with every request. Create a key in **API Keys** and keep it on your server. The secret is shown only once.

```http
Authorization: Bearer <api_key>
```

### Requests and responses

- The API is versioned under `/v1` and uses JSON.
- Successful responses contain `data` and `meta`.
- Errors contain `data: null`, `error`, and `meta`.
- Save `meta.request_id` when troubleshooting.

### Idempotency

Each new message needs a unique `Idempotency-Key`. If a request times out, retry with the **same key and unchanged request body** to avoid sending twice. See [Send a message](#22-send-a-message) for limits, response codes, and examples.

### Delivery and incoming messages

- An accepted message may not have been delivered yet. Check its status using the message endpoints.
- SMS delivery receipts are unavailable.
- Incoming webhooks are best-effort, with no automatic retries or replay. Verify their signatures and store any history your application needs.
- Message records do not include message bodies or full recipient numbers.

### Endpoint summary

| Method | Path | Operation ID | Purpose |
|--------|------|--------------|---------|
| `GET` | `/v1/messages` | `list_messages` | List messages, newest first |
| `POST` | `/v1/messages` | `send_message` | Send a WhatsApp or SMS message |
| `GET` | `/v1/messages/{id}` | `get_message` | Get a message and its status history |
| `POST` | Webhook: `message.received` | `message_received` | Incoming WhatsApp message (sent *to you*) |

---

## 2. Messages

Send messages and track their status. All message endpoints require authentication (`apiKeyAuth`: HTTP bearer, `Authorization: Bearer <api_key>`).

### 2.1 List messages

`GET /v1/messages`

List your workspace's messages, newest first. Pass `data.next_cursor` as `before` for the next page, keeping the same filters. A `null` cursor means there are no more results.

#### Query parameters

| Name | Type | Description |
|------|------|-------------|
| `limit` | integer (1–100, default `50`) | Maximum number of messages to return. |
| `before` | string | Use `next_cursor` from the previous page. |
| `status` | enum: [`MessageStatus`](#messagestatus) | Return only messages with this status. |
| `channel_type` | `"whatsapp"` \| `"sms"` | Return only messages sent through this channel type. |
| `channel_id` | string (uuid) | Return only messages sent through this channel. |
| `recipient` | string | Filter by the **full** recipient number. Partial matching is not supported. |

#### Request example

```bash
curl 'https://api.ziph.dev/v1/messages?limit=50&recipient=%2B23276123456' \
  --header 'Authorization: Bearer YOUR_SECRET_TOKEN'
```

#### Responses

| Status | Meaning |
|--------|---------|
| `200` | Page of messages ([`MessageListEnvelope`](#envelopes)) |
| `400` | Invalid request (`VALIDATION_ERROR`). Correct the input described by `error.message`. |
| `401` | Error response |
| `500` | The operation could not be completed or its outcome could not be recorded (`INTERNAL_SERVER_ERROR`). |

**200 example**

```json
{
  "data": {
    "messages": [
      {
        "id": "9d52013b-d480-4faf-8e3d-1f549b14437c",
        "channel_id": null,
        "channel_type": "sms",
        "recipient_masked": "+232*****456",
        "status": "accepted",
        "provider_message_id": "EXAMPLE_PROVIDER_ID",
        "failure_code": null,
        "created_at": "2026-11-19T10:00:00Z",
        "updated_at": "2026-11-19T10:00:01Z"
      }
    ],
    "next_cursor": null
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:02Z"
  }
}
```

**400 example**

```json
{
  "data": null,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Include an Idempotency-Key header."
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:00Z"
  }
}
```

---

### 2.2 Send a message

`POST /v1/messages`

Send a WhatsApp or SMS message using an API key.

- **WhatsApp** requires an active trial or paid plan and available message allowance.
- **SMS** uses a separate segment balance and does not require a WhatsApp plan.
- Acceptance does **not** confirm delivery; SMS delivery status is unavailable.

#### Headers

| Name | Required | Description |
|------|----------|-------------|
| `Idempotency-Key` | Yes (string, 1–255 chars) | Use a unique key per message. Retry with the same key and unchanged request to avoid duplicate sends or charges. A changed request returns `409 IDEMPOTENCY_CONFLICT`. |
| `Content-Type` | Yes | `application/json` |
| `Authorization` | Yes | `Bearer <api_key>` |

#### Request body: `SendMessageRequest`

Send WhatsApp text or an image with optional typed actions, or text with a menu. Each WhatsApp message uses one unit. For SMS, send text only and omit `channel_id`, `actions`, `image`, and `menu`. There are no compatibility aliases, and only one JSON object is accepted. No additional properties are allowed.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `channel_type` | `"whatsapp"` \| `"sms"` | Yes | WhatsApp or SMS. |
| `to` | string (min 1) | Yes | Recipient number in international format. |
| `text` | string (max 4096) | Conditional | Required without an image. Server enforces 1–4096 UTF-8 bytes. Actions and menus require non-whitespace text. With an image, omit it or leave it empty and use `image.caption`. |
| `channel_id` | string \| null (uuid) | No | Your WhatsApp channel ID. Uses your default channel if omitted. Omit for SMS. |
| `image` | [`MessageImage`](#messageimage) | No | WhatsApp image (JPEG or PNG, up to 5 MiB). |
| `actions` | array of [`MessageAction`](#messageaction) (1–3) | No | WhatsApp only. Omit when unused; `null` and empty arrays are invalid. Experimental and client-dependent rendering. |
| `menu` | [`MessageMenu`](#messagemenu) | No | Single-select WhatsApp text menu. Experimental and client-dependent rendering. |

> **WhatsApp-only fields:** `channel_id`, `image`, `actions`, and `menu` must be omitted for SMS.

#### Request examples

**WhatsApp text**

```bash
curl https://api.ziph.dev/v1/messages \
  --request POST \
  --header 'Idempotency-Key: msg_8f2c7d4e-38bb-4fd9-93c0-ae0a63f16e09' \
  --header 'Content-Type: application/json' \
  --header 'Authorization: Bearer YOUR_SECRET_TOKEN' \
  --data '{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "text": "Your order is ready."
}'
```

**SMS text**

```json
{
  "channel_type": "sms",
  "to": "+23276123456",
  "text": "Your verification code is 482913."
}
```

**WhatsApp image** (replace the illustrative URL)

```json
{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "image": {
    "url": "https://example.com/order.jpg",
    "caption": "Your order is ready."
  }
}
```

**WhatsApp reply actions**

```json
{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "text": "Can you confirm your appointment?",
  "actions": [
    { "id": "confirm", "label": "Confirm" },
    { "id": "cancel", "label": "Cancel" }
  ]
}
```

**WhatsApp flat menu**

```json
{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "text": "Which service do you need?",
  "menu": {
    "label": "Choose a service",
    "options": [
      { "id": "book", "label": "Book an appointment" },
      { "id": "reschedule", "label": "Reschedule" }
    ]
  }
}
```

**WhatsApp grouped menu**

```json
{
  "channel_type": "whatsapp",
  "to": "+23276123456",
  "text": "Which service do you need?",
  "menu": {
    "label": "Choose a service",
    "groups": [
      {
        "label": "Appointments",
        "options": [
          { "id": "book", "label": "Book an appointment" },
          { "id": "reschedule", "label": "Reschedule" }
        ]
      }
    ]
  }
}
```

#### Responses

| Status | Meaning | Notes |
|--------|---------|-------|
| `200` | Existing result for this idempotency key; no new message sent. | The record may now be `accepted`, `delivered`, `read`, `failed`, or `unknown`. Includes `Location` header. |
| `201` | Message accepted for sending, not confirmed delivered. | Includes `Location` header (URL for message details and status). |
| `202` | The message for this idempotency key is still processing. | Includes `Location` header. |
| `400` | Invalid request (`VALIDATION_ERROR`). | Correct the input described by `error.message`. |
| `401` | Error response | |
| `402` | An active WhatsApp trial or paid plan is required (`PLAN_EXPIRED`). | |
| `404` | Resource not found in your organization (`NOT_FOUND`). | |
| `409` | Idempotency key conflict or disconnected channel. | Check `error.code` (`IDEMPOTENCY_CONFLICT`, `CHANNEL_DISCONNECTED`). |
| `422` | Unsupported capability, channel type mismatch, or definite provider rejection (`PROVIDER_REJECTED`). | Check `error.code`. |
| `429` | Not enough WhatsApp messages or SMS segments remaining (`MESSAGE_QUOTA_EXCEEDED`). | |
| `500` | The operation could not be completed or its outcome could not be recorded (`INTERNAL_SERVER_ERROR`). | Retry sends only with the original key and unchanged request. |
| `502` | Send outcome could not be confirmed (`SEND_OUTCOME_UNKNOWN`). | Quota remains reserved. Inspect or retry with the same idempotency key and unchanged request; **never use a new key for an uncertain send.** |
| `503` | Service or messaging provider unavailable. | `SERVICE_UNAVAILABLE`, `PROVIDER_UNAVAILABLE`, or `CHANNEL_TYPE_UNAVAILABLE`. |
| `504` | A provider operation timed out before dispatch (`PROVIDER_TIMEOUT`). | Timeouts *after* dispatch return `SEND_OUTCOME_UNKNOWN` instead. |

**201 example: accepted SMS, not confirmed delivered**

```json
{
  "data": {
    "id": "9d52013b-d480-4faf-8e3d-1f549b14437c",
    "channel_id": null,
    "channel_type": "sms",
    "recipient_masked": "+232*****456",
    "status": "accepted",
    "provider_message_id": "EXAMPLE_PROVIDER_ID",
    "failure_code": null,
    "created_at": "2026-11-19T10:00:00Z",
    "updated_at": "2026-11-19T10:00:01Z"
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:01Z"
  }
}
```

**202 example: still processing**

```json
{
  "data": {
    "id": "9d52013b-d480-4faf-8e3d-1f549b14437c",
    "channel_id": null,
    "channel_type": "sms",
    "recipient_masked": "+232*****456",
    "status": "processing",
    "provider_message_id": null,
    "failure_code": null,
    "created_at": "2026-11-19T10:00:00Z",
    "updated_at": "2026-11-19T10:00:00Z"
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:00Z"
  }
}
```

**409 example: same key, different content**

```json
{
  "data": null,
  "error": {
    "code": "IDEMPOTENCY_CONFLICT",
    "message": "This Idempotency-Key was already used with different content."
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:00Z"
  }
}
```

**409 example: channel needs pairing**

```json
{
  "data": null,
  "error": {
    "code": "CHANNEL_DISCONNECTED",
    "message": "Channel is not paired. Connect a device before sending."
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:00Z"
  }
}
```

---

### 2.3 Get message details

`GET /v1/messages/{id}`

Get a message and its status history, **oldest update first**. Only messages in the API key's workspace are accessible. See the Messages guide for status meanings and provider limitations.

#### Path parameters

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string (uuid) | Yes | Message ID. |

#### Request example

```bash
curl https://api.ziph.dev/v1/messages/123e4567-e89b-12d3-a456-426614174000 \
  --header 'Authorization: Bearer YOUR_SECRET_TOKEN'
```

#### Responses

| Status | Meaning |
|--------|---------|
| `200` | Message and status history ([`MessageDetailEnvelope`](#envelopes)) |
| `400` | Invalid request (`VALIDATION_ERROR`). Correct the input described by `error.message`. |
| `401` | Error response |
| `404` | Resource not found in your organization (`NOT_FOUND`). |
| `500` | The operation could not be completed or its outcome could not be recorded (`INTERNAL_SERVER_ERROR`). |

**200 example**

```json
{
  "data": {
    "id": "9d52013b-d480-4faf-8e3d-1f549b14437c",
    "channel_id": null,
    "channel_type": "sms",
    "recipient_masked": "+232*****456",
    "status": "accepted",
    "provider_message_id": "EXAMPLE_PROVIDER_ID",
    "failure_code": null,
    "created_at": "2026-11-19T10:00:00Z",
    "updated_at": "2026-11-19T10:00:01Z",
    "events": [
      {
        "id": "27e2c072-567c-414b-8c7b-6e3f6377f904",
        "status": "processing",
        "failure_code": null,
        "occurred_at": "2026-11-19T10:00:00Z"
      },
      {
        "id": "ccf17749-ff61-4265-90a4-d2c7e645c409",
        "status": "accepted",
        "failure_code": null,
        "occurred_at": "2026-11-19T10:00:01Z"
      }
    ]
  },
  "meta": {
    "request_id": "example-request-id",
    "timestamp": "2026-11-19T10:00:02Z"
  }
}
```

---

## 3. Webhook events

Events Ziph sends to your configured HTTPS endpoints. Configure endpoints in the dashboard (**Webhooks**); see the webhook guide for receiver setup.

### 3.1 Receive a WhatsApp message

`POST` · webhook event `message.received` · operation ID `message_received`

Ziph POSTs this event to your configured HTTPS endpoint for supported **direct WhatsApp text messages** and **quick-reply/list selections**. This is an outgoing webhook, **not** an API endpoint to call.

**Not forwarded:** outbound status changes, SMS receipts, groups, broadcasts, incoming media, and self-sent messages.

No authentication is required on Ziph's side; you authenticate deliveries by verifying the signature.

#### Signature verification

1. Compute **HMAC-SHA256** with the endpoint's signing secret over `X-Ziph-Timestamp + '.' + raw_body_bytes`.
2. Compare the digest in **constant time** with the hexadecimal value after `sha256=` in `X-Ziph-Signature`.
3. Do **not** parse or reserialize the body before verification.
4. Apply a timestamp freshness policy.
5. Deduplicate event IDs before taking business actions.
6. Treat sender text and selection IDs as untrusted input.

Each endpoint has its own secret. Changing its URL or rotating the secret requires updating your receiver. See the webhook guide (`/docs/webhooks`) for signature-verification code and setup.

#### Delivery behavior

- Return any successful `2xx` response **within five seconds**, after verification and any durable handoff you require.
- Delivery is best-effort: events can be lost. There are no retries, replay tools, or inbound archive, and no ordering guarantee is published.
- Unsuccessful or timed-out deliveries are dropped, not retried. The response body is not used.

#### Headers

| Name | Required | Description |
|------|----------|-------------|
| `X-Ziph-Timestamp` | Yes (`^[0-9]+$`) | Unix timestamp of the delivery attempt, in seconds. Use the header's exact bytes when verifying the signature. |
| `X-Ziph-Signature` | Yes (`^sha256=[0-9a-f]{64}$`) | `sha256=` followed by the hexadecimal HMAC-SHA256 digest, computed with this endpoint's signing secret. |

#### Body: `MessageReceivedEvent`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `version` | integer, const `1` | Yes | Webhook payload version. |
| `id` | string (`^[0-9a-f]{64}$`) | Yes | Stable event identifier; deduplicate this value across deliveries and configured endpoints. |
| `event` | const `"message.received"` | Yes | Event type. |
| `channel_id` | string (uuid) | Yes | Your receiving WhatsApp channel. |
| `timestamp` | string (date-time) | Yes | Provider event time, **not** the delivery-attempt timestamp in `X-Ziph-Timestamp`. |
| `message` | object | Yes | See below. |

**`message` object**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider_message_id` | string | Yes | WhatsApp provider message identifier. |
| `sender` | string | Yes | Original provider address of the person who sent the message; may include a device suffix. An `@lid` address is an opaque identifier, not a phone number. |
| `conversation` | string | Yes | Original provider address of the chat containing the message, not your receiving channel's phone number. For supported direct messages, `sender` and `conversation` refer to the same person but may differ in address form or device suffix. Groups are not forwarded. |
| `text` | string | Yes | Incoming text, or the selected action/menu label. |
| `selection` | [`Selection`](#selection) | No | Present for supported reply action and menu selections. |
| `sender_lid` | string | No | Sender's opaque WhatsApp `@lid` address without a device suffix, when present in the sender or alternate address. Omitted when unavailable; not a phone number. |
| `sender_name` | string | No | WhatsApp push/display name, omitted when unavailable. User-controlled, not a unique or verified username; **do not use for identity or authorization.** |
| `sender_phone` | string | No | Sender phone number in international `+digits` format, from the sender address, alternate address, or known local LID-to-phone mapping. Omitted when unknown; never inferred from LID digits. |

#### Examples

**Incoming text**

```json
{
  "version": 1,
  "id": "e75ef15f0d3a1cb814ca03fda2703514fb551fab6a09f37290ca57bf987cf0c1",
  "event": "message.received",
  "channel_id": "b5778c6d-f126-471c-9ef2-c735630fa4a1",
  "timestamp": "2026-11-19T10:00:00Z",
  "message": {
    "provider_message_id": "EXAMPLE_MESSAGE_ID",
    "sender": "23276123456@s.whatsapp.net",
    "conversation": "23278987654@s.whatsapp.net",
    "text": "Hello"
  }
}
```

**Reply action selection**

```json
{
  "version": 1,
  "id": "a75ef15f0d3a1cb814ca03fda2703514fb551fab6a09f37290ca57bf987cf0c1",
  "event": "message.received",
  "channel_id": "b5778c6d-f126-471c-9ef2-c735630fa4a1",
  "timestamp": "2026-11-19T10:00:00Z",
  "message": {
    "provider_message_id": "EXAMPLE_REPLY_ID",
    "sender": "23276123456@s.whatsapp.net",
    "conversation": "23278987654@s.whatsapp.net",
    "text": "Confirm",
    "selection": {
      "source": "buttons",
      "id": "confirm",
      "label": "Confirm",
      "quoted_provider_message_id": "EXAMPLE_ORIGINAL_ID"
    }
  }
}
```

**Menu selection**

```json
{
  "version": 1,
  "id": "b75ef15f0d3a1cb814ca03fda2703514fb551fab6a09f37290ca57bf987cf0c1",
  "event": "message.received",
  "channel_id": "b5778c6d-f126-471c-9ef2-c735630fa4a1",
  "timestamp": "2026-11-19T10:00:00Z",
  "message": {
    "provider_message_id": "EXAMPLE_MENU_REPLY_ID",
    "sender": "23276123456@s.whatsapp.net",
    "conversation": "23278987654@s.whatsapp.net",
    "text": "Book an appointment",
    "selection": {
      "source": "menu",
      "id": "book",
      "label": "Book an appointment"
    }
  }
}
```

#### Response

| Status | Meaning |
|--------|---------|
| `2XX` | Your endpoint acknowledges receipt. The response body is not used. |

---

## 4. Models

### MessageStatus

`string` enum.

| Value | Meaning |
|-------|---------|
| `processing` | Sending in progress. |
| `accepted` | Accepted for sending, not confirmed delivered. |
| `delivered` | Delivery confirmed. |
| `read` | Read confirmed. |
| `failed` | Sending failed. |
| `unknown` | Outcome unconfirmed. |

### ChannelType

`string` enum: `whatsapp` or `sms`. Send via WhatsApp or SMS.

### MessageAction

Typed action (WhatsApp only). An omitted `type` means `reply`; empty, `null`, and unknown types are invalid.

- Reply IDs are required, case-sensitive, unique within the message, and limited to 128 UTF-8 bytes.
- All values must be valid text without control characters or blank required values.
- Only **reply** selections generate `message.selection`; URL, copy, and call actions generate no click webhooks.

One of the following (no additional properties):

**Reply** (`type: "reply"`, default)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `id` | string (1–128) | Yes | Caller-supplied, 1–128 UTF-8 bytes; byte limit enforced by the server. |
| `label` | string (1–25) | Yes | |
| `type` | const `"reply"` | No | Default. |

**URL** (`type: "url"`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `label` | string (1–25) | Yes | |
| `type` | const `"url"` | Yes | |
| `url` | string (uri, `^https?://`) | Yes | Absolute HTTP(S) URL with a hostname. |

**Copy** (`type: "copy"`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `code` | string (min 1) | Yes | Text to copy. |
| `label` | string (1–25) | Yes | |
| `type` | const `"copy"` | Yes | |

**Call** (`type: "call"`)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `label` | string (1–25) | Yes | |
| `phone_number` | string (`^\+[1-9][0-9]{1,14}$`) | Yes | E.164 format. |
| `type` | const `"call"` | Yes | |

### MessageImage

WhatsApp image in JPEG or PNG format, up to 5 MiB. The URL must be publicly accessible **without redirects**. No additional properties.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `url` | string (uri, `^https?://`) | Yes | Direct HTTP(S) image URL without credentials. |
| `caption` | string (max 4096) | No | Optional caption, at most 4096 UTF-8 bytes. |

### MenuOption

No additional properties.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string (1–128) | Yes | Required caller-supplied ID. Case-sensitive and unique across all groups. Server enforces 1–128 UTF-8 bytes. |
| `label` | string (1–24) | Yes | |
| `description` | string (max 72) | No | |

### MenuGroup

No additional properties.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `label` | string (1–24) | Yes | Group heading. |
| `options` | array of [`MenuOption`](#menuoption) (1–10) | Yes | |

### MessageMenu

Single-select WhatsApp text menu: **exactly one** of flat `options` or explicitly labeled `groups`.

- At most **ten options total** across all groups, enforced by the server.
- Order is preserved; flat options have no generated group heading.
- Required values cannot be blank or contain control characters.
- Experimental, client-dependent rendering.
- Selections return `message.selection` with source `menu` and the selected label in `message.text`. Webhook delivery is best-effort.

**Flat variant**

| Field | Type | Required |
|-------|------|----------|
| `label` | string (1–20) | Yes |
| `options` | array of [`MenuOption`](#menuoption) (1–10) | Yes |

**Grouped variant**

| Field | Type | Required |
|-------|------|----------|
| `label` | string (1–20) | Yes |
| `groups` | array of [`MenuGroup`](#menugroup) (1–10) | Yes |

### SendMessageRequest

See [Send a message](#22-send-a-message) for the full field table and examples.

### Message

| Field | Type | Nullable | Description |
|-------|------|----------|-------------|
| `id` | string (uuid) | No | Message ID. |
| `channel_id` | string (uuid) | Yes | WhatsApp channel used for this message. `null` for SMS. |
| `channel_type` | [`ChannelType`](#channeltype) | No | Send via WhatsApp or SMS. |
| `recipient_masked` | string | No | Recipient number with some digits hidden. |
| `status` | [`MessageStatus`](#messagestatus) | No | Current status. |
| `provider_message_id` | string | Yes | External message reference, when available. |
| `failure_code` | string | Yes | Reason for a `failed` or `unknown` outcome. `null` for other statuses. |
| `created_at` | string (date-time) | No | RFC 3339 timestamp. |
| `updated_at` | string (date-time) | No | RFC 3339 timestamp. |

All fields are required.

### MessageStatusEvent

| Field | Type | Nullable | Description |
|-------|------|----------|-------------|
| `id` | string (uuid) | No | Event ID. |
| `status` | [`MessageStatus`](#messagestatus) | No | Status at that point in time. |
| `failure_code` | string | Yes | Failure reason, if any. |
| `occurred_at` | string (date-time) | No | RFC 3339 timestamp. |

### MessageDetail

A [`Message`](#message) plus:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `events` | array of [`MessageStatusEvent`](#messagestatusevent) | Yes | Status history, oldest first. |

### MessageList

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `messages` | array of [`Message`](#message) | Yes | Page of messages, newest first. |
| `next_cursor` | string \| null | Yes | Pass as `before` to get the next page. `null` on the last page. |

### Meta

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `timestamp` | string (date-time) | Yes | RFC 3339 timestamp. |
| `request_id` | string | No | Save this when troubleshooting. |

### ResponseEnvelope

| Field | Type | Required |
|-------|------|----------|
| `data` | any | Yes |
| `meta` | [`Meta`](#meta) | Yes |

### Error

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `code` | [`ErrorCode`](#5-error-codes) | Yes | Use for programmatic decisions. |
| `message` | string (min 1) | Yes | Safe explanation for display. Do not branch on message wording. |

### ErrorEnvelope

| Field | Type | Required |
|-------|------|----------|
| `data` | `null` | Yes |
| `error` | [`Error`](#error) | Yes |
| `meta` | [`Meta`](#meta) | Yes |

### Envelopes

Success envelopes wrap `data` and `meta`:

| Envelope | `data` type | Used by |
|----------|-------------|---------|
| `MessageEnvelope` | [`Message`](#message) | `POST /v1/messages` (200, 201, 202) |
| `MessageListEnvelope` | [`MessageList`](#messagelist) | `GET /v1/messages` |
| `MessageDetailEnvelope` | [`MessageDetail`](#messagedetail) | `GET /v1/messages/{id}` |

All include `meta` ([`Meta`](#meta)).

### MessageReceivedEvent

See [Receive a WhatsApp message](#31-receive-a-whatsapp-message).

### Selection

Present on `message.selection` for reply-action and menu selections. No additional properties.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes | Selected caller-supplied action or option ID. |
| `label` | string | Yes | Selected label; also returned as `message.text`. |
| `source` | `"buttons"` \| `"menu"` | Yes | Where the selection came from. |
| `quoted_provider_message_id` | string | No | Original provider message ID, omitted when WhatsApp does not supply it. |

---

## 5. Error codes

The `ErrorCode` enum contains the following values:

| Code | Typical HTTP status / context |
|------|-------------------------------|
| `AUTH_REQUIRED` | 401 |
| `FORBIDDEN` | Access denied |
| `RATE_LIMITED` | Too many requests |
| `MESSAGE_QUOTA_EXCEEDED` | 429: not enough WhatsApp messages or SMS segments remaining |
| `PLAN_EXPIRED` | 402: active WhatsApp trial or paid plan required |
| `NUMBER_LIMIT_EXCEEDED` | Number limit reached |
| `BILLING_CONFLICT` | Billing state conflict |
| `VALIDATION_ERROR` | 400: invalid request; see `error.message` |
| `NOT_FOUND` | 404: resource not found in your organization |
| `METHOD_NOT_ALLOWED` | HTTP method not supported |
| `CONFLICT` | General conflict |
| `CHANNEL_DISCONNECTED` | 409: channel not paired; connect a device before sending |
| `PROVIDER_UNAVAILABLE` | 503 |
| `PROVIDER_TIMEOUT` | 504: timed out before dispatch |
| `PROVIDER_REJECTED` | 422: definite provider rejection |
| `SEND_OUTCOME_UNKNOWN` | 502: send outcome could not be confirmed; retry only with the same key and unchanged request |
| `IDEMPOTENCY_CONFLICT` | 409: key reused with different content |
| `CHANNEL_TYPE_UNAVAILABLE` | 503 |
| `CHANNEL_TYPE_MISMATCH` | 422 |
| `MESSAGE_TYPE_UNAVAILABLE` | Unsupported message type |
| `CONNECTION_METHOD_UNSUPPORTED` | Unsupported connection method |
| `INTERNAL_SERVER_ERROR` | 500: retry sends only with the original key and unchanged request |
| `SERVICE_UNAVAILABLE` | 503 |

> The statuses above come from the endpoint response tables; where the docs do not name a status for a code, only its meaning is given.

### Retry guidance

- **Timeouts, `500`, `502`:** retry with the **same** `Idempotency-Key` and unchanged body. Never generate a new key for an uncertain send, or the recipient may receive duplicates.
- **`409 IDEMPOTENCY_CONFLICT`:** the body differs from the original request for that key; use the original body, or a new key for a genuinely new message.
- **`202`:** the original request is still processing; poll [`GET /v1/messages/{id}`](#23-get-message-details).
