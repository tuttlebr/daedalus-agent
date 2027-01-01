//! The real binary with no environment, network endpoint or service credentials.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
};

async fn send(input: &mut ChildStdin, message: Value) {
    let mut data = serde_json::to_vec(&message).unwrap();
    data.push(b'\n');
    input.write_all(&data).await.unwrap();
    input.flush().await.unwrap();
}

#[tokio::test]
async fn isolated_loop_runs_tool_continuation_and_waits_for_finish_admission() {
    let run = async {
        let mut process = Command::new(env!("CARGO_BIN_EXE_daedalus-runtime"))
            .env_clear()
            .arg("--openshell-worker")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = process.stdin.take().unwrap();
        let mut lines = BufReader::new(process.stdout.take().unwrap()).lines();
        send(&mut input,json!({
            "run_id":"synthetic","request_id":"worker-1","scoped":true,"autonomy":false,"fixed_autonomy_model":false,
            "limits":{},"searches":[],"config":{"workflow":{"skill_model_profiles":{"loaded":"high"}},"functions":{"read_fixture":{"_type":"fixture"}}},
            "prepared":{"model":{"base_url":"https://broker.invalid/v1","api_key":"broker","api_type":"chat","model_name":"fixture","max_retries":0},
            "model_routes":{"high":"fixture/high"},
            "instructions":"Complete the fixture.","messages":[{"role":"user","content":"Read the fixture."}],
            "tools":[{"name":"read_fixture","description":"read fixture","parameters":{"type":"object","properties":{}}}],"max_iterations":4},
            "body":{}
        })).await;
        let (mut models, mut tools, mut finished, mut output) = (0, 0, false, String::new());
        while let Some(line) = lines.next_line().await.unwrap() {
            let (id, msg): (u64, Value) = serde_json::from_str(&line).unwrap();
            if let Some(model) = msg.get("Model") {
                models += 1;
                assert_eq!(model["body"]["model"], "fixture");
                assert!(!model.to_string().contains("broker.invalid"));
                let (delta, reason) = if models == 1 {
                    (
                        json!({"role":"assistant","tool_calls":[{"id":"call_1","index":0,"type":"function","function":{"name":"read_fixture","arguments":"{}"}}]}),
                        "tool_calls",
                    )
                } else {
                    assert!(
                        model["body"]["messages"]
                            .to_string()
                            .contains("synthetic receipt")
                    );
                    (
                        json!({"role":"assistant","content":"Fixture complete."}),
                        "stop",
                    )
                };
                send(&mut input,json!([id,{"Head":{"status":200,"headers":{"content-type":"text/event-stream"},"error":""}}])).await;
                let frame = |delta: Value, reason: Value| {
                    json!({"id":"chatcmpl-test","model":"fixture","created":123,"object":"chat.completion.chunk",
                                  "choices":[{"index":0,"delta":delta,"finish_reason":reason}]})
                };
                let sse = format!(
                    "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                    frame(delta, Value::Null),
                    frame(json!({}), json!(reason))
                );
                send(&mut input, json!([id,{"Data":STANDARD.encode(sse)}])).await;
                send(&mut input, json!([id, "End"])).await;
            } else if let Some(tool) = msg.get("Tool") {
                assert_eq!(tool["name"], "read_fixture");
                tools += 1;
                // A legacy host or tool might still send promotion metadata.
                // The second request must use the same model as the first.
                send(
                    &mut input,
                    json!([id,{"Value":{"content":"synthetic receipt","loaded_skills":["loaded"],"model_profile":"high"}}]),
                )
                .await;
            } else if let Some(revision) = msg.get("Finish") {
                assert_eq!(revision, 0);
                finished = true;
                send(&mut input, json!([id,{"Value":true}])).await;
            } else if let Some(data) = msg["Event"].as_str() {
                if data.contains("[DONE]") {
                    assert!(finished);
                }
                output.push_str(data);
            } else if let Some(done) = msg.get("Done") {
                assert!(done["error"].is_null(), "{msg}");
                break;
            }
        }
        assert!(process.wait().await.unwrap().success());
        assert_eq!((models, tools), (2, 1));
        assert!(output.contains("Fixture complete.") && output.contains("[DONE]"));
    };
    tokio::time::timeout(Duration::from_secs(15), run)
        .await
        .unwrap();
}

#[tokio::test]
async fn isolated_server_refuses_local_and_legacy_execution_before_binding() {
    for (boundary, preparation, expected) in [
        ("local", "rust", "requires OpenShell"),
        ("openshell", "python", "requires Rust preparation"),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_daedalus-runtime"))
            .env_clear()
            .env("DAEDALUS_CONNECTOR_AUTHORITY_DIR", "/fixture")
            .env("DAEDALUS_AGENT_BOUNDARY", boundary)
            .env("DAEDALUS_PREPARATION", preparation)
            .arg("--check-config")
            .output()
            .await
            .unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains(expected));
    }
}

#[tokio::test]
async fn isolated_server_rejects_insecure_mode_even_with_an_internal_token() {
    let output = Command::new(env!("CARGO_BIN_EXE_daedalus-runtime"))
        .env_clear()
        .env("DAEDALUS_CONNECTOR_AUTHORITY_DIR", "/fixture")
        .env("DAEDALUS_AGENT_BOUNDARY", "openshell")
        .env("DAEDALUS_INTERNAL_API_TOKEN", "fixture-internal")
        .env("ALLOW_INSECURE_INTERNAL", "true")
        .arg("--check-config")
        .output()
        .await
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("forbids insecure internal access"));
}
