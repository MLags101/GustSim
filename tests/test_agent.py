"""Coding-agent tools over the public API. These do not run OpenFOAM."""
import io
import json
from copy import deepcopy

import pytest
import trimesh
from fastapi.testclient import TestClient

from gustsim.agent import INSTRUCTIONS, Session, dispatch, _read_message
from gustsim.api import app


class ClientTransport:
    def __init__(self, client):
        self.client = client

    def request(self, method, path, *, json_body=None, form=None, files=None, timeout=None, raw=False):
        kwargs = {}
        if files:
            kwargs["files"] = files
            kwargs["data"] = form or {}
        elif json_body is not None:
            kwargs["json"] = json_body
        response = self.client.request(method, path, **kwargs)
        if raw:
            return type("Reply", (), {"status": response.status_code, "body": None, "raw": response.content, "ok": response.status_code < 400})()
        try:
            body = response.json()
        except Exception:
            body = {"detail": response.text}
        return type("Reply", (), {"status": response.status_code, "body": body, "raw": b"", "ok": response.status_code < 400})()


def session():
    client = TestClient(app)
    client.__enter__()
    return Session("http://gustsim.test", ClientTransport(client)), client


def confirmed_external(tool):
    created = tool.call("gustsim_create_primitive", {"shape": "sphere", "name": "body", "radius": 0.2})
    assert created["ok"], created
    patches = [patch["name"] for patch in created["patches"]]
    preview = tool.call("gustsim_preset", {"geometry_id": created["id"], "kind": "aerodynamics", "patches": patches, "speed": 5, "turbulence": "laminar"})
    assert preview["ok"] and preview["confirmed"] is False
    assert preview["report"]["validation_status"] == "experimental_validation_pending"
    spec = preview["spec"]
    spec["use_case"]["confirmed"] = True
    return created, spec


