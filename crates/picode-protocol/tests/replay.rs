//! Replays the fixtures the TypeScript tests replay, so both sides of the
//! wire agree on every frame, and wraps pi's recorded traces in `agent_event`
//! frames to check real pi output parses.

use picode_protocol::{ClientFrame, ServerFrame};
use std::path::PathBuf;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn picode_fixture_frames_parse_and_round_trip() {
    let text = std::fs::read_to_string(repo().join("packages/protocol/test/fixtures/picode-frames.jsonl")).unwrap();
    let mut count = 0;
    for line in text.lines().filter(|l| !l.is_empty()) {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        let frame = v["frame"].clone();
        match v["dir"].as_str().unwrap() {
            "client" => {
                let parsed: ClientFrame = serde_json::from_value(frame.clone())
                    .unwrap_or_else(|e| panic!("client {}: {e}", frame["type"]));
                let back = serde_json::to_value(&parsed).unwrap();
                assert_eq!(back["type"], frame["type"]);
            }
            _ => {
                let parsed: ServerFrame = serde_json::from_value(frame.clone())
                    .unwrap_or_else(|e| panic!("server {}: {e}", frame["type"]));
                let back = serde_json::to_value(&parsed).unwrap();
                assert_eq!(back["type"], frame["type"]);
            }
        }
        count += 1;
    }
    assert!(count >= 20);
}

#[test]
fn recorded_pi_events_parse_as_agent_event_frames() {
    let dir = repo().join("spikes/traces");
    let mut parsed = 0;
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        for line in std::fs::read_to_string(&path).unwrap().lines().filter(|l| !l.is_empty()) {
            let record: serde_json::Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(_) => continue,
            };
            // Traces hold pi's raw stdout: events, responses and UI requests.
            let event = record.get("event").cloned().unwrap_or(record);
            let kind = event["type"].as_str().unwrap_or_default().to_string();
            if kind == "response" || kind.is_empty() || kind == "extension_ui_request" {
                continue;
            }
            let frame = serde_json::json!({"v": 2, "type": "agent_event", "sessionId": "s", "seq": 1, "event": event});
            serde_json::from_value::<ServerFrame>(frame)
                .unwrap_or_else(|e| panic!("{}: {kind}: {e}", path.display()));
            parsed += 1;
        }
    }
    assert!(parsed > 50, "only {parsed} events");
}
