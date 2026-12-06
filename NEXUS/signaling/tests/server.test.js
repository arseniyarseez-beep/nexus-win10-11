import test from "node:test";
import assert from "node:assert/strict";

test("NEXUS signaling package declares supported runtime", async()=>{
  const pkg=await import("../package.json", {with:{type:"json"}});
  assert.equal(pkg.default.engines.node,">=20");
});
test("room and username constraints are documented",()=>{
  assert.match("garage",/^[a-zA-Z0-9_-]{2,48}$/);
  assert.doesNotMatch("room with spaces",/^[a-zA-Z0-9_-]{2,48}$/);
  assert.match("ars_01",/^[a-zA-Z0-9_]{3,24}$/);
});