def test_mcp_dispatch_advertises_the_physics_contract():
    tool, client = session()
    try:
        init = dispatch(tool, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        assert init["result"]["serverInfo"]["name"] == "gustsim"
        assert "pending" in init["result"]["instructions"]
        assert init["result"]["instructions"] == INSTRUCTIONS
        listed = dispatch(tool, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = {item["name"] for item in listed["result"]["tools"]}
        assert {"gustsim_preset", "gustsim_queue_mesh", "gustsim_queue_solve", "gustsim_review_mesh", "gustsim_export"} <= names
        assert dispatch(tool, {"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
        called = dispatch(tool, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "gustsim_status", "arguments": {}}})
        body = json.loads(called["result"]["content"][0]["text"])
        assert body["ok"] and body["physics"]["experimental_validation"] == "pending"
        assert called["result"]["isError"] is False
        assert "hypersonic" in body["physics"]["not_supported"]
        assert any("supersonic" in item for item in body["physics"]["experimental"])
        assert body["capabilities"]["compressible_supersonic"]["maturity"] == "experimental"
        assert body["capabilities"]["transient"]["maturity"] == "experimental"
        assert body["capabilities"]["early_stop"]["maturity"] == "core"
        failed = dispatch(tool, {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "gustsim_run", "arguments": {}}})
        assert failed["result"]["isError"] is True
    finally:
        client.__exit__(None, None, None)


class ScriptedTransport:
    """Replays a run that is queued twice and then completes."""
    def __init__(self):
        self.reads = 0

    def request(self, method, path, **kwargs):
        self.reads += 1
        status = "queued" if self.reads < 3 else "completed"
        return type("Reply", (), {"status": 200, "ok": True, "raw": b"",
                                  "body": {"id": "r", "kind": "mesh", "status": status, "stage": status, "spec": {}, "result": {}}})()


def test_waits_send_progress_notifications_only_when_asked(monkeypatch):
    monkeypatch.setattr("gustsim.agent.time.sleep", lambda seconds: None)
    tool = Session("http://gustsim.test", ScriptedTransport())
    sent = []
    message = {"jsonrpc": "2.0", "id": 9, "method": "tools/call",
               "params": {"name": "gustsim_run", "arguments": {"run_id": "r", "wait_s": 60}, "_meta": {"progressToken": "t"}}}
    reply = dispatch(tool, message, notify=sent.append)
    body = json.loads(reply["result"]["content"][0]["text"])
    assert body["status"] == "completed" and body["still_running"] is False
    assert [item["params"]["progress"] for item in sent] == [1, 2]
    assert all(item["method"] == "notifications/progress" and item["params"]["progressToken"] == "t" for item in sent)
    assert tool.progress is None
    quiet = []
    tool.transport = ScriptedTransport()
    dispatch(tool, {**message, "params": {**message["params"], "_meta": {}}}, notify=quiet.append)
    assert quiet == []


def test_mcp_starts_without_the_cad_and_solver_stack():
    import subprocess
    import sys
    from pathlib import Path
    backend = Path(__file__).resolve().parents[1] / "backend"
    script = ("import sys\n"
              "for name in ('numpy', 'trimesh', 'fastapi', 'pydantic', 'h5py'): sys.modules[name] = None\n"
              "sys.argv = ['gustsim', 'agent', 'tools']\n"
              "from gustsim.cli import main\n"
              "main()\n")
    done = subprocess.run([sys.executable, "-c", script], cwd=backend, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    names = {tool["name"] for tool in json.loads(done.stdout)}
    assert {"gustsim_simulate", "gustsim_results", "gustsim_batch", "gustsim_estimate", "gustsim_detect_rotor"} <= names


def test_design_loop_tools_queue_simulations_and_batches_without_a_worker():
    tool, client = session()
    try:
        created, spec = confirmed_external(tool)
        estimate = tool.call("gustsim_estimate", {"spec": spec})
        assert estimate["ok"], estimate
        assert estimate["current"]["cells"]["expected"] > 0 and estimate["current"]["feasible"] in (True, False)
        assert {tier["tier"] for tier in estimate["tiers"]} >= {"basic", "regular", "advanced"}

        thick = deepcopy(spec)
        thick["mesh"].update(layers=15, first_layer_m=0.2, surface_level=1, body_level=0)
        blocked = tool.call("gustsim_simulate", {"spec": thick})
        assert blocked["ok"] is False and blocked["needs_acknowledgement"] is True

        simulation = tool.call("gustsim_simulate", {"spec": spec, "acknowledge_warnings": True, "name": "sphere drag", "tags": ["robot"]})
        assert simulation["ok"], simulation
        assert simulation["status"] == "queued" and simulation["worker_online"] is False
        assert simulation["status_block"]["validation"] == "experimental_validation_pending"
        assert simulation["status_block"]["physics_maturity"] == "core"
        read = tool.call("gustsim_simulation", {"simulation_id": simulation["id"], "wait_s": 0})
        assert read["still_running"] is True and read["stages"][0]["kind"] == "mesh"
        listed = tool.call("gustsim_list_simulations", {"tag": "robot"})
        assert [row["id"] for row in listed["simulations"]] == [simulation["id"]]
        assert tool.call("gustsim_continue_simulation", {"simulation_id": simulation["id"]})["ok"] is False
        mesh_id = read["stages"][0]["id"]
        refused = tool.call("gustsim_results", {"run_id": mesh_id})
        assert refused["ok"] is False and "solve" in refused["error"]
        cancelled = tool.call("gustsim_cancel_simulation", {"simulation_id": simulation["id"]})
        assert cancelled["ok"] and cancelled["status"] == "cancelled"

        batch = tool.call("gustsim_batch", {"name": "speed sweep", "base": spec, "kind": "sweep", "acknowledge_warnings": True,
                                            "parameters": [{"path": "flow.speed", "values": [3, 5]}]})
        assert batch["ok"], batch
        assert len(batch["members"]) == 2 and batch["counts"] == {"queued": 2}
        assert [member["values"]["flow.speed"] for member in batch["members"]] == [3, 5]
        assert batch["shared_meshes"] == [batch["members"][0]["id"]]
        status = tool.call("gustsim_batch_status", {"batch_id": batch["id"], "wait_s": 0})
        assert status["ok"] and status["still_running"] is True
        assert tool.call("gustsim_compare", {"run_ids": [mesh_id, batch["members"][0]["current_run_id"]]})["ok"] is False
    finally:
        client.__exit__(None, None, None)


def test_agent_builds_a_supersonic_setup_that_needs_acknowledgement():
    tool, client = session()
    try:
        created = tool.call("gustsim_create_primitive", {"shape": "sphere", "name": "body", "radius": 0.1})
        patches = [patch["name"] for patch in created["patches"]]
        preview = tool.call("gustsim_preset", {"geometry_id": created["id"], "kind": "aerodynamics", "patches": patches,
                                               "regime": "supersonic", "mach": 2.0, "altitude_m": 10000, "tier": "basic"})
        assert preview["ok"], preview
        spec = preview["spec"]
        assert spec["compressible"]["regime"] == "supersonic"
        assert preview["report"]["physics_maturity"] == "experimental"
        spec["use_case"]["confirmed"] = True
        blocked = tool.call("gustsim_simulate", {"spec": spec})
        assert blocked["needs_acknowledgement"] and any(f["code"] == "experimental_physics" for f in blocked["findings"])
        queued = tool.call("gustsim_simulate", {"spec": spec, "acknowledge_warnings": True})
        assert queued["ok"] and queued["status_block"]["physics_maturity"] == "experimental"
        tool.call("gustsim_cancel_simulation", {"simulation_id": queued["id"]})
    finally:
        client.__exit__(None, None, None)


def test_rotor_detection_returns_an_oriented_preset_axis():
    tool, client = session()
    try:
        created = client.post("/api/samples/propeller").json()
        detected = tool.call("gustsim_detect_rotor", {"geometry_id": created["id"], "patches": ["propeller"], "rpm": 6000})
        assert detected["ok"], detected
        assert detected["blades"] == 3 and detected["suggestion"] is True
        axis, rpm = detected["axis"], detected["preset_rpm"]
        assert abs(abs(rpm) - 6000) < 1e-9
        flipped = detected["handedness"] and rpm < 0
        assert detected["preset_axis"] == pytest.approx([-x for x in axis] if flipped else axis)
        assert tool.call("gustsim_detect_rotor", {"geometry_id": created["id"], "patches": ["nothing"]})["ok"] is False
    finally:
        client.__exit__(None, None, None)


def test_message_framing_accepts_lines_and_content_length():
    assert _read_message(io.BytesIO(b'{"method":"ping","id":1}\n'))["method"] == "ping"
    body = b'{"method":"ping","id":2}'
    framed = f"Content-Length: {len(body)}\r\n\r\n".encode() + body
    assert _read_message(io.BytesIO(framed))["id"] == 2
    assert _read_message(io.BytesIO(b"")) is None


def test_agent_builds_a_case_and_refuses_to_mesh_without_a_worker_or_review():
    tool, client = session()
    try:
        assert tool.call("gustsim_status", {"nope": True})["unexpected"] == ["nope"]
        created, spec = confirmed_external(tool)
        described = tool.call("gustsim_describe_geometry", {"geometry_id": created["id"]})
        assert described["geometry_ready"] is True
        prepared = tool.call("gustsim_prepare_geometry", {"geometry_id": created["id"], "mode": "cleanup"})
        assert prepared["ok"] and prepared["id"] != created["id"]
        fixed = tool.call("gustsim_prepare_geometry", {"geometry_id": created["id"], "mode": "auto"})
        assert fixed["ok"] and fixed["diagnostics"]["closed"] and fixed["geometry_fidelity"] == "imported" and fixed["auto_fix"]
        missing = tool.call("gustsim_preset", {"geometry_id": created["id"], "kind": "pipe"})
        assert missing["ok"] is False
        thick = deepcopy(spec)
        thick["mesh"].update(layers=15, first_layer_m=0.2, surface_level=1, body_level=0)
        blocked = tool.call("gustsim_queue_mesh", {"spec": thick, "acknowledge_warnings": False})
        assert blocked["ok"] is False and blocked["needs_acknowledgement"] is True
        assert any("do not fit" in item["detail"] for item in blocked["findings"])
        assert tool.call("gustsim_list_runs", {})["runs"] == []
        offline = tool.call("gustsim_queue_mesh", {"spec": spec, "acknowledge_warnings": True})
        assert offline["ok"] is False and "worker" in offline["error"].lower()
        compiled = tool.call("gustsim_compile_case", {"spec": spec})
        assert compiled["ok"] and compiled["status"] == "completed"
        assert compiled["evidence"]["case_available"] is True
        assert compiled["evidence"]["fields_available"] is False
        assert compiled["evidence"]["experimental_validation"] == "experimental_validation_pending"
        record = tool.call("gustsim_run", {"run_id": compiled["id"], "wait_s": 0})
        assert record["still_running"] is False and record["spec"]["geometry_id"] == created["id"]
        refused = tool.call("gustsim_queue_solve", {"spec": spec, "mesh_run_id": compiled["id"]})
        assert refused["ok"] is False
    finally:
        client.__exit__(None, None, None)


def test_agent_imports_stl_and_exports_the_compiled_case(tmp_path):
    tool, client = session()
    try:
        stl = tmp_path / "box.stl"
        trimesh.creation.box(extents=(0.4, 0.2, 0.2)).export(stl)
        imported = tool.call("gustsim_import_geometry", {"path": str(stl), "units": "m"})
        assert imported["ok"] and imported["triangles"] > 0
        patches = [patch["name"] for patch in imported["patches"]]
        preview = tool.call("gustsim_preset", {"geometry_id": imported["id"], "kind": "aerodynamics", "patches": patches, "speed": 3})
        spec = preview["spec"]
        spec["use_case"]["confirmed"] = True
        compiled = tool.call("gustsim_compile_case", {"spec": spec, "acknowledge_warnings": True})
        assert compiled["ok"], compiled
        target = tmp_path / "case.zip"
        exported = tool.call("gustsim_export", {"run_id": compiled["id"], "kind": "case", "output_path": str(target)})
        assert exported["ok"] and target.stat().st_size > 100
        assert exported["experimental_validation"] == "pending"
        assert tool.call("gustsim_cancel", {"run_id": compiled["id"]})["ok"] is False
    finally:
        client.__exit__(None, None, None)
