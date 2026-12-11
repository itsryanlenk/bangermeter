"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { sync, config } = require("..");

const fx = f => fs.readFileSync(path.join(__dirname, "fixtures", f), "utf8");
const paramRs = fx("param.rs");
const vmParams = fx("vm-params.rs");

test("parse reads the last-sync stamp and numeric defaults (including 10_000 literals)", () => {
  const p = sync.parse(paramRs);
  assert.equal(p.lastSync, "2026-12-10T16:00:53Z");
  assert.equal(p.params.rust_home_mixer_favorite_weight, 0.708);
  assert.equal(p.params.rust_home_mixer_report_weight, -234.0);
  assert.equal(p.params.rust_home_mixer_min_video_duration_ms, 10000);
});

test("acceptance: pinned fixtures match the repo", () => {
  const r = sync.check({ paramRs, vmParams });
  assert.equal(r.ok, true, JSON.stringify(r.problems, null, 1));
  // Shared scored heads; VM-only heads and reference weights are separate.
  assert.equal(r.headsChecked, 26);
  assert.equal(r.live.rust_home_mixer_favorite_weight, 0.708);
  assert.equal(r.live.rust_home_mixer_video_open_weight, 0);
  assert.equal(r.live.rust_home_mixer_post_unexplored_weight, 0.015);
  assert.equal(r.live.rust_home_mixer_cont_dwell_time_weight, 0.0075);
  assert.equal(r.live.rust_home_mixer_not_interested_weight, -55.72);
  assert.equal(r.live.rust_home_mixer_vqv_weight, 0.0);
  assert.equal(r.live.rust_home_mixer_dwell_weight, 0.05);
  assert.equal(r.live.rust_home_mixer_click_weight, 0.274);
  assert.equal(r.live.rust_home_mixer_cont_click_dwell_time_weight, 0.385);
  assert.equal(r.lastSync, "2026-12-10T16:00:53Z");
  assert.equal(r.stampMatchesPin, true);
});

test("drift on a critical head fails loudly and names it critical", () => {
  const old = config.heads.favorite.weight, next = +(old + 0.125).toFixed(10);
  const tweak = s => s.replace(/("rust_home_mixer_favorite_weight",\s*)[-\d.]+/, (_, prefix) => prefix + next);
  const changed = tweak(paramRs);
  assert.notEqual(changed, paramRs, "fixture must actually change");
  const r = sync.check({ paramRs: changed, vmParams: tweak(vmParams) });
  assert.equal(r.ok, false);
  const p = r.problems.find(x => x.param === "rust_home_mixer_favorite_weight" && x.kind === "value");
  assert.equal(p.critical, true);
  assert.equal(p.repo, old);
  assert.equal(p.live, next);
});

test("OON factor drift is caught (it lives in vm-ranker/params.rs)", () => {
  const r = sync.check({ paramRs, vmParams: vmParams.replace(/("rust_home_mixer_oon_weight_factor",\s*)0\.75/, "$10.8") });
  assert.equal(r.ok, false);
  const p = r.problems.find(x => x.param === "rust_home_mixer_oon_weight_factor");
  assert.equal(p.critical, true);
});

test("a head removed upstream, or a new head added, is drift", () => {
  const removed = paramRs.replace(/param!\(DwellWeight[^;]*;/, "");
  const vmRemoved = vmParams.replace(/param!\(DwellWeight[^;]*;/, "");
  const r1 = sync.check({ paramRs: removed, vmParams: vmRemoved });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some(p => p.kind === "removed" && p.param === "rust_home_mixer_dwell_weight" && p.critical));

  const added = paramRs + '\nparam!(NewThingWeight, f64, "rust_home_mixer_new_thing_weight", 3.0);\n';
  const r2 = sync.check({ paramRs: added, vmParams });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some(p => p.kind === "added" && p.param === "rust_home_mixer_new_thing_weight"));
});

test("param.rs wins when the files disagree: vm-ranker lagging is a note, not drift", () => {
  const r = sync.check({ paramRs, vmParams: vmParams.replace('"rust_home_mixer_reply_weight", 5.0', '"rust_home_mixer_reply_weight", 6.0') });
  assert.equal(r.ok, true, JSON.stringify(r.problems, null, 1));
  assert.deepEqual(r.lagging.find(l => l.param === "rust_home_mixer_reply_weight").values, { paramRs: 5, vmParams: 6 });
});

test("an advanced stamp with unchanged values passes but is reported", () => {
  const r = sync.check({ paramRs: paramRs.replace("2026-12-10T16:00:53Z", "2026-12-11T00:00:00Z"), vmParams });
  assert.equal(r.ok, true, JSON.stringify(r.problems, null, 1));
  assert.equal(r.stampMatchesPin, false);
  assert.equal(r.lastSync, "2026-12-11T00:00:00Z");
});

