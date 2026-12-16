# Node edit diagnostics

Use the system log in logs.db. The query below only selects diagnostic metadata.
Replace the turn ID before running it.

```sql
SELECT id, datetime(ts/1000,'unixepoch') AS utc, session_id, turn_id, adapter_id,
       tool_call_id, event, duration_ms, json_extract(data_json,'$.editId') AS edit_id,
       json_extract(data_json,'$.fingerprint') AS fingerprint, data_json, blob_hash
FROM system_logs
WHERE turn_id = 'TURN_ID' AND event GLOB 'node_edit.*'
ORDER BY ts, id;
```

- `node_edit.acp` (AGY) or `node_edit.adapter` records the input reported through tool events (including updates when `tool_call_update` delivers late `rawInput`). Group updates by turn and tool call ID. These events may arrive after the HTTP request.
- `node_edit.ingress` records HTTP MCP arguments before alias handling. Count attempts here. Use the turn ID and editId to find validation and result events.
- `node_edit.validation` includes batch mode, legacy routing, aliases converted, indexed errors, sanitized `unknownKeys`, and validity. Plan mode blocks edits before validation.
- `node_edit.result` records elapsed milliseconds (`duration_ms` and `elapsedMs`) and outcome. An exception or missing result warrants checking service logs and cancellations before retrying a write.

All `node_edit.*` events are emitted through `LoggerBus`, so they also stream live over `/ws/logs` in Log Inspector.

Compare fingerprints within one process lifetime and turn. Equal values indicate matching JSON arguments after sorting object keys. Repeated identical inputs share a fingerprint. Use event times and counts for concurrent calls and retries. HTTP request IDs and ACP call IDs are independent. A mismatch can reflect a partial adapter update. Neither side records the model's original generation.

The fingerprint uses a random in-memory HMAC key rotated on restart. Shapes include known field names and types, sanitized `unknownFields` (safe identifier keys + types, no values), unknown field counts, and up to 50 operations. The new events omit file paths, hashes supplied by callers and replacement content. Standard tool history has its own retention and redaction. If data_json is marked _truncated, use the log store's system_log blob referenced by blob_hash.
