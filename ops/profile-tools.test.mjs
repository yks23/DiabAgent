import test from "node:test";
import assert from "node:assert/strict";
import {goalToolSpecs, isGoalAction} from "../private/native-runtime/src/goal-tool-specs.mjs";
import {classifyPermissionMode, toolsForPreset} from "../harness/goal-console/permission-control.js";
import {runWorkspaceQuickAction, summarizeQuickAction} from "./workspace-quick-action.mjs";

test("goalToolSpecs registers aaps_get_profile (read) and aaps_update_profile (write)", () => {
  assert.ok(goalToolSpecs.some(s => s.name === "aaps_get_profile"));
  assert.ok(goalToolSpecs.some(s => s.name === "aaps_update_profile"));
  assert.equal(isGoalAction("aaps_get_profile"), false);
  assert.equal(isGoalAction("aaps_update_profile"), true);
});

test("permission presets exclude aaps_update_profile from auto and include it in turbo", () => {
  const avail = ["aaps_bolus", "aaps_record_carbs", "aaps_temp_target", "aaps_update_safety_limits", "aaps_update_profile"];
  const auto = toolsForPreset("auto", avail);
  assert.equal(auto.includes("aaps_update_profile"), false);
  assert.equal(auto.includes("aaps_update_safety_limits"), false);
  assert.equal(toolsForPreset("turbo", avail).includes("aaps_update_profile"), true);
  assert.equal(classifyPermissionMode(auto, avail).id, "auto");
  assert.equal(classifyPermissionMode(avail, avail).id, "turbo");
});

test("runWorkspaceQuickAction executes aaps_get_profile and aaps_update_profile", async () => {
  assert.equal(summarizeQuickAction("aaps_get_profile"), "读取治疗配置文件");
  assert.equal(summarizeQuickAction("aaps_update_profile"), "修改治疗配置文件");
  const calls = [];
  let modelStep = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({url: u, method: init.method || "GET", headers: init.headers, body: init.body});
    if (u.includes("/chat/completions")) {
      modelStep += 1;
      if (modelStep === 1) {
        return new Response(JSON.stringify({choices: [{message: {role: "assistant", content: null, tool_calls: [
          {id: "c1", type: "function", function: {name: "aaps_get_profile", arguments: "{}"}},
          {id: "c2", type: "function", function: {name: "aaps_update_profile", arguments: JSON.stringify({
            basal: [{time: "00:00", value: 0.9}],
            reason: "测试修改基础率",
          })}},
        ]}}]}), {status: 200, headers: {"content-type": "application/json"}});
      }
      return new Response(JSON.stringify({choices: [{message: {role: "assistant", content: "已读取并提交基础率修改。"}}]}),
        {status: 200, headers: {"content-type": "application/json"}});
    }
    if (u.endsWith("/api/v1/device/dev1/profile")) {
      return new Response(JSON.stringify({status: "ok", data: {device_id: "dev1", platform: "loop", revision: 2, profile: {basal: [{time: "00:00", value: 0.8}]}}}),
        {status: 200, headers: {"content-type": "application/json"}});
    }
    if (u.endsWith("/api/v1/device/dev1/profile/update")) {
      return new Response(JSON.stringify({status: "ok", data: {command_id: "cmd_prof123", status: "approved", patch: {basal: [{time: "00:00", value: 0.9}]}}}),
        {status: 201, headers: {"content-type": "application/json"}});
    }
    throw new Error("Unexpected URL: " + u);
  };
  const res = await runWorkspaceQuickAction({
    workspace: {id: "ws1", name: "Test", relay: {baseUrl: "https://relay.test", deviceId: "dev1", aiKey: "ai-secret", mode: "virtual-write"}},
    messages: [{role: "user", content: "帮我看下当前配置，并把基础率调成 0.9"}], sessionWriteMode: "virtual-write",
    modelConfig: {baseUrl: "https://model.test/v1", apiKey: "sk-test", model: "deepseek-v4.1-flash-1017"},
    fetcher: mockFetch,
  });
  assert.equal(res.reply, "已读取并提交基础率修改。");
  assert.ok(calls.some(c => c.url.endsWith("/api/v1/device/dev1/profile") && c.method === "GET"));
  const post = calls.find(c => c.url.endsWith("/api/v1/device/dev1/profile/update") && c.method === "POST");
  assert.ok(post);
  assert.equal(JSON.parse(post.body).basal[0].value, 0.9);
  assert.equal(res.actions.find(a => a.tool === "aaps_update_profile")?.operationId, "cmd_prof123");
});
