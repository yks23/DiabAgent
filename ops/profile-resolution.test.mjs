import test from "node:test";
import assert from "node:assert/strict";
import {relayDeviceProfileToDoc, resolveActiveNightscoutProfile} from "../private/native-runtime/src/workspace-device-overview.mjs";
import {profileAt} from "../private/native-runtime/src/goal-decision-facts.mjs";

test("active Nightscout Profile Switch overrides older profile.json and applies percentage scaling", () => {
  const now = Date.parse("2026-12-16T16:30:00.000Z");
  const staleHuhu = {
    defaultProfile: "huhu",
    created_at: "2026-12-06T15:35:48.534Z",
    store: {
      huhu: {
        units: "mmol",
        timezone: "Asia/Shanghai",
        dia: 5,
        basal: [{time: "00:00", timeAsSeconds: 0, value: 0.7}],
        sens: [{time: "00:00", timeAsSeconds: 0, value: 3.3}],
        carbratio: [{time: "00:00", timeAsSeconds: 0, value: 15}],
      },
    },
  };
  const switches = [
    {
      eventType: "Profile Switch",
      created_at: "2026-12-16T16:14:21.000Z",
      profile: "LocalProfile1 (130%)",
      percentage: 130,
      duration: 0,
      profileJson: JSON.stringify({
        units: "mmol",
        timezone: "Asia/Shanghai",
        dia: 5,
        basal: [{time: "00:00", timeAsSeconds: 0, value: 0.25}, {time: "03:00", timeAsSeconds: 10800, value: 0.6}],
        sens: [{time: "00:00", timeAsSeconds: 0, value: 3.3}],
        carbratio: [{time: "00:00", timeAsSeconds: 0, value: 15}],
      }),
    },
  ];
  const resolved = resolveActiveNightscoutProfile(staleHuhu, switches, now);
  assert.equal(resolved.defaultProfile, "LocalProfile1 (130%)");
  assert.equal(resolved._source, "nightscout_profile_switch");
  assert.equal(resolved._profileSwitch.percentage, 130);
  const evalAt = profileAt(resolved, "2026-12-16T16:30:00.000Z"); // 00:30 Asia/Shanghai
  assert.equal(evalAt.status, "available");
  assert.equal(evalAt.values.basal.value, 0.325);
  assert.equal(resolved._profileSwitch.baseBasal[0].value, 0.25);
});

test("expired temporary Profile Switch is skipped in favor of underlying permanent switch", () => {
  const now = Date.parse("2026-12-16T16:30:00.000Z");
  const switches = [
    {
      eventType: "Profile Switch",
      created_at: "2026-12-16T14:00:00.000Z",
      profile: "TempSwitch (80%)",
      percentage: 80,
      duration: 60, // expired at 15:00Z
      profileJson: JSON.stringify({units: "mmol", timezone: "Asia/Shanghai", basal: [{time: "00:00", value: 0.5}]}),
    },
    {
      eventType: "Profile Switch",
      created_at: "2026-12-16T12:00:00.000Z",
      profile: "LocalProfile1",
      percentage: 100,
      duration: 0,
      profileJson: JSON.stringify({units: "mmol", timezone: "Asia/Shanghai", basal: [{time: "00:00", value: 0.4}]}),
    },
  ];
  const resolved = resolveActiveNightscoutProfile(null, switches, now);
  assert.equal(resolved.defaultProfile, "LocalProfile1");
  assert.equal(resolved.store.LocalProfile1.basal[0].value, 0.4);
});

test("relayDeviceProfileToDoc converts Loop/AAPS relay profile into valid Nightscout-compatible profile doc", () => {
  const doc = relayDeviceProfileToDoc({
    status: "ok",
    data: {
      device_id: "demo-ios-device",
      platform: "loop",
      revision: 4,
      updated_at: "2026-12-16T13:45:30Z",
      profile: {
        profile_name: "Loop Virtual",
        timezone: "GMT+0800",
        units: "mg/dL",
        display_units: "mmol/L",
        basal: [{time: "00:00", value: 1.0}],
        isf: [{time: "00:00", value: 59.4}, {time: "03:00", value: 27.0}],
        ic: [{time: "00:00", value: 15.0}],
        target_low: [{time: "00:00", value: 100.887}],
        target_high: [{time: "00:00", value: 115.3}],
      },
    },
  });
  assert.ok(doc);
  assert.equal(doc._source, "device_relay");
  const evalAt = profileAt(doc, "2026-12-16T16:30:00.000Z"); // 00:30 Asia/Shanghai
  assert.equal(evalAt.status, "available");
  assert.equal(evalAt.name, "Loop Virtual");
  assert.equal(evalAt.values.basal.value, 1.0);
  assert.equal(evalAt.values.sens.value, 59.4);
});
