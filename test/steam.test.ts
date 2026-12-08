import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSaleEvent, parseStoreProfile, profilePath } from "../src/steam.ts";

test("profile links, IDs and custom names resolve to a profile path", () => {
  assert.equal(profilePath("https://steamcommunity.com/profiles/76561197960287930/"), "profiles/76561197960287930");
  assert.equal(profilePath("76561197960287930"), "profiles/76561197960287930");
  assert.equal(profilePath("https://steamcommunity.com/id/gabelogannewell/games"), "id/gabelogannewell");
  assert.equal(profilePath("  gabelogannewell "), "id/gabelogannewell");
  assert.equal(profilePath("@gabelogannewell"), "id/gabelogannewell");
  assert.equal(profilePath("id/gabelogannewell"), "id/gabelogannewell");
});

test("anything else is rejected", () => {
  assert.equal(profilePath(""), null);
  assert.equal(profilePath("https://example.com/some page"), null);
  assert.equal(profilePath("a"), null);
});

test("reads the games from a sale page", () => {
  const jsondata = JSON.stringify({ sale_sections: [
    { capsules: [{ type: "game", id: 10 }, { type: "sub", id: 99 }] },
    { capsules: [{ type: "game", id: 20 }, { type: "game", id: 10 }] },
    { section_type: "curator" },
  ] });
  const event = [{ event_name: "Big & Bold Sale", rtime32_start_time: 1796000000, rtime32_end_time: 1796600000, jsondata }];
  const attr = JSON.stringify(event).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const html = `<div id="application_config" data-partnereventstore="${attr}"></div>`;
  assert.deepEqual(parseSaleEvent(html, "bigsale"), {
    slug: "bigsale",
    name: "Big & Bold Sale",
    start: new Date(1796000000 * 1000).toISOString(),
    end: new Date(1796600000 * 1000).toISOString(),
    ids: [10, 20],
  });
  assert.equal(parseSaleEvent("<html></html>", "none"), null);
});

test("reads the owner's profile from a store wishlist page", () => {
  const html = String.raw`{\"steamid\":\"0\"},{\"public_data\":{\"steamid\":\"76561199212993706\",\"visibility_state\":3,\"persona_name\":\"caf\\u00e9 \\\"x\\\"\",\"profile_url\":\"nayeemdev\"}}`;
  assert.deepEqual(parseStoreProfile(html), { steamId: "76561199212993706", name: 'café "x"' });
  assert.equal(parseStoreProfile(String.raw`<title>Wishlist - Error</title>{\"steamid\":\"0\"}`), null);
});