test("a head X publishes in only one file is required there and not in the other", () => {
  const r = sync.check({ paramRs, vmParams });
  assert.equal(r.ok, true, JSON.stringify(r.problems, null, 1));
  const stripped = vmParams.replace(/param!\(\s*VideoContinuationWeight[^;]*;/, "");
  const gone = sync.check({ paramRs, vmParams: stripped });
  assert.ok(gone.problems.some(p => p.kind === "removed" && p.file === "vmParams" && p.param === "rust_home_mixer_video_continuation_weight"));
  assert.ok(!gone.problems.some(p => p.kind === "removed" && p.file === "paramRs" && p.param === "rust_home_mixer_video_continuation_weight"));
});

test("a vm-only head that param.rs starts declaring follows param.rs", () => {
  const extra = paramRs + '\nparam!(VideoContinuationWeight, f64, "rust_home_mixer_video_continuation_weight", 2.0);\n';
  const r = sync.check({ paramRs: extra, vmParams });
  assert.equal(r.ok, false);
  const v = r.problems.filter(p => p.param === "rust_home_mixer_video_continuation_weight");
  assert.deepEqual(v.map(p => [p.kind, p.file, p.live]), [["value", "paramRs", 2]]);
  assert.ok(r.lagging.some(l => l.param === "rust_home_mixer_video_continuation_weight"));
});

test("an unparseable file is an error, not a pass", () => {
  const r = sync.check({ paramRs: "<html>rate limited</html>", vmParams });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.kind === "unparseable"));
});

// ── review findings: per-file checking, comments, truncation, stamp ─────────
test("a head missing from only ONE upstream file is drift (either file)", () => {
  const r1 = sync.check({ paramRs: paramRs.replace(/param!\(DwellWeight[^;]*;/, ""), vmParams });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some(p => p.param === "rust_home_mixer_dwell_weight" && p.file === "paramRs"));
  const r2 = sync.check({ paramRs, vmParams: vmParams.replace(/param!\(ReportWeight[^;]*;/, "") });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some(p => p.param === "rust_home_mixer_report_weight" && p.file === "vmParams" && p.critical));
});

test("a truncated file fails", () => {
  const r = sync.check({ paramRs: paramRs.slice(0, Math.floor(paramRs.length / 4)), vmParams });
  assert.equal(r.ok, false);
});

test("commented-out param! lines are not live values", () => {
  const commentOut = s => s.replace(/param!\(\s*FavoriteWeight[^;]*;/, m => m.replace(/^/gm, "// "));
  const r1 = sync.check({ paramRs: commentOut(paramRs), vmParams: commentOut(vmParams) });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some(p => p.kind === "removed" && p.param === "rust_home_mixer_favorite_weight"));

  const changed = s => s.replace(/param!\(\s*FavoriteWeight[^;]*;/,
    'param!(FavoriteWeight, f64, "rust_home_mixer_favorite_weight", 0.9);\n// was: param!(FavoriteWeight, f64, "rust_home_mixer_favorite_weight", 0.5);');
  const r2 = sync.check({ paramRs: changed(paramRs), vmParams: changed(vmParams) });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some(p => p.kind === "value" && p.live === 0.9));

  const block = s => s.replace(/param!\(ReportWeight[^;]*;/, m => "/* " + m + " */");
  assert.equal(sync.check({ paramRs: block(paramRs), vmParams: block(vmParams) }).ok, false);
});

test("a parameter declared twice in one file is drift", () => {
  const dup = paramRs + '\nparam!(FavoriteWeight2, f64, "rust_home_mixer_favorite_weight", 0.5);\n';
  const r = sync.check({ paramRs: dup, vmParams });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.kind === "duplicate"));
});

test("a missing last-sync stamp fails", () => {
  const r = sync.check({ paramRs: paramRs.replace(/^\/\/ mirrored.*$/m, ""), vmParams });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.kind === "nostamp"));
});

test("the new-user OON factor is checked too", () => {
  const r = sync.check({ paramRs, vmParams: vmParams.replace(/0\.00001/, "0.5") });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.param === "rust_home_mixer_new_user_oon_weight_factor"));
});

test("expected() carries a weights.js key path that resolves to the value it checks", () => {
  const { C } = require("../lib/engine");
  const exp = sync.expected();
  assert.deepEqual(exp.rust_home_mixer_click_weight.path, ["heads", "click", "weight"]);
  assert.deepEqual(exp.rust_home_mixer_oon_weight_factor.path, ["rescorers", "outOfNetwork", "factor"]);
  assert.deepEqual(exp.rust_home_mixer_bidirectional_follow_reply_weight_boost.path, ["bidirectionalFollowReplyBoost"]);
  assert.deepEqual(exp.rust_home_mixer_min_video_duration_ms.path, ["sourcedFacts", "minVideoDurationMs", "value"]);
  for (const [param, e] of Object.entries(exp)) {
    assert.equal(e.path.reduce((o, k) => o[k], C), e.value, param);
  }
});

test("param.rs moving ahead of vm-ranker is one value problem against param.rs, plus a lag note", () => {
  // Derived from the fixture, so the move stays a move after a real Likes change lands.
  const old = sync.parse(paramRs).params.rust_home_mixer_favorite_weight, moved = +(old + 0.1).toFixed(10);
  const r = sync.check({ paramRs: paramRs.replace(/("rust_home_mixer_favorite_weight",\s*)[\d.]+/, "$1" + moved), vmParams });
  const fav = r.problems.filter(p => p.param === "rust_home_mixer_favorite_weight");
  assert.deepEqual(fav.map(p => [p.kind, p.file, p.repo, p.live]), [["value", "paramRs", old, moved]]);
  assert.deepEqual(fav[0].path, ["heads", "favorite", "weight"]);
  assert.deepEqual(r.lagging.find(l => l.param === "rust_home_mixer_favorite_weight").values, { paramRs: moved, vmParams: old });
});
